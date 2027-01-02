<script>
	import { tick } from 'svelte';
	import { slide } from 'svelte/transition';
	import { goto, invalidateAll } from '$app/navigation';
	import { Tabs } from '@skeletonlabs/skeleton-svelte';
	import { isValidRoadIdEmail, normalizeRoadIdProfile } from '#lib/utils/roadId';
	import AlertSystem from '#lib/components/AlertSystem.svelte';
	import CrashResponse from '#lib/components/CrashResponse.svelte';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import RoadIdResponderCard from '#lib/components/RoadIdResponderCard.svelte';
	import TurnstileVerification from '#lib/components/security/TurnstileVerification.svelte';

	let { data } = $props();
	const code = $derived(data?.code ?? '');
	const lookupStatus = $derived(data?.lookupStatus ?? (data?.notFound ? 'not_found' : 'ok'));
	const notFound = $derived(lookupStatus === 'not_found');
	const isRateLimited = $derived(lookupStatus === 'rate_limited');
	const isLookupError = $derived(lookupStatus === 'unavailable' || lookupStatus === 'rate_limited');
	const retryAfterSeconds = $derived(
		typeof data?.retryAfterSeconds === 'number' && data.retryAfterSeconds > 0
			? data.retryAfterSeconds
			: null
	);
	const user = $derived(data?.user ?? null);
	const profile = $derived(
		data?.qrData?.profile ? normalizeRoadIdProfile(data.qrData.profile, user) : null
	);
	const isClaimed = $derived(Boolean(profile?.claimed));
	const isOwner = $derived(Boolean(profile?.is_owner));

	let showLogin = $state(false);
	let group = $state('profile');
	let retryingLookup = $state(false);

	let newProfile = $state({ email: '' });
	let claimBusy = $state(false);
	let ownerLoginBusy = $state(false);
	const loading = $derived(claimBusy || ownerLoginBusy);
	let claimingDirect = $state(false);
	let emailTouched = $state(false);
	let errorMessage = $state('');
	let submissionSuccess = $state(false);
	let honeypot = $state('');
	/** @type {any} */
	let claimTurnstile = $state(null);
	/** @type {any} */
	let ownerLoginTurnstile = $state(null);
	/** @type {HTMLInputElement | null} */
	let ownerEmailInput = $state(null);
	/** @type {HTMLDivElement | null} */
	let crashResponsePanelEl = $state(null);

	let emailIsValid = $derived(isValidRoadIdEmail(newProfile.email));

	const handleOpenCrashResponse = async () => {
		group = 'crash';
		await tick();
		if (group === 'crash') {
			crashResponsePanelEl?.focus();
		}
	};

	const handleToggleOwnerLogin = async () => {
		const nextShowLogin = !showLogin;
		showLogin = nextShowLogin;
		if (nextShowLogin) {
			await tick();
			if (showLogin) {
				ownerEmailInput?.focus();
			}
		}
	};

	const handleRetryLookup = async () => {
		if (retryingLookup) return;
		retryingLookup = true;
		try {
			await invalidateAll();
		} catch {
			// Keep the transient error panel visible so responders can retry again.
		} finally {
			retryingLookup = false;
		}
	};

	const handleDirectClaim = async () => {
		if (claimingDirect || !code) return;
		claimingDirect = true;
		errorMessage = '';
		try {
			const res = await fetch('/api/v1/road-id-profile/codes', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				errorMessage = payload?.error || 'Unable to claim this bracelet code.';
				return;
			}
			await goto(`/profile?claimed=${encodeURIComponent(code)}#road-id`);
		} catch (err) {
			errorMessage = err?.message || 'Unable to claim this bracelet code.';
		} finally {
			claimingDirect = false;
		}
	};

	const handleSubmit = async (event, turnstileControl = claimTurnstile) => {
		event.preventDefault();
		if (loading || !turnstileControl) return;
		emailTouched = true;
		errorMessage = '';
		claimTurnstile?.clearError();
		ownerLoginTurnstile?.clearError();

		await turnstileControl.submit({
			validate: () => {
				if (!emailIsValid) {
					errorMessage = 'Please enter a valid email address.';
					return false;
				}
				if (honeypot.trim()) {
					errorMessage = 'Invalid submission.';
					return false;
				}
				return true;
			},
			onSubmit: async (turnstileToken) => {
				const payload = {
					...(!isClaimed ? { code } : {}),
					email: newProfile.email.trim(),
					createProfile: true,
					returnTo: '/profile#road-id',
					honeypot,
					turnstileToken
				};

				try {
					const res = await fetch('/api/v1/auth/login', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(payload)
					});

					if (res.ok) {
						submissionSuccess = true;
						honeypot = '';
					} else {
						const err = await res.json().catch(() => ({}));
						errorMessage = err.error || 'An error occurred.';
					}
				} catch (err) {
					errorMessage = err?.message || 'Unable to send login link.';
				}
			}
		});
	};
