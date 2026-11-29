import { isSafeInternalPath } from './navigation.js';

/**
 * @typedef {'noop' | 'refreshed' | 'redirected' | 'rejected' | 'unauthenticated' | 'cancelled'} SessionReconciliationStatus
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
 * Sync the browser's access token (or sign-out state) with `/api/auth/session`
 * without ever transmitting or storing refresh tokens in cookies.
 *
 * @param {{ access_token?: string | null } | null | undefined} session
 * @param {typeof fetch} [fetchImpl]
 * @param {boolean} [isBrowser]
 * @returns {Promise<boolean>}
 */
export async function syncServerSessionRequest(
	session,
	fetchImpl = globalThis.fetch,
	isBrowser = true
) {
	if (!isBrowser || typeof fetchImpl !== 'function') return false;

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
		return Boolean(response?.ok);
	} catch {
		return false;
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
 * Create a single-flight browser-to-server session reconciler that deduplicates
 * concurrent hydration and auth-change events for the same user, validates
 * `auth=required` `returnTo` redirects, and supports logout cancellation.
 *
 * @param {{
 *   syncSessionCookie: (session: any) => Promise<boolean>;
 *   refreshPageData: () => Promise<any>;
 *   navigateAfterMutation: (path: string) => Promise<any>;
 *   getCurrentUrl?: () => UrlLike;
 *   hasMismatch?: (userId: string) => boolean;
 *   isSafeInternalPathImpl?: (value: unknown) => boolean;
 * }} deps
 */
export function createSessionReconciler({
	syncSessionCookie,
	refreshPageData,
	navigateAfterMutation,
	getCurrentUrl = () => null,
	hasMismatch = () => false,
	isSafeInternalPathImpl = isSafeInternalPath
}) {
	let currentEpoch = 0;
	/**
	 * @type {{
	 *   userId: string;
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

	return {
		cancel() {
			currentEpoch += 1;
			inFlight = null;
			lastSynced = null;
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
		 * @param {{ access_token?: string | null; user?: { id?: string | null } | null } | null | undefined} session
		 * @param {{ forceRefresh?: boolean }} [options]
		 * @returns {Promise<SessionReconciliationResult>}
		 */
		async reconcile(session, options = {}) {
			const forceRefresh = options?.forceRefresh === true;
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
				if (forceRefresh && joinedFlight.phase === 'syncing') {
					joinedFlight.forceRefresh = true;
				}
				const sharedResult = await joinedFlight.promise;
				if (
					forceRefresh &&
					joinedFlight.epoch === currentEpoch &&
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

			if (
				!forceRefresh &&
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
			 *   epoch: number;
			 *   forceRefresh: boolean;
			 *   phase: 'syncing' | 'completing';
			 *   promise: Promise<SessionReconciliationResult>;
			 * }}
			 */
			const entry = {
				userId,
				epoch,
				forceRefresh,
				phase: 'syncing',
				promise: /** @type {any} */ (null)
			};

			entry.promise = (async () => {
				try {
					const synced = Boolean(await syncSessionCookie(session));
					if (epoch !== currentEpoch) {
						return cancelledResult();
					}
					if (!synced) {
						if (lastSynced?.userId === userId) {
							lastSynced = null;
						}
						return {
							status: 'rejected',
							synced: false,
							didRedirect: false,
							didRefresh: false,
							target: ''
						};
					}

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
	};
}
