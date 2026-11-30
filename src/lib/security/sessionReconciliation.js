import { isSafeInternalPath } from './navigation.js';

/**
 * @typedef {'synced' | 'rejected' | 'transient_error' | 'skipped'} SessionSyncOutcome
 */

/**
 * @typedef {Object} SessionSyncResult
 * @property {boolean} ok
 * @property {SessionSyncOutcome} outcome
 * @property {number | null} status
 */

/**
 * @typedef {'noop' | 'refreshed' | 'redirected' | 'rejected' | 'transient_error' | 'unauthenticated' | 'cancelled'} SessionReconciliationStatus
 */

/**
 * @typedef {Object} SessionReconciliationResult
 * @property {SessionReconciliationStatus} status
 * @property {boolean} synced
 * @property {boolean} didRedirect
 * @property {boolean} didRefresh
 * @property {string} target
 */

const OBJECT_USER_DATA_KEYS = Object.freeze([
	'currentUser',
	'user',
	'groupsNavUser',
	'volunteerNavUser'
]);

const STRING_USER_ID_DATA_KEYS = Object.freeze(['session_user_id', 'current_user_id']);

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeUserId(value) {
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {SessionSyncResult | boolean | SessionSyncOutcome | null | undefined} value
 * @returns {SessionSyncResult}
 */
function normalizeSessionSyncResult(value) {
	if (typeof value === 'boolean') {
		return value
			? { ok: true, outcome: 'synced', status: 200 }
			: { ok: false, outcome: 'rejected', status: null };
	}
	if (typeof value === 'string') {
		if (value === 'synced') {
			return { ok: true, outcome: 'synced', status: 200 };
		}
		if (value === 'transient_error' || value === 'skipped') {
			return { ok: false, outcome: value, status: null };
		}
		return { ok: false, outcome: 'rejected', status: null };
	}
	if (value && typeof value === 'object') {
		const status = typeof value.status === 'number' ? value.status : null;
		if (value.ok === true || value.outcome === 'synced') {
			return { ok: true, outcome: 'synced', status: status ?? 200 };
		}
		if (value.outcome === 'transient_error' || value.outcome === 'skipped') {
			return { ok: false, outcome: value.outcome, status };
		}
		if (value.outcome === 'rejected') {
			return { ok: false, outcome: 'rejected', status };
		}
		if (status !== null && status !== 401 && status !== 403) {
			return { ok: false, outcome: 'transient_error', status };
		}
		return { ok: false, outcome: 'rejected', status };
	}
	return { ok: false, outcome: 'transient_error', status: null };
}

/**
 * Determine whether an error returned by Supabase Auth or fetch represents a
 * transient network, rate-limit, or 5xx upstream failure rather than rejected
 * credentials.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTransientAuthError(error) {
	if (!error || typeof error !== 'object') return false;
	const candidate = /** @type {Record<string, any>} */ (error);
	if (
		candidate.name === 'AuthRetryableFetchError' ||
		candidate.name === 'AuthUnknownError' ||
		candidate.name === 'AbortError' ||
		candidate.name === 'TimeoutError' ||
		error instanceof TypeError ||
		candidate.name === 'TypeError'
	) {
		return true;
	}
	const status = typeof candidate.status === 'number' ? candidate.status : null;
	return status === 0 || status === 408 || status === 429 || (status !== null && status >= 500);
}

/**
 * Sync the browser's access token (or sign-out state) with `/api/auth/session`
 * without ever transmitting or storing refresh tokens in cookies.
 *
 * Returns distinct outcomes for accepted syncs (`synced`), rejected credentials
 * (`rejected` on HTTP 401/403), transient network/server failures
 * (`transient_error`), and non-browser environments (`skipped`).
 *
 * @param {{ access_token?: string | null } | null | undefined} session
 * @param {typeof fetch} [fetchImpl]
 * @param {boolean} [isBrowser]
 * @returns {Promise<SessionSyncResult>}
 */
