import { normalizeUsStateCode } from '../geo/usStates.js';
import { getOrCreateMerchCheckoutAttemptKey, resetMerchCheckoutAttemptKey } from './cart.js';

export const STALE_PREPARATION_MESSAGE =
	'Your checkout details changed while loading payment fields. Review your updated total and continue to payment.';
export const STALE_SUBMISSION_MESSAGE =
	'Your checkout details changed while confirming payment. Review your updated total and submit again.';
export const STALE_HOSTED_REDIRECT_MESSAGE =
	'Your checkout details changed before redirecting to Stripe Checkout. Review your updated total and try again.';
export const PRINTFUL_CHECKOUT_PAUSED_MESSAGE =
	'Apparel print fulfillment is temporarily paused while our team reconnects our print partner. Your cart and address are saved on this device.';

const DEFAULT_ENDPOINTS = {
	quote: '/api/merch/quote',
	createPaymentIntent: '/api/merch/create-payment-intent',
	updatePaymentIntent: '/api/merch/update-payment-intent',
	createCheckoutSession: '/api/merch/create-checkout-session'
};

const DEFAULT_ELEMENTS_APPEARANCE = {
	theme: 'night',
	variables: {
		colorPrimary: '#f4ff00',
		colorBackground: '#09090b',
		colorText: '#f8f5dd',
		colorDanger: '#ff6b6b',
		fontFamily: 'inherit',
		borderRadius: '0px'
	}
};

