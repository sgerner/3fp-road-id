export const TURNSTILE_TIMEOUT_MS = 120_000;
export const TURNSTILE_COMPACT_BREAKPOINT_PX = 300;
export const TURNSTILE_FAILURE_MESSAGE = 'Verification failed. Please try again.';

/**
 * Selects Cloudflare's 150x140px compact widget when a positive measured slot width
 * is below 300px, preserving flexible mode at >=300px or when mocks omit DOM geometry.
 *
 * @param {any} element
 * @returns {'compact' | 'flexible'}
 */
export function resolveTurnstileSize(element) {
	let measuredWidth = 0;
	if (typeof element?.getBoundingClientRect === 'function') {
		const rectWidth = Number(element.getBoundingClientRect()?.width);
		if (Number.isFinite(rectWidth) && rectWidth > 0) {
			measuredWidth = rectWidth;
		}
	}
	if (measuredWidth <= 0) {
		const fallbackWidth = Number(element?.clientWidth ?? element?.offsetWidth);
		if (Number.isFinite(fallbackWidth) && fallbackWidth > 0) {
			measuredWidth = fallbackWidth;
		}
	}
	return measuredWidth > 0 && measuredWidth < TURNSTILE_COMPACT_BREAKPOINT_PX
		? 'compact'
		: 'flexible';
}

/**
 * @param {any} timeoutMs
 * @returns {number}
 */
function normalizeTimeoutMs(timeoutMs) {
	const numericTimeoutMs = Number(timeoutMs);
	return Number.isFinite(numericTimeoutMs) ? Math.max(0, numericTimeoutMs) : TURNSTILE_TIMEOUT_MS;
}

/** @type {{ promise: Promise<any>, deadline: number, extendDeadline: (nextDeadline: number) => void, timeoutNow: () => void } | undefined} */
let activeLoad;

/**
 * @param {any} script
 */
function removeScriptNode(script) {
	if (!script) return;
	if (typeof script.remove === 'function') {
		script.remove();
	} else if (script.parentNode && typeof script.parentNode.removeChild === 'function') {
		script.parentNode.removeChild(script);
	}
}

/**
 * @param {number} [timeoutMs]
 * @param {() => void} [onSettle]
 * @returns {{ promise: Promise<any>, extendDeadline: (nextDeadline: number) => void, timeoutNow: () => void }}
 */
