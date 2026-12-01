import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import path, { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { build as viteBuild } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const STORAGE_KEY = 'sb-127-auth-token';

const TEST_USER = {
	id: '11111111-1111-4111-8111-111111111111',
	aud: 'authenticated',
	role: 'authenticated',
	email: 'alex.rider@3fp.org',
	email_confirmed_at: '2026-10-01T00:00:00.000Z',
	app_metadata: { provider: 'email', providers: ['email'] },
	user_metadata: { full_name: 'Alex Rider' },
	created_at: '2026-10-01T00:00:00.000Z',
	updated_at: '2026-10-01T00:00:00.000Z'
};

/** @type {string} */
let activeMockOrigin = 'http://127.0.0.1';

/** @type {Record<string, any>} */
globalThis.__LAYOUT_TEST_SUPABASE_ORIGIN__ = () => activeMockOrigin;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'virtual:layout-session-env'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve(ROOT_DIR, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === 'virtual:layout-session-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const PUBLIC_SUPABASE_ANON_KEY = 'mock-anon-key';
					export const SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role';
					export const PUBLIC_SUPABASE_URL = globalThis.__LAYOUT_TEST_SUPABASE_ORIGIN__();
				`
			};
		}
		return nextLoad(url, context);
	}
});

/**
 * @param {string} sub
 * @param {number} expSecondsFromNow
 * @param {string} marker
 */
function makeJwt(sub, expSecondsFromNow = 3600, marker = 'valid-jwt') {
	const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
	const payload = Buffer.from(
		JSON.stringify({
			sub,
			email: TEST_USER.email,
			role: 'authenticated',
			aud: 'authenticated',
			exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
			marker
		})
	).toString('base64url');
	return `${header}.${payload}.${marker}`;
}

/**
 * @param {{
 *   valid?: boolean;
 *   expiredAccessToken?: boolean;
 *   marker?: string;
 * }} [options]
 */
function buildStoredSession({
	valid = true,
	expiredAccessToken = false,
	marker = valid ? 'valid-jwt' : 'rejected-jwt'
} = {}) {
	const expOffset = expiredAccessToken ? -120 : 3600;
	const expiresAt = Math.floor(Date.now() / 1000) + expOffset;
	return JSON.stringify({
		access_token: makeJwt(TEST_USER.id, expOffset, marker),
		token_type: 'bearer',
		expires_in: 3600,
		expires_at: expiresAt,
		refresh_token: valid ? 'valid-refresh-token' : 'rejected-refresh-token',
		user: TEST_USER
	});
}

/**
 * @param {string | undefined} cookieHeader
 * @returns {Record<string, string>}
 */
function parseCookieHeader(cookieHeader) {
	/** @type {Record<string, string>} */
	const cookies = {};
	if (!cookieHeader) return cookies;
	for (const part of cookieHeader.split(';')) {
		const idx = part.indexOf('=');
		if (idx <= 0) continue;
		const key = part.slice(0, idx).trim();
		const val = part.slice(idx + 1).trim();
		if (key) {
			cookies[key] = decodeURIComponent(val);
		}
	}
	return cookies;
}

/**
 * @returns {string[]}
 */
function findCachedPlaywrightShells() {
	const cacheRoot =
		process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0'
			? process.env.PLAYWRIGHT_BROWSERS_PATH
			: path.join(homedir(), '.cache', 'ms-playwright');
	if (!existsSync(cacheRoot)) return [];
	try {
		const entries = readdirSync(cacheRoot).sort().reverse();
		/** @type {string[]} */
		const paths = [];
		for (const entry of entries) {
			if (entry.startsWith('chromium_headless_shell-')) {
				paths.push(
					path.join(cacheRoot, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
					path.join(cacheRoot, entry, 'chrome-linux', 'headless_shell')
				);
			} else if (entry.startsWith('chromium-')) {
				paths.push(
					path.join(cacheRoot, entry, 'chrome-linux64', 'chrome'),
					path.join(cacheRoot, entry, 'chrome-linux', 'chrome')
				);
			}
		}
		return paths;
	} catch {
		return [];
	}
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2',
		'--renderer-process-limit=1'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch (error) {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			if (process.env.CI) {
				throw error;
			}
			t.skip('No Chromium or Chrome executable available for Playwright layout session test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/**
 * @typedef {{
 *   origin: string;
 *   server: http.Server;
 *   state: {
 *     revokeAuthTokens: boolean;
 *     transientUserStatus: number | null;
 *     transientTokenStatus: number | null;
 *     forcedSessionPostStatuses: number[];
 *     sessionRequests: Array<{ method: string; status: number }>;
 *     logoutRequests: number;
 *     tokenRefreshRequests: number;
 *     refreshPageDataCalls: number;
 *     navigatedPaths: string[];
 *   };
 *   resetState: () => void;
 * }} LayoutSessionTestHarness
 */

/** @type {LayoutSessionTestHarness | null} */
let sharedHarness = null;
/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/** @type {string[] | null} */
let cachedPlaywrightTestBasenames = null;

function getSiblingPlaywrightTestBasenames() {
	if (cachedPlaywrightTestBasenames) return cachedPlaywrightTestBasenames;
	try {
		const serverDir = resolve(ROOT_DIR, 'src/lib/server');
		cachedPlaywrightTestBasenames = readdirSync(serverDir)
			.filter((name) => name.endsWith('.test.js'))
			.filter((name) => {
				try {
					return readFileSync(path.join(serverDir, name), 'utf8').includes("from 'playwright'");
				} catch {
					return false;
				}
			});
	} catch {
		cachedPlaywrightTestBasenames = [];
	}
	return cachedPlaywrightTestBasenames;
}

/**
 * Waits briefly if another parallel `node --test` worker is running a headless
 * Chrome/Chromium suite so multiple browsers do not contend on sandbox
 * RLIMIT_MEMLOCK / file-descriptor limits.
 */
async function waitForConcurrentBrowsersToSettle() {
	if (!existsSync('/proc')) return;
	const selfPid = String(process.pid);
	const playwrightBasenames = getSiblingPlaywrightTestBasenames();
	const deadline = Date.now() + 180_000;
	while (Date.now() < deadline) {
		let activeHeadlessBrowser = false;
		try {
			for (const entry of readdirSync('/proc')) {
				if (!/^\d+$/.test(entry) || entry === selfPid) continue;
				try {
					const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
					const isActiveChromium =
						cmdline.includes('--remote-debugging-pipe') &&
						(cmdline.includes('chrome') ||
							cmdline.includes('chromium') ||
							cmdline.includes('headless_shell'));
					const isSiblingPlaywrightWorker =
						cmdline.includes('--test-isolation=process') &&
						playwrightBasenames.some((basename) => cmdline.includes(basename));
					if (isActiveChromium || isSiblingPlaywrightWorker) {
						activeHeadlessBrowser = true;
						break;
					}
				} catch {
					// Process exited between readdir and read
				}
			}
		} catch {
			return;
		}
		if (!activeHeadlessBrowser) return;
		await new Promise((r) => setTimeout(r, 250));
	}
}

/**
 * @param {any} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	await waitForConcurrentBrowsersToSettle();
	sharedBrowser = await launchChromiumOrSkip(t);
	return sharedBrowser;
}

before(async () => {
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
	const origin = `http://127.0.0.1:${address.port}`;
	activeMockOrigin = origin;

	const { DELETE: deleteAuthSession, POST: postAuthSession } =
		await import('../../routes/api/auth/session/+server.js');

	const state = {
		revokeAuthTokens: false,
		/** @type {number | null} */
		transientUserStatus: null,
		/** @type {number | null} */
		transientTokenStatus: null,
		/** @type {number[]} */
		forcedSessionPostStatuses: [],
		/** @type {Array<{ method: string; status: number }>} */
		sessionRequests: [],
		logoutRequests: 0,
		tokenRefreshRequests: 0,
		refreshPageDataCalls: 0,
		/** @type {string[]} */
		navigatedPaths: []
	};

	const resetState = () => {
		state.revokeAuthTokens = false;
		state.transientUserStatus = null;
		state.transientTokenStatus = null;
		state.forcedSessionPostStatuses = [];
		state.sessionRequests = [];
		state.logoutRequests = 0;
		state.tokenRefreshRequests = 0;
		state.refreshPageDataCalls = 0;
		state.navigatedPaths = [];
	};

	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:harness-state.svelte.js': `
			const initial = window.__INITIAL_HARNESS_STATE__ || {
				href: window.location.href,
				layoutData: {
					user: null,
					userProfile: null,
					ownedGroups: [],
					claimedCodes: [],
					isAdmin: false,
					isMicrosite: false,
					turnstileEnabled: false
				},
				pageData: {
					currentUser: null,
					turnstileEnabled: false
				}
			};
			export const harnessState = $state({
				url: new URL(initial.href),
				layoutData: initial.layoutData,
				pageData: initial.pageData,
				error: null
			});
			export async function syncHarnessPagePayload(targetUrl) {
				const nextUrl = targetUrl ? new URL(targetUrl, window.location.origin) : new URL(window.location.href);
				const kind = targetUrl ? 'goto' : 'refresh';
				const res = await fetch(
					'/__test/page-data?path=' +
						encodeURIComponent(nextUrl.pathname + nextUrl.search) +
						'&kind=' +
						encodeURIComponent(kind),
					{ credentials: 'same-origin' }
				);
				const payload = await res.json();
				if (targetUrl) {
					history.replaceState(history.state, '', nextUrl.pathname + nextUrl.search + nextUrl.hash);
				}
				harnessState.url = new URL(window.location.href);
				harnessState.layoutData = payload.layoutData;
				harnessState.pageData = payload.pageData;
			}
		`,
		'$app/state': `
			import { harnessState } from 'virtual:harness-state.svelte.js';
			export const page = {
				get url() {
					return harnessState.url;
				},
				get data() {
					return harnessState.pageData;
				},
				get error() {
					return harnessState.error;
				}
			};
		`,
		'$app/navigation': `
			import { harnessState, syncHarnessPagePayload } from 'virtual:harness-state.svelte.js';
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export function replaceState(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
					harnessState.url = new URL(window.location.href);
				}
			}
			export async function refreshAll() {
				await syncHarnessPagePayload(null);
			}
			export async function goto(url) {
				await syncHarnessPagePayload(String(url));
			}
			window.__HARNESS_CLIENT_GOTO__ = goto;
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'mock-anon-key';
			export const PUBLIC_SUPABASE_URL = '${origin}';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = '${origin}';
		`,
		'#lib/themeLoader': `
			export async function loadThemeStyles() {}
		`,
		'#lib/components/ai/LazyGlobalAssistant.svelte': `
			<script>
				let { userId = null, pathname = '/' } = $props();
			</script>
			<div data-testid="lazy-assistant-stub" data-user-id={userId ?? ''} data-pathname={pathname}></div>
		`,
		'virtual:RootLayoutHarnessShell.svelte': `
			<script>
				import RootLayout from '${resolve(ROOT_DIR, 'src/routes/+layout.svelte')}';
				import { harnessState } from 'virtual:harness-state.svelte.js';
			</script>
			<RootLayout data={harnessState.layoutData}>
				<div data-testid="child-route-path">{harnessState.url.pathname}</div>
				<div data-testid="child-user-id">{harnessState.pageData?.currentUser?.id ?? 'anonymous'}</div>
			</RootLayout>
		`,
		'virtual:root-layout-entry': `
			import { mount } from 'svelte';
			import RootLayoutHarnessShell from 'virtual:RootLayoutHarnessShell.svelte';
			mount(RootLayoutHarnessShell, {
				target: document.getElementById('app')
			});
			window.__LAYOUT_TEST_MOUNTED__ = true;
		`
	};

	const buildResult = await viteBuild({
		root: ROOT_DIR,
		configFile: false,
		logLevel: 'silent',
		resolve: {
			conditions: ['browser', 'import', 'module', 'default'],
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		build: {
			write: false,
			minify: false,
			target: 'esnext',
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:root-layout-entry',
				output: {
					format: 'es',
					codeSplitting: false,
					entryFileNames: 'harness-bundle.js'
				}
			}
		},
		plugins: [
			{
				name: 'root-layout-session-virtual-modules',
				enforce: 'pre',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					if (id.endsWith('/src/app.css') || id === '../app.css') {
						return '\0virtual:minimal-layout-css.css';
					}
					return null;
				},
				load(id) {
					if (id === '\0virtual:minimal-layout-css.css') {
						return '.hidden{display:none}@media(min-width:768px){.md\\:hidden{display:none}.md\\:block{display:block}}';
					}
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		]
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: /** @type {any} */ (buildResult).output;
	const jsChunk = outputs.find((/** @type {any} */ item) => item.type === 'chunk');
	assert.ok(jsChunk?.code, 'Expected bundled +layout.svelte client chunk');
	const bundledJs = String(jsChunk.code);

	/**
	 * @param {http.IncomingMessage} req
	 * @returns {boolean}
	 */
	function hasValidSessionCookie(req) {
		const cookies = parseCookieHeader(req.headers.cookie);
		if (!cookies.sb_session) return false;
		try {
			const parsed = JSON.parse(cookies.sb_session);
			const token = String(parsed?.access_token || '');
			return !state.revokeAuthTokens && token.includes('valid-jwt');
		} catch {
			return false;
		}
	}

	/**
	 * @param {boolean} authenticated
	 */
	function buildServerPayloads(authenticated) {
		const serverUser = authenticated ? TEST_USER : null;
		return {
			layoutData: {
				user: serverUser,
				userProfile: authenticated
					? {
							user_id: TEST_USER.id,
							full_name: 'Alex Rider',
							email: TEST_USER.email,
							admin: false
						}
					: null,
				ownedGroups: [],
				claimedCodes: [],
				isAdmin: false,
				isMicrosite: false,
				turnstileEnabled: false
			},
			pageData: {
				currentUser: serverUser,
				turnstileEnabled: false
			}
		};
	}

	/**
	 * @param {http.IncomingMessage} req
	 * @returns {Promise<Buffer>}
	 */
	function readRawBody(req) {
		return new Promise((resolveBody, rejectBody) => {
			/** @type {Buffer[]} */
			const chunks = [];
			req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
			req.on('end', () => resolveBody(Buffer.concat(chunks)));
			req.on('error', rejectBody);
		});
	}

	let rateLimitClientIndex = 1;

	handleRequest = async (req, res) => {
		const url = new URL(req.url || '/', origin);

		if (url.pathname === '/robots.txt') {
			res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
			res.end('User-agent: *\nDisallow:\n');
			return;
		}

		// Mock Supabase Auth endpoints used by both browser supabase-js and server /api/auth/session
		if (url.pathname === '/auth/v1/user') {
			if (state.transientUserStatus !== null) {
				res.writeHead(state.transientUserStatus, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ message: 'Upstream auth temporarily unavailable' }));
				return;
			}
			const authHeader = String(req.headers.authorization || '');
			if (!state.revokeAuthTokens && authHeader.includes('valid-jwt')) {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(TEST_USER));
			} else {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ message: 'Invalid or expired JWT' }));
			}
			return;
		}

		if (url.pathname === '/auth/v1/logout') {
			state.logoutRequests += 1;
			res.writeHead(204);
			res.end();
			return;
		}

		if (url.pathname === '/auth/v1/token') {
			state.tokenRefreshRequests += 1;
			const rawBody = (await readRawBody(req)).toString('utf8');
			if (state.transientTokenStatus !== null) {
				if (state.transientTokenStatus === 0) {
					req.socket.destroy();
					return;
				}
				res.writeHead(state.transientTokenStatus, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ message: 'Auth token refresh temporarily unavailable' }));
				return;
			}
			if (state.revokeAuthTokens || rawBody.includes('rejected-refresh')) {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						error: 'invalid_grant',
						error_description: 'Invalid Refresh Token'
					})
				);
				return;
			}
			const freshToken = makeJwt(TEST_USER.id, 3600, 'valid-jwt');
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					access_token: freshToken,
					token_type: 'bearer',
					expires_in: 3600,
					expires_at: Math.floor(Date.now() / 1000) + 3600,
					refresh_token: 'valid-refresh-token',
					user: TEST_USER
				})
			);
			return;
		}

		// Real SvelteKit /api/auth/session POST & DELETE route handlers
		if (
			url.pathname === '/api/auth/session' &&
			(req.method === 'POST' || req.method === 'DELETE')
		) {
			if (req.method === 'POST' && state.forcedSessionPostStatuses.length > 0) {
				const forcedStatus = /** @type {number} */ (state.forcedSessionPostStatuses.shift());
				state.sessionRequests.push({ method: 'POST', status: forcedStatus });
				if (forcedStatus === 0) {
					req.socket.destroy();
					return;
				}
				res.writeHead(forcedStatus, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'Forced status response' }));
				return;
			}

			const bodyBuffer = req.method === 'POST' ? await readRawBody(req) : undefined;
			/** @type {string[]} */
			const setCookieHeaders = [];
			const clientIp = `198.51.100.${(rateLimitClientIndex++ % 240) + 1}`;
			const webRequest = new Request(url.toString(), {
				method: req.method,
				headers: /** @type {Record<string, string>} */ ({
					...(req.headers['content-type']
						? { 'content-type': String(req.headers['content-type']) }
						: {})
				}),
				body: bodyBuffer && bodyBuffer.length > 0 ? new Uint8Array(bodyBuffer) : undefined
			});
			const event = /** @type {any} */ ({
				request: webRequest,
				url,
				getClientAddress: () => clientIp,
				cookies: {
					set(name, value, options = {}) {
						const parts = [`${name}=${encodeURIComponent(value)}`];
						if (options.path) parts.push(`Path=${options.path}`);
						if (options.httpOnly) parts.push('HttpOnly');
						if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
						if (typeof options.maxAge === 'number') parts.push(`Max-Age=${options.maxAge}`);
						setCookieHeaders.push(parts.join('; '));
					},
					delete(name, options = {}) {
						const parts = [`${name}=`, 'Max-Age=0'];
						if (options.path) parts.push(`Path=${options.path}`);
						setCookieHeaders.push(parts.join('; '));
					}
				}
			});

			const response =
				req.method === 'POST' ? await postAuthSession(event) : await deleteAuthSession(event);
			const responseText = await response.text();
			state.sessionRequests.push({ method: req.method, status: response.status });
			if (setCookieHeaders.length > 0) {
				res.setHeader('Set-Cookie', setCookieHeaders);
			}
			res.writeHead(response.status, { 'Content-Type': 'application/json' });
			res.end(responseText);
			return;
		}

		if (url.pathname === '/api/profile') {
			if (!hasValidSessionCookie(req)) {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'Unauthorized' }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					profile: {
						user_id: TEST_USER.id,
						full_name: 'Alex Rider',
						email: TEST_USER.email,
						admin: false
					},
					claimedCodes: ['AZ-3FP-101'],
					canManageSms: false
				})
			);
			return;
		}

		if (url.pathname === '/api/v1/group-members' || url.pathname === '/api/v1/groups') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ data: [] }));
			return;
		}

		if (url.pathname === '/__test/page-data') {
			const kind = url.searchParams.get('kind') || 'refresh';
			const targetPath = url.searchParams.get('path') || '/';
			if (kind === 'goto') {
				state.navigatedPaths.push(targetPath);
			} else {
				state.refreshPageDataCalls += 1;
			}
			const payloads = buildServerPayloads(hasValidSessionCookie(req));
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(payloads));
			return;
		}

		if (url.pathname === '/__harness/bundle.js') {
			res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
			res.end(bundledJs);
			return;
		}

		if (
			url.pathname.endsWith('.webp') ||
			url.pathname.endsWith('.png') ||
			url.pathname.endsWith('.ico')
		) {
			res.writeHead(204);
			res.end();
			return;
		}

		const forceStaleServerAuth = url.searchParams.get('staleServerAuth') === '1';
		const initialPayloads = buildServerPayloads(forceStaleServerAuth || hasValidSessionCookie(req));
		const initialStateJson = JSON.stringify({
			href: url.toString(),
			...initialPayloads
		}).replace(/</g, '\\u003c');

		const rawHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
	<head>
		<meta charset="utf-8" />
		<style>.hidden{display:none}@media(min-width:768px){.md\\:hidden{display:none}.md\\:block{display:block}}</style>
	</head>
	<body>
		<div id="app"></div>
		<script>window.__INITIAL_HARNESS_STATE__ = ${initialStateJson};</script>
		<script type="module" src="/__harness/bundle.js"></script>
	</body>
</html>`;
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
		res.end(rawHtml);
	};

	sharedHarness = {
		origin,
		server,
		state,
		resetState
	};
});

