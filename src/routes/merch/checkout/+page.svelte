<script>
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import IconLoaderCircle from '@lucide/svelte/icons/loader-circle';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconTruck from '@lucide/svelte/icons/truck';
	import IconHeart from '@lucide/svelte/icons/heart';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconPackage from '@lucide/svelte/icons/package';
	import IconUser from '@lucide/svelte/icons/user';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconLock from '@lucide/svelte/icons/lock';
	import IconMinus from '@lucide/svelte/icons/minus';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconX from '@lucide/svelte/icons/x';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import { Combobox, Portal, useListCollection } from '@skeletonlabs/skeleton-svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import {
		createElementsAmountSync,
		normalizeElementsAmountUpdateError
	} from '#lib/donations/elementsAmountSync';
	import {
		getOrCreateMerchCheckoutAttemptKey,
		merchCart,
		resetMerchCheckoutAttemptKey
	} from '#lib/merch/cart';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import {
		US_STATE_OPTIONS,
		filterUsStateOptions,
		normalizeUsStateCode,
		resolveUsStateCode
	} from '#lib/geo/usStates';
	import {
		getComboboxAriaState,
		getComboboxStatusMessage,
		resolveComboboxBlurCommit
	} from '#lib/ui/formControlHelpers';

	/** @type {Record<string, any>} */
	let { data } = $props();
	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	/**
	 * @param {string} url
	 */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	/** @type {any} */
	let customerName = $state('');
	/** @type {any} */
	let customerEmail = $state('');
	/** @type {any} */
	let customerPhone = $state('');
	/** @type {any} */
	let donationAmount = $state(0);
	/** @type {any} */
	let notes = $state('');
	/** @type {any} */
	let manualFulfillmentMethodId = $state('');
	/** @type {any} */
	let printfulShippingOptionId = $state('');
	let fallbackShippingAccepted = $state(false);
	/** @type {number | null} */
	let acceptedFallbackAmountCents = $state(null);
	let checkoutAttemptKey = $state('');
	let activeQuoteVersion = $state('');
	let activeQuoteExpiresAt = $state('');
	/** @type {any} */
	let quote = $state(null);
	/** @type {any} */
	let quoteLoading = $state(false);
	/** @type {any} */
	let quotePending = $state(false);
	/** @type {any} */
	let quoteError = $state('');
	/** @type {any} */
	let submitError = $state('');
	/** @type {any} */
	let submitSuccess = $state('');
	/** @type {any} */
	let submitting = $state(false);
	/** @type {any} */
	let preparingPayment = $state(false);
	/** @type {any} */
	let paymentFormReady = $state(false);
	/** @type {any} */
	let paymentElementHost = $state(null);
	/** @type {any} */
	let paymentIntentId = $state('');
	/** @type {any} */
	let paymentIntentClientSecret = $state('');
	/** @type {any} */
	let paymentReturnUrl = $state('');
	/** @type {any} */
	let preparedSignature = $state('');
	/** @type {any} */
	let cartLoaded = $state(false);
	let isMounted = $state(false);
	let quoteTimer = 0;
	let quoteRequestSeq = 0;
	let prepareGeneration = 0;
	let mountedStripeKey = '';
	let amountUpdateError = '';

	/** @type {any} */
	let line1 = $state('');
	/** @type {any} */
	let line2 = $state('');
	/** @type {any} */
	let city = $state('');
	/** @type {any} */
	let stateRegion = $state('');
	/** @type {string} */
	let stateInputValue = $state('');
	let stateTouched = $state(false);
	let stateOpen = $state(false);
	let stateHighlightedCode = $state('');
	let stateHighlightInteracted = $state(false);
	const stateListboxId = 'state-listbox';
	/** @type {any} */
	let postalCode = $state('');
	let postalTouched = $state(false);
	const country = 'US';

	const donationPresets = [10, 25, 50, 100, 250];
	const usStates = US_STATE_OPTIONS;
	/** @type {any} */
	let stateItems = $state(usStates);
	/** @type {any} */
	const stateCollection = $derived(
		useListCollection({
			items: stateItems,
			itemToString: (item) => item.code,
			itemToValue: (item) => item.code
		})
	);

	/**
	 * @param {unknown} value
	 */
	function isValidUsZip(value) {
		return /^\d{5}(?:-\d{4})?$/.test(String(value ?? '').trim());
	}

	/** @type {any} */
	const manualMethods = $derived(data?.fulfillmentMethods ?? []);
	const publishableKey = $derived(String(data?.publishableKey || '').trim());
	const connectedAccountId = $derived(String(data?.connectedAccountId || '').trim());
	/** @type {any} */
	const cartItems = $derived($merchCart ?? []);
	/** @type {any} */
	const cartItemCount = $derived(
		cartItems.reduce((count, line) => count + Math.max(0, Number(line.quantity) || 0), 0)
	);
	/** @type {any} */
	const hasManualItems = $derived(cartItems.some((line) => line.partnerProvider !== 'printful'));
	/** @type {any} */
	const hasPrintfulItems = $derived(cartItems.some((line) => line.partnerProvider === 'printful'));
	/** @type {any} */
	const selectedManualMethod = $derived(
		manualMethods.find((method) => method.id === manualFulfillmentMethodId) || null
	);
	/** @type {any} */
	const needsAddress = $derived(
		Boolean(hasPrintfulItems || selectedManualMethod?.requires_address)
	);
	const normalizedStateRegion = $derived(normalizeUsStateCode(stateRegion));
	const trimmedStateInput = $derived(String(stateInputValue || '').trim());
	const trimmedPostalCode = $derived(String(postalCode || '').trim());
	const validUsZip = $derived(isValidUsZip(trimmedPostalCode));
	const hasCompleteUsShippingAddress = $derived(
		Boolean(
			String(line1 || '').trim() &&
			String(city || '').trim() &&
			normalizedStateRegion &&
			normalizedStateRegion.length === 2 &&
			validUsZip
		)
	);
	const hasUnmatchedStateQuery = $derived(
		Boolean(trimmedStateInput) && stateItems.length === 0 && !normalizedStateRegion
	);
	const stateComboboxAria = $derived(
		getComboboxAriaState({
			open: stateOpen,
			optionCount: stateItems.length,
			listboxId: stateListboxId,
			activeOptionId: stateHighlightedCode ? `state-option-${stateHighlightedCode}` : ''
		})
	);
	const stateStatusMessage = $derived(
		getComboboxStatusMessage({
			open: stateOpen,
			optionCount: stateItems.length,
			emptyMessage: 'No matching US states found.'
		})
	);
	const stateError = $derived.by(() => {
		if (!needsAddress || normalizedStateRegion) return '';
		if (stateOpen) return '';
		if (hasUnmatchedStateQuery) return 'Select a valid US state or territory.';
		if (!stateTouched) return '';
		return trimmedStateInput
			? 'Select a valid US state or territory.'
			: 'Select a US state or territory.';
	});
	const stateInvalid = $derived(Boolean(stateError));
	const postalError = $derived.by(() => {
		if (!needsAddress || validUsZip || !postalTouched) return '';
		return trimmedPostalCode
			? 'Enter a 5-digit US ZIP code (for example, 97201).'
			: 'Enter a 5-digit US ZIP code.';
	});

	// Resilient fallback summary values keep subtotals, taxes, donations, and totals visible at all times.
	const fallbackSubtotalCents = $derived(
		cartItems.reduce(
			(sum, line) =>
				sum +
				Math.max(0, Math.round(Number(line?.priceCents || 0))) *
					Math.max(1, Math.round(Number(line?.quantity || 1))),
			0
		)
	);
	const fallbackManualFeeCents = $derived.by(() => {
		if (!hasManualItems || !selectedManualMethod) return 0;
		return Math.max(0, Math.round(Number(selectedManualMethod?.base_fee_cents || 0)));
	});
	const fallbackTaxCents = $derived.by(() => {
		const bps =
			data?.taxSettings?.mode === 'flat_rate'
				? Math.max(0, Math.round(Number(data?.taxSettings?.flat_rate_bps || 0)))
				: 0;
		return bps > 0 ? Math.round((fallbackSubtotalCents * bps) / 10000) : 0;
	});
	const fallbackDonationCents = $derived(
		Math.max(0, Math.round(Number(donationAmount || 0) * 100))
	);
	const displaySubtotalCents = $derived(
		quote ? Number(quote.subtotalCents || 0) : fallbackSubtotalCents
	);
	const displayManualFeeCents = $derived(
		quote ? Number(quote.manualShippingFeeCents || 0) : fallbackManualFeeCents
	);
	const displayPrintfulFeeCents = $derived(quote ? Number(quote.printfulShippingFeeCents || 0) : 0);
	const displayTaxCents = $derived(quote ? Number(quote.taxCents || 0) : fallbackTaxCents);
	const displayDonationCents = $derived(
		quote ? Number(quote.donationCents || 0) : fallbackDonationCents
	);
	const displayTotalCents = $derived(
		quote
			? Number(quote.totalCents || 0)
			: displaySubtotalCents +
					displayManualFeeCents +
					displayPrintfulFeeCents +
					displayTaxCents +
					displayDonationCents
	);
	const elementsAmountCents = $derived.by(() => {
		const cents = Math.round(Number(displayTotalCents || 0));
		return Number.isFinite(cents) && cents >= 50 ? cents : null;
	});
	const activeRateWarning = $derived(
		String(quote?.printful?.rateWarning || quote?.rateWarning || '').trim()
	);
	const usingFallbackRates = $derived(Boolean(quote?.printful?.usingFallbackRates));
	/** @type {any} */
	const fallbackShippingOption = $derived(
		usingFallbackRates ? (quote?.printful?.options?.[0] ?? null) : null
	);
	const fallbackEstimateCents = $derived.by(() => {
		if (!usingFallbackRates) return null;
		const raw = quote?.printful?.fallbackEstimateCents ?? fallbackShippingOption?.amountCents;
		const parsed = Math.round(Number(raw));
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	});
	const hasValidFallbackAcceptance = $derived(
		Boolean(
			usingFallbackRates &&
			fallbackShippingAccepted &&
			fallbackEstimateCents !== null &&
			acceptedFallbackAmountCents === fallbackEstimateCents
		)
	);
	const payButtonDisabled = $derived(
		submitting || preparingPayment || !data.canCheckout || cartItems.length === 0
	);
	const cartControlsDisabled = $derived(submitting || preparingPayment);

	/**
	 * Schedules a quote refresh on address edits only when the US address has a
	 * 2-letter state and 5-digit ZIP (or transitions away from a previously quoted address),
	 * preventing partial ZIP digits from triggering carrier rate calls.
	 */
	function handleAddressFieldChange() {
		clearStaleCheckoutFeedback();
		if (hasCompleteUsShippingAddress) {
			scheduleQuote();
			return;
		}
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
			quotePending = false;
		}
		if (quote?.shippingAddressReady) {
			printfulShippingOptionId = '';
			scheduleQuote();
		}
	}

	/**
	 * @param {any} nextCode
	 */
	const updateStateRegion = (nextCode) => {
		const normalized = normalizeUsStateCode(nextCode);
		if (stateRegion === normalized) return normalized;
		stateRegion = normalized;
		handleAddressFieldChange();
		return normalized;
	};

	/**
	 * @param {any} raw
	 * @param {{ commit?: boolean, syncInput?: boolean, highlightedCode?: string }} [options]
	 */
	const applyStateInput = (
		raw,
		{ commit = false, syncInput = commit, highlightedCode = '' } = {}
	) => {
		const resolved = resolveUsStateCode(raw, { commit, highlightedCode });
		if (resolved) {
			stateTouched = true;
			updateStateRegion(resolved);
			if (syncInput) {
				stateInputValue = resolved;
			}
			return true;
		}
		if (stateRegion) {
			stateTouched = true;
		}
		updateStateRegion('');
		return false;
	};

	/**
	 * @param {unknown} rawInput
	 * @param {HTMLInputElement | null} [inputEl]
	 */
	const commitStateOnComboboxExit = (rawInput, inputEl = null) => {
		const allowedCodes = stateItems.map((entry) => entry.code);
		const committedCode = resolveComboboxBlurCommit({
			isOpen: stateOpen,
			highlightedValue: stateHighlightedCode,
			hasExplicitHighlight: stateHighlightInteracted,
			inputValue: rawInput,
			allowedValues: allowedCodes,
			resolveInputValue: (val) => resolveUsStateCode(val, { commit: true })
		});
		stateTouched = true;
		stateOpen = false;
		stateHighlightedCode = '';
		stateHighlightInteracted = false;
		stateItems = usStates;
		if (committedCode) {
			const normalized = updateStateRegion(committedCode);
			stateInputValue = normalized;
			if (inputEl) {
				inputEl.value = normalized;
			}
			return true;
		}
		stateInputValue = String(rawInput ?? '');
		updateStateRegion('');
		return false;
	};

	/** @type {any} */
	const onStateHighlightChange = (event) => {
		const nextHighlight = event?.highlightedValue
			? normalizeUsStateCode(event.highlightedValue)
			: '';
		if (nextHighlight) {
			stateHighlightedCode = nextHighlight;
		} else if (stateOpen && stateItems.length === 0) {
			stateHighlightedCode = '';
		}
	};

	/** @type {any} */
	const onStateInteractOutside = () => {
		if (stateOpen) {
			commitStateOnComboboxExit(stateInputValue);
		}
	};

	/** @type {any} */
	const onStateOpenChange = (event) => {
		if (event?.open) {
			stateOpen = true;
			if (event?.reason !== 'input-change') {
				stateItems = usStates;
				stateHighlightedCode = normalizedStateRegion || '';
				stateHighlightInteracted = false;
			}
			return;
		}
		if (event?.reason === 'interact-outside' && stateOpen) {
			commitStateOnComboboxExit(stateInputValue);
			return;
		}
		stateOpen = false;
		stateHighlightedCode = '';
		stateHighlightInteracted = false;
		stateItems = usStates;
	};

	/** @type {any} */
	const onStateInputValueChange = (event) => {
		if (event?.reason === 'item-select') {
			stateInputValue = normalizeUsStateCode(stateRegion);
			return;
		}
		const nextRaw = String(event?.inputValue ?? '');
		stateInputValue = nextRaw;
		const trimmed = nextRaw.trim();
		if (!trimmed) {
			stateItems = usStates;
			stateHighlightedCode = '';
			stateHighlightInteracted = false;
			applyStateInput('', { commit: false, syncInput: false });
			return;
		}
		stateItems = filterUsStateOptions(trimmed, usStates);
		if (event?.reason === 'input-change') {
			stateOpen = true;
		}
		stateHighlightedCode = stateItems[0]?.code ?? '';
		stateHighlightInteracted = false;
		const shouldCommit = event?.reason !== 'input-change';
		applyStateInput(nextRaw, { commit: shouldCommit, syncInput: shouldCommit });
	};

	/** @type {any} */
	const onStateValueChange = (event) => {
		/** @type {any} */
		const next = Array.isArray(event?.value) ? String(event.value[0] || '') : '';
		const normalized = normalizeUsStateCode(next);
		stateTouched = true;
		stateOpen = false;
		stateHighlightedCode = '';
		stateHighlightInteracted = false;
		stateInputValue = normalized;
		stateItems = usStates;
		updateStateRegion(normalized);
	};

	/** @type {any} */
	const onStateInputKeydown = (event) => {
		if (
			event?.key === 'ArrowDown' ||
			event?.key === 'ArrowUp' ||
			event?.key === 'Home' ||
			event?.key === 'End'
		) {
			stateHighlightInteracted = true;
			return;
		}
		if (event?.key === 'Tab' && stateOpen) {
			const target = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
			const currentValue = target ? target.value : stateInputValue;
			commitStateOnComboboxExit(currentValue, target);
		}
	};

	/** @type {any} */
	const onStateDomInput = (event) => {
		const target = event?.currentTarget;
		if (!(target instanceof HTMLInputElement)) return;
		const isInteractiveTyping =
			typeof InputEvent !== 'undefined' &&
			event instanceof InputEvent &&
			event.inputType !== 'insertReplacementText' &&
			typeof document !== 'undefined' &&
			document.activeElement === target;
		if (isInteractiveTyping) return;
		stateInputValue = target.value;
		if (applyStateInput(target.value, { commit: true, syncInput: true })) {
			target.value = stateRegion;
		}
	};

	/** @type {any} */
	const onStateDomChange = (event) => {
		const target = event?.currentTarget;
		if (!(target instanceof HTMLInputElement)) return;
		stateTouched = true;
		stateInputValue = target.value;
		if (applyStateInput(target.value, { commit: true, syncInput: true })) {
			target.value = stateRegion;
		}
	};

	/** @type {any} */
	const onStateDomBlur = (event) => {
		const related = event?.relatedTarget;
		if (
			related instanceof Element &&
			(related.closest('[data-scope="combobox"][data-part="content"]') ||
				related.closest('[data-scope="combobox"][data-part="trigger"]'))
		) {
			return;
		}
		const target = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
		const currentValue = target ? target.value : stateInputValue;
		if (stateOpen) {
			commitStateOnComboboxExit(currentValue, target);
			return;
		}
		stateTouched = true;
		stateInputValue = currentValue;
		if (applyStateInput(currentValue, { commit: true, syncInput: true }) && target) {
			target.value = stateRegion;
		}
	};

	/** @type {any} */
	let stripe = null;
	/** @type {any} */
	let elements = null;
	/** @type {any} */
	let paymentElement = null;
	/** @type {ReturnType<typeof createElementsAmountSync> | null} */
	let elementsAmountSync = null;

	onMount(() => {
		isMounted = true;
		if (!customerEmail && data?.user?.email) {
			customerEmail = data.user.email;
		}
		if (!manualFulfillmentMethodId && manualMethods[0]?.id) {
			manualFulfillmentMethodId = manualMethods[0].id;
		}
		merchCart.load();
		if (($merchCart ?? []).length > 0) {
			checkoutAttemptKey = getOrCreateMerchCheckoutAttemptKey();
		}
		cartLoaded = true;
		(async () => {
			await tick();
			await refreshQuote();
		})();
		return () => {
			if (quoteTimer) clearTimeout(quoteTimer);
		};
	});

	onDestroy(() => {
		isMounted = false;
		mountedStripeKey = '';
		prepareGeneration += 1;
		teardownPaymentElement();
	});

	$effect(() => {
		if (!cartLoaded || cartItems.length > 0) return;
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		quotePending = false;
		quoteLoading = false;
		if (quote !== null) quote = null;
		if (printfulShippingOptionId) printfulShippingOptionId = '';
		if (fallbackShippingAccepted) fallbackShippingAccepted = false;
		if (acceptedFallbackAmountCents !== null) acceptedFallbackAmountCents = null;
		if (checkoutAttemptKey) {
			resetMerchCheckoutAttemptKey();
			checkoutAttemptKey = '';
		}
		if (paymentElement || paymentFormReady || paymentIntentId || preparedSignature) {
			mountedStripeKey = '';
			teardownPaymentElement();
		}
	});

	$effect(() => {
		const nextAmountCents = elementsAmountCents;
		if (!paymentFormReady || !elements || !elementsAmountSync || nextAmountCents === null) {
			return;
		}
		elementsAmountSync.updateInBackground(nextAmountCents);
	});

	$effect(() => {
		const nextStripeKey =
			isMounted &&
			cartLoaded &&
			cartItems.length > 0 &&
			data.canCheckout &&
			publishableKey &&
			connectedAccountId &&
			paymentElementHost
				? `${publishableKey}:${connectedAccountId}`
				: '';
		if (nextStripeKey === mountedStripeKey) {
			return;
		}
		mountedStripeKey = nextStripeKey;
		if (!nextStripeKey) {
			teardownPaymentElement();
			return;
		}
		void untrack(() => preparePaymentElement({ quiet: true }));
	});

	/**
	 * @param {any} cents
	 */
	function formatCurrency(cents) {
		return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
			Number(cents || 0) / 100
		);
	}

	/**
	 * @param {any} rule
	 * @param {any} metricType
	 */
	function formatRule(rule, metricType) {
		if (!rule) return '';
		const min = Number(rule.min_value || 0);
		const max =
			rule.max_value === null || rule.max_value === undefined ? null : Number(rule.max_value);
		if (metricType === 'subtotal') {
			const minLabel = formatCurrency(min);
			const maxLabel = max === null ? '' : formatCurrency(max);
			if (max === null) return `${minLabel}+ order value`;
			return `${minLabel} to ${maxLabel} order value`;
		}
		if (max === null) return `${min}+ items`;
		return `${min}-${max} items`;
	}

	function cartItemsPayload() {
		return cartItems.map((line) => ({
			variantId: line.variantId,
			quantity: Number(line.quantity || 0)
		}));
	}

	function shippingAddressPayload() {
		return {
			line1,
			line2,
			city,
			state: normalizeUsStateCode(stateRegion),
			postalCode: String(postalCode || '').trim(),
			country
		};
	}

	function ensureCheckoutAttemptKey() {
		if (/^[A-Za-z0-9._:-]{8,160}$/.test(String(checkoutAttemptKey || '').trim())) {
			return checkoutAttemptKey;
		}
		const generated = getOrCreateMerchCheckoutAttemptKey();
		checkoutAttemptKey = generated;
		return generated;
	}

	function rotateCheckoutAttemptKey() {
		resetMerchCheckoutAttemptKey();
		const generated = getOrCreateMerchCheckoutAttemptKey();
		checkoutAttemptKey = generated;
		return generated;
	}

	/**
	 * @param {any} targetQuote
	 * @param {number} [nowMs]
	 */
	function isQuoteExpired(targetQuote, nowMs = Date.now()) {
		const expMs = Date.parse(String(targetQuote?.quoteExpiresAt || ''));
		if (!Number.isFinite(expMs)) return true;
		return expMs <= nowMs + 500;
	}

	/**
	 * Applies a quote payload returned by `/api/merch/quote` or a `409` checkout response
	 * while preserving strict shipping rate selection and fallback acceptance invariants.
	 *
	 * @param {any} nextQuote
	 */
	function applyServerQuote(nextQuote) {
		if (!nextQuote || typeof nextQuote !== 'object') return;
		quote = nextQuote;
		preparedSignature = '';

		if (!manualFulfillmentMethodId && nextQuote?.manual?.selectedMethod?.id) {
			manualFulfillmentMethodId = nextQuote.manual.selectedMethod.id;
		}

		if (nextQuote?.printful?.usingFallbackRates) {
			const rawEstimate =
				nextQuote?.printful?.fallbackEstimateCents ??
				nextQuote?.printful?.options?.[0]?.amountCents;
			const nextEstimate = Math.round(Number(rawEstimate));
			if (
				fallbackShippingAccepted &&
				Number.isFinite(nextEstimate) &&
				nextEstimate > 0 &&
				acceptedFallbackAmountCents === nextEstimate &&
				nextQuote?.printful?.fallbackAccepted
			) {
				printfulShippingOptionId =
					nextQuote?.printful?.selectedOption?.id ||
					nextQuote?.printful?.options?.[0]?.id ||
					'US_STANDARD_FALLBACK';
			} else {
				fallbackShippingAccepted = false;
				acceptedFallbackAmountCents = null;
				printfulShippingOptionId = '';
			}
		} else {
			fallbackShippingAccepted = false;
			acceptedFallbackAmountCents = null;
			if (nextQuote?.printful?.selectedOption?.id) {
				printfulShippingOptionId = nextQuote.printful.selectedOption.id;
			} else {
				printfulShippingOptionId = '';
			}
		}
	}

	function buildCheckoutPayload() {
		const attemptKey = ensureCheckoutAttemptKey();
		const effectiveFallbackAccepted = Boolean(
			hasPrintfulItems && usingFallbackRates && hasValidFallbackAcceptance
		);
		return {
			storeSlug: 'main',
			checkoutAttemptKey: attemptKey,
			items: cartItemsPayload(),
			manualFulfillmentMethodId: hasManualItems ? manualFulfillmentMethodId || null : null,
			printfulShippingOptionId: hasPrintfulItems ? printfulShippingOptionId || null : null,
			acceptFallbackShipping: effectiveFallbackAccepted,
			acceptedFallbackAmountCents: effectiveFallbackAccepted ? acceptedFallbackAmountCents : null,
			quoteToken: quote?.quoteToken || '',
			expectedQuoteVersion: quote?.quoteVersion || '',
			expectedTotalCents: quote ? Math.round(Number(quote.totalCents || 0)) : null,
			expectedCurrency: String(quote?.currency || 'usd').toLowerCase(),
			donationAmount: Number(donationAmount || 0),
			customer: {
				name: customerName,
				email: customerEmail,
				phone: customerPhone
			},
			shippingAddress: shippingAddressPayload(),
			notes
		};
	}

	function buildPaymentSignature() {
		const payload = buildCheckoutPayload();
		const sortedItems = cartItemsPayload()
			.slice()
			.sort((a, b) => String(a.variantId).localeCompare(String(b.variantId)));
		return JSON.stringify({
			...payload,
			items: sortedItems,
			quoteVersion: String(quote?.quoteVersion || ''),
			quoteExpiresAt: String(quote?.quoteExpiresAt || ''),
			totalCents: Math.round(Number(quote?.totalCents || 0)),
			currency: String(quote?.currency || 'usd').toLowerCase()
		});
	}

	/**
	 * @param {{ requireShippingOption?: boolean }} [options]
	 */
	function validateCheckoutForm({ requireShippingOption = true } = {}) {
		if (!data.canCheckout) return 'Checkout is currently unavailable.';
		if (cartItems.length === 0) return 'Your cart is empty.';
		if (!customerEmail || !/^\S+@\S+\.\S+$/.test(String(customerEmail).trim())) {
			return 'A valid email is required.';
		}
		if (hasManualItems && !manualFulfillmentMethodId) {
			return 'Select a fulfillment method for manual items.';
		}
		if (needsAddress) {
			const validState = normalizeUsStateCode(stateRegion);
			if (!String(line1 || '').trim() || !String(city || '').trim()) {
				return 'Complete the United States shipping address.';
			}
			if (!validState || validState.length !== 2) {
				return String(stateInputValue || '').trim()
					? 'Select a valid 2-letter United States state or territory.'
					: 'Select a United States state or territory.';
			}
			if (!isValidUsZip(postalCode)) {
				return 'Enter a valid 5-digit United States ZIP code.';
			}
		}
		if (requireShippingOption && hasPrintfulItems) {
			if (usingFallbackRates && (!hasValidFallbackAcceptance || !printfulShippingOptionId)) {
				return 'Review and accept the estimated US shipping rate before paying.';
			}
			if (!printfulShippingOptionId) {
				return 'Select a shipping option for your items.';
			}
		}
		return '';
	}

	function scheduleQuote() {
		if (quoteTimer) clearTimeout(quoteTimer);
		quotePending = true;
		/** @type {any} */ (quoteTimer) = setTimeout(() => {
			quoteTimer = 0;
			void refreshQuote();
		}, 220);
	}

	function clearStaleCheckoutFeedback() {
		preparedSignature = '';
		quoteError = '';
		submitError = '';
		submitSuccess = '';
	}

	function setCartLineQuantity(variantId, nextQuantity) {
		if (submitting || preparingPayment) return;
		const clamped = Math.max(1, Math.min(20, Number(nextQuantity) || 1));
		const existing = cartItems.find((line) => line.variantId === variantId);
		if (!existing || Number(existing.quantity) === clamped) return;
		clearStaleCheckoutFeedback();
		merchCart.setQuantity(variantId, clamped);
		scheduleQuote();
	}

	function removeCartLine(variantId) {
		if (submitting || preparingPayment) return;
		if (!cartItems.some((line) => line.variantId === variantId)) return;

		clearStaleCheckoutFeedback();
		const willBeEmpty = cartItems.every((line) => line.variantId === variantId);
		if (willBeEmpty) {
			if (quoteTimer) {
				clearTimeout(quoteTimer);
				quoteTimer = 0;
			}
			quoteRequestSeq += 1;
			quotePending = false;
			quoteLoading = false;
			quote = null;
			printfulShippingOptionId = '';
			fallbackShippingAccepted = false;
			acceptedFallbackAmountCents = null;
			resetMerchCheckoutAttemptKey();
			checkoutAttemptKey = '';
			mountedStripeKey = '';
			teardownPaymentElement();
			merchCart.remove(variantId);
			return;
		}

		merchCart.remove(variantId);
		const stillHasPrintful = ($merchCart ?? []).some((line) => line.partnerProvider === 'printful');
		if (!stillHasPrintful) {
			printfulShippingOptionId = '';
			fallbackShippingAccepted = false;
			acceptedFallbackAmountCents = null;
		}
		scheduleQuote();
	}

	function teardownPaymentElement() {
		if (elementsAmountSync) {
			elementsAmountSync.dispose();
			elementsAmountSync = null;
		}
		if (paymentElement) {
			paymentElement.destroy();
			paymentElement = null;
		}
		elements = null;
		stripe = null;
		amountUpdateError = '';
		paymentFormReady = false;
		paymentIntentId = '';
		paymentIntentClientSecret = '';
		paymentReturnUrl = '';
		preparedSignature = '';
		activeQuoteVersion = '';
		activeQuoteExpiresAt = '';
	}

	async function refreshQuote() {
		const requestId = ++quoteRequestSeq;
		quotePending = false;
		quoteError = '';
		const items = cartItemsPayload();
		if (!items.length) {
			quote = null;
			quoteLoading = false;
			printfulShippingOptionId = '';
			fallbackShippingAccepted = false;
			acceptedFallbackAmountCents = null;
			resetMerchCheckoutAttemptKey();
			checkoutAttemptKey = '';
			mountedStripeKey = '';
			teardownPaymentElement();
			return;
		}

		ensureCheckoutAttemptKey();
		const currentHasManual = cartItems.some((line) => line.partnerProvider !== 'printful');
		const currentHasPrintful = cartItems.some((line) => line.partnerProvider === 'printful');
		const requestedPrintfulOptionId =
			currentHasPrintful && hasCompleteUsShippingAddress ? printfulShippingOptionId || null : null;
		const sendFallbackAcceptance = Boolean(
			currentHasPrintful &&
			hasCompleteUsShippingAddress &&
			fallbackShippingAccepted &&
			acceptedFallbackAmountCents !== null
		);

		quoteLoading = true;
		try {
			const response = await fetch('/api/merch/quote', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					items,
					manualFulfillmentMethodId: currentHasManual ? manualFulfillmentMethodId || null : null,
					printfulShippingOptionId: requestedPrintfulOptionId,
					acceptFallbackShipping: sendFallbackAcceptance,
					acceptedFallbackAmountCents: sendFallbackAcceptance ? acceptedFallbackAmountCents : null,
					shippingAddress: hasCompleteUsShippingAddress ? shippingAddressPayload() : {},
					donationAmount: Number(donationAmount || 0)
				})
			});
			const payload = await response.json().catch(() => ({}));
			if (requestId !== quoteRequestSeq) return;

			if (!response.ok) {
				const errorMessage = payload?.error || 'Failed to calculate totals.';
				if (payload?.quote) {
					applyServerQuote(payload.quote);
				}
				throw new Error(errorMessage);
			}
			if (payload?.quote) {
				applyServerQuote(payload.quote);
			}
		} catch (error) {
			if (requestId !== quoteRequestSeq) return;
			// Preserve existing quote & fallback totals instead of wiping quote to null.
			quoteError = error?.message || 'Unable to refresh live shipping rates right now.';
		} finally {
			if (requestId === quoteRequestSeq) {
				quoteLoading = false;
			}
		}
	}

	/**
	 * Mounts the Stripe Payment Element in deferred mode (`mode: 'payment'`) without
	 * creating an order or PaymentIntent prior to submission.
	 *
	 * @param {{ quiet?: boolean }} [options]
	 */
	async function preparePaymentElement(options = {}) {
		const { quiet = false } = options;
		const generation = ++prepareGeneration;
		if (!quiet) {
			submitError = '';
			submitSuccess = '';
		}

		preparingPayment = true;
		try {
			teardownPaymentElement();
			if (!publishableKey || !connectedAccountId) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			const { loadStripe } = await import('@stripe/stripe-js');
			const loadedStripe = await loadStripe(publishableKey, {
				stripeAccount: connectedAccountId
			});
			if (generation !== prepareGeneration) {
				return false;
			}
			if (!loadedStripe) {
				throw new Error('Stripe.js failed to load.');
			}

			await tick();
			if (generation !== prepareGeneration) {
				return false;
			}
			if (!paymentElementHost) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			const initialAmountCents = elementsAmountCents ?? 100;
			stripe = loadedStripe;
			elements = stripe.elements({
				mode: 'payment',
				amount: initialAmountCents,
				currency: 'usd',
				appearance: {
					theme: 'night',
					variables: {
						colorPrimary: '#f4ff00',
						colorBackground: '#09090b',
						colorText: '#f8f5dd',
						colorDanger: '#ff6b6b',
						fontFamily: 'inherit',
						borderRadius: '0px'
					}
				}
			});
			paymentElement = elements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			paymentElement.mount(paymentElementHost);
			elementsAmountSync = createElementsAmountSync({
				initialAmountCents,
				updateAmount: (nextAmountCents) => elements.update({ amount: nextAmountCents }),
				onBackgroundError: (updateErr) => {
					amountUpdateError = updateErr.message;
					if (!submitting) {
						submitError = updateErr.message;
					}
				},
				onBackgroundSuccess: () => {
					if (amountUpdateError && submitError === amountUpdateError) {
						submitError = '';
					}
					amountUpdateError = '';
				}
			});
			paymentFormReady = true;
			if (!quiet) {
				submitSuccess = 'Secure payment form loaded below.';
			}
			return true;
		} catch (error) {
			if (generation !== prepareGeneration) {
				return false;
			}
			teardownPaymentElement();
			if (!quiet) {
				submitError = error?.message || 'Unable to prepare payment form.';
			}
			return false;
		} finally {
			if (generation === prepareGeneration) {
				preparingPayment = false;
			}
		}
	}

	/**
	 * Handles `409` or other error responses from `/api/merch/create-payment-intent` and
	 * `/api/merch/update-payment-intent`, refreshing the local quote and Elements amount when
	 * server prices, shipping options, fallback rates, or quote expiry changed.
	 *
	 * @param {Response} response
	 * @param {any} payload
	 * @param {string} fallbackMessage
	 */
	function handlePaymentEndpointFailure(response, payload, fallbackMessage) {
		preparedSignature = '';
		if (response.status === 409 && payload?.error === 'This order has already been completed.') {
			rotateCheckoutAttemptKey();
			paymentIntentId = '';
			paymentIntentClientSecret = '';
			paymentReturnUrl = '';
			activeQuoteVersion = '';
			activeQuoteExpiresAt = '';
		}
		if (payload?.quote) {
			applyServerQuote(payload.quote);
			quoteError = '';
			const refreshedCents = Math.round(Number(payload.quote.totalCents || 0));
			if (elementsAmountSync && Number.isFinite(refreshedCents) && refreshedCents >= 50) {
				elementsAmountSync.updateInBackground(refreshedCents);
			}
		}
		throw new Error(payload?.error || fallbackMessage);
	}

	/**
	 * Verifies that the authoritative server payment intent response matches the customer-visible
	 * quote version, USD currency, non-expired quote window, and exact cent amount before confirming.
	 *
	 * @param {any} payload
	 */
	function verifyAuthoritativePaymentPayload(payload) {
		const expectedTotalCents = Math.round(Number(quote?.totalCents || 0));
		const expectedVersion = String(quote?.quoteVersion || '').trim();
		const serverAmountCents = Number(payload?.amountCents);
		const serverCurrency = String(payload?.currency || '')
			.trim()
			.toLowerCase();
		const serverQuoteVersion = String(payload?.quoteVersion || '').trim();
		const serverQuoteExpiresAt = String(payload?.quoteExpiresAt || '').trim();

		if (
			!Number.isInteger(serverAmountCents) ||
			serverAmountCents < 50 ||
			serverAmountCents !== expectedTotalCents ||
			serverCurrency !== 'usd' ||
			!serverQuoteVersion ||
			(expectedVersion && serverQuoteVersion !== expectedVersion) ||
			isQuoteExpired({ quoteExpiresAt: serverQuoteExpiresAt })
		) {
			preparedSignature = '';
			throw new Error(
				'Order total or quote changed while preparing payment. Review the updated summary and submit again.'
			);
		}

		activeQuoteVersion = serverQuoteVersion;
		activeQuoteExpiresAt = serverQuoteExpiresAt;
		if (quote) {
			quote = {
				...quote,
				quoteVersion: serverQuoteVersion,
				quoteExpiresAt: serverQuoteExpiresAt,
				quoteToken: payload?.quoteToken || quote.quoteToken
			};
		}
	}

	async function createPaymentIntentForSubmission() {
		const response = await fetch('/api/merch/create-payment-intent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(buildCheckoutPayload())
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			handlePaymentEndpointFailure(response, payload, 'Unable to initialize payment.');
		}
		if (!payload?.clientSecret || !payload?.returnUrl) {
			throw new Error('Stripe payment could not be initialized.');
		}

		verifyAuthoritativePaymentPayload(payload);
		paymentIntentId = payload.paymentIntentId || '';
		paymentIntentClientSecret = payload.clientSecret;
		paymentReturnUrl = payload.returnUrl;
		preparedSignature = buildPaymentSignature();
	}

	async function syncPaymentIntentDetails() {
		if (!paymentIntentId || !paymentIntentClientSecret) {
			return createPaymentIntentForSubmission();
		}

		const response = await fetch('/api/merch/update-payment-intent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				paymentIntentId,
				clientSecret: paymentIntentClientSecret,
				...buildCheckoutPayload()
			})
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			handlePaymentEndpointFailure(response, payload, 'Unable to update payment details.');
		}

		verifyAuthoritativePaymentPayload(payload);
		if (payload?.paymentIntentId) {
			paymentIntentId = payload.paymentIntentId;
		}
		if (payload?.clientSecret) {
			paymentIntentClientSecret = payload.clientSecret;
		}
		if (payload?.returnUrl) {
			paymentReturnUrl = payload.returnUrl;
		}
		preparedSignature = buildPaymentSignature();
	}

	/**
	 * @param {any} event
	 */
	async function startCheckout(event) {
		event?.preventDefault?.();
		if (submitting || preparingPayment) return;
		submitError = '';
		submitSuccess = '';

		if (needsAddress) {
			stateTouched = true;
			postalTouched = true;
			applyStateInput(stateInputValue, { commit: true, syncInput: true });
		}

		const preliminaryError = validateCheckoutForm({ requireShippingOption: false });
		if (preliminaryError) {
			submitError = preliminaryError;
			return;
		}

		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		if (
			quotePending ||
			quoteLoading ||
			!quote ||
			quoteError ||
			(hasPrintfulItems && !quote?.printful?.addressReady)
		) {
			await refreshQuote();
		}

		const validationError = validateCheckoutForm({ requireShippingOption: true });
		if (validationError) {
			submitError = validationError;
			return;
		}
		if (!quote || quoteError) {
			submitError = quoteError || 'Your order total is not ready yet. Please retry rates.';
			return;
		}
		if (!quote.quoteToken) {
			await refreshQuote();
			const postRefreshValidationError = validateCheckoutForm({ requireShippingOption: true });
			if (postRefreshValidationError) {
				submitError = postRefreshValidationError;
				return;
			}
			if (!quote || quoteError || !quote.quoteToken) {
				submitError = quoteError || 'Your order total is not ready yet. Please retry rates.';
				return;
			}
		}

		if (!paymentFormReady) {
			await preparePaymentElement({ quiet: true });
		}
		if (!paymentFormReady || !stripe || !elements || !elementsAmountSync) {
			if (!submitError) {
				submitError = 'Stripe payment form is not ready yet.';
			}
			return;
		}

		const finalTotalCents = Math.round(Number(quote.totalCents || 0));
		if (!Number.isFinite(finalTotalCents) || finalTotalCents < 50) {
			submitError = 'Order total must be at least $0.50.';
			return;
		}

		submitting = true;
		try {
			try {
				await elementsAmountSync.ensureSynced(finalTotalCents);
				amountUpdateError = '';
			} catch (err) {
				const updateErr = normalizeElementsAmountUpdateError(err);
				amountUpdateError = updateErr.message;
				throw updateErr;
			}

			// Validate payment inputs in Stripe Elements BEFORE creating any order or PaymentIntent.
			const { error: submitValidationError } = await elements.submit();
			if (submitValidationError) {
				throw new Error(
					submitValidationError.message || 'Please check your payment details and try again.'
				);
			}

			if (paymentIntentId && paymentIntentClientSecret) {
				await syncPaymentIntentDetails();
			} else {
				await createPaymentIntentForSubmission();
			}

			if (
				!paymentIntentClientSecret ||
				!paymentReturnUrl ||
				preparedSignature !== buildPaymentSignature() ||
				Math.round(Number(quote?.totalCents || 0)) !== finalTotalCents ||
				String(quote?.currency || '').toLowerCase() !== 'usd' ||
				activeQuoteVersion !== String(quote?.quoteVersion || '') ||
				isQuoteExpired({ quoteExpiresAt: activeQuoteExpiresAt || quote?.quoteExpiresAt })
			) {
				preparedSignature = '';
				throw new Error('Stripe payment quote could not be verified. Review your order and retry.');
			}

			const { error: stripeError } = await stripe.confirmPayment({
				elements,
				clientSecret: paymentIntentClientSecret,
				confirmParams: {
					return_url: paymentReturnUrl
				}
			});
			if (stripeError) {
				preparedSignature = '';
				throw new Error(stripeError.message || 'Unable to confirm payment.');
			}
		} catch (error) {
			preparedSignature = '';
			submitError = error?.message || 'Unable to confirm payment.';
		} finally {
			submitting = false;
		}
	}