function appendScript(timeoutMs = TURNSTILE_TIMEOUT_MS, onSettle) {
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timeoutId;
	let settled = false;
	/** @type {(() => void) | null} */
	let handleTimeout = null;

	/**
	 * @param {number} nextDeadline
	 */
	const extendDeadline = (nextDeadline) => {
		if (settled || !handleTimeout) return;
		clearTimeout(timeoutId);
		timeoutId = setTimeout(handleTimeout, Math.max(0, nextDeadline - Date.now()));
	};

	const timeoutNow = () => {
		if (settled || !handleTimeout) return;
		handleTimeout();
	};

	const promise = new Promise((resolve, reject) => {
		if (typeof document === 'undefined') {
			settled = true;
			onSettle?.();
			resolve(null);
			return;
		}
		const existing = /** @type {HTMLScriptElement | null} */ (
			document.querySelector('script[data-turnstile]')
		);
		if (existing) {
			if (window.turnstile) {
				settled = true;
				onSettle?.();
				resolve(window.turnstile);
				return;
			}
			if (existing.dataset?.turnstileLoading === 'true') {
				const cleanup = () => {
					clearTimeout(timeoutId);
					if (typeof existing.removeEventListener === 'function') {
						existing.removeEventListener('load', onLoad);
						existing.removeEventListener('error', onError);
					}
					if (existing.dataset) {
						delete existing.dataset.turnstileLoading;
					}
				};
				const onLoad = () => {
					if (settled) return;
					settled = true;
					cleanup();
					if (window.turnstile) {
						onSettle?.();
						resolve(window.turnstile);
						return;
					}
					removeScriptNode(existing);
					onSettle?.();
					reject(new Error('Cloudflare Turnstile script loaded without window.turnstile'));
				};
				const onError = (/** @type {any} */ event) => {
					if (settled) return;
					settled = true;
					cleanup();
					removeScriptNode(existing);
					onSettle?.();
					reject(event);
				};
				handleTimeout = () => {
					if (settled) return;
					settled = true;
					cleanup();
					removeScriptNode(existing);
					onSettle?.();
					reject(new Error('Cloudflare Turnstile script load timed out'));
				};
				existing.addEventListener('load', onLoad, { once: true });
				existing.addEventListener('error', onError, { once: true });
				timeoutId = setTimeout(handleTimeout, timeoutMs);
				return;
			}
			removeScriptNode(existing);
		}
		const script = document.createElement('script');
		script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
		script.async = true;
		script.defer = true;
		script.dataset.turnstile = 'true';
		script.dataset.turnstileLoading = 'true';
		const cleanup = () => {
			clearTimeout(timeoutId);
			script.onload = null;
			script.onerror = null;
			if (script.dataset) {
				delete script.dataset.turnstileLoading;
			}
		};
		script.onload = () => {
			if (settled) return;
			settled = true;
			cleanup();
			if (window.turnstile) {
				onSettle?.();
				resolve(window.turnstile);
				return;
			}
			removeScriptNode(script);
			onSettle?.();
			reject(new Error('Cloudflare Turnstile script loaded without window.turnstile'));
		};
		script.onerror = (event) => {
			if (settled) return;
			settled = true;
			cleanup();
			removeScriptNode(script);
			onSettle?.();
			reject(event);
		};
		handleTimeout = () => {
			if (settled) return;
			settled = true;
			cleanup();
			removeScriptNode(script);
			onSettle?.();
			reject(new Error('Cloudflare Turnstile script load timed out'));
		};
		document.head.appendChild(script);
		if (!settled) {
			timeoutId = setTimeout(handleTimeout, timeoutMs);
		}
	});

	return { promise, extendDeadline, timeoutNow };
}

/**
 * @param {{ timeoutMs?: number }} [options]
 */
export async function loadTurnstile({ timeoutMs = TURNSTILE_TIMEOUT_MS } = {}) {
	if (typeof window === 'undefined') return null;
	if (window.turnstile) return window.turnstile;
	const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
	const now = Date.now();
	if (activeLoad && now >= activeLoad.deadline) {
		activeLoad.timeoutNow();
		activeLoad = undefined;
	}
	const requestedDeadline = now + effectiveTimeoutMs;
	if (activeLoad) {
		if (requestedDeadline > activeLoad.deadline) {
			activeLoad.deadline = requestedDeadline;
			activeLoad.extendDeadline(requestedDeadline);
		}
		return activeLoad.promise;
	}
	let loadSettled = false;
	/** @type {{ promise: Promise<any>, deadline: number, extendDeadline: (nextDeadline: number) => void, timeoutNow: () => void } | undefined} */
	let currentLoad;
	const markSettled = () => {
		loadSettled = true;
		if (currentLoad && activeLoad === currentLoad) {
			activeLoad = undefined;
		}
	};
	const {
		promise: scriptPromise,
		extendDeadline,
		timeoutNow
	} = appendScript(effectiveTimeoutMs, markSettled);
	currentLoad = {
		deadline: requestedDeadline,
		extendDeadline,
		timeoutNow,
		promise: /** @type {Promise<any>} */ (Promise.resolve(null))
	};
	currentLoad.promise = scriptPromise
		.then((turnstile) => turnstile || null)
		.catch((error) => {
			console.error('Failed to load Cloudflare Turnstile:', error);
			return null;
		})
		.finally(markSettled);
	if (!loadSettled) {
		activeLoad = currentLoad;
	}
	return currentLoad.promise;
}

/**
 * @param {any} element
 * @param {string} sitekey
 * @param {Record<string, any>} [options]
 */
