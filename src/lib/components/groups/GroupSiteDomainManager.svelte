<script>
	import { onMount, untrack } from 'svelte';
	import { replaceShallowState } from '#lib/client/navigation';
	import IconBadgeCheck from '@lucide/svelte/icons/badge-check';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconGlobe from '@lucide/svelte/icons/earth';
	import IconRefresh from '@lucide/svelte/icons/refresh-cw';
	import IconTrash from '@lucide/svelte/icons/trash';
	import DomainOrderSidebarSection from '#lib/components/groups/DomainOrderSidebarSection.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import {
		applyDomainOrderUpdate,
		buildSiteDomainDnsRecords,
		deriveDomainReturnBanner,
		describeSiteDomainStatus,
		filterVisibleDomainOrders,
		reconcileDomainOrderReturn,
		recoverDomainOrder as recoverStudioDomainOrder
	} from '#lib/groups/domainOrderStatus';
	import {
		buildMicrositeUrl,
		isReservedMicrositeSlug,
		normalizeMicrositeSlug
	} from '#lib/microsites/host';

	/** @type {Record<string, any>} */
	let {
		group,
		slug = $bindable(''),
		currentSlug = '',
		liveUrl = '',
		initialDomains = [],
		initialOrders = [],
		domainReturn = null,
		customDomainIngressEnabled = false
	} = $props();

	const uid = $props.id();
	const eyebrowLabelClass = 'text-surface-300 text-xs font-bold tracking-[0.18em] uppercase';
	const fieldControlClass =
		'input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 border-2';

	let availability = $state({
		state: 'current',
		label: 'Current',
		message: 'This is your included address.'
	});
	/** @type {any[]} */
	let domains = $state(untrack(() => (Array.isArray(initialDomains) ? [...initialDomains] : [])));
	/** @type {any[]} */
	let orders = $state(untrack(() => (Array.isArray(initialOrders) ? [...initialOrders] : [])));
	let purchaseDetailsOpen = $state(untrack(() => Boolean(domainReturn?.openPurchase)));
	/** @type {{ tone: 'success' | 'warning' | 'error', message: string } | null} */
	let returnBanner = $state(
		untrack(() =>
			domainReturn
				? deriveDomainReturnBanner({
						finalizeResult: domainReturn.finalizeResult,
						returnParams: domainReturn.returnParams,
						orders: Array.isArray(initialOrders) ? initialOrders : []
					})
				: null
		)
	);
	let loading = $state(false);
	let existingDomain = $state('');
	let verifying = $state('');
	let renewalBusy = $state('');
	let billingPortalBusy = $state('');
	let orderRecoveryBusy = $state('');
	let deleting = $state('');
	let notice = $state('');
	let error = $state('');

	const normalizedSlug = $derived(normalizeSlug(slug));
	const normalizedCurrentSlug = $derived(normalizeMicrositeSlug(currentSlug));
	const canonicalIncludedUrl = $derived(
		buildMicrositeUrl(normalizedCurrentSlug || normalizedSlug || group?.slug || 'yourgroup') ||
			'https://3fp.org'
	);
	const includedUrl = $derived(String(liveUrl || canonicalIncludedUrl).replace(/\/$/, ''));
	const includedHref = $derived(
		liveUrl && /^https?:\/\//i.test(String(liveUrl)) ? String(liveUrl) : canonicalIncludedUrl
	);
	const visibleOrders = $derived(filterVisibleDomainOrders(orders));

	function normalizeSlug(value) {
		return normalizeMicrositeSlug(value).slice(0, 40);
	}

	function handleSlugInput(event) {
		slug = normalizeSlug(event.currentTarget.value);
	}

	$effect(() => {
		const next = normalizedSlug;
		if (!next) {
			availability = {
				state: 'error',
				label: 'Required',
				message: 'Use letters and numbers only.'
			};
			return;
		}
		if (isReservedMicrositeSlug(next)) {
			availability = {
				state: 'taken',
				label: 'Reserved',
				message: 'That address is reserved by the app.'
			};
			return;
		}
		if (next === normalizedCurrentSlug) {
			availability = {
				state: 'current',
				label: 'Current',
				message: 'This is your included address.'
			};
			return;
		}
		availability = { state: 'checking', label: 'Checking', message: 'Checking availability…' };
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			try {
				const response = await fetch(
					`/api/groups/check-microsite-slug?slug=${encodeURIComponent(next)}&current_group_id=${encodeURIComponent(group.id)}`,
					{ signal: controller.signal }
				);
				const payload = await response.json().catch(() => ({}));
				if (!response.ok) throw new Error('Unable to check this address.');
				availability = payload.available
					? {
							state: 'available',
							label: payload.reason === 'current' ? 'Current' : 'Available',
							message:
								payload.reason === 'current'
									? 'This is your included address.'
									: 'Available. Publish to claim it.'
						}
					: {
							state: 'taken',
							label: payload.reason === 'reserved' ? 'Reserved' : 'Taken',
							message:
								payload.reason === 'reserved'
									? 'That address is reserved by the app.'
									: 'Another group already uses that address.'
						};
			} catch (cause) {
				if (cause?.name !== 'AbortError') {
					availability = {
						state: 'error',
						label: 'Try again',
						message: cause?.message || 'Unable to check this address.'
					};
				}
			}
		}, 250);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});

	async function request(path, options = {}) {
		const response = await fetch(path, options);
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(payload?.error || 'Request failed.');
		return payload?.data;
	}

	async function loadDomains() {
		loading = true;
		error = '';
		try {
			const data = await request(`/api/groups/${encodeURIComponent(group.slug)}/domains`);
			domains = Array.isArray(data?.domains) ? data.domains : [];
			if (Array.isArray(data?.orders)) {
				orders = data.orders;
			}
		} catch (cause) {
			error = cause?.message || 'Unable to load domains.';
		} finally {
			loading = false;
		}
	}

	async function reconcileReturnIfNeeded() {
		await reconcileDomainOrderReturn({
			groupSlug: group.slug,
			encodeSlug: true,
			domainReturn,
			alwaysRefresh: true,
			preserveParams: { view: 'address' },
			onReturnDetected: () => {
				purchaseDetailsOpen = true;
			},
			refresh: loadDomains,
			getOrders: () => orders,
			setBanner: (nextBanner) => {
				returnBanner = nextBanner;
			},
			replaceUrl: (cleanUrl) => void replaceShallowState(cleanUrl)
		});
	}

	/**
	 * @param {any} result
	 */
	async function handleOrderUpdated(result) {
		await applyDomainOrderUpdate({
			result,
			getOrders: () => orders,
			setOrders: (nextOrders) => {
				orders = nextOrders;
			},
			setBanner: (nextBanner) => {
				returnBanner = nextBanner;
			},
			refresh: loadDomains
		});
	}

	/**
	 * @param {any} orderItem
	 * @param {'retry' | 'refund'} action
	 */
	async function recoverDomainOrder(orderItem, action) {
		await recoverStudioDomainOrder(orderItem, action, {
			groupSlug: group.slug,
			encodeSlug: true,
			clearFeedback: () => {
				notice = '';
				error = '';
			},
			setBusy: (busyKey) => {
				orderRecoveryBusy = busyKey;
			},
			getOrders: () => orders,
			setOrders: (nextOrders) => {
				orders = nextOrders;
			},
			refresh: loadDomains,
			setBanner: (nextBanner) => {
				returnBanner = nextBanner;
			},
			onError: (message) => {
				error = message;
			}
		});
	}

	async function attachDomain() {
		notice = '';
		error = '';
		if (!existingDomain.trim()) {
			error = 'Enter the domain you already own.';
			return;
		}
		try {
			loading = true;
			const data = await request(`/api/groups/${encodeURIComponent(group.slug)}/domains`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ domain: existingDomain })
			});
			existingDomain = '';
			notice =
				Array.isArray(data?.instructions?.records) && data.instructions.records.length
					? 'Domain connected. Add the DNS records below, then verify.'
					: data?.instructions?.title || 'Domain connected.';
			await loadDomains();
		} catch (cause) {
			error = cause?.message || 'Unable to connect this domain.';
		} finally {
			loading = false;
		}
	}

	async function verifyDomain(domain) {
		notice = '';
		error = '';
		try {
			verifying = domain;
			const data = await request(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/${encodeURIComponent(domain)}/verify`,
				{ method: 'POST' }
			);
			notice =
				data?.domain?.status === 'active'
					? `${domain} is verified and active.`
					: `${domain} is not active yet. Check the DNS steps and try again.`;
			await loadDomains();
		} catch (cause) {
			error = cause?.message || 'Unable to verify this domain.';
		} finally {
			verifying = '';
		}
	}

	async function toggleRenewal(domain, autoRenew) {
		notice = '';
		error = '';
		try {
			renewalBusy = domain;
			await request(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/${encodeURIComponent(domain)}/renewal`,
				{
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ autoRenew })
				}
			);
			notice = autoRenew ? `Auto-renew enabled for ${domain}.` : `Auto-renew paused for ${domain}.`;
			await loadDomains();
		} catch (cause) {
			error = cause?.message || 'Unable to update renewal.';
		} finally {
			renewalBusy = '';
		}
	}

	async function openBillingPortal(domain) {
		notice = '';
		error = '';
		try {
			billingPortalBusy = domain;
			const data = await request(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/${encodeURIComponent(domain)}/billing-portal`,
				{ method: 'POST' }
			);
			if (!data?.billingPortalUrl) {
				throw new Error('Unable to open Stripe Billing Portal.');
			}
			window.location.assign(data.billingPortalUrl);
		} catch (cause) {
			error = cause?.message || 'Unable to open billing portal.';
		} finally {
			billingPortalBusy = '';
		}
	}

	async function removeDomain(domain) {
		if (!confirm(`Remove ${domain} from this website?`)) return;
		notice = '';
		error = '';
		try {
			deleting = domain;
			await request(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/${encodeURIComponent(domain)}`,
				{ method: 'DELETE' }
			);
			notice = `${domain} was removed.`;
			await loadDomains();
		} catch (cause) {
			error = cause?.message || 'Unable to remove this domain.';
		} finally {
			deleting = '';
		}
	}

	const asText = (value) => String(value ?? '').trim();

	onMount(() => {
		void reconcileReturnIfNeeded();
	});
