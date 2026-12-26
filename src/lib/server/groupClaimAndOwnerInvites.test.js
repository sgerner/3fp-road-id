import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';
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
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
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
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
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
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/private': `
			export const OWNER_INVITE_SECRET = '${TEST_SECRET}';
			export const OWNER_INVITE_TTL_SECONDS = '';
			export const SUPABASE_SERVICE_ROLE_KEY = '${TEST_SECRET}';
			export const SUPABASE_URL = '';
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
		'$env/static/public': `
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
							if (tok === 'race-token') {
								return {
									data: { user: { id: 'race-user-1', email: 'race@madisonbikes.org' } },
									error: null
								};
							}
							if (tok === 'pending-token') {
								return {
									data: { user: { id: 'pending-user-1', email: 'pending@madisonbikes.org' } },
									error: null
								};
							}
							return { data: { user: null }, error: null };
						}
					},
					from(table) {
						if (typeof globalThis.__SERVICE_SUPABASE_FACTORY === 'function') {
							const delegated = globalThis.__SERVICE_SUPABASE_FACTORY();
							if (delegated && typeof delegated.from === 'function') {
								return delegated.from(table);
							}
						}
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
			export {
				createSessionCookieCoordinator,
				createSessionReconciler,
				hasServerSessionMismatch,
				isTransientAuthError,
				resolveSafeAuthRedirect,
				syncServerSessionRequest
			} from '/src/lib/security/sessionReconciliation.js';
			export function allowServerSessionToken(token) {
				const mock = globalThis.__SESSION_MOCK || {};
				if (typeof mock.allowServerSessionToken === 'function') {
					mock.allowServerSessionToken(token);
				}
			}
			export function beginServerSessionSignOut(token, options) {
				const mock = globalThis.__SESSION_MOCK || {};
				if (typeof mock.beginServerSessionSignOut === 'function') {
					mock.beginServerSessionSignOut(token, options);
				}
			}
			export function onCrossTabSessionSignOut(listener) {
				const mock = globalThis.__SESSION_MOCK || {};
				if (typeof mock.onCrossTabSessionSignOut === 'function') {
					return mock.onCrossTabSessionSignOut(listener);
				}
				return () => {};
			}
			export async function syncServerSessionWithStatus(session, fetchImpl, options) {
				const ok = await syncServerSession(session, fetchImpl, options);
				return { ok, outcome: ok ? 'synced' : 'rejected', status: ok ? 200 : 401 };
			}
			export async function syncServerSession(session, fetchImpl, options) {
				const mock = globalThis.__SESSION_MOCK || {};
				if (typeof mock.syncServerSession === 'function') {
					return mock.syncServerSession(session, fetchImpl, options);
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
				createUnsavedNavigationGuard,
				isNonShallowNavigation
			} from '/src/lib/client/navigationCore.js';
			export const applyFormUpdate = async () => {};
			export const completeFormUpdate = async () => {};
			export const navigateAfterMutation = async () => {};
			export const refreshPageData = async () => {};
			export const replaceShallowQueryParam = async () => {};
			export const replaceShallowState = async () => {};
			export function replaceClientLocation(dest) {
				globalThis.__REPLACED_LOCATIONS = globalThis.__REPLACED_LOCATIONS || [];
				globalThis.__REPLACED_LOCATIONS.push(dest);
			}
		`,
		'virtual:claim-owner-invites-browser-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupPage from '/src/routes/groups/[slug]/+page.svelte';
			import AuthConfirmPage from '/src/routes/auth/confirm/+page.svelte';
			const Component =
				window.__FIXTURE_ENTRY === 'virtual:auth-confirm-entry' ? AuthConfirmPage : GroupPage;
			mount(Component, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const createStubPlugin = () => ({
		name: 'claim-owner-invites-stubs',
		enforce: /** @type {'pre'} */ ('pre'),
		/** @param {string} id */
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
		/** @param {string} id */
		load(id) {
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in virtualModules) return virtualModules[key];
			}
			return null;
		}
	});

	const buildResult = await buildVite({
		root: ROOT_DIR,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [createStubPlugin(), svelte({ preprocess: vitePreprocess() }), tailwindcss()],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:claim-owner-invites-browser-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	if (!harnessJs || !harnessCss) {
		throw new Error('Expected in-memory harness.js and harness.css build outputs');
	}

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
			noDiscovery: true
		},
		plugins: [createStubPlugin(), svelte({ preprocess: vitePreprocess() }), tailwindcss()],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	const fixtures = new Map();
	/** @type {Map<string, (req: http.IncomingMessage, bodyText: string) => { status?: number, body?: any } | Promise<{ status?: number, body?: any }>>} */
	const apiHandlers = new Map();
	let nextFixtureId = 1;
	/** @param {Record<string, any>} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	/** @param {http.IncomingMessage} req */
	const readReqBody = (req) =>
		new Promise((resolveBody) => {
			/** @type {Buffer[]} */
			const chunks = [];
			req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
			req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
			req.on('error', () => resolveBody(''));
		});

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname === '/__harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/__harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(harnessCss);
				return;
			}
			if (
				url.pathname === '/3fp-64.webp' ||
				url.pathname === '/3fp.png' ||
				url.pathname === '/logo.png' ||
				url.pathname === '/images/default-ride.webp'
			) {
				res.statusCode = 200;
				res.setHeader('content-type', 'image/svg+xml');
				res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
				return;
			}

			const customApiHandler = apiHandlers.get(url.pathname);
			if (customApiHandler) {
				const rawBody = await readReqBody(req);
				const responseSpec = (await customApiHandler(req, rawBody)) || {};
				res.statusCode = responseSpec.status ?? 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify(responseSpec.body ?? {}));
				return;
			}

			if (url.pathname.startsWith('/api/groups/') && url.pathname.endsWith('/site/instagram')) {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { connectedInstagram: null, instagramPosts: [] } }));
				return;
			}

			if (url.pathname.startsWith('/groups/') || url.pathname === '/auth/confirm') {
				const fid = url.searchParams.get('__fid') || '';
				const cfg = fixtures.get(fid) || { data: {}, entry: 'virtual:group-page-entry', mocks: {} };
				const serializedEntry = JSON.stringify(cfg.entry || 'virtual:group-page-entry');
				const serializedData = JSON.stringify(cfg.data || {}).replace(/</g, '\\u003c');
				const serializedMocks = JSON.stringify(cfg.mocks || {}).replace(/</g, '\\u003c');
				const stickyHeaderHtml = cfg.includeAppHeader
					? `<header id="sim-app-header" style="position:sticky;top:0;z-index:60;height:72px;background:#09090b;color:#f8fafc;display:flex;align-items:center;padding:0 24px;border-bottom:1px solid #27272a;">3 Feet Please</header>`
					: '';
				const spacerBelow = cfg.includeBottomSpacer
					? `<div style="height:1600px;background:#09090b;"></div>`
					: '';
				const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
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
		window.__FIXTURE_ENTRY = ${serializedEntry};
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
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			res.statusCode = 404;
			res.end('Not found');
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err?.stack || err));
		}
	};

	harness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		apiHandlers,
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
		const verified = invites.verifyOwnerInviteEnvelope(token, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + elapsedMs,
			secretOverride: TEST_SECRET
		});
		assert.equal(verified.ok, true, `Expected invite to redeem at ${elapsedMs}ms`);
		assert.equal(
			verified.isTokenExpired,
			false,
			`Expected invite to be unexpired at ${elapsedMs}ms`
		);
		assert.equal(verified.payload.groupName, 'Madison Bikes');
		assert.equal(verified.payload.origIat, Math.floor(t0 / 1000));
	}

	// Expired at exact 15m00s and minute 16 for direct redemption (even if hosted OTP link is still alive)
	for (const expiredElapsedMs of [15 * 60 * 1000, 16 * 60 * 1000]) {
		const expiredEnvelope = invites.verifyOwnerInviteEnvelope(token, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + expiredElapsedMs,
			secretOverride: TEST_SECRET
		});
		assert.equal(
			expiredEnvelope.ok,
			true,
			`Expected envelope signature valid at ${expiredElapsedMs}ms`
		);
		assert.equal(
			expiredEnvelope.isTokenExpired,
			true,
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
	const active30mEnvelope = invites.verifyOwnerInviteEnvelope(custom30mToken, {
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		userEmail: 'coowner@madisonbikes.org',
		now: t0 + 25 * 60 * 1000,
		secretOverride: TEST_SECRET,
		ttlSecondsOverride: 1800
	});
	assert.equal(active30mEnvelope.ok, true);
	assert.equal(active30mEnvelope.isTokenExpired, false);
	const expired30mEnvelope = invites.verifyOwnerInviteEnvelope(custom30mToken, {
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		userEmail: 'coowner@madisonbikes.org',
		now: t0 + 31 * 60 * 1000,
		secretOverride: TEST_SECRET,
		ttlSecondsOverride: 1800
	});
	assert.equal(expired30mEnvelope.ok, true);
	assert.equal(expired30mEnvelope.isTokenExpired, true);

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
		const active60mEnvelope = invites.verifyOwnerInviteEnvelope(custom60mToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + valid60mElapsedMs,
			secretOverride: TEST_SECRET,
			ttlSecondsOverride: 3600
		});
		assert.equal(
			active60mEnvelope.ok && !active60mEnvelope.isTokenExpired,
			true,
			`Expected 60m override invite to redeem at ${valid60mElapsedMs}ms`
		);
	}
	for (const expired60mElapsedMs of [60 * 60 * 1000, 61 * 60 * 1000]) {
		const expired60mEnvelope = invites.verifyOwnerInviteEnvelope(custom60mToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + expired60mElapsedMs,
			secretOverride: TEST_SECRET,
			ttlSecondsOverride: 3600
		});
		assert.equal(
			expired60mEnvelope.ok && expired60mEnvelope.isTokenExpired,
			true,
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
	const renewedEnvelope = invites.verifyOwnerInviteEnvelope(renewedToken, {
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		userEmail: 'coowner@madisonbikes.org',
		now: tRenew + 12 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(renewedEnvelope.ok, true);
	assert.equal(renewedEnvelope.isTokenExpired, false);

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

/**
 * In-memory stateful service-role Supabase harness mirroring the SQL RPC
 * serialization (`FOR UPDATE`), single-use consumption, nonce rotation,
 * revocation, and owner-removal semantics of `20261130234000_add_atomic_revocable_group_owner_invites.sql`.
 *
 * @param {{ sampleGroup?: Record<string, any>, initialOwners?: Array<{ group_id: string, user_id: string, role: string, email?: string }> }} [options]
 */
function createStatefulInviteSupabaseMock({
	sampleGroup = {
		id: 'grp-madison-1',
		slug: 'madison-bikes-inc-madison-wi',
		name: 'Madison Bikes',
		logo_url: 'https://3fp.org/media/madison-logo.png',
		public_contact_email: 'info@madisonbikes.org'
	},
	initialOwners = [
		{
			group_id: 'grp-madison-1',
			user_id: 'manager-1',
			role: 'owner',
			email: 'owner@madisonbikes.org'
		}
	]
} = {}) {
	const groups = [{ ...sampleGroup }];
	/** @type {Array<{ user_id: string, email: string, admin: boolean }>} */
	const profiles = [
		{ user_id: 'manager-1', email: 'owner@madisonbikes.org', admin: false },
		{ user_id: 'invitee-1', email: 'coowner@madisonbikes.org', admin: false },
		{ user_id: 'race-user-1', email: 'race@madisonbikes.org', admin: false },
		{ user_id: 'pending-user-1', email: 'pending@madisonbikes.org', admin: false }
	];
	/** @type {Array<{ group_id: string, user_id: string, role: string }>} */
	const groupMembers = initialOwners.map((row) => ({
		group_id: row.group_id,
		user_id: row.user_id,
		role: row.role
	}));
	/** @type {Map<string, Record<string, any>>} */
	const invitesById = new Map();

	let lockChain = Promise.resolve();
	/**
	 * @template T
	 * @param {() => Promise<T> | T} fn
	 * @returns {Promise<T>}
	 */
	const withLock = (fn) => {
		const run = lockChain.then(fn, fn);
		lockChain = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	};

	/** @param {string} groupId @param {string} userId */
	const isUserActiveManager = (groupId, userId) => {
		if (profiles.some((p) => p.user_id === userId && p.admin === true)) return true;
		return groupMembers.some(
			(m) => m.group_id === groupId && m.user_id === userId && m.role === 'owner'
		);
	};

	const client = {
		state: {
			groups,
			profiles,
			groupMembers,
			invitesById
		},
		/**
		 * Seed an invite row directly (e.g. to simulate an earlier timestamp in route tests).
		 * @param {Record<string, any>} row
		 */
		seedInvite(row) {
			invitesById.set(row.id, { ...row });
		},
		/** @param {string} table */
		from(table) {
			/** @type {Record<string, any>} */
			const eqFilters = {};
			const resolveRows = () => {
				if (table === 'groups') {
					return groups.filter((row) =>
						Object.entries(eqFilters).every(([key, value]) => row[key] === value)
					);
				}
				if (table === 'profiles') {
					return profiles.filter((row) =>
						Object.entries(eqFilters).every(([key, value]) => row[key] === value)
					);
				}
				if (table === 'group_members') {
					return groupMembers.filter((row) =>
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
				if (table === 'group_owner_invites') {
					return [...invitesById.values()].filter((row) =>
						Object.entries(eqFilters).every(([key, value]) => row[key] === value)
					);
				}
				return [];
			};
			const builder = {
				select() {
					return builder;
				},
				/** @param {string} col @param {any} val */
				eq(col, val) {
					eqFilters[col] = val;
					return builder;
				},
				in() {
					return builder;
				},
				is() {
					return builder;
				},
				gt() {
					return builder;
				},
				order() {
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
		},
		/**
		 * @param {string} fnName
		 * @param {Record<string, any>} args
		 */
		async rpc(fnName, args) {
			return withLock(async () => {
				// Yield a microtask inside the serialized lock so concurrent Promise.all
				// calls exercise queuing identically to PostgreSQL FOR UPDATE row locks.
				await new Promise((r) => setImmediate(r));

				if (fnName === 'issue_group_owner_invite') {
					const group = groups.find((g) => g.id === args.target_group_id);
					if (!group) {
						return {
							data: [{ status: 'group_not_found', invite_id: null, orig_iat: null }],
							error: null
						};
					}
					if (!isUserActiveManager(group.id, args.actor_inviter_user_id)) {
						return {
							data: [{ status: 'inviter_inactive', invite_id: null, orig_iat: null }],
							error: null
						};
					}
					const email = String(args.target_invited_email || '')
						.trim()
						.toLowerCase();
					for (const existing of invitesById.values()) {
						if (
							existing.group_id === group.id &&
							existing.invited_email === email &&
							!existing.consumed_at &&
							!existing.revoked_at
						) {
							existing.revoked_at = args.issued_epoch;
							existing.revoked_by_user_id = args.actor_inviter_user_id;
							existing.revoked_reason = 'superseded';
						}
					}
					const id = randomUUID();
					invitesById.set(id, {
						id,
						group_id: group.id,
						invited_email: email,
						inviter_user_id: args.actor_inviter_user_id,
						active_nonce: args.initial_nonce,
						orig_iat: Number(args.issued_epoch),
						issued_epoch: Number(args.issued_epoch),
						expires_epoch: Number(args.expires_epoch),
						renewal_expires_epoch: Number(args.renewal_expires_epoch),
						renewal_count: 0,
						consumed_at: null,
						consumed_by_user_id: null,
						revoked_at: null,
						revoked_by_user_id: null,
						revoked_reason: null
					});
					return {
						data: [{ status: 'issued', invite_id: id, orig_iat: Number(args.issued_epoch) }],
						error: null
					};
				}

				if (fnName === 'renew_group_owner_invite') {
					const group = groups.find((g) => g.id === args.target_group_id);
					if (!group) return { data: [{ status: 'group_not_found' }], error: null };
					const invite = invitesById.get(String(args.target_invite_id || ''));
					if (!invite) return { data: [{ status: 'invalid_token' }], error: null };
					const email = String(args.target_invited_email || '')
						.trim()
						.toLowerCase();
					if (invite.group_id !== group.id)
						return { data: [{ status: 'group_mismatch' }], error: null };
					if (invite.invited_email !== email)
						return { data: [{ status: 'email_mismatch' }], error: null };
					if (invite.revoked_at !== null)
						return { data: [{ status: 'invite_revoked' }], error: null };
					if (invite.consumed_at !== null)
						return { data: [{ status: 'invite_consumed' }], error: null };
					if (invite.active_nonce !== args.supplied_nonce) {
						return { data: [{ status: 'invite_superseded' }], error: null };
					}
					if (Number(args.now_epoch) >= invite.renewal_expires_epoch) {
						return { data: [{ status: 'resend_window_expired' }], error: null };
					}
					if (!isUserActiveManager(group.id, invite.inviter_user_id)) {
						return { data: [{ status: 'inviter_inactive' }], error: null };
					}
					const prevNonce = invite.active_nonce;
					const prevIssuedEpoch = invite.issued_epoch;
					const prevExpiresEpoch = invite.expires_epoch;
					invite.active_nonce = args.next_nonce;
					invite.issued_epoch = Math.max(Number(args.now_epoch), invite.orig_iat);
					invite.expires_epoch = Number(args.next_expires_epoch);
					invite.renewal_count += 1;
					return {
						data: [
							{
								status: 'renewed',
								invite_id: invite.id,
								inviter_user_id: invite.inviter_user_id,
								orig_iat: invite.orig_iat,
								prev_nonce: prevNonce,
								prev_issued_epoch: prevIssuedEpoch,
								prev_expires_epoch: prevExpiresEpoch
							}
						],
						error: null
					};
				}

				if (fnName === 'rollback_group_owner_invite_renewal') {
					const invite = invitesById.get(String(args.target_invite_id || ''));
					if (
						!invite ||
						invite.consumed_at !== null ||
						invite.revoked_at !== null ||
						invite.active_nonce !== args.expected_nonce
					) {
						return { data: false, error: null };
					}
					invite.active_nonce = args.restore_nonce;
					invite.issued_epoch = Number(args.restore_issued_epoch);
					invite.expires_epoch = Number(args.restore_expires_epoch);
					invite.renewal_count = Math.max(0, invite.renewal_count - 1);
					return { data: true, error: null };
				}

				if (fnName === 'redeem_group_owner_invite') {
					const group = groups.find((g) => g.id === args.target_group_id);
					if (!group)
						return { data: [{ status: 'group_not_found', can_renew: false }], error: null };
					const invite = invitesById.get(String(args.target_invite_id || ''));
					if (!invite)
						return { data: [{ status: 'invalid_token', can_renew: false }], error: null };
					const email = String(args.redeemer_email || '')
						.trim()
						.toLowerCase();
					if (invite.group_id !== group.id) {
						return { data: [{ status: 'group_mismatch', can_renew: false }], error: null };
					}
					if (invite.invited_email !== email) {
						return { data: [{ status: 'email_mismatch', can_renew: false }], error: null };
					}
					if (invite.revoked_at !== null) {
						return { data: [{ status: 'invite_revoked', can_renew: false }], error: null };
					}
					if (invite.consumed_at !== null) {
						return { data: [{ status: 'invite_consumed', can_renew: false }], error: null };
					}
					if (invite.active_nonce !== args.supplied_nonce) {
						return { data: [{ status: 'invite_superseded', can_renew: false }], error: null };
					}
					if (!isUserActiveManager(group.id, invite.inviter_user_id)) {
						return { data: [{ status: 'inviter_inactive', can_renew: false }], error: null };
					}
					const nowEpoch = Number(args.now_epoch);
					if (nowEpoch >= invite.expires_epoch) {
						if (nowEpoch < invite.renewal_expires_epoch) {
							return { data: [{ status: 'invite_expired', can_renew: true }], error: null };
						}
						return { data: [{ status: 'resend_window_expired', can_renew: false }], error: null };
					}
					invite.consumed_at = nowEpoch;
					invite.consumed_by_user_id = args.redeemer_user_id;
					if (
						!groupMembers.some(
							(m) =>
								m.group_id === group.id && m.user_id === args.redeemer_user_id && m.role === 'owner'
						)
					) {
						groupMembers.push({
							group_id: group.id,
							user_id: args.redeemer_user_id,
							role: 'owner'
						});
					}
					return { data: [{ status: 'redeemed', can_renew: false }], error: null };
				}

				if (fnName === 'revoke_group_owner_invite') {
					const email = args.target_invited_email
						? String(args.target_invited_email).trim().toLowerCase()
						: '';
					let count = 0;
					for (const invite of invitesById.values()) {
						if (
							invite.group_id === args.target_group_id &&
							invite.consumed_at === null &&
							invite.revoked_at === null &&
							((args.target_invite_id && invite.id === args.target_invite_id) ||
								(email && invite.invited_email === email))
						) {
							invite.revoked_at = Math.floor(Date.now() / 1000);
							invite.revoked_by_user_id = args.actor_user_id ?? null;
							invite.revoked_reason = args.revoke_reason || 'revoked_by_manager';
							count += 1;
						}
					}
					return { data: count, error: null };
				}

				if (fnName === 'remove_group_owner') {
					const targetProfile = profiles.find((p) => p.user_id === args.target_user_id);
					const targetEmail = targetProfile?.email?.toLowerCase() || '';
					const isAdmin = targetProfile?.admin === true;
					const beforeLen = groupMembers.length;
					for (let idx = groupMembers.length - 1; idx >= 0; idx--) {
						if (
							groupMembers[idx].group_id === args.target_group_id &&
							groupMembers[idx].user_id === args.target_user_id &&
							groupMembers[idx].role === 'owner'
						) {
							groupMembers.splice(idx, 1);
						}
					}
					const removed = groupMembers.length < beforeLen;
					let revokedCount = 0;
					for (const invite of invitesById.values()) {
						if (
							invite.group_id === args.target_group_id &&
							invite.revoked_at === null &&
							(invite.consumed_by_user_id === args.target_user_id ||
								(targetEmail && invite.invited_email === targetEmail) ||
								(invite.consumed_at === null &&
									!isAdmin &&
									invite.inviter_user_id === args.target_user_id))
						) {
							invite.revoked_at = Math.floor(Date.now() / 1000);
							invite.revoked_by_user_id = args.actor_user_id ?? null;
							invite.revoked_reason =
								invite.inviter_user_id === args.target_user_id &&
								invite.consumed_at === null &&
								invite.invited_email !== targetEmail
									? 'inviter_removed'
									: 'owner_removed';
							revokedCount += 1;
						}
					}
					return { data: [{ removed, revoked_invites: revokedCount }], error: null };
				}

				return { data: null, error: { message: `Unknown RPC ${fnName}` } };
			});
		}
	};

	return client;
}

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

	const mockServiceSupabase = createStatefulInviteSupabaseMock({ sampleGroup });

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
	assert.ok(minted.inviteId);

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

	// 3. Unauthenticated resend within 24h succeeds for invited email with active inviter (and supersedes earlier link)
	const renewed = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 3 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(renewed.ok, true);
	assert.equal(renewed.isRenewal, true);
	assert.equal(renewed.inviteId, minted.inviteId);
	assert.notEqual(renewed.ownerInviteToken, minted.ownerInviteToken);

	// Stale pre-renewal token cannot fork a parallel renewal once superseded
	const staleRenewal = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: minted.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 3 * 60 * 60 * 1000 + 5_000,
		secretOverride: TEST_SECRET
	});
	assert.equal(staleRenewal.ok, false);
	assert.equal(staleRenewal.status, 403);
	assert.equal(staleRenewal.code, 'invite_superseded');

	// 4. Mismatched email receives HTTP 403
	const wrongEmail = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: renewed.ownerInviteToken,
		email: 'intruder@example.com',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 3 * 60 * 60 * 1000 + 30 * 1000,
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

	// 6. Expired >=24h invite receives HTTP 403 with resend_window_expired
	const expired24h = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: renewed.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 24 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(expired24h.ok, false);
	assert.equal(expired24h.status, 403);
	assert.equal(expired24h.code, 'resend_window_expired');

	// 7. Revoked/inactive inviter receives HTTP 403
	mockServiceSupabase.state.groupMembers.length = 0;
	const revokedInviter = await invites.authorizeOwnerInviteLogin({
		cookies: {},
		ownerSlug: sampleGroup.slug,
		suppliedOwnerInvite: renewed.ownerInviteToken,
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Authentication required.' }),
		getServiceSupabase: () => mockServiceSupabase,
		now: t0 + 4 * 60 * 60 * 1000,
		secretOverride: TEST_SECRET
	});
	assert.equal(revokedInviter.ok, false);
	assert.equal(revokedInviter.status, 403);
	assert.equal(revokedInviter.code, 'inviter_inactive');
});

test('POST /api/v1/auth/login + /api/groups/[slug]/owners + /remove + /invites/revoke enforce atomic single-use redemption, concurrent serialization, removal replay blocking, and revocation', async () => {
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	const supabaseClientMod = await harness.vite.ssrLoadModule('/src/lib/server/supabaseClient.js');
	const origCreateService = supabaseClientMod.createServiceSupabaseClient;
	const authLoginMod = await harness.vite.ssrLoadModule('/src/routes/api/v1/auth/login/+server.js');
	const ownersMod = await harness.vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/owners/+server.js'
	);
	const removeOwnerMod = await harness.vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/owners/remove/+server.js'
	);
	const revokeInviteMod = await harness.vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/owners/invites/revoke/+server.js'
	);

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

	const mockService = createStatefulInviteSupabaseMock();
	/** @type {any} */ (globalThis).__SERVICE_SUPABASE_FACTORY = () => mockService;

	/** @type {any} */
	let capturedOtpArgs = null;
	let failNextOtp = false;
	/** @type {any} */ (globalThis).__SUPABASE_MOCK = {
		async signInWithOtp(args) {
			if (failNextOtp) {
				failNextOtp = false;
				return { data: null, error: { message: 'Temporary OTP provider error' } };
			}
			capturedOtpArgs = args;
			return { data: {}, error: null };
		}
	};

	const managerCookies = {
		get: (/** @type {string} */ name) =>
			name === 'sb_session' ? JSON.stringify({ access_token: 'manager-token' }) : undefined
	};
	const inviteeCookies = {
		get: (/** @type {string} */ name) =>
			name === 'sb_session' ? JSON.stringify({ access_token: 'invitee-token' }) : undefined
	};

	/** @param {string} emailRedirectTo */
	const extractTokenFromRedirect = (emailRedirectTo) => {
		const confirmUrl = new URL(emailRedirectTo);
		const returnToStr = confirmUrl.searchParams.get('return_to') || '';
		const parsedReturn = new URL(returnToStr, 'https://3fp.org');
		return parsedReturn.searchParams.get('owner_invite') || '';
	};

	try {
		/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS = [];
		// 1. Manager invite issues 15-minute durable owner_invite, returns inviteTtlMinutes: 15 + inviteId, and delivers club-branded email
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
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.40',
			fetch
		});
		assert.equal(managerRes.status, 200);
		const managerJson = await managerRes.json();
		assert.equal(managerJson.inviteTtlMinutes, 15);
		assert.ok(managerJson.inviteId, 'Expected durable inviteId in manager invite response');
		const sentEmails = /** @type {any[]} */ (/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS);
		assert.equal(sentEmails.length, 1, 'Expected club-branded invite email');
		assert.equal(sentEmails[0].to, 'coowner@madisonbikes.org');
		assert.match(sentEmails[0].subject, /Madison Bikes/);
		assert.match(sentEmails[0].html, /15 minutes/);
		assert.doesNotMatch(sentEmails[0].html, /60 minutes/);

		// 2. Expiry/renewal + failed-OTP rollback + redemption + duplicate replay + owner removal replay
		const id16m = randomUUID();
		const nonce16m = invites.generateOwnerInviteNonce();
		const t16mAgoMs = Date.now() - 16 * 60 * 1000;
		const t16mEpoch = Math.floor(t16mAgoMs / 1000);
		mockService.seedInvite({
			id: id16m,
			group_id: 'grp-madison-1',
			invited_email: 'coowner@madisonbikes.org',
			inviter_user_id: 'manager-1',
			active_nonce: nonce16m,
			orig_iat: t16mEpoch,
			issued_epoch: t16mEpoch,
			expires_epoch: t16mEpoch + 15 * 60,
			renewal_expires_epoch: t16mEpoch + 24 * 60 * 60,
			renewal_count: 0,
			consumed_at: null,
			consumed_by_user_id: null,
			revoked_at: null,
			revoked_by_user_id: null,
			revoked_reason: null
		});
		const token16mOld = invites.createOwnerInviteState({
			inviteId: id16m,
			nonce: nonce16m,
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: t16mAgoMs,
			secretOverride: TEST_SECRET
		});

		// Step 2a: 16m-old invite fails direct redemption with HTTP 403 + code: 'invite_expired', canRenew: true
		const expiredRedeemRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: token16mOld })
			}),
			cookies: inviteeCookies,
			getClientAddress: () => '198.51.100.44'
		});
		assert.equal(expiredRedeemRes.status, 403);
		const expiredRedeemJson = await expiredRedeemRes.json();
		assert.equal(expiredRedeemJson.code, 'invite_expired');
		assert.equal(expiredRedeemJson.canRenew, true);
		assert.equal(expiredRedeemJson.groupName, 'Madison Bikes');
		assert.equal(
			mockService.state.groupMembers.filter((m) => m.user_id === 'invitee-1').length,
			0,
			'Expired 15m token must not insert co-owner membership'
		);

		// Step 2b: If GoTrue signInWithOtp fails during renewal, rollback restores nonce16m so retry succeeds
		const expiredRenewalReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(token16mOld)}`;
		failNextOtp = true;
		const failedRenewRes = await authLoginMod.POST({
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
		assert.equal(failedRenewRes.status, 400);
		assert.equal(mockService.state.invitesById.get(id16m)?.active_nonce, nonce16m);

		// Step 2c: Retrying renewal succeeds (HTTP 200) and rotates nonce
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
			getClientAddress: () => '198.51.100.46',
			fetch
		});
		assert.equal(renewExpiredRes.status, 200);
		const renewExpiredJson = await renewExpiredRes.json();
		assert.equal(renewExpiredJson.inviteTtlMinutes, 15);
		assert.equal(renewExpiredJson.inviteId, id16m);
		const freshlyMintedToken = extractTokenFromRedirect(capturedOtpArgs.options.emailRedirectTo);
		assert.ok(freshlyMintedToken);
		assert.notEqual(freshlyMintedToken, token16mOld);

		// Step 2d: Redeeming the freshly renewed 15m token succeeds (HTTP 200) and inserts co-owner membership
		const redeemRenewedRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: freshlyMintedToken })
			}),
			cookies: inviteeCookies,
			getClientAddress: () => '198.51.100.47'
		});
		assert.equal(redeemRenewedRes.status, 200);
		const redeemRenewedJson = await redeemRenewedRes.json();
		assert.deepEqual(redeemRenewedJson, { ok: true, slug: 'madison-bikes-inc-madison-wi' });
		assert.equal(mockService.state.groupMembers.filter((m) => m.user_id === 'invitee-1').length, 1);

		// Step 2e: Duplicate replay of consumed token fails with HTTP 403 invite_consumed (canRenew: false)
		const duplicateRedeemRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: freshlyMintedToken })
			}),
			cookies: inviteeCookies,
			getClientAddress: () => '198.51.100.48'
		});
		assert.equal(duplicateRedeemRes.status, 403);
		const duplicateRedeemJson = await duplicateRedeemRes.json();
		assert.equal(duplicateRedeemJson.code, 'invite_consumed');
		assert.equal(duplicateRedeemJson.canRenew, false);

		// Step 2f: Renewal of a consumed invite within 24h ALSO fails with HTTP 403 invite_consumed
		const renewConsumedRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'coowner@madisonbikes.org',
					createProfile: true,
					returnTo: `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(freshlyMintedToken)}`
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.49',
			fetch
		});
		assert.equal(renewConsumedRes.status, 403);
		assert.equal((await renewConsumedRes.json()).code, 'invite_consumed');

		// Step 2g: Manager removes co-owner -> revokes invite and blocks both direct replay and <24h renewal
		const removeRes = await removeOwnerMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request(
				'https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners/remove',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ user_id: 'invitee-1' })
				}
			),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.50'
		});
		assert.equal(removeRes.status, 200);
		const removeJson = await removeRes.json();
		assert.equal(removeJson.ok, true);
		assert.equal(removeJson.removed, true);
		assert.ok(removeJson.revokedInvites >= 1);
		assert.equal(mockService.state.groupMembers.filter((m) => m.user_id === 'invitee-1').length, 0);

		const replayAfterRemoveRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: freshlyMintedToken })
			}),
			cookies: inviteeCookies,
			getClientAddress: () => '198.51.100.51'
		});
		assert.equal(replayAfterRemoveRes.status, 403);
		assert.equal((await replayAfterRemoveRes.json()).code, 'invite_revoked');

		const renewAfterRemoveRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'coowner@madisonbikes.org',
					createProfile: true,
					returnTo: `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(freshlyMintedToken)}`
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.52',
			fetch
		});
		assert.equal(renewAfterRemoveRes.status, 403);
		assert.equal((await renewAfterRemoveRes.json()).code, 'invite_revoked');
		assert.equal(
			mockService.state.groupMembers.filter((m) => m.user_id === 'invitee-1').length,
			0,
			'Removed owner must not regain membership via replay or <24h renewal'
		);

		// 3. Concurrent redemption replay: two simultaneous POSTs with the same fresh token serialize to [200, 403 invite_consumed]
		const issueRaceRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'race@madisonbikes.org',
					createProfile: true,
					returnTo:
						'/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi'
				})
			}),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.53',
			fetch
		});
		assert.equal(issueRaceRes.status, 200);
		const raceInviteToken = extractTokenFromRedirect(capturedOtpArgs.options.emailRedirectTo);
		const raceCookies = {
			get: (/** @type {string} */ name) =>
				name === 'sb_session' ? JSON.stringify({ access_token: 'race-token' }) : undefined
		};

		const [raceResA, raceResB] = await Promise.all([
			ownersMod.POST({
				params: { slug: 'madison-bikes-inc-madison-wi' },
				request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ inviteToken: raceInviteToken })
				}),
				cookies: raceCookies,
				getClientAddress: () => '198.51.100.54'
			}),
			ownersMod.POST({
				params: { slug: 'madison-bikes-inc-madison-wi' },
				request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ inviteToken: raceInviteToken })
				}),
				cookies: raceCookies,
				getClientAddress: () => '198.51.100.55'
			})
		]);
		const raceStatuses = [raceResA.status, raceResB.status].sort((a, b) => a - b);
		assert.deepEqual(raceStatuses, [200, 403]);
		const losingRaceRes = raceResA.status === 403 ? raceResA : raceResB;
		const losingRaceJson = await losingRaceRes.json();
		assert.equal(losingRaceJson.code, 'invite_consumed');
		assert.equal(losingRaceJson.canRenew, false);
		assert.equal(
			mockService.state.groupMembers.filter((m) => m.user_id === 'race-user-1').length,
			1
		);

		// 4. Explicit manager revocation via POST /api/groups/[slug]/owners/invites/revoke blocks both redeem and <24h renew
		const issuePendingRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'pending@madisonbikes.org',
					createProfile: true,
					returnTo:
						'/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi'
				})
			}),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.56',
			fetch
		});
		assert.equal(issuePendingRes.status, 200);
		const pendingJson = await issuePendingRes.json();
		const pendingToken = extractTokenFromRedirect(capturedOtpArgs.options.emailRedirectTo);

		const revokePendingRes = await revokeInviteMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request(
				'https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners/invites/revoke',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ invite_id: pendingJson.inviteId })
				}
			),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.57'
		});
		assert.equal(revokePendingRes.status, 200);
		assert.deepEqual(await revokePendingRes.json(), { ok: true, revokedCount: 1 });

		// Revoking an already-revoked invite_id returns 404 not_active
		const revokeAgainRes = await revokeInviteMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request(
				'https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners/invites/revoke',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ invite_id: pendingJson.inviteId })
				}
			),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.58'
		});
		assert.equal(revokeAgainRes.status, 404);

		const redeemRevokedPendingRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: pendingToken })
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'pending-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.59'
		});
		assert.equal(redeemRevokedPendingRes.status, 403);
		assert.equal((await redeemRevokedPendingRes.json()).code, 'invite_revoked');

		const renewRevokedPendingRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'pending@madisonbikes.org',
					createProfile: true,
					returnTo: `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(pendingToken)}`
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.60',
			fetch
		});
		assert.equal(renewRevokedPendingRes.status, 403);
		assert.equal((await renewRevokedPendingRes.json()).code, 'invite_revoked');

		// 5. >=24h expired token returns 403 resend_window_expired (canRenew: false) on /owners
		const id25h = randomUUID();
		const nonce25h = invites.generateOwnerInviteNonce();
		const t25hAgoMs = Date.now() - 25 * 60 * 60 * 1000;
		const t25hEpoch = Math.floor(t25hAgoMs / 1000);
		mockService.seedInvite({
			id: id25h,
			group_id: 'grp-madison-1',
			invited_email: 'coowner@madisonbikes.org',
			inviter_user_id: 'manager-1',
			active_nonce: nonce25h,
			orig_iat: t25hEpoch,
			issued_epoch: t25hEpoch,
			expires_epoch: t25hEpoch + 15 * 60,
			renewal_expires_epoch: t25hEpoch + 24 * 60 * 60,
			renewal_count: 0,
			consumed_at: null,
			consumed_by_user_id: null,
			revoked_at: null,
			revoked_by_user_id: null,
			revoked_reason: null
		});
		const token25hOld = invites.createOwnerInviteState({
			inviteId: id25h,
			nonce: nonce25h,
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: t25hAgoMs,
			secretOverride: TEST_SECRET
		});
		const redeem25hRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: token25hOld })
			}),
			cookies: inviteeCookies,
			getClientAddress: () => '198.51.100.61'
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
			getClientAddress: () => '198.51.100.62',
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
			getClientAddress: () => '198.51.100.63',
			fetch
		});
		assert.equal(mismatchRes.status, 403);
	} finally {
		delete (/** @type {any} */ (globalThis).__SERVICE_SUPABASE_FACTORY);
		delete (/** @type {any} */ (globalThis).__SUPABASE_MOCK);
		delete (/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS);
	}
});

test('Playwright verifies ?claim=1 scroll offset + guest form + POST gate + already-claimed banner and /auth/confirm 409, 403, and >24h fallback states', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');

	try {
		const context = await browser.newContext({ viewport: { width: 960, height: 720 } });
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

		// 2. Signed-in user on ?claim=1#claim-heading never auto-POSTs on GET; claims only on explicit POST button click
		let claimPostCount = 0;
		harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/claim', (req) => {
			if (req.method === 'POST') {
				claimPostCount += 1;
			}
			return {
				status: 409,
				body: { error: 'Group already claimed', groupName: 'Madison Bikes' }
			};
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
			page,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${signedInUnclaimedId}#claim-heading`
		);
		assert.equal(claimPostCount, 0, 'Expected zero POSTs on GET load');
		await page.getByRole('button', { name: 'Claim Group' }).click();
		assert.equal(claimPostCount, 1, 'Expected explicit click to trigger POST');

		// 3. Already-claimed group on ?claim=1#claim-heading displays rectangular owner status banner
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
			page,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${alreadyClaimedId}#claim-heading`
		);
		const ownerBannerText = await page.locator('#claim-heading').textContent();
		assert.match(ownerBannerText || '', /already has an owner/i);
		const ownerBannerRadius = await page.evaluate(() => {
			const section = document.getElementById('claim-heading')?.closest('section');
			return section ? getComputedStyle(section).borderTopLeftRadius : '';
		});
		assert.equal(ownerBannerRadius, '0px');

		// 3b. Unclaimed group without ?claim=1 toggles aria-controls with claimOpen and renders keyboard focus indicator on #claim-email
		const unclaimedCollapsedId = harness.registerFixture({
			entry: 'virtual:group-page-entry',
			includeAppHeader: true,
			data: {
				group: baseGroup,
				is_claimed: false,
				user: null,
				turnstileEnabled: false
			}
		});
		await gotoReady(
			page,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?__fid=${unclaimedCollapsedId}`
		);
		const claimToggleButton = page.getByRole('button', { name: 'Claim Group' });
		assert.equal(await claimToggleButton.getAttribute('aria-expanded'), 'false');
		assert.equal(await claimToggleButton.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#claim-email-panel').count(), 0);

		await claimToggleButton.click();
		assert.equal(await claimToggleButton.getAttribute('aria-expanded'), 'true');
		assert.equal(await claimToggleButton.getAttribute('aria-controls'), 'claim-email-panel');
		assert.equal(await page.locator('#claim-email-panel').count(), 1);

		const claimEmailUnfocused = await page.evaluate(() => {
			const input = document.getElementById('claim-email');
			if (!input) return null;
			const style = getComputedStyle(input);
			return {
				borderColor: style.borderTopColor,
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth
			};
		});
		assert.ok(claimEmailUnfocused, 'Expected #claim-email input inside #claim-email-panel');

		// Tab from the Claim Group button into #claim-email to trigger :focus-visible
		await claimToggleButton.focus();
		await page.keyboard.press('Tab');
		const claimEmailFocused = await page.evaluate(() => {
			const input = document.getElementById('claim-email');
			if (!input) return null;
			const style = getComputedStyle(input);
			return {
				isActive: document.activeElement === input,
				matchesFocusVisible: input.matches(':focus-visible'),
				borderColor: style.borderTopColor,
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth
			};
		});
		assert.ok(claimEmailFocused, 'Expected focused #claim-email metrics');
		assert.equal(claimEmailFocused.isActive, true);
		assert.equal(claimEmailFocused.matchesFocusVisible, true);
		assert.notEqual(claimEmailFocused.outlineStyle, 'none');
		assert.notEqual(claimEmailFocused.outlineWidth, '0px');
		assert.notEqual(claimEmailFocused.borderColor, claimEmailUnfocused.borderColor);

		await claimToggleButton.click();
		assert.equal(await claimToggleButton.getAttribute('aria-expanded'), 'false');
		assert.equal(await claimToggleButton.getAttribute('aria-controls'), null);

		// 3c. Claimed group donation card exposes preset aria-pressed state, accessible amount label, and focus-within wrapper outline
		const donationEnabledId = harness.registerFixture({
			entry: 'virtual:group-page-entry',
			includeAppHeader: true,
			data: {
				group: baseGroup,
				is_claimed: true,
				donation_enabled: true,
				can_edit: false,
				user: null,
				turnstileEnabled: false
			}
		});
		await gotoReady(
			page,
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?__fid=${donationEnabledId}`
		);

		const presetGroup = page.getByRole('group', { name: 'Preset donation amounts' });
		assert.equal(await presetGroup.count(), 1);
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$10', exact: true })
				.getAttribute('aria-pressed'),
			'false'
		);
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$25', exact: true })
				.getAttribute('aria-pressed'),
			'true'
		);
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$50', exact: true })
				.getAttribute('aria-pressed'),
			'false'
		);
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$100', exact: true })
				.getAttribute('aria-pressed'),
			'false'
		);

		await presetGroup.getByRole('button', { name: '$50', exact: true }).click();
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$25', exact: true })
				.getAttribute('aria-pressed'),
			'false'
		);
		assert.equal(
			await presetGroup
				.getByRole('button', { name: '$50', exact: true })
				.getAttribute('aria-pressed'),
			'true'
		);

		const donationInput = page.getByLabel('Donation amount (USD)');
		assert.equal(await donationInput.getAttribute('id'), 'group-donation-amount');
		assert.equal(await donationInput.inputValue(), '50');

		await donationInput.fill('35');
		for (const label of ['$10', '$25', '$50', '$100']) {
			assert.equal(
				await presetGroup
					.getByRole('button', { name: label, exact: true })
					.getAttribute('aria-pressed'),
				'false',
				`Expected ${label} preset to have aria-pressed="false" for custom amount 35`
			);
		}

		await donationInput.focus();
		const donationFocusMetrics = await page.evaluate(() => {
			const input = document.getElementById('group-donation-amount');
			const wrapper = input?.parentElement ?? null;
			const currencyPrefix = wrapper?.querySelector('span') ?? null;
			if (!input || !wrapper) return null;
			const wrapperStyle = getComputedStyle(wrapper);
			return {
				isActive: document.activeElement === input,
				wrapperOutlineStyle: wrapperStyle.outlineStyle,
				wrapperOutlineWidth: wrapperStyle.outlineWidth,
				prefixAriaHidden: currencyPrefix?.getAttribute('aria-hidden') ?? null
			};
		});
		assert.ok(donationFocusMetrics, 'Expected donation input wrapper focus metrics');
		assert.equal(donationFocusMetrics.isActive, true);
		assert.equal(donationFocusMetrics.prefixAriaHidden, 'true');
		assert.notEqual(donationFocusMetrics.wrapperOutlineStyle, 'none');
		assert.notEqual(donationFocusMetrics.wrapperOutlineWidth, '0px');

		const confirmPage = page;

		// 4. /auth/confirm on HTTP 409 stops redirecting, renders role="alert" naming club, and links to /groups/[slug]
		harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/claim', () => ({
			status: 409,
			body: { error: 'Group already claimed', groupName: 'Madison Bikes' }
		}));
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
		harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/owners', () => ({
			status: 403,
			body: {
				error: 'Invitation is invalid or expired.',
				code: 'email_mismatch',
				canRenew: false,
				groupName: 'Madison Bikes'
			}
		}));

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

		// 5a. /auth/confirm on consumed or revoked invite renders non-renewable rectangular alert without resend form
		for (const terminalCase of [
			{
				code: 'invite_consumed',
				error: 'This co-owner invitation has already been used.',
				expectedHeadline: /Invitation already used/,
				expectedDetail: /already been redeemed and cannot be used again/
			},
			{
				code: 'invite_revoked',
				error: 'This co-owner invitation is no longer active.',
				expectedHeadline: /Invitation is no longer active/,
				expectedDetail: /revoked or is no longer active/
			},
			{
				code: 'invite_superseded',
				error: 'A newer co-owner invitation link has been issued.',
				expectedHeadline: /Newer invitation link available/,
				expectedDetail: /newer co-owner invitation link for Madison Bikes has already been sent/
			}
		]) {
			harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/owners', () => ({
				status: 403,
				body: {
					error: terminalCase.error,
					code: terminalCase.code,
					canRenew: false,
					groupName: 'Madison Bikes'
				}
			}));
			await gotoReady(
				confirmPage,
				`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo)}&__fid=${confirm409Id}&__case=${terminalCase.code}`
			);
			await confirmPage.waitForSelector('[role="alert"]');
			const terminalText = await confirmPage.locator('[role="alert"]').textContent();
			assert.match(terminalText || '', terminalCase.expectedHeadline);
			assert.match(terminalText || '', terminalCase.expectedDetail);
			assert.equal(await confirmPage.locator('#resend-email').count(), 0);
			const terminalRadius = await confirmPage.evaluate(() => {
				const el = document.querySelector('[role="alert"]');
				return el ? getComputedStyle(el).borderTopLeftRadius : '';
			});
			assert.equal(terminalRadius, '0px');
		}

		// 5b. /auth/confirm when hosted OTP succeeds at minute 20 after 15m HMAC expired (HTTP 403 code: 'invite_expired', canRenew: true) offers inline <24h renewal
		/** @type {any} */
		let capturedRenewBody = null;
		harness.apiHandlers.set('/api/v1/auth/login', (_req, rawBody) => {
			capturedRenewBody = JSON.parse(rawBody || '{}');
			return {
				status: 200,
				body: {
					message: 'Magic link sent. Please check your email.',
					inviteTtlMinutes: 15
				}
			};
		});
		harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/owners', () => ({
			status: 403,
			body: {
				error: 'Invitation has expired.',
				code: 'invite_expired',
				canRenew: true,
				groupName: 'Madison Bikes'
			}
		}));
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

		// 5c-revoked: If owner was removed or invite consumed before <24h resend, /auth/confirm hides resend form and renders terminal alert
		harness.apiHandlers.set('/api/v1/auth/login', () => ({
			status: 403,
			body: {
				error: 'This co-owner invitation is no longer active.',
				code: 'invite_revoked'
			}
		}));
		await gotoReady(
			confirmPage,
			`${harness.origin}/auth/confirm?token_hash=expired-token&type=email&return_to=${encodeURIComponent(ownerReturnTo20m)}&__fid=${expiredOtpUnder24hFixtureId}`
		);
		await confirmPage.waitForSelector('[role="alert"]');
		await confirmPage.getByRole('button', { name: 'Resend Magic Link' }).click();
		await confirmPage.waitForFunction(() => !document.getElementById('resend-email'), null, {
			timeout: 10_000
		});
		const resendRevokedText = await confirmPage.locator('[role="alert"]').textContent();
		assert.match(resendRevokedText || '', /Invitation is no longer active/);
		assert.equal(await confirmPage.locator('#resend-email').count(), 0);
		harness.apiHandlers.delete('/api/v1/auth/login');

		// 5d. /auth/confirm on HTTP 200 owner invite redemption within 15m (e.g. minute 10) redirects to /groups/[slug]/manage/presence
		harness.apiHandlers.set('/api/groups/madison-bikes-inc-madison-wi/owners', () => ({
			status: 200,
			body: { ok: true, slug: 'madison-bikes-inc-madison-wi' }
		}));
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
		harness.apiHandlers.set('/api/v1/auth/login', (_req, rawBody) => {
			capturedFallbackBody = JSON.parse(rawBody || '{}');
			return {
				status: 200,
				body: { message: 'Magic link sent.' }
			};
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
		await context.close();
	} finally {
		harness.apiHandlers.clear();
		await browser.close();
	}
});

