<script>
	import { onDestroy, tick, untrack } from 'svelte';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import {
		deriveDomainReturnBanner,
		describeDomainOrder,
		normalizeDomainContactInformation,
		validateDomainContactInformation
	} from '#lib/groups/domainOrderStatus';

	/**
	 * @param {string} publishableKey
	 * @param {Record<string, any>} [options]
	 */
	async function defaultLoadStripeClient(publishableKey, options) {
		const { loadStripe } = await import('@stripe/stripe-js');
		return loadStripe(publishableKey, options);
	}

	/** @type {Record<string, any>} */
	let {
		groupSlug,
		initialSearchQuery = '',
		defaultContact = {},
		returnPath = '',
		title = 'Buy Domain',
		onOrderUpdated = null,
		loadStripeClient = defaultLoadStripeClient,
		initialSelectedQuote = null,
		initialCheckoutStep = 'contact'
	} = $props();

	const uid = $props.id();
	const eyebrowLabelClass = 'text-surface-300 text-xs font-bold tracking-[0.18em] uppercase';
	const fieldControlClass =
		'input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 w-full border-2';

	function asText(value) {
		if (value === null || value === undefined) return '';
		return String(value).trim();
	}

	function buildInitialContact(raw) {
		const normalized = normalizeDomainContactInformation(raw);
		return {
			...normalized,
			country: normalized.country || 'US'
		};
	}

	let domainSearchQuery = $state(untrack(() => asText(initialSearchQuery)));
	let domainSearchBusy = $state(false);
	/** @type {any[]} */
	let domainSearchResults = $state([]);
	/** @type {any} */
	let selectedDomainQuote = $state(untrack(() => initialSelectedQuote));
	/** @type {'contact' | 'payment'} */
	let checkoutStep = $state(
		untrack(() => (initialCheckoutStep === 'payment' ? 'payment' : 'contact'))
	);
	let domainCheckoutBusy = $state(false);
	let domainPreparingPayment = $state(false);
	let domainPaymentFormReady = $state(false);
	let domainPaymentComplete = $state(false);
	/** @type {HTMLDivElement | null} */
	let domainPaymentElementHost = $state(null);
	/** @type {HTMLDivElement | null} */
	let paymentStepHeaderEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let editContactButtonEl = $state(null);
	let domainPaymentReturnUrl = $state('');
	let domainPaymentIntentId = $state('');
	/** @type {{ tone: 'success' | 'warning' | 'error', message: string } | null} */
	let statusBanner = $state(null);
	/** @type {any} */
	let liveOrder = $state(null);
	let registrarContact = $state(untrack(() => buildInitialContact(defaultContact)));

	/** @type {any} */
	let domainStripe = null;
	/** @type {any} */
	let domainElements = null;
	/** @type {any} */
	let domainPaymentElement = null;

	const describedLiveOrder = $derived(liveOrder ? describeDomainOrder(liveOrder) : null);
	const canSubmitPayment = $derived(
		checkoutStep === 'payment' &&
			domainPaymentFormReady &&
			domainPaymentComplete &&
			!domainPreparingPayment &&
			!domainCheckoutBusy
	);
	const contactSummaryName = $derived(
		[asText(registrarContact.firstName), asText(registrarContact.lastName)]
			.filter(Boolean)
			.join(' ')
	);
	const contactSummaryAddress = $derived(
		[
			asText(registrarContact.address1),
			asText(registrarContact.address2),
			[asText(registrarContact.city), asText(registrarContact.state)].filter(Boolean).join(', '),
			asText(registrarContact.zip),
			asText(registrarContact.country).toUpperCase()
		]
			.filter(Boolean)
			.join(' · ')
	);

	/**
	 * @param {'success' | 'warning' | 'error' | null} tone
	 * @param {string} [message]
	 */
	function setStatus(tone, message = '') {
		const trimmed = asText(message);
		if (!tone || !trimmed) {
			statusBanner = null;
			return;
		}
		statusBanner = { tone, message: trimmed };
	}

	function formatUsd(cents) {
		const amount = Number(cents);
		return new Intl.NumberFormat(undefined, {
			style: 'currency',
			currency: 'USD'
		}).format((Number.isFinite(amount) ? amount : 0) / 100);
	}

	function buildDomainCheckoutPayload(normalizedContact = registrarContact) {
		/** @type {Record<string, any>} */
		const payload = {
			domain: asText(selectedDomainQuote?.domain).toLowerCase(),
			contactInformation: normalizedContact
		};
		const normalizedReturnPath = asText(returnPath);
		if (normalizedReturnPath.startsWith('/')) {
			payload.returnPath = normalizedReturnPath;
		}
		return payload;
	}

	function teardownDomainPaymentElement() {
		try {
			domainPaymentElement?.destroy?.();
		} catch {
			// Ignore teardown issues on unmounted Stripe Elements.
		}
		domainPaymentElement = null;
		domainElements = null;
		domainStripe = null;
		domainPaymentFormReady = false;
		domainPaymentComplete = false;
		domainPaymentReturnUrl = '';
		domainPaymentIntentId = '';
	}

	async function searchDomains() {
		setStatus(null);
		liveOrder = null;
		domainSearchBusy = true;
		try {
			const response = await fetch(`/api/groups/${encodeURIComponent(groupSlug)}/domains/search`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ query: domainSearchQuery })
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to search domains.');
			}
			domainSearchResults = Array.isArray(payload?.data?.results) ? payload.data.results : [];
			if (
				!selectedDomainQuote ||
				!domainSearchResults.some((row) => row?.domain === selectedDomainQuote?.domain)
			) {
				teardownDomainPaymentElement();
				selectedDomainQuote = null;
				checkoutStep = 'contact';
			}
			if (!domainSearchResults.length) {
				setStatus('warning', 'No available domains found for this search right now.');
			}
		} catch (error) {
			setStatus('error', error?.message || 'Unable to search domains.');
		} finally {
			domainSearchBusy = false;
		}
	}

	function selectDomainQuote(row) {
		const nextDomain = asText(row?.domain).toLowerCase();
		const previousDomain = asText(selectedDomainQuote?.domain).toLowerCase();
		selectedDomainQuote = row || null;
		liveOrder = null;
		if (nextDomain !== previousDomain) {
			teardownDomainPaymentElement();
			checkoutStep = 'contact';
		}
		setStatus(null);
	}

	async function editContactDetails() {
		teardownDomainPaymentElement();
		checkoutStep = 'contact';
		setStatus(null);
		await tick();
		const activeEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		if (!activeEl || activeEl === document.body || !activeEl.isConnected) {
			const firstNameInput = document.getElementById(`${uid}-first-name`);
			if (firstNameInput instanceof HTMLElement && firstNameInput.isConnected) {
				firstNameInput.focus({ preventScroll: true });
			}
		}
	}

	async function continueToDomainPayment() {
		const domain = asText(selectedDomainQuote?.domain).toLowerCase();
		if (!domain) {
			setStatus('error', 'Select a domain first.');
			return false;
		}

		const validation = validateDomainContactInformation(registrarContact);
		registrarContact = {
			...registrarContact,
			...validation.value,
			country: validation.value.country || registrarContact.country
		};
		if (!validation.ok) {
			setStatus('error', validation.error);
			return false;
		}

		domainPreparingPayment = true;
		setStatus(null);
		liveOrder = null;
		let movedToPaymentStep = false;
		try {
			teardownDomainPaymentElement();
			const response = await fetch(
				`/api/groups/${encodeURIComponent(groupSlug)}/domains/create-payment-intent`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(buildDomainCheckoutPayload(validation.value))
				}
			);
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to prepare domain payment.');
			}
			if (
				!payload?.clientSecret ||
				!payload?.publishableKey ||
				!payload?.connectedAccountId ||
				!payload?.returnUrl
			) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			const stripeClient = await loadStripeClient(payload.publishableKey, {
				stripeAccount: payload.connectedAccountId
			});
			if (!stripeClient) throw new Error('Stripe.js failed to load.');

			domainStripe = stripeClient;
			domainPaymentIntentId = asText(payload.paymentIntentId);
			domainPaymentReturnUrl = asText(payload.returnUrl);
			checkoutStep = 'payment';

			await tick();
			if (!domainPaymentElementHost) {
				throw new Error('Payment form container is not ready yet.');
			}

			domainElements = domainStripe.elements({
				clientSecret: payload.clientSecret,
				appearance: {
					theme: 'night',
					variables: {
						colorPrimary: '#f4ff00',
						colorBackground: '#09090b',
						colorText: '#fafafa',
						colorDanger: '#ef4444',
						fontFamily: 'inherit',
						borderRadius: '0px'
					}
				}
			});
			domainPaymentElement = domainElements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			domainPaymentElement.on('change', (/** @type {any} */ event) => {
				domainPaymentComplete = Boolean(event?.complete);
				if (event?.error?.message) {
					setStatus('error', event.error.message);
				} else if (domainPaymentComplete && statusBanner?.tone === 'error') {
					setStatus(null);
				}
			});
			domainPaymentElement.mount(domainPaymentElementHost);
			domainPaymentFormReady = true;
			movedToPaymentStep = true;
			return true;
		} catch (error) {
			teardownDomainPaymentElement();
			checkoutStep = 'contact';
			setStatus('error', error?.message || 'Unable to prepare payment form.');
			return false;
		} finally {
			domainPreparingPayment = false;
			if (movedToPaymentStep) {
				await tick();
				const activeEl =
					typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
				if (!activeEl || activeEl === document.body || !activeEl.isConnected) {
					if (paymentStepHeaderEl instanceof HTMLElement && paymentStepHeaderEl.isConnected) {
						paymentStepHeaderEl.focus({ preventScroll: true });
					} else if (
						editContactButtonEl instanceof HTMLElement &&
						editContactButtonEl.isConnected &&
						!editContactButtonEl.disabled
					) {
						editContactButtonEl.focus({ preventScroll: true });
					}
				}
			}
		}
	}

	async function confirmDomainPayment() {
		const domain = asText(selectedDomainQuote?.domain).toLowerCase();
		if (!domain) {
			setStatus('error', 'Select a domain first.');
			return;
		}
		if (!domainPaymentFormReady || !domainPaymentComplete) {
			setStatus('error', 'Complete the card details before continuing.');
			return;
		}
		if (!domainStripe || !domainElements) {
			setStatus('error', 'Stripe payment form is not ready yet.');
			return;
		}

		domainCheckoutBusy = true;
		setStatus(null);
		let paymentConfirmedWithStripe = false;
		try {
			if (typeof domainElements.submit === 'function') {
				const { error: submitError } = await domainElements.submit();
				if (submitError) {
					throw new Error(submitError.message || 'Unable to validate payment details.');
				}
			}

			const { error: stripeError, paymentIntent } = await domainStripe.confirmPayment({
				elements: domainElements,
				redirect: 'if_required',
				confirmParams: {
					return_url:
						domainPaymentReturnUrl || (typeof window !== 'undefined' ? window.location.href : '')
				}
			});
			if (stripeError) {
				throw new Error(stripeError.message || 'Unable to confirm payment.');
			}

			const finalizedIntentId = asText(paymentIntent?.id) || domainPaymentIntentId;
			if (!finalizedIntentId) {
				throw new Error('Stripe did not return a payment reference to finalize.');
			}

			const confirmedStatus = asText(paymentIntent?.status).toLowerCase();
			if (
				!confirmedStatus ||
				['succeeded', 'processing', 'requires_capture'].includes(confirmedStatus)
			) {
				paymentConfirmedWithStripe = true;
			}

			liveOrder = {
				id: finalizedIntentId,
				requested_domain: domain,
				status: 'registering',
				last_error: ''
			};
			setStatus('warning', `Payment confirmed for ${domain}. Registering your domain now…`);

			const finalizeResponse = await fetch(
				`/api/groups/${encodeURIComponent(groupSlug)}/domains/finalize-payment-intent`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ payment_intent_id: finalizedIntentId })
				}
			);
			const finalizePayload = await finalizeResponse.json().catch(() => ({}));
			if (!finalizeResponse.ok) {
				throw new Error(finalizePayload?.error || 'Unable to finalize domain registration.');
			}

			const finalizeResult = finalizePayload?.data || null;
			if (finalizeResult?.order) {
				liveOrder = finalizeResult.order;
			}

			const nextBanner = deriveDomainReturnBanner({ finalizeResult });
			if (nextBanner) {
				setStatus(nextBanner.tone, nextBanner.message);
			}

			const finalStatus = asText(finalizeResult?.order?.status).toLowerCase();
			const finalReason = asText(finalizeResult?.reason).toLowerCase();
			const finalPaymentStatus = asText(finalizeResult?.paymentStatus).toLowerCase();
			const isRetryableUnpaid =
				finalReason === 'intent_not_succeeded' &&
				['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(
					finalPaymentStatus
				);

			if (!isRetryableUnpaid) {
				teardownDomainPaymentElement();
				checkoutStep = 'contact';
				if (
					['registered', 'registering'].includes(finalStatus) ||
					['registered', 'already_registering', 'intent_processing'].includes(finalReason)
				) {
					selectedDomainQuote = null;
				}
			}

			if (typeof onOrderUpdated === 'function') {
				await onOrderUpdated(finalizeResult);
			}
		} catch (error) {
			if (paymentConfirmedWithStripe) {
				teardownDomainPaymentElement();
				checkoutStep = 'contact';
				setStatus(
					'warning',
					`Payment confirmed for ${domain}, but registration status could not be verified immediately (${error?.message || 'request failed'}). Refreshing domain status…`
				);
				if (typeof onOrderUpdated === 'function') {
					await Promise.resolve(onOrderUpdated(null)).catch(() => {});
				}
			} else {
				if (liveOrder?.status === 'registering') {
					liveOrder = {
						...liveOrder,
						status: 'failed',
						last_error: error?.message || 'Unable to complete domain registration.'
					};
				}
				setStatus('error', error?.message || 'Unable to complete domain checkout.');
			}
		} finally {
			domainCheckoutBusy = false;
		}
	}

	onDestroy(() => {
		teardownDomainPaymentElement();
	});
