import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRawSnippet } from 'svelte';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const mockPageState = {
	url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/social'),
	params: { slug: 'tempe-bicycle-action-group' },
	data: {}
};
/** @type {any} */ (globalThis).__SOCIAL_GUARDS_MOCK_PAGE__ = mockPageState;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const SUPABASE_SERVICE_ROLE_KEY = "service-role-key"; export const SOCIAL_TOKEN_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"; export const META_APP_ID = "meta-app-id"; export const META_APP_SECRET = "meta-app-secret"; export const META_INSTAGRAM_APP_ID = "ig-app-id"; export const META_INSTAGRAM_APP_SECRET = "ig-app-secret"; export const META_GRAPH_API_VERSION = "v25.0"; export const META_OAUTH_VERSION = "v21.0";'
			};
		}
		if (specifier === '$app/state') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const page = globalThis.__SOCIAL_GUARDS_MOCK_PAGE__;'
			};
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = true; export const building = false;'
			};
		}
		if (specifier === '$app/navigation') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const goto = async () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {};'
			};
		}
		if (specifier === '$app/forms') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const enhance = () => ({ destroy() {} });'
			};
		}
		if (specifier.startsWith('$env/')) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {}; export default {};'
			};
		}
		if (specifier.startsWith('#lib/') || specifier.startsWith('$lib/')) {
			const rel = specifier.slice(5);
			const baseCandidate = path.resolve('src/lib', rel);
			if (path.extname(rel) && fs.existsSync(baseCandidate)) {
				return {
					shortCircuit: true,
					url: pathToFileURL(baseCandidate).href
				};
			}
			for (const ext of ['.js', '.ts', '.svelte']) {
				const candidate = path.resolve('src/lib', `${rel}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						shortCircuit: true,
						url: pathToFileURL(candidate).href
					};
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const repoRoot = process.cwd();

const legacySocialServer = await import('../../routes/groups/[slug]/social/+server.js');
const manageSocialServer = await import('../../routes/groups/[slug]/manage/social/+page.server.js');
const manageLayoutServer = await import('../../routes/groups/[slug]/manage/+layout.server.js');
const socialDashboardRoute = await import('../../routes/api/groups/[slug]/social/+server.js');
const socialCallbackRoute = await import('../../routes/api/groups/social/callback/+server.js');
const { requireGroupSocialManager } = await import('./social/permissions.js');
const { applyGroupViewerOverlay } = await import('./groupSnapshots.js');

const SAMPLE_GROUP = {
	id: 'group-tbag-1',
	slug: 'tempe-bicycle-action-group',
	name: 'Tempe Bicycle Action Group',
	city: 'Tempe',
	state_region: 'AZ',
	country: 'USA',
	description: ''
};

/**
 * @param {any} payload
 * @param {number} [status]
 * @param {Record<string, string>} [extraHeaders]
 */
function jsonResponse(payload, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'content-type': 'application/json',
			...extraHeaders
		}
	});
}

function notFoundObjectResponse() {
	return jsonResponse(
		{
			code: 'PGRST116',
			details: 'The result contains 0 rows',
			hint: null,
			message: 'JSON object requested, multiple (or no) rows returned'
		},
		406
	);
}

/**
 * @param {string | null} [jwt]
 */
function createCookies(jwt = 'valid-jwt') {
	return {
		get(/** @type {string} */ name) {
			if (!jwt) return null;
			return name === 'sb_session' ? JSON.stringify({ access_token: jwt }) : null;
		}
	};
}

test('legacy /groups/[slug]/social page files are removed and +server.js redirects preserving query params', () => {
	assert.equal(
		fs.existsSync(path.join(repoRoot, 'src/routes/groups/[slug]/social/+page.svelte')),
		false,
		'legacy social/+page.svelte must be deleted'
	);
	assert.equal(
		fs.existsSync(path.join(repoRoot, 'src/routes/groups/[slug]/social/+page.server.js')),
		false,
		'legacy social/+page.server.js must be deleted'
	);

	for (const [
		method,
		handler,
		expectedStatus
	] of /** @type {Array<[string, Function, number]>} */ ([
		['GET', legacySocialServer.GET, 308],
		['POST', legacySocialServer.POST, 303],
		['PUT', legacySocialServer.PUT, 307],
		['PATCH', legacySocialServer.PATCH, 307],
		['DELETE', legacySocialServer.DELETE, 307]
	])) {
		assert.throws(
			() =>
				handler({
					params: { slug: 'tempe-bicycle-action-group' },
					url: new URL(
						'https://3fp.org/groups/tempe-bicycle-action-group/social?social=connected&social_provider=facebook'
					)
				}),
			(/** @type {any} */ redirected) => {
				assert.equal(redirected?.status, expectedStatus, `expected ${expectedStatus} on ${method}`);
				assert.equal(
					redirected?.location,
					'/groups/tempe-bicycle-action-group/manage/social?social=connected&social_provider=facebook'
				);
				return true;
			}
		);
	}
});

test('manage/social/+page.server.js owns the social loader and gates can_manage_social on claimed groups', async (t) => {
	let isClaimed = true;
	let isPlatformAdmin = true;
	/** @type {Array<{ user_id: string, role: string }>} */
	let memberRows = [];

	t.mock.method(globalThis, 'fetch', async (/** @type {any} */ input, /** @type {any} */ init) => {
		const reqUrl = new URL(typeof input === 'string' ? input : input.url);
		const method = (init?.method || 'GET').toUpperCase();
		const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
		const expectsSingle = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonResponse({ id: 'user-test-1', email: 'test@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return expectsSingle
				? jsonResponse({ admin: isPlatformAdmin })
				: jsonResponse([{ admin: isPlatformAdmin }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, {
					status: 200,
					headers: { 'content-range': isClaimed ? '0-0/1' : '*/0' }
				});
			}
			return jsonResponse(memberRows);
		}
		throw new Error(
			`Unexpected global fetch in manage/social loader test: ${method} ${reqUrl.href}`
		);
	});

	const localApiFetch = async (/** @type {any} */ input) => {
		const reqUrl = new URL(typeof input === 'string' ? input : input.url, 'https://3fp.org');
		if (reqUrl.pathname === '/api/v1/groups') {
			return jsonResponse({ data: SAMPLE_GROUP });
		}
		if (reqUrl.pathname === '/api/v1/group-members') {
			if (reqUrl.searchParams.get('role') === 'eq.owner') {
				return jsonResponse({ data: isClaimed ? [{ user_id: 'owner-1' }] : [] });
			}
			return jsonResponse({ data: memberRows });
		}
		throw new Error(`Unexpected internal API fetch: ${reqUrl.href}`);
	};

	// Claimed group + platform admin (not in group_members) -> can_manage_social: true
	const claimedAdminData = await manageSocialServer.load(
		/** @type {any} */ ({
			params: { slug: SAMPLE_GROUP.slug },
			cookies: createCookies('admin-jwt'),
			fetch: localApiFetch
		})
	);
	assert.equal(claimedAdminData.is_claimed, true);
	assert.equal(claimedAdminData.is_admin, true);
	assert.equal(claimedAdminData.can_manage_social, true);

	// Unclaimed group + platform admin -> can_manage_social: false
	isClaimed = false;
	const unclaimedAdminData = await manageSocialServer.load(
		/** @type {any} */ ({
			params: { slug: SAMPLE_GROUP.slug },
			cookies: createCookies('admin-jwt'),
			fetch: localApiFetch
		})
	);
	assert.equal(unclaimedAdminData.is_claimed, false);
	assert.equal(unclaimedAdminData.can_manage_social, false);

	// Claimed group + role='admin' group member -> can_manage_social: true
	isClaimed = true;
	isPlatformAdmin = false;
	memberRows = [{ user_id: 'user-test-1', role: 'admin' }];
	const claimedGroupAdminData = await manageSocialServer.load(
		/** @type {any} */ ({
			params: { slug: SAMPLE_GROUP.slug },
			cookies: createCookies('group-admin-jwt'),
			fetch: localApiFetch
		})
	);
	assert.equal(claimedGroupAdminData.is_claimed, true);
	assert.equal(claimedGroupAdminData.is_admin, false);
	assert.equal(claimedGroupAdminData.is_social_manager, true);
	assert.equal(claimedGroupAdminData.can_manage_social, true);
});

test('manage/+layout.server.js allows claimed role="admin" social managers onto /manage/social while protecting owner-only routes', async (t) => {
	let isClaimed = true;
	let isPlatformAdmin = false;
	/** @type {Array<{ role: string }>} */
	let viewerRoles = [{ role: 'admin' }];

	t.mock.method(globalThis, 'fetch', async (/** @type {any} */ input, /** @type {any} */ init) => {
		const reqUrl = new URL(typeof input === 'string' ? input : input.url);
		const method = (init?.method || 'GET').toUpperCase();
		const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
		const expectsSingle = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonResponse({ id: 'social-admin-1', email: 'social-admin@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			return expectsSingle ? jsonResponse(SAMPLE_GROUP) : jsonResponse([SAMPLE_GROUP]);
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return expectsSingle
				? jsonResponse({ admin: isPlatformAdmin })
				: jsonResponse([{ admin: isPlatformAdmin }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, {
					status: 200,
					headers: { 'content-range': isClaimed ? '0-0/1' : '*/0' }
				});
			}
			return jsonResponse(viewerRoles);
		}
		if (reqUrl.pathname === '/rest/v1/group_assets') {
			return new Response(null, { status: 200, headers: { 'content-range': '0-0/2' } });
		}
		if (
			reqUrl.pathname === '/rest/v1/event_host_sponsorships' ||
			reqUrl.pathname === '/rest/v1/event_sponsorship_requests'
		) {
			return jsonResponse([]);
		}
		throw new Error(`Unexpected fetch in manage/+layout.server.js test: ${method} ${reqUrl.href}`);
	});

	// 1. Signed-out visitor redirects to sign-in
	await assert.rejects(
		() =>
			manageLayoutServer.load(
				/** @type {any} */ ({
					params: { slug: SAMPLE_GROUP.slug },
					cookies: createCookies(null),
					url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/social')
				})
			),
		(/** @type {any} */ redirected) => {
			assert.equal(redirected?.status, 303);
			assert.equal(
				redirected?.location,
				'/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fgroups%2Ftempe-bicycle-action-group%2Fmanage%2Fsocial'
			);
			return true;
		}
	);

	// 2. Claimed role='admin' member loads /manage/social (including OAuth callback query) and /manage without ?auth=forbidden
	const socialLoadResult = await manageLayoutServer.load(
		/** @type {any} */ ({
			params: { slug: SAMPLE_GROUP.slug },
			cookies: createCookies('social-admin-jwt'),
			url: new URL(
				'https://3fp.org/groups/tempe-bicycle-action-group/manage/social?social=connected&social_provider=instagram'
			)
		})
	);
	assert.equal(socialLoadResult.is_claimed, true);
	assert.equal(socialLoadResult.is_owner, false);
	assert.equal(socialLoadResult.is_group_admin, true);
	assert.equal(socialLoadResult.is_social_manager, true);
	assert.equal(socialLoadResult.can_edit, false);
	assert.equal(socialLoadResult.can_manage_group, true);
	assert.equal(socialLoadResult.can_manage_social, true);

	const overviewLoadResult = await manageLayoutServer.load(
		/** @type {any} */ ({
			params: { slug: SAMPLE_GROUP.slug },
			cookies: createCookies('social-admin-jwt'),
			url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage')
		})
	);
	assert.equal(overviewLoadResult.can_edit, false);
	assert.equal(overviewLoadResult.can_manage_group, true);

	// 3. Owner-only routes redirect non-owner role='admin' members to ?auth=forbidden
	for (const ownerSubroute of [
		'/presence',
		'/edit',
		'/site',
		'/assets',
		'/news',
		'/membership/unsubscribe-owner-payments'
	]) {
		await assert.rejects(
			() =>
				manageLayoutServer.load(
					/** @type {any} */ ({
						params: { slug: SAMPLE_GROUP.slug },
						cookies: createCookies('social-admin-jwt'),
						url: new URL(`https://3fp.org/groups/tempe-bicycle-action-group/manage${ownerSubroute}`)
					})
				),
			(/** @type {any} */ redirected) => {
				assert.equal(redirected?.status, 303, `expected 303 on ${ownerSubroute}`);
				assert.equal(redirected?.location, '/groups/tempe-bicycle-action-group?auth=forbidden');
				return true;
			}
		);
	}

	// 4. Unclaimed group blocks non-owner role='admin' member
	isClaimed = false;
	await assert.rejects(
		() =>
			manageLayoutServer.load(
				/** @type {any} */ ({
					params: { slug: SAMPLE_GROUP.slug },
					cookies: createCookies('social-admin-jwt'),
					url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/social')
				})
			),
		(/** @type {any} */ redirected) => {
			assert.equal(redirected?.status, 303);
			assert.equal(redirected?.location, '/groups/tempe-bicycle-action-group?auth=forbidden');
			return true;
		}
	);

	// 5. Non-member signed-in user is rejected with ?auth=forbidden
	isClaimed = true;
	viewerRoles = [];
	await assert.rejects(
		() =>
			manageLayoutServer.load(
				/** @type {any} */ ({
					params: { slug: SAMPLE_GROUP.slug },
					cookies: createCookies('outsider-jwt'),
					url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/social')
				})
			),
		(/** @type {any} */ redirected) => {
			assert.equal(redirected?.status, 303);
			assert.equal(redirected?.location, '/groups/tempe-bicycle-action-group?auth=forbidden');
			return true;
		}
	);
});

