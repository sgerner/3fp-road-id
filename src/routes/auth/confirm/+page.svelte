<script>
	let { data } = $props();
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { supabase } from '#lib/supabaseClient';
	import { replaceClientLocation } from '#lib/client/navigation';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import TurnstileVerification from '#lib/components/security/TurnstileVerification.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import {
		OWNER_INVITE_TTL_MINUTES,
		extractGroupConfirmationContext,
		formatInviteDurationAdjective,
		humanizeGroupSlug,
		normalizeInviteTtlMinutes
	} from '#lib/groups/ownerInviteHint';
	import { isSafeInternalPath } from '#lib/security/navigation';
	import { allowServerSessionToken, syncServerSession } from '#lib/security/session';
	import {
		isValidRoadIdEmail,
		normalizeRoadIdCodeInput,
		resolveConfirmRedirectDestination
	} from '#lib/utils/roadId';

	let error = $state('');
	let claimError = $state('');
	/** @type {{ eyebrow: string, headline: string, detail: string, groupPath: string, groupName: string, canRenew?: boolean } | null} */
	let groupOnboardingError = $state(null);
	let message = $state('Completing login…');
	let sending = $state(false);
	let resendEmail = $state('');
	let resendSuccess = $state('');
	let resendError = $state('');
	let ridParam = $state('');
	let returnToParam = $state('');
	let serverMarkedResendExpired = $state(false);
	let emailValid = $derived(isValidRoadIdEmail(resendEmail));
	let resendHoneypot = $state('');
	/** @type {any} */
	let resendTurnstile = $state(null);

	const configuredInviteTtlMinutes = $derived(
		normalizeInviteTtlMinutes(data?.ownerInviteTtlMinutes, OWNER_INVITE_TTL_MINUTES)
	);
	const effectiveReturnTo = $derived(
		returnToParam || (page?.url ? page.url.searchParams.get('return_to') || '' : '')
	);
	const groupContext = $derived(
		extractGroupConfirmationContext(effectiveReturnTo, {
			contextGroup: data?.contextGroup ?? null,
			defaultTtlMinutes: configuredInviteTtlMinutes
		})
	);
	const inviteTtlAdjective = $derived(formatInviteDurationAdjective(groupContext.ttlMinutes));
	const inviteResendWindowExpired = $derived(
		groupContext.mode === 'owner_invite' &&
			(groupContext.isResendWindowExpired || serverMarkedResendExpired)
	);

	function normalizeParamsFromWeirdPath() {
		try {
			const { pathname, search } = window.location;
			if (!search && pathname.includes('&')) {
				const parts = pathname.split('&');
				const base = parts.shift();
				const qs = '?' + parts.join('&');
				history.replaceState(null, '', base + qs);
				return new URLSearchParams(qs);
			}
		} catch {
			// Ignore malformed history paths
		}
		return new URLSearchParams(window.location.search);
	}

	onMount(async () => {
		try {
			let params = normalizeParamsFromWeirdPath();
			const hashParams = new URLSearchParams(
				window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash
			);
			const supaCode = params.get('code');
			const rid = normalizeRoadIdCodeInput(params.get('rid') || '');
			const returnTo = params.get('return_to');
			ridParam = rid || '';
			returnToParam = returnTo || '';

			const initialContext = extractGroupConfirmationContext(returnTo || '', {
				contextGroup: data?.contextGroup ?? null,
				defaultTtlMinutes: configuredInviteTtlMinutes
			});
			if (initialContext.invitedEmail && !resendEmail) {
				resendEmail = initialContext.invitedEmail;
			}

			const tokenHash = params.get('token_hash') || params.get('token');
			const tokenTypeRaw = (params.get('type') || 'email').toLowerCase();
			const tokenType = tokenTypeRaw === 'magiclink' ? 'email' : tokenTypeRaw;
			const hashAccessToken = hashParams.get('access_token');
			const hashRefreshToken = hashParams.get('refresh_token');
			let session = null;

			const applyTerminalOwnerInviteFromServer = () => {
				const terminalCode = data?.ownerInviteTerminalCode;
				if (
					initialContext.mode !== 'owner_invite' ||
					!['invite_consumed', 'invite_revoked', 'invite_superseded'].includes(
						String(terminalCode || '')
					)
				) {
					return false;
				}
				const clubName =
					initialContext.groupName || humanizeGroupSlug(initialContext.groupSlug) || 'this group';
				const groupHref = initialContext.groupPath || '/groups';
				groupOnboardingError = {
					eyebrow: `Co-Owner Invitation · ${clubName}`,
					groupName: clubName,
					groupPath: groupHref,
					canRenew: false,
					headline:
						terminalCode === 'invite_consumed'
							? `${clubName}: Invitation already used`
							: terminalCode === 'invite_superseded'
								? `${clubName}: Newer invitation link available`
								: `${clubName}: Invitation is no longer active`,
					detail:
						terminalCode === 'invite_consumed'
							? `This single-use co-owner invitation for ${clubName} has already been redeemed and cannot be used again. Visit ${clubName} or ask a ${clubName} manager if you need a fresh invite.`
							: terminalCode === 'invite_superseded'
								? `A newer co-owner invitation link for ${clubName} has already been sent. Open the most recent invitation email in your inbox or ask a ${clubName} manager for a fresh invite.`
								: `Co-owner access to ${clubName} is not available from this link because the invitation was revoked or is no longer active. Ask a ${clubName} manager for a fresh invite.`
				};
				return true;
			};

			if (tokenHash) {
				let verified = null;
				let verifyError = null;
				for (const type of [tokenType, 'email']) {
					const { data: otpData, error: vErr } = await supabase.auth.verifyOtp({
						token_hash: tokenHash,
						type
					});
					if (!vErr) {
						verified = otpData;
						verifyError = null;
						break;
					}
					verifyError = vErr;
				}
				if (!verified) {
					if (applyTerminalOwnerInviteFromServer()) return;
					error = verifyError?.message || 'Failed to verify email link.';
					return;
				}
				session = verified?.session || null;
			} else if (supaCode) {
				const { data: codeData, error: exErr } =
					await supabase.auth.exchangeCodeForSession(supaCode);
				if (exErr) {
					if (applyTerminalOwnerInviteFromServer()) return;
					error = exErr.message || 'Failed to complete sign-in.';
					return;
				}
				session = codeData?.session || null;
			} else if (hashAccessToken && hashRefreshToken) {
				const { data: sessionData, error: setErr } = await supabase.auth.setSession({
					access_token: hashAccessToken,
					refresh_token: hashRefreshToken
				});
				if (setErr) {
					if (applyTerminalOwnerInviteFromServer()) return;
					error = setErr.message || 'Failed to complete sign-in.';
					return;
				}
				session = sessionData?.session || null;
				try {
					const cleaned = new URL(window.location.href);
					cleaned.hash = '';
					history.replaceState(null, '', cleaned.toString());
				} catch {
					// Ignore history cleanup errors
				}
			} else {
				if (applyTerminalOwnerInviteFromServer()) return;
				error = 'Invalid confirmation link.';
				return;
			}

			message = 'Logged in! Syncing session…';
			if (session) {
				allowServerSessionToken(session.access_token);
			}
			if (session && !(await syncServerSession(session))) {
				error = 'Unable to establish your authenticated session. Please try again.';
				return;
			}

			let dest = resolveConfirmRedirectDestination({ rid, returnTo });
			let autoClaimSlug = '';
			let autoAddOwnerSlug = '';
			let ownerInviteToken = '';
			if (returnTo && isSafeInternalPath(returnTo)) {
				try {
					const rtUrl = new URL(returnTo, window.location.origin);
					autoClaimSlug = (rtUrl.searchParams.get('auto_claim_group') || '').trim();
					autoAddOwnerSlug = (rtUrl.searchParams.get('auto_add_owner') || '').trim();
					ownerInviteToken = (rtUrl.searchParams.get('owner_invite') || '').trim();
					rtUrl.searchParams.delete('auto_claim_group');
					rtUrl.searchParams.delete('auto_add_owner');
					rtUrl.searchParams.delete('owner_invite');
					const cleanedReturn = `${rtUrl.pathname}${rtUrl.search}${rtUrl.hash}`;
					dest = resolveConfirmRedirectDestination({ rid, returnTo: cleanedReturn });
				} catch {
					// Keep resolved destination
				}
			}

			if (rid) {
				message = 'Linking your bracelet…';
				const claimRes = await fetch('/api/v1/road-id-profile/codes', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ code: rid, allowAlreadyOwned: true })
				});
				if (!claimRes.ok) {
					const claimPayload = await claimRes.json().catch(() => ({}));
					claimError =
						claimPayload?.error || 'Unable to link this bracelet code to your Emergency ID.';
					return;
				}
				if (dest === '/profile#road-id') {
					dest = `/profile?claimed=${encodeURIComponent(rid)}#road-id`;
				}
			}

			if (autoClaimSlug) {
				const fallbackClubName =
					initialContext.groupName || humanizeGroupSlug(autoClaimSlug) || 'this group';
				const groupHref = `/groups/${encodeURIComponent(autoClaimSlug)}`;
				message = `Claiming ${fallbackClubName}…`;
				let groupClaimRes;
				let groupClaimPayload = {};
				try {
					groupClaimRes = await fetch(`/api/groups/${encodeURIComponent(autoClaimSlug)}/claim`, {
						method: 'POST'
					});
					groupClaimPayload = await groupClaimRes.json().catch(() => ({}));
				} catch {
					groupOnboardingError = {
						eyebrow: `Club Claim · ${fallbackClubName}`,
						headline: `Unable to claim ${fallbackClubName}`,
						detail: `Your account sign-in succeeded, but we could not reach the server to complete the claim. Open ${fallbackClubName} to try again.`,
						groupPath: groupHref,
						groupName: fallbackClubName
					};
					return;
				}

				if (!groupClaimRes.ok) {
					const clubName = String(groupClaimPayload?.groupName || '').trim() || fallbackClubName;
					const isAlreadyClaimed = groupClaimRes.status === 409;
					groupOnboardingError = {
						eyebrow: `Club Claim · ${clubName}`,
						headline: isAlreadyClaimed
							? `${clubName} has already been claimed`
							: groupClaimPayload?.error || `Unable to claim ${clubName}`,
						detail: isAlreadyClaimed
							? `Your account sign-in succeeded, but another organizer already claimed ${clubName}. Ask an existing ${clubName} owner to send you a co-owner invitation.`
							: `Your account sign-in succeeded, but ${clubName} could not be claimed (${groupClaimPayload?.error || `HTTP ${groupClaimRes.status}`}).`,
						groupPath: groupHref,
						groupName: clubName
					};
					return;
				}

				dest = `/groups/${encodeURIComponent(autoClaimSlug)}/manage/presence`;
			}

			if (autoAddOwnerSlug) {
				const fallbackClubName =
					initialContext.groupName || humanizeGroupSlug(autoAddOwnerSlug) || 'this group';
				const groupHref = `/groups/${encodeURIComponent(autoAddOwnerSlug)}`;
				if (!ownerInviteToken) {
					groupOnboardingError = {
						eyebrow: `Co-Owner Invitation · ${fallbackClubName}`,
						headline: `Invitation for ${fallbackClubName} is invalid or missing`,
						detail: `Your account sign-in succeeded, but co-owner access to ${fallbackClubName} requires a valid signed invitation link from an active manager.`,
						groupPath: groupHref,
						groupName: fallbackClubName,
						canRenew: false
					};
					return;
				}

				message = `Accepting invitation for ${fallbackClubName}…`;
				let ownerRes;
				let ownerPayload = {};
				try {
					ownerRes = await fetch(`/api/groups/${encodeURIComponent(autoAddOwnerSlug)}/owners`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ inviteToken: ownerInviteToken })
					});
					ownerPayload = await ownerRes.json().catch(() => ({}));
				} catch {
					groupOnboardingError = {
						eyebrow: `Co-Owner Invitation · ${fallbackClubName}`,
						headline: `Unable to verify invitation for ${fallbackClubName}`,
						detail: `Your account sign-in succeeded, but we could not verify your co-owner invitation right now. Visit ${fallbackClubName} or try the link again.`,
						groupPath: groupHref,
						groupName: fallbackClubName,
						canRenew: false
					};
					return;
				}

				if (!ownerRes.ok) {
					const clubName = String(ownerPayload?.groupName || '').trim() || fallbackClubName;
					const initialTtlAdjective = formatInviteDurationAdjective(initialContext.ttlMinutes);
					const canRenewExpiredInvite =
						ownerPayload?.canRenew === true &&
						ownerPayload?.code === 'invite_expired' &&
						!initialContext.isResendWindowExpired;
					if (ownerPayload?.code === 'resend_window_expired') {
						serverMarkedResendExpired = true;
					}
					if (!resendEmail) {
						const sessionEmail = String(session?.user?.email || '')
							.trim()
							.toLowerCase();
						if (sessionEmail) resendEmail = sessionEmail;
					}
					const failureReason = ownerPayload?.error || 'Invitation is invalid or expired.';
					groupOnboardingError = canRenewExpiredInvite
						? {
								eyebrow: `Co-Owner Invitation · ${clubName}`,
								headline: `${clubName}: ${failureReason}`,
								detail: `Your account sign-in succeeded, but the ${initialTtlAdjective} co-owner invitation window for ${clubName} expired before redemption. Request a fresh ${initialTtlAdjective} co-owner link below within 24 hours.`,
								groupPath: groupHref,
								groupName: clubName,
								canRenew: true
							}
						: ownerPayload?.code === 'resend_window_expired'
							? {
									eyebrow: `Co-Owner Invitation · ${clubName}`,
									headline: `${clubName}: Invitation renewal window ended`,
									detail: `Your account sign-in succeeded, but this co-owner invitation for ${clubName} was issued more than 24 hours ago and can no longer be renewed automatically. Ask a ${clubName} manager for a fresh invite.`,
									groupPath: groupHref,
									groupName: clubName,
									canRenew: false
								}
							: ownerPayload?.code === 'invite_consumed'
								? {
										eyebrow: `Co-Owner Invitation · ${clubName}`,
										headline: `${clubName}: Invitation already used`,
										detail: `Your account sign-in succeeded, but this single-use co-owner invitation for ${clubName} has already been redeemed and cannot be used again. Visit ${clubName} or ask a ${clubName} manager if you need a fresh invite.`,
										groupPath: groupHref,
										groupName: clubName,
										canRenew: false
									}
								: ownerPayload?.code === 'invite_revoked'
									? {
											eyebrow: `Co-Owner Invitation · ${clubName}`,
											headline: `${clubName}: Invitation is no longer active`,
											detail: `Your account sign-in succeeded, but co-owner access to ${clubName} was not granted because this invitation was revoked or is no longer active. Ask a ${clubName} manager for a fresh invite.`,
											groupPath: groupHref,
											groupName: clubName,
											canRenew: false
										}
									: ownerPayload?.code === 'invite_superseded'
										? {
												eyebrow: `Co-Owner Invitation · ${clubName}`,
												headline: `${clubName}: Newer invitation link available`,
												detail: `Your account sign-in succeeded, but a newer co-owner invitation link for ${clubName} has already been sent. Open the most recent invitation email in your inbox or ask a ${clubName} manager for a fresh invite.`,
												groupPath: groupHref,
												groupName: clubName,
												canRenew: false
											}
										: {
												eyebrow: `Co-Owner Invitation · ${clubName}`,
												headline: `${clubName}: ${failureReason}`,
												detail: `Your account sign-in succeeded, but co-owner access to ${clubName} was not granted because the ${initialTtlAdjective} invitation expired, did not match your signed-in email, or is no longer active. Ask a ${clubName} manager for a fresh invite.`,
												groupPath: groupHref,
												groupName: clubName,
												canRenew: false
											};
					return;
				}

				dest = `/groups/${encodeURIComponent(autoAddOwnerSlug)}/manage/presence`;
			}

			message = 'Logged in! Redirecting…';
			setTimeout(() => replaceClientLocation(dest), 250);
		} catch (e) {
			error = 'Unexpected error during confirmation.';
			console.error(e);
		}
	});

	async function resend(e) {
		e?.preventDefault?.();
		if (sending || !resendTurnstile) return;
		resendError = '';
		resendSuccess = '';
		const useStandardFallback = inviteResendWindowExpired;
		await resendTurnstile.submit({
			validate: () => {
				if (!emailValid) {
					resendError = 'Enter a valid email address.';
					return false;
				}
				if (resendHoneypot.trim()) {
					resendError = 'Invalid submission.';
					return false;
				}
				return true;
			},
			onSubmit: async (turnstileToken) => {
				try {
					const fallbackDestination = groupContext.groupPath || '/';
					const targetReturnTo = useStandardFallback
						? resolveConfirmRedirectDestination({
								rid: ridParam,
								returnTo: fallbackDestination
							})
						: resolveConfirmRedirectDestination({
								rid: ridParam,
								returnTo: returnToParam
							});
					/** @type {Record<string, any>} */
					const body = {
						email: resendEmail,
						createProfile: true,
						returnTo: targetReturnTo,
						honeypot: resendHoneypot,
						turnstileToken
					};
					if (ridParam) body.code = ridParam;
					const res = await fetch('/api/v1/auth/login', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(body)
					});
					const responsePayload = await res.json().catch(() => ({}));
					if (!res.ok) {
						if (responsePayload?.code === 'resend_window_expired') {
							serverMarkedResendExpired = true;
							if (groupOnboardingError?.canRenew) {
								groupOnboardingError = {
									...groupOnboardingError,
									canRenew: false,
									headline: `${groupOnboardingError.groupName}: Invitation renewal window ended`,
									detail: `This co-owner invitation for ${groupOnboardingError.groupName} was issued more than 24 hours ago and can no longer be renewed automatically. Ask a ${groupOnboardingError.groupName} manager for a fresh invite.`
								};
							}
						} else if (
							(groupOnboardingError?.canRenew || groupContext.mode === 'owner_invite') &&
							[
								'invite_consumed',
								'invite_revoked',
								'invite_superseded',
								'inviter_inactive'
							].includes(String(responsePayload?.code || ''))
						) {
							const code = String(responsePayload.code);
							const clubName =
								groupOnboardingError?.groupName || groupContext.groupName || 'this group';
							const groupHref =
								groupOnboardingError?.groupPath || groupContext.groupPath || '/groups';
							error = '';
							groupOnboardingError = {
								eyebrow: `Co-Owner Invitation · ${clubName}`,
								groupName: clubName,
								groupPath: groupHref,
								canRenew: false,
								headline:
									code === 'invite_consumed'
										? `${clubName}: Invitation already used`
										: code === 'invite_superseded'
											? `${clubName}: Newer invitation link available`
											: `${clubName}: Invitation is no longer active`,
								detail:
									responsePayload?.error ||
									`This co-owner invitation for ${clubName} is no longer eligible for renewal. Ask a ${clubName} manager for a fresh invite.`
							};
							return;
						}
						throw new Error(responsePayload.error || 'Failed to send magic link');
					}
					const renewedAdjective = formatInviteDurationAdjective(
						responsePayload?.inviteTtlMinutes ?? groupContext.ttlMinutes
					);
					if (useStandardFallback) {
						resendSuccess = groupContext.groupName
							? `We sent a standard sign-in link to ${resendEmail} to open ${groupContext.groupName}.`
							: `We sent a standard sign-in link to ${resendEmail}.`;
					} else if (groupContext.mode === 'owner_invite' && groupContext.groupName) {
						resendSuccess = `We sent a renewed ${renewedAdjective} co-owner link for ${groupContext.groupName} to ${resendEmail}.`;
					} else {
						resendSuccess = `We sent a new login link to ${resendEmail}.`;
					}
					resendHoneypot = '';
				} catch (err) {
					resendError = err.message || 'Unable to resend link.';
				}
			}
		});
	}
