import { browser } from '$app/env';
import {
	allowServerSessionToken,
	beginServerSessionSignOut,
	createSessionCookieCoordinator,
	createSessionReconciler,
	hasServerSessionMismatch,
	isTransientAuthError,
	onCrossTabSessionSignOut,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
} from './sessionReconciliation.js';

/**
 * Sync the server's authenticated session cookie and return the detailed
 * outcome (`synced`, `rejected`, `transient_error`, or `skipped`).
 *
 * @param {{ access_token?: string | null } | null | undefined} session
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<import('./sessionReconciliation.js').SessionSyncResult>}
 */
export async function syncServerSessionWithStatus(session, fetchImpl = globalThis.fetch) {
	return syncServerSessionRequest(session, fetchImpl, browser);
}

/**
 * Keep the server's authenticated view of the session in sync without
 * exposing the bearer token through document.cookie. The Supabase browser
 * client remains responsible for refresh-token storage and refreshes.
 *
 * @param {{ access_token?: string | null } | null | undefined} session
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<boolean>}
 */
export async function syncServerSession(session, fetchImpl = globalThis.fetch) {
	const result = await syncServerSessionRequest(session, fetchImpl, browser);
	return result.ok;
}

export {
	allowServerSessionToken,
	beginServerSessionSignOut,
	createSessionCookieCoordinator,
	createSessionReconciler,
	hasServerSessionMismatch,
	isTransientAuthError,
	onCrossTabSessionSignOut,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
};