export async function syncServerSessionRequest(
	session,
	fetchImpl = globalThis.fetch,
	isBrowser = true
) {
	if (!isBrowser || typeof fetchImpl !== 'function') {
		return { ok: false, outcome: 'skipped', status: null };
	}

	const accessToken = typeof session?.access_token === 'string' ? session.access_token.trim() : '';
	/** @type {RequestInit} */
	const options = accessToken
		? {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				credentials: 'same-origin',
				body: JSON.stringify({ access_token: accessToken })
			}
		: {
				method: 'DELETE',
				credentials: 'same-origin'
			};

	try {
		const response = await fetchImpl('/api/auth/session', options);
		const status = typeof response?.status === 'number' ? response.status : null;
		if (response?.ok) {
			return {
				ok: true,
				outcome: 'synced',
				status: status ?? 200
			};
		}
		if (accessToken && (status === 401 || status === 403)) {
			return {
				ok: false,
				outcome: 'rejected',
				status
			};
		}
		return {
			ok: false,
			outcome: 'transient_error',
			status
		};
	} catch {
		return {
			ok: false,
			outcome: 'transient_error',
			status: null
		};
	}
}

/**
 * Determine whether active SvelteKit layout or page server data disagrees with
 * the authenticated browser session user.
 *
 * @param {{
 *   sessionUserId?: string | null;
 *   layoutUserId?: string | null;
 *   pageData?: Record<string, any> | null;
 * }} [params]
 * @returns {boolean}
 */
export function hasServerSessionMismatch({
	sessionUserId = null,
	layoutUserId = null,
	pageData = null
} = {}) {
	const normalizedSessionUserId = normalizeUserId(sessionUserId);
	if (!normalizedSessionUserId) return false;

	if (normalizeUserId(layoutUserId) !== normalizedSessionUserId) {
		return true;
	}

	if (!pageData || typeof pageData !== 'object') {
		return false;
	}

	if (pageData.authRequired === true) {
		return true;
	}

	for (const key of OBJECT_USER_DATA_KEYS) {
		if (key in pageData) {
			const candidateId = normalizeUserId(pageData[key]?.id);
			if (candidateId !== normalizedSessionUserId) {
				return true;
			}
		}
	}

	for (const key of STRING_USER_ID_DATA_KEYS) {
		if (key in pageData) {
			const candidateId = normalizeUserId(pageData[key]);
			if (candidateId !== normalizedSessionUserId) {
				return true;
			}
		}
	}

	return false;
}

/**
 * @typedef {{
 *   pathname: string;
 *   search: string;
 *   hash: string;
 *   searchParams: { get: (name: string) => string | null };
 * } | string | null | undefined} UrlLike
 */

/**
 * Resolve a safe internal post-sync `returnTo` destination when the current URL
 * carries `auth=required`.
 *
 * @param {UrlLike} currentUrl
 * @param {{ isSafeInternalPathImpl?: (value: unknown) => boolean }} [options]
 * @returns {string}
 */
export function resolveSafeAuthRedirect(
	currentUrl,
	{ isSafeInternalPathImpl = isSafeInternalPath } = {}
) {
	if (!currentUrl) return '';

	/** @type {{ pathname: string; search: string; hash: string; searchParams: { get: (name: string) => string | null } }} */
	let parsedCurrent;
	try {
		parsedCurrent =
			typeof currentUrl === 'string' ? new URL(currentUrl, 'https://3fp.invalid') : currentUrl;
	} catch {
		return '';
	}

	if (parsedCurrent.searchParams.get('auth') !== 'required') {
		return '';
	}

	const rawReturnTo = (parsedCurrent.searchParams.get('returnTo') || '').trim();
	if (!rawReturnTo || !isSafeInternalPathImpl(rawReturnTo)) {
		return '';
	}

	try {
		const parsedTarget = new URL(rawReturnTo, 'https://3fp.invalid');
		if (parsedTarget.origin !== 'https://3fp.invalid') {
			return '';
		}
		if (parsedTarget.searchParams.get('auth') === 'required') {
			return '';
		}
		const targetPath = `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}`;
		const currentPath = `${parsedCurrent.pathname}${parsedCurrent.search}${parsedCurrent.hash}`;
		if (targetPath === currentPath) {
			return '';
		}
		return rawReturnTo;
	} catch {
		return '';
	}
}

/**
 * @param {() => void} callback
 * @param {number} delayMs
 * @returns {any}
 */
function defaultSetTimer(callback, delayMs) {
	const handle = setTimeout(callback, delayMs);
	if (
		handle &&
		typeof handle === 'object' &&
		'unref' in handle &&
		typeof handle.unref === 'function'
	) {
		handle.unref();
	}
	return handle;
}

/**
 * @param {any} handle
 */