</script>

<PageTitle title="Auth Confirmation" />

<FullBleedShell fullHeight class="bg-surface-950 text-surface-50">
	<!-- HERO -->
	<header
		class="bg-primary-500 text-surface-950 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_auto]"
		aria-labelledby="auth-confirm-heading"
	>
		<div
			class="flex min-w-0 flex-col justify-between gap-6 px-6 pt-10 pb-12 sm:px-10 lg:px-14 lg:pt-14 lg:pb-16"
		>
			<p class="m-0 flex items-center gap-3 text-xs font-bold tracking-[0.22em] uppercase">
				<span class="bg-tertiary-500 h-3 w-3 shrink-0" aria-hidden="true"></span>
				<span>Account Access</span>
			</p>
			<h1
				id="auth-confirm-heading"
				class="text-surface-950! m-0 min-w-0 text-[clamp(2rem,6.5vw,5.75rem)] leading-[0.86] font-black tracking-[-0.04em] wrap-anywhere uppercase italic"
			>
				Auth <span class="text-secondary-500">Confirmation</span>
			</h1>
		</div>

		<div
			class="bg-tertiary-500 text-surface-950 border-surface-950 hidden w-24 flex-col items-center justify-between border-l-[3px] py-6 lg:flex"
			aria-hidden="true"
		>
			<span class="text-2xl leading-none font-black italic">3FT</span>
			<span
				class="my-4 flex-1 self-stretch bg-[repeating-linear-gradient(180deg,currentColor_0_3px,transparent_3px_18px)] [mask-image:linear-gradient(90deg,#000_0_45%,transparent_45%)]"
			></span>
			<span class="text-2xl leading-none font-black italic">0</span>
		</div>
	</header>

	<!-- CONTENT -->
	<section
		class="bg-surface-950 border-surface-950 flex-1 border-t-[3px] px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
	>
		{#if claimError}
			<div class="flex max-w-2xl min-w-0 flex-col gap-6">
				<div
					class="bg-tertiary-500 text-surface-950 flex min-w-0 flex-col gap-2 p-6 sm:p-8"
					role="alert"
				>
					<p class="m-0 text-xs font-bold tracking-[0.22em] uppercase">Bracelet Claim Issue</p>
					<p class="m-0 text-2xl font-black wrap-anywhere uppercase italic">{claimError}</p>
					<p class="m-0 text-sm font-medium">
						Your account sign-in succeeded. You can manage your Emergency ID or claim a different
						bracelet code on your profile.
					</p>
				</div>
				<div class="flex flex-wrap items-center gap-4">
					<a
						href="/profile#road-id"
						class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-8 py-3.5 text-base font-black tracking-wide uppercase transition hover:no-underline"
					>
						Open Emergency ID
					</a>
				</div>
			</div>
		{:else if groupOnboardingError || error}
			{@const showResendForm = Boolean(
				error || (groupOnboardingError?.canRenew && !inviteResendWindowExpired)
			)}
			{@const secondaryGroupHref = groupOnboardingError
				? groupOnboardingError.groupPath
				: groupContext.groupPath}
			{@const secondaryGroupLabel = groupOnboardingError
				? groupOnboardingError.groupName
				: groupContext.groupName || 'Group'}
			<div class="flex max-w-2xl min-w-0 flex-col gap-8">
				<div
					class="bg-tertiary-500 text-surface-950 flex min-w-0 flex-col gap-2 p-6 sm:p-8"
					role="alert"
				>
					<p class="m-0 text-xs font-bold tracking-[0.22em] wrap-anywhere uppercase">
						{#if groupOnboardingError}
							{groupOnboardingError.eyebrow}
						{:else if groupContext.mode === 'owner_invite' && groupContext.groupName}
							Co-Owner Invitation · {groupContext.groupName}
						{:else if groupContext.mode === 'claim' && groupContext.groupName}
							Club Claim · {groupContext.groupName}
						{:else}
							Verification Issue
						{/if}
					</p>
					<p class="m-0 text-2xl font-black wrap-anywhere uppercase italic">
						{groupOnboardingError ? groupOnboardingError.headline : error}
					</p>
					<p class="m-0 text-sm font-medium wrap-anywhere">
						{#if groupOnboardingError}
							{groupOnboardingError.detail}
						{:else if inviteResendWindowExpired}
							This co-owner invitation{groupContext.groupName
								? ` for ${groupContext.groupName}`
								: ''} was issued more than 24 hours ago and can no longer be renewed automatically. Ask
							an existing manager for a new invitation, or send a standard sign-in link below.
						{:else if groupContext.mode === 'owner_invite' && groupContext.groupName}
							Your {inviteTtlAdjective} sign-in link for {groupContext.groupName} may have expired. Enter
							the invited email address below within 24 hours to receive a fresh {inviteTtlAdjective}
							co-owner link.
						{:else if groupContext.mode === 'claim' && groupContext.groupName}
							Your sign-in link to claim {groupContext.groupName} may be invalid or expired. Request a
							fresh magic link below.
						{:else}
							Your link may be invalid or expired. Request a fresh magic link below.
						{/if}
					</p>
				</div>

				{#if showResendForm}
					<form class="border-surface-50 flex flex-col gap-5 border-t-2 pt-8" onsubmit={resend}>
						<input
							type="text"
							name="website"
							bind:value={resendHoneypot}
							autocomplete="off"
							tabindex="-1"
							aria-hidden="true"
							style="position: absolute; left: -10000px; width: 1px; height: 1px; opacity: 0;"
						/>
						<div class="flex flex-col gap-2">
							<label
								for="resend-email"
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							>
								Email
							</label>
							<input
								id="resend-email"
								type="email"
								autocomplete="email"
								bind:value={resendEmail}
								placeholder="you@example.com"
								class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 w-full border-2"
								required
							/>
						</div>
						<TurnstileVerification
							bind:this={resendTurnstile}
							bind:busy={sending}
							enabled={data.turnstileEnabled !== false}
						/>
						{#if resendError}
							<div
								class="bg-tertiary-500 text-surface-950 px-4 py-3 text-xs font-bold wrap-anywhere uppercase"
								role="alert"
							>
								{resendError}
							</div>
						{/if}
						{#if resendSuccess}
							<div
								class="bg-primary-500 text-surface-950 px-4 py-3 text-xs font-black wrap-anywhere uppercase"
								role="status"
							>
								{resendSuccess}
							</div>
						{/if}
						<div class="flex flex-wrap items-center gap-4">
							<button
								type="submit"
								class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-8 py-3.5 text-base font-black tracking-wide uppercase transition {sending
									? 'motion-safe:animate-pulse'
									: ''} {!emailValid || sending ? 'cursor-not-allowed opacity-50' : ''}"
								disabled={!emailValid || sending}
							>
								{!groupOnboardingError && inviteResendWindowExpired
									? 'Send Standard Sign-In Link'
									: 'Resend Magic Link'}
							</button>
							{#if secondaryGroupHref}
								<a
									href={secondaryGroupHref}
									class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-[3px] px-6 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
								>
									View {secondaryGroupLabel}
								</a>
							{:else}
								<span class="text-surface-300 text-xs">
									We’ll send a new link to the email above.
								</span>
							{/if}
						</div>
					</form>
				{:else if groupOnboardingError}
					<div class="flex flex-wrap items-center gap-4">
						<a
							href={groupOnboardingError.groupPath}
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-8 py-3.5 text-base font-black tracking-wide uppercase transition hover:no-underline"
						>
							View {groupOnboardingError.groupName}
						</a>
					</div>
				{/if}
			</div>
		{:else}
			<div class="bg-secondary-500 text-surface-50 flex max-w-xl min-w-0 flex-col gap-3 p-6 sm:p-8">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Signing In</p>
				<p class="m-0 text-3xl font-black wrap-anywhere uppercase italic">{message}</p>
			</div>
		{/if}
	</section>
</FullBleedShell>