</script>

<div class="domain-purchase-panel border-surface-700 bg-surface-950 border-2 p-4">
	<p class="text-surface-50 m-0 text-sm font-black tracking-wide uppercase">{title}</p>

	<div class="flex min-w-0 flex-col gap-1.5">
		<label for="{uid}-domain-search" class={eyebrowLabelClass}>Domain name</label>
		<div class="domain-search-row">
			<input
				id="{uid}-domain-search"
				class="{fieldControlClass} min-w-0 flex-1"
				bind:value={domainSearchQuery}
				placeholder="biketempe"
				onkeydown={(event) => {
					if (event.key === 'Enter') {
						event.preventDefault();
						void searchDomains();
					}
				}}
			/>
			<button
				type="button"
				class="btn preset-filled-primary-500 max-w-full shrink-0"
				disabled={domainSearchBusy}
				onclick={() => void searchDomains()}
			>
				{#if domainSearchBusy}
					<IconRefreshCw class="h-4 w-4 motion-safe:animate-spin" />
				{/if}
				Search
			</button>
		</div>
	</div>

	{#if domainSearchResults.length}
		<div class="domain-results">
			{#each domainSearchResults as row (row.domain)}
				{@const isSelected = selectedDomainQuote?.domain === row.domain}
				<div
					class="domain-result bg-surface-900 border-2 p-3 transition-colors {isSelected
						? 'border-primary-500'
						: 'border-surface-700'}"
				>
					<div class="min-w-0">
						<p class="domain-result-name text-surface-50 m-0 text-sm font-bold">{row.domain}</p>
						<p class="text-primary-500 m-0 mt-0.5 text-sm font-black tabular-nums">
							{formatUsd(row.pricing.purchase.totalCents)}
						</p>
						<p class="text-surface-300 m-0 mt-1 text-xs">
							Renews about {formatUsd(row.pricing.renewal.totalCents)} / year
						</p>
					</div>
					<button
						type="button"
						aria-pressed={isSelected}
						class="btn btn-sm max-w-full shrink-0 {isSelected
							? 'preset-filled-primary-500'
							: 'preset-outlined-surface-500 border-surface-500 text-surface-50 border-2'}"
						onclick={(event) => {
							event.stopPropagation();
							selectDomainQuote(row);
						}}
					>
						{isSelected ? 'Selected' : 'Select'}
					</button>
				</div>
			{/each}
		</div>
	{/if}

	{#if selectedDomainQuote}
		<div
			class="domain-checkout-panel border-surface-700 bg-surface-900 border-t-primary-500 flex flex-col gap-4 border border-t-4 p-4"
		>
			<div class="domain-checkout-header border-surface-800 border-b-2 pb-3">
				<div class="min-w-0">
					<p class="{eyebrowLabelClass} m-0">Selected domain</p>
					<p class="domain-checkout-domain text-surface-50 m-0 mt-0.5 text-base font-black">
						{selectedDomainQuote.domain}
					</p>
				</div>
				<p class="text-primary-500 m-0 shrink-0 text-lg font-black tabular-nums">
					{formatUsd(selectedDomainQuote.pricing.purchase.totalCents)}
				</p>
			</div>
			<p class="text-surface-300 m-0 text-xs">
				Includes 1-year domain registration plus combined payment and service fee.
			</p>

			{#if checkoutStep === 'contact'}
				<div class="flex min-w-0 flex-col gap-3" data-checkout-step="01">
					<div class="flex items-center gap-2">
						<span class="text-tertiary-500 text-sm font-black italic tabular-nums">01</span>
						<span class="text-surface-50 text-xs font-bold tracking-[0.22em] uppercase">
							Registrar contact
						</span>
					</div>

					<div class="domain-checkout-fields">
						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-first-name" class={eyebrowLabelClass}>First name</label>
							<input
								id="{uid}-first-name"
								class={fieldControlClass}
								autocomplete="given-name"
								bind:value={registrarContact.firstName}
								placeholder="First name"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-last-name" class={eyebrowLabelClass}>Last name</label>
							<input
								id="{uid}-last-name"
								class={fieldControlClass}
								autocomplete="family-name"
								bind:value={registrarContact.lastName}
								placeholder="Last name"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-email" class={eyebrowLabelClass}>Email address</label>
							<input
								id="{uid}-email"
								class={fieldControlClass}
								type="email"
								autocomplete="email"
								bind:value={registrarContact.email}
								placeholder="organizers@yourgroup.org"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-phone" class={eyebrowLabelClass}>Phone number</label>
							<input
								id="{uid}-phone"
								class={fieldControlClass}
								type="tel"
								autocomplete="tel"
								bind:value={registrarContact.phone}
								placeholder="+1 480 555 0199"
							/>
						</div>

						<div class="domain-checkout-field-span flex min-w-0 flex-col gap-1">
							<label for="{uid}-address1" class={eyebrowLabelClass}>Address line 1</label>
							<input
								id="{uid}-address1"
								class={fieldControlClass}
								autocomplete="address-line1"
								bind:value={registrarContact.address1}
								placeholder="123 Mill Ave"
							/>
						</div>

						<div class="domain-checkout-field-span flex min-w-0 flex-col gap-1">
							<label for="{uid}-address2" class={eyebrowLabelClass}>
								Address line 2 (optional)
							</label>
							<input
								id="{uid}-address2"
								class={fieldControlClass}
								autocomplete="address-line2"
								bind:value={registrarContact.address2}
								placeholder="Suite or unit (optional)"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-city" class={eyebrowLabelClass}>City</label>
							<input
								id="{uid}-city"
								class={fieldControlClass}
								autocomplete="address-level2"
								bind:value={registrarContact.city}
								placeholder="Tempe"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-state" class={eyebrowLabelClass}>State / Province</label>
							<input
								id="{uid}-state"
								class={fieldControlClass}
								autocomplete="address-level1"
								bind:value={registrarContact.state}
								placeholder="AZ"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-zip" class={eyebrowLabelClass}>Postal code</label>
							<input
								id="{uid}-zip"
								class={fieldControlClass}
								autocomplete="postal-code"
								bind:value={registrarContact.zip}
								placeholder="85281"
							/>
						</div>

						<div class="flex min-w-0 flex-col gap-1">
							<label for="{uid}-country" class={eyebrowLabelClass}>Country code</label>
							<input
								id="{uid}-country"
								class={fieldControlClass}
								autocomplete="country"
								bind:value={registrarContact.country}
								placeholder="US"
								maxlength="2"
							/>
						</div>
					</div>

					<div>
						<button
							type="button"
							class="btn preset-filled-primary-500 w-full max-w-full sm:w-auto"
							disabled={domainPreparingPayment || domainCheckoutBusy}
							onclick={() => void continueToDomainPayment()}
						>
							{#if domainPreparingPayment}
								<IconRefreshCw class="h-4 w-4 motion-safe:animate-spin" />
								Preparing payment…
							{:else}
								Continue to payment
								<IconArrowRight class="h-4 w-4" />
							{/if}
						</button>
					</div>
				</div>
			{:else}
				<div class="flex min-w-0 flex-col gap-3" data-checkout-step="02">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div bind:this={paymentStepHeaderEl} tabindex="-1" class="flex items-center gap-2">
							<span class="text-tertiary-500 text-sm font-black italic tabular-nums">02</span>
							<span class="text-surface-50 text-xs font-bold tracking-[0.22em] uppercase">
								Card payment
							</span>
						</div>
						<button
							bind:this={editContactButtonEl}
							type="button"
							class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 max-w-full border-2"
							disabled={domainCheckoutBusy || domainPreparingPayment}
							onclick={() => void editContactDetails()}
						>
							<IconArrowLeft class="h-4 w-4" />
							Edit contact
						</button>
					</div>

					<div class="border-surface-800 bg-surface-950 min-w-0 border p-3 text-xs wrap-anywhere">
						<p class="text-surface-50 m-0 font-bold">
							{contactSummaryName} · {registrarContact.email}
						</p>
						<p class="text-surface-300 m-0 mt-1">{contactSummaryAddress}</p>
					</div>

					<div
						class="border-surface-500 bg-surface-950 min-h-14 min-w-0 border-2 p-3"
						bind:this={domainPaymentElementHost}
					></div>

					<div>
						<button
							type="button"
							class="btn preset-filled-primary-500 w-full max-w-full sm:w-auto"
							disabled={!canSubmitPayment}
							onclick={() => void confirmDomainPayment()}
						>
							{#if domainCheckoutBusy}
								<IconRefreshCw class="h-4 w-4 motion-safe:animate-spin" />
							{:else}
								<IconCreditCard class="h-4 w-4" />
							{/if}
							Pay {formatUsd(selectedDomainQuote.pricing.purchase.totalCents)}
						</button>
					</div>
				</div>
			{/if}
		</div>
	{/if}

	{#if describedLiveOrder && !statusBanner}
		<div
			role={describedLiveOrder.tone === 'error' ? 'alert' : 'status'}
			class="text-surface-950 flex min-w-0 items-start gap-3 px-4 py-3 text-sm font-medium {describedLiveOrder.tone ===
			'success'
				? 'bg-success-500'
				: describedLiveOrder.tone === 'warning'
					? 'bg-warning-500'
					: 'bg-error-500'}"
		>
			<div class="min-w-0 wrap-anywhere">
				<p class="m-0 font-black tracking-wide uppercase">
					{describedLiveOrder.domain} · {describedLiveOrder.badgeLabel}
				</p>
				<p class="m-0 mt-0.5">{describedLiveOrder.summary}</p>
			</div>
		</div>
	{/if}

	{#if statusBanner}
		<div
			role={statusBanner.tone === 'error' ? 'alert' : 'status'}
			class="text-surface-950 flex min-w-0 items-start gap-2.5 px-4 py-3 text-sm font-medium {statusBanner.tone ===
			'success'
				? 'bg-success-500'
				: statusBanner.tone === 'warning'
					? 'bg-warning-500'
					: 'bg-error-500'}"
		>
			{#if statusBanner.tone === 'success'}
				<IconCheck class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
			{:else if statusBanner.tone === 'warning'}
				<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
			{:else}
				<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
			{/if}
			<p class="m-0 min-w-0 leading-snug wrap-anywhere">{statusBanner.message}</p>
		</div>
	{/if}
</div>

<style>
	.domain-purchase-panel {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		min-width: 0;
		gap: 1rem;
	}

	.domain-search-row {
		display: flex;
		min-width: 0;
		gap: 0.5rem;
		align-items: stretch;
	}

	.domain-results {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		min-width: 0;
		gap: 0.5rem;
	}

	.domain-result {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		min-width: 0;
		overflow-wrap: anywhere;
		gap: 0.75rem;
	}

	.domain-result-name {
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.domain-checkout-panel {
		min-width: 0;
	}

	.domain-checkout-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		min-width: 0;
		overflow-wrap: anywhere;
		gap: 0.75rem;
	}

	.domain-checkout-domain {
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.domain-checkout-fields {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		min-width: 0;
		gap: 0.75rem;
	}

	@media (max-width: 640px) {
		.domain-search-row {
			flex-direction: column;
			align-items: stretch;
		}

		.domain-result {
			flex-direction: column;
			align-items: stretch;
		}
	}

	@media (min-width: 900px) {
		.domain-results {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.domain-checkout-fields {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.domain-checkout-field-span {
			grid-column: span 2 / span 2;
		}
	}
</style>
