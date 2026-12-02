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
 * @param {{ broadcast?: boolean }} [options]
 * @returns {Promise<import('./sessionReconciliation.js').SessionSyncResult>}
 */
export async function syncServerSessionWithStatus(
	session,
	fetchImpl = globalThis.fetch,
	options = undefined
) {
	return syncServerSessionRequest(session, fetchImpl, browser, options);
}

/**
 * Keep the server's authenticated view of the session in sync without
 * exposing the bearer token through document.cookie. The Supabase browser
 * client remains responsible for refresh-token storage and refreshes.
 *
 * @param {{ access_token?: string | null } | null | undefined} session
 * @param {typeof fetch} [fetchImpl]
 * @param {{ broadcast?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function syncServerSession(
	session,
	fetchImpl = globalThis.fetch,
	options = undefined
) {
	const result = await syncServerSessionRequest(session, fetchImpl, browser, options);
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