function defaultClearTimer(handle) {
	clearTimeout(handle);
}

/**
 * Create a single-flight browser-to-server session reconciler that deduplicates
 * concurrent hydration and auth-change events for the same user, validates
 * `auth=required` `returnTo` redirects, retains & retries valid browser sessions
 * on transient sync failures, and supports logout cancellation.
 *
 * @param {{
 *   syncSessionCookie: (session: any) => Promise<SessionSyncResult | boolean | SessionSyncOutcome>;
 *   refreshPageData: () => Promise<any>;
 *   navigateAfterMutation: (path: string) => Promise<any>;
 *   getCurrentUrl?: () => UrlLike;
 *   hasMismatch?: (userId: string) => boolean;
 *   isSafeInternalPathImpl?: (value: unknown) => boolean;
 *   autoRetry?: boolean;
 *   getRetrySession?: (() => Promise<any> | any) | null;
 *   onTransientRetry?: ((info: { userId: string; session: any; attempt: number; forceRefresh: boolean }) => Promise<any> | any) | null;
 *   onRetrySettled?: ((result: SessionReconciliationResult, session: any) => Promise<any> | any) | null;
 *   retryBaseDelayMs?: number;
 *   retryMaxDelayMs?: number;
 *   maxRetries?: number;
 *   setTimer?: (callback: () => void, delayMs: number) => any;
 *   clearTimer?: (handle: any) => void;
 * }} deps
 */
