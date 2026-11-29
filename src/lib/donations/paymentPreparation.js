export const STRIPE_PAYMENT_APPEARANCE = {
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

/**
 * @param {any} value
 * @returns {string}
 */
export function formatDonationAmount(value) {
	const n = Number(value || 0);
	return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

/**
 * @param {any} amount
 * @returns {string}
 */
export function validateDonationAmountOnly(amount) {
	const numericAmount = Number(amount);
	if (!Number.isFinite(numericAmount) || numericAmount < 1 || numericAmount > 25000) {
		return 'Donation amount must be between $1 and $25,000.';
	}
	return '';
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function hasValidDonorEmail(value) {
	return /^\S+@\S+\.\S+$/.test(String(value || '').trim());
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function hasCompleteTypedEmail(value) {
	return /^\S+@\S+\.\S{2,}$/.test(String(value || '').trim());
}

/**
 * @param {{ amount?: any, donorEmail?: any }} [state]
 * @returns {string}
 */
export function validateDonationFormState(state = {}) {
	const amountError = validateDonationAmountOnly(state.amount);
	if (amountError) return amountError;
	if (!hasValidDonorEmail(state.donorEmail)) {
		return 'A valid donor email is required so we can send your confirmation.';
	}
	return '';
}

/**
 * @param {{ recipientType?: any, groupSlug?: any }} [state]
 * @returns {string}
 */
export function buildRecipientKey(state = {}) {
	const normalizedType = state?.recipientType === 'group' ? 'group' : 'main';
	const normalizedSlug = normalizedType === 'group' ? String(state?.groupSlug || '').trim() : '';
	return `${normalizedType}:${normalizedSlug}`;
}

/**
 * @param {{ recipientType?: any, groupSlug?: any }} [state]
 * @returns {string}
 */
export function buildDonationIntentUrl(state = {}) {
	const normalizedType = state?.recipientType === 'group' ? 'group' : 'main';
	const normalizedSlug = normalizedType === 'group' ? String(state?.groupSlug || '').trim() : '';
	return normalizedType === 'group' && normalizedSlug
		? `/api/groups/${encodeURIComponent(normalizedSlug)}/donate/create-payment-intent`
		: '/api/donations/create-payment-intent';
}

/**
 * @param {{
 *   recipientType?: any,
 *   groupSlug?: any,
 *   amount?: any,
 *   donorName?: any,
 *   donorEmail?: any,
 *   donorMessage?: any,
 *   requestAnonymity?: any
 * }} [state]
 * @returns {string}
 */
export function buildPaymentSignature(state = {}) {
	const normalizedType = state?.recipientType === 'group' ? 'group' : 'main';
	const normalizedSlug = normalizedType === 'group' ? String(state?.groupSlug || '').trim() : '';
	return JSON.stringify({
		recipientType: normalizedType,
		groupSlug: normalizedSlug,
		amount: formatDonationAmount(state?.amount),
		donorName: String(state?.donorName || '').trim(),
		donorEmail: String(state?.donorEmail || '')
			.trim()
			.toLowerCase(),
		donorMessage: String(state?.donorMessage || '').trim(),
		requestAnonymity: Boolean(state?.requestAnonymity)
	});
}

/**
 * Capture an immutable snapshot of recipient and donor form values before
 * starting an async create/update PaymentIntent request.
 *
 * @param {{
 *   recipientType?: any,
 *   groupSlug?: any,
 *   amount?: any,
 *   donorName?: any,
 *   donorEmail?: any,
 *   donorMessage?: any,
 *   requestAnonymity?: any
 * }} [state]
 */
export function captureDonationPaymentSnapshot(state = {}) {
	const recipientType = state?.recipientType === 'group' ? 'group' : 'main';
	const groupSlug = recipientType === 'group' ? String(state?.groupSlug || '').trim() : '';
	const recipientKey = buildRecipientKey({ recipientType, groupSlug });
	const intentUrl = buildDonationIntentUrl({ recipientType, groupSlug });
	const amount = Number(state?.amount);
	const formattedAmount = formatDonationAmount(amount);
	const donorName = String(state?.donorName ?? '');
	const donorEmail = String(state?.donorEmail ?? '');
	const donorMessage = String(state?.donorMessage ?? '');
	const requestAnonymity = Boolean(state?.requestAnonymity);
	const signature = buildPaymentSignature({
		recipientType,
		groupSlug,
		amount,
		donorName,
		donorEmail,
		donorMessage,
		requestAnonymity
	});

	return {
		recipientType,
		groupSlug,
		recipientKey,
		intentUrl,
		amount,
		formattedAmount,
		donorName,
		donorEmail,
		donorMessage,
		requestAnonymity,
		signature
	};
}

/**
 * Verify that live form state still matches the captured snapshot and remains
 * mountable.
 *
 * @param {ReturnType<typeof captureDonationPaymentSnapshot> | null | undefined} snapshot
 * @param {{
 *   recipientType?: any,
 *   groupSlug?: any,
 *   amount?: any,
 *   donorName?: any,
 *   donorEmail?: any,
 *   donorMessage?: any,
 *   requestAnonymity?: any,
 *   donationEnabled?: boolean,
 *   paymentElementHost?: any
 * } | null | undefined} state
 * @returns {boolean}
 */
export function doesSnapshotMatchState(snapshot, state) {
	if (!snapshot || !state) return false;
	if (!state.donationEnabled || !state.paymentElementHost) return false;
	return (
		buildRecipientKey(state) === snapshot.recipientKey &&
		buildPaymentSignature(state) === snapshot.signature
	);
}

/**
 * Coordinate deferred PaymentIntent preparation, cancellation, and syncing so
 * stale responses from earlier recipients or donor form values can never attach
 * to newer form state.
 *
 * @param {{
 *   getState: () => {
 *     recipientType?: any,
 *     groupSlug?: any,
 *     amount?: any,
 *     donorName?: any,
 *     donorEmail?: any,
 *     donorMessage?: any,
 *     requestAnonymity?: any,
 *     donationEnabled?: boolean,
 *     paymentElementHost?: any
 *   },
 *   onStateChange?: (next: {
 *     stripe: any,
 *     elements: any,
 *     paymentElement: any,
 *     paymentFormReady: boolean,
 *     preparingPayment: boolean,
 *     preparedAmount: string,
 *     preparedSignature: string,
 *     preparedRecipientKey: string,
 *     paymentIntentId: string,
 *     paymentIntentClientSecret: string,
 *     paymentReturnUrl: string
 *   }) => void,
 *   fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
 *   loadStripeImpl: (publishableKey: string, options?: Record<string, any>) => Promise<any>,
 *   tickImpl?: () => Promise<void>,
 *   appearance?: Record<string, any>
 * }} options
 */
export function createDonationPaymentPreparer({
	getState,
	onStateChange,
	fetchImpl = (input, init) => fetch(input, init),
	loadStripeImpl,
	tickImpl = async () => {},
	appearance = STRIPE_PAYMENT_APPEARANCE
}) {
	let generation = 0;
	/** @type {{ id: number, snapshot: ReturnType<typeof captureDonationPaymentSnapshot>, abortController: AbortController } | null} */
	let inFlight = null;
	/** @type {any} */
	let stripe = null;
	/** @type {any} */
	let elements = null;
	/** @type {any} */
	let paymentElement = null;
	let paymentFormReady = false;
	let preparingPayment = false;
	let preparedAmount = '';
	let preparedSignature = '';
	let preparedRecipientKey = '';
	let paymentIntentId = '';
	let paymentIntentClientSecret = '';
	let paymentReturnUrl = '';
	let trackedRecipientKey = buildRecipientKey(getState?.() || {});

	function getInternalState() {
		return {
			stripe,
			elements,
			paymentElement,
			paymentFormReady,
			preparingPayment,
			preparedAmount,
			preparedSignature,
			preparedRecipientKey,
			paymentIntentId,
			paymentIntentClientSecret,
			paymentReturnUrl
		};
	}

	function emit() {
		onStateChange?.(getInternalState());
	}

	function invalidateInFlight() {
		generation += 1;
		const current = inFlight;
		inFlight = null;
		if (current) {
			current.abortController.abort();
		}
		if (preparingPayment) {
			preparingPayment = false;
			emit();
		}
		return Boolean(current);
	}

	function teardown() {
		generation += 1;
		const current = inFlight;
		inFlight = null;
		if (current) {
			current.abortController.abort();
		}
		if (paymentElement) {
			paymentElement.destroy();
			paymentElement = null;
		}
		elements = null;
		stripe = null;
		paymentFormReady = false;
		preparingPayment = false;
		preparedAmount = '';
		preparedSignature = '';
		preparedRecipientKey = '';
		paymentIntentId = '';
		paymentIntentClientSecret = '';
		paymentReturnUrl = '';
		emit();
	}

	/**
	 * Synchronize preparation/mounted state against the latest form values.
	 * - Tears down any mounted or in-flight state if the recipient changed or
	 *   donations are disabled.
	 * - Aborts and invalidates an in-flight preparation if donor details or
	 *   amount diverged from the captured request snapshot.
	 *
	 * @param {ReturnType<typeof getState>} [nextState]
	 * @returns {'teardown' | 'invalidated' | 'unchanged'}
	 */
	function handleStateChange(nextState = getState()) {
		const nextRecipientKey = buildRecipientKey(nextState);
		if (nextRecipientKey !== trackedRecipientKey || !nextState?.donationEnabled) {
			trackedRecipientKey = nextRecipientKey;
			if (inFlight || paymentFormReady || paymentElement || paymentIntentId || preparingPayment) {
				teardown();
			}
			return 'teardown';
		}

		if (inFlight && !doesSnapshotMatchState(inFlight.snapshot, nextState)) {
			invalidateInFlight();
			return 'invalidated';
		}

		return 'unchanged';
	}

	/**
	 * @param {{
	 *   quiet?: boolean,
	 *   onError?: (message: string) => void,
	 *   onSuccess?: (message: string) => void
	 * }} [options]
	 * @returns {Promise<boolean>}
	 */
	async function prepare(options = {}) {
		const { quiet = false, onError, onSuccess } = options;
		onError?.('');
		if (!quiet) onSuccess?.('');

		const initialState = getState();
		const validationError = validateDonationAmountOnly(initialState?.amount);
		if (validationError) {
			onError?.(validationError);
			return false;
		}
		if (!initialState?.donationEnabled || !initialState?.paymentElementHost) {
			return false;
		}

		const snapshot = captureDonationPaymentSnapshot(initialState);
		trackedRecipientKey = snapshot.recipientKey;

		teardown();

		const requestId = ++generation;
		const abortController = new AbortController();
		inFlight = {
			id: requestId,
			snapshot,
			abortController
		};
		preparingPayment = true;
		emit();

		const isCurrent = () =>
			inFlight?.id === requestId &&
			!abortController.signal.aborted &&
			doesSnapshotMatchState(snapshot, getState());

		try {
			const response = await fetchImpl(snapshot.intentUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				signal: abortController.signal,
				body: JSON.stringify({
					recipient: snapshot.recipientType,
					group: snapshot.recipientType === 'group' ? snapshot.groupSlug : undefined,
					amount: snapshot.amount,
					donorName: snapshot.donorName,
					donorEmail: snapshot.donorEmail,
					donorMessage: snapshot.donorMessage,
					requestAnonymity: snapshot.requestAnonymity
				})
			});
			if (!isCurrent()) {
				if (inFlight?.id === requestId) {
					invalidateInFlight();
				}
				return false;
			}

			const payload = await response.json().catch(() => ({}));
			if (!isCurrent()) {
				if (inFlight?.id === requestId) {
					invalidateInFlight();
				}
				return false;
			}

			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to prepare payment form.');
			}
			if (
				!payload?.clientSecret ||
				!payload?.publishableKey ||
				!payload?.connectedAccountId ||
				!payload?.returnUrl
			) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			const nextStripe = await loadStripeImpl(payload.publishableKey, {
				stripeAccount: payload.connectedAccountId
			});
			if (!isCurrent()) {
				if (inFlight?.id === requestId) {
					invalidateInFlight();
				}
				return false;
			}
			if (!nextStripe) {
				throw new Error('Stripe.js failed to load.');
			}

			await tickImpl();
			const liveBeforeMount = getState();
			if (
				inFlight?.id !== requestId ||
				abortController.signal.aborted ||
				!doesSnapshotMatchState(snapshot, liveBeforeMount)
			) {
				if (inFlight?.id === requestId) {
					invalidateInFlight();
				}
				return false;
			}

			const nextElements = nextStripe.elements({
				clientSecret: payload.clientSecret,
				appearance
			});
			const nextPaymentElement = nextElements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			paymentElement = nextPaymentElement;
			nextPaymentElement.mount(liveBeforeMount.paymentElementHost);

			inFlight = null;
			preparingPayment = false;
			stripe = nextStripe;
			elements = nextElements;
			preparedRecipientKey = snapshot.recipientKey;
			preparedSignature = snapshot.signature;
			preparedAmount = snapshot.formattedAmount;
			paymentIntentId = payload.paymentIntentId || '';
			paymentIntentClientSecret = payload.clientSecret;
			paymentReturnUrl = payload.returnUrl;
			paymentFormReady = true;
			emit();

			if (!quiet) {
				onSuccess?.('Secure payment form loaded below.');
			}
			return true;
		} catch (err) {
			const wasCurrent = inFlight?.id === requestId;
			const wasInvalidated =
				abortController.signal.aborted ||
				err?.name === 'AbortError' ||
				!doesSnapshotMatchState(snapshot, getState());
			if (wasCurrent) {
				teardown();
			}
			if (wasCurrent && !wasInvalidated) {
				onError?.(err?.message || 'Unable to prepare payment form.');
			}
			return false;
		} finally {
			if (inFlight?.id === requestId) {
				inFlight = null;
				preparingPayment = false;
				emit();
			}
		}
	}

	async function syncDetails() {
		const currentState = getState();
		const currentRecipientKey = buildRecipientKey(currentState);
		if (!paymentIntentId || !paymentFormReady || preparedRecipientKey !== currentRecipientKey) {
			return false;
		}

		const snapshot = captureDonationPaymentSnapshot(currentState);
		const targetIntentId = paymentIntentId;
		const targetClientSecret = paymentIntentClientSecret;

		const response = await fetchImpl('/api/donations/update-payment-intent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				paymentIntentId: targetIntentId,
				clientSecret: targetClientSecret,
				amount: snapshot.amount,
				donorName: snapshot.donorName,
				donorEmail: snapshot.donorEmail,
				donorMessage: snapshot.donorMessage,
				requestAnonymity: snapshot.requestAnonymity
			})
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			throw new Error(payload?.error || 'Unable to update payment details.');
		}

		if (
			!paymentFormReady ||
			paymentIntentId !== targetIntentId ||
			buildRecipientKey(getState()) !== snapshot.recipientKey
		) {
			throw new Error(
				'Payment recipient changed while updating payment details. Please review and submit again.'
			);
		}

		preparedSignature = snapshot.signature;
		preparedAmount = snapshot.formattedAmount;
		emit();

		if (elements?.fetchUpdates) {
			await elements.fetchUpdates();
		}

		if (
			!paymentFormReady ||
			paymentIntentId !== targetIntentId ||
			!doesSnapshotMatchState(snapshot, getState())
		) {
			throw new Error(
				'Donation details changed while updating payment form. Please submit again to confirm.'
			);
		}

		return true;
	}

	return {
		prepare,
		syncDetails,
		handleStateChange,
		invalidateInFlight,
		teardown,
		getInternalState
	};
}