</script>

<svelte:head>
	<title>{code ? `Ride Tag · ${code}` : 'Ride Tag'} · 3 Feet Please</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<FullBleedShell fullHeight class="bg-surface-950 text-surface-50">
	<!-- COMPACT CODE BAR -->
	<header
		class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b-2 px-4 py-2 sm:px-10 sm:py-2.5 lg:px-14"
		aria-labelledby="roadid-heading"
	>
		<h1
			id="roadid-heading"
			class="text-surface-950! m-0 flex min-w-0 items-center gap-2 text-[0.7rem] leading-tight font-black tracking-[0.12em] wrap-anywhere uppercase sm:text-xs sm:tracking-[0.2em]"
		>
			<span class="bg-surface-950 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
			<span><span class="max-sm:hidden">In Case Bracelet · </span>Emergency ID</span>
		</h1>
		{#if code}
			<span
				class="bg-surface-950 text-primary-500 max-w-full px-2.5 py-0.5 font-mono text-[0.7rem] leading-tight font-black tracking-[0.1em] wrap-anywhere uppercase sm:px-3 sm:py-1 sm:text-xs sm:tracking-[0.18em]"
			>
				Code: {code}
			</span>
		{/if}
	</header>

	{#if !notFound && !isLookupError && !isClaimed}
		<!-- Unclaimed bracelet code -->
		<div
			class="bg-surface-950 flex-1 px-5 py-8 [color-scheme:dark] sm:px-10 sm:py-12 lg:px-14 lg:py-16"
		>
			<section class="flex max-w-xl flex-col gap-5 sm:gap-6">
				{#if user}
					<div class="flex flex-col gap-3">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Activate Bracelet
						</p>
						<h2
							class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
						>
							Link Bracelet {code}
						</h2>
						<p class="text-surface-300 m-0 text-base leading-relaxed">
							This bracelet is unclaimed. Link it directly to your Emergency ID profile to manage
							medical details, emergency contacts, and printable QR labels.
						</p>
					</div>
					{#if errorMessage}
						<p class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-sm font-bold" role="alert">
							{errorMessage}
						</p>
					{/if}
					<div class="flex flex-wrap items-center gap-4">
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-7 py-4 text-base font-black tracking-wide uppercase transition {claimingDirect
								? 'motion-safe:animate-pulse'
								: ''}"
							onclick={handleDirectClaim}
							disabled={claimingDirect}
						>
							{claimingDirect ? 'Linking Bracelet…' : 'Claim This Bracelet'}
						</button>
						<a
							href="/profile#road-id"
							class="border-surface-50 text-surface-50 hover:bg-surface-900 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black uppercase transition"
						>
							Open Emergency ID
						</a>
					</div>
				{:else if submissionSuccess}
					<div
						class="bg-primary-500 text-surface-950 flex flex-col gap-3 p-8"
						role="status"
						aria-live="polite"
						transition:slide
					>
						<p class="m-0 text-xs font-bold tracking-[0.22em] uppercase">Magic Link Sent</p>
						<h2 class="text-surface-950! m-0 text-3xl font-black uppercase italic">
							Check Your Email
						</h2>
						<p class="m-0 text-base font-medium">
							We sent a confirmation link to <strong>{newProfile.email}</strong>.
						</p>
						<p class="m-0 text-sm">
							Open the link to bind bracelet <strong>{code}</strong> and complete your Emergency ID setup
							on your profile.
						</p>
					</div>
				{:else}
					<div class="flex flex-col gap-2">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Activate Bracelet
						</p>
						<h2
							class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
						>
							Claim Your Profile
						</h2>
						<p class="text-surface-300 m-0 text-base leading-relaxed">
							This bracelet hasn’t been claimed yet. Enter your email to confirm access, link code
							<strong class="text-surface-50">{code}</strong>, and set up your Emergency ID.
						</p>
					</div>
					<form
						class="border-surface-50 flex w-full flex-col gap-5 border-t-2 pt-5 sm:pt-6"
						onsubmit={(e) => handleSubmit(e, claimTurnstile)}
					>
						<input
							type="text"
							name="website"
							bind:value={honeypot}
							autocomplete="off"
							tabindex="-1"
							aria-hidden="true"
							style="position: absolute; left: -10000px; width: 1px; height: 1px; opacity: 0;"
						/>
						<div class="flex flex-col gap-2">
							<label
								for="claim-email"
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							>
								Email
							</label>
							<input
								type="email"
								id="claim-email"
								autocomplete="email"
								bind:value={newProfile.email}
								placeholder="jane@example.com"
								class="input bg-surface-950 text-surface-50 min-h-11 border-2 {emailTouched &&
								!emailIsValid
									? 'border-tertiary-500'
									: emailTouched && emailIsValid
										? 'border-primary-500'
										: 'border-surface-500'}"
								required
								aria-invalid={emailTouched && !emailIsValid}
								aria-describedby={emailTouched && !emailIsValid
									? 'email-validation-error'
									: undefined}
								oninput={() => (emailTouched = true)}
							/>
							{#if emailTouched && !emailIsValid}
								<p
									id="email-validation-error"
									class="text-tertiary-500 m-0 text-xs font-bold uppercase"
									aria-live="polite"
								>
									Please enter a valid email address.
								</p>
							{/if}
						</div>
						<TurnstileVerification
							bind:this={claimTurnstile}
							bind:busy={claimBusy}
							enabled={data?.turnstileEnabled !== false}
						/>
						{#if errorMessage}
							<p class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-sm font-bold" role="alert">
								{errorMessage}
							</p>
						{/if}
						<button
							type="submit"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center self-start px-7 py-4 text-base font-black tracking-wide uppercase transition {loading
								? 'motion-safe:animate-pulse'
								: ''}"
							disabled={loading}
						>
							Claim This Bracelet
						</button>
					</form>
				{/if}
			</section>
		</div>
	{:else}
		<!-- Claimed, transient-error, and not-found scans keep responder tabs accessible -->
		<Tabs value={group} onValueChange={(e) => (group = e.value)} class="flex flex-1 flex-col">
			<div
				class="bg-secondary-500 text-surface-50 border-surface-950 border-b-2 px-2 py-1.5 sm:px-10 sm:py-2.5 lg:px-14"
			>
				<Tabs.List class="flex flex-wrap gap-1 border-0 sm:gap-3">
					<Tabs.Trigger
						value="profile"
						class="inline-flex min-h-11 flex-1 items-center justify-center px-2 py-1.5 text-center text-[0.68rem] leading-tight font-black tracking-[0.04em] uppercase transition sm:flex-none sm:px-5 sm:py-2.5 sm:text-xs sm:tracking-[0.18em] {group ===
						'profile'
							? 'bg-primary-500 text-surface-950'
							: 'border-surface-50 text-surface-50 hover:bg-surface-950 border-2'}"
					>
						Responder ID
					</Tabs.Trigger>
					<Tabs.Trigger
						value="crash"
						class="inline-flex min-h-11 flex-1 items-center justify-center px-2 py-1.5 text-center text-[0.68rem] leading-tight font-black tracking-[0.04em] uppercase transition sm:flex-none sm:px-5 sm:py-2.5 sm:text-xs sm:tracking-[0.18em] {group ===
						'crash'
							? 'bg-primary-500 text-surface-950'
							: 'border-surface-50 text-surface-50 hover:bg-surface-950 border-2'}"
					>
						Crash Response
					</Tabs.Trigger>
					<Tabs.Trigger
						value="alert"
						class="inline-flex min-h-11 flex-1 items-center justify-center px-2 py-1.5 text-center text-[0.68rem] leading-tight font-black tracking-[0.04em] uppercase transition sm:flex-none sm:px-5 sm:py-2.5 sm:text-xs sm:tracking-[0.18em] {group ===
						'alert'
							? 'bg-primary-500 text-surface-950'
							: 'border-surface-50 text-surface-50 hover:bg-surface-950 border-2'}"
					>
						Safety Tips
					</Tabs.Trigger>
				</Tabs.List>
			</div>

			<Tabs.Content value="profile" class="flex-1 [color-scheme:dark]">
				{#if isLookupError}
					<div class="bg-surface-950 flex-1 px-5 py-8 sm:px-10 sm:py-12 lg:px-14 lg:py-16">
						<section class="flex max-w-xl flex-col gap-5 sm:gap-6">
							<div class="flex flex-col gap-2">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Lookup Interrupted
								</p>
								<h2
									class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
								>
									Temporarily Unavailable
								</h2>
							</div>
							<div class="flex flex-col gap-3" role="status" aria-live="polite" aria-atomic="true">
								<p class="text-surface-100 m-0 text-lg leading-relaxed">
									{#if code}
										We could not load the emergency profile for code
										<strong class="text-primary-500 font-black">{code}</strong> right now. The bracelet
										may still be active.
									{:else}
										We could not load this emergency profile right now. The bracelet may still be
										active.
									{/if}
								</p>
								<p class="text-surface-300 m-0 text-sm leading-relaxed">
									{#if isRateLimited && retryAfterSeconds}
										Too many lookup requests right now. Try again in about {retryAfterSeconds}
										{retryAfterSeconds === 1 ? 'second' : 'seconds'}, or open Crash Response steps
										below.
									{:else if isRateLimited}
										Too many lookup requests right now. Try again in a few seconds, or open Crash
										Response steps below.
									{:else}
										Try again in a few seconds, or open Crash Response steps below.
									{/if}
								</p>
							</div>
							<div class="flex flex-col gap-3 pt-1 sm:flex-row sm:flex-wrap sm:gap-4">
								<button
									type="button"
									class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 w-full items-center justify-center px-7 py-4 text-sm font-black tracking-wide uppercase transition sm:w-auto {retryingLookup
										? 'motion-safe:animate-pulse'
										: ''}"
									onclick={handleRetryLookup}
									disabled={retryingLookup}
									aria-busy={retryingLookup}
								>
									{retryingLookup ? 'Checking…' : 'Retry Lookup'}
								</button>
								<button
									type="button"
									class="border-surface-50 text-surface-50 hover:bg-surface-900 inline-flex min-h-11 w-full items-center justify-center border-2 px-6 py-4 text-sm font-black tracking-wide uppercase transition sm:w-auto"
									onclick={handleOpenCrashResponse}
								>
									Open Crash Response
								</button>
							</div>
							<div class="border-surface-800 mt-2 border-t-2 pt-4">
								<a
									href="/roadid"
									class="text-surface-300 hover:text-surface-50 inline-flex min-h-11 items-center text-sm underline underline-offset-4 transition"
								>
									About Ride Tag
								</a>
							</div>
						</section>
					</div>
				{:else if notFound}
					<div class="bg-surface-950 flex-1 px-5 py-8 sm:px-10 sm:py-12 lg:px-14 lg:py-16">
						<section class="flex max-w-2xl flex-col gap-5 sm:gap-6">
							<span
								class="text-tertiary-500 text-5xl leading-none font-black italic tabular-nums sm:text-7xl"
								aria-hidden="true"
							>
								404
							</span>
							<h2
								class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
							>
								Code Not Found
							</h2>
							<p class="text-surface-200 m-0 text-lg leading-relaxed">
								We haven’t issued an In Case bracelet for code
								<strong class="text-primary-500 font-black">{code}</strong> yet.
							</p>
							<div class="flex flex-wrap gap-4">
								<a
									href="/roadid"
									class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-7 py-4 text-sm font-black uppercase transition"
								>
									About Ride Tag
								</a>
								{#if user}
									<a
										href="/profile#road-id"
										class="border-surface-50 text-surface-50 hover:bg-secondary-500 hover:border-secondary-500 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black uppercase transition"
									>
										Open Emergency ID
									</a>
								{/if}
							</div>
						</section>
					</div>
				{:else}
					<div class="bg-surface-950 px-4 py-4 sm:px-10 sm:py-12 lg:px-14 lg:py-16">
						<div class="flex flex-col gap-6 sm:gap-10">
							<RoadIdResponderCard {profile} {code} />

							{#if isOwner}
								<aside
									class="bg-primary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-4 border-l-8 p-5 sm:px-7"
									aria-label="Bracelet owner controls"
								>
									<div class="flex flex-col gap-1">
										<p class="m-0 text-xs font-black tracking-[0.2em] uppercase">
											Your Bracelet · Live Responder View
										</p>
										<p class="m-0 text-sm font-semibold">
											First responders see the read-only card above when scanning
											<strong>{code}</strong>.
										</p>
									</div>
									<a
										href="/profile#road-id"
										class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 shrink-0 items-center justify-center px-6 py-3 text-sm font-black tracking-wide uppercase transition"
									>
										Edit Emergency ID
									</a>
								</aside>
							{:else}
								<section class="border-surface-800 border-t-2 pt-6 sm:pt-8">
									{#if user}
										<div class="flex flex-wrap items-center justify-between gap-4">
											<p class="text-surface-300 m-0 text-sm">
												Need to update your own bracelet or emergency profile?
											</p>
											<a
												href="/profile#road-id"
												class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black uppercase transition"
											>
												Manage My Emergency ID
											</a>
										</div>
									{:else if submissionSuccess}
										<div
											class="bg-primary-500 text-surface-950 p-6"
											role="status"
											aria-live="polite"
											transition:slide
										>
											<h2 class="text-surface-950! m-0 text-2xl font-black uppercase italic">
												Check Your Email
											</h2>
											<p class="m-0 mt-2">
												A login link has been sent to <strong>{newProfile.email}</strong>.
											</p>
											<p class="m-0 mt-1 text-sm">
												Open the link to edit your Emergency ID on your profile.
											</p>
										</div>
									{:else}
										<button
											type="button"
											aria-expanded={showLogin}
											aria-controls={showLogin ? 'owner-login-form' : undefined}
											class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black uppercase transition"
											onclick={handleToggleOwnerLogin}
										>
											Owner? Edit Emergency ID
										</button>
										{#if showLogin}
											<form
												id="owner-login-form"
												class="mt-6 flex w-full max-w-md flex-col gap-4"
												onsubmit={(e) => handleSubmit(e, ownerLoginTurnstile)}
												transition:slide
											>
												<input
													type="text"
													name="website"
													bind:value={honeypot}
													autocomplete="off"
													tabindex="-1"
													aria-hidden="true"
													style="position: absolute; left: -10000px; width: 1px; height: 1px; opacity: 0;"
												/>
												<div class="flex flex-col gap-2">
													<label
														for="owner-email"
														class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
													>
														Email
													</label>
													<input
														bind:this={ownerEmailInput}
														type="email"
														id="owner-email"
														autocomplete="email"
														bind:value={newProfile.email}
														placeholder="jane@example.com"
														class="input bg-surface-950 text-surface-50 min-h-11 border-2 {emailTouched &&
														!emailIsValid
															? 'border-tertiary-500'
															: emailTouched && emailIsValid
																? 'border-primary-500'
																: 'border-surface-500'}"
														required
														aria-invalid={emailTouched && !emailIsValid}
														aria-describedby={emailTouched && !emailIsValid
															? 'owner-email-validation-error'
															: undefined}
														oninput={() => (emailTouched = true)}
													/>
													{#if emailTouched && !emailIsValid}
														<p
															id="owner-email-validation-error"
															class="text-tertiary-500 m-0 text-xs font-bold uppercase"
															aria-live="polite"
														>
															Please enter a valid email address.
														</p>
													{/if}
												</div>
												<TurnstileVerification
													bind:this={ownerLoginTurnstile}
													bind:busy={ownerLoginBusy}
													enabled={data?.turnstileEnabled !== false}
												/>
												{#if errorMessage}
													<p
														class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-sm font-bold"
														role="alert"
													>
														{errorMessage}
													</p>
												{/if}
												<button
													type="submit"
													class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center self-start px-6 py-3 text-sm font-black uppercase transition {loading
														? 'motion-safe:animate-pulse'
														: ''}"
													disabled={loading}
												>
													Send Login Link
												</button>
											</form>
										{/if}
									{/if}
								</section>
							{/if}
						</div>
					</div>
				{/if}
			</Tabs.Content>
			<Tabs.Content value="crash" class="bg-surface-50-950 text-surface-950-50 flex-1">
				<div
					bind:this={crashResponsePanelEl}
					tabindex="-1"
					class="bg-surface-50-950 text-surface-950-50 px-6 py-7 sm:px-10 sm:py-12 lg:px-14 lg:py-16"
				>
					<CrashResponse showHeader={false} />
				</div>
			</Tabs.Content>
			<Tabs.Content value="alert" class="bg-surface-50-950 text-surface-950-50 flex-1">
				<div
					class="bg-surface-50-950 text-surface-950-50 px-6 py-7 sm:px-10 sm:py-12 lg:px-14 lg:py-16"
				>
					<AlertSystem showHeader={false} />
				</div>
			</Tabs.Content>
		</Tabs>
	{/if}
</FullBleedShell>