</script>

<div class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(22rem,0.7fr)]">
	<div class="grid content-start gap-4">
		<section
			class="border-surface-700 bg-surface-900 border-t-primary-500 grid gap-4 border border-t-4 p-4 sm:p-5"
		>
			<div class="flex items-start justify-between gap-3">
				<div class="min-w-0">
					<p class={eyebrowLabelClass}>Included address</p>
					<h2 class="text-surface-50! mt-1 text-xl font-black uppercase">
						Your website already has a home
					</h2>
					<p class="text-surface-300 mt-1 text-sm">
						Keep this simple address forever, even if you add a custom domain.
					</p>
				</div>
				<IconGlobe class="text-primary-500 h-7 w-7 shrink-0" />
			</div>
			<a
				class="btn preset-outlined-surface-500 border-surface-500 text-surface-50 w-fit max-w-full border-2"
				href={includedHref}
				target="_blank"
				rel="noreferrer"
				><span class="truncate">{includedUrl}</span><IconExternalLink class="h-4 w-4 shrink-0" /></a
			>
			<div class="flex flex-col gap-1.5">
				<label for="{uid}-included-slug" class={eyebrowLabelClass}>
					Change the included address
				</label>
				<div class="flex items-center gap-2">
					<input
						id="{uid}-included-slug"
						class="{fieldControlClass} min-w-0 flex-1"
						value={slug}
						oninput={handleSlugInput}
						maxlength="40"
						inputmode="url"
						autocomplete="off"
					/><span
						class="badge {availability.state === 'available' || availability.state === 'current'
							? 'bg-success-500 text-surface-950'
							: availability.state === 'checking'
								? 'bg-warning-500 text-surface-950'
								: 'bg-error-500 text-surface-950'}">{availability.label}</span
					>
				</div>
				<span class="text-surface-300 text-xs">{availability.message}</span>
			</div>
		</section>

		<section class="border-surface-700 bg-surface-900 grid gap-4 border p-4 sm:p-5">
			<div>
				<h2 class="text-surface-50! text-xl font-black uppercase">Connect a domain you own</h2>
				<p class="text-surface-300 mt-1 text-sm">
					{#if customDomainIngressEnabled}
						Enter the plain domain—no https:// or page path.
					{:else}
						New custom domain connections are paused while custom-domain HTTPS routing finishes
						rollout.
					{/if}
				</p>
			</div>
			{#if customDomainIngressEnabled}
				<div class="flex flex-col gap-1.5">
					<label for="{uid}-existing-domain" class={eyebrowLabelClass}>Existing domain</label>
					<div class="flex flex-col gap-2 sm:flex-row">
						<input
							id="{uid}-existing-domain"
							class="{fieldControlClass} min-w-0 flex-1"
							bind:value={existingDomain}
							placeholder="yourgroup.org"
							inputmode="url"
						/><button
							class="btn preset-filled-primary-500"
							type="button"
							onclick={attachDomain}
							disabled={loading}>Connect</button
						>
					</div>
				</div>
			{:else}
				<div
					class="border-surface-600 bg-surface-950 text-surface-200 grid gap-2 border p-3.5 text-sm"
					role="status"
				>
					<p class="m-0 leading-snug">
						Share your live included address today:
						<a
							class="text-primary-400 font-bold wrap-anywhere underline"
							href={canonicalIncludedUrl}
							target="_blank"
							rel="noreferrer">{canonicalIncludedUrl}</a
						>. Existing domains below can still be verified, renewed, or removed.
					</p>
				</div>
			{/if}
			{#if notice}
				<div
					class="bg-success-500 text-surface-950 flex items-center gap-2 px-4 py-3 text-sm font-medium"
					role="status"
				>
					<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>{notice}</span>
				</div>
			{/if}
			{#if error}
				<div
					class="bg-error-500 text-surface-950 flex items-center gap-2 px-4 py-3 text-sm font-medium"
					role="alert"
				>
					<IconCircleAlert class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>{error}</span>
				</div>
			{/if}
		</section>

		{#if loading && domains.length === 0}
			<div class="border-surface-700 bg-surface-900 text-surface-300 border p-5 text-sm">
				Loading connected domains…
			</div>
		{/if}

		{#each domains as row (row.domain)}
			{@const records = buildSiteDomainDnsRecords(row, { includeRoutingRecords: true })}
			{@const isRegistered = row.source === 'registered'}
			{@const isActive = row.status === 'active'}
			{@const badge = describeSiteDomainStatus(row, { variant: 'solid' })}
			<article class="border-surface-700 bg-surface-900 grid gap-3 border p-4">
				<div class="flex flex-wrap items-start justify-between gap-3">
					<div class="min-w-0">
						<div class="flex flex-wrap items-center gap-2">
							<p class="text-surface-50 m-0 font-bold wrap-anywhere">{row.domain}</p>
							<span class="badge {badge.className}">{badge.label}</span>
							{#if isRegistered && row.auto_renew}
								<span class="badge border-surface-500 bg-surface-950 text-surface-50 border">
									Auto-renew
								</span>
							{/if}
						</div>
						<p class="text-surface-300 m-0 mt-1 text-xs">
							{isRegistered ? 'Purchased here' : 'Connected domain'}
						</p>
					</div>
					<div class="flex flex-wrap gap-1.5">
						{#if !isActive}
							<button
								class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
								type="button"
								onclick={() => verifyDomain(row.domain)}
								disabled={verifying === row.domain}
							>
								<IconRefresh
									class="h-4 w-4 {verifying === row.domain ? 'motion-safe:animate-spin' : ''}"
								/>
								Verify
							</button>
						{/if}
						{#if isRegistered}
							<button
								class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
								type="button"
								onclick={() => {
									if (
										row.auto_renew &&
										!confirm(
											`Pause automatic renewal for ${row.domain}? The domain may expire unless you renew it manually.`
										)
									)
										return;
									void toggleRenewal(row.domain, !row.auto_renew);
								}}
								disabled={renewalBusy === row.domain}
							>
								{row.auto_renew ? 'Pause renewal' : 'Auto-renew'}
							</button>
							<button
								class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
								type="button"
								onclick={() => void openBillingPortal(row.domain)}
								disabled={billingPortalBusy === row.domain}
							>
								<IconCreditCard class="h-4 w-4" />
								{billingPortalBusy === row.domain ? 'Opening…' : 'Update card'}
							</button>
						{/if}
						<button
							class="btn btn-icon btn-sm bg-error-500 text-surface-950"
							type="button"
							onclick={() => removeDomain(row.domain)}
							disabled={deleting === row.domain}
							aria-label={`Remove ${row.domain}`}
						>
							<IconTrash class="h-4 w-4" />
						</button>
					</div>
				</div>

				{#if asText(row.last_error)}
					<div
						role="alert"
						class="bg-error-500 text-surface-950 flex items-start gap-2 px-3 py-2.5 text-xs font-medium"
					>
						<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
						<span>{row.last_error}</span>
					</div>
				{/if}

				{#if records.length}
					<details class="border-warning-500 bg-surface-950 border-2">
						<summary class="text-surface-50 cursor-pointer p-3 text-sm font-bold uppercase">
							DNS steps ({records.length})
						</summary>
						<div class="grid gap-2 px-3 pb-3">
							{#each records as record}
								<div
									class="border-surface-700 bg-surface-900 grid gap-2 border p-3 text-xs sm:grid-cols-[4rem_minmax(0,1fr)_auto] sm:items-center"
								>
									<span class="text-primary-500 font-mono font-bold">{record.type}</span>
									<div class="min-w-0">
										<p class="text-surface-50 m-0 font-mono">Name: {record.host}</p>
										<p class="text-surface-300 m-0 font-mono break-all">Value: {record.value}</p>
										{#if record.reason}
											<p class="text-surface-300 m-0 mt-1">{record.reason}</p>
										{/if}
									</div>
									<div class="flex gap-1.5">
										<CopyStatusButton
											class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
											value={record.host}
											label="Copy name"
											copiedLabel="Copied"
											showIcon={false}
											ariaLabel={`Copy name for ${record.type} record ${record.host}`}
											successMessage={`Copied ${record.type} record name ${record.host}.`}
											errorMessage="Unable to copy that value."
											onError={() => (error = 'Unable to copy that value.')}
										/><CopyStatusButton
											class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
											value={record.value}
											label="Value"
											copiedLabel="Copied"
											ariaLabel={`Copy value for ${record.type} record ${record.host}`}
											successMessage={`Copied ${record.type} record value for ${record.host}.`}
											errorMessage="Unable to copy that value."
											onError={() => (error = 'Unable to copy that value.')}
										/>
									</div>
								</div>
							{/each}
						</div>
					</details>
				{/if}
			</article>
		{/each}
	</div>

	<LandmarkAside class="grid content-start gap-4" ariaLabelledby="domain-setup-title">
		<DomainOrderSidebarSection
			{group}
			bind:purchaseOpen={purchaseDetailsOpen}
			{returnBanner}
			{visibleOrders}
			{orderRecoveryBusy}
			{customDomainIngressEnabled}
			initialSearchQuery={currentSlug || group.slug || ''}
			returnPath={`/groups/${group.slug}/manage/presence?view=address&domain_payment=return`}
			purchaseSummary="Find and buy a domain"
			domainLabelClass="min-w-0 wrap-anywhere"
			pausedNoticeTestId="domain-purchase-paused-notice"
			pausedCopy="New domain purchases are paused while custom-domain HTTPS routing finishes rollout. Your club’s included website address works right now at no cost:"
			includedUrl={canonicalIncludedUrl}
			onOrderUpdated={handleOrderUpdated}
			onRecoverOrder={recoverDomainOrder}
		>
			<div class="border-surface-700 bg-surface-900 border-t-secondary-500 border border-t-4 p-4">
				<div class="flex items-center gap-2">
					<IconBadgeCheck class="text-primary-500 h-5 w-5" />
					<p id="domain-setup-title" class="text-surface-50 m-0 font-bold uppercase">
						Domain setup, translated
					</p>
				</div>
				<ol class="text-surface-50 mt-3 grid gap-2 text-sm">
					<li>1. Connect the domain here.</li>
					<li>2. Copy the DNS records to your provider.</li>
					<li>3. Come back and click Verify.</li>
				</ol>
				<p class="text-surface-300 mt-3 mb-0 text-xs">
					DNS updates can take a little while. Your included address stays live throughout.
				</p>
			</div>
		</DomainOrderSidebarSection>
	</LandmarkAside>
</div>