function createFallbackAttemptKey() {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return `attempt_${crypto.randomUUID()}`;
	}
	return `attempt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * @param {any} targetQuote
 * @param {number} [nowMs]
 */
function isQuoteTimestampExpired(targetQuote, nowMs = Date.now()) {
	const rawExpiresAt = String(targetQuote?.quoteExpiresAt || '').trim();
	if (!rawExpiresAt) return false;
	const expMs = Date.parse(rawExpiresAt);
	if (!Number.isFinite(expMs)) return true;
	return expMs <= nowMs + 500;
}

/**
 * Verifies authoritative payment response fields when returned by the server.
 *
 * @param {any} payload
 * @param {any} expectedQuote
 */
export function verifyAuthoritativePaymentPayload(payload, expectedQuote) {
	if (!payload || typeof payload !== 'object') return;
	if (payload.currency !== undefined && payload.currency !== null) {
		const currency = String(payload.currency).trim().toLowerCase();
		if (currency !== 'usd') {
			throw new Error(
				'Order total or quote changed while preparing payment. Review the updated summary and submit again.'
			);
		}
	}
	if (payload.amountCents !== undefined && payload.amountCents !== null) {
		const serverAmount = Math.round(Number(payload.amountCents));
		const expectedTotal = Math.round(Number(expectedQuote?.totalCents || 0));
		if (
			!Number.isInteger(serverAmount) ||
			serverAmount < 50 ||
			(expectedTotal > 0 && serverAmount !== expectedTotal)
		) {
			throw new Error(
				'Order total or quote changed while preparing payment. Review the updated summary and submit again.'
			);
		}
	}
	if (payload.quoteVersion && expectedQuote?.quoteVersion) {
		if (String(payload.quoteVersion).trim() !== String(expectedQuote.quoteVersion).trim()) {
			throw new Error(
				'Order total or quote changed while preparing payment. Review the updated summary and submit again.'
			);
		}
	}
	if (
		payload.quoteExpiresAt &&
		isQuoteTimestampExpired({ quoteExpiresAt: payload.quoteExpiresAt })
	) {
		throw new Error('Your checkout quote expired. Review the refreshed total and submit again.');
	}
}

/**
 * @param {any} error
 * @param {string} fallback
 * @returns {string}
 */
function resolveActionErrorMessage(error, fallback) {
	const name = String(error?.name || '').trim();
	const rawMessage = typeof error?.message === 'string' ? error.message.trim() : '';
	if (name === 'TimeoutError' || name === 'AbortError') {
		if (
			!rawMessage ||
			/operation was aborted|signal is aborted|aborted without reason/i.test(rawMessage)
		) {
			return 'Request timed out. Please try again.';
		}
	}
	return rawMessage || fallback;
}

/**
 * @param {string} message
 * @returns {Error & { isStaleCheckout?: boolean }}
 */
function createStaleCheckoutError(message) {
	const error = /** @type {Error & { isStaleCheckout?: boolean }} */ (new Error(message));
	error.isStaleCheckout = true;
	return error;
}

/**
 * @returns {Error & { isSilentAbort?: boolean }}
 */
function createSilentAbortError() {
	const error = /** @type {Error & { isSilentAbort?: boolean }} */ (
		new Error('Checkout operation aborted.')
	);
	error.isSilentAbort = true;
	return error;
}

/**
 * @param {Record<string, any>} input
 * @returns {string}
 */
export function validateCheckoutInput(input) {
	if (!input?.canCheckout) return 'Checkout is currently unavailable.';
	const cartItems = Array.isArray(input?.cartItems) ? input.cartItems : [];
	if (cartItems.length === 0) return 'Your cart is empty.';
	const customerEmail = String(input?.customerEmail || '').trim();
	if (!customerEmail || !/^\S+@\S+\.\S+$/.test(customerEmail)) {
		return 'A valid email is required.';
	}
	const hasManualItems = cartItems.some((line) => line?.partnerProvider !== 'printful');
	const hasPrintfulItems = cartItems.some((line) => line?.partnerProvider === 'printful');
	const printfulLiveQuoteReady = Boolean(
		input?.quote?.printful?.addressReady && (input?.quote?.printful?.options?.length ?? 0) > 0
	);
	if (
		hasPrintfulItems &&
		input?.printfulFulfillmentAvailable === false &&
		!printfulLiveQuoteReady
	) {
		return PRINTFUL_CHECKOUT_PAUSED_MESSAGE;
	}
	const manualFulfillmentMethodId = String(input?.manualFulfillmentMethodId || '');
	if (hasManualItems && !manualFulfillmentMethodId) {
		return 'Select a fulfillment method for manual items.';
	}
	const manualMethods = Array.isArray(input?.manualMethods) ? input.manualMethods : [];
	const selectedManualMethod =
		manualMethods.find((method) => method?.id === manualFulfillmentMethodId) || null;
	const needsAddress = Boolean(hasPrintfulItems || selectedManualMethod?.requires_address);
	if (needsAddress) {
		const validState = normalizeUsStateCode(input?.stateRegion);
		const trimmedPostal = String(input?.postalCode || '').trim();
		const validPostal = /^\d{5}(?:-\d{4})?$/.test(trimmedPostal);
		if (
			!String(input?.line1 || '').trim() ||
			!String(input?.city || '').trim() ||
			!validState ||
			!validPostal
		) {
			if (String(input?.stateInputValue || '').trim() && !validState) {
				return 'Select a valid United States state or territory.';
			}
			if (trimmedPostal && !validPostal) {
				return 'Enter a valid 5-digit United States ZIP code.';
			}
			return 'Complete the United States shipping address.';
		}
	}
	const printfulShippingOptionId = String(input?.printfulShippingOptionId || '');
	if (hasPrintfulItems && !printfulShippingOptionId) {
		return 'Select a shipping option for Printful items.';
	}
	return '';
}

/**
 * @param {Record<string, any>} input
 * @param {Record<string, any>} state
 * @returns {boolean}
 */
export function isCheckoutDetailsComplete(input, state) {
	return (
		validateCheckoutInput(input) === '' &&
		Boolean(state?.quote) &&
		!state?.quotePending &&
		!state?.quoteLoading &&
		!state?.quoteError
	);
}

/**
 * Builds an immutable checkout request payload and deterministic signature from a single read
 * of current checkout input and quote state.
 *
 * @param {Record<string, any>} input
 * @param {any} [quoteOverride]
 * @returns {{ payload: Record<string, any>, signature: string }}
 */
export function buildCheckoutSnapshot(input, quoteOverride = undefined) {
	const rawItems = Array.isArray(input?.cartItems) ? input.cartItems : [];
	const items = rawItems.map((line) => ({
		variantId: line.variantId,
		quantity: Number(line.quantity || 0)
	}));
	const hasManualItems = rawItems.some((line) => line?.partnerProvider !== 'printful');
	const hasPrintfulItems = rawItems.some((line) => line?.partnerProvider === 'printful');
	const manualFulfillmentMethodId = String(input?.manualFulfillmentMethodId || '');
	const printfulShippingOptionId = String(input?.printfulShippingOptionId || '');
	const checkoutAttemptKey = String(input?.checkoutAttemptKey || '').trim();
	const activeQuote = quoteOverride !== undefined ? quoteOverride : (input?.quote ?? null);

	/** @type {Record<string, any>} */
	const payload = {
		storeSlug: String(input?.storeSlug || 'main'),
		...(checkoutAttemptKey ? { checkoutAttemptKey } : {}),
		items,
		manualFulfillmentMethodId: hasManualItems ? manualFulfillmentMethodId || null : null,
		printfulShippingOptionId: hasPrintfulItems ? printfulShippingOptionId || null : null,
		...(activeQuote?.quoteToken ? { quoteToken: String(activeQuote.quoteToken) } : {}),
		...(activeQuote?.quoteVersion
			? { expectedQuoteVersion: String(activeQuote.quoteVersion) }
			: {}),
		...(activeQuote && Number.isFinite(Number(activeQuote.totalCents))
			? {
					expectedTotalCents: Math.round(Number(activeQuote.totalCents)),
					expectedCurrency: String(activeQuote.currency || 'usd').toLowerCase()
				}
			: {}),
		donationAmount: Number(input?.donationAmount || 0),
		customer: {
			name: String(input?.customerName ?? ''),
			email: String(input?.customerEmail ?? ''),
			phone: String(input?.customerPhone ?? '')
		},
		shippingAddress: {
			line1: String(input?.line1 ?? ''),
			line2: String(input?.line2 ?? ''),
			city: String(input?.city ?? ''),
			state: normalizeUsStateCode(input?.stateRegion),
			postalCode: String(input?.postalCode ?? '').trim(),
			country: String(input?.country || 'US')
		},
		notes: String(input?.notes ?? '')
	};

	const sortedItems = items
		.map((line) => ({
			variantId: line.variantId,
			quantity: line.quantity
		}))
		.sort((a, b) => String(a.variantId).localeCompare(String(b.variantId)));

	const {
		quoteToken: _ignoredQuoteToken,
		expectedQuoteVersion: _ignoredExpectedVersion,
		expectedTotalCents: _ignoredExpectedTotal,
		expectedCurrency: _ignoredExpectedCurrency,
		...signatureBasePayload
	} = payload;

	const signature = JSON.stringify({
		...signatureBasePayload,
		items: sortedItems,
		quoteTotals: activeQuote
			? {
					subtotalCents: Number(activeQuote.subtotalCents || 0),
					taxCents: Number(activeQuote.taxCents || 0),
					manualShippingFeeCents: Number(activeQuote.manualShippingFeeCents || 0),
					printfulShippingFeeCents: Number(activeQuote.printfulShippingFeeCents || 0),
					donationCents: Number(activeQuote.donationCents || 0),
					totalCents: Number(activeQuote.totalCents || 0),
					currency: String(activeQuote.currency || 'usd').toLowerCase(),
					quoteVersion: activeQuote.quoteVersion ? String(activeQuote.quoteVersion) : null
				}
			: null
	});

	return { payload, signature };
}

/**
 * @param {{
 *   getInput: () => Record<string, any>,
 *   getPaymentElementHost: () => any,
 *   onStateChange?: (state: Record<string, any>) => void,
 *   setManualFulfillmentMethodId?: (id: string) => void,
 *   setPrintfulShippingOptionId?: (id: string) => void,
 *   cartStore?: { setQuantity: (variantId: string, quantity: number) => void, remove: (variantId: string) => void },
 *   fetchImpl?: typeof fetch,
 *   loadStripeImpl?: (publishableKey: string, options?: Record<string, any>) => Promise<any>,
 *   tickImpl?: () => Promise<void>,
 *   navigateImpl?: (url: string) => void,
 *   endpoints?: Partial<typeof DEFAULT_ENDPOINTS>,
 *   appearance?: Record<string, any>,
 *   quoteDebounceMs?: number
 * }} options
 */
export function createMerchCheckoutController(options) {
	const {
		getInput,
		getPaymentElementHost,
		onStateChange = () => {},
		setManualFulfillmentMethodId = () => {},
		setPrintfulShippingOptionId = () => {},
		cartStore,
		fetchImpl = (input, init) => fetch(input, init),
		loadStripeImpl,
		tickImpl = async () => {},
		navigateImpl = (url) => {
			if (typeof window !== 'undefined' && window.location?.assign) {
				window.location.assign(url);
			}
		},
		endpoints: endpointOverrides = {},
		appearance = DEFAULT_ELEMENTS_APPEARANCE,
		quoteDebounceMs = 220
	} = options;

	const endpoints = { ...DEFAULT_ENDPOINTS, ...endpointOverrides };

	/** @type {Record<string, any>} */
	const state = {
		quote: null,
		quoteLoading: false,
		quotePending: false,
		quoteError: '',
		quoteRetryable: true,
		submitError: '',
		submitSuccess: '',
		submitting: false,
		preparingPayment: false,
		startingHostedCheckout: false,
		paymentFormReady: false,
		paymentSetupError: '',
		paymentIntentId: '',
		paymentIntentClientSecret: '',
		paymentReturnUrl: '',
		preparedSignature: ''
	};

	/** @type {any} */
	let stripe = null;
	/** @type {any} */
	let elements = null;
	/** @type {any} */
	let paymentElement = null;
	/** @type {any} */
	let quoteTimer = 0;
	let quoteRequestSeq = 0;
	let paymentLifecycleSeq = 0;
	let hostedCheckoutSeq = 0;
	let destroyed = false;
	let controllerAttemptKey = '';

	function ensureAttemptKey() {
		const rawInput = /** @type {Record<string, any>} */ (getInput() || {});
		const explicitKey = String(rawInput.checkoutAttemptKey || '').trim();
		if (/^[A-Za-z0-9._:-]{8,160}$/.test(explicitKey)) {
			controllerAttemptKey = explicitKey;
			return explicitKey;
		}
		if (/^[A-Za-z0-9._:-]{8,160}$/.test(controllerAttemptKey)) {
			return controllerAttemptKey;
		}
		const browserKey = getOrCreateMerchCheckoutAttemptKey();
		if (/^[A-Za-z0-9._:-]{8,160}$/.test(browserKey)) {
			controllerAttemptKey = browserKey;
			return browserKey;
		}
		controllerAttemptKey = createFallbackAttemptKey();
		return controllerAttemptKey;
	}

	function rotateAttemptKey() {
		resetMerchCheckoutAttemptKey();
		const browserKey = getOrCreateMerchCheckoutAttemptKey();
		controllerAttemptKey = /^[A-Za-z0-9._:-]{8,160}$/.test(browserKey)
			? browserKey
			: createFallbackAttemptKey();
		return controllerAttemptKey;
	}

	function emitState() {
		onStateChange({ ...state });
	}

	/**
	 * @param {Record<string, any>} patch
	 */
	function updateState(patch) {
		Object.assign(state, patch);
		emitState();
	}

	/**
	 * @param {any} nextQuote
	 */
	function applyServerQuote(nextQuote) {
		if (!nextQuote || typeof nextQuote !== 'object') return;
		const latestInput = getInput() || {};
		if (!latestInput.manualFulfillmentMethodId && nextQuote?.manual?.selectedMethod?.id) {
			setManualFulfillmentMethodId(nextQuote.manual.selectedMethod.id);
		}
		if (nextQuote?.printful?.selectedOption?.id) {
			setPrintfulShippingOptionId(nextQuote.printful.selectedOption.id);
		} else if (!nextQuote?.printful?.present || !nextQuote?.printful?.selectedOption) {
			setPrintfulShippingOptionId('');
		}
		updateState({
			quote: nextQuote,
			quoteError: '',
			quoteRetryable: true,
			preparedSignature: ''
		});
	}

	/**
	 * @returns {Record<string, any>}
	 */
	function readFullInput() {
		const raw = /** @type {Record<string, any>} */ (getInput() || {});
		const hasItems = Array.isArray(raw.cartItems) && raw.cartItems.length > 0;
		return {
			...raw,
			checkoutAttemptKey: hasItems ? ensureAttemptKey() : '',
			quote: state.quote
		};
	}

	function captureSnapshot() {
		return buildCheckoutSnapshot(readFullInput(), state.quote);
	}

	function currentSignature() {
		return captureSnapshot().signature;
	}

	function isBusy() {
		return Boolean(state.submitting || state.preparingPayment || state.startingHostedCheckout);
	}

	function incompleteCheckoutMessage() {
		return (
			state.quoteError ||
			(state.quoteLoading || state.quotePending
				? 'Please wait while your order total is updated.'
				: 'Your order total is not ready yet.')
		);
	}

	function teardownPaymentElement() {
		paymentLifecycleSeq += 1;
		if (paymentElement) {
			try {
				paymentElement.destroy();
			} catch {
				// Ignore third-party element teardown errors on unmount/reset
			}
			paymentElement = null;
		}
		elements = null;
		stripe = null;
		updateState({
			paymentFormReady: false,
			paymentIntentId: '',
			paymentIntentClientSecret: '',
			paymentReturnUrl: '',
			preparedSignature: ''
		});
	}

	function clearStaleCheckoutFeedback() {
		updateState({
			preparedSignature: '',
			quoteError: '',
			quoteRetryable: true,
			submitError: '',
			submitSuccess: ''
		});
	}

	function scheduleQuote() {
		if (destroyed) return;
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		quoteRequestSeq += 1;
		updateState({
			quotePending: true,
			quoteLoading: false
		});
		quoteTimer = setTimeout(() => {
			quoteTimer = 0;
			void refreshQuote();
		}, quoteDebounceMs);
	}

	async function retryShippingRates() {
		if (destroyed || state.quoteLoading || isBusy()) return false;
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		await refreshQuote();
		return Boolean(state.quote && !state.quoteError);
	}

	function handleEmptyCart() {
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		quoteRequestSeq += 1;
		hostedCheckoutSeq += 1;
		controllerAttemptKey = '';
		resetMerchCheckoutAttemptKey();
		setPrintfulShippingOptionId('');
		updateState({
			quotePending: false,
			quoteLoading: false,
			quote: null,
			quoteError: '',
			quoteRetryable: true,
			paymentSetupError: '',
			startingHostedCheckout: false
		});
		if (
			paymentElement ||
			state.paymentFormReady ||
			state.paymentIntentId ||
			state.preparedSignature ||
			state.preparingPayment ||
			state.submitting
		) {
			teardownPaymentElement();
		}
	}

	/**
	 * @param {string} variantId
	 * @param {number} nextQuantity
	 */
	function setCartLineQuantity(variantId, nextQuantity) {
		if (isBusy()) return;
		const input = getInput() || {};
		const cartItems = Array.isArray(input.cartItems) ? input.cartItems : [];
		const clamped = Math.max(1, Math.min(20, Number(nextQuantity) || 1));
		const existing = cartItems.find((line) => line.variantId === variantId);
		if (!existing || Number(existing.quantity) === clamped) return;
		clearStaleCheckoutFeedback();
		cartStore?.setQuantity(variantId, clamped);
		scheduleQuote();
	}

	/**
	 * @param {string} variantId
	 */
	function removeCartLine(variantId) {
		if (isBusy()) return;
		const input = getInput() || {};
		const cartItems = Array.isArray(input.cartItems) ? input.cartItems : [];
		if (!cartItems.some((line) => line.variantId === variantId)) return;

		clearStaleCheckoutFeedback();
		const willBeEmpty = cartItems.every((line) => line.variantId === variantId);
		if (willBeEmpty) {
			handleEmptyCart();
			cartStore?.remove(variantId);
			return;
		}

		cartStore?.remove(variantId);
		const updatedCartItems = Array.isArray((getInput() || {}).cartItems)
			? (getInput() || {}).cartItems
			: [];
		const stillHasPrintful = updatedCartItems.some((line) => line.partnerProvider === 'printful');
		if (!stillHasPrintful) {
			setPrintfulShippingOptionId('');
		}
		scheduleQuote();
	}

	/**
	 * @param {{ allowPrintfulRetry?: boolean }} [refreshOptions]
	 */
	async function refreshQuote(refreshOptions = {}) {
		if (destroyed) return;
		const { allowPrintfulRetry = true } = refreshOptions;
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		const requestId = ++quoteRequestSeq;
		const snapshot = buildCheckoutSnapshot(getInput() || {}, null);
		if (!snapshot.payload.items.length) {
			handleEmptyCart();
			return;
		}

		ensureAttemptKey();
		const requestedPrintfulOptionId = snapshot.payload.printfulShippingOptionId;
		updateState({
			quotePending: false,
			quoteError: '',
			quoteRetryable: true,
			quoteLoading: true
		});

		try {
			const response = await fetchImpl(endpoints.quote, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					storeSlug: snapshot.payload.storeSlug,
					items: snapshot.payload.items,
					manualFulfillmentMethodId: snapshot.payload.manualFulfillmentMethodId,
					printfulShippingOptionId: requestedPrintfulOptionId,
					shippingAddress: snapshot.payload.shippingAddress,
					donationAmount: snapshot.payload.donationAmount
				})
			});
			if (destroyed || requestId !== quoteRequestSeq) return;

			const payload = await response.json().catch(() => ({}));
			if (destroyed || requestId !== quoteRequestSeq) return;

			if (!response.ok) {
				const errorMessage = payload?.error || 'Failed to calculate totals.';
				const responseRetryable = payload?.retryable !== false;
				if (
					allowPrintfulRetry &&
					requestedPrintfulOptionId &&
					(payload?.code === 'shipping_option_unavailable' ||
						errorMessage === 'Selected Printful shipping option is no longer available.')
				) {
					setPrintfulShippingOptionId('');
					updateState({ preparedSignature: '' });
					return await refreshQuote({ allowPrintfulRetry: false });
				}
				if (payload?.quote) {
					applyServerQuote(payload.quote);
				}
				const quoteResponseError = /** @type {Error & { retryable?: boolean }} */ (
					new Error(errorMessage)
				);
				quoteResponseError.retryable = responseRetryable;
				throw quoteResponseError;
			}

			const nextQuote = payload?.quote || null;
			const latestInput = getInput() || {};
			if (!latestInput.manualFulfillmentMethodId && nextQuote?.manual?.selectedMethod?.id) {
				setManualFulfillmentMethodId(nextQuote.manual.selectedMethod.id);
			}
			if (nextQuote?.printful?.selectedOption?.id) {
				setPrintfulShippingOptionId(nextQuote.printful.selectedOption.id);
			} else if (!nextQuote?.printful?.present) {
				setPrintfulShippingOptionId('');
			}
			updateState({
				quote: nextQuote,
				quoteError: '',
				quoteRetryable: true
			});
		} catch (error) {
			if (destroyed || requestId !== quoteRequestSeq) return;
			updateState({
				quoteError: resolveActionErrorMessage(error, 'Failed to calculate totals.'),
				quoteRetryable: error?.retryable !== false,
				quote: null
			});
		} finally {
			if (!destroyed && requestId === quoteRequestSeq) {
				updateState({ quoteLoading: false });
			}
		}
	}

	/**
	 * @param {{ quiet?: boolean }} [prepOptions]
	 * @returns {Promise<boolean>}
	 */
	async function preparePaymentElement(prepOptions = {}) {
		const { quiet = false } = prepOptions;
		if (destroyed || isBusy()) return false;

		updateState({
			paymentSetupError: '',
			...(quiet ? {} : { submitError: '', submitSuccess: '' })
		});

		const initialInput = readFullInput();
		const validationError = validateCheckoutInput(initialInput);
		if (validationError) {
			if (!quiet) updateState({ submitError: validationError });
			return false;
		}
		if (!isCheckoutDetailsComplete(initialInput, state)) {
			if (!quiet) updateState({ submitError: incompleteCheckoutMessage() });
			return false;
		}
		if (!getPaymentElementHost()) {
			const hostError = 'Payment container is not ready yet.';
			updateState({
				paymentSetupError: hostError,
				submitError: hostError
			});
			return false;
		}
		if (typeof loadStripeImpl !== 'function') {
			const sdkError = 'Stripe.js failed to load.';
			updateState({
				paymentSetupError: sdkError,
				submitError: sdkError
			});
			return false;
		}

		const snapshot = buildCheckoutSnapshot(initialInput, state.quote);
		updateState({ preparingPayment: true });
		teardownPaymentElement();
		const lifecycleId = paymentLifecycleSeq;

		const getStalePreparationReason = () => {
			if (destroyed || lifecycleId !== paymentLifecycleSeq) return 'aborted';
			const latestInput = readFullInput();
			if (!Array.isArray(latestInput.cartItems) || latestInput.cartItems.length === 0) {
				return 'aborted';
			}
			if (!getPaymentElementHost()) return 'host_missing';
			if (
				!isCheckoutDetailsComplete(latestInput, state) ||
				buildCheckoutSnapshot(latestInput, state.quote).signature !== snapshot.signature
			) {
				return 'details_changed';
			}
			return '';
		};

		/**
		 * @param {string} reason
		 * @returns {boolean}
		 */
		const rejectStalePreparation = (reason) => {
			teardownPaymentElement();
			if (reason === 'host_missing') {
				const hostError = 'Payment container is not ready yet.';
				updateState({
					paymentSetupError: hostError,
					submitError: hostError
				});
			} else if (reason === 'details_changed') {
				updateState({
					paymentSetupError: '',
					...(quiet ? {} : { submitError: STALE_PREPARATION_MESSAGE, submitSuccess: '' })
				});
			}
			return false;
		};

		try {
			const response = await fetchImpl(endpoints.createPaymentIntent, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(snapshot.payload)
			});
			const postFetchStale = getStalePreparationReason();
			if (postFetchStale) return rejectStalePreparation(postFetchStale);

			const payload = await response.json().catch(() => ({}));
			const postJsonStale = getStalePreparationReason();
			if (postJsonStale) return rejectStalePreparation(postJsonStale);

			if (!response.ok) {
				if (
					response.status === 409 &&
					payload?.error === 'This order has already been completed.'
				) {
					rotateAttemptKey();
				}
				if (payload?.quote) {
					applyServerQuote(payload.quote);
					updateState({
						submitError: payload?.error || 'Quote changed. Review the updated total.'
					});
					return false;
				}
				throw new Error(payload?.error || 'Unable to prepare payment form.');
			}
			if (
				!payload?.paymentIntentId ||
				!payload?.clientSecret ||
				!payload?.publishableKey ||
				!payload?.connectedAccountId ||
				!payload?.returnUrl
			) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			verifyAuthoritativePaymentPayload(payload, state.quote);

			const loadedStripe = await loadStripeImpl(payload.publishableKey, {
				stripeAccount: payload.connectedAccountId
			});
			const postStripeStale = getStalePreparationReason();
			if (postStripeStale) return rejectStalePreparation(postStripeStale);

			if (!loadedStripe) {
				throw new Error('Stripe.js failed to load.');
			}

			await tickImpl();
			const postTickStale = getStalePreparationReason();
			if (postTickStale) return rejectStalePreparation(postTickStale);

			const host = getPaymentElementHost();
			if (!host) {
				return rejectStalePreparation('host_missing');
			}

			stripe = loadedStripe;
			elements = loadedStripe.elements({
				clientSecret: payload.clientSecret,
				appearance
			});
			paymentElement = elements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			paymentElement.mount(host);

			const nextQuote =
				state.quote && (payload.quoteVersion || payload.quoteExpiresAt || payload.quoteToken)
					? {
							...state.quote,
							...(payload.quoteVersion ? { quoteVersion: payload.quoteVersion } : {}),
							...(payload.quoteExpiresAt ? { quoteExpiresAt: payload.quoteExpiresAt } : {}),
							...(payload.quoteToken ? { quoteToken: payload.quoteToken } : {})
						}
					: state.quote;

			const preparedSig = buildCheckoutSnapshot(readFullInput(), nextQuote).signature;
			updateState({
				quote: nextQuote,
				paymentIntentId: String(payload.paymentIntentId),
				paymentIntentClientSecret: String(payload.clientSecret),
				paymentReturnUrl: String(payload.returnUrl),
				preparedSignature: preparedSig,
				paymentFormReady: true,
				paymentSetupError: '',
				...(quiet ? {} : { submitSuccess: 'Secure payment form loaded below.' })
			});
			return true;
		} catch (error) {
			if (destroyed || error?.isSilentAbort) return false;
			const postErrorStale = getStalePreparationReason();
			if (postErrorStale === 'aborted' || postErrorStale === 'details_changed') {
				return rejectStalePreparation(postErrorStale);
			}
			const message = resolveActionErrorMessage(error, 'Unable to prepare payment form.');
			teardownPaymentElement();
			updateState({
				paymentSetupError: message,
				submitError: message
			});
			return false;
		} finally {
			if (!destroyed) {
				updateState({ preparingPayment: false });
			}
		}
	}

	/**
	 * @param {{ payload: Record<string, any>, signature: string }} snapshot
	 * @param {{
	 *   lifecycleId: number,
	 *   paymentIntentId: string,
	 *   clientSecret: string,
	 *   returnUrl: string,
	 *   stripe: any,
	 *   elements: any
	 * }} intentSnapshot
	 * @param {() => string} getStaleSubmissionReason
	 */
	async function syncPaymentIntentDetails(snapshot, intentSnapshot, getStaleSubmissionReason) {
		if (!intentSnapshot.paymentIntentId || !intentSnapshot.clientSecret) {
			throw new Error('Stripe payment form is not ready yet.');
		}

		updateState({ preparedSignature: '' });

		const response = await fetchImpl(endpoints.updatePaymentIntent, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				paymentIntentId: intentSnapshot.paymentIntentId,
				clientSecret: intentSnapshot.clientSecret,
				...snapshot.payload
			})
		});
		const postFetchStale = getStaleSubmissionReason();
		if (postFetchStale === 'aborted') throw createSilentAbortError();
		if (postFetchStale) throw createStaleCheckoutError(STALE_SUBMISSION_MESSAGE);

		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			if (response.status === 409 && payload?.error === 'This order has already been completed.') {
				rotateAttemptKey();
			}
			if (payload?.quote) {
				applyServerQuote(payload.quote);
			}
			throw new Error(payload?.error || 'Unable to update payment details.');
		}
		const postJsonStale = getStaleSubmissionReason();
		if (postJsonStale === 'aborted') throw createSilentAbortError();
		if (postJsonStale) throw createStaleCheckoutError(STALE_SUBMISSION_MESSAGE);

		verifyAuthoritativePaymentPayload(payload, state.quote);

		const rotatedIntent =
			Boolean(payload?.paymentIntentId && payload?.clientSecret) &&
			(String(payload.paymentIntentId) !== intentSnapshot.paymentIntentId ||
				String(payload.clientSecret) !== intentSnapshot.clientSecret);

		if (rotatedIntent) {
			const host = getPaymentElementHost();
			if (!host) {
				throw new Error('Payment container is not ready yet.');
			}
			if (paymentElement) {
				try {
					paymentElement.destroy();
				} catch {
					// Ignore destroy errors during replacement PaymentIntent rotation
				}
				paymentElement = null;
			}
			const nextElements = intentSnapshot.stripe.elements({
				clientSecret: String(payload.clientSecret),
				appearance
			});
			const nextPaymentElement = nextElements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			nextPaymentElement.mount(host);

			elements = nextElements;
			paymentElement = nextPaymentElement;
			intentSnapshot.paymentIntentId = String(payload.paymentIntentId);
			intentSnapshot.clientSecret = String(payload.clientSecret);
			intentSnapshot.returnUrl = String(payload.returnUrl || intentSnapshot.returnUrl);
			intentSnapshot.elements = nextElements;
			updateState({
				paymentIntentId: intentSnapshot.paymentIntentId,
				paymentIntentClientSecret: intentSnapshot.clientSecret,
				paymentReturnUrl: intentSnapshot.returnUrl
			});
		} else {
			if (payload?.returnUrl && String(payload.returnUrl) !== intentSnapshot.returnUrl) {
				intentSnapshot.returnUrl = String(payload.returnUrl);
				updateState({ paymentReturnUrl: intentSnapshot.returnUrl });
			}
			if (typeof intentSnapshot.elements?.fetchUpdates === 'function') {
				const fetchUpdateResult = await intentSnapshot.elements.fetchUpdates();
				const postFetchUpdatesStale = getStaleSubmissionReason();
				if (postFetchUpdatesStale === 'aborted') throw createSilentAbortError();
				if (postFetchUpdatesStale) throw createStaleCheckoutError(STALE_SUBMISSION_MESSAGE);
				if (fetchUpdateResult?.error) {
					throw new Error(fetchUpdateResult.error.message || 'Unable to update payment details.');
				}
			}
		}

		const finalSyncStale = getStaleSubmissionReason();
		if (finalSyncStale === 'aborted') throw createSilentAbortError();
		if (finalSyncStale) throw createStaleCheckoutError(STALE_SUBMISSION_MESSAGE);

		const nextQuote =
			state.quote && (payload.quoteVersion || payload.quoteExpiresAt || payload.quoteToken)
				? {
						...state.quote,
						...(payload.quoteVersion ? { quoteVersion: payload.quoteVersion } : {}),
						...(payload.quoteExpiresAt ? { quoteExpiresAt: payload.quoteExpiresAt } : {}),
						...(payload.quoteToken ? { quoteToken: payload.quoteToken } : {})
					}
				: state.quote;

		const nextSig = buildCheckoutSnapshot(readFullInput(), nextQuote).signature;
		snapshot.signature = nextSig;
		updateState({
			quote: nextQuote,
			preparedSignature: nextSig
		});
	}

	async function startHostedCheckout() {
		if (destroyed || isBusy()) return false;
		updateState({
			submitError: '',
			submitSuccess: ''
		});

		const initialInput = readFullInput();
		const validationError = validateCheckoutInput(initialInput);
		if (validationError) {
			updateState({ submitError: validationError });
			return false;
		}
		if (!isCheckoutDetailsComplete(initialInput, state)) {
			updateState({ submitError: incompleteCheckoutMessage() });
			return false;
		}

		const snapshot = buildCheckoutSnapshot(initialInput, state.quote);
		const operationId = ++hostedCheckoutSeq;
		updateState({ startingHostedCheckout: true });

		const getStaleHostedReason = () => {
			if (destroyed || operationId !== hostedCheckoutSeq) return 'aborted';
			const latestInput = readFullInput();
			if (!Array.isArray(latestInput.cartItems) || latestInput.cartItems.length === 0) {
				return 'aborted';
			}
			if (
				!isCheckoutDetailsComplete(latestInput, state) ||
				buildCheckoutSnapshot(latestInput, state.quote).signature !== snapshot.signature
			) {
				return 'details_changed';
			}
			return '';
		};

		try {
			const response = await fetchImpl(endpoints.createCheckoutSession, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(snapshot.payload)
			});
			const postFetchStale = getStaleHostedReason();
			if (postFetchStale === 'aborted') throw createSilentAbortError();
			if (postFetchStale) throw createStaleCheckoutError(STALE_HOSTED_REDIRECT_MESSAGE);

			const payload = await response.json().catch(() => ({}));
			const postJsonStale = getStaleHostedReason();
			if (postJsonStale === 'aborted') throw createSilentAbortError();
			if (postJsonStale) throw createStaleCheckoutError(STALE_HOSTED_REDIRECT_MESSAGE);

			if (!response.ok || !payload?.url) {
				if (
					response.status === 409 &&
					payload?.error === 'This order has already been completed.'
				) {
					rotateAttemptKey();
				}
				if (payload?.quote) {
					applyServerQuote(payload.quote);
				}
				throw new Error(payload?.error || 'Unable to start hosted checkout.');
			}

			const preRedirectStale = getStaleHostedReason();
			if (preRedirectStale === 'aborted') throw createSilentAbortError();
			if (preRedirectStale) throw createStaleCheckoutError(STALE_HOSTED_REDIRECT_MESSAGE);

			navigateImpl(payload.url);
			return true;
		} catch (error) {
			if (!destroyed) {
				updateState({
					startingHostedCheckout: false,
					...(error?.isSilentAbort
						? {}
						: { submitError: resolveActionErrorMessage(error, 'Unable to start hosted checkout.') })
				});
			}
			return false;
		}
	}

	/**
	 * @param {any} [event]
	 * @returns {Promise<boolean>}
	 */
	async function startCheckout(event) {
		event?.preventDefault?.();
		if (destroyed || isBusy()) return false;

		updateState({
			submitError: '',
			submitSuccess: ''
		});

		const initialInput = readFullInput();
		const validationError = validateCheckoutInput(initialInput);
		if (validationError) {
			updateState({ submitError: validationError });
			return false;
		}
		if (!isCheckoutDetailsComplete(initialInput, state)) {
			updateState({ submitError: incompleteCheckoutMessage() });
			return false;
		}

		if (!state.paymentFormReady) {
			return await preparePaymentElement({ quiet: false });
		}

		if (
			!stripe ||
			!elements ||
			!state.paymentIntentId ||
			!state.paymentIntentClientSecret ||
			!state.paymentReturnUrl
		) {
			updateState({ submitError: 'Stripe payment form is not ready yet.' });
			return false;
		}

		const snapshot = buildCheckoutSnapshot(initialInput, state.quote);
		const intentSnapshot = {
			lifecycleId: paymentLifecycleSeq,
			paymentIntentId: state.paymentIntentId,
			clientSecret: state.paymentIntentClientSecret,
			returnUrl: state.paymentReturnUrl,
			stripe,
			elements
		};

		const getStaleSubmissionReason = () => {
			if (destroyed || paymentLifecycleSeq !== intentSnapshot.lifecycleId) return 'aborted';
			const latestInput = readFullInput();
			if (!Array.isArray(latestInput.cartItems) || latestInput.cartItems.length === 0) {
				return 'aborted';
			}
			if (
				!state.paymentFormReady ||
				state.paymentIntentId !== intentSnapshot.paymentIntentId ||
				state.paymentIntentClientSecret !== intentSnapshot.clientSecret ||
				state.paymentReturnUrl !== intentSnapshot.returnUrl ||
				stripe !== intentSnapshot.stripe ||
				elements !== intentSnapshot.elements
			) {
				return 'intent_changed';
			}
			if (
				!isCheckoutDetailsComplete(latestInput, state) ||
				buildCheckoutSnapshot(latestInput, state.quote).signature !== snapshot.signature
			) {
				return 'details_changed';
			}
			return '';
		};

		// Acquire the submit guard BEFORE syncing PaymentIntent details or confirming payment.
		updateState({ submitting: true });
		try {
			const quoteExpired = isQuoteTimestampExpired(state.quote);
			if (state.preparedSignature !== snapshot.signature || quoteExpired) {
				await syncPaymentIntentDetails(snapshot, intentSnapshot, getStaleSubmissionReason);
			}

			const preConfirmStale = getStaleSubmissionReason();
			if (preConfirmStale === 'aborted') throw createSilentAbortError();
			if (preConfirmStale) throw createStaleCheckoutError(STALE_SUBMISSION_MESSAGE);

			const confirmResult = await intentSnapshot.stripe.confirmPayment({
				elements: intentSnapshot.elements,
				confirmParams: {
					return_url: intentSnapshot.returnUrl
				}
			});
			if (confirmResult?.error) {
				updateState({ preparedSignature: '' });
				throw new Error(confirmResult.error.message || 'Unable to confirm payment.');
			}
			return true;
		} catch (error) {
			if (!destroyed && !error?.isSilentAbort) {
				updateState({
					submitError: resolveActionErrorMessage(error, 'Unable to confirm payment.')
				});
			}
			return false;
		} finally {
			if (!destroyed) {
				updateState({ submitting: false });
			}
		}
	}

	function destroy() {
		destroyed = true;
		if (quoteTimer) {
			clearTimeout(quoteTimer);
			quoteTimer = 0;
		}
		quoteRequestSeq += 1;
		hostedCheckoutSeq += 1;
		teardownPaymentElement();
	}

	return {
		getState: () => ({ ...state }),
		captureSnapshot,
		currentSignature,
		validateForm: () => validateCheckoutInput(readFullInput()),
		isDetailsComplete: () => isCheckoutDetailsComplete(readFullInput(), state),
		scheduleQuote,
		refreshQuote,
		retryShippingRates,
		clearStaleCheckoutFeedback,
		handleEmptyCart,
		setCartLineQuantity,
		removeCartLine,
		teardownPaymentElement,
		preparePaymentElement,
		startHostedCheckout,
		startCheckout,
		destroy
	};
}
