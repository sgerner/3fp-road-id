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
 * Convert a dollar donation amount into integer cents if within [$1, $25,000].
 *
 * @param {any} value
 * @returns {number | null}
 */
export function toDonationAmountCents(value) {
	const numericAmount = Number(value);
	if (!Number.isFinite(numericAmount)) return null;
	const cents = Math.round(numericAmount * 100);
	if (cents < 100 || cents > 2500000) return null;
	return cents;
}

/**
 * @param {any} value
 * @returns {string}
 */
export function formatDonationAmount(value) {
	const cents = toDonationAmountCents(value);
	if (cents !== null) {
		return (cents / 100).toFixed(2);
	}
	const n = Number(value || 0);
	return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

/**
 * @param {any} amount
 * @returns {string}
 */
export function validateDonationAmountOnly(amount) {
	if (toDonationAmountCents(amount) === null) {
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
	const amountCents = toDonationAmountCents(state?.amount);
	const amount = amountCents !== null ? amountCents / 100 : Number(state?.amount);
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
		amountCents,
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
 * enabled for donations.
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
 *   donationEnabled?: boolean
 * } | null | undefined} state
 * @returns {boolean}
 */
export function doesSnapshotMatchState(snapshot, state) {
	if (!snapshot || !state) return false;
	if (!state.donationEnabled) return false;
	return (
		buildRecipientKey(state) === snapshot.recipientKey &&
		buildPaymentSignature(state) === snapshot.signature
	);
}

/**
 * Coordinate Deferred Intent PaymentIntent creation, updates, and cancellation
 * so stale responses from earlier recipients or donor form values can never
 * attach to newer form state.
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
 *     donationEnabled?: boolean
 *   },
 *   onStateChange?: (next: {
 *     paymentIntentId: string,
 *     paymentIntentClientSecret: string,
 *     paymentReturnUrl: string,
 *     preparedAmount: string,
 *     preparedSignature: string,
 *     preparedRecipientKey: string,
 *     intentInFlight: boolean
 *   }) => void,
 *   fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
 *   updateIntentUrl?: string
 * }} options
 */
export function createDonationIntentCoordinator({
	getState,
	onStateChange,
	fetchImpl = (input, init) => fetch(input, init),
	updateIntentUrl = '/api/donations/update-payment-intent'
}) {
	let generation = 0;
	/** @type {{ id: number, snapshot: ReturnType<typeof captureDonationPaymentSnapshot>, abortController: AbortController } | null} */
	let inFlight = null;
	let paymentIntentId = '';
	let paymentIntentClientSecret = '';
	let paymentReturnUrl = '';
	let preparedAmount = '';
	let preparedSignature = '';
	let preparedRecipientKey = '';
	let intentUpdateRevision = 0;
	let trackedRecipientKey = buildRecipientKey(getState?.() || {});

	function getInternalState() {
		return {
			paymentIntentId,
			paymentIntentClientSecret,
			paymentReturnUrl,
			preparedAmount,
			preparedSignature,
			preparedRecipientKey,
			updateRevision: intentUpdateRevision,
			intentInFlight: inFlight !== null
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
			emit();
		}
		return Boolean(current);
	}

	function reset() {
		generation += 1;
		const current = inFlight;
		inFlight = null;
		if (current) {
			current.abortController.abort();
		}
		paymentIntentId = '';
		paymentIntentClientSecret = '';
		paymentReturnUrl = '';
		preparedAmount = '';
		preparedSignature = '';
		preparedRecipientKey = '';
		intentUpdateRevision = 0;
		emit();
	}

	/**
	 * Synchronize stored or in-flight PaymentIntent state against live form state:
	 * - Resets and aborts if the recipient changed or donations are disabled.
	 * - Aborts an in-flight create/update request if donor details or amount
	 *   diverged from its captured snapshot.
	 *
	 * @param {ReturnType<typeof getState>} [nextState]
	 * @returns {'reset' | 'invalidated' | 'unchanged'}
	 */
	function handleStateChange(nextState = getState()) {
		const nextRecipientKey = buildRecipientKey(nextState);
		if (nextRecipientKey !== trackedRecipientKey || !nextState?.donationEnabled) {
			trackedRecipientKey = nextRecipientKey;
			if (
				inFlight ||
				paymentIntentId ||
				paymentIntentClientSecret ||
				preparedRecipientKey ||
				preparedSignature
			) {
				reset();
			}
			return 'reset';
		}

		if (inFlight && !doesSnapshotMatchState(inFlight.snapshot, nextState)) {
			invalidateInFlight();
			return 'invalidated';
		}

		return 'unchanged';
	}

	/**
	 * Create a new PaymentIntent for submission using an immutable snapshot.
	 *
	 * @param {number} [checkoutAmount]
	 */
	async function createForSubmission(checkoutAmount) {
		const baseState = getState();
		const stateWithAmount =
			checkoutAmount === undefined ? baseState : { ...baseState, amount: checkoutAmount };
		const validationError = validateDonationFormState(stateWithAmount);
		if (validationError) {
			throw new Error(validationError);
		}
		if (!stateWithAmount?.donationEnabled) {
			throw new Error('Donations are not enabled for this recipient.');
		}

		const snapshot = captureDonationPaymentSnapshot(stateWithAmount);
		trackedRecipientKey = snapshot.recipientKey;

		if (preparedRecipientKey && preparedRecipientKey !== snapshot.recipientKey) {
			reset();
		} else {
			invalidateInFlight();
		}

		const requestId = ++generation;
		const abortController = new AbortController();
		inFlight = {
			id: requestId,
			snapshot,
			abortController
		};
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
				throw new Error(
					'Donation details changed while preparing payment. Please review and submit again.'
				);
			}

			const payload = await response.json().catch(() => ({}));
			if (!isCurrent()) {
				throw new Error(
					'Donation details changed while preparing payment. Please review and submit again.'
				);
			}

			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to prepare payment.');
			}
			if (!payload?.clientSecret || !payload?.returnUrl) {
				throw new Error('Stripe payment could not be initialized.');
			}

			inFlight = null;
			paymentIntentId = payload.paymentIntentId || '';
			paymentIntentClientSecret = payload.clientSecret;
			paymentReturnUrl = payload.returnUrl;
			preparedRecipientKey = snapshot.recipientKey;
			preparedSignature = snapshot.signature;
			preparedAmount = snapshot.formattedAmount;
			intentUpdateRevision = 0;
			emit();

			return getInternalState();
		} catch (err) {
			if (inFlight?.id === requestId) {
				inFlight = null;
				emit();
			}
			if (abortController.signal.aborted || err?.name === 'AbortError') {
				throw new Error(
					'Donation details changed while preparing payment. Please review and submit again.'
				);
			}
			throw err;
		}
	}

	/**
	 * Synchronize an existing PaymentIntent before confirmation using an immutable
	 * snapshot.
	 *
	 * @param {number} [checkoutAmount]
	 */
	async function syncForSubmission(checkoutAmount) {
		const baseState = getState();
		const stateWithAmount =
			checkoutAmount === undefined ? baseState : { ...baseState, amount: checkoutAmount };
		const validationError = validateDonationFormState(stateWithAmount);
		if (validationError) {
			throw new Error(validationError);
		}

		const currentRecipientKey = buildRecipientKey(stateWithAmount);
		if (
			!paymentIntentId ||
			!paymentIntentClientSecret ||
			preparedRecipientKey !== currentRecipientKey
		) {
			return createForSubmission(checkoutAmount);
		}

		const snapshot = captureDonationPaymentSnapshot(stateWithAmount);
		const targetIntentId = paymentIntentId;
		const targetClientSecret = paymentIntentClientSecret;

		invalidateInFlight();

		const requestId = ++generation;
		const revision = ++intentUpdateRevision;
		const abortController = new AbortController();
		inFlight = {
			id: requestId,
			snapshot,
			abortController
		};
		emit();

		const isCurrent = () =>
			inFlight?.id === requestId &&
			!abortController.signal.aborted &&
			paymentIntentId === targetIntentId &&
			doesSnapshotMatchState(snapshot, getState());

		let requestDispatched = false;
		try {
			requestDispatched = true;
			const response = await fetchImpl(updateIntentUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				signal: abortController.signal,
				body: JSON.stringify({
					paymentIntentId: targetIntentId,
					clientSecret: targetClientSecret,
					revision,
					amount: snapshot.amount,
					donorName: snapshot.donorName,
					donorEmail: snapshot.donorEmail,
					donorMessage: snapshot.donorMessage,
					requestAnonymity: snapshot.requestAnonymity
				})
			});

			if (!isCurrent()) {
				throw new Error(
					'Donation details changed while updating payment details. Please review and submit again.'
				);
			}

			const payload = await response.json().catch(() => ({}));
			if (!isCurrent()) {
				throw new Error(
					'Donation details changed while updating payment details. Please review and submit again.'
				);
			}

			if (!response.ok) {
				if (
					paymentIntentId === targetIntentId &&
					(response.status === 404 ||
						(response.status === 409 && /canceled/i.test(String(payload?.error || ''))))
				) {
					reset();
				}
				throw new Error(payload?.error || 'Unable to update payment details.');
			}

			inFlight = null;
			preparedRecipientKey = snapshot.recipientKey;
			preparedSignature = snapshot.signature;
			preparedAmount = snapshot.formattedAmount;
			emit();

			return getInternalState();
		} catch (err) {
			let stateChanged = false;
			if (inFlight?.id === requestId) {
				inFlight = null;
				stateChanged = true;
			}
			if (requestDispatched && paymentIntentId === targetIntentId) {
				preparedSignature = '';
				preparedAmount = '';
				stateChanged = true;
			}
			if (stateChanged) {
				emit();
			}
			if (abortController.signal.aborted || err?.name === 'AbortError') {
				throw new Error(
					'Donation details changed while updating payment details. Please review and submit again.'
				);
			}
			throw err;
		}
	}

	return {
		createForSubmission,
		syncForSubmission,
		handleStateChange,
		invalidateInFlight,
		reset,
		getInternalState
	};
}
