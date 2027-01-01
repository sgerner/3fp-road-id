<script>
	import { onDestroy, onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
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
	import { Combobox, Portal, useListCollection } from '@skeletonlabs/skeleton-svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { merchCart } from '#lib/merch/cart';
	import {
		createMerchCheckoutController,
		isCheckoutDetailsComplete
	} from '#lib/merch/checkoutController';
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
		getComboboxViewportBounds,
		measureComboboxPlacement,
		observeComboboxViewport,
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
	/** @type {any} */
	let quote = $state(null);
	/** @type {any} */
	let quoteLoading = $state(false);
	/** @type {any} */
	let quotePending = $state(false);
	/** @type {any} */
	let quoteError = $state('');
	/** @type {boolean} */
	let quoteRetryable = $state(true);
	/** @type {any} */
	let submitError = $state('');
	/** @type {any} */
	let submitSuccess = $state('');
	let checkoutLiveStatus = $state({ message: '', seq: 0 });
	/** @type {any} */
	let submitting = $state(false);
	/** @type {any} */
	let preparingPayment = $state(false);
	/** @type {any} */
	let startingHostedCheckout = $state(false);
	/** @type {any} */
	let paymentFormReady = $state(false);
	/** @type {any} */
	let paymentSetupError = $state('');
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
	/** @type {HTMLElement | null} */
	let checkoutSummarySection = $state(null);
	/** @type {HTMLAnchorElement | null} */
	let emptyCartShopLink = $state(null);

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
	let stateOpenUpward = $state(false);
	/** @type {number | null} */
	let stateListboxMaxHeight = $state(null);
	let stateHighlightedCode = $state('');
	let stateHighlightInteracted = $state(false);
	const stateListboxId = 'state-listbox';

	function getStateControlElement() {
		if (typeof document === 'undefined') return null;
		return (
			document.getElementById('state-control') ||
			document.getElementById('state')?.closest('[data-part="control"]') ||
			document.getElementById('state')
		);
	}

	function getStateComboboxBoundary() {
		if (typeof window === 'undefined') {
			return 'clipping-ancestors';
		}
		const headerEl = document.querySelector('.app-header');
		const bounds = getComboboxViewportBounds({
			viewportWidth: window.innerWidth,
			viewportHeight: window.innerHeight,
			visualViewport: window.visualViewport || null,
			headerRect: headerEl?.getBoundingClientRect?.() || null,
			topPadding: 8,
			bottomPadding: 8
		});
		return {
			x: bounds.x,
			y: bounds.y,
			width: bounds.width,
			height: bounds.height
		};
	}

	function updateStateListboxPlacement() {
		if (typeof window === 'undefined') return;
		const controlEl = getStateControlElement();
		if (!controlEl) return;
		const placement = measureComboboxPlacement(controlEl, {
			preferredMaxHeight: 256,
			menuGap: 4
		});
		stateOpenUpward = placement.openUpward;
		stateListboxMaxHeight = placement.maxHeight;
	}

	$effect(() => {
		if (!stateOpen || typeof window === 'undefined') return;
		updateStateListboxPlacement();
		return observeComboboxViewport(updateStateListboxPlacement);
	});

	/** @type {any} */
	const stateComboboxPositioning = $derived({
		placement: stateOpenUpward ? 'top' : 'bottom',
		flip: true,
		slide: false,
		sameWidth: true,
		fitViewport: true,
		gutter: 4,
		overflowPadding: 8,
		boundary: getStateComboboxBoundary
	});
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
	const printfulFulfillmentAvailable = $derived(data?.printfulFulfillmentAvailable !== false);
	const printfulLiveQuoteReady = $derived(
		Boolean(quote?.printful?.addressReady && (quote?.printful?.options?.length ?? 0) > 0)
	);
	const printfulCheckoutPaused = $derived(
		Boolean(
			hasPrintfulItems &&
			!printfulLiveQuoteReady &&
			(!printfulFulfillmentAvailable || (quoteError && !quoteRetryable))
		)
	);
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

	/** @type {any} */
	const checkoutDetailsComplete = $derived(
		isCheckoutDetailsComplete(
			{
				canCheckout: Boolean(data?.canCheckout),
				printfulFulfillmentAvailable,
				quote,
				cartItems,
				manualMethods,
				customerEmail,
				manualFulfillmentMethodId,
				printfulShippingOptionId,
				line1,
				city,
				stateRegion,
				stateInputValue,
				postalCode
			},
			{
				quote,
				quotePending,
				quoteLoading,
				quoteError
			}
		)
	);
	/** @type {any} */
	const payButtonDisabled = $derived(
		submitting || preparingPayment || startingHostedCheckout || !checkoutDetailsComplete
	);
	const cartControlsDisabled = $derived(submitting || preparingPayment || startingHostedCheckout);

	const checkoutController = createMerchCheckoutController({
		getInput: () => ({
			canCheckout: Boolean(data?.canCheckout),
			printfulFulfillmentAvailable,
			cartItems,
			manualMethods,
			customerName,
			customerEmail,
			customerPhone,
			donationAmount,
			notes,
			manualFulfillmentMethodId,
			printfulShippingOptionId,
			line1,
			line2,
			city,
			stateRegion,
			stateInputValue,
			postalCode,
			country
		}),
		getPaymentElementHost: () => paymentElementHost,
		onStateChange: (next) => {
			const prevQuoteLoading = Boolean(quoteLoading);
			const prevSubmitSuccess = String(submitSuccess || '').trim();
			const nextQuoteLoading = Boolean(next.quoteLoading);
			const nextSubmitSuccess = String(next.submitSuccess || '').trim();

			quote = next.quote;
			quoteLoading = next.quoteLoading;
			quotePending = next.quotePending;
			quoteError = next.quoteError;
			quoteRetryable = next.quoteRetryable !== false;
			submitError = next.submitError;
			submitSuccess = next.submitSuccess;
			submitting = next.submitting;
			preparingPayment = next.preparingPayment;
			startingHostedCheckout = next.startingHostedCheckout;
			paymentFormReady = next.paymentFormReady;
			paymentSetupError = next.paymentSetupError;
			paymentIntentId = next.paymentIntentId;
			paymentIntentClientSecret = next.paymentIntentClientSecret;
			paymentReturnUrl = next.paymentReturnUrl;
			preparedSignature = next.preparedSignature;

			if (nextSubmitSuccess && nextSubmitSuccess !== prevSubmitSuccess) {
				checkoutLiveStatus = {
					message: nextSubmitSuccess,
					seq: checkoutLiveStatus.seq + 1
				};
			} else if (nextQuoteLoading && !prevQuoteLoading && !nextSubmitSuccess) {
				checkoutLiveStatus = {
					message: 'Updating totals…',
					seq: checkoutLiveStatus.seq + 1
				};
			} else if (!nextQuoteLoading && !nextSubmitSuccess && checkoutLiveStatus.message) {
				checkoutLiveStatus = {
					message: '',
					seq: checkoutLiveStatus.seq
				};
			}
		},
		setManualFulfillmentMethodId: (id) => {
			manualFulfillmentMethodId = id;
		},
		setPrintfulShippingOptionId: (id) => {
			printfulShippingOptionId = id;
		},
		cartStore: merchCart,
		loadStripeImpl: async (publishableKey, stripeOptions) => {
			const { loadStripe } = await import('@stripe/stripe-js');
			return loadStripe(publishableKey, stripeOptions);
		},
		tickImpl: tick,
		endpoints: {
			quote: '/api/merch/quote',
			createPaymentIntent: '/api/merch/create-payment-intent',
			updatePaymentIntent: '/api/merch/update-payment-intent',
			createCheckoutSession: '/api/merch/create-checkout-session'
		},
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

	function clearStaleCheckoutFeedback() {
		checkoutController.clearStaleCheckoutFeedback();
	}

	function scheduleQuote() {
		checkoutController.scheduleQuote();
	}

	function handleAddressFieldChange() {
		clearStaleCheckoutFeedback();
		if (hasCompleteUsShippingAddress || quote?.shippingAddressReady) {
			if (!hasCompleteUsShippingAddress) {
				printfulShippingOptionId = '';
			}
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
			updateStateListboxPlacement();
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
			updateStateListboxPlacement();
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

	onMount(() => {
		if (!customerEmail && data?.user?.email) {
			customerEmail = data.user.email;
		}
		if (!manualFulfillmentMethodId && manualMethods[0]?.id) {
			manualFulfillmentMethodId = manualMethods[0].id;
		}
		merchCart.load();
		cartLoaded = true;
		(async () => {
			await tick();
			await checkoutController.refreshQuote();
		})();
	});

	onDestroy(() => {
		checkoutController.destroy();
	});

	$effect(() => {
		if (!cartLoaded || cartItems.length > 0) return;
		if (
			quote !== null ||
			quotePending ||
			quoteLoading ||
			printfulShippingOptionId ||
			paymentSetupError ||
			paymentFormReady ||
			paymentIntentId ||
			paymentIntentClientSecret ||
			paymentReturnUrl ||
			preparedSignature ||
			preparingPayment ||
			submitting ||
			startingHostedCheckout
		) {
			checkoutController.handleEmptyCart();
		}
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

	async function retryShippingRates() {
		await checkoutController.retryShippingRates();
	}

	function setCartLineQuantity(variantId, nextQuantity) {
		checkoutController.setCartLineQuantity(variantId, nextQuantity);
	}

	/**
	 * @param {any} variantId
	 */
	async function removeCartLine(variantId) {
		const previousItems = get(merchCart) ?? [];
		const removedIndex = previousItems.findIndex((line) => line.variantId === variantId);
		const activeEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		const shouldRestoreFocus = Boolean(
			!cartControlsDisabled &&
			removedIndex >= 0 &&
			checkoutSummarySection &&
			activeEl &&
			checkoutSummarySection.contains(activeEl)
		);

		checkoutController.removeCartLine(variantId);

		const remainingItems = get(merchCart) ?? [];
		const cartChanged =
			remainingItems.length !== previousItems.length ||
			remainingItems.some((line, index) => line.variantId !== previousItems[index]?.variantId);
		if (!shouldRestoreFocus || !cartChanged) return;

		await tick();

		if (checkoutSummarySection?.isConnected) {
			const removeButtons = /** @type {HTMLButtonElement[]} */ (
				Array.from(
					checkoutSummarySection.querySelectorAll('button[data-cart-remove]:not(:disabled)')
				)
			);
			if (removeButtons.length > 0) {
				const nextButton = removeButtons[Math.min(removedIndex, removeButtons.length - 1)];
				if (nextButton?.isConnected) {
					nextButton.focus();
				}
				return;
			}
		}

		if (emptyCartShopLink?.isConnected) {
			emptyCartShopLink.focus();
		}
	}

	async function startHostedCheckout() {
		if (submitting || preparingPayment || startingHostedCheckout) return;
		if (needsAddress) {
			stateTouched = true;
			postalTouched = true;
			applyStateInput(stateInputValue, { commit: true, syncInput: true });
		}
		await checkoutController.startHostedCheckout();
	}

	/**
	 * @param {any} event
	 */
	async function startCheckout(event) {
		event?.preventDefault?.();
		if (submitting || preparingPayment || startingHostedCheckout) return;
		if (needsAddress) {
			stateTouched = true;
			postalTouched = true;
			applyStateInput(stateInputValue, { commit: true, syncInput: true });
		}
		await checkoutController.startCheckout(event);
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

<div class="text-surface-50 flex min-w-0 flex-col">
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

	<LiveStatusRegion
		id="merch-checkout-live-status"
		message={checkoutLiveStatus.message}
		announceKey={checkoutLiveStatus.seq}
		busy={quoteLoading}
	/>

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
				bind:this={emptyCartShopLink}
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
						{quoteLoading
							? 'Calculating…'
							: quote
								? formatCurrency(quote.totalCents)
								: printfulCheckoutPaused
									? 'Paused'
									: quoteError
										? 'Unavailable'
										: formatCurrency(displayTotalCents)}
					</p>
				</div>
				<a
					href="#checkout-summary"
					class="text-primary-500 border-primary-500 inline-flex min-h-6 shrink-0 items-center border-b text-xs font-black tracking-wide uppercase hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				>
					View summary
				</a>
			</div>
			{#if printfulCheckoutPaused}
				<div class="flex flex-col gap-2">
					<div
						class="bg-warning-500 text-surface-950 p-3 text-xs font-black uppercase"
						role="alert"
					>
						<p class="m-0">Apparel checkout temporarily paused — your cart is saved</p>
						<p class="m-0 mt-1 font-medium normal-case">
							No payment will be collected until live carrier fulfillment resumes.
						</p>
					</div>
					<div class="grid grid-cols-2 gap-2">
						<a
							href="/merch"
							class="border-surface-400 text-surface-50 hover:border-primary-500 hover:text-primary-500 flex items-center justify-center border-2 px-3 py-2 text-center text-xs font-black tracking-wider uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>
							Browse the shop
						</a>
						<a
							href="/donate"
							class="border-surface-400 text-surface-50 hover:border-primary-500 hover:text-primary-500 flex items-center justify-center border-2 px-3 py-2 text-center text-xs font-black tracking-wider uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>
							Donate to street safety
						</a>
					</div>
				</div>
			{:else if quoteError}
				<div
					class="bg-tertiary-500 text-surface-950 flex flex-wrap items-center justify-between gap-2 p-3 text-xs font-black uppercase"
				>
					<span class="min-w-0 flex-1" role="alert">{quoteError}</span>
					{#if quoteRetryable}
						<button
							type="button"
							class="border-surface-950 bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 shrink-0 cursor-pointer border-2 px-3 py-1.5 text-xs font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-11"
							disabled={quoteLoading || cartControlsDisabled}
							onclick={retryShippingRates}
						>
							Retry shipping rates
						</button>
					{/if}
				</div>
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
								class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
								class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
								class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
						class="flex flex-col gap-6 px-6 py-10 [color-scheme:dark] sm:px-10 lg:px-14"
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
								class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
									bind:value={city}
									required={needsAddress}
									oninput={handleAddressFieldChange}
									placeholder="Portland"
								/>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<Combobox
									ids={{
										control: 'state-control',
										input: 'state',
										label: 'state-label',
										content: stateListboxId,
										item: (code) => `state-option-${code}`
									}}
									positioning={stateComboboxPositioning}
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
										id="state-control"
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
											class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full min-w-0 border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm {stateInvalid
												? 'border-error-500!'
												: ''}"
										/>
										<Combobox.Trigger
											aria-expanded={stateComboboxAria.ariaExpanded}
											aria-controls={stateComboboxAria.ariaControls ?? null}
											class="border-surface-500 bg-surface-950 text-surface-200 hover:bg-surface-800 hover:text-primary-500 focus:border-primary-500 focus-visible:border-primary-500 focus-visible:outline-primary-500 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center border-2 border-l-0 px-3 transition focus-visible:outline-2 focus-visible:outline-offset-2 {stateInvalid
												? 'border-error-500!'
												: ''}"
											aria-label="Toggle state options"
										/>
									</Combobox.Control>
									<Portal>
										<Combobox.Positioner class={stateComboboxAria.isListboxOpen ? '' : 'hidden'}>
											<Combobox.Content
												hidden={!stateComboboxAria.isListboxOpen}
												style={stateListboxMaxHeight !== null
													? `max-height: ${stateListboxMaxHeight}px;`
													: undefined}
												class="bg-surface-950 border-primary-500 z-[65] max-h-64 overflow-auto border-2 p-1 {stateComboboxAria.isListboxOpen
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
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm {postalError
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
										Live rates from Printful, our fulfillment partner
									</p>
								</div>
								<span
									class="bg-primary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
								>
									<IconTruck class="h-5 w-5" />
								</span>
							</div>
						</div>

						{#if quote?.printful?.addressReady && (quote?.printful?.options?.length ?? 0) > 0}
							<div
								role="radiogroup"
								aria-labelledby="step-shipping-speed"
								class="border-surface-50 flex flex-col border-t-2"
							>
								{#each quote.printful.options as option (option.id)}
									{@const isSelected = printfulShippingOptionId === option.id}
									<label
										class="border-surface-800 has-[:focus-visible]:outline-primary-500 flex cursor-pointer items-center gap-4 border-b px-4 py-4 transition has-[:focus-visible]:relative has-[:focus-visible]:z-10 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 {isSelected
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
						{:else if printfulCheckoutPaused}
							<div
								class="border-surface-800 border-l-tertiary-500 bg-surface-900 border-2 border-l-4 p-5"
							>
								<p class="text-surface-200 m-0 text-sm leading-relaxed">
									Apparel print fulfillment is temporarily paused while our team reconnects our
									print partner. Your cart and address are saved on this device.
								</p>
							</div>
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
						{:else if quoteError && hasCompleteUsShippingAddress}
							<div
								class="border-tertiary-500 bg-surface-900 text-surface-50 flex items-center gap-3 border-2 p-4 text-sm"
							>
								<IconTruck class="text-tertiary-500 h-5 w-5 shrink-0" />
								<span>
									Live carrier rates could not be loaded yet. Check the message in your order
									summary to retry without re-entering your address.
								</span>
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
								class="border-surface-950 cursor-pointer border-[3px] px-4 py-2.5 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {Number(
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
									class="border-surface-950 cursor-pointer border-[3px] px-4 py-2.5 text-xs font-black tracking-wide uppercase tabular-nums transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {Number(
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
									class="border-surface-950 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-surface-950 w-36 border-2 py-2.5 pr-3 pl-7 text-base font-black tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
						class="border-surface-600 dark:border-surface-400 bg-surface-50 dark:bg-surface-950 text-surface-950 dark:text-surface-50 placeholder:text-surface-600 dark:placeholder:text-surface-400 focus:border-surface-950 dark:focus:border-primary-500 focus-visible:outline-surface-950 dark:focus-visible:outline-primary-500 w-full resize-none border-2 p-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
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
					bind:this={checkoutSummarySection}
					class="sticky top-[var(--app-header-height)] flex scroll-mt-[var(--app-header-height)] flex-col gap-6 px-6 py-10 sm:px-10"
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
												class="border-surface-500 bg-surface-950 inline-flex items-center border-2"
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
										data-cart-remove
										class="border-surface-500 bg-surface-950 text-surface-300 enabled:hover:border-primary-500 enabled:hover:text-primary-500 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center border-2 transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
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
					{#if printfulCheckoutPaused}
						<div class="flex flex-col gap-3">
							<div class="bg-warning-500 text-surface-950 p-4" role="alert">
								<p class="m-0 text-xs leading-snug font-black tracking-wide uppercase">
									Apparel checkout temporarily paused — your cart is saved
								</p>
								<p class="text-surface-950 m-0 mt-1.5 text-xs font-medium">
									No payment will be collected until live carrier fulfillment resumes.
								</p>
							</div>
							<div class="grid grid-cols-2 gap-3">
								<a
									href="/merch"
									class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500 flex items-center justify-center border-2 px-3 py-2.5 text-center text-xs font-black tracking-wider uppercase transition hover:no-underline pointer-coarse:min-h-11"
								>
									Browse the shop
								</a>
								<a
									href="/donate"
									class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500 flex items-center justify-center border-2 px-3 py-2.5 text-center text-xs font-black tracking-wider uppercase transition hover:no-underline pointer-coarse:min-h-11"
								>
									Donate to street safety
								</a>
							</div>
						</div>
					{:else if quoteError}
						<div
							class="bg-tertiary-500 text-surface-950 flex flex-wrap items-center justify-between gap-3 p-4 text-xs font-black uppercase"
						>
							<span class="min-w-0 flex-1" role="alert">{quoteError}</span>
							{#if quoteRetryable}
								<button
									type="button"
									class="border-surface-950 bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 shrink-0 cursor-pointer border-2 px-3 py-2 text-xs font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-11"
									disabled={quoteLoading || cartControlsDisabled}
									onclick={retryShippingRates}
								>
									Retry shipping rates
								</button>
							{/if}
						</div>
					{/if}
					{#if submitError}
						<div
							class="bg-tertiary-500 text-surface-950 p-4 text-xs font-black uppercase"
							role="alert"
						>
							{submitError}
						</div>
					{/if}
					{#if submitSuccess}
						<div
							class="bg-primary-500 text-surface-950 flex items-center gap-2 p-4 text-xs font-black uppercase"
						>
							<IconCheck class="h-4 w-4 shrink-0" />
							<span>{submitSuccess}</span>
						</div>
					{/if}

					<!-- Totals -->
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
									{:else if printfulCheckoutPaused}
										<span class="text-warning-500 text-xs font-bold tracking-wider uppercase"
											>Paused</span
										>
									{:else if quoteError}
										<span class="text-warning-500 text-xs uppercase">Unavailable</span>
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
								{#if preparingPayment}
									Loading secure card fields…
								{:else if paymentSetupError}
									Inline card fields could not be initialized. Retry payment setup below or continue
									with hosted Stripe Checkout.
								{:else if checkoutDetailsComplete}
									Contact and shipping details are complete. Click Continue to payment below to load
									secure card fields.
								{:else}
									Complete your contact and shipping details, then click Continue to payment to load
									secure card fields.
								{/if}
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

					<!-- Pay / Continue Button -->
					<div class="flex flex-col gap-3">
						<button
							type="submit"
							form="merch-checkout-form"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 flex w-full cursor-pointer items-center justify-center gap-3 px-7 py-5 text-base font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-40"
							disabled={payButtonDisabled}
						>
							{#if preparingPayment}
								<IconLoaderCircle class="h-5 w-5 motion-safe:animate-spin" />
								<span>Setting up secure payment…</span>
							{:else if submitting}
								<IconLoaderCircle class="h-5 w-5 motion-safe:animate-spin" />
								<span>Confirming your order…</span>
							{:else if !paymentFormReady}
								<IconCreditCard class="h-5 w-5" />
								<span>{paymentSetupError ? 'Retry payment setup' : 'Continue to payment'}</span>
							{:else}
								<IconLock class="h-5 w-5" />
								<span>
									{quote
										? `Pay ${formatCurrency(quote.totalCents)} — Ride Loud`
										: 'Complete Purchase'}
								</span>
							{/if}
						</button>

						{#if paymentSetupError && !paymentFormReady}
							<button
								type="button"
								class="border-primary-500 bg-surface-900 text-primary-500 hover:bg-primary-500 hover:text-surface-950 flex w-full cursor-pointer items-center justify-center gap-3 border-2 px-7 py-4 text-sm font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-40"
								disabled={payButtonDisabled}
								onclick={startHostedCheckout}
							>
								{#if startingHostedCheckout}
									<IconLoaderCircle class="h-4 w-4 motion-safe:animate-spin" />
									<span>Redirecting to Stripe Checkout…</span>
								{:else}
									<IconLock class="h-4 w-4" />
									<span>Continue with Stripe Checkout</span>
								{/if}
							</button>
						{/if}
					</div>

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
