const DEFAULT_UPDATE_ERROR_MESSAGE = 'Unable to update donation amount. Please try again.';

/**
 * Normalizes any thrown or rejected value from `elements.update` into an `Error`
 * with a non-empty message.
 *
 * @param {unknown} err
 * @returns {Error}
 */
export function normalizeElementsAmountUpdateError(err) {
	if (err instanceof Error && err.message.trim()) {
		return err;
	}
	if (typeof err === 'string' && err.trim()) {
		return new Error(err.trim());
	}
	if (
		err &&
		typeof err === 'object' &&
		'message' in err &&
		typeof err.message === 'string' &&
		err.message.trim()
	) {
		return new Error(err.message.trim());
	}
	return new Error(DEFAULT_UPDATE_ERROR_MESSAGE);
}

/**
 * Coordinates Stripe Deferred Intent `elements.update({ amount })` calls so:
 * 1. `appliedAmountCents` is recorded only after `updateAmount` resolves.
 * 2. Overlapping updates are serialized and coalesce to the latest desired amount.
 * 3. Background rejections are surfaced via `onBackgroundError` and leave `appliedAmountCents` at the prior applied amount.
 * 4. `ensureSynced(amountCents)` awaits any in-flight update and retries `updateAmount` before `elements.submit()`.
 *
 * @param {{
 *   initialAmountCents: number;
 *   updateAmount: (nextAmountCents: number) => Promise<unknown> | unknown;
 *   onBackgroundError?: (error: Error) => void;
 *   onBackgroundSuccess?: (appliedAmountCents: number) => void;
 * }} options
 */
export function createElementsAmountSync({
	initialAmountCents,
	updateAmount,
	onBackgroundError,
	onBackgroundSuccess
}) {
	let appliedAmountCents = initialAmountCents;
	let desiredAmountCents = initialAmountCents;
	/** @type {Promise<number> | null} */
	let pendingPromise = null;
	/** @type {Promise<number> | null} */
	let backgroundObservedPromise = null;
	let disposed = false;

	function runLoop() {
		if (pendingPromise) {
			return pendingPromise;
		}

		pendingPromise = (async () => {
			try {
				while (!disposed && desiredAmountCents !== appliedAmountCents) {
					const targetAmountCents = desiredAmountCents;
					try {
						const result = await updateAmount(targetAmountCents);
						if (result && typeof result === 'object' && 'error' in result && result.error) {
							throw normalizeElementsAmountUpdateError(result.error);
						}
					} catch (err) {
						if (disposed) {
							return appliedAmountCents;
						}
						if (desiredAmountCents !== targetAmountCents) {
							continue;
						}
						throw normalizeElementsAmountUpdateError(err);
					}
					if (disposed) {
						return appliedAmountCents;
					}
					appliedAmountCents = targetAmountCents;
				}
				return appliedAmountCents;
			} finally {
				pendingPromise = null;
			}
		})();

		return pendingPromise;
	}

	/**
	 * @param {number} nextAmountCents
	 */
	function updateInBackground(nextAmountCents) {
		if (disposed) {
			return;
		}
		desiredAmountCents = nextAmountCents;
		if (desiredAmountCents === appliedAmountCents && !pendingPromise) {
			onBackgroundSuccess?.(appliedAmountCents);
			return;
		}
		const loopPromise = runLoop();
		if (backgroundObservedPromise === loopPromise) {
			return;
		}
		backgroundObservedPromise = loopPromise;
		void loopPromise.then(
			(applied) => {
				if (backgroundObservedPromise === loopPromise) {
					backgroundObservedPromise = null;
				}
				if (!disposed && desiredAmountCents === applied) {
					onBackgroundSuccess?.(applied);
				}
			},
			(err) => {
				if (backgroundObservedPromise === loopPromise) {
					backgroundObservedPromise = null;
				}
				if (!disposed) {
					onBackgroundError?.(normalizeElementsAmountUpdateError(err));
				}
			}
		);
	}

	/**
	 * @param {number} amountCents
	 * @returns {Promise<number>}
	 */
	async function ensureSynced(amountCents) {
		if (disposed) {
			throw new Error('Stripe payment form is not ready yet.');
		}
		desiredAmountCents = amountCents;
		if (pendingPromise) {
			await pendingPromise;
		}
		if (disposed) {
			throw new Error('Stripe payment form is not ready yet.');
		}
		if (appliedAmountCents !== amountCents) {
			await runLoop();
		}
		if (disposed || appliedAmountCents !== amountCents) {
			throw new Error('Stripe payment form is not ready yet.');
		}
		return appliedAmountCents;
	}

	return {
		updateInBackground,
		ensureSynced,
		getAppliedAmountCents: () => appliedAmountCents,
		isPending: () => pendingPromise !== null,
		dispose: () => {
			disposed = true;
		}
	};
}