export function createSessionReconciler({
	syncSessionCookie,
	refreshPageData,
	navigateAfterMutation,
	getCurrentUrl = () => null,
	hasMismatch = () => false,
	isSafeInternalPathImpl = isSafeInternalPath,
	autoRetry = undefined,
	getRetrySession = null,
	onTransientRetry = null,
	onRetrySettled = null,
	retryBaseDelayMs = 1000,
	retryMaxDelayMs = 16000,
	maxRetries = 5,
	setTimer = defaultSetTimer,
	clearTimer = defaultClearTimer
}) {
	const shouldScheduleRetries =
		autoRetry ?? Boolean(onTransientRetry || getRetrySession || onRetrySettled);

	let currentEpoch = 0;
	/**
	 * @type {{
	 *   userId: string;
	 *   accessToken: string;
	 *   epoch: number;
	 *   forceRefresh: boolean;
	 *   phase: 'syncing' | 'completing';
	 *   promise: Promise<SessionReconciliationResult>;
	 * } | null}
	 */
	let inFlight = null;
	/** @type {{ epoch: number; userId: string; accessToken: string } | null} */
	let lastSynced = null;
	/**
	 * @type {{
	 *   epoch: number;
	 *   userId: string;
	 *   session: any;
	 *   forceRefresh: boolean;
	 *   attempts: number;
	 * } | null}
	 */
	let pendingRetry = null;
	/** @type {any} */
	let retryTimer = null;

	function clearPendingRetryTimer() {
		if (retryTimer !== null) {
			clearTimer(retryTimer);
			retryTimer = null;
		}
	}

	/**
	 * @returns {SessionReconciliationResult}
	 */
	function cancelledResult() {
		return {
			status: 'cancelled',
			synced: false,
			didRedirect: false,
			didRefresh: false,
			target: ''
		};
	}

	/**
	 * @param {{ access_token?: string | null; user?: { id?: string | null } | null } | null | undefined} session
	 * @param {{ forceRefresh?: boolean; _isScheduledRetry?: boolean }} [options]
	 * @returns {Promise<SessionReconciliationResult>}
	 */
	async function reconcile(session, options = {}) {
		const requestedForceRefresh = options?.forceRefresh === true;
		const isScheduledRetry = options?._isScheduledRetry === true;
		const userId = normalizeUserId(session?.user?.id);
		const accessToken =
			typeof session?.access_token === 'string' ? session.access_token.trim() : '';

		if (!userId || !accessToken) {
			return {
				status: 'unauthenticated',
				synced: false,
				didRedirect: false,
				didRefresh: false,
				target: ''
			};
		}

		if (inFlight && inFlight.userId === userId && inFlight.epoch === currentEpoch) {
			const joinedFlight = inFlight;
			if (requestedForceRefresh && joinedFlight.phase === 'syncing') {
				joinedFlight.forceRefresh = true;
			}
			const sharedResult = await joinedFlight.promise;
			if (joinedFlight.epoch !== currentEpoch) {
				return cancelledResult();
			}
			if (joinedFlight.accessToken === accessToken) {
				if (
					requestedForceRefresh &&
					sharedResult.synced &&
					!sharedResult.didRedirect &&
					!sharedResult.didRefresh
				) {
					const epochBeforeFollowup = currentEpoch;
					await refreshPageData();
					if (epochBeforeFollowup !== currentEpoch) {
						return cancelledResult();
					}
					return {
						status: 'refreshed',
						synced: true,
						didRedirect: false,
						didRefresh: true,
						target: ''
					};
				}
				return sharedResult;
			}
		}

		clearPendingRetryTimer();

		const inheritedForceRefresh = Boolean(
			pendingRetry &&
			pendingRetry.epoch === currentEpoch &&
			(!pendingRetry.userId || pendingRetry.userId === userId) &&
			pendingRetry.forceRefresh
		);
		const effectiveForceRefresh = requestedForceRefresh || inheritedForceRefresh;
		const previousAttempts =
			isScheduledRetry &&
			pendingRetry &&
			pendingRetry.epoch === currentEpoch &&
			(!pendingRetry.userId || pendingRetry.userId === userId)
				? pendingRetry.attempts
				: 0;

		if (
			!effectiveForceRefresh &&
			lastSynced &&
			lastSynced.epoch === currentEpoch &&
			lastSynced.userId === userId &&
			lastSynced.accessToken === accessToken &&
			!resolveSafeAuthRedirect(getCurrentUrl(), { isSafeInternalPathImpl }) &&
			!hasMismatch(userId)
		) {
			return {
				status: 'noop',
				synced: true,
				didRedirect: false,
				didRefresh: false,
				target: ''
			};
		}

		const epoch = currentEpoch;
		/**
		 * @type {{
		 *   userId: string;
		 *   accessToken: string;
		 *   epoch: number;
		 *   forceRefresh: boolean;
		 *   phase: 'syncing' | 'completing';
		 *   promise: Promise<SessionReconciliationResult>;
		 * }}
		 */
		const entry = {
			userId,
			accessToken,
			epoch,
			forceRefresh: effectiveForceRefresh,
			phase: 'syncing',
			promise: /** @type {any} */ (null)
		};

		entry.promise = (async () => {
			try {
				/** @type {SessionSyncResult} */
				let syncOutcome;
				try {
					syncOutcome = normalizeSessionSyncResult(await syncSessionCookie(session));
				} catch {
					syncOutcome = { ok: false, outcome: 'transient_error', status: null };
				}

				if (epoch !== currentEpoch) {
					return cancelledResult();
				}

				if (!syncOutcome.ok) {
					if (lastSynced?.userId === userId) {
						lastSynced = null;
					}

					if (syncOutcome.outcome === 'rejected') {
						pendingRetry = null;
						clearPendingRetryTimer();
						return {
							status: 'rejected',
							synced: false,
							didRedirect: false,
							didRefresh: false,
							target: ''
						};
					}

					scheduleRetryRecord({
						epoch,
						userId,
						session,
						forceRefresh: entry.forceRefresh,
						previousAttempts
					});

					return {
						status: 'transient_error',
						synced: false,
						didRedirect: false,
						didRefresh: false,
						target: ''
					};
				}

				pendingRetry = null;
				clearPendingRetryTimer();
				lastSynced = { epoch, userId, accessToken };
				entry.phase = 'completing';
				const redirectTarget = resolveSafeAuthRedirect(getCurrentUrl(), {
					isSafeInternalPathImpl
				});
				if (redirectTarget) {
					await navigateAfterMutation(redirectTarget);
					if (epoch !== currentEpoch) {
						return cancelledResult();
					}
					return {
						status: 'redirected',
						synced: true,
						didRedirect: true,
						didRefresh: false,
						target: redirectTarget
					};
				}

				if (entry.forceRefresh || Boolean(hasMismatch(userId))) {
					await refreshPageData();
					if (epoch !== currentEpoch) {
						return cancelledResult();
					}
					return {
						status: 'refreshed',
						synced: true,
						didRedirect: false,
						didRefresh: true,
						target: ''
					};
				}

				return {
					status: 'noop',
					synced: true,
					didRedirect: false,
					didRefresh: false,
					target: ''
				};
			} finally {
				if (inFlight === entry) {
					inFlight = null;
				}
			}
		})();

		inFlight = entry;
		return entry.promise;
	}

	/**
	 * @param {{
	 *   epoch: number;
	 *   userId: string;
	 *   session: any;
	 *   forceRefresh: boolean;
	 *   previousAttempts: number;
	 * }} params
	 */
	function scheduleRetryRecord({ epoch, userId, session, forceRefresh, previousAttempts }) {
		const nextAttempt = previousAttempts + 1;
		const retryRecord = {
			epoch,
			userId,
			session,
			forceRefresh,
			attempts: nextAttempt
		};
		pendingRetry = retryRecord;

		if (shouldScheduleRetries && maxRetries > 0 && nextAttempt <= maxRetries) {
			const baseDelay = Math.max(0, Number(retryBaseDelayMs) || 0);
			const maxDelay = Math.max(baseDelay, Number(retryMaxDelayMs) || baseDelay);
			const delayMs = Math.min(maxDelay, baseDelay * 2 ** (nextAttempt - 1));
			clearPendingRetryTimer();
			retryTimer = setTimer(() => {
				retryTimer = null;
				if (epoch !== currentEpoch || pendingRetry !== retryRecord) {
					return;
				}
				if (typeof onTransientRetry === 'function') {
					void Promise.resolve(
						onTransientRetry({
							userId,
							session: retryRecord.session,
							attempt: nextAttempt,
							forceRefresh: retryRecord.forceRefresh
						})
					).catch(() => {});
					return;
				}
				void (async () => {
					let nextSession = retryRecord.session;
					if (typeof getRetrySession === 'function') {
						try {
							nextSession = await getRetrySession();
						} catch {
							nextSession = retryRecord.session;
						}
					}
					if (epoch !== currentEpoch) return;
					const retryResult = await reconcile(nextSession, {
						forceRefresh: retryRecord.forceRefresh,
						_isScheduledRetry: true
					});
					if (epoch === currentEpoch && typeof onRetrySettled === 'function') {
						await onRetrySettled(retryResult, nextSession);
					}
				})().catch(() => {});
			}, delayMs);
		}
	}

	return {
		cancel() {
			currentEpoch += 1;
			clearPendingRetryTimer();
			pendingRetry = null;
			inFlight = null;
			lastSynced = null;
		},

		/**
		 * Schedule a transient retry when reading or refreshing the browser session
		 * itself encountered a temporary network or 5xx error.
		 *
		 * @param {{ userId?: string | null; session?: any; forceRefresh?: boolean; isScheduledRetry?: boolean }} [options]
		 */
		scheduleTransientRetry(options = {}) {
			const userId = normalizeUserId(options?.userId);
			const isScheduledRetry = options?.isScheduledRetry === true;
			const inheritedForce = Boolean(
				pendingRetry && pendingRetry.epoch === currentEpoch && pendingRetry.forceRefresh
			);
			const previousAttempts =
				isScheduledRetry && pendingRetry && pendingRetry.epoch === currentEpoch
					? pendingRetry.attempts
					: 0;
			scheduleRetryRecord({
				epoch: currentEpoch,
				userId,
				session: options?.session ?? pendingRetry?.session ?? null,
				forceRefresh: Boolean(options?.forceRefresh) || inheritedForce,
				previousAttempts
			});
		},

		/**
		 * @param {string} [userId]
		 * @returns {boolean}
		 */
		isReconciling(userId) {
			if (!inFlight || inFlight.epoch !== currentEpoch) return false;
			if (!userId) return true;
			return inFlight.userId === normalizeUserId(userId);
		},

		/**
		 * @param {string} [userId]
		 * @returns {boolean}
		 */
		hasPendingRetry(userId) {
			if (retryTimer === null || !pendingRetry || pendingRetry.epoch !== currentEpoch) {
				return false;
			}
			if (!userId || !pendingRetry.userId) return true;
			return pendingRetry.userId === normalizeUserId(userId);
		},

		/**
		 * @param {string} [userId]
		 * @returns {boolean}
		 */
		needsRetry(userId) {
			if (!pendingRetry || pendingRetry.epoch !== currentEpoch) return false;
			if (!userId || !pendingRetry.userId) return true;
			return pendingRetry.userId === normalizeUserId(userId);
		},

		reconcile
	};
}