export async function requestTurnstileToken(
	element,
	sitekey,
	{
		timeoutMs = TURNSTILE_TIMEOUT_MS,
		signal,
		onSizeChange,
		onBeforeInteractive,
		onAfterInteractive,
		loadTurnstileImpl = loadTurnstile
	} = {}
) {
	if (!sitekey || signal?.aborted || !element?.isConnected) return null;

	const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
	const deadline = Date.now() + effectiveTimeoutMs;

	/** @type {any} */
	let turnstile = null;
	let widgetId;
	let timeout;
	let abortHandler;
	let settled = false;
	try {
		return await new Promise((resolve) => {
			const finish = (value) => {
				if (settled) return;
				settled = true;
				resolve(value);
			};

			if (signal) {
				if (signal.aborted) {
					finish(null);
					return;
				}
				abortHandler = () => finish(null);
				signal.addEventListener('abort', abortHandler, { once: true });
			}

			let loadResult;
			try {
				loadResult = loadTurnstileImpl({ timeoutMs: effectiveTimeoutMs });
			} catch (error) {
				console.error('Failed to load Cloudflare Turnstile:', error);
				finish(null);
				return;
			}

			if (!settled) {
				timeout = setTimeout(() => finish(null), effectiveTimeoutMs);
			}

			Promise.resolve(loadResult)
				.then((loadedTurnstile) => {
					if (settled || !loadedTurnstile || signal?.aborted || !element?.isConnected) {
						finish(null);
						return;
					}

					const remainingMs = deadline - Date.now();
					if (remainingMs <= 0) {
						finish(null);
						return;
					}

					turnstile = loadedTurnstile;
					clearTimeout(timeout);
					timeout = setTimeout(() => finish(null), remainingMs);

					try {
						const size = resolveTurnstileSize(element);
						if (typeof element?.setAttribute === 'function') {
							element.setAttribute('data-turnstile-size', size);
						} else if (element?.dataset && typeof element.dataset === 'object') {
							element.dataset.turnstileSize = size;
						}
						onSizeChange?.(size);
						widgetId = turnstile.render(element, {
							sitekey,
							size,
							execution: 'execute',
							appearance: 'interaction-only',
							retry: 'never',
							callback: (token) => finish(typeof token === 'string' && token ? token : null),
							'before-interactive-callback': () => {
								onBeforeInteractive?.();
							},
							'after-interactive-callback': () => {
								onAfterInteractive?.();
							},
							'error-callback': () => {
								finish(null);
								return true;
							},
							'expired-callback': () => finish(null),
							'timeout-callback': () => finish(null),
							'unsupported-callback': () => finish(null)
						});
						if (widgetId == null || settled) {
							finish(null);
							return;
						}
						turnstile.execute(widgetId);
					} catch (error) {
						console.error('Failed to execute Cloudflare Turnstile:', error);
						finish(null);
					}
				})
				.catch((error) => {
					console.error('Failed to load Cloudflare Turnstile:', error);
					finish(null);
				});
		});
	} finally {
		clearTimeout(timeout);
		if (signal && abortHandler) {
			signal.removeEventListener('abort', abortHandler);
		}
		if (turnstile && widgetId != null) {
			try {
				turnstile.remove(widgetId);
			} catch {
				// Ignore cleanup errors if widget container was already detached.
			}
		}
	}
}

/**
 * @param {Record<string, any>} [options]
 */