test('generic /api/v1/[...table] blocks group_owner_invites across GET/POST/PUT/DELETE (including CAS query filters) and invite routes fail closed (503) if migration RPCs are absent', async () => {
	const apiConfig = await harness.vite.ssrLoadModule('/src/lib/apiConfig.js');
	assert.equal(apiConfig.ALLOWED_API_TABLES.includes('group_owner_invites'), false);

	const genericTableSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/api/v1/[...table]/+server.js'),
		'utf8'
	);
	assert.match(
		genericTableSource,
		/WRITE_PROTECTED_TABLES\s*=\s*new Set\([^)]*'group_owner_invites'/
	);
	assert.match(
		genericTableSource,
		/INSERT_PROTECTED_TABLES\s*=\s*new Set\([^)]*'group_owner_invites'/
	);

	const genericTableRoute = await harness.vite.ssrLoadModule(
		'/src/routes/api/v1/[...table]/+server.js'
	);
	const emptyCookies = {
		get() {
			return undefined;
		},
		getAll() {
			return [];
		},
		set() {},
		delete() {}
	};

	for (const tableParam of [
		'group-owner-invites',
		'group_owner_invites',
		'group-owner-invites/00000000-0000-0000-0000-000000000001'
	]) {
		const getRes = await genericTableRoute.GET({
			params: { table: tableParam },
			url: new URL(`https://3fp.org/api/v1/${tableParam}?select=*`),
			cookies: emptyCookies
		});
		assert.equal(getRes.status, 403);

		const postRes = await genericTableRoute.POST({
			params: { table: tableParam },
			url: new URL(`https://3fp.org/api/v1/${tableParam}`),
			cookies: emptyCookies,
			request: new Request(`https://3fp.org/api/v1/${tableParam}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ invited_email: 'attacker@example.com' })
			})
		});
		assert.equal(postRes.status, 403);

		const putRes = await genericTableRoute.PUT({
			params: {
				table: tableParam.includes('/')
					? tableParam
					: `${tableParam}/00000000-0000-0000-0000-000000000001`
			},
			url: new URL(
				`https://3fp.org/api/v1/${tableParam}/00000000-0000-0000-0000-000000000001?revoked_at=is.null`
			),
			cookies: emptyCookies,
			request: new Request(`https://3fp.org/api/v1/${tableParam}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ revoked_at: null })
			})
		});
		assert.equal(putRes.status, 403);

		const deleteRes = await genericTableRoute.DELETE({
			params: { table: tableParam },
			url: new URL(`https://3fp.org/api/v1/${tableParam}?invited_email=eq.attacker@example.com`),
			cookies: emptyCookies
		});
		assert.equal(deleteRes.status, 403);
	}

	// Pre-migration missing-RPC (PGRST202) fail-closed 503 on write paths + graceful 200 SSR load fallback
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	const confirmServer = await harness.vite.ssrLoadModule(
		'/src/routes/auth/confirm/+page.server.js'
	);
	const removeOwnerMod = await harness.vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/owners/remove/+server.js'
	);
	const revokeInviteMod = await harness.vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/owners/invites/revoke/+server.js'
	);
	const managerCookies = {
		get: (/** @type {string} */ name) =>
			name === 'sb_session' ? JSON.stringify({ access_token: 'manager-token' }) : undefined
	};
	const missingRpcServiceMock = {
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
				then(/** @type {any} */ onFulfilled) {
					if (table === 'group_members') {
						return Promise.resolve({
							data: [{ user_id: 'manager-1', role: 'owner' }],
							error: null
						}).then(onFulfilled);
					}
					return Promise.resolve({ data: [], error: null }).then(onFulfilled);
				},
				async maybeSingle() {
					if (table === 'groups') {
						return {
							data: {
								id: 'grp-madison-1',
								slug: 'madison-bikes-inc-madison-wi',
								name: 'Madison Bikes'
							},
							error: null
						};
					}
					if (table === 'profiles') {
						return {
							data: { user_id: 'manager-1', email: 'owner@madisonbikes.org', admin: false },
							error: null
						};
					}
					return {
						data: null,
						error: {
							code: '42P01',
							message: 'relation "public.group_owner_invites" does not exist'
						}
					};
				}
			};
		},
		async rpc(fnName) {
			return {
				data: null,
				error: {
					code: 'PGRST202',
					message: `Could not find the function public.${fnName} in the schema cache`
				}
			};
		}
	};

	const preMigrationMint = await invites.authorizeOwnerInviteLogin({
		cookies: emptyCookies,
		ownerSlug: 'madison-bikes-inc-madison-wi',
		suppliedOwnerInvite: '',
		email: 'coowner@madisonbikes.org',
		requireManagerImpl: async () => ({
			ok: true,
			group: { id: 'grp-madison-1', slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' },
			userId: 'manager-1',
			serviceSupabase: missingRpcServiceMock
		}),
		getServiceSupabase: () => missingRpcServiceMock,
		secretOverride: TEST_SECRET
	});
	assert.equal(preMigrationMint.ok, false);
	assert.equal(preMigrationMint.status, 503);

	const sampleToken = invites.createOwnerInviteState({
		inviteId: randomUUID(),
		nonce: 'nonce_premig_check_0123456',
		groupId: 'grp-madison-1',
		groupSlug: 'madison-bikes-inc-madison-wi',
		groupName: 'Madison Bikes',
		invitedEmail: 'coowner@madisonbikes.org',
		inviterUserId: 'manager-1',
		secretOverride: TEST_SECRET
	});

	const preMigrationRedeem = await invites.redeemGroupOwnerInvite({
		serviceSupabase: missingRpcServiceMock,
		group: { id: 'grp-madison-1', slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' },
		user: { id: 'invitee-1', email: 'coowner@madisonbikes.org' },
		inviteToken: sampleToken,
		secretOverride: TEST_SECRET
	});
	assert.equal(preMigrationRedeem.ok, false);
	assert.equal(preMigrationRedeem.status, 503);

	globalThis.__SERVICE_SUPABASE_FACTORY = () => missingRpcServiceMock;
	try {
		const removeMissingRpcRes = await removeOwnerMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request(
				'https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners/remove',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ user_id: 'invitee-1' })
				}
			),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.90'
		});
		assert.equal(removeMissingRpcRes.status, 503);

		const revokeMissingRpcRes = await revokeInviteMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request(
				'https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners/invites/revoke',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ email: 'coowner@madisonbikes.org' })
				}
			),
			cookies: managerCookies,
			getClientAddress: () => '198.51.100.91'
		});
		assert.equal(revokeMissingRpcRes.status, 503);

		const returnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(sampleToken)}`;
		const confirmLoadResult = await confirmServer.load({
			url: new URL(`https://3fp.org/auth/confirm?return_to=${encodeURIComponent(returnTo)}`)
		});
		assert.deepEqual(confirmLoadResult.contextGroup, {
			slug: 'madison-bikes-inc-madison-wi',
			name: 'Madison Bikes'
		});
		assert.equal(confirmLoadResult.ownerInviteTerminalCode, null);
	} finally {
		delete globalThis.__SERVICE_SUPABASE_FACTORY;
	}
});
