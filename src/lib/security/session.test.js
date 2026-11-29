import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeInternalPath } from './navigation.js';
import {
	createSessionReconciler,
	hasServerSessionMismatch,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
} from './sessionReconciliation.js';

/**
 * @template T
 */
function createDeferred() {
	/** @type {(value: T | PromiseLike<T>) => void} */
	let resolve = () => {};
	/** @type {(reason?: any) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test('syncServerSessionRequest posts only access_token, deletes on sign-out, and returns boolean status', async () => {
	/** @type {Array<{ url: any; options: RequestInit | undefined }>} */
	const calls = [];
	const okFetch = async (url, options) => {
		calls.push({ url, options });
		return new Response(JSON.stringify({ ok: true }), { status: 200 });
	};

	const synced = await syncServerSessionRequest(
		/** @type {any} */ ({
			access_token: '  jwt-access-token  ',
			refresh_token: 'secret-refresh-token-must-stay-in-browser'
		}),
		okFetch,
		true
	);
	assert.equal(synced, true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, '/api/auth/session');
	assert.equal(calls[0].options?.method, 'POST');
	assert.equal(calls[0].options?.credentials, 'same-origin');
	const parsedBody = JSON.parse(String(calls[0].options?.body));
	assert.deepEqual(parsedBody, { access_token: 'jwt-access-token' });
	assert.equal('refresh_token' in parsedBody, false);

	const deleted = await syncServerSessionRequest(null, okFetch, true);
	assert.equal(deleted, true);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].options?.method, 'DELETE');
	assert.equal(calls[1].options?.body, undefined);

	const rejected = await syncServerSessionRequest(
		{ access_token: 'expired-token' },
		async () => new Response(JSON.stringify({ ok: false }), { status: 401 }),
		true
	);
	assert.equal(rejected, false);

	const networkFailure = await syncServerSessionRequest(
		{ access_token: 'network-error-token' },
		async () => {
			throw new Error('offline');
		},
		true
	);
	assert.equal(networkFailure, false);

	const serverSideNoop = await syncServerSessionRequest(
		{ access_token: 'ssr-token' },
		okFetch,
		false
	);
	assert.equal(serverSideNoop, false);
	assert.equal(calls.length, 2);
});

test('hasServerSessionMismatch detects SSR and post-expiry client navigation auth mismatches', () => {
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: null,
			layoutUserId: null,
			pageData: { currentUser: null }
		}),
		false
	);

	// SSR hydration without sb_session cookie: layout user is null while browser session has user-1
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: null,
			pageData: {}
		}),
		true
	);

	// Post-1h-cookie-expiry client navigation: layout user still has user-1, but child page load saw null/authRequired
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { authRequired: true }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { currentUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { user: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { groupsNavUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { volunteerNavUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { session_user_id: null }
		}),
		true
	);

	// Fully synchronized server and client session
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: {
				currentUser: { id: 'user-1' },
				volunteerNavUser: { id: 'user-1' },
				authRequired: false
			}
		}),
		false
	);
});

test('resolveSafeAuthRedirect enforces auth=required and isSafeInternalPath redirect guards', () => {
	assert.equal(
		resolveSafeAuthRedirect(
			new URL('https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		'/volunteer/hosted'
	);

	assert.equal(
		resolveSafeAuthRedirect(
			new URL('https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fmy%3Ftab%3Downed%23clubs'),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		'/groups/my?tab=owned#clubs'
	);

	// Ignore returnTo when auth=required is absent
	assert.equal(
		resolveSafeAuthRedirect(new URL('https://3fp.org/volunteer?returnTo=%2Fvolunteer%2Fhosted'), {
			isSafeInternalPathImpl: isSafeInternalPath
		}),
		''
	);

	// Block unsafe external, protocol-relative, backslash, relative, and control-char paths
	for (const unsafeTarget of [
		'https://attacker.example/steal',
		'//attacker.example/steal',
		'/%2fattacker.example/steal',
		'/\\attacker.example',
		'volunteer/hosted',
		'/volunteer/hosted\r\nX-Injected:1',
		''
	]) {
		const url = new URL('https://3fp.org/volunteer?auth=required');
		if (unsafeTarget) {
			url.searchParams.set('returnTo', unsafeTarget);
		}
		assert.equal(resolveSafeAuthRedirect(url, { isSafeInternalPathImpl: isSafeInternalPath }), '');
	}

	// Block self-redirect loops where returnTo itself still carries auth=required
	assert.equal(
		resolveSafeAuthRedirect(
			new URL(
				'https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%3Fauth%3Drequired%26returnTo%3D%2Fvolunteer%2Fhosted'
			),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		''
	);
});

test('createSessionReconciler deduplicates concurrent hydration and auth-change events into a single refresh', async () => {
	const syncGate = createDeferred();
	let syncCalls = 0;
	let refreshCalls = 0;
	/** @type {string[]} */
	const navigatedTargets = [];

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => {
			syncCalls += 1;
			return syncGate.promise;
		},
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async (target) => {
			navigatedTargets.push(target);
		},
		getCurrentUrl: () => new URL('https://3fp.org/volunteer/shifts?shift=42&notice=review_confirm'),
		hasMismatch: () => true
	});

	const session = {
		access_token: 'valid-token',
		user: { id: 'user-42' }
	};

	// Concurrent calls from initSession() and onAuthStateChange('INITIAL_SESSION')
	const hydrationPromise = reconciler.reconcile(session);
	const authEventPromise = reconciler.reconcile(session);
	assert.equal(reconciler.isReconciling('user-42'), true);

	syncGate.resolve(true);
	const [hydrationResult, authEventResult] = await Promise.all([
		hydrationPromise,
		authEventPromise
	]);

	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 1);
	assert.equal(navigatedTargets.length, 0);
	assert.deepEqual(hydrationResult, {
		status: 'refreshed',
		synced: true,
		didRedirect: false,
		didRefresh: true,
		target: ''
	});
	assert.deepEqual(authEventResult, hydrationResult);
	assert.equal(reconciler.isReconciling('user-42'), false);
});

test('createSessionReconciler navigates to safe returnTo on auth=required and blocks unsafe redirects', async () => {
	let refreshCalls = 0;
	/** @type {string[]} */
	const navigatedTargets = [];
	let currentUrl = new URL(
		'https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'
	);

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => true,
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async (target) => {
			navigatedTargets.push(target);
		},
		getCurrentUrl: () => currentUrl,
		hasMismatch: () => true
	});

	const session = {
		access_token: 'valid-token',
		user: { id: 'user-1' }
	};

	const safeRedirectResult = await reconciler.reconcile(session);
	assert.deepEqual(safeRedirectResult, {
		status: 'redirected',
		synced: true,
		didRedirect: true,
		didRefresh: false,
		target: '/volunteer/hosted'
	});
	assert.deepEqual(navigatedTargets, ['/volunteer/hosted']);
	assert.equal(refreshCalls, 0);

	// Unsafe external returnTo must NOT call navigateAfterMutation; falls back to in-place refreshPageData
	currentUrl = new URL('https://3fp.org/groups?auth=required&returnTo=https%3A%2F%2Fevil.example');
	const unsafeRedirectResult = await reconciler.reconcile(session);
	assert.deepEqual(unsafeRedirectResult, {
		status: 'refreshed',
		synced: true,
		didRedirect: false,
		didRefresh: true,
		target: ''
	});
	assert.deepEqual(navigatedTargets, ['/volunteer/hosted']);
	assert.equal(refreshCalls, 1);
});