</script>

<svelte:head>
	<title>Checkout • 3 Feet Please Merch</title>
	<meta
		name="description"
		content="Complete your order and support safer streets. Every purchase directly funds 3FP street safety advocacy."
	/>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class="text-surface-50 flex flex-col overflow-hidden">
	<!-- ═══ COMPACT ASPHALT HERO ═══════════════════════════════════ -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 border-b-2 px-6 py-8 sm:px-10 lg:px-14 lg:py-10"
		aria-labelledby="checkout-heading"
	>
		<div class="border-primary-500 flex flex-col gap-4 border-l-4 pl-5 sm:pl-6">
			<p
				class="text-primary-500 m-0 flex flex-wrap items-center gap-2.5 text-xs font-black tracking-[0.22em] uppercase"
			>
				<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
				<IconLock class="h-4 w-4 shrink-0" />
				<span>Secure Checkout · 100% Funds Street Safety</span>
			</p>

			<div class="flex flex-col gap-2">
				<h1
					id="checkout-heading"
					class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-5xl"
				>
					{#if !cartLoaded}
						Loading your cart…
					{:else if cartItems.length === 0}
						Your cart is <span class="text-primary-500">empty.</span>
					{:else}
						Almost there — <span class="text-primary-500">finish strong.</span>
					{/if}
				</h1>
				<p class="text-surface-300 m-0 max-w-2xl text-base leading-snug font-medium">
					{#if !cartLoaded}
						Loading your saved items…
					{:else if cartItems.length === 0}
						Browse the shop to find something that supports safer streets.
					{:else}
						Complete your shipping and payment details on one page. Every order funds real street
						safety advocacy.
					{/if}
				</p>
			</div>

			{#if data.canceled && cartLoaded && cartItems.length > 0}
				<div
					class="bg-warning-500 text-surface-950 flex items-center gap-3 px-5 py-3 text-xs font-black uppercase"
				>
					<IconSparkles class="h-4 w-4 shrink-0" />
					<span>Checkout was canceled — your cart is still here, ready when you are.</span>
				</div>
			{/if}
			{#if data.loadError}
				<div
					class="bg-error-500 text-surface-950 px-5 py-3 text-xs font-black uppercase"
					role="alert"
				>
					<span>{data.loadError}</span>
				</div>
			{/if}
		</div>
	</section>

	{#if !cartLoaded}
		<div class="bg-surface-950 px-6 py-10 text-sm font-bold uppercase sm:px-10" role="status">
			Loading your cart…
		</div>
	{:else if cartItems.length === 0}
		<section class="bg-surface-950 flex flex-col items-start gap-4 px-6 py-10 sm:px-10 lg:px-14">
			<p class="text-surface-300 m-0 max-w-xl text-sm leading-relaxed">
				Your cart is empty. Add an item from the shop to continue to checkout.
			</p>
			<a
				href="/merch"
				class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
			>
				<IconPackage class="h-4 w-4" /> Browse the shop
			</a>
		</section>
	{:else}
		<div class="bg-surface-900 border-surface-800 space-y-2 border-b px-6 py-4 lg:hidden">
			<div class="flex items-center justify-between gap-4">
				<div class="min-w-0">
					<p class="text-surface-300 m-0 text-xs font-bold uppercase">
						{cartItemCount} item{cartItemCount === 1 ? '' : 's'}
						{#if quoteLoading}
							<span>· Updating…</span>
						{/if}
					</p>
					<p class="text-primary-500 m-0 text-lg font-black tabular-nums">
						{formatCurrency(displayTotalCents)}
					</p>
				</div>
				<a
					href="#checkout-summary"
					class="text-primary-500 border-primary-500 inline-flex min-h-6 shrink-0 items-center border-b text-xs font-black tracking-wide uppercase hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				>
					View summary
				</a>
			</div>
			{#if quoteError}
				<p class="text-warning-500 m-0 text-xs font-bold" role="alert">{quoteError}</p>
			{/if}
		</div>
		<!-- ═══ MAIN SPLIT GRID ════════════════════════════════════════ -->
		<div
			class="bg-surface-950 grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.3fr)_minmax(24rem,1fr)]"
		>
			<!-- ── LEFT: Form ────────────────────────────────────────── -->
			<form
				id="merch-checkout-form"
				class="border-surface-800 divide-surface-800 flex min-w-0 flex-col divide-y-[3px] lg:border-r-[3px]"
				onsubmit={startCheckout}
			>
				<!-- 01: Contact -->
				<section
					class="flex flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14"
					aria-labelledby="step-contact"
				>
					<div class="flex items-start gap-4">
						<span
							class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-12 sm:text-4xl"
						>
							01
						</span>
						<div class="flex flex-1 items-start justify-between gap-4">
							<div>
								<h2
									id="step-contact"
									class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl"
								>
									Contact Info
								</h2>
								<p class="text-surface-300 m-0 mt-1 text-sm">
									Where we'll send your order confirmation
								</p>
							</div>
							<span
								class="bg-primary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
							>
								<IconUser class="h-5 w-5" />
							</span>
						</div>
					</div>

					<div class="grid gap-4 sm:grid-cols-2">
						<div class="flex flex-col gap-1.5">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for="customer_name"
							>
								Full Name
							</label>
							<input
								id="customer_name"
								autocomplete="name"
								class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
								bind:value={customerName}
								oninput={clearStaleCheckoutFeedback}
								maxlength="140"
								placeholder="Jane Smith"
							/>
						</div>
						<div class="flex flex-col gap-1.5">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for="customer_email"
							>
								Email <span class="text-tertiary-500 font-black">*</span>
							</label>
							<input
								id="customer_email"
								type="email"
								autocomplete="email"
								class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
								bind:value={customerEmail}
								oninput={clearStaleCheckoutFeedback}
								required
								placeholder="jane@example.com"
							/>
						</div>
						<div class="flex flex-col gap-1.5 sm:col-span-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for="customer_phone"
							>
								Phone <span class="text-surface-300 font-normal tracking-normal normal-case italic"
									>(optional)</span
								>
							</label>
							<input
								id="customer_phone"
								type="tel"
								autocomplete="tel"
								class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
								bind:value={customerPhone}
								oninput={clearStaleCheckoutFeedback}
								maxlength="40"
								placeholder="+1 555 000 0000"
							/>
						</div>
					</div>
				</section>

				<!-- Manual fulfillment -->
				{#if hasManualItems}
					<section
						class="flex flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14"
						aria-labelledby="step-fulfillment"
					>
						<div class="flex items-start gap-4">
							<span
								class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-12 sm:text-4xl"
							>
								02
							</span>
							<div class="flex flex-1 items-start justify-between gap-4">
								<div>
									<h2
										id="step-fulfillment"
										class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl"
									>
										Fulfillment Method
									</h2>
									<p class="text-surface-300 m-0 mt-1 text-sm">
										How 3FP will get your items to you
									</p>
								</div>
								<span
									class="bg-secondary-500 text-surface-50 flex h-10 w-10 shrink-0 items-center justify-center"
								>
									<IconTruck class="h-5 w-5" />
								</span>
							</div>
						</div>

						<div class="flex flex-col gap-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for="manual_method"
							>
								Select method
							</label>
							<select
								id="manual_method"
								class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
								bind:value={manualFulfillmentMethodId}
								onchange={() => {
									clearStaleCheckoutFeedback();
									scheduleQuote();
								}}
								required
							>
								<option value="" disabled>Pick one…</option>
								{#each manualMethods as method (method.id)}
									<option value={method.id}>
										{method.name}{method.shipping_speed_label
											? ` · ${method.shipping_speed_label}`
											: ''}
									</option>
								{/each}
							</select>
							{#if selectedManualMethod?.description}
								<p class="text-surface-300 m-0 text-xs">{selectedManualMethod.description}</p>
							{/if}
							{#if quote?.manual?.matchedRule}
								<p class="text-primary-500 m-0 text-xs font-bold">
									Flat rate based on {formatRule(
										quote.manual.matchedRule,
										quote.manual.matchedRule.metric_type
									)}.
								</p>
							{/if}
						</div>
					</section>
				{/if}

				<!-- Shipping Address -->
				{#if needsAddress}
					<section
						class="flex flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14"
						aria-labelledby="step-address"
					>
						<div class="flex items-start gap-4">
							<span
								class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-12 sm:text-4xl"
							>
								{hasManualItems ? '03' : '02'}
							</span>
							<div class="flex flex-1 items-start justify-between gap-4">
								<div>
									<h2
										id="step-address"
										class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl"
									>
										Shipping Address
									</h2>
									<p class="text-surface-300 m-0 mt-1 text-sm">
										US addresses only — enter a 2-letter state and 5-digit ZIP code
									</p>
								</div>
								<span
									class="bg-tertiary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
								>
									<IconMapPin class="h-5 w-5" />
								</span>
							</div>
						</div>

						<div class="grid gap-4 sm:grid-cols-2">
							<div class="flex flex-col gap-1.5 sm:col-span-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="line1"
								>
									Address Line 1 <span class="text-tertiary-500 font-black">*</span>
								</label>
								<input
									id="line1"
									autocomplete="shipping address-line1"
									class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
									bind:value={line1}
									required={needsAddress}
									oninput={handleAddressFieldChange}
									placeholder="123 Main St"
								/>
							</div>
							<div class="flex flex-col gap-1.5 sm:col-span-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="line2"
								>
									Address Line 2 <span
										class="text-surface-300 font-normal tracking-normal normal-case italic"
										>(optional)</span
									>
								</label>
								<input
									id="line2"
									autocomplete="shipping address-line2"
									class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
									bind:value={line2}
									oninput={handleAddressFieldChange}
									placeholder="Apt, suite, unit, etc."
								/>
							</div>
							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="city"
								>
									City <span class="text-tertiary-500 font-black">*</span>
								</label>
								<input
									id="city"
									autocomplete="shipping address-level2"
									class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm"
									bind:value={city}
									required={needsAddress}
									oninput={handleAddressFieldChange}
									placeholder="Portland"
								/>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<Combobox
									ids={{
										input: 'state',
										label: 'state-label',
										content: stateListboxId,
										item: (code) => `state-option-${code}`
									}}
									collection={stateCollection}
									highlightedValue={stateHighlightedCode || null}
									value={normalizedStateRegion ? [normalizedStateRegion] : []}
									inputValue={stateInputValue}
									allowCustomValue
									selectionBehavior="preserve"
									required={needsAddress}
									invalid={stateInvalid}
									onOpenChange={onStateOpenChange}
									onHighlightChange={onStateHighlightChange}
									onInteractOutside={onStateInteractOutside}
									onInputValueChange={onStateInputValueChange}
									onValueChange={onStateValueChange}
									inputBehavior="autohighlight"
									placeholder="Search state…"
									openOnClick
									class="flex w-full min-w-0 flex-col gap-1.5"
								>
									<Combobox.Label
										id="state-label"
										for="state"
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									>
										State <span class="text-tertiary-500 font-black">*</span>
									</Combobox.Label>
									<Combobox.Control
										class="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-stretch"
									>
										<Combobox.Input
											id="state"
											autocomplete="shipping address-level1"
											required={needsAddress}
											aria-expanded={stateComboboxAria.ariaExpanded}
											aria-controls={stateComboboxAria.ariaControls ?? null}
											aria-activedescendant={stateComboboxAria.ariaActiveDescendant ?? null}
											aria-invalid={stateInvalid || undefined}
											aria-describedby={stateError ? 'state-error' : undefined}
											onkeydown={onStateInputKeydown}
											oninput={onStateDomInput}
											onchange={onStateDomChange}
											onblur={onStateDomBlur}
											class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full min-w-0 border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm {stateInvalid
												? 'border-error-500!'
												: ''}"
										/>
										<Combobox.Trigger
											aria-expanded={stateComboboxAria.ariaExpanded}
											aria-controls={stateComboboxAria.ariaControls ?? null}
											class="border-surface-700 bg-surface-900 text-surface-200 hover:bg-surface-800 hover:text-primary-500 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center border-2 border-l-0 px-3 transition {stateInvalid
												? 'border-error-500!'
												: ''}"
											aria-label="Toggle state options"
										/>
									</Combobox.Control>
									<Portal>
										<Combobox.Positioner class={stateComboboxAria.isListboxOpen ? '' : 'hidden'}>
											<Combobox.Content
												hidden={!stateComboboxAria.isListboxOpen}
												class="bg-surface-950 border-primary-500 z-50 max-h-64 overflow-auto border-2 p-1 {stateComboboxAria.isListboxOpen
													? ''
													: 'hidden'}"
											>
												{#each stateItems as region (region.code)}
													<Combobox.Item
														item={region}
														class="text-surface-50 hover:bg-primary-500 hover:text-surface-950 data-[highlighted]:bg-primary-500 data-[highlighted]:text-surface-950 flex min-h-11 cursor-pointer items-center justify-between gap-2 p-2 text-sm font-bold"
													>
														<Combobox.ItemText>{region.code} - {region.name}</Combobox.ItemText>
														<Combobox.ItemIndicator />
													</Combobox.Item>
												{/each}
											</Combobox.Content>
										</Combobox.Positioner>
									</Portal>
								</Combobox>
								<p
									id="state-status"
									role="status"
									aria-live="polite"
									aria-atomic="true"
									class={stateComboboxAria.showEmptyStatus
										? 'border-surface-700 bg-surface-950 text-surface-300 m-0 border-2 px-3 py-2 text-xs font-medium'
										: 'sr-only'}
								>
									{stateStatusMessage}
								</p>
								{#if stateError}
									<p id="state-error" class="text-error-400 m-0 text-xs font-bold" role="alert">
										{stateError}
									</p>
								{/if}
							</div>
							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="postal"
								>
									ZIP Code <span class="text-tertiary-500 font-black">*</span>
								</label>
								<input
									id="postal"
									autocomplete="shipping postal-code"
									inputmode="numeric"
									maxlength="10"
									aria-invalid={Boolean(postalError) || undefined}
									aria-describedby={postalError ? 'postal-error' : undefined}
									class="border-surface-700 bg-surface-900 text-surface-50 focus:border-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus:outline-none sm:text-sm {postalError
										? 'border-error-500!'
										: ''}"
									bind:value={postalCode}
									required={needsAddress}
									oninput={handleAddressFieldChange}
									onblur={() => {
										postalTouched = true;
									}}
									placeholder="97201"
								/>
								{#if postalError}
									<p id="postal-error" class="text-error-400 m-0 text-xs font-bold" role="alert">
										{postalError}
									</p>
								{/if}
							</div>
							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="country"
								>
									Country
								</label>
								<input
									id="country"
									class="border-surface-800 bg-surface-900 text-surface-300 w-full border-2 px-4 py-3 text-base font-medium sm:text-sm"
									value="United States"
									disabled
								/>
							</div>
						</div>
					</section>
				{/if}

				<!-- Printful Shipping -->
				{#if hasPrintfulItems}
					<section
						class="flex flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14"
						aria-labelledby="step-shipping-speed"
					>
						<div class="flex items-start gap-4">
							<span
								class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-12 sm:text-4xl"
							>
								{hasManualItems ? '04' : '03'}
							</span>
							<div class="flex flex-1 items-start justify-between gap-4">
								<div>
									<h2
										id="step-shipping-speed"
										class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl"
									>
										Shipping Speed
									</h2>
									<p class="text-surface-300 m-0 mt-1 text-sm">
										US delivery rates for your apparel order
									</p>
								</div>
								<span
									class="bg-primary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
								>
									<IconTruck class="h-5 w-5" />
								</span>
							</div>
						</div>

						{#if activeRateWarning}
							<div
								data-rate-warning
								class="bg-warning-500 text-surface-950 flex flex-wrap items-center justify-between gap-3 p-4 text-xs font-black uppercase"
								role="status"
							>
								<div class="flex items-start gap-2.5">
									<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" />
									<span>{activeRateWarning}</span>
								</div>
								<button
									type="button"
									class="bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-3 py-2 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
									disabled={quoteLoading}
									onclick={() => refreshQuote()}
								>
									<IconRefreshCw
										class="h-3.5 w-3.5 {quoteLoading ? 'motion-safe:animate-spin' : ''}"
									/>
									<span>Retry live rates</span>
								</button>
							</div>
						{/if}

						{#if quote?.printful?.addressReady && (quote?.printful?.options?.length ?? 0) > 0}
							{#if usingFallbackRates && fallbackShippingOption}
								<div class="border-warning-500 bg-surface-900 flex flex-col gap-4 border-2 p-4">
									<div class="flex items-center justify-between gap-3">
										<div>
											<p class="m-0 text-sm font-black uppercase">{fallbackShippingOption.name}</p>
											{#if fallbackShippingOption.minDeliveryDays || fallbackShippingOption.maxDeliveryDays}
												<p class="text-surface-300 m-0 mt-0.5 text-xs font-medium">
													Estimated {fallbackShippingOption.minDeliveryDays ||
														fallbackShippingOption.maxDeliveryDays}{#if fallbackShippingOption.maxDeliveryDays && fallbackShippingOption.minDeliveryDays !== fallbackShippingOption.maxDeliveryDays}–{fallbackShippingOption.maxDeliveryDays}{/if}
													business days
												</p>
											{/if}
										</div>
										<span class="text-primary-500 text-lg font-black italic tabular-nums">
											{formatCurrency(fallbackShippingOption.amountCents)}
										</span>
									</div>
									<label
										for="accept_fallback_shipping"
										class="border-surface-700 flex min-h-11 cursor-pointer items-start gap-3 border-t pt-3 transition {hasValidFallbackAcceptance
											? 'text-primary-500'
											: 'text-surface-50'}"
									>
										<input
											id="accept_fallback_shipping"
											type="checkbox"
											checked={hasValidFallbackAcceptance}
											onchange={(e) => {
												clearStaleCheckoutFeedback();
												if (e.currentTarget.checked && fallbackEstimateCents !== null) {
													fallbackShippingAccepted = true;
													acceptedFallbackAmountCents = fallbackEstimateCents;
													printfulShippingOptionId = fallbackShippingOption.id;
												} else {
													fallbackShippingAccepted = false;
													acceptedFallbackAmountCents = null;
													printfulShippingOptionId = '';
												}
												void refreshQuote();
											}}
											class="accent-primary-500 mt-0.5 h-5 w-5 shrink-0 cursor-pointer"
										/>
										<span class="text-xs leading-snug font-bold uppercase">
											I accept the estimated US shipping rate of {formatCurrency(
												fallbackShippingOption.amountCents
											)} while live carrier rates are unavailable.
										</span>
									</label>
								</div>
							{:else}
								<div class="border-surface-50 flex flex-col border-t-2">
									{#each quote.printful.options as option (option.id)}
										{@const isSelected = printfulShippingOptionId === option.id}
										<label
											class="border-surface-800 flex cursor-pointer items-center gap-4 border-b px-4 py-4 transition {isSelected
												? 'bg-primary-500 text-surface-950'
												: 'text-surface-50 hover:bg-surface-900'}"
										>
											<input
												type="radio"
												name="printful_shipping_option"
												value={option.id}
												checked={isSelected}
												onchange={() => {
													clearStaleCheckoutFeedback();
													printfulShippingOptionId = option.id;
													scheduleQuote();
												}}
												class="sr-only"
											/>
											<span
												class="flex h-5 w-5 shrink-0 items-center justify-center border-2 {isSelected
													? 'border-surface-950 bg-surface-950 text-primary-500'
													: 'border-surface-50'}"
												aria-hidden="true"
											>
												{#if isSelected}
													<IconCheck class="h-3.5 w-3.5" />
												{/if}
											</span>
											<div class="flex-1">
												<div class="flex items-center justify-between gap-3">
													<span class="text-sm font-black uppercase">{option.name}</span>
													<span class="text-base font-black italic tabular-nums">
														{formatCurrency(option.amountCents)}
													</span>
												</div>
												{#if option.minDeliveryDays || option.maxDeliveryDays}
													<div class="mt-0.5 text-xs font-medium opacity-80">
														Estimated {option.minDeliveryDays ||
															option.maxDeliveryDays}{#if option.maxDeliveryDays && option.minDeliveryDays !== option.maxDeliveryDays}–{option.maxDeliveryDays}{/if}
														business days
													</div>
												{/if}
											</div>
										</label>
									{/each}
								</div>
							{/if}
						{:else if hasCompleteUsShippingAddress && quoteLoading}
							<div
								class="border-surface-700 bg-surface-900 text-surface-300 flex items-center gap-3 border-2 p-4 text-sm"
								role="status"
							>
								<IconLoaderCircle
									class="text-primary-500 h-5 w-5 shrink-0 motion-safe:animate-spin"
								/>
								<span>Checking shipping rates for your US address…</span>
							</div>
						{:else if hasCompleteUsShippingAddress && quoteError}
							<div
								data-rate-warning
								class="bg-warning-500 text-surface-950 flex flex-wrap items-center justify-between gap-3 p-4 text-xs font-black uppercase"
								role="alert"
							>
								<div class="flex items-start gap-2.5">
									<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" />
									<span>{quoteError}</span>
								</div>
								<button
									type="button"
									class="bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-3 py-2 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
									disabled={quoteLoading}
									onclick={() => refreshQuote()}
								>
									<IconRefreshCw class="h-3.5 w-3.5" />
									<span>Retry live rates</span>
								</button>
							</div>
						{:else}
							<div
								class="border-surface-700 bg-surface-900 text-surface-300 flex items-center gap-3 border-2 p-4 text-sm"
							>
								<IconMapPin class="text-primary-500 h-5 w-5 shrink-0" />
								<span>
									Enter your US street, city, 2-letter state, and 5-digit ZIP code above to unlock
									shipping rates.
								</span>
							</div>
						{/if}
					</section>
				{/if}

				<!-- Support 3FP (Full-bleed Magenta Color Block) -->
				<section
					class="bg-tertiary-500 text-surface-950 flex flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14"
					aria-labelledby="step-donation"
				>
					<div class="flex items-start justify-between gap-4">
						<div>
							<p class="m-0 flex items-center gap-2 text-xs font-black tracking-[0.22em] uppercase">
								<IconHeart class="h-4 w-4" /> Every dollar counts
							</p>
							<h2
								id="step-donation"
								class="text-surface-950! m-0 mt-1 text-3xl font-black uppercase italic sm:text-4xl"
							>
								Double Your Impact
							</h2>
							<p class="m-0 mt-1 text-sm font-medium">
								Add a donation — 100% goes to street safety advocacy
							</p>
						</div>
						<span
							class="bg-surface-950 text-primary-500 flex h-12 w-12 shrink-0 items-center justify-center"
						>
							<IconHeart class="h-6 w-6" />
						</span>
					</div>

					<div class="flex flex-col gap-5">
						<div class="flex flex-wrap gap-2">
							<button
								type="button"
								aria-pressed={Number(donationAmount) === 0}
								class="border-surface-950 cursor-pointer border-[3px] px-4 py-2.5 text-xs font-black tracking-wide uppercase transition {Number(
									donationAmount
								) === 0
									? 'bg-surface-950 text-primary-500'
									: 'text-surface-950 hover:bg-surface-950 hover:text-surface-50 bg-transparent'}"
								onclick={() => {
									clearStaleCheckoutFeedback();
									donationAmount = 0;
									scheduleQuote();
								}}
							>
								No thanks
							</button>
							{#each donationPresets as preset (preset)}
								<button
									type="button"
									aria-pressed={Number(donationAmount) === preset}
									class="border-surface-950 cursor-pointer border-[3px] px-4 py-2.5 text-xs font-black tracking-wide uppercase tabular-nums transition {Number(
										donationAmount
									) === preset
										? 'bg-surface-950 text-primary-500'
										: 'text-surface-950 hover:bg-surface-950 hover:text-surface-50 bg-transparent'}"
									onclick={() => {
										clearStaleCheckoutFeedback();
										donationAmount = preset;
										scheduleQuote();
									}}
								>
									${preset}
								</button>
							{/each}
						</div>

						<div class="flex flex-wrap items-center gap-3">
							<label for="donation" class="text-xs font-black tracking-[0.18em] uppercase">
								Custom:
							</label>
							<div class="relative">
								<span
									class="text-surface-50 pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm font-black"
								>
									$
								</span>
								<input
									id="donation"
									type="number"
									min="0"
									step="1"
									class="border-surface-950 bg-surface-950 text-surface-50 w-36 border-2 py-2.5 pr-3 pl-7 text-base font-black tabular-nums focus:outline-none sm:text-sm"
									bind:value={donationAmount}
									oninput={() => {
										clearStaleCheckoutFeedback();
										scheduleQuote();
									}}
								/>
							</div>
						</div>
					</div>
				</section>
				<section
					class="bg-surface-100-900 text-surface-950-50 flex flex-col gap-1.5 px-6 py-6 sm:px-10"
				>
					<label class="text-xs font-black tracking-[0.18em] uppercase" for="notes">
						Order Notes <span class="font-medium tracking-normal normal-case italic"
							>(optional)</span
						>
					</label>
					<textarea
						id="notes"
						class="border-surface-950 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 w-full resize-none border-2 p-3 text-base font-medium sm:text-sm"
						rows="3"
						bind:value={notes}
						oninput={clearStaleCheckoutFeedback}
						placeholder="Any special instructions or requests…"></textarea>
				</section>
			</form>

			<!-- ── RIGHT: Order Summary + Payment ───────────────────── -->
			<LandmarkAside
				ariaLabel="Order summary and payment"
				class="bg-surface-950 flex min-w-0 flex-col"
			>
				<section
					id="checkout-summary"
					class="sticky top-16 flex flex-col gap-6 px-6 py-10 sm:px-10"
					aria-labelledby="order-summary-heading"
				>
					<!-- Header -->
					<div class="flex items-center justify-between gap-3">
						<div>
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Summary & Payment
							</p>
							<h2
								id="order-summary-heading"
								class="text-surface-50! m-0 text-3xl font-black uppercase italic"
							>
								Your Order
							</h2>
						</div>
						<span
							class="bg-primary-500 text-surface-950 flex h-11 w-11 shrink-0 items-center justify-center"
						>
							<IconPackage class="h-5 w-5" />
						</span>
					</div>

					<!-- Cart items -->
					{#if cartItems.length === 0}
						<div class="border-surface-50 border-t-2 pt-6">
							<p class="text-surface-300 m-0 text-sm font-bold uppercase">Your cart is empty.</p>
						</div>
					{:else}
						<ul class="border-surface-50 m-0 list-none border-t-2 p-0">
							{#each cartItems as line (line.variantId)}
								{@const qty = Number(line.quantity || 1)}
								{@const thumbUrl = optimizedImageUrl(line.productImageUrl, {
									width: 128,
									quality: 64
								})}
								<li class="border-surface-800 flex items-start gap-3 border-b py-4">
									{#if thumbUrl && !failedImageUrls[thumbUrl]}
										<img
											src={thumbUrl}
											alt={line.productName}
											class="bg-surface-50 h-14 w-14 shrink-0 object-contain p-1"
											use:watchImageError={() => markImageFailed(thumbUrl)}
										/>
									{:else}
										<div
											class="bg-surface-900 border-surface-700 flex h-14 w-14 shrink-0 items-center justify-center border"
											aria-hidden="true"
										>
											<IconSparkles class="text-surface-300 h-5 w-5" />
										</div>
									{/if}
									<div class="min-w-0 flex-1">
										<p class="m-0 truncate text-sm leading-tight font-black uppercase">
											{line.productName}
										</p>
										<p class="text-surface-300 m-0 mt-0.5 truncate text-xs">{line.variantName}</p>
										<p class="text-primary-500 m-0 mt-1 text-xs font-black tabular-nums">
											{qty} × {formatCurrency(line.priceCents)}
										</p>
										<div class="mt-2 flex items-center">
											<div
												class="border-surface-700 bg-surface-900 inline-flex items-center border-2"
											>
												<button
													type="button"
													class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
													disabled={cartControlsDisabled || qty <= 1}
													onclick={() => setCartLineQuantity(line.variantId, qty - 1)}
													aria-label={`Decrease quantity for ${line.productName}`}
												>
													<IconMinus class="h-3.5 w-3.5" />
												</button>
												<span class="min-w-8 px-1 text-center text-xs font-black tabular-nums">
													{qty}
												</span>
												<button
													type="button"
													class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
													disabled={cartControlsDisabled || qty >= 20}
													onclick={() => setCartLineQuantity(line.variantId, qty + 1)}
													aria-label={`Increase quantity for ${line.productName}`}
												>
													<IconPlus class="h-3.5 w-3.5" />
												</button>
											</div>
										</div>
									</div>
									<button
										type="button"
										class="border-surface-700 text-surface-300 enabled:hover:border-primary-500 enabled:hover:text-primary-500 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center border-2 transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
										disabled={cartControlsDisabled}
										onclick={() => removeCartLine(line.variantId)}
										aria-label={`Remove ${line.productName}`}
									>
										<IconX class="h-3.5 w-3.5" />
									</button>
								</li>
							{/each}
						</ul>
					{/if}

					<!-- Status & Alerts -->
					{#if quoteLoading}
						<div class="text-primary-500 flex items-center gap-2 text-xs font-bold uppercase">
							<IconLoaderCircle class="h-4 w-4 motion-safe:animate-spin" />
							<span>Updating totals…</span>
						</div>
					{/if}
					{#if activeRateWarning}
						<div
							class="bg-warning-500 text-surface-950 flex flex-col gap-2 p-4 text-xs font-black uppercase"
							role="status"
						>
							<div class="flex items-start gap-2">
								<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" />
								<span>{activeRateWarning}</span>
							</div>
							<div>
								<button
									type="button"
									class="bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
									disabled={quoteLoading}
									onclick={() => refreshQuote()}
								>
									<IconRefreshCw
										class="h-3.5 w-3.5 {quoteLoading ? 'motion-safe:animate-spin' : ''}"
									/>
									<span>Retry live rates</span>
								</button>
							</div>
						</div>
					{/if}
					{#if quoteError}
						<div
							class="bg-warning-500 text-surface-950 flex flex-wrap items-center justify-between gap-2 p-4 text-xs font-black uppercase"
							role="alert"
						>
							<span>{quoteError}</span>
							<button
								type="button"
								class="bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
								disabled={quoteLoading}
								onclick={() => refreshQuote()}
							>
								<IconRefreshCw class="h-3.5 w-3.5" />
								<span>Retry</span>
							</button>
						</div>
					{/if}
					{#if submitError}
						<div
							class="bg-error-500 text-surface-950 p-4 text-xs font-black uppercase"
							role="alert"
						>
							{submitError}
						</div>
					{/if}
					{#if submitSuccess}
						<div
							class="bg-success-500 text-surface-950 flex items-center gap-2 p-4 text-xs font-black uppercase"
						>
							<IconCheck class="h-4 w-4 shrink-0" />
							<span>{submitSuccess}</span>
						</div>
					{/if}

					<!-- Totals (always visible when cart has items) -->
					<div class="border-surface-50 flex flex-col gap-2 border-t-2 pt-4 text-sm">
						<div class="flex items-center justify-between">
							<span class="text-surface-300">Subtotal</span>
							<span class="font-bold tabular-nums">{formatCurrency(displaySubtotalCents)}</span>
						</div>
						{#if hasManualItems}
							<div class="flex items-center justify-between">
								<span class="text-surface-300">
									{quote?.manual?.selectedMethod?.name ||
										selectedManualMethod?.name ||
										'Fulfillment'}
								</span>
								<span class="font-bold tabular-nums">
									{formatCurrency(displayManualFeeCents)}
								</span>
							</div>
						{/if}
						{#if hasPrintfulItems}
							<div class="flex items-center justify-between gap-2">
								<span class="text-surface-300">
									{quote?.printful?.selectedOption?.name || 'Shipping'}
								</span>
								<span class="font-bold tabular-nums">
									{#if quote?.printful?.selectedOption}
										{formatCurrency(displayPrintfulFeeCents)}
									{:else if usingFallbackRates && fallbackEstimateCents !== null}
										<span class="text-warning-500 text-xs uppercase">
											Accept {formatCurrency(fallbackEstimateCents)} est.
										</span>
									{:else if hasCompleteUsShippingAddress}
										<span class="text-warning-500 text-xs uppercase">Select rate</span>
									{:else}
										<span class="text-surface-300 text-xs uppercase">Enter 5-digit ZIP</span>
									{/if}
								</span>
							</div>
						{/if}
						<div class="flex items-center justify-between">
							<span class="text-surface-300">Tax</span>
							<span class="font-bold tabular-nums">{formatCurrency(displayTaxCents)}</span>
						</div>
						<div
							class="flex items-center justify-between {displayDonationCents > 0
								? 'text-tertiary-400 font-bold'
								: ''}"
						>
							<span
								class="flex items-center gap-1.5 {displayDonationCents > 0
									? ''
									: 'text-surface-300'}"
							>
								<IconHeart class="h-3.5 w-3.5" />
								Donation
							</span>
							<span class="font-bold tabular-nums">{formatCurrency(displayDonationCents)}</span>
						</div>
						<div
							class="border-surface-800 mt-2 flex items-baseline justify-between border-t-2 pt-3"
						>
							<span class="text-xs font-black tracking-[0.2em] uppercase">Total</span>
							<span class="text-primary-500 text-3xl font-black italic tabular-nums">
								{formatCurrency(displayTotalCents)}
							</span>
						</div>
					</div>

					<!-- Payment form container -->
					<div class="border-surface-700 bg-surface-900 flex flex-col gap-3 border-2 p-5">
						<div
							class="text-primary-500 flex items-center gap-2 text-xs font-black tracking-[0.2em] uppercase"
						>
							<IconCreditCard class="h-4 w-4" />
							<span>Card Details</span>
						</div>
						<div bind:this={paymentElementHost}></div>
						{#if !paymentFormReady}
							<p class="text-surface-300 m-0 text-xs leading-relaxed">
								{data.canCheckout
									? 'The secure card form loads automatically as the page initializes.'
									: 'Card entry will appear once Stripe is connected for this store.'}
							</p>
						{/if}
					</div>

					{#if !data.canCheckout}
						<div
							class="bg-secondary-500 text-surface-50 flex items-center gap-3 p-4 text-xs font-bold uppercase"
						>
							<IconShieldCheck class="text-primary-500 h-4 w-4 shrink-0" />
							<span>Checkout is disabled until Stripe is connected for this store.</span>
						</div>
					{/if}

					<!-- Pay Button -->
					<button
						type="submit"
						form="merch-checkout-form"
						class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 flex w-full cursor-pointer items-center justify-center gap-3 px-7 py-5 text-base font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-40"
						disabled={payButtonDisabled}
					>
						{#if preparingPayment}
							<IconLoaderCircle class="h-5 w-5 motion-safe:animate-spin" />
							<span>Loading secure payment form…</span>
						{:else if submitting}
							<IconLoaderCircle class="h-5 w-5 motion-safe:animate-spin" />
							<span>Confirming your order…</span>
						{:else}
							<IconLock class="h-5 w-5" />
							<span>Pay {formatCurrency(displayTotalCents)} — Ride Loud</span>
						{/if}
					</button>

					<!-- Trust row -->
					<div
						class="text-surface-300 flex flex-wrap items-center justify-center gap-3 text-xs font-bold tracking-[0.14em] uppercase"
					>
						<span class="flex items-center gap-1.5">
							<IconShieldCheck class="text-primary-500 h-4 w-4" /> Stripe secured
						</span>
						<span>·</span>
						<span class="flex items-center gap-1.5">
							<IconHeart class="text-tertiary-500 h-4 w-4" /> Funds street safety
						</span>
					</div>
				</section>
			</LandmarkAside>
		</div>
	{/if}
</div>
