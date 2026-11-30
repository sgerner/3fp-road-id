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
const TEST_SECRET = 'test-owner-invite-hmac-secret-60m';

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
		server: { middlewareMode: true, hmr: { server } }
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

test('groupOwnerInvites aligns TTL to 60 minutes, stores groupName + origIat, redeems at minutes 15-59, and caps resend renewals at 24 hours', async () => {
	const invites = await harness.vite.ssrLoadModule('/src/lib/server/groupOwnerInvites.js');
	const configToml = readFileSync(resolve(ROOT_DIR, 'supabase/config.toml'), 'utf8');
	const otpMatch = configToml.match(/otp_expiry\s*=\s*(\d+)/);
	assert.ok(otpMatch, 'Expected otp_expiry in supabase/config.toml');
	assert.equal(invites.OWNER_INVITE_TTL_MS, Number(otpMatch[1]) * 1000);
	assert.equal(invites.OWNER_INVITE_TTL_MS, 60 * 60 * 1000);
	assert.equal(OWNER_INVITE_TTL_MINUTES, 60);
	assert.equal(invites.OWNER_INVITE_MAX_RESEND_WINDOW_MS, OWNER_INVITE_RESEND_CAP_MS);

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

	const clientHint = parseUntrustedOwnerInviteHint(token, { now: t0 + 30 * 60 * 1000 });
	assert.equal(clientHint?.groupSlug, 'madison-bikes-inc-madison-wi');
	assert.equal(clientHint?.groupName, 'Madison Bikes');
	assert.equal(clientHint?.invitedEmail, 'coowner@madisonbikes.org');
	assert.equal(clientHint?.isResendWindowExpired, false);

	// Redeemable across the full 60-minute window (minute 15, minute 30, minute 59)
	for (const minute of [15, 30, 59]) {
		const verified = invites.verifyOwnerInviteState(token, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + minute * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		assert.equal(verified.ok, true, `Expected invite to redeem at minute ${minute}`);
		assert.equal(verified.payload.groupName, 'Madison Bikes');
		assert.equal(verified.payload.origIat, Math.floor(t0 / 1000));
	}

	// Expired at minute 61 for direct redemption
	assert.equal(
		invites.verifyOwnerInviteState(token, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: t0 + 61 * 60 * 1000,
			secretOverride: TEST_SECRET
		}).ok,
		false
	);

	// Valid for renewal at hour 2 and hour 23.5
	const tRenew = t0 + 23.5 * 60 * 60 * 1000;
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

	// Renewed token minted at 23.5h remains redeemable 45m later (24.25h from t0) within its 60m OTP window
	assert.equal(
		invites.verifyOwnerInviteState(renewedToken, {
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			userEmail: 'coowner@madisonbikes.org',
			now: tRenew + 45 * 60 * 1000,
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

	// 1. Manager mints initial 60m invite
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

	// 2. Branded club email names the club and 60-minute window and wraps cleanly with branding helpers
	const emailPayload = invites.buildGroupOwnerInviteEmail({
		group: sampleGroup,
		siteConfig: {
			site_title: 'Madison Bikes',
			theme_colors: { surface: '#0f172a', secondary: '#7c3aed', accent: '#d7f205' }
		},
		invitedEmail: 'coowner@madisonbikes.org',
		origin: 'https://3fp.org'
	});
	assert.equal(emailPayload.to, 'coowner@madisonbikes.org');
	assert.match(emailPayload.subject, /Madison Bikes/);
	assert.match(emailPayload.text, /60 minutes/);
	assert.match(emailPayload.html, /60 minutes/);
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

	assert.equal(typeof origCreateService, 'function');

	/** @type {any} */ (globalThis).__SERVICE_SUPABASE_FACTORY = () => ({
		from(table) {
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
					return [{ user_id: 'manager-1', role: 'owner' }];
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
				eq() {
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
		// Manager invite issues 60-minute owner_invite and delivers club-branded email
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
		const sentEmails = /** @type {any[]} */ (/** @type {any} */ (globalThis).__SENT_SERVER_EMAILS);
		assert.equal(sentEmails.length, 1, 'Expected club-branded invite email');
		assert.equal(sentEmails[0].to, 'coowner@madisonbikes.org');
		assert.match(sentEmails[0].subject, /Madison Bikes/);
		assert.match(sentEmails[0].html, /60 minutes/);

		// Redeeming a co-owner invite minted 30 minutes ago (between minute 15 and 59) succeeds with HTTP 200 on POST /api/groups/[slug]/owners
		const ownersMod = await harness.vite.ssrLoadModule(
			'/src/routes/api/groups/[slug]/owners/+server.js'
		);
		const token30mOld = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 30 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const redeemRes = await ownersMod.POST({
			params: { slug: 'madison-bikes-inc-madison-wi' },
			request: new Request('https://3fp.org/api/groups/madison-bikes-inc-madison-wi/owners', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inviteToken: token30mOld })
			}),
			cookies: {
				get: (/** @type {string} */ name) =>
					name === 'sb_session' ? JSON.stringify({ access_token: 'invitee-token' }) : undefined
			},
			getClientAddress: () => '198.51.100.44'
		});
		assert.equal(redeemRes.status, 200);
		const redeemJson = await redeemRes.json();
		assert.deepEqual(redeemJson, { ok: true, slug: 'madison-bikes-inc-madison-wi' });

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
		const renewRes = await authLoginMod.POST({
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: 'coowner@madisonbikes.org',
					createProfile: true,
					returnTo: validRenewalReturnTo
				})
			}),
			cookies: { get: () => undefined },
			getClientAddress: () => '198.51.100.42',
			fetch
		});
		assert.equal(renewRes.status, 200);
		assert.ok(capturedOtpArgs?.options?.emailRedirectTo, 'Expected signInWithOtp emailRedirectTo');
		const redirectConfirmUrl = new URL(capturedOtpArgs.options.emailRedirectTo);
		const renewedReturnTo = redirectConfirmUrl.searchParams.get('return_to') || '';
		const renewedUrl = new URL(renewedReturnTo, 'https://3fp.org');
		assert.ok(renewedUrl.searchParams.get('owner_invite'));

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
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();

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
		await page.goto(
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${unclaimedGuestId}#claim-heading`
		);
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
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
		await page.route('**/api/groups/madison-bikes-inc-madison-wi/claim', async (route) => {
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
		await page.goto(
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${signedInUnclaimedId}#claim-heading`
		);
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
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
		await page.goto(
			`${harness.origin}/groups/madison-bikes-inc-madison-wi?claim=1&__fid=${alreadyClaimedId}#claim-heading`
		);
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
		const ownerBannerText = await page.locator('#claim-heading').textContent();
		assert.match(ownerBannerText || '', /already has an owner/i);
		const ownerBannerRadius = await page.evaluate(() => {
			const section = document.getElementById('claim-heading')?.closest('section');
			return section ? getComputedStyle(section).borderTopLeftRadius : '';
		});
		assert.equal(ownerBannerRadius, '0px');

		// 4. /auth/confirm on HTTP 409 stops redirecting, renders role="alert" naming club, and links to /groups/[slug]
		const confirm409Id = harness.registerFixture({
			entry: 'virtual:auth-confirm-entry',
			data: {
				turnstileEnabled: false,
				contextGroup: { slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
			}
		});
		const claimReturnTo =
			'/groups/madison-bikes-inc-madison-wi?auto_claim_group=madison-bikes-inc-madison-wi';
		await page.goto(
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(claimReturnTo)}&__fid=${confirm409Id}`
		);
		await page.waitForSelector('[role="alert"]');
		const alert409Text = await page.locator('[role="alert"]').textContent();
		assert.match(alert409Text || '', /Madison Bikes/);
		assert.match(alert409Text || '', /already been claimed/i);
		const groupLink409 = await page
			.getByRole('link', { name: 'View Madison Bikes' })
			.getAttribute('href');
		assert.equal(groupLink409, '/groups/madison-bikes-inc-madison-wi');
		const replacedOn409 = await page.evaluate(
			() => /** @type {any} */ (window).__REPLACED_LOCATIONS || []
		);
		assert.deepEqual(replacedOn409, [], 'Expected zero redirects on HTTP 409');

		// 5. /auth/confirm on HTTP 403 owner invite failure stops redirecting (no ?auth=forbidden) and links to /groups/[slug]
		await page.route('**/api/groups/madison-bikes-inc-madison-wi/owners', async (route) => {
			await route.fulfill({
				status: 403,
				contentType: 'application/json',
				body: JSON.stringify({
					error: 'Invitation is invalid or expired.',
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
		await page.goto(
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo)}&__fid=${confirm409Id}`
		);
		await page.waitForSelector('[role="alert"]');
		const alert403Text = await page.locator('[role="alert"]').textContent();
		assert.match(alert403Text || '', /Madison Bikes/);
		assert.match(alert403Text || '', /invalid or expired/i);
		const alert403Radius = await page.evaluate(() => {
			const el = document.querySelector('[role="alert"]');
			return el ? getComputedStyle(el).borderTopLeftRadius : '';
		});
		assert.equal(alert403Radius, '0px');
		const replacedOn403 = await page.evaluate(
			() => /** @type {any} */ (window).__REPLACED_LOCATIONS || []
		);
		assert.deepEqual(replacedOn403, [], 'Expected zero redirects on HTTP 403');

		// 5b. /auth/confirm on HTTP 200 owner invite redemption (e.g. minute 30) redirects to /groups/[slug]/manage/presence
		await page.unroute('**/api/groups/madison-bikes-inc-madison-wi/owners');
		await page.route('**/api/groups/madison-bikes-inc-madison-wi/owners', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true, slug: 'madison-bikes-inc-madison-wi' })
			});
		});
		const invite30m = invites.createOwnerInviteState({
			groupId: 'grp-madison-1',
			groupSlug: 'madison-bikes-inc-madison-wi',
			groupName: 'Madison Bikes',
			invitedEmail: 'coowner@madisonbikes.org',
			inviterUserId: 'manager-1',
			now: Date.now() - 30 * 60 * 1000,
			secretOverride: TEST_SECRET
		});
		const ownerReturnTo30m = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(invite30m)}`;
		await page.goto(
			`${harness.origin}/auth/confirm?token_hash=valid-token&type=email&return_to=${encodeURIComponent(ownerReturnTo30m)}&__fid=${confirm409Id}`
		);
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__REPLACED_LOCATIONS?.length)
		);
		const replacedOn200 = await page.evaluate(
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
		await page.route('**/api/v1/auth/login', async (route) => {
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
				contextGroup: { slug: 'madison-bikes-inc-madison-wi', name: 'Madison Bikes' }
			},
			mocks: {
				verifyOtpError: 'Email link is invalid or has expired'
			}
		});
		const over24hReturnTo = `/groups/madison-bikes-inc-madison-wi/manage/presence?auto_add_owner=madison-bikes-inc-madison-wi&owner_invite=${encodeURIComponent(over24hInvite)}`;
		await page.goto(
			`${harness.origin}/auth/confirm?token_hash=expired-token&type=email&return_to=${encodeURIComponent(over24hReturnTo)}&__fid=${over24hFixtureId}`
		);
		await page.waitForSelector('[role="alert"]');
		const fallbackBtn = page.getByRole('button', { name: 'Send Standard Sign-In Link' });
		assert.equal(await fallbackBtn.isVisible(), true);
		await fallbackBtn.click();
		await page.waitForSelector('[role="status"]');
		assert.equal(capturedFallbackBody?.email, 'coowner@madisonbikes.org');
		assert.equal(capturedFallbackBody?.returnTo, '/groups/madison-bikes-inc-madison-wi');
		assert.equal(String(capturedFallbackBody?.returnTo || '').includes('auto_add_owner'), false);
	} finally {
		await browser.close();
	}
});