test('createSessionReconciler skips refresh on matching token refresh, upgrades forceRefresh, handles rejected sessions, and cancels on logout', async () => {
	let syncResponse = true;
	let mismatch = false;
	let syncCalls = 0;
	let refreshCalls = 0;

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => {
			syncCalls += 1;
			return syncResponse;
		},
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/ride/new'),
		hasMismatch: () => mismatch
	});

	const session = {
		access_token: 'token-1',
		user: { id: 'user-1' }
	};

	// 1. First sync with matching server data posts token-1 once; staggered follow-up with same token-1 is a zero-fetch noop
	const noopResult = await reconciler.reconcile(session);
	assert.equal(noopResult.status, 'noop');
	assert.equal(noopResult.synced, true);
	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 0);

	const staggeredSameTokenResult = await reconciler.reconcile(session);
	assert.equal(staggeredSameTokenResult.status, 'noop');
	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 0);

	// Rotated token (TOKEN_REFRESHED) posts new access_token without refreshing synchronized page data
	const rotatedResult = await reconciler.reconcile({
		access_token: 'token-2',
		user: { id: 'user-1' }
	});
	assert.equal(rotatedResult.status, 'noop');
	assert.equal(syncCalls, 2);
	assert.equal(refreshCalls, 0);

	// 2. openLogin joining an in-flight sync with forceRefresh upgrades it to refresh once
	const syncGate = createDeferred();
	const gatedReconciler = createSessionReconciler({
		syncSessionCookie: () => syncGate.promise,
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/ride/new'),
		hasMismatch: () => false
	});
	const passiveCall = gatedReconciler.reconcile(session);
	const openLoginCall = gatedReconciler.reconcile(session, { forceRefresh: true });
	syncGate.resolve(true);
	const [passiveRes, openLoginRes] = await Promise.all([passiveCall, openLoginCall]);
	assert.equal(passiveRes.status, 'refreshed');
	assert.equal(openLoginRes.status, 'refreshed');
	assert.equal(refreshCalls, 1);

	// 3. Rejected token returns status: 'rejected' without refreshing
	syncResponse = false;
	mismatch = true;
	const rejectedResult = await reconciler.reconcile(session);
	assert.deepEqual(rejectedResult, {
		status: 'rejected',
		synced: false,
		didRedirect: false,
		didRefresh: false,
		target: ''
	});
	assert.equal(refreshCalls, 1);

	// 4. Logout cancel() invalidates in-flight reconciliation before it can refresh or redirect
	const slowSyncGate = createDeferred();
	let postLogoutRefreshCalls = 0;
	let postLogoutNavigateCalls = 0;
	const logoutReconciler = createSessionReconciler({
		syncSessionCookie: () => slowSyncGate.promise,
		refreshPageData: async () => {
			postLogoutRefreshCalls += 1;
		},
		navigateAfterMutation: async () => {
			postLogoutNavigateCalls += 1;
		},
		getCurrentUrl: () =>
			new URL('https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'),
		hasMismatch: () => true
	});

	const inFlightBeforeLogout = logoutReconciler.reconcile(session);
	logoutReconciler.cancel();
	slowSyncGate.resolve(true);
	const cancelledResult = await inFlightBeforeLogout;
	assert.deepEqual(cancelledResult, {
		status: 'cancelled',
		synced: false,
		didRedirect: false,
		didRefresh: false,
		target: ''
	});
	assert.equal(postLogoutRefreshCalls, 0);
	assert.equal(postLogoutNavigateCalls, 0);
});
