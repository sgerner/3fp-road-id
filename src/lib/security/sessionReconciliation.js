import { isSafeInternalPath } from './navigation.js';
import {
	LOGOUT_DIGEST_PROTOCOL,
	MAX_LOGOUT_BODY_BYTES,
	MAX_LOGOUT_REVOKED_TOKENS,
	normalizeAccessToken
} from './accessToken.js';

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
const SESSION_SYNC_LOCK_NAME = '3fp-auth-session-cookie';
const SESSION_SYNC_CHANNEL_NAME = '3fp-auth-session-sync';
const MAX_REVOKED_TOKENS = 64;

/** @param {string[]} tokens @param {boolean} conditional */
async function createLogoutRequestBody(tokens, conditional) {
	const body = {
		access_tokens: tokens,
		...(conditional ? { only_if_access_tokens: tokens } : {})
	};
	const json = JSON.stringify(body);
	const encoder = new TextEncoder();
	if (encoder.encode(json).byteLength <= MAX_LOGOUT_BODY_BYTES) {
		return { json, usesDigests: false };
	}

	// Keep logout atomic even when many large JWTs exceed the request limit.
	// The server uses the same SHA-256 digests for its in-flight POST guard.
	if (!globalThis.crypto?.subtle) throw new Error('Secure token hashing is unavailable');
	/** @type {string[]} */
	const validTokens = [];
	for (const candidate of tokens) {
		const token = normalizeAccessToken(candidate);
		if (token) validTokens.push(token);
		if (validTokens.length === MAX_LOGOUT_REVOKED_TOKENS) break;
	}
	const digests = await Promise.all(
		validTokens.map(async (token) => {
			const hash = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(token));
			return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join(
				''
			);
		})
	);
	return {
		json: JSON.stringify({
			digest_protocol: LOGOUT_DIGEST_PROTOCOL,
			// An older server treats this as a conditional no-op.
			only_if_access_tokens: [],
			access_token_digests: digests,
			...(conditional ? { only_if_access_token_digests: digests } : {})
		}),
		usesDigests: true
	};
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeUserId(value) {
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} rawValue
 * @returns {string}
 */
function extractStoredAccessToken(rawValue) {
	if (typeof rawValue !== 'string' || !rawValue) return '';
	try {
		const parsed = JSON.parse(rawValue);
		const token =
			typeof parsed?.access_token === 'string'
				? parsed.access_token
				: typeof parsed?.currentSession?.access_token === 'string'
					? parsed.currentSession.access_token
					: typeof parsed?.session?.access_token === 'string'
						? parsed.session.access_token
						: '';
		return token.trim();
	} catch {
		return '';
	}
}

/**
 * @param {Storage | null | undefined} storage
 * @returns {string[]}
 */
function readSupabaseTokensFromStorage(storage) {
	if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
		return [];
	}
	/** @type {string[]} */
	const tokens = [];
	try {
		for (let idx = 0; idx < storage.length; idx += 1) {
			const key = storage.key(idx);
			if (!key || !key.startsWith('sb-') || !key.endsWith('-auth-token')) continue;
			const token = extractStoredAccessToken(storage.getItem(key));
			if (token) tokens.push(token);
		}
	} catch {
		// Ignore restricted storage errors
	}
	return tokens;
}

/**
 * Create a coordinator that serializes `/api/auth/session` `POST` and `DELETE`
 * mutations within a tab and across same-origin browser tabs so an in-flight
 * `POST` can never finish after logout's `DELETE` and re-establish `sb_session`.
 *
 * @param {{
 *   lockName?: string;
 *   channelName?: string;
 *   locks?: { request?: (name: string, options: { mode: 'exclusive' }, callback: () => Promise<any>) => Promise<any> } | null;
 *   BroadcastChannelImpl?: typeof BroadcastChannel | null;
 *   windowObj?: (Window & typeof globalThis) | null;
 * }} [options]
 */