after(async () => {
	if (sharedBrowser) {
		const browserToClose = sharedBrowser;
		sharedBrowser = null;
		await browserToClose.close().catch(() => {});
	}
	if (!sharedHarness) return;
	const { server } = sharedHarness;
	sharedHarness = null;
	await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
});

/**
 * @param {import('playwright').Browser} browser
 * @param {string} rawSessionJson
 * @param {(ctx: { context: import('playwright').BrowserContext; page: import('playwright').Page }) => Promise<void>} fn
 */
async function withSeededSessionPage(browser, rawSessionJson, fn) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	await context.addInitScript(
		([key, value]) => {
			if (!window.sessionStorage.getItem('__LAYOUT_TEST_SEEDED__')) {
				window.sessionStorage.setItem('__LAYOUT_TEST_SEEDED__', '1');
				window.localStorage.setItem(key, value);
			}
		},
		[STORAGE_KEY, rawSessionJson]
	);
	const page = await context.newPage();
	try {
		await fn({ context, page });
	} finally {
		await context.close();
	}
}

test('+layout.svelte clears local session on explicit 401/403 rejected credentials during hydration and open-login', async (t) => {
	assert.ok(sharedHarness, 'Expected shared Vite harness');
	const { origin, state, resetState } = sharedHarness;
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	// 1a. Explicit 401 rejected credentials during initial hydration clears localStorage, deletes cookie, and refreshes stale server state
	await withSeededSessionPage(browser, buildStoredSession({ valid: false }), async ({ page }) => {
		resetState();
		await page.goto(`${origin}/ride/new?staleServerAuth=1`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__LAYOUT_TEST_MOUNTED__),
			null,
			{
				timeout: 15000
			}
		);
		await page.waitForFunction((key) => window.localStorage.getItem(key) === null, STORAGE_KEY, {
			timeout: 10000
		});
		await page.waitForFunction(
			() => document.querySelector('[data-testid="child-user-id"]')?.textContent === 'anonymous',
			null,
			{ timeout: 10000 }
		);

		assert.ok(
			state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 401),
			`Expected POST /api/auth/session -> 401, got ${JSON.stringify(state.sessionRequests)}`
		);
		assert.ok(
			state.sessionRequests.some((entry) => entry.method === 'DELETE' && entry.status === 200),
			'Expected DELETE /api/auth/session after 401 rejection'
		);
		assert.equal(
			state.refreshPageDataCalls >= 1,
			true,
			'Expected stale server-authenticated page data to refresh after 401 rejection'
		);
		assert.equal(await page.locator('button[aria-label="Open profile menu"]').count(), 0);
		await page
			.locator('header')
			.getByRole('button', { name: /Log in/i })
			.waitFor({
				state: 'visible',
				timeout: 5000
			});
	});

	// 1b. Explicit 403 rejected credentials on open-login while +layout.svelte holds authenticated user clears local session and opens login
	await withSeededSessionPage(
		browser,
		buildStoredSession({ valid: true }),
		async ({ context, page }) => {
			resetState();
			await page.goto(`${origin}/ride/new`, { waitUntil: 'domcontentloaded' });
			await page.locator('button[aria-label="Open profile menu"]').waitFor({ timeout: 10000 });
			await page.waitForFunction(
				(expectedId) =>
					document.querySelector('[data-testid="child-user-id"]')?.textContent === expectedId,
				TEST_USER.id,
				{ timeout: 10000 }
			);

			// Revoke credentials and force explicit 403 on next POST /api/auth/session, expire cookie, and dispatch open-login
			state.revokeAuthTokens = true;
			state.forcedSessionPostStatuses = [403];
			await context.clearCookies();
			await page.evaluate(() => {
				window.dispatchEvent(
					new CustomEvent('open-login', {
						detail: { returnTo: '/ride/new', message: 'Sign in to create a ride.' }
					})
				);
			});

			await page.locator('#login-email').waitFor({ state: 'visible', timeout: 10000 });
			const clearedAfter403 = await page.evaluate(
				(key) => window.localStorage.getItem(key),
				STORAGE_KEY
			);
			assert.equal(
				clearedAfter403,
				null,
				'Local session must be cleared after explicit 403 rejection'
			);
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 403),
				'Expected POST /api/auth/session -> 403 during open-login'
			);
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'DELETE' && entry.status === 200),
				'Expected DELETE /api/auth/session after 403 rejection'
			);
		}
	);

	// 1c. Rejected refresh_token (400 invalid_grant) with expired access_token clears localStorage and refreshes stale server state
	await withSeededSessionPage(
		browser,
		buildStoredSession({ valid: false, expiredAccessToken: true }),
		async ({ page }) => {
			resetState();
			await page.goto(`${origin}/profile?staleServerAuth=1`, { waitUntil: 'domcontentloaded' });
			await page.waitForFunction((key) => window.localStorage.getItem(key) === null, STORAGE_KEY, {
				timeout: 10000
			});
			await page.waitForFunction(
				() => document.querySelector('[data-testid="child-user-id"]')?.textContent === 'anonymous',
				null,
				{ timeout: 10000 }
			);
			assert.equal(state.tokenRefreshRequests >= 1, true);
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'DELETE' && entry.status === 200),
				'Expected DELETE /api/auth/session when expired access_token + rejected refresh_token clears session'
			);
			assert.equal(state.refreshPageDataCalls >= 1, true);
		}
	);
});