export function createTurnstileGate({
	isEnabled = () => true,
	getSiteKey = () => '',
	prepareElement = async () => null,
	requestTokenImpl = requestTurnstileToken,
	timeoutMs = TURNSTILE_TIMEOUT_MS,
	getTimeoutMs,
	getFailureMessage = () => TURNSTILE_FAILURE_MESSAGE,
	onStateChange = () => {}
} = {}) {
	let verifying = false;
	let submitting = false;
	let interactive = false;
	/** @type {'compact' | 'flexible' | ''} */
	let size = '';
	let error = '';
	/** @type {AbortController | null} */
	let activeAbortController = null;

	function sync() {
		onStateChange({
			verifying,
			submitting,
			busy: verifying || submitting,
			interactive,
			size,
			error
		});
	}

	function clearError() {
		if (!error) return;
		error = '';
		sync();
	}

	function abort() {
		if (activeAbortController) {
			activeAbortController.abort();
			activeAbortController = null;
		}
		if (verifying || interactive || size) {
			verifying = false;
			interactive = false;
			size = '';
			sync();
		}
	}

	async function verifyInternal() {
		const sitekey = getSiteKey();
		if (!isEnabled() || !sitekey) {
			return { ok: true, token: '', bypassed: true };
		}

		const abortController = new AbortController();
		activeAbortController = abortController;
		verifying = true;
		interactive = false;
		size = '';
		sync();

		try {
			const element = await prepareElement();
			if (abortController.signal.aborted) {
				return { ok: false, token: '', aborted: true };
			}
			const token = await requestTokenImpl(element, sitekey, {
				timeoutMs: getTimeoutMs ? getTimeoutMs() : timeoutMs,
				signal: abortController.signal,
				onSizeChange: (/** @type {'compact' | 'flexible'} */ resolvedSize) => {
					if (activeAbortController !== abortController) return;
					size = resolvedSize;
					sync();
				},
				onBeforeInteractive: () => {
					if (activeAbortController !== abortController) return;
					interactive = true;
					sync();
				},
				onAfterInteractive: () => {
					if (activeAbortController !== abortController) return;
					interactive = false;
					sync();
				}
			});
			if (abortController.signal.aborted) {
				return { ok: false, token: '', aborted: true };
			}
			if (!token) {
				error = getFailureMessage() || TURNSTILE_FAILURE_MESSAGE;
				return { ok: false, token: '' };
			}
			return { ok: true, token };
		} finally {
			if (activeAbortController === abortController) {
				activeAbortController = null;
			}
			verifying = false;
			interactive = false;
			size = '';
			sync();
		}
	}

	async function requestToken() {
		if (verifying || submitting) {
			return { ok: false, token: '', duplicate: true };
		}
		clearError();
		return verifyInternal();
	}

	/**
	 * @param {{ validate?: () => any, onSubmit?: (token: string) => any }} [options]
	 */
	async function submit({ validate, onSubmit } = {}) {
		if (verifying || submitting) {
			return { ok: false, duplicate: true };
		}
		clearError();
		if (validate) {
			const valid = await validate();
			if (valid === false) {
				return { ok: false, invalid: true };
			}
		}

		const verification = await verifyInternal();
		if (!verification.ok) {
			return verification;
		}

		submitting = true;
		sync();
		try {
			await onSubmit?.(verification.token);
			return { ok: true, token: verification.token };
		} finally {
			submitting = false;
			sync();
		}
	}

	/**
	 * @param {{ validate?: (input: any) => any, fieldName?: string, onResult?: (input: any) => any }} [options]
	 */
	function enhance({ validate, fieldName = 'turnstileToken', onResult } = {}) {
		return async (submitInput) => {
			const { formData, cancel } = submitInput;
			if (verifying || submitting) {
				cancel();
				return;
			}
			clearError();
			if (validate) {
				const valid = await validate(submitInput);
				if (valid === false) {
					cancel();
					return;
				}
			}

			const verification = await verifyInternal();
			if (!verification.ok) {
				cancel();
				return;
			}

			if (fieldName) {
				formData.set(fieldName, verification.token);
			}

			submitting = true;
			sync();

			return async (resultInput) => {
				try {
					if (onResult) {
						await onResult(resultInput);
					} else {
						await resultInput.update({ reset: false });
					}
				} finally {
					submitting = false;
					sync();
				}
			};
		};
	}

	return {
		get state() {
			return {
				verifying,
				submitting,
				busy: verifying || submitting,
				interactive,
				size,
				error
			};
		},
		clearError,
		abort,
		requestToken,
		submit,
		enhance
	};
}