export function createSessionCookieCoordinator({
	lockName = SESSION_SYNC_LOCK_NAME,
	channelName = SESSION_SYNC_CHANNEL_NAME,
	locks = undefined,
	BroadcastChannelImpl = undefined,
	windowObj = undefined
} = {}) {
	let logoutEpoch = 0;
	/** @type {Promise<void>} */
	let inProcessChain = Promise.resolve();
	let pendingDeletes = 0;
	/** @type {Map<string, number>} */
	const activePostTokenCounts = new Map();
	/** @type {Set<string>} */
	const revokedTokens = new Set();
	/** @type {Set<() => void>} */
	const remoteSignOutListeners = new Set();
	let lastSeenAccessToken = '';
	let latestAllowedAccessToken = '';
	let allowedTokenRevision = 0;
	let hasBroadcastSignOutInCycle = false;

	/** @type {BroadcastChannel | null} */
	let broadcastChannel = null;
	let listenersInitialized = false;

	function resolveWindow() {
		if (windowObj !== undefined) return windowObj;
		return typeof window !== 'undefined' ? window : null;
	}

	function resolveLocks(isBrowser) {
		if (!isBrowser) return null;
		if (locks !== undefined) return locks;
		const win = resolveWindow();
		if (!win) return null;
		return /** @type {any} */ (globalThis.navigator)?.locks ?? null;
	}

	/**
	 * @param {string} token
	 */
	function recordRevokedToken(token) {
		const trimmed = typeof token === 'string' ? token.trim() : '';
		if (!trimmed) return;
		revokedTokens.delete(trimmed);
		revokedTokens.add(trimmed);
		while (revokedTokens.size > MAX_REVOKED_TOKENS) {
			const oldest = revokedTokens.values().next().value;
			if (oldest === undefined) break;
			revokedTokens.delete(oldest);
		}
	}

	/**
	 * @param {string[]} tokens
	 */
	function applyRemoteSignOut(tokens) {
		const newerSessionRemainsAllowed = Boolean(
			tokens.length > 0 && latestAllowedAccessToken && !tokens.includes(latestAllowedAccessToken)
		);
		logoutEpoch += 1;
		hasBroadcastSignOutInCycle = true;
		for (const token of tokens) {
			recordRevokedToken(token);
		}
		for (const token of activePostTokenCounts.keys()) {
			if (!newerSessionRemainsAllowed || token !== latestAllowedAccessToken) {
				recordRevokedToken(token);
			}
		}
		if (!tokens.length || tokens.includes(latestAllowedAccessToken)) {
			latestAllowedAccessToken = '';
			allowedTokenRevision += 1;
		}
		if (newerSessionRemainsAllowed) {
			return;
		}
		for (const listener of remoteSignOutListeners) {
			try {
				listener();
			} catch {
				// Ignore listener errors
			}
		}
	}

	function ensureCrossTabListeners() {
		if (listenersInitialized) return;
		const win = resolveWindow();
		const ChannelCtor =
			BroadcastChannelImpl !== undefined
				? BroadcastChannelImpl
				: win && typeof globalThis.BroadcastChannel === 'function'
					? globalThis.BroadcastChannel
					: null;
		if (!win && !ChannelCtor) return;
		listenersInitialized = true;

		if (ChannelCtor && channelName) {
			try {
				const channel = new ChannelCtor(channelName);
				channel.addEventListener('message', (event) => {
					const data = event?.data;
					if (!data) return;
					if (data.type === 'signout') {
						const incomingTokens = Array.isArray(data.tokens) ? data.tokens : [];
						applyRemoteSignOut(incomingTokens);
					} else if (data.type === 'session-allowed') {
						acceptAllowedToken(data.accessToken);
					}
				});
				broadcastChannel = channel;
			} catch {
				broadcastChannel = null;
			}
		}

		if (win && typeof win.addEventListener === 'function') {
			win.addEventListener('storage', (event) => {
				const key = event?.key;
				if (!key || !key.startsWith('sb-') || !key.endsWith('-auth-token')) return;
				if (event.oldValue && !event.newValue) {
					const oldToken = extractStoredAccessToken(event.oldValue);
					applyRemoteSignOut(oldToken ? [oldToken] : []);
				} else if (event.newValue) {
					acceptAllowedToken(extractStoredAccessToken(event.newValue));
				}
			});
		}
	}

	/**
	 * @param {string[]} tokens
	 */
	function broadcastSignOut(tokens) {
		if (hasBroadcastSignOutInCycle) return;
		hasBroadcastSignOutInCycle = true;
		ensureCrossTabListeners();
		if (!broadcastChannel) return;
		try {
			broadcastChannel.postMessage({ type: 'signout', tokens });
		} catch {
			// Ignore broadcast errors
		}
	}

	/**
	 * @param {string | null | undefined} accessToken
	 */
	function acceptAllowedToken(accessToken) {
		const trimmed = typeof accessToken === 'string' ? accessToken.trim() : '';
		if (!trimmed) return;
		revokedTokens.delete(trimmed);
		latestAllowedAccessToken = trimmed;
		allowedTokenRevision += 1;
		hasBroadcastSignOutInCycle = false;
	}

	function broadcastAllowedToken(accessToken) {
		ensureCrossTabListeners();
		if (!broadcastChannel) return;
		try {
			broadcastChannel.postMessage({ type: 'session-allowed', accessToken });
		} catch {
			// Ignore broadcast errors
		}
	}

	/**
	 * @template T
	 * @param {boolean} isBrowser
	 * @param {() => Promise<T>} task
	 * @returns {Promise<T>}
	 */
	function runExclusive(isBrowser, task) {
		const runStep = () => {
			const activeLocks = resolveLocks(isBrowser);
			if (activeLocks && typeof activeLocks.request === 'function') {
				return activeLocks.request(lockName, { mode: 'exclusive' }, () => task());
			}
			return task();
		};
		const resultPromise = inProcessChain.then(runStep, runStep);
		inProcessChain = resultPromise.then(
			() => undefined,
			() => undefined
		);
		return resultPromise;
	}

	/**
	 * @param {string | null | undefined} [explicitAccessToken]
	 * @param {{ revokeStoredTokens?: boolean; broadcast?: boolean }} [signOutOptions]
	 * @returns {string[]}
	 */
	function beginSignOut(
		explicitAccessToken = '',
		{ revokeStoredTokens = true, broadcast = true } = {}
	) {
		logoutEpoch += 1;
		/** @type {Set<string>} */
		const collected = new Set();
		const explicitTrimmed =
			typeof explicitAccessToken === 'string' ? explicitAccessToken.trim() : '';
		if (explicitTrimmed) {
			collected.add(explicitTrimmed);
		}
		for (const activeToken of activePostTokenCounts.keys()) {
			collected.add(activeToken);
		}
		if (lastSeenAccessToken) {
			collected.add(lastSeenAccessToken);
		}
		if (revokeStoredTokens) {
			const win = resolveWindow();
			for (const storedToken of readSupabaseTokensFromStorage(win?.localStorage)) {
				collected.add(storedToken);
			}
		}
		const tokenList = Array.from(collected);
		for (const token of tokenList) {
			recordRevokedToken(token);
		}
		if (!latestAllowedAccessToken || collected.has(latestAllowedAccessToken)) {
			latestAllowedAccessToken = '';
			allowedTokenRevision += 1;
		}
		if (broadcast) {
			broadcastSignOut(tokenList);
		}
		return tokenList;
	}

	/**
	 * @param {string | null | undefined} accessToken
	 */
	function allowToken(accessToken) {
		const trimmed = typeof accessToken === 'string' ? accessToken.trim() : '';
		if (!trimmed) return;
		acceptAllowedToken(trimmed);
		broadcastAllowedToken(trimmed);
	}

	/**
	 * @param {() => void} listener
	 * @returns {() => void}
	 */
	function onRemoteSignOut(listener) {
		ensureCrossTabListeners();
		remoteSignOutListeners.add(listener);
		return () => {
			remoteSignOutListeners.delete(listener);
		};
	}

	/**
	 * @param {{ access_token?: string | null } | null | undefined} session
	 * @param {typeof fetch} [fetchImpl]
	 * @param {boolean} [isBrowser]
	 * @param {{ broadcast?: boolean }} [syncOptions]
	 * @returns {Promise<SessionSyncResult>}
	 */
	async function sync(
		session,
		fetchImpl = globalThis.fetch,
		isBrowser = true,
		syncOptions = undefined
	) {
		if (!isBrowser || typeof fetchImpl !== 'function') {
			return { ok: false, outcome: 'skipped', status: null };
		}

		ensureCrossTabListeners();

		const accessToken =
			typeof session?.access_token === 'string' ? session.access_token.trim() : '';

		if (!accessToken) {
			const conditionalDelete = syncOptions?.broadcast === false;
			const revokedAccessTokens = beginSignOut('', {
				revokeStoredTokens: false,
				broadcast: syncOptions?.broadcast !== false
			});
			const allowedRevisionAtDelete = allowedTokenRevision;
			pendingDeletes += 1;
			try {
				return await runExclusive(isBrowser, async () => {
					try {
						const getReplacementToken = () =>
							conditionalDelete &&
							allowedTokenRevision > allowedRevisionAtDelete &&
							latestAllowedAccessToken &&
							!revokedTokens.has(latestAllowedAccessToken)
								? latestAllowedAccessToken
								: '';
						let replacementToken = getReplacementToken();
						let deleteBody = { json: '', usesDigests: false };
						if (!replacementToken) {
							deleteBody = await createLogoutRequestBody(revokedAccessTokens, conditionalDelete);
							replacementToken = getReplacementToken();
						}
						if (replacementToken) {
							const response = await fetchImpl('/api/auth/session', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								credentials: 'same-origin',
								body: JSON.stringify({ access_token: replacementToken })
							});
							const status = typeof response?.status === 'number' ? response.status : null;
							return response?.ok
								? { ok: true, outcome: 'synced', status: status ?? 200 }
								: { ok: false, outcome: 'transient_error', status };
						}
						const response = await fetchImpl('/api/auth/session', {
							method: 'DELETE',
							credentials: 'same-origin',
							headers: { 'Content-Type': 'application/json' },
							body: deleteBody.json
						});
						const status = typeof response?.status === 'number' ? response.status : null;
						if (
							deleteBody.usesDigests &&
							response?.headers?.get('x-3fp-logout-digests') !== LOGOUT_DIGEST_PROTOCOL
						) {
							return { ok: false, outcome: 'transient_error', status };
						}
						if (response?.ok) {
							return {
								ok: true,
								outcome: 'synced',
								status: status ?? 200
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
				});
			} finally {
				pendingDeletes = Math.max(0, pendingDeletes - 1);
			}
		}

		if (revokedTokens.has(accessToken)) {
			return { ok: false, outcome: 'skipped', status: null };
		}

		const enqueuedEpoch = logoutEpoch;
		const allowedRevisionAtEnqueue = allowedTokenRevision;
		lastSeenAccessToken = accessToken;
		hasBroadcastSignOutInCycle = false;
		activePostTokenCounts.set(accessToken, (activePostTokenCounts.get(accessToken) ?? 0) + 1);

		try {
			return await runExclusive(isBrowser, async () => {
				if (enqueuedEpoch !== logoutEpoch || revokedTokens.has(accessToken)) {
					return { ok: false, outcome: 'skipped', status: null };
				}
				try {
					const response = await fetchImpl('/api/auth/session', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'same-origin',
						body: JSON.stringify({ access_token: accessToken })
					});
					const status = typeof response?.status === 'number' ? response.status : null;
					if (enqueuedEpoch !== logoutEpoch || revokedTokens.has(accessToken)) {
						if (response?.ok && pendingDeletes === 0 && !resolveLocks(isBrowser)) {
							const replacementToken =
								allowedTokenRevision > allowedRevisionAtEnqueue &&
								latestAllowedAccessToken &&
								!revokedTokens.has(latestAllowedAccessToken)
									? latestAllowedAccessToken
									: '';
							if (replacementToken) {
								await fetchImpl('/api/auth/session', {
									method: 'POST',
									headers: { 'Content-Type': 'application/json' },
									credentials: 'same-origin',
									body: JSON.stringify({ access_token: replacementToken })
								}).catch(() => {});
							} else {
								await fetchImpl('/api/auth/session', {
									method: 'DELETE',
									headers: { 'Content-Type': 'application/json' },
									credentials: 'same-origin',
									body: JSON.stringify({ only_if_access_token: accessToken })
								}).catch(() => {});
							}
						}
						return { ok: false, outcome: 'skipped', status };
					}
					if (response?.ok) {
						return {
							ok: true,
							outcome: 'synced',
							status: status ?? 200
						};
					}
					if (status === 401 || status === 403) {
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
					if (enqueuedEpoch !== logoutEpoch || revokedTokens.has(accessToken)) {
						return { ok: false, outcome: 'skipped', status: null };
					}
					return {
						ok: false,
						outcome: 'transient_error',
						status: null
					};
				}
			});
		} finally {
			const remaining = (activePostTokenCounts.get(accessToken) ?? 1) - 1;
			if (remaining <= 0) {
				activePostTokenCounts.delete(accessToken);
			} else {
				activePostTokenCounts.set(accessToken, remaining);
			}
		}
	}

	function close() {
		remoteSignOutListeners.clear();
		if (broadcastChannel) {
			try {
				broadcastChannel.close();
			} catch {
				// Ignore close errors
			}
			broadcastChannel = null;
		}
	}

	if (resolveWindow()) {
		ensureCrossTabListeners();
	}

	return {
		sync,
		beginSignOut,
		allowToken,
		onRemoteSignOut,
		close
	};
}

const defaultSessionCookieCoordinator = createSessionCookieCoordinator();

/**
 * Mark an impending sign-out so any in-flight or queued `POST /api/auth/session`
 * calls (in this tab or sibling same-origin tabs) are superseded and serialized
 * before `DELETE /api/auth/session` clears `sb_session`.
 *
 * @param {string | null | undefined} [accessToken]
 * @param {{ revokeStoredTokens?: boolean; broadcast?: boolean }} [options]
 */
export function beginServerSessionSignOut(accessToken = '', options = undefined) {
	defaultSessionCookieCoordinator.beginSignOut(accessToken, {
		revokeStoredTokens: options?.revokeStoredTokens !== false,
		broadcast: options?.broadcast !== false
	});
}

/**
 * Re-authorize an access token when a fresh `SIGNED_IN` or `TOKEN_REFRESHED`
 * session is established.
 *
 * @param {string | null | undefined} accessToken
 */
export function allowServerSessionToken(accessToken) {
	defaultSessionCookieCoordinator.allowToken(accessToken);
}

/**
 * Subscribe to cross-tab sign-out broadcasts initiated by sibling tabs.
 *
 * @param {() => void} listener
 * @returns {() => void}
 */
export function onCrossTabSessionSignOut(listener) {
	return defaultSessionCookieCoordinator.onRemoteSignOut(listener);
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
 * @param {{ broadcast?: boolean }} [options]
 * @returns {Promise<SessionSyncResult>}
 */
export async function syncServerSessionRequest(
	session,
	fetchImpl = globalThis.fetch,
	isBrowser = true,
	options = undefined
) {
	return defaultSessionCookieCoordinator.sync(session, fetchImpl, isBrowser, options);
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

					if (syncOutcome.outcome === 'skipped') {
						return cancelledResult();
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