test('+layout.svelte preserves and retries a still-valid session across transport and 5xx transient failures', async (t) => {
	assert.ok(sharedHarness, 'Expected shared Vite harness');
	const { origin, state, resetState } = sharedHarness;
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	// 2a. Transport failure (TCP socket reset) followed by 503 upstream failure preserves localStorage session and retries automatically via +layout.svelte
	await withSeededSessionPage(browser, buildStoredSession({ valid: true }), async ({ page }) => {
		resetState();
		state.forcedSessionPostStatuses.push(0);
		state.transientUserStatus = 503;

		await page.goto(`${origin}/profile`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__LAYOUT_TEST_MOUNTED__),
			null,
			{
				timeout: 15000
			}
		);

		const deadline503 = Date.now() + 8000;
		while (
			Date.now() < deadline503 &&
			!state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 503)
		) {
			await new Promise((r) => setTimeout(r, 50));
		}

		assert.equal(
			state.sessionRequests[0]?.status,
			0,
			`First POST /api/auth/session should fail at transport layer, got ${JSON.stringify(state.sessionRequests)}`
		);
		assert.ok(
			state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 503),
			`Expected retry #1 to receive HTTP 503 from /api/auth/session, got ${JSON.stringify(state.sessionRequests)}`
		);

		const preservedDuringTransient = await page.evaluate(
			(key) => window.localStorage.getItem(key),
			STORAGE_KEY
		);
		assert.ok(
			preservedDuringTransient,
			'Valid browser session must be preserved in localStorage across transport and 503 failures'
		);
		assert.equal(
			state.sessionRequests.some((entry) => entry.method === 'DELETE'),
			false,
			'Must NOT send DELETE /api/auth/session on transport or 503 transient failure'
		);
		assert.equal(
			state.logoutRequests,
			0,
			'Must NOT sign out of Supabase on transport or 503 transient failure'
		);
		await page.locator('button[aria-label="Open profile menu"]').waitFor({ timeout: 5000 });

		// Restore upstream auth -> scheduled backoff retry in +layout.svelte syncs cookie, refreshes pageData, and loads header profile
		state.transientUserStatus = null;
		await page.waitForFunction(
			(expectedId) =>
				document.querySelector('[data-testid="child-user-id"]')?.textContent === expectedId,
			TEST_USER.id,
			{ timeout: 10000 }
		);
		await page
			.locator('button[aria-label="Open profile menu"]', { hasText: 'Alex Rider' })
			.waitFor({
				timeout: 5000
			});
		assert.equal(
			state.sessionRequests.some((entry) => entry.method === 'DELETE'),
			false,
			'No DELETE /api/auth/session should occur during transient recovery'
		);
		assert.ok(
			state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 200),
			'Expected scheduled retry to succeed with POST /api/auth/session -> 200'
		);
		assert.equal(state.refreshPageDataCalls >= 1, true);
	});

	// 2b. 503 outage on ?auth=required&returnTo=%2Fvolunteer%2Fhosted preserves session and recovers immediately on window 'online' event
	await withSeededSessionPage(browser, buildStoredSession({ valid: true }), async ({ page }) => {
		resetState();
		state.transientUserStatus = 503;

		await page.goto(`${origin}/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted`, {
			waitUntil: 'domcontentloaded'
		});
		const deadlineRedirect503 = Date.now() + 8000;
		while (
			Date.now() < deadlineRedirect503 &&
			!state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 503)
		) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.equal(new URL(page.url()).pathname, '/volunteer');
		assert.ok(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY));
		assert.equal(
			state.sessionRequests.some((entry) => entry.method === 'DELETE'),
			false
		);

		// Restore upstream and dispatch 'online' recovery event
		state.transientUserStatus = null;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await page.waitForFunction(
			() =>
				document.querySelector('[data-testid="child-route-path"]')?.textContent ===
				'/volunteer/hosted',
			null,
			{ timeout: 10000 }
		);
		await page.waitForFunction(
			(expectedId) =>
				document.querySelector('[data-testid="child-user-id"]')?.textContent === expectedId,
			TEST_USER.id,
			{ timeout: 10000 }
		);
		assert.ok(state.navigatedPaths.includes('/volunteer/hosted'));
	});

	// 2c & 2d. Expired access_token + valid refresh_token across transport reset & 503 /auth/v1/token outage, plus post-cookie-expiry client navigation
	await withSeededSessionPage(
		browser,
		buildStoredSession({ valid: true, expiredAccessToken: true }),
		async ({ context, page }) => {
			resetState();
			state.transientTokenStatus = 0;

			await page.goto(`${origin}/profile`, { waitUntil: 'domcontentloaded' });
			const deadlineTokenTransport = Date.now() + 8000;
			while (Date.now() < deadlineTokenTransport && state.tokenRefreshRequests < 1) {
				await new Promise((r) => setTimeout(r, 50));
			}
			state.transientTokenStatus = 503;
			const countBefore503 = state.tokenRefreshRequests;
			const deadlineToken503 = Date.now() + 8000;
			while (Date.now() < deadlineToken503 && state.tokenRefreshRequests <= countBefore503) {
				await new Promise((r) => setTimeout(r, 50));
			}
			const preservedRefreshSession = await page.evaluate(
				(key) => window.localStorage.getItem(key),
				STORAGE_KEY
			);
			assert.ok(
				preservedRefreshSession && preservedRefreshSession.includes('valid-refresh-token'),
				'Valid refresh_token must remain in localStorage when /auth/v1/token fails transiently with transport reset and 503'
			);
			assert.equal(
				state.sessionRequests.some((entry) => entry.method === 'DELETE'),
				false
			);

			// Restore /auth/v1/token without reloading -> retry in +layout.svelte mints fresh access_token and hydrates in place
			state.transientTokenStatus = null;
			await page.evaluate(() => window.dispatchEvent(new Event('online')));
			await page.waitForFunction(
				(expectedId) =>
					document.querySelector('[data-testid="child-user-id"]')?.textContent === expectedId,
				TEST_USER.id,
				{ timeout: 10000 }
			);
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 200),
				'Preserved refresh_token should mint a fresh access_token and sync sb_session automatically once outage clears'
			);

			// 2d. open-login during a transient 502/transport failure preserves local session and recovers via visibilitychange
			resetState();
			await context.clearCookies();
			state.forcedSessionPostStatuses = [502];
			await page.evaluate(() => {
				window.dispatchEvent(
					new CustomEvent('open-login', {
						detail: { returnTo: '/profile', message: 'Sign in to view your profile.' }
					})
				);
			});
			const deadlineOpenLogin502 = Date.now() + 8000;
			while (
				Date.now() < deadlineOpenLogin502 &&
				!state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 502)
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(
				await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY),
				'open-login must preserve valid localStorage session on transient 502 failure'
			);
			assert.equal(
				state.sessionRequests.some((entry) => entry.method === 'DELETE'),
				false,
				'open-login must NOT delete sb_session on transient 502 failure'
			);
			assert.equal(await page.locator('#login-email').isVisible(), false);

			await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
			const deadlineOpenLogin200 = Date.now() + 8000;
			while (
				Date.now() < deadlineOpenLogin200 &&
				(!state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 200) ||
					state.refreshPageDataCalls < 1)
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 200),
				'Visibility recovery after transient open-login failure should sync sb_session'
			);
			assert.equal(
				state.refreshPageDataCalls >= 1,
				true,
				'Transient open-login retry should preserve forceRefresh: true and refresh page data'
			);

			// 2e. Post-cookie-expiry client navigation reconciles server mismatch automatically through +layout.svelte
			resetState();
			await context.clearCookies();
			await page.evaluate(async () => {
				await /** @type {any} */ (window).__HARNESS_CLIENT_GOTO__('/ride/new');
			});
			await page.waitForFunction(
				(expectedId) =>
					document.querySelector('[data-testid="child-route-path"]')?.textContent === '/ride/new' &&
					document.querySelector('[data-testid="child-user-id"]')?.textContent === expectedId,
				TEST_USER.id,
				{ timeout: 10000 }
			);
			assert.ok(
				state.sessionRequests.some((entry) => entry.method === 'POST' && entry.status === 200),
				'Client navigation with expired sb_session cookie should re-sync session through +layout.svelte'
			);
		}
	);
});
