import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { wrapHtmlWithBranding, wrapTextWithBranding } from '../email/branding.js';
import {
	OWNER_INVITE_RESEND_CAP_MS,
	OWNER_INVITE_TTL_MINUTES,
	extractGroupConfirmationContext,
	parseUntrustedOwnerInviteHint
} from '../groups/ownerInviteHint.js';
import {
	GET as getGroupClaimRedirect,
	HEAD as headGroupClaimRedirect
} from '../../routes/groups/[slug]/claim/+server.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const TEST_SECRET = 'test-owner-invite-hmac-secret-15m';

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/** @type {any} */
let harness = null;

before(async () => {
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__TEST_PAGE_URL ?? globalThis.location?.href ?? 'https://3fp.org/');
				},
				data: {
					turnstileEnabled: false
				},
				state: {},
				params: {}
			};
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/private': `
			export const OWNER_INVITE_SECRET = '${TEST_SECRET}';
			export const OWNER_INVITE_TTL_SECONDS = '';
			export const SUPABASE_SERVICE_ROLE_KEY = '${TEST_SECRET}';
			export const EMAIL_API_SECRET = '${TEST_SECRET}';
			export const TURNSTILE_SECRET_KEY = '';
			export const TURNSTILE_ENABLED = 'false';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
		`,
		'virtual:stub-server-supabase': `
			export function createServiceSupabaseClient() {
				if (typeof globalThis.__SERVICE_SUPABASE_FACTORY === 'function') {
					return globalThis.__SERVICE_SUPABASE_FACTORY();
				}
				return null;
			}
			export function createRequestSupabaseClient(accessToken) {
				return {
					auth: {
						async getUser(tokenArg) {
							const tok = tokenArg ?? accessToken;
							if (tok === 'manager-token') {
								return {
									data: { user: { id: 'manager-1', email: 'owner@madisonbikes.org' } },
									error: null
								};
							}
							if (tok === 'invitee-token') {
								return {
									data: { user: { id: 'invitee-1', email: 'coowner@madisonbikes.org' } },
									error: null
								};
							}
							return { data: { user: null }, error: null };
						}
					},
					from() {
						return {
							select() { return this; },
							eq() { return this; },
							in() { return this; },
							limit() { return this; },
							async maybeSingle() { return { data: null, error: null }; }
						};
					}
				};
			}
		`,
		'virtual:stub-server-email': `
			export async function sendServerEmail(payload) {
				globalThis.__SENT_SERVER_EMAILS = globalThis.__SENT_SERVER_EMAILS || [];
				globalThis.__SENT_SERVER_EMAILS.push(payload);
				return { message: 'Accepted' };
			}
		`,
		'virtual:stub-supabase-client': `
			export const supabase = {
				auth: {
					async verifyOtp({ token_hash }) {
						const mock = globalThis.__SUPABASE_MOCK || {};
						if (typeof mock.verifyOtp === 'function') {
							return mock.verifyOtp({ token_hash });
						}
						if (token_hash === 'valid-token') {
							return {
								data: { session: { access_token: 'tok-1', refresh_token: 'ref-1', user: { id: 'u-1', email: 'coowner@madisonbikes.org' } } },
								error: null
							};
						}
						return { data: null, error: { message: 'Email link is invalid or has expired' } };
					},
					async exchangeCodeForSession() {
						return { data: null, error: { message: 'Invalid code' } };
					},
					async setSession() {
						return { data: null, error: { message: 'Invalid session' } };
					},
					async signInWithOtp(args) {
						const mock = globalThis.__SUPABASE_MOCK || {};
						if (typeof mock.signInWithOtp === 'function') {
							return mock.signInWithOtp(args);
						}
						return { data: {}, error: null };
					}
				}
			};
		`,
		'virtual:stub-security-session': `
			export async function syncServerSession() {
				const mock = globalThis.__SESSION_MOCK || {};
				if (typeof mock.syncServerSession === 'function') {
					return mock.syncServerSession();
				}
				return true;
			}
		`,
		'virtual:stub-client-navigation': `
			export {
				buildClientGotoOptions,
				buildDeferredFormUpdateOptions,
				buildShallowQueryUrl,
				buildShallowReplaceGotoOptions,
				createClientNavigationHelpers,
				guardUnsavedNavigation,
				isNonShallowNavigation
			} from '/src/lib/client/navigationCore.js';
			export const applyFormUpdate = async () => {};
			export const completeFormUpdate = async () => {};
			export const navigateAfterMutation = async () => {};
			export const navigateClient = async () => {};
			export const refreshPageData = async () => {};
			export const replaceShallowQueryParam = async () => {};
			export const replaceShallowState = async () => {};
			export function replaceClientLocation(dest) {
				globalThis.__REPLACED_LOCATIONS = globalThis.__REPLACED_LOCATIONS || [];
				globalThis.__REPLACED_LOCATIONS.push(dest);
			}
		`,
		'virtual:group-page-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupPage from '/src/routes/groups/[slug]/+page.svelte';
			mount(GroupPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:auth-confirm-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import AuthConfirmPage from '/src/routes/auth/confirm/+page.svelte';
			mount(AuthConfirmPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let handleRequest = (_req, res) => {
		res.statusCode = 503;
		res.end('Starting');
	};
	const server = http.createServer((req, res) => handleRequest(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-claim-owner-invites-'));
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: tempCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/routes/groups/[slug]/+page.svelte', 'src/routes/auth/confirm/+page.svelte']
		},
		plugins: [
			{
				name: 'claim-owner-invites-stubs',
				enforce: 'pre',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					const normalized = id.split('?')[0].replace(/\\/g, '/');
					if (
						id === '#lib/supabaseClient' ||
						normalized.endsWith('/src/lib/supabaseClient.js') ||
						normalized.endsWith('/src/lib/supabaseClient')
					) {
						return '\0virtual:stub-supabase-client';
					}
					if (
						id === '#lib/security/session' ||
						normalized.endsWith('/src/lib/security/session.js') ||
						normalized.endsWith('/src/lib/security/session')
					) {
						return '\0virtual:stub-security-session';
					}
					if (
						id === '#lib/client/navigation' ||
						normalized.endsWith('/src/lib/client/navigation.js') ||
						normalized.endsWith('/src/lib/client/navigation')
					) {
						return '\0virtual:stub-client-navigation';
					}
					if (
						id === '#lib/server/supabaseClient' ||
						normalized.endsWith('/src/lib/server/supabaseClient.js') ||
						normalized.endsWith('/src/lib/server/supabaseClient')
					) {
						return '\0virtual:stub-server-supabase';
					}
					if (
						id === '#lib/server/email' ||
						normalized.endsWith('/src/lib/server/email.js') ||
						normalized.endsWith('/src/lib/server/email')
					) {
						return '\0virtual:stub-server-email';
					}
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {Record<string, any>} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname.startsWith('/api/groups/') && url.pathname.endsWith('/site/instagram')) {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { connectedInstagram: null, instagramPosts: [] } }));
				return;
			}

			if (url.pathname.startsWith('/groups/') || url.pathname === '/auth/confirm') {
				const fid = url.searchParams.get('__fid') || '';
				const cfg = fixtures.get(fid) || { data: {}, entry: 'virtual:group-page-entry', mocks: {} };
				const serializedData = JSON.stringify(cfg.data || {}).replace(/</g, '\\u003c');
				const serializedMocks = JSON.stringify(cfg.mocks || {}).replace(/</g, '\\u003c');
				const stickyHeaderHtml = cfg.includeAppHeader
					? `<header id="sim-app-header" style="position:sticky;top:0;z-index:60;height:72px;background:#09090b;color:#f8fafc;display:flex;align-items:center;padding:0 24px;border-bottom:1px solid #27272a;">3 Feet Please</header>`
					: '';
				const spacerBelow = cfg.includeBottomSpacer
					? `<div style="height:1600px;background:#09090b;"></div>`
					: '';
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0;--app-header-height:72px;">
	<div class="app-shell" style="--app-header-height:72px;">
		${stickyHeaderHtml}
		<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
			<div id="app"></div>
			${spacerBelow}
		</main>
	</div>
	<script>
		window.__FIXTURE_DATA = ${serializedData};
		window.__FIXTURE_MOCKS = ${serializedMocks};
		if (window.__FIXTURE_MOCKS.verifyOtpError) {
			window.__SUPABASE_MOCK = {
				async verifyOtp() {
					return { data: null, error: { message: window.__FIXTURE_MOCKS.verifyOtpError } };
				}
			};
		}
	</script>
	<script type="module" src="/@id/__x00__${cfg.entry}"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err?.stack || err));
		}
	};

	harness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	delete globalThis.__TEST_PAGE_URL;
	delete globalThis.__SUPABASE_MOCK;
	delete globalThis.__SESSION_MOCK;
	delete globalThis.__REPLACED_LOCATIONS;
	if (harness) {
		await harness.close();
		harness = null;
	}
});

test('GET and HEAD /groups/[slug]/claim return stateless HTTP 303 redirects to ?claim=1#claim-heading and outreach keeps /claim URLs active', () => {
	for (const handler of [getGroupClaimRedirect, headGroupClaimRedirect]) {
		assert.throws(
			() => {
				handler(/** @type {any} */ ({ params: { slug: 'madison-bikes-inc-madison-wi' } }));
			},
			(/** @type {any} */ redirectObj) => {
				assert.equal(redirectObj.status, 303);
				assert.equal(
					redirectObj.location,
					'/groups/madison-bikes-inc-madison-wi?claim=1#claim-heading'
				);
				return true;
			}
		);
	}

	assert.throws(
		() => {
			getGroupClaimRedirect(/** @type {any} */ ({ params: { slug: '   ' } }));
		},
		(/** @type {any} */ redirectObj) => {
			assert.equal(redirectObj.status, 303);
			assert.equal(redirectObj.location, '/groups');
			return true;
		}
	);

	const outreachServerSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/admin/groups/outreach/+page.server.js'),
		'utf8'
	);
	assert.match(
		outreachServerSource,
		/claim_url:\s*`https:\/\/3fp\.org\/groups\/\$\{g\.slug\}\/claim`/
	);
	assert.match(
		outreachServerSource,
		/actionUrl:\s*`https:\/\/3fp\.org\/groups\/\$\{group\.slug\}\/claim`/
	);
});

test('groupOwnerInvites defaults to 15-minute HMAC TTL, supports bounded OWNER_INVITE_TTL_SECONDS overrides, expires at minute 16, and caps resend renewals at 24 hours', async () => {
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	assert.equal(invites.DEFAULT_OWNER_INVITE_TTL_SECONDS, 15 * 60);
	assert.equal(invites.OWNER_INVITE_TTL_MS, 15 * 60 * 1000);
	assert.equal(invites.resolveOwnerInviteTtlMinutes(), 15);
	assert.equal(OWNER_INVITE_TTL_MINUTES, 15);
	assert.equal(invites.OWNER_INVITE_MAX_RESEND_WINDOW_MS, OWNER_INVITE_RESEND_CAP_MS);

	// Bounded runtime override alignment ([60, 3600] seconds)
	assert.equal(invites.resolveOwnerInviteTtlSeconds(1800), 1800);
	assert.equal(invites.resolveOwnerInviteTtlMinutes(1800), 30);
	assert.equal(invites.resolveOwnerInviteTtlSeconds(10), 60);
	assert.equal(invites.resolveOwnerInviteTtlSeconds(99999), 3600);

	const t0 = Date.UTC(2026, 10, 30, 6, 0, 0);
	const token = invites.createOwnerInviteState({
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'CoOwner@MadisonBikes.org',
		inviterUserId: 'owner-user-1',
		now: t0,
		secretOverride: TEST_SECRET
	});

	const clientHint = parseUntrustedOwnerInviteHint(token, { now: t0 + 10 * 60 * 1000 });
	assert.equal(clientHint?.groupSlug, 'madison-bikes-inc-madison-wi');
	assert.equal(clientHint?.groupName, 'Madison Bikes');
	assert.equal(clientHint?.invitedEmail, 'coowner@madisonbikes.org');
	assert.equal(clientHint?.ttlMinutes, 15);
	assert.equal(clientHint?.isResendWindowExpired, false);

	// Redeemable across the 15-minute window including 14m59s boundary
	for (const elapsedMs of [60 * 1000, 10 * 60 * 1000, 14 * 60 * 1000, (14 * 60 + 59) * 1000]) {
		const verified = invites.verifyOwnerInviteState(token, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + elapsedMs,
			secretOverride: TEST_SECRET
		});
		assert.equal(verified.ok, true, `Expected invite to redeem at ${elapsedMs}ms`);
		assert.equal(verified.payload.groupName, 'Madison Bikes');
		assert.equal(verified.payload.origIat, Math.floor(t0 / 1000));
	}

	// Expired at exact 15m00s and minute 16 for direct redemption (even if hosted OTP link is still alive)
	for (const expiredElapsedMs of [15 * 60 * 1000, 16 * 60 * 1000]) {
		assert.equal(
			invites.verifyOwnerInviteState(token, {
				groupId: 'grp-madison-1',
				groupSlug: 'madison-bikes-inc-madison-wi',
				userEmail: 'coowner@madisonbikes.org',
				now: t0 + expiredElapsedMs,
				secretOverride: TEST_SECRET
			}).ok,
			false,
			`Expected invite to expire at ${expiredElapsedMs}ms`
		);
	}

	// Optional operator override (e.g. 1800s = 30m and 3600s = 60m) aligns token exp, verification, and hint ttlMinutes
	const custom30mToken = invites.createOwnerInviteState({
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'coowner@madisonbikes.org',
		inviterUserId: 'owner-user-1',
		now: t0,
		secretOverride: TEST_SECRET,
		ttlSecondsOverride: 1800
	});
	assert.equal(parseUntrustedOwnerInviteHint(custom30mToken, { now: t0 })?.ttlMinutes, 30);
	assert.equal(
		invites.verifyOwnerInviteState(custom30mToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + 25 * 60 * 1000,
			secretOverride: TEST_SECRET,
			ttlSecondsOverride: 1800
		}).ok,
		true
	);
	assert.equal(
		invites.verifyOwnerInviteState(custom30mToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + 31 * 60 * 1000,
			secretOverride: TEST_SECRET,
			ttlSecondsOverride: 1800
		}).ok,
		false
	);

	// Fresh unused-invite boundary check for OWNER_INVITE_TTL_SECONDS = 3600 near 59 minutes and at/after 60 minutes
	const custom60mToken = invites.createOwnerInviteState({
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'coowner@madisonbikes.org',
		inviterUserId: 'owner-user-1',
		now: t0,
		secretOverride: TEST_SECRET,
		ttlSecondsOverride: 3600
	});
	assert.equal(parseUntrustedOwnerInviteHint(custom60mToken, { now: t0 })?.ttlMinutes, 60);
	for (const valid60mElapsedMs of [59 * 60 * 1000, (59 * 60 + 59) * 1000]) {
		assert.equal(
			invites.verifyOwnerInviteState(custom60mToken, {
				groupId: 'grp-madison-1',
				groupSlug: 'madison-bikes-inc-madison-wi',
				userEmail: 'coowner@madisonbikes.org',
				now: t0 + valid60mElapsedMs,
				secretOverride: TEST_SECRET,
				ttlSecondsOverride: 3600
			}).ok,
			true,
			`Expected 60m override invite to redeem at ${valid60mElapsedMs}ms`
		);
	}
	for (const expired60mElapsedMs of [60 * 60 * 1000, 61 * 60 * 1000]) {
		assert.equal(
			invites.verifyOwnerInviteState(custom60mToken, {
				groupId: 'grp-madison-1',
				groupSlug: 'madison-bikes-inc-madison-wi',
				userEmail: 'coowner@madisonbikes.org',
				now: t0 + expired60mElapsedMs,
				secretOverride: TEST_SECRET,
				ttlSecondsOverride: 3600
			}).ok,
			false,
			`Expected 60m override invite to expire at ${expired60mElapsedMs}ms`
		);
		assert.equal(
			invites.verifyOwnerInviteRenewal(custom60mToken, {
				groupId: 'grp-madison-1',
				groupSlug: 'madison-bikes-inc-madison-wi',
				userEmail: 'coowner@madisonbikes.org',
				now: t0 + expired60mElapsedMs,
				secretOverride: TEST_SECRET,
				ttlSecondsOverride: 3600
			}).ok,
			true
		);
	}

	// Valid for renewal at minute 16 and hour 23.85
	const tRenew = t0 + (23 * 60 + 50) * 60 * 1000;
	const renewalCheck = invites.verifyOwnerInviteRenewal(token, {
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		userEmail: 'coowner@madisonbikes.org',
		now: tRenew,
		secretOverride: TEST_SECRET
	});
	assert.equal(renewalCheck.ok, true);

	const renewedToken = invites.createOwnerInviteState({
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'coowner@madisonbikes.org',
		inviterUserId: 'owner-user-1',
		originalIssuedAt: renewalCheck.origIat,
		now: tRenew,
		secretOverride: TEST_SECRET
	});

	// Renewed token minted at 23h50m remains redeemable 12m later (24h02m from t0) within its 15m window
	assert.equal(
		invites.verifyOwnerInviteState(renewedToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: tRenew + 12 * 60 * 1000,
			secretOverride: TEST_SECRET
		}).ok,
		true
	);

	// Renewal strictly rejected at and after 24 hours from origIat (cannot chain infinitely)
	const expiredRenewal = invites.verifyOwnerInviteRenewal(renewedToken, {
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		userEmail: 'coowner@madisonbikes.org',
		now: t0 + 24 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.deepEqual(expiredRenewal, { ok: false, reason: 'resend_window_expired' });
	assert.equal(
		parseUntrustedOwnerInviteHint(renewedToken, { now: t0 + 24 * 60 * 60 * 1000 + 1000 })
			?.isResendWindowExpired,
		true
	);
});

test('authorizeOwnerInviteLogin + buildGroupOwnerInviteEmail enforce 403 on mismatched/uninvited/inactive/expired callers and format club-branded email', async () => {
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	const t0 = Date.UTC(2026, 10, 30, 8, 0, 0);
	const sampleGroup = {
		id: 'grp-madison-1',
		slug: 'madison-bikes-inc-madison-wi',
		name: 'Madison Bikes',
		logo_url: 'https://3fp.org/media/madison-logo.png',
		public_contact_email: 'info@madisonbikes.org'
	};

	const mockServiceSupabase = {
		from(table) {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				limit() {
					return this;
				},
				async maybeSingle() {
					if (table === 'groups') return { data: sampleGroup, error: null };
					return { data: null, error: null };
				}
			};
		}
	};

	// 1. Manager mints initial 15m invite
	const minted = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: '',
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({
			ok: true,
			group: sampleGroup,
			userId: 'manager-1',
			serviceSupabase: mockServiceSupabase
		}),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0,
		secretOverride: TEST_SECRET
	});
	assert.equal(minted.ok, true);
	assert.equal(minted.isRenewal, false);
	assert.equal(minted.inviteTtlMinutes, 15);

	// 2. Branded club email names the club and 15-minute window and wraps cleanly with branding helpers
	const emailPayload = invites.buildGroupOwnerInviteEmail({
		group: sampleGroup,
		siteConfig: {
			site_title: 'Madison Bikes',
			theme_colors: { surface: '#0f172a', secondary: '#7c3aed', accent: '#d7f205' }
		},
		invitedEmail: 'coowner@madisonbikes.org',
		origin: 'https://3fp.org',
		ttlMinutes: minted.inviteTtlMinutes
	});
	assert.equal(emailPayload.to, 'coowner@madisonbikes.org');
	assert.match(emailPayload.subject, /Madison Bikes/);
	assert.match(emailPayload.text, /15 minutes/);
	assert.match(emailPayload.html, /15 minutes/);
	assert.doesNotMatch(emailPayload.text, /60 minutes/);
	assert.doesNotMatch(emailPayload.html, /60 minutes/);
	const wrappedHtml = wrapHtmlWithBranding(emailPayload.html, {
		origin: 'https://3fp.org',
		brand: emailPayload.branding.brand,
		category: emailPayload.branding.category,
		subjectLine: emailPayload.subject,
		recipientReason: emailPayload.branding.recipientReason,
		portalUrl: emailPayload.branding.actionUrl,
		actionLabel: emailPayload.branding.actionLabel
	});
	const wrappedText = wrapTextWithBranding(emailPayload.text, {
		origin: 'https://3fp.org',
		brand: emailPayload.branding.brand,
		category: emailPayload.branding.category,
		subjectLine: emailPayload.subject,
		recipientReason: emailPayload.branding.recipientReason,
		portalUrl: emailPayload.branding.actionUrl,
		actionLabel: emailPayload.branding.actionLabel
	});
	assert.match(wrappedHtml, /Madison Bikes/);
	assert.match(wrappedHtml, /Co-Owner Invitation/);
	assert.match(
		wrappedText,
		/View Madison Bikes: https:\/\/3fp\.org\/groups\/madison-bikes-inc-madison-wi/
	);

	// 3. Unauthenticated resend within 24h succeeds for invited email with active inviter
	const renewed = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		readManagerRolesImpl: async () => ({ isAdmin: false, isOwner: true }),
		now: t0 + 3 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(renewed.ok, true);
	assert.equal(renewed.isRenewal, true);
	assert.notEqual(renewed.ownerInviteToken, minted.ownerInviteToken);

	// 4. Mismatched email receives HTTP 403
	const wrongEmail = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'intruder@example.com',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		readManagerRolesImpl: async () => ({ isAdmin: false, isOwner: true }),
		now: t0 + 30 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(wrongEmail.ok, false);
	assert.equal(wrongEmail.status, 403);
	assert.equal(wrongEmail.code, 'email_mismatch');

	// 5. Uninvited caller without owner_invite receives HTTP 403 (never 401)
	const uninvited = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: '',
		email: 'intruder@example.com',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 30 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(uninvited.ok, false);
	assert.equal(uninvited.status, 403);

	// 6. Revoked/inactive inviter receives HTTP 403
	const revokedInviter = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		readManagerRolesImpl: async () => ({ isAdmin: false, isOwner: false }),
		now: t0 + 45 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(revokedInviter.ok, false);
	assert.equal(revokedInviter.status, 403);
	assert.equal(revokedInviter.code, 'inviter_inactive');

	// 7. Expired >=24h invite receives HTTP 403 with resend_window_expired
	const expired24h = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		readManagerRolesImpl: async () => ({ isAdmin: false, isOwner: true }),
		now: t0 + 24 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(expired24h.ok, false);
	assert.equal(expired24h.status, 403);
	assert.equal(expired24h.code, 'resend_window_expired');
});

test('POST /api/v1/auth/login renews valid <24h owner_invite with HTTP 200 and rejects uninvited or mismatched resends with HTTP 403', async () => {
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	const supabaseClientMod = await harness.vite.ssrLoadModule('/src/lib/server/supabaseClient.js');
	const origCreateService = supabaseClientMod.createServiceSupabaseClient;
	const authLoginMod = await harness.vite.ssrLoadModule('/src/routes/api/v1/auth/login/+server.js');

	// Verify extractGroupConfirmationContext parses return_to cleanly
	const validToken = invites.createOwnerInviteState({
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'coowner@madisonbikes.org',
		inviterUserId: 'manager-1',
		secretOverride: TEST_SECRET
	});
	const ctx = extractGroupConfirmationContext(
		`/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(validToken)}`
	);
	assert.equal(ctx.mode, 'owner_invite');
	assert.equal(ctx.groupSlug, 'madison-bikes-inc-madison-wi');
	assert.equal(ctx.groupName, 'Madison Bikes');
	assert.equal(ctx.groupPath, '/groups/madison-bikes-inc-madison-wi');
	assert.equal(ctx.ttlMinutes, 15);

	assert.equal(typeof origCreateService, 'function');

	/** @type {any} */ (globalThis).__SERVICE_SUPABASE_FACTORY = () => ({
		from(table) {
			/** @type {Record<string, any>} */
			const eqFilters = {};
			const resolveRows = () => {
				if (table === 'groups') {
					return [
						{ id: 'grp-madison-1', slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
					];
				}
				if (table === 'profiles') {
					return [{ admin: false }];
				}
				if (table === 'group_members') {
					const allMembers = [
						{ group_id: 'grp-madison-1', user_id: 'manager-1', role: 'owner' },
						.../** @type {any[]} */ (globalThis.__INSERTED_GROUP_MEMBERS || [])
					];
					return allMembers.filter((row) =>
						Object.entries(eqFilters).every(([key, value]) => row[key] === value)
					);
				}
				if (table === 'group_site_configs') {
					return [
						{
							site_title: 'Madison Bikes',
							theme_colors: { surface: '#0f172a', secondary: '#7c3aed', accent: '#d7f205' }
						}
					];
				}
				return [];
			};
			const builder = {
				select() {
					return builder;
				},
				insert(rows) {
					globalThis.__INSERTED_GROUP_MEMBERS = (globalThis.__INSERTED_GROUP_MEMBERS || []).concat(
						rows
					);
					return Promise.resolve({ data: rows, error: null });
				},
				/** @param {string} col @param {any} val */
				eq(col, val) {
					eqFilters[col] = val;
					return builder;
				},
				in() {
					return builder;
				},
				limit() {
					return builder;
				},
				async maybeSingle() {
					const rows = resolveRows();
					return { data: rows[0] ?? null, error: null };
				},
				/** @param {any} onFulfilled @param {any} onRejected */
				then(onFulfilled, onRejected) {
					return Promise.resolve({ data: resolveRows(), error: null }).then(
						onFulfilled,
						onRejected
					);
				}
			};
			return builder;
		}
	});

	/** @type {any} */
	let capturedOtpArgs = null;
	/** @type {any} */ (globalThis).__SUPABASE_MOCK = {
		async signInWithOtp(args) {
			capturedOtpArgs = args;
			return { data: {}, error: null };
		}
	};

	try {
		/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS = [];
		/** @type {any} */ (globalThis).__INSERTED_GROUP_MEMBERS = [];
		// Manager invite issues 15-minute owner_invite, returns inviteTtlMinutes: 15, and delivers club-branded email
		const managerRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'coowner@madisonbikes.org',
					createProfile: true,
					returnTo:
						'/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi'
				})
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'manager-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.40',
			fetch
		});
		assert.equal(managerRes.status, 200);
		const managerJson = await managerRes.json();
		assert.equal(managerJson.inviteTtlMinutes, 15);
		const sentEmails = /** @type {any[]} */ (/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS);
		assert.equal(sentEmails.length, 1, 'Expected club-branded invite email');
		assert.equal(sentEmails[0].to, 'coowner@madisonbikes.org');
		assert.match(sentEmails[0].subject, /Madison Bikes/);
		assert.match(sentEmails[0].html, /15 minutes/);
		assert.doesNotMatch(sentEmails[0].html, /60 minutes/);

		const ownersMod = await harness.vite.ssrLoadModule(
			'/src/routes/api/groups/[slug]/owners/+server.js'
		);

		// Expiry/renewal regression step 1: a 16-minute-old invite fails direct redemption with HTTP 403 + code: 'invite_expired', canRenew: true (even when Supabase session is valid)
		const token16mOld = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 16 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const expiredRedeemRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: token16mOld })
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'invitee-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.44'
		});
		assert.equal(expiredRedeemRes.status, 403);
		const expiredRedeemJson = await expiredRedeemRes.json();
		assert.equal(expiredRedeemJson.code, 'invite_expired');
		assert.equal(expiredRedeemJson.canRenew, true);
		assert.equal(expiredRedeemJson.groupName, 'Madison Bikes');
		assert.equal(
			/** @type {any[]} */ (globalThis.__INSERTED_GROUP_MEMBERS).length,
			0,
			'Expired 15m token must not insert co-owner membership'
		);

		// Expiry/renewal regression step 2: renewing that expired 16m token via POST /api/v1/auth/login mints a fresh 15m token preserving origIat
		const expiredRenewalReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(token16mOld)}`;
		const renewExpiredRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'coowner@madisonbikes.org',
					createProfile: true,
					returnTo: expiredRenewalReturnTo
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.45',
			fetch
		});
		assert.equal(renewExpiredRes.status, 200);
		const renewExpiredJson = await renewExpiredRes.json();
		assert.equal(renewExpiredJson.inviteTtlMinutes, 15);
		assert.ok(capturedOtpArgs?.options?.emailRedirectTo, 'Expected signInWithOtp emailRedirectTo');
		const renewedConfirmUrl = new URL(capturedOtpArgs.options.emailRedirectTo);
		const renewedReturnToStr = renewedConfirmUrl.searchParams.get('return_to') || '';
		const renewedParsedUrl = new URL(renewedReturnToStr, 'https://3fp.org');
		const freshlyMintedToken = renewedParsedUrl.searchParams.get('owner_invite') || '';
		assert.ok(freshlyMintedToken);
		assert.notEqual(freshlyMintedToken, token16mOld);

		// Expiry/renewal regression step 3: redeeming the freshly renewed 15m token succeeds (HTTP 200) and inserts co-owner membership
		const redeemRenewedRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: freshlyMintedToken })
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'invitee-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.46'
		});
		assert.equal(redeemRenewedRes.status, 200);
		const redeemRenewedJson = await redeemRenewedRes.json();
		assert.deepEqual(redeemRenewedJson, { ok: true, slug: 'madison-bikes-inc-madison-wi' });
		assert.deepEqual(/** @type {any} */ (globalThis).__INSERTED_GROUP_MEMBERS, [
			{ group_id: 'grp-madison-1', user_id: 'invitee-1', role: 'owner' }
		]);

		// Expiry/renewal regression step 4: >=24h expired token returns 403 resend_window_expired (canRenew: false) on both /owners and /auth/login
		const token25hOld = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 25 * 60 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const redeem25hRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: token25hOld })
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'invitee-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.47'
		});
		assert.equal(redeem25hRes.status, 403);
		const redeem25hJson = await redeem25hRes.json();
		assert.equal(redeem25hJson.code, 'resend_window_expired');
		assert.equal(redeem25hJson.canRenew, false);

		// Uninvited unauthenticated POST to /api/v1/auth/login with auto_add_owner returns 403
		const uninvitedReq = new Request('https://3fp.org/api/v1/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				email: 'someone@example.com',
				createProfile: true,
				returnTo:
					'/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi'
			})
		});
		const uninvitedRes = await authLoginMod.POST({
			request: uninvitedReq,
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.41',
			fetch
		});
		assert.equal(uninvitedRes.status, 403);

		const validRenewalReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(validToken)}`;
		const mismatchRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'different@madisonbikes.org',
					createProfile: true,
					returnTo: validRenewalReturnTo
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.43',
			fetch
		});
		assert.equal(mismatchRes.status, 403);
	} finally {
		delete (/** @type {any} */ (globalThis).__SERVICE_SUPABASE_FACTORY);
		delete (/** @type {any} */ (globalThis).__SUPABASE_MOCK);
		delete (/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS);
		delete (/** @type {any} */ (globalThis).__INSERTED_GROUP_MEMBERS);
	}
});

test('Playwright verifies ?claim=1 scroll offset + guest form + POST gate + already-claimed banner and /auth/confirm 409, 403, and >24h fallback states', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');

	try {
		const context = await browser.newContext({ viewport: { width: 960, height: 720 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		/** @param {any} p */
		const watchPage = (p) => {
			p.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
			p.on('response', (res) => {
				if (res.status() === 504) {
					sawOutdatedOptimizeDep = true;
				}
			});
		};
		watchPage(page);
		/** @param {any} targetPage @param {string} targetUrl */
		const gotoReady = async (targetPage, targetUrl) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				pageErrors.length = 0;
				await targetPage.goto(targetUrl, { waitUntil: 'load' });
				if (sawOutdatedOptimizeDep) {
					await harness.vite.waitForRequestsIdle?.();
					continue;
				}
				if (pageErrors.length) {
					throw new Error(`Browser pageerror: ${pageErrors.join('\n')}`);
				}
				await targetPage.waitForFunction(
					() => /** @type {any} */ (window).__TEST_READY === true,
					null,
					{
						timeout: 15_000
					}
				);
				return;
			}
			await targetPage.waitForFunction(
				() => /** @type {any} */ (window).__TEST_READY === true,
				null,
				{
					timeout: 15_000
				}
			);
		};

		const baseGroup = {
			id: 'grp-madison-1',
			slug: 'madison-bikes-inc-madison-wi',
			name: 'Madison Bikes',
			tagline: 'Making biking better across Madison.',
			description: 'Advocacy, community rides, and safe streets.',
			city: 'Madison',
			state_region: 'WI',
			country: 'US'
		};

		// 1. Unclaimed group with ?claim=1#claim-heading opens guest form and scrolls #claim-heading below sticky header
		const unclaimedGuestId = harness.registerFixture({
			entry: 'virtual:group-page-entry',
			includeAppHeader: true,
			includeBottomSpacer: true,
			data: {
				group: baseGroup,
				is_claimed: false,
				user: null,
				turnstileEnabled: false
			}
		});
		await gotoReady(
			page,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${unclaimedGuestId}#claim-heading`
		);
		await page.evaluate(() => {
			document.getElementById('claim-heading')?.scrollIntoView();
		});

		const guestClaimMetrics = await page.evaluate(() => {
			const header = document.getElementById('sim-app-header');
			const heading = document.getElementById('claim-heading');
			const emailInput = document.getElementById('claim-email');
			if (!header || !heading || !emailInput) {
				return null;
			}
			return {
				headerBottom: header.getBoundingClientRect().bottom,
				headingTop: heading.getBoundingClientRect().top,
				emailInputVisible: getComputedStyle(emailInput).display !== 'none'
			};
		});
		assert.ok(guestClaimMetrics, 'Expected header, #claim-heading, and #claim-email');
		assert.equal(guestClaimMetrics.emailInputVisible, true);
		assert.ok(
			guestClaimMetrics.headingTop > guestClaimMetrics.headerBottom,
			`Expected #claim-heading top (${guestClaimMetrics.headingTop}px) below sticky header bottom (${guestClaimMetrics.headerBottom}px)`
		);
		await page.close();

		// 2. Signed-in user on ?claim=1#claim-heading never auto-POSTs on GET; claims only on explicit POST button click
		const signedInPage = await context.newPage();
		watchPage(signedInPage);
		let claimPostCount = 0;
		await signedInPage.route('**/api/groups/madison-bikes-inc-madison-wi/claim', async (route) => {
			if (route.request().method() === 'POST') {
				claimPostCount += 1;
			}
			await route.fulfill({
				status: 409,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Group already claimed', groupName: 'Madison Bikes' })
			});
		});

		const signedInUnclaimedId = harness.registerFixture({
			entry: 'virtual:group-page-entry',
			includeAppHeader: true,
			data: {
				group: baseGroup,
				is_claimed: false,
				user: { id: 'organizer-1', email: 'organizer@madisonbikes.org' },
				turnstileEnabled: false
			}
		});
		await gotoReady(
			signedInPage,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${signedInUnclaimedId}#claim-heading`
		);
		assert.equal(claimPostCount, 0, 'Expected zero POSTs on GET load');
		await signedInPage.getByRole('button', { name: 'Claim Group' }).click();
		assert.equal(claimPostCount, 1, 'Expected explicit click to trigger POST');
		await signedInPage.close();

		// 3. Already-claimed group on ?claim=1#claim-heading displays rectangular owner status banner
		const ownedPage = await context.newPage();
		watchPage(ownedPage);
		const alreadyClaimedId = harness.registerFixture({
			entry: 'virtual:group-page-entry',
			includeAppHeader: true,
			data: {
				group: baseGroup,
				is_claimed: true,
				can_edit: false,
				user: null,
				turnstileEnabled: false
			}
		});
		await gotoReady(
			ownedPage,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${alreadyClaimedId}#claim-heading`
		);
		const ownerBannerText = await ownedPage.locator('#claim-heading').textContent();
		assert.match(ownerBannerText || '', /already has an owner/i);
		const ownerBannerRadius = await ownedPage.evaluate(() => {
			const section = document.getElementById('claim-heading')?.closest('section');
			return section ? getComputedStyle(section).borderTopLeftRadius : '';
		});
		assert.equal(ownerBannerRadius, '0px');
		await ownedPage.close();

		const confirmPage = await context.newPage();
		watchPage(confirmPage);

		// 4. /auth/confirm on HTTP 409 stops redirecting, renders role="alert" naming club, and links to /groups/[slug]
		await confirmPage.route('**/api/groups/madison-bikes-inc-madison-wi/claim', async (route) => {
			await route.fulfill({
				status: 409,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Group already claimed', groupName: 'Madison Bikes' })
			});
		});
		const confirm409Id = harness.registerFixture({
			entry: 'virtual:auth-confirm-entry',
			data: {
				turnstileEnabled: false,
				ownerInviteTtlMinutes: 15,
				contextGroup: { slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
			}
		});
		const claimReturnTo =
			'/groups/madison-bikes-inc-madison-wi?auto_claim_group=madison-bikes-inc-madison-wi';
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(claimReturnTo)}&__fid=${confirm409Id}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		const alert409Text = await confirmPage.locator('[role="alert"]').textContent();
		assert.match(alert409Text || '', /Madison Bikes/);
		assert.match(alert409Text || '', /already been claimed/i);
		const groupLink409 = await confirmPage
			.getByRole('link', { name: 'View Madison Bikes' })
			.getAttribute('href');
		assert.equal(groupLink409, '/groups/madison-bikes-inc-madison-wi');
		const replacedOn409 = await confirmPage.evaluate(
			() => /** @type {any} */ (window).__REPLACED_LOCATIONS || []
		);
		assert.deepEqual(replacedOn409, [], 'Expected zero redirects on HTTP 409');

		// 5. /auth/confirm on non-renewable HTTP 403 owner invite failure stops redirecting (no ?auth=forbidden) and links to /groups/[slug]
		await confirmPage.route('**/api/groups/madison-bikes-inc-madison-wi/owners', async (route) => {
			await route.fulfill({
				status: 403,
				contentType: 'application/json',
				body: JSON.stringify({
					error: 'Invitation is invalid or expired.',
					code: 'email_mismatch',
					canRenew: false,
					groupName: 'Madison Bikes'
				})
			});
		});

		const activeInvite = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			secretOverride: TEST_SECRET
		});
		const ownerReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(activeInvite)}`;
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo)}&__fid=${confirm409Id}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		const alert403Text = await confirmPage.locator('[role="alert"]').textContent();
		assert.match(alert403Text || '', /Madison Bikes/);
		assert.match(alert403Text || '', /15-minute invitation/);
		assert.doesNotMatch(alert403Text || '', /60-minute/);
		assert.equal(await confirmPage.locator('#resend-email').count(), 0);
		const alert403Radius = await confirmPage.evaluate(() => {
			const el = document.querySelector('[role="alert"]');
			return el ? getComputedStyle(el).borderTopLeftRadius : '';
		});
		assert.equal(alert403Radius, '0px');
		const replacedOn403 = await confirmPage.evaluate(
			() => /** @type {any} */ (window).__REPLACED_LOCATIONS || []
		);
		assert.deepEqual(replacedOn403, [], 'Expected zero redirects on HTTP 403');

		// 5b. /auth/confirm when hosted OTP succeeds at minute 20 after 15m HMAC expired (HTTP 403 code: 'invite_expired', canRenew: true) offers inline <24h renewal
		/** @type {any} */
		let capturedRenewBody = null;
		await confirmPage.route('**/api/v1/auth/login', async (route) => {
			capturedRenewBody = JSON.parse(route.request().postData() || '{}');
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					message: 'Magic link sent. Please check your email.',
					inviteTtlMinutes: 15
				})
			});
		});
		await confirmPage.unroute('**/api/groups/madison-bikes-inc-madison-wi/owners');
		await confirmPage.route('**/api/groups/madison-bikes-inc-madison-wi/owners', async (route) => {
			await route.fulfill({
				status: 403,
				contentType: 'application/json',
				body: JSON.stringify({
					error: 'Invitation has expired.',
					code: 'invite_expired',
					canRenew: true,
					groupName: 'Madison Bikes'
				})
			});
		});
		const invite20mOld = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 20 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const ownerReturnTo20m = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(invite20mOld)}`;
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo20m)}&__fid=${confirm409Id}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		const expiredHmacAlert = await confirmPage.locator('[role="alert"]').textContent();
		assert.match(
			expiredHmacAlert || '',
			/15-minute co-owner invitation window for Madison Bikes expired/
		);
		assert.equal(
			await confirmPage.locator('#resend-email').inputValue(),
			'coowner@madisonbikes.org'
		);
		await confirmPage.getByRole('button', { name: 'Resend Magic Link' }).click();
		await confirmPage.waitForSelector('[role="status"]:not([data-turnstile-status])');
		const renewedStatusText = await confirmPage
			.locator('[role="status"]:not([data-turnstile-status])')
			.textContent();
		assert.match(renewedStatusText || '', /renewed 15-minute co-owner link for Madison Bikes/);
		assert.equal(capturedRenewBody?.email, 'coowner@madisonbikes.org');
		assert.equal(String(capturedRenewBody?.returnTo || '').includes('auto_add_owner='), true);
		assert.equal(String(capturedRenewBody?.returnTo || '').includes('owner_invite='), true);

		// 5c. /auth/confirm when OTP itself expired (<24h) shows 15-minute expiry alert and renews via Resend Magic Link
		capturedRenewBody = null;
		const expiredOtpUnder24hFixtureId = harness.registerFixture({
			entry: 'virtual:auth-confirm-entry',
			data: {
				turnstileEnabled: false,
				ownerInviteTtlMinutes: 15,
				contextGroup: { slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
			},
			mocks: {
				verifyOtpError: 'Email link is invalid or has expired'
			}
		});
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=expired-token&type=email&return_to=${encodeURIComponent(ownerReturnTo20m)}&__fid=${expiredOtpUnder24hFixtureId}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		const expiredOtpAlertText = await confirmPage.locator('[role="alert"]').textContent();
		assert.match(
			expiredOtpAlertText || '',
			/15-minute sign-in link for Madison Bikes may have expired/
		);
		await confirmPage.getByRole('button', { name: 'Resend Magic Link' }).click();
		await confirmPage.waitForSelector('[role="status"]:not([data-turnstile-status])');
		assert.equal(capturedRenewBody?.email, 'coowner@madisonbikes.org');
		assert.equal(String(capturedRenewBody?.returnTo || '').includes('auto_add_owner='), true);
		assert.equal(String(capturedRenewBody?.returnTo || '').includes('owner_invite='), true);
		await confirmPage.unroute('**/api/v1/auth/login');

		// 5d. /auth/confirm on HTTP 200 owner invite redemption within 15m (e.g. minute 10) redirects to /groups/[slug]/manage/presence
		await confirmPage.unroute('**/api/groups/madison-bikes-inc-madison-wi/owners');
		await confirmPage.route('**/api/groups/madison-bikes-inc-madison-wi/owners', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true, slug: 'madison-bikes-inc-madison-wi' })
			});
		});
		const invite10m = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 10 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const ownerReturnTo10m = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(invite10m)}`;
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo10m)}&__fid=${confirm409Id}`
		);
		await confirmPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__REPLACED_LOCATIONS?.length)
		);
		const replacedOn200 = await confirmPage.evaluate(
			() => /** @type {any} */ (window).__REPLACED_LOCATIONS || []
		);
		assert.deepEqual(replacedOn200, ['/groups/madison-bikes-inc-madison-wi/manage/presence']);

		// 6. /auth/confirm after 24 hours offers standard sign-in fallback without auto_add_owner
		const over24hInvite = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 25 * 60 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		/** @type {any} */
		let capturedFallbackBody = null;
		await confirmPage.route('**/api/v1/auth/login', async (route) => {
			capturedFallbackBody = JSON.parse(route.request().postData() || '{}');
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ message: 'Magic link sent.' })
			});
		});

		const over24hFixtureId = harness.registerFixture({
			entry: 'virtual:auth-confirm-entry',
			data: {
				turnstileEnabled: false,
				ownerInviteTtlMinutes: 15,
				contextGroup: { slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
			},
			mocks: {
				verifyOtpError: 'Email link is invalid or has expired'
			}
		});
		const over24hReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(over24hInvite)}`;
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=expired-token&type=email&return_to=${encodeURIComponent(over24hReturnTo)}&__fid=${over24hFixtureId}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		const fallbackBtn = confirmPage.getByRole('button', { name: 'Send Standard Sign-In Link' });
		assert.equal(await fallbackBtn.isVisible(), true);
		await fallbackBtn.click();
		await confirmPage.waitForSelector('[role="status"]:not([data-turnstile-status])');
		assert.equal(capturedFallbackBody?.email, 'coowner@madisonbikes.org');
		assert.equal(capturedFallbackBody?.returnTo, '/groups/madison-bikes-inc-madison-wi');
		assert.equal(String(capturedFallbackBody?.returnTo || '').includes('auto_add_owner'), false);
		await confirmPage.close();
	} finally {
		await browser.close();
	}
});
