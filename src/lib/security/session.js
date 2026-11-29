import { browser } from '$app/env';
import {
	createSessionReconciler,
	hasServerSessionMismatch,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
} from './sessionReconciliation.js';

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
	return syncServerSessionRequest(session, fetchImpl, browser);
}

export {
	createSessionReconciler,
	hasServerSessionMismatch,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
};