test('platform admins outside group_members pass social permissions, /api/groups/[slug]/social, and Meta OAuth callback on claimed groups while unclaimed groups stay 403', async (t) => {
	let isClaimed = true;
	const upsertedAccounts = [];

	t.mock.method(globalThis, 'fetch', async (/** @type {any} */ input, /** @type {any} */ init) => {
		const reqUrl = new URL(typeof input === 'string' ? input : input.url);
		const method = (init?.method || 'GET').toUpperCase();
		const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
		const expectsSingle = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);

		if (reqUrl.hostname === 'graph.facebook.com') {
			if (reqUrl.pathname.endsWith('/oauth/access_token')) {
				return jsonResponse({ access_token: 'meta-long-token', expires_in: 5184000 });
			}
			if (reqUrl.pathname.endsWith('/me/accounts')) {
				return jsonResponse({
					data: [
						{
							id: 'fb-page-99',
							name: 'TBAG Official Page',
							access_token: 'fb-page-access-token'
						}
					]
				});
			}
			if (reqUrl.pathname.endsWith('/me')) {
				return jsonResponse({ id: 'meta-user-77', name: 'Platform Admin' });
			}
			if (reqUrl.pathname.endsWith('/fb-page-99')) {
				return jsonResponse({
					id: 'fb-page-99',
					name: 'TBAG Official Page',
					username: 'tbagaz',
					access_token: 'fb-page-access-token'
				});
			}
		}

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonResponse({ id: 'platform-admin-1', email: 'admin@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return expectsSingle ? jsonResponse({ admin: true }) : jsonResponse([{ admin: true }]);
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			return expectsSingle ? jsonResponse(SAMPLE_GROUP) : jsonResponse([SAMPLE_GROUP]);
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, {
					status: 200,
					headers: { 'content-range': isClaimed ? '0-0/1' : '*/0' }
				});
			}
			// Platform admin has NO group_members row!
			return jsonResponse([]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_accounts') {
			if (method === 'POST') {
				const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
				const record = Array.isArray(body) ? body[0] : body;
				upsertedAccounts.push(record);
				return expectsSingle ? jsonResponse(record, 201) : jsonResponse([record], 201);
			}
			return jsonResponse([]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_oauth_pending_connections') {
			return jsonResponse([]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			return jsonResponse([]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_comments') {
			return new Response(JSON.stringify([]), {
				status: 200,
				headers: { 'content-type': 'application/json', 'content-range': '*/0' }
			});
		}
		if (reqUrl.pathname === '/rest/v1/group_social_oauth_states') {
			if (method === 'DELETE' || method === 'GET' || method === 'PATCH') {
				const stateRow = {
					id: 'state-row-1',
					state_token: 'valid-oauth-state',
					group_id: SAMPLE_GROUP.id,
					user_id: 'platform-admin-1',
					provider: 'facebook',
					redirect_to: '/groups/tempe-bicycle-action-group/manage/social',
					expires_at: new Date(Date.now() + 600_000).toISOString(),
					metadata: {
						redirect_uri: 'https://3fp.org/api/groups/social/callback'
					}
				};
				return expectsSingle ? jsonResponse(stateRow) : jsonResponse([stateRow]);
			}
		}
		if (reqUrl.pathname === '/rest/v1/rpc/consume_group_social_oauth_state') {
			return jsonResponse([
				{
					id: 'state-row-1',
					state_token: 'valid-oauth-state',
					group_id: SAMPLE_GROUP.id,
					user_id: 'platform-admin-1',
					provider: 'facebook',
					redirect_to: '/groups/tempe-bicycle-action-group/manage/social',
					expires_at: new Date(Date.now() + 600_000).toISOString(),
					metadata: {
						redirect_uri: 'https://3fp.org/api/groups/social/callback'
					}
				}
			]);
		}
		return expectsSingle ? notFoundObjectResponse() : jsonResponse([]);
	});

	// 1. Platform admin on claimed group succeeds in requireGroupSocialManager and GET /api/groups/[slug]/social
	const authResult = await requireGroupSocialManager(
		/** @type {any} */ (createCookies('platform-admin-jwt')),
		SAMPLE_GROUP.slug
	);
	assert.equal(authResult.ok, true);
	if (authResult.ok) {
		assert.equal(authResult.isAdmin, true);
		assert.equal(authResult.claimed, true);
	}

	const dashboardResponse = await socialDashboardRoute.GET(
		/** @type {any} */ ({
			cookies: createCookies('platform-admin-jwt'),
			params: { slug: SAMPLE_GROUP.slug },
			url: new URL('https://3fp.org/api/groups/tempe-bicycle-action-group/social')
		})
	);
	assert.equal(dashboardResponse.status, 200);

	// 2. Platform admin on claimed group completes Meta OAuth callback with encrypted token & 303 to /manage/social
	await assert.rejects(
		() =>
			socialCallbackRoute.GET(
				/** @type {any} */ ({
					cookies: createCookies('platform-admin-jwt'),
					url: new URL(
						'https://3fp.org/api/groups/social/callback?code=oauth-code-123&state=valid-oauth-state'
					)
				})
			),
		(/** @type {any} */ redirected) => {
			assert.equal(redirected?.status, 303);
			assert.equal(
				redirected?.location,
				'/groups/tempe-bicycle-action-group/manage/social?social=connected&social_reason=facebook'
			);
			return true;
		}
	);
	assert.equal(upsertedAccounts.length, 1);
	assert.match(String(upsertedAccounts[0].access_token_encrypted || ''), /^v1\./);

	// 3. Unclaimed group still returns 403 / forbidden even for platform admin
	isClaimed = false;
	const unclaimedResponse = await socialDashboardRoute.GET(
		/** @type {any} */ ({
			cookies: createCookies('platform-admin-jwt'),
			params: { slug: SAMPLE_GROUP.slug },
			url: new URL('https://3fp.org/api/groups/tempe-bicycle-action-group/social')
		})
	);
	assert.equal(unclaimedResponse.status, 403);

	await assert.rejects(
		() =>
			socialCallbackRoute.GET(
				/** @type {any} */ ({
					cookies: createCookies('platform-admin-jwt'),
					url: new URL(
						'https://3fp.org/api/groups/social/callback?code=oauth-code-123&state=valid-oauth-state'
					)
				})
			),
		(/** @type {any} */ redirected) => {
			assert.equal(redirected?.status, 303);
			assert.equal(
				redirected?.location,
				'/groups/tempe-bicycle-action-group/manage/social?social=error&social_reason=forbidden'
			);
			return true;
		}
	);
});

test('groupSnapshots overlay and SSR manage layout/overview/group page filter tabs, cards, and entry links by role flags', async (t) => {
	// Verify applyGroupViewerOverlay flags
	const baseSnapshot = {
		group: SAMPLE_GROUP,
		group_types: [],
		audience_focuses: [],
		riding_disciplines: [],
		skill_levels: [],
		selected: {},
		is_claimed: true,
		asset_buckets: [],
		donation_enabled: false,
		membership_program: null,
		membership_tiers: [],
		membership_form_fields: [],
		group_news_posts: [],
		accounting_public_reports: [],
		volunteer_events: [],
		rides: []
	};

	const socialAdminView = applyGroupViewerOverlay(baseSnapshot, {
		session_user_id: 'social-admin-1',
		session_is_admin: false,
		is_owner: false,
		is_social_manager: true
	});
	assert.equal(socialAdminView.can_edit, false);
	assert.equal(socialAdminView.can_manage_social, true);
	assert.equal(socialAdminView.can_access_manage, true);

	const platformAdminClaimedView = applyGroupViewerOverlay(baseSnapshot, {
		session_user_id: 'platform-admin-1',
		session_is_admin: true,
		is_owner: false,
		is_social_manager: false
	});
	assert.equal(platformAdminClaimedView.can_edit, true);
	assert.equal(platformAdminClaimedView.can_manage_social, true);
	assert.equal(platformAdminClaimedView.can_access_manage, true);

	const platformAdminUnclaimedView = applyGroupViewerOverlay(
		{ ...baseSnapshot, is_claimed: false },
		{
			session_user_id: 'platform-admin-1',
			session_is_admin: true,
			is_owner: false,
			is_social_manager: false
		}
	);
	assert.equal(platformAdminUnclaimedView.can_edit, true);
	assert.equal(platformAdminUnclaimedView.can_manage_social, false);
	assert.equal(platformAdminUnclaimedView.can_access_manage, true);

	// SSR verify manage/+layout.svelte, manage/+page.svelte, and groups/[slug]/+page.svelte
	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/social');
	mockPageState.params = { slug: SAMPLE_GROUP.slug };
	mockPageState.data = {};

	const { default: ManageLayout } =
		await import('../../routes/groups/[slug]/manage/+layout.svelte');
	const { default: ManageOverviewPage } =
		await import('../../routes/groups/[slug]/manage/+page.svelte');
	const { default: GroupDetailPage } = await import('../../routes/groups/[slug]/+page.svelte');

	const nonOwnerAdminData = {
		group: SAMPLE_GROUP,
		is_claimed: true,
		is_owner: false,
		is_group_admin: true,
		is_social_manager: true,
		is_admin: false,
		can_edit: false,
		can_manage_group: true,
		can_manage_social: true,
		sponsorship_requests: [],
		asset_summary: { buckets: 3, assets: 0 }
	};

	const sampleChildren = createRawSnippet(() => ({
		render: () => '<div data-slot="child">Social Studio</div>'
	}));

	const layoutRender = render(ManageLayout, {
		props: {
			data: nonOwnerAdminData,
			children: sampleChildren
		}
	});
	assert.match(layoutRender.body, /href="\/groups\/tempe-bicycle-action-group\/manage\/social"/);
	assert.doesNotMatch(
		layoutRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/presence"/
	);
	assert.doesNotMatch(
		layoutRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/assets"/
	);
	assert.doesNotMatch(
		layoutRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/news"/
	);

	const overviewRender = render(ManageOverviewPage, {
		props: {
			data: nonOwnerAdminData
		}
	});
	assert.match(overviewRender.body, /href="\/groups\/tempe-bicycle-action-group\/manage\/social"/);
	assert.doesNotMatch(
		overviewRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/presence"/
	);
	assert.doesNotMatch(
		overviewRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/assets"/
	);
	assert.doesNotMatch(
		overviewRender.body,
		/href="\/groups\/tempe-bicycle-action-group\/manage\/news"/
	);
	assert.doesNotMatch(overviewRender.body, /Complete your group profile/);

	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group');
	mockPageState.data = socialAdminView;
	const groupPageRender = render(GroupDetailPage, {
		props: {
			data: /** @type {any} */ (socialAdminView)
		}
	});
	assert.match(groupPageRender.body, /href="\/groups\/tempe-bicycle-action-group\/manage"/);
	assert.match(groupPageRender.body, /Manage Group/);
});
