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
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import DomainPurchasePanel from '#lib/components/groups/DomainPurchasePanel.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import {
		deriveDomainReturnBanner,
		filterVisibleDomainOrders,
		parseDomainReturnParams,
		stripDomainReturnQueryParams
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
	let purchaseDetailsOpen = $state(
		untrack(() => Boolean(customDomainIngressEnabled && domainReturn?.openPurchase))
	);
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
	let clientReady = $state(false);

	/**
	 * @typedef {{
	 *   title: string;
	 *   description?: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   tone?: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }} ConfirmDialogState
	 */

	let confirmDialogOpen = $state(false);
	/** @type {ConfirmDialogState} */
	let confirmDialogConfig = $state({
		title: 'Confirm action',
		description: '',
		details: [],
		warning: '',
		confirmLabel: 'Confirm',
		busyLabel: '',
		cancelLabel: 'Cancel',
		tone: 'danger',
		returnFocusEl: null,
		onConfirm: () => {}
	});

	/**
	 * @param {ConfirmDialogState} config
	 */
	function openConfirmDialog(config) {
		confirmDialogConfig = {
			title: config.title,
			description: config.description || '',
			details: Array.isArray(config.details) ? config.details : [],
			warning: config.warning || '',
			confirmLabel: config.confirmLabel || 'Confirm',
			busyLabel: config.busyLabel || '',
			cancelLabel: config.cancelLabel || 'Cancel',
			tone: config.tone || 'danger',
			returnFocusEl:
				config.returnFocusEl instanceof HTMLElement
					? config.returnFocusEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null,
			onConfirm: config.onConfirm
		};
		confirmDialogOpen = true;
	}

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
		if (typeof window === 'undefined') {
			await loadDomains();
			return;
		}
		const returnParams = parseDomainReturnParams(window.location.href);
		const shouldHandleReturn = returnParams.hasDomainReturn || Boolean(domainReturn?.openPurchase);
		if (shouldHandleReturn && customDomainIngressEnabled) {
			purchaseDetailsOpen = true;
		}

		/** @type {any} */
		let finalizeResult = domainReturn?.finalizeResult || null;
		if (returnParams.paymentIntentId && !domainReturn?.reconciled) {
			try {
				finalizeResult = await request(
					`/api/groups/${encodeURIComponent(group.slug)}/domains/finalize-payment-intent`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ payment_intent_id: returnParams.paymentIntentId })
					}
				);
			} catch (cause) {
				finalizeResult = {
					ok: false,
					reason: 'reconcile_error',
					error: cause?.message || 'Unable to verify domain payment.'
				};
			}
		}

		await loadDomains();

		if (shouldHandleReturn) {
			const nextBanner = deriveDomainReturnBanner({
				finalizeResult,
				returnParams: returnParams.hasDomainReturn
					? returnParams
					: domainReturn?.returnParams || null,
				orders
			});
			if (nextBanner) {
				returnBanner = nextBanner;
			}
			if (returnParams.hasDomainReturn) {
				const cleanUrl = stripDomainReturnQueryParams(window.location.href, { view: 'address' });
				void replaceShallowState(cleanUrl);
			}
		}
	}

	/**
	 * @param {any} result
	 */
	async function handleOrderUpdated(result) {
		if (result?.order) {
			orders = [result.order, ...orders.filter((item) => item?.id !== result.order.id)];
			const nextBanner = deriveDomainReturnBanner({ finalizeResult: result, orders });
			if (nextBanner) {
				returnBanner = nextBanner;
			}
		}
		await loadDomains();
	}

	/**
	 * @param {any} orderItem
	 * @param {HTMLElement | null} [triggerEl]
	 */
	function requestRefundDomainOrder(orderItem, triggerEl = null) {
		if (!orderItem?.id || Boolean(orderRecoveryBusy)) return;
		openConfirmDialog({
			title: 'Refund domain payment?',
			description: `Check registrar status for ${orderItem.domain} and refund the payment if the domain was not purchased?`,
			details: [{ label: 'Domain', value: orderItem.domain }],
			warning:
				'If the domain was not registered, the payment will be refunded and this order will be closed.',
			confirmLabel: 'Refund payment',
			busyLabel: 'Refunding…',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: triggerEl,
			onConfirm: () => recoverDomainOrder(orderItem, 'refund')
		});
	}

	/**
	 * @param {any} orderItem
	 * @param {'retry' | 'refund'} action
	 */
	async function recoverDomainOrder(orderItem, action) {
		if (!orderItem?.id || Boolean(orderRecoveryBusy)) return;
		notice = '';
		error = '';
		try {
			orderRecoveryBusy = `${orderItem.id}:${action}`;
			const response = await fetch(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/orders/${encodeURIComponent(orderItem.id)}/recover`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action })
				}
			);
			const payload = await response.json().catch(() => ({}));
			const result = payload?.data || null;
			if (result?.order) {
				orders = [result.order, ...orders.filter((item) => item?.id !== result.order.id)];
			}
			await loadDomains();
			if (result) {
				const nextBanner = deriveDomainReturnBanner({ finalizeResult: result, orders });
				if (nextBanner) {
					returnBanner = nextBanner;
				}
			}
			if (!response.ok) {
				throw new Error(payload?.error || result?.error || 'Unable to recover domain order.');
			}
		} catch (cause) {
			error = cause?.message || 'Unable to recover domain order.';
		} finally {
			orderRecoveryBusy = '';
		}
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

	/**
	 * @param {string} domain
	 * @param {HTMLElement | null} [triggerEl]
	 */
	function requestPauseRenewal(domain, triggerEl = null) {
		if (!domain || renewalBusy === domain) return;
		openConfirmDialog({
			title: 'Pause automatic renewal?',
			description: `Pause automatic renewal for ${domain}? The domain may expire unless you renew it manually.`,
			details: [{ label: 'Domain', value: domain }],
			confirmLabel: 'Pause renewal',
			busyLabel: 'Pausing…',
			cancelLabel: 'Cancel',
			tone: 'warning',
			returnFocusEl: triggerEl,
			onConfirm: () => toggleRenewal(domain, false)
		});
	}

	/**
	 * @param {string} domain
	 * @param {HTMLElement | null} [triggerEl]
	 */
	function requestRemoveDomain(domain, triggerEl = null) {
		if (!domain || deleting === domain) return;
		openConfirmDialog({
			title: 'Remove custom domain?',
			description: `Remove ${domain} from this website? Visitors using this address will no longer reach your group website.`,
			details: [{ label: 'Domain', value: domain }],
			warning: 'Your included 3FP website address will stay live.',
			confirmLabel: 'Remove domain',
			busyLabel: 'Removing…',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: triggerEl,
			onConfirm: () => removeDomain(domain)
		});
	}

	async function removeDomain(domain) {
		if (!domain || deleting === domain) return;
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
	const asArray = (value) => (Array.isArray(value) ? value : []);
	const trimDot = (value) => asText(value).replace(/\.$/, '');

	function domainStatusBadge(row) {
		if (row?.status === 'active') {
			return { label: 'Live', className: 'bg-success-500 text-surface-950' };
		}
		if (row?.status === 'failed') {
			return { label: 'Failed', className: 'bg-error-500 text-surface-950' };
		}
		if (row?.source === 'registered') {
			return { label: 'Provisioning', className: 'bg-warning-500 text-surface-950' };
		}
		return { label: 'DNS needed', className: 'bg-warning-500 text-surface-950' };
	}

	function displayHost(host, domain) {
		const cleanHost = trimDot(host).toLowerCase();
		const cleanDomain = trimDot(domain).toLowerCase();
		if (cleanHost === cleanDomain) return '@';
		return cleanHost.endsWith(`.${cleanDomain}`)
			? cleanHost.slice(0, -(cleanDomain.length + 1))
			: trimDot(host);
	}

	function dnsRecords(row) {
		const domain = asText(row?.domain).toLowerCase();
		if (!domain || row?.status === 'active') return [];
		/** @type {Array<{ type: string, host: string, value: string, reason: string }>} */
		const records = [];
		const seen = new Set();
		const add = (type, name, value, reason = '') => {
			const next = {
				type: asText(type).toUpperCase() || 'TXT',
				host: displayHost(name || domain, domain),
				value: trimDot(value),
				reason: asText(reason)
			};
			const key = `${next.type}|${next.host}|${next.value}`;
			if (!next.value || seen.has(key)) return;
			seen.add(key);
			records.push(next);
		};
		for (const record of asArray(row?.verification)) {
			add(record?.type || 'TXT', record?.domain || domain, record?.value, record?.reason);
		}
		const config = row?.dns_config || {};
		const ipv4 = asArray(config?.recommendedIPv4).sort(
			(left, right) => Number(left?.rank || 999) - Number(right?.rank || 999)
		)[0]?.value?.[0];
		const cname = asArray(config?.recommendedCNAME).sort(
			(left, right) => Number(left?.rank || 999) - Number(right?.rank || 999)
		)[0]?.value;
		if (asText(config?.configuredBy).toUpperCase() === 'CNAME' && cname)
			add('CNAME', domain, cname, 'Routes this address to the website.');
		else if (ipv4) add('A', domain, ipv4, 'Routes this address to the website.');
		else if (cname) add('CNAME', domain, cname, 'Routes this address to the website.');
		return records;
	}

	onMount(() => {
		clientReady = true;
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

		{#if customDomainIngressEnabled}
			<section class="border-surface-700 bg-surface-900 grid gap-4 border p-4 sm:p-5">
				<div>
					<h2 class="text-surface-50! text-xl font-black uppercase">Connect a domain you own</h2>
					<p class="text-surface-300 mt-1 text-sm">
						Enter the plain domain—no https:// or page path.
					</p>
				</div>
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
			</section>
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

		{#if loading && domains.length === 0}
			<div class="border-surface-700 bg-surface-900 text-surface-300 border p-5 text-sm">
				Loading connected domains…
			</div>
		{/if}

		{#each domains as row (row.domain)}
			{@const records = dnsRecords(row)}
			{@const isRegistered = row.source === 'registered'}
			{@const isActive = row.status === 'active'}
			{@const badge = domainStatusBadge(row)}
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
								onclick={(event) => {
									if (row.auto_renew) {
										requestPauseRenewal(row.domain, event.currentTarget);
										return;
									}
									void toggleRenewal(row.domain, true);
								}}
								disabled={renewalBusy === row.domain}
							>
								{renewalBusy === row.domain
									? row.auto_renew
										? 'Pausing…'
										: 'Enabling…'
									: row.auto_renew
										? 'Pause renewal'
										: 'Auto-renew'}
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
							onclick={(event) => requestRemoveDomain(row.domain, event.currentTarget)}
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

	<LandmarkAside class="grid content-start gap-4" ariaLabel="Domain setup and status">
		{#if returnBanner}
			<div
				role={returnBanner.tone === 'error' ? 'alert' : 'status'}
				class="text-surface-950 flex items-start gap-2.5 px-4 py-3 text-sm font-medium {returnBanner.tone ===
				'success'
					? 'bg-success-500'
					: returnBanner.tone === 'warning'
						? 'bg-warning-500'
						: 'bg-error-500'}"
			>
				{#if returnBanner.tone === 'success'}
					<IconCheck class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				{:else if returnBanner.tone === 'warning'}
					<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				{:else}
					<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				{/if}
				<p class="m-0 min-w-0 leading-snug">{returnBanner.message}</p>
			</div>
		{/if}

		{#if visibleOrders.length}
			<section
				aria-label="Domain registration orders"
				class="border-surface-700 bg-surface-900 border-t-tertiary-500 grid gap-3 border border-t-4 p-4"
			>
				<p class="{eyebrowLabelClass} m-0">Domain order status</p>
				<div class="grid gap-2">
					{#each visibleOrders as orderItem (orderItem.id)}
						<article class="border-surface-700 bg-surface-950 grid gap-1.5 border p-3 text-xs">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="text-surface-50 min-w-0 font-bold wrap-anywhere"
									>{orderItem.domain}</span
								>
								<span
									class="badge {orderItem.tone === 'success'
										? 'bg-success-500 text-surface-950'
										: orderItem.tone === 'warning'
											? 'bg-warning-500 text-surface-950'
											: 'bg-error-500 text-surface-950'}"
								>
									{orderItem.badgeLabel}
								</span>
							</div>
							<p class="text-surface-300 m-0 leading-snug">{orderItem.summary}</p>
							{#if orderItem.canRetry || orderItem.canRefund}
								<div class="mt-1 flex flex-wrap gap-1.5">
									{#if orderItem.canRetry}
										<button
											class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
											type="button"
											onclick={() => void recoverDomainOrder(orderItem, 'retry')}
											disabled={Boolean(orderRecoveryBusy)}
										>
											<IconRefresh
												class="h-3.5 w-3.5 {orderRecoveryBusy === `${orderItem.id}:retry`
													? 'motion-safe:animate-spin'
													: ''}"
											/>
											{orderRecoveryBusy === `${orderItem.id}:retry`
												? 'Checking…'
												: 'Reconcile / retry'}
										</button>
									{/if}
									{#if orderItem.canRefund}
										<button
											class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
											type="button"
											onclick={(event) => requestRefundDomainOrder(orderItem, event.currentTarget)}
											disabled={Boolean(orderRecoveryBusy)}
										>
											{orderRecoveryBusy === `${orderItem.id}:refund`
												? 'Refunding…'
												: 'Refund payment'}
										</button>
									{/if}
								</div>
							{/if}
						</article>
					{/each}
				</div>
			</section>
		{/if}

		{#if customDomainIngressEnabled || domains.length > 0}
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
		{/if}

		{#if customDomainIngressEnabled}
			<details
				bind:open={purchaseDetailsOpen}
				class="border-surface-700 bg-surface-900 border-t-primary-500 border border-t-4"
			>
				<summary class="text-surface-50 cursor-pointer p-4 font-bold uppercase">
					Find and buy a domain
				</summary>
				<div class="border-surface-800 border-t-2 p-4">
					<DomainPurchasePanel
						groupSlug={group.slug}
						initialSearchQuery={currentSlug || group.slug || ''}
						defaultContact={{
							email: group.public_contact_email || group.contact_email || '',
							city: group.city || '',
							state: group.state_region || '',
							country: 'US'
						}}
						returnPath={`/groups/${group.slug}/manage/presence?view=address&domain_payment=return`}
						title="Find a domain"
						onOrderUpdated={handleOrderUpdated}
					/>
				</div>
			</details>
		{:else}
			<div
				data-testid="domain-purchase-paused-notice"
				role="status"
				class="border-warning-500 bg-surface-900 border-t-warning-500 flex items-start gap-3 border border-t-4 p-4 text-sm"
			>
				<IconTriangleAlert class="text-warning-500 mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
				<div class="grid min-w-0 gap-1.5">
					<p class="text-surface-50 m-0 font-bold uppercase">
						Custom domains are temporarily paused
					</p>
					<p class="text-surface-200 m-0 leading-snug">
						New domain connections and purchases are paused while custom-domain HTTPS routing
						finishes rollout. Your included website address stays live at no cost, and any existing
						domains can still be verified, renewed, or removed.
					</p>
				</div>
			</div>
		{/if}
	</LandmarkAside>
</div>

{#if clientReady}
	<ConfirmDialog
		bind:open={confirmDialogOpen}
		title={confirmDialogConfig.title}
		description={confirmDialogConfig.description}
		details={confirmDialogConfig.details}
		warning={confirmDialogConfig.warning}
		confirmLabel={confirmDialogConfig.confirmLabel}
		busyLabel={confirmDialogConfig.busyLabel}
		cancelLabel={confirmDialogConfig.cancelLabel}
		tone={confirmDialogConfig.tone}
		returnFocusEl={confirmDialogConfig.returnFocusEl}
		onConfirm={confirmDialogConfig.onConfirm}
	/>
{/if}
