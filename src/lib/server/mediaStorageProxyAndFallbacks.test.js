import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path, { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { build as buildVite } from 'vite';
import { renderLearnMarkdown } from '../learn/markdown.js';
import { listWikiArchiveEditorAssets, readWikiArchiveAsset } from './wikiArchive.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {{ publicFetchCalls: string[], rateLimitResponse: Response | null }} */
globalThis.__mediaProxyTestHarness = {
	publicFetchCalls: [],
	rateLimitResponse: null
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalized = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const SUPABASE_URL = "";'
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_SUPABASE_URL = "";'
			};
		}
		if (normalized === '#lib/server/security') {
			return {
				shortCircuit: true,
				url: `data:text/javascript,${encodeURIComponent(`
					export function enforceRateLimit() {
						return globalThis.__mediaProxyTestHarness.rateLimitResponse;
					}
					export async function fetchPublicHttp(url, init) {
						globalThis.__mediaProxyTestHarness.publicFetchCalls.push(url);
						if (typeof globalThis.__mediaProxyPublicFetchImpl === 'function') {
							return globalThis.__mediaProxyPublicFetchImpl(url, init);
						}
						throw new Error('Unexpected fetchPublicHttp call for ' + url);
					}
					export async function readResponseBuffer(response, maxBytes) {
						const buf = Buffer.from(await response.arrayBuffer());
						if (buf.byteLength > maxBytes) return null;
						return buf;
					}
				`)}`
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve(ROOT_DIR, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const { GET: getMediaImage } = await import('../../routes/api/media/image/+server.js');

/**
 * @param {URL} url
 */
function callGetMediaImage(url) {
	return getMediaImage(/** @type {any} */ ({ url, request: new Request(url) }));
}

/** @type {Buffer} */
let samplePngBuffer;

before(async () => {
	samplePngBuffer = await sharp({
		create: {
			width: 48,
			height: 32,
			channels: 3,
			background: { r: 255, g: 214, b: 0 }
		}
	})
		.png()
		.toBuffer();
});

test('GET /api/media/image rejects retired *.supabase.co URLs with HTTP 404 and rewrites PUBLIC_SUPABASE_URL public storage URLs to SUPABASE_URL without calling fetchPublicHttp', async () => {
	const originalFetch = globalThis.fetch;
	const prevSupabaseUrl = process.env.SUPABASE_URL;
	const prevPublicSupabaseUrl = process.env.PUBLIC_SUPABASE_URL;
	/** @type {string[]} */
	const internalFetchCalls = [];
	globalThis.__mediaProxyTestHarness.publicFetchCalls = [];

	process.env.SUPABASE_URL = 'http://kong.internal:8000';
	process.env.PUBLIC_SUPABASE_URL = 'https://api.3fp.org';

	globalThis.fetch = async (input) => {
		const target = String(input);
		internalFetchCalls.push(target);
		return new Response(new Uint8Array(samplePngBuffer), {
			status: 200,
			headers: {
				'content-type': 'image/png',
				'content-length': String(samplePngBuffer.byteLength)
			}
		});
	};

	try {
		const legacyUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent(
					'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/ride-media/sunset.png?v=1'
				) +
				'&width=640&quality=68'
		);
		const legacyRes = await callGetMediaImage(legacyUrl);
		assert.equal(legacyRes.status, 404);
		assert.equal(legacyRes.headers.get('cache-control'), 'public, max-age=300');

		const configuredPublicUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://api.3fp.org/storage/v1/object/public/group-assets/logo.png') +
				'&width=160&height=160&quality=68'
		);
		const publicRes = await callGetMediaImage(configuredPublicUrl);
		assert.equal(publicRes.status, 200);
		assert.equal(publicRes.headers.get('content-type'), 'image/webp');

		assert.deepEqual(internalFetchCalls, [
			'http://kong.internal:8000/storage/v1/object/public/group-assets/logo.png'
		]);
		assert.deepEqual(globalThis.__mediaProxyTestHarness.publicFetchCalls, []);
	} finally {
		globalThis.fetch = originalFetch;
		if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
		else process.env.SUPABASE_URL = prevSupabaseUrl;
		if (prevPublicSupabaseUrl === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prevPublicSupabaseUrl;
	}
});

test('GET /api/media/image falls back to PUBLIC_SUPABASE_URL when SUPABASE_URL is unset and strictly blocks non-public or traversal storage paths', async () => {
	const originalFetch = globalThis.fetch;
	const prevSupabaseUrl = process.env.SUPABASE_URL;
	const prevPublicSupabaseUrl = process.env.PUBLIC_SUPABASE_URL;
	/** @type {string[]} */
	const internalFetchCalls = [];
	globalThis.__mediaProxyTestHarness.publicFetchCalls = [];
	globalThis.__mediaProxyPublicFetchImpl = async () => new Response('Not found', { status: 404 });

	delete process.env.SUPABASE_URL;
	process.env.PUBLIC_SUPABASE_URL = 'https://supabase.3fp.org';

	globalThis.fetch = async (input) => {
		internalFetchCalls.push(String(input));
		return new Response(new Uint8Array(samplePngBuffer), {
			status: 200,
			headers: {
				'content-type': 'image/png',
				'content-length': String(samplePngBuffer.byteLength)
			}
		});
	};

	try {
		const fallbackUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent(
					'https://supabase.3fp.org/storage/v1/object/public/learn-media/guide.png'
				)
		);
		const okRes = await callGetMediaImage(fallbackUrl);
		assert.equal(okRes.status, 200);
		assert.deepEqual(internalFetchCalls, [
			'https://supabase.3fp.org/storage/v1/object/public/learn-media/guide.png'
		]);

		// Blocked sources: retired supabase.co host, non-Supabase host claiming /storage/v1/object/public/, traversal, private/rest paths
		const blockedSources = [
			'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/guide.png',
			'https://evil.example.com/storage/v1/object/public/ride-media/probe.png',
			'https://supabase.3fp.org/rest/v1/profiles?select=*',
			'https://supabase.3fp.org/storage/v1/object/authenticated/private/secret.png',
			'https://supabase.3fp.org/storage/v1/object/public/%2e%2e/sign/secret.png',
			'https://user:pass@supabase.3fp.org/storage/v1/object/public/ride-media/a.png'
		];

		for (const badSrc of blockedSources) {
			const beforeInternalCount = internalFetchCalls.length;
			const reqUrl = new URL(`http://localhost/api/media/image?src=${encodeURIComponent(badSrc)}`);
			const res = await callGetMediaImage(reqUrl);
			assert.notEqual(res.status, 200, `Expected non-200 for ${badSrc}`);
			assert.equal(
				internalFetchCalls.length,
				beforeInternalCount,
				`Expected zero internal fetch calls for ${badSrc}`
			);
		}
	} finally {
		globalThis.fetch = originalFetch;
		delete globalThis.__mediaProxyPublicFetchImpl;
		if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
		else process.env.SUPABASE_URL = prevSupabaseUrl;
		if (prevPublicSupabaseUrl === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prevPublicSupabaseUrl;
	}
});

test('GET /api/media/image preserves HTTP 400/415/502, caches missing buckets and HTTP 402 hosts as HTTP 404 with cache-control', async () => {
	const originalFetch = globalThis.fetch;
	const prevSupabaseUrl = process.env.SUPABASE_URL;
	const prevPublicSupabaseUrl = process.env.PUBLIC_SUPABASE_URL;

	process.env.SUPABASE_URL = 'http://kong.internal:8000';
	process.env.PUBLIC_SUPABASE_URL = 'https://api.3fp.org';
	globalThis.__mediaProxyTestHarness.publicFetchCalls = [];

	try {
		// 400 for unsupported host
		const badHostUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://untrusted.example.net/photo.jpg')
		);
		const badHostRes = await callGetMediaImage(badHostUrl);
		assert.equal(badHostRes.status, 400);

		// 415 for SVG response from internal storage
		globalThis.fetch = async () =>
			new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
				status: 200,
				headers: { 'content-type': 'image/svg+xml' }
			});
		const svgUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://api.3fp.org/storage/v1/object/public/group-assets/vector.svg')
		);
		const svgRes = await callGetMediaImage(svgUrl);
		assert.equal(svgRes.status, 415);

		// 404 with 5-minute cache-control when internal storage returns 404 for a missing object
		globalThis.fetch = async () => new Response('Missing object', { status: 404 });
		const missingUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://api.3fp.org/storage/v1/object/public/ride-media/missing.png')
		);
		const missingRes = await callGetMediaImage(missingUrl);
		assert.equal(missingRes.status, 404);
		assert.equal(missingRes.headers.get('cache-control'), 'public, max-age=300');

		// 502 preserved for genuine upstream 5xx server failures
		globalThis.fetch = async () => new Response('Upstream error', { status: 503 });
		const serverErrorUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://api.3fp.org/storage/v1/object/public/group-assets/temp.png')
		);
		const serverErrorRes = await callGetMediaImage(serverErrorUrl);
		assert.equal(serverErrorRes.status, 502);

		// Retired *.supabase.co requests return HTTP 404 with 5-minute cache-control and zero upstream calls
		let internalBucketCalls = 0;
		globalThis.fetch = async () => {
			internalBucketCalls += 1;
			return new Response(
				JSON.stringify({
					statusCode: '404',
					error: 'Bucket not found',
					message: 'Bucket not found'
				}),
				{ status: 400, headers: { 'content-type': 'application/json' } }
			);
		};
		let retiredHostPublicCalls = 0;
		globalThis.__mediaProxyPublicFetchImpl = async () => {
			retiredHostPublicCalls += 1;
			return new Response('Payment Required', { status: 402 });
		};
		const firstRetiredUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent(
					'https://retired-bucket-test.supabase.co/storage/v1/object/public/empty-bucket/first.png'
				)
		);
		const firstRetiredRes = await callGetMediaImage(firstRetiredUrl);
		assert.equal(firstRetiredRes.status, 404);
		assert.equal(firstRetiredRes.headers.get('cache-control'), 'public, max-age=300');
		assert.equal(internalBucketCalls, 0);
		assert.equal(retiredHostPublicCalls, 0);

		const secondRetiredUrl = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent(
					'https://retired-bucket-test.supabase.co/storage/v1/object/public/empty-bucket/second.png'
				)
		);
		const secondRetiredRes = await callGetMediaImage(secondRetiredUrl);
		assert.equal(secondRetiredRes.status, 404);
		assert.equal(secondRetiredRes.headers.get('cache-control'), 'public, max-age=300');
		assert.equal(internalBucketCalls, 0);
		assert.equal(retiredHostPublicCalls, 0);

		// External allowlisted host returning HTTP 402 sets RESTRICTED_HOST_CACHE_CONTROL and caches HTTP 404
		let externalCalls = 0;
		globalThis.__mediaProxyPublicFetchImpl = async () => {
			externalCalls += 1;
			return new Response('Quota exceeded', { status: 402 });
		};
		const external402Url = new URL(
			'http://localhost/api/media/image?src=' +
				encodeURIComponent('https://quota-test.files.cdn.printful.com/files/preview.png')
		);
		const first402 = await callGetMediaImage(external402Url);
		assert.equal(first402.status, 404);
		assert.equal(first402.headers.get('cache-control'), 'public, max-age=300');
		assert.equal(externalCalls, 1);

		const cached402 = await callGetMediaImage(external402Url);
		assert.equal(cached402.status, 404);
		assert.equal(cached402.headers.get('cache-control'), 'public, max-age=300');
		assert.equal(externalCalls, 1);
	} finally {
		globalThis.fetch = originalFetch;
		delete globalThis.__mediaProxyPublicFetchImpl;
		if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
		else process.env.SUPABASE_URL = prevSupabaseUrl;
		if (prevPublicSupabaseUrl === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prevPublicSupabaseUrl;
	}
});

// ── Browser harness for 375x667 HTTP 502 fallback & scroll stability verification ──

const LEGACY_STORAGE_BASE = 'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public';
const ACTIVE_STORAGE_BASE = 'https://supabase.3fp.org/storage/v1/object/public';

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, requestedMediaUrls: string[], close: () => Promise<void> } | null} */
let sharedHarness = null;

function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		path.join(os.homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !existsSync(baseDir)) continue;
		try {
			const entries = readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					paths.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

async function ensureHarness() {
	if (sharedHarness) return sharedHarness;

	const routeEntries = {
		'/': '/src/routes/+page.svelte',
		'/ride': '/src/routes/ride/+page.svelte',
		'/ride/tempe-twilight': '/src/routes/ride/[slug]/+page.svelte',
		'/groups': '/src/routes/groups/+page.svelte',
		'/groups/tempe-bike': '/src/routes/groups/[slug]/+page.svelte',
		'/groups/tempe-bike/assets': '/src/routes/groups/[slug]/assets/+page.svelte',
		'/groups/tempe-bicycle-action-group/membership':
			'/src/routes/groups/[slug]/membership/+page.svelte',
		'/learn/safe-passing': '/src/routes/learn/[slug]/+page.svelte',
		'/learn/volunteers': '/src/routes/learn/[slug]/+page.svelte',
		'/learn/new': '/src/routes/learn/new/+page.svelte',
		'/learn/volunteers/edit': '/src/routes/learn/[slug]/edit/+page.svelte',
		'/tempe-microsite/gallery': '/src/routes/[siteSlug]/gallery/+page.svelte'
	};

	const routeKeys = Object.keys(routeEntries);
	const routeImports = routeKeys
		.map((key, idx) => `import Route_${idx} from '${routeEntries[key]}';`)
		.join('\n');
	const routeMapEntries = routeKeys
		.map((key, idx) => `${JSON.stringify(key)}: Route_${idx}`)
		.join(',\n');

	const virtualModules = {
		'$app/state': `
			import { createSubscriber } from 'svelte/reactivity';
			let notifyUrlChange = () => {};
			const subscribeUrl = createSubscriber((update) => {
				notifyUrlChange = update;
				return () => {
					notifyUrlChange = () => {};
				};
			});
			globalThis.__notifyUrlChange = () => notifyUrlChange();
			export const navigating = {
				to: null,
				from: null,
				type: null,
				willUnload: false,
				delta: null,
				complete: null
			};
			export const page = {
				get url() {
					subscribeUrl();
					return new URL(globalThis.__ROUTE_HREF || window.location.href);
				},
				get data() {
					subscribeUrl();
					return globalThis.__PAGE_DATA || {};
				},
				error: null
			};
		`,
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto(href, opts = {}) {
				const resolved = new URL(href, window.location.origin);
				globalThis.__ROUTE_HREF = resolved.href;
				if (opts?.replaceState || opts?.replace) {
					window.history.replaceState(null, '', resolved.pathname + resolved.search + resolved.hash);
				} else {
					window.history.pushState(null, '', resolved.pathname + resolved.search + resolved.hash);
				}
				globalThis.__LAST_GOTO = resolved.pathname + resolved.search + resolved.hash;
				globalThis.__notifyUrlChange?.();
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const resolved = new URL(url, window.location.origin);
				globalThis.__ROUTE_HREF = resolved.href;
				window.history.replaceState(null, '', resolved.pathname + resolved.search + resolved.hash);
				globalThis.__notifyUrlChange?.();
			}
			export function pushState(url) {
				const resolved = new URL(url, window.location.origin);
				globalThis.__ROUTE_HREF = resolved.href;
				window.history.pushState(null, '', resolved.pathname + resolved.search + resolved.hash);
				globalThis.__notifyUrlChange?.();
			}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:media-fallback-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import GroupsLayout from '/src/routes/groups/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			${routeImports}

			const ROUTE_COMPONENTS = {
				${routeMapEntries}
			};

			let activeInstance = null;

			globalThis.__renderRoute = async ({ routeKey, pathname, isMicrosite = false, useLearnLayout = false, data }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				globalThis.__LAST_GOTO = null;
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data;
				window.history.replaceState(null, '', pathname);
				globalThis.__notifyUrlChange?.();

				const RouteComponent = ROUTE_COMPONENTS[routeKey];
				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-route-leaf></div>',
					setup(target) {
						const leaf = mount(RouteComponent, {
							target,
							props: { data, form: null }
						});
						return () => unmount(leaf);
					}
				}));

				if (isMicrosite) {
					flushSync(() => {
						activeInstance = mount(RouteComponent, {
							target: appTarget,
							props: { data, form: null }
						});
					});
				} else {
					const rootChildren = useLearnLayout
						? createRawSnippet(() => ({
								render: () => '<div data-learn-slot></div>',
								setup(target) {
									const learn = mount(LearnLayout, {
										target,
										props: { children: pageSnippet }
									});
									return () => unmount(learn);
								}
							}))
						: pathname.startsWith('/groups/')
							? createRawSnippet(() => ({
									render: () => '<div data-groups-slot></div>',
									setup(target) {
										const groups = mount(GroupsLayout, {
											target,
											props: {
												data: { groupsNavUser: null, groupsNavOwnedGroups: [] },
												children: pageSnippet
											}
										});
										return () => unmount(groups);
									}
								}))
							: pageSnippet;

					flushSync(() => {
						activeInstance = mount(RootLayout, {
							target: appTarget,
							props: {
								data: {
									user: null,
									userProfile: null,
									ownedGroups: [],
									claimedCodes: [],
									isMicrosite: false,
									turnstileEnabled: false
								},
								children: rootChildren
							}
						});
					});
				}

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__MEDIA_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'media-fallback-virtual-modules',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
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
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:media-fallback-harness',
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

	const defaultRideWebp = readFileSync(resolve(ROOT_DIR, 'static/images/default-ride.webp'));
	/** @type {string[]} */
	const requestedMediaUrls = [];

	const htmlShell = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname.startsWith('/api/learn/archive/')) {
			const archiveSubpath = url.pathname.slice('/api/learn/archive/'.length);
			const archiveResult = await readWikiArchiveAsset(archiveSubpath);
			if (archiveResult.status === 200) {
				res.writeHead(200, { 'content-type': archiveResult.contentType });
				res.end(archiveResult.buffer);
				return;
			}
			res.writeHead(archiveResult.status, { 'content-type': 'text/plain; charset=utf-8' });
			res.end(archiveResult.error);
			return;
		}
		if (url.pathname === '/__harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/__harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		if (url.pathname === '/images/default-ride.webp') {
			res.writeHead(200, { 'content-type': 'image/webp' });
			res.end(defaultRideWebp);
			return;
		}
		if (
			url.pathname === '/3fp-64.webp' ||
			url.pathname === '/3fp.png' ||
			url.pathname === '/logo.png'
		) {
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end(samplePngBuffer);
			return;
		}
		if (url.pathname === '/api/media/image') {
			requestedMediaUrls.push(url.pathname + url.search);
			res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Unable to load image');
			return;
		}
		if (url.pathname.startsWith('/api/groups/') && url.pathname.endsWith('/site/instagram')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						source: 'public_profile',
						username: 'biketempe',
						posts: [
							{
								id: 'ig-1',
								permalink: 'https://instagram.com/p/abc123',
								media_url: `${LEGACY_STORAGE_BASE}/group-assets/ig-broken.jpg`,
								caption: 'Community ride roll-out'
							}
						]
					}
				})
			);
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(htmlShell);
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		requestedMediaUrls,
		close: () => new Promise((resolveClose) => server.close(() => resolveClose()))
	};
	return sharedHarness;
}

before(async () => {
	await ensureHarness();
});

after(async () => {
	await sharedBrowser?.close();
	sharedBrowser = null;
	await sharedHarness?.close();
	sharedHarness = null;
});

test('375x667 /ride keeps aspect-[16/10] frames on HTTP 502, swaps to /images/default-ride.webp with 0px scrollHeight collapse, and navigates to ?page=2 on tapping Next', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;
	const harness = await ensureHarness();

	const rides = Array.from({ length: 24 }, (_, idx) => {
		const hasPhoto = idx % 3 !== 2; // 16 cards with legacy storage photos, 8 compact text-only cards
		const isUnclaimed = idx % 2 === 0;
		return {
			id: `ride-${idx + 1}`,
			slug: `community-ride-${idx + 1}`,
			title: `Community Ride ${idx + 1}`,
			summary: 'Neighborhood safe-passing social ride open to all speeds.',
			nextOccurrenceStart: '2027-06-15T01:30:00Z',
			nextOccurrenceEnd: '2027-06-15T03:00:00Z',
			timezone: 'America/Phoenix',
			startLocationName: 'Tempe Beach Park',
			startLocationCity: 'Tempe',
			startLocationState: 'AZ',
			hostUserId: isUnclaimed ? null : 'user-1',
			hostGroupId: isUnclaimed ? null : 'group-1',
			imageUrls: hasPhoto ? [`${ACTIVE_STORAGE_BASE}/ride-media/ride-${idx + 1}.jpg`] : []
		};
	});

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();

	try {
		await page.goto(`${harness.origin}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => /** @type {any} */ (window).__MEDIA_HARNESS_READY === true);

		await page.evaluate(
			async ({ ridesData }) => {
				await globalThis.__renderRoute({
					routeKey: '/ride',
					pathname: '/ride',
					data: {
						featuredRide: ridesData[0],
						rides: ridesData,
						calendarEvents: ridesData,
						mapPoints: [],
						totalRides: 48,
						browsableRides: 48,
						defaultMonth: '2027-06',
						activeMonth: '2027-06',
						filters: { limit: 24, page: 1, view: 'list' }
					}
				});
			},
			{ ridesData: rides }
		);

		// Wait for the above-the-fold first card fallback to decode. The desktop hero
		// is not requested at this width.
		await page.waitForFunction(
			() => {
				const cardImg = document.querySelector('article .aspect-\\[16\\/10\\] img');
				return (
					cardImg instanceof HTMLImageElement &&
					cardImg.getAttribute('src') === '/images/default-ride.webp' &&
					cardImg.complete &&
					cardImg.naturalWidth > 0
				);
			},
			null,
			{ timeout: 10_000 }
		);

		const scrollBounds = await page.evaluate(async () => {
			const initialHeight = document.documentElement.scrollHeight;
			let minHeight = initialHeight;
			let maxCollapsePx = 0;
			let prevHeight = initialHeight;

			const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
			for (let y = 0; y <= maxScroll + 400; y += 220) {
				window.scrollTo(0, y);
				await new Promise((r) => setTimeout(r, 45));
				const currentHeight = document.documentElement.scrollHeight;
				if (currentHeight < minHeight) minHeight = currentHeight;
				if (prevHeight - currentHeight > maxCollapsePx) {
					maxCollapsePx = prevHeight - currentHeight;
				}
				prevHeight = currentHeight;
			}
			// Scroll right to pagination nav
			const nav = document.querySelector('nav[aria-label="Ride pages"]');
			nav?.scrollIntoView({ behavior: 'instant', block: 'center' });
			await new Promise((r) => setTimeout(r, 60));
			const finalHeight = document.documentElement.scrollHeight;
			if (prevHeight - finalHeight > maxCollapsePx) {
				maxCollapsePx = prevHeight - finalHeight;
			}
			return { initialHeight, minHeight, finalHeight, maxCollapsePx };
		});

		await page.waitForFunction(
			() => {
				const photoImgs = Array.from(
					document.querySelectorAll('article .aspect-\\[16\\/10\\] img')
				);
				return (
					photoImgs.length === 16 &&
					photoImgs.every(
						(img) =>
							img instanceof HTMLImageElement &&
							img.getAttribute('src') === '/images/default-ride.webp' &&
							img.complete &&
							img.naturalWidth > 0
					)
				);
			},
			null,
			{ timeout: 10_000 }
		);

		const scrollMetrics = await page.evaluate((bounds) => {
			const finalHeightAfterDecode = document.documentElement.scrollHeight;
			const minHeight = Math.min(bounds.minHeight, finalHeightAfterDecode);
			const maxCollapsePx = Math.max(
				bounds.maxCollapsePx,
				bounds.initialHeight - finalHeightAfterDecode
			);
			const articles = Array.from(document.querySelectorAll('article'));
			const photoCardFrames = articles.filter((el) => el.querySelector('.aspect-\\[16\\/10\\]'));
			const textOnlyCards = articles.filter((el) => !el.querySelector('.aspect-\\[16\\/10\\]'));
			const textOnlyImgs = textOnlyCards.flatMap((el) => Array.from(el.querySelectorAll('img')));

			const visibleBrokenImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
				const rect = img.getBoundingClientRect();
				return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
			});

			const allCardImgs = photoCardFrames.flatMap((el) => {
				const img = el.querySelector('img');
				if (!img) return [];
				return [
					{
						src: img.getAttribute('src'),
						naturalWidth: img.naturalWidth,
						hasScheduleBadge: Boolean(img.parentElement?.textContent?.includes('MST')),
						text: img.parentElement?.textContent || ''
					}
				];
			});

			return {
				initialHeight: bounds.initialHeight,
				minHeight,
				finalHeight: finalHeightAfterDecode,
				maxCollapsePx,
				photoCardCount: photoCardFrames.length,
				textOnlyCardCount: textOnlyCards.length,
				textOnlyImgCount: textOnlyImgs.length,
				visibleBrokenCount: visibleBrokenImgs.length,
				allCardImgs
			};
		}, scrollBounds);

		assert.equal(
			scrollMetrics.maxCollapsePx,
			0,
			'Expected 0px scrollHeight collapse during scroll'
		);
		assert.equal(scrollMetrics.minHeight, scrollMetrics.initialHeight);
		assert.equal(scrollMetrics.photoCardCount, 16);
		assert.equal(scrollMetrics.textOnlyCardCount, 8);
		assert.equal(scrollMetrics.textOnlyImgCount, 0);
		assert.equal(scrollMetrics.visibleBrokenCount, 0);
		assert.ok(
			scrollMetrics.allCardImgs.every(
				(item) => item.src === '/images/default-ride.webp' && item.naturalWidth > 0
			),
			'Expected every failed custom ride card image to swap to /images/default-ride.webp with naturalWidth > 0'
		);
		assert.ok(
			scrollMetrics.allCardImgs[0]?.text.includes('Unclaimed'),
			'Expected Unclaimed tag to remain pinned inside the aspect-[16/10] frame'
		);

		const nextButton = page.locator('nav[aria-label="Ride pages"] button', { hasText: 'Next' });
		await nextButton.click();

		const navigatedUrl = await page.evaluate(
			() => window.location.pathname + window.location.search
		);
		assert.equal(navigatedUrl, '/ride?page=2');
	} finally {
		await context.close();
	}
});

test('375x667 /ride/[slug] swaps failed hero to /images/default-ride.webp, hides broken galleries instead of rendering Photo unavailable boxes, and reads --app-header-height from .app-shell', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;
	const harness = await ensureHarness();

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();

	try {
		await page.goto(`${harness.origin}/ride/tempe-twilight`, { waitUntil: 'load' });
		await page.waitForFunction(() => /** @type {any} */ (window).__MEDIA_HARNESS_READY === true);

		// Set --app-header-height: 77px on .app-shell before mounting /ride/[slug] via a quick boot
		await page.evaluate(async () => {
			await globalThis.__renderRoute({
				routeKey: '/',
				pathname: '/',
				data: { featuredGroups: [], localRides: [] }
			});
			const shell = document.querySelector('.app-shell');
			if (shell instanceof HTMLElement) {
				shell.style.setProperty('--app-header-height', '77px');
			}
		});

		// Track IntersectionObserver rootMargin constructed by /ride/[slug]
		await page.evaluate(
			async ({ storageBase }) => {
				globalThis.__observedRootMargins = [];
				const NativeIO = window.IntersectionObserver;
				window.IntersectionObserver = class extends NativeIO {
					constructor(callback, options) {
						super(callback, options);
						if (options?.rootMargin) {
							globalThis.__observedRootMargins.push(options.rootMargin);
						}
					}
				};
				// Pre-style #app so .app-shell inherits or directly gets 77px via MutationObserver before effect runs
				const styleEl = document.createElement('style');
				styleEl.textContent = '.app-shell { --app-header-height: 77px !important; }';
				document.head.appendChild(styleEl);

				await globalThis.__renderRoute({
					routeKey: '/ride/tempe-twilight',
					pathname: '/ride/tempe-twilight',
					data: {
						canManage: false,
						currentUser: null,
						ride: {
							activity: {
								id: 'act-1',
								slug: 'tempe-twilight',
								title: 'Tempe Tuesday Twilight Roll',
								summary: 'Social evening ride around Tempe Town Lake.',
								timezone: 'America/Phoenix',
								start_location_name: 'Tempe Beach Park',
								start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
								host_user_id: null,
								host_group_id: null
							},
							rideDetails: {
								image_urls: [
									`${storageBase}/ride-media/lead-broken.jpg`,
									`${storageBase}/ride-media/gallery-broken-1.jpg`,
									`${storageBase}/ride-media/gallery-broken-2.jpg`
								],
								difficulty_levels: [{ name: 'Casual' }],
								riding_disciplines: [{ name: 'Road' }]
							},
							occurrences: [
								{
									id: 'occ-1',
									starts_at: '2027-06-15T01:30:00Z',
									ends_at: '2027-06-15T03:00:00Z',
									status: 'scheduled'
								}
							],
							hosts: [],
							rsvps: []
						}
					}
				});
			},
			{ storageBase: ACTIVE_STORAGE_BASE }
		);

		// Scroll through the page so lazy gallery images attempt to load and fail with 502
		await page.evaluate(async () => {
			for (let y = 0; y <= document.documentElement.scrollHeight; y += 250) {
				window.scrollTo(0, y);
				await new Promise((r) => setTimeout(r, 50));
			}
		});
		await page.waitForFunction(
			() => {
				const heroImg = document.querySelector('main img');
				const gallerySection = Array.from(document.querySelectorAll('section')).find((sec) =>
					sec.textContent?.includes('Route and ride vibe')
				);
				return (
					heroImg instanceof HTMLImageElement &&
					heroImg.getAttribute('src') === '/images/default-ride.webp' &&
					heroImg.complete &&
					heroImg.naturalWidth > 0 &&
					!gallerySection
				);
			},
			null,
			{ timeout: 10_000 }
		);

		const result = await page.evaluate(() => {
			const heroImg = document.querySelector('main img');
			const gallerySection = Array.from(document.querySelectorAll('section')).find((sec) =>
				sec.textContent?.includes('Route and ride vibe')
			);
			const visibleBrokenImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
				const rect = img.getBoundingClientRect();
				return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
			});

			return {
				heroSrc: heroImg?.getAttribute('src') || '',
				heroNaturalWidth: heroImg instanceof HTMLImageElement ? heroImg.naturalWidth : 0,
				hasGallerySection: Boolean(gallerySection),
				visibleBrokenCount: visibleBrokenImgs.length,
				observedRootMargins: globalThis.__observedRootMargins || []
			};
		});

		assert.equal(result.heroSrc, '/images/default-ride.webp');
		assert.ok(result.heroNaturalWidth > 0);
		assert.equal(
			result.hasGallerySection,
			false,
			'Expected broken gallery section to be hidden cleanly'
		);
		assert.equal(result.visibleBrokenCount, 0);
		assert.ok(
			result.observedRootMargins.includes('-77px 0px 0px 0px'),
			`Expected headerOffset to read 77px from .app-shell, got: ${JSON.stringify(result.observedRootMargins)}`
		);
	} finally {
		await context.close();
	}
});

test('Public pages /, /groups/[slug], /groups/[slug]/assets, /learn/[slug], and /[siteSlug]/gallery render 0 broken visible <img> elements under HTTP 502', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;
	const harness = await ensureHarness();
	const { renderLearnMarkdown } = await import('../learn/markdown.js');

	const articleBodyHtml = await renderLearnMarkdown(
		[
			'## Safe Passing Field Diagram',
			'',
			`![Protected bike lane buffer diagram](${ACTIVE_STORAGE_BASE}/learn-media/diagram-1.png)`,
			'',
			'Maintain at least three feet when overtaking people biking.'
		].join('\n')
	);

	const sampleGroup = {
		id: 'group-1',
		slug: 'tempe-bike',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Everyday safe streets across Tempe',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'United States',
		logo_url: `${ACTIVE_STORAGE_BASE}/group-assets/logo-broken.png`,
		cover_photo_url: `${ACTIVE_STORAGE_BASE}/group-assets/cover-broken.jpg`
	};

	const photoBucket = {
		slug: 'photos',
		label: 'Photos',
		asset_count: 2,
		image_assets: [
			{
				id: 'photo-1',
				title: 'Twilight Roll Start',
				href: `${ACTIVE_STORAGE_BASE}/group-assets/photo-1.jpg`
			},
			{
				id: 'photo-2',
				title: 'Bridge Crossing',
				href: `${ACTIVE_STORAGE_BASE}/group-assets/photo-2.jpg`
			}
		]
	};

	const routeCases = [
		{
			name: '/',
			routeKey: '/',
			pathname: '/',
			data: {
				siteOrigin: 'https://3fp.org',
				groupsHref: '/groups',
				heroImage: {
					src: `${ACTIVE_STORAGE_BASE}/ride-media/home-hero.jpg`,
					rideTitle: 'Sunrise Social Roll'
				},
				featuredGroups: [sampleGroup],
				localRides: [
					{
						id: 'ride-1',
						slug: 'sunrise-roll',
						title: 'Sunrise Social Roll',
						startLocationCity: 'Tempe',
						startLocationState: 'AZ',
						nextOccurrenceStart: '2027-05-12T18:30:00Z',
						imageUrls: [`${ACTIVE_STORAGE_BASE}/ride-media/next-ride.jpg`]
					}
				]
			}
		},
		{
			name: '/groups/[slug]',
			routeKey: '/groups/tempe-bike',
			pathname: '/groups/tempe-bike',
			data: {
				group: sampleGroup,
				selected: {
					group_types: ['Advocacy'],
					riding_disciplines: ['Road'],
					skill_levels: ['Casual']
				},
				asset_buckets: [photoBucket],
				news_posts: [],
				upcoming_rides: [],
				upcoming_volunteer_events: []
			}
		},
		{
			name: '/groups/[slug]/assets',
			routeKey: '/groups/tempe-bike/assets',
			pathname: '/groups/tempe-bike/assets?bucket=photos',
			data: {
				group: sampleGroup,
				can_edit: false,
				active_bucket: 'photos',
				buckets: [photoBucket]
			}
		},
		{
			name: '/learn/[slug]',
			routeKey: '/learn/safe-passing',
			pathname: '/learn/safe-passing',
			useLearnLayout: true,
			data: {
				currentUser: null,
				canEdit: false,
				viewingRevision: null,
				relatedArticles: [],
				article: {
					id: 'art-1',
					slug: 'safe-passing',
					title: 'Three Feet Safe Passing Guide',
					summary: 'How to audit and sign safe passing corridors.',
					category_name: 'Advocacy',
					category_slug: 'advocacy',
					cover_image_url: `${ACTIVE_STORAGE_BASE}/learn-media/cover-broken.jpg`,
					coverImageAlt: 'Cyclist in protected bike lane',
					last_revision_number: 1,
					estimatedReadMinutes: 3,
					headings: [
						{ id: 'safe-passing-field-diagram', text: 'Safe Passing Field Diagram', depth: 2 }
					],
					bodyHtml: articleBodyHtml,
					assets: [],
					comments: [],
					revisions: []
				}
			}
		},
		{
			name: '/[siteSlug]/gallery',
			routeKey: '/tempe-microsite/gallery',
			pathname: '/tempe-microsite/gallery',
			isMicrosite: true,
			data: {
				site: {
					group: sampleGroup,
					siteConfig: {
						site_title: 'Tempe Bike Microsite',
						hero_style: 'immersive',
						panel_style: 'glass',
						panel_tone: 'surface'
					},
					photoBucket
				}
			}
		}
	];

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();

	try {
		await page.goto(`${harness.origin}/`, { waitUntil: 'load' });
		await page.waitForFunction(() => /** @type {any} */ (window).__MEDIA_HARNESS_READY === true);

		for (const tc of routeCases) {
			harness.requestedMediaUrls.length = 0;

			await page.evaluate(async (payload) => {
				await globalThis.__renderRoute(payload);
			}, tc);

			// Scroll down to trigger lazy images
			await page.evaluate(async () => {
				for (let y = 0; y <= document.documentElement.scrollHeight; y += 240) {
					window.scrollTo(0, y);
					await new Promise((r) => setTimeout(r, 45));
				}
			});

			if (tc.name === '/[siteSlug]/gallery') {
				// Also open MicrositeGalleryLightbox and verify 0 broken <img> inside dialog
				await page.locator('button.gallery-item[data-scroll-reveal="stagger"]').first().click();
			}
			if (tc.name === '/groups/[slug]/assets') {
				await page.locator('button.photo-card').first().click();
			}

			await page.waitForFunction(
				() => {
					const visibleImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
						const style = window.getComputedStyle(img);
						if (style.display === 'none' || style.visibility === 'hidden') return false;
						const rect = img.getBoundingClientRect();
						return rect.width > 0 && rect.height > 0;
					});
					return visibleImgs.every((img) => {
						const src = img.getAttribute('src') || '';
						if (src.startsWith('/api/media/image')) return false;
						if (src.startsWith('data:image/gif')) return false;
						return img.complete && img.naturalWidth > 0;
					});
				},
				null,
				{ timeout: 10_000 }
			);

			const check = await page.evaluate((routeName) => {
				const visibleBroken = Array.from(document.querySelectorAll('img'))
					.filter((img) => {
						const style = window.getComputedStyle(img);
						if (style.display === 'none' || style.visibility === 'hidden') return false;
						const rect = img.getBoundingClientRect();
						return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
					})
					.map((img) => img.getAttribute('src'));

				return {
					routeName,
					visibleBroken,
					learnFallbackCount: document.querySelectorAll('.learn-prose-img-fallback').length,
					learnHeroFallbackRoleImgCount: document.querySelectorAll('main header [role="img"]')
						.length,
					learnHeaderHasCollapsedRulerGrid: Boolean(
						document
							.querySelector('main header')
							?.className.includes('grid-cols-[minmax(0,1fr)_2.5rem]')
					),
					homeDefaultImgs: Array.from(document.querySelectorAll('img')).filter(
						(img) => img.getAttribute('src') === '/images/default-ride.webp' && img.naturalWidth > 0
					).length,
					homePreloadImageLinks: document.querySelectorAll('link[rel="preload"][as="image"]')
						.length,
					homeHeroHas3ftFallback: Boolean(
						document.querySelector('main section .bg-secondary-500')?.textContent?.includes('3FT')
					),
					staggerButtons: document.querySelectorAll(
						'button.gallery-item[data-scroll-reveal="stagger"]'
					).length
				};
			}, tc.name);

			assert.ok(
				harness.requestedMediaUrls.length > 0,
				`Expected ${tc.name} to route storage images through /api/media/image`
			);
			assert.deepEqual(
				check.visibleBroken,
				[],
				`Expected 0 visible broken <img> on ${tc.name}, found: ${JSON.stringify(check.visibleBroken)}`
			);
			if (tc.name === '/') {
				assert.equal(
					check.homeDefaultImgs,
					1,
					'Expected / to render /images/default-ride.webp at most once (only on next-ride)'
				);
				assert.equal(
					check.homePreloadImageLinks,
					1,
					'Expected / to keep image preload for active supabase.3fp.org hero cover'
				);
				assert.equal(
					check.homeHeroHas3ftFallback,
					true,
					'Expected / hero to swap to Lane Lines 3FT fallback band on cover error'
				);
			}
			if (tc.name === '/groups/[slug]/assets') {
				assert.ok(
					harness.requestedMediaUrls.some(
						(entry) =>
							entry.includes('logo-broken.png') &&
							entry.includes('width=128') &&
							entry.includes('height=128') &&
							entry.includes('quality=68')
					),
					'Expected /groups/[slug]/assets group logo to use 128x128 q68 cache key'
				);
			}
			if (tc.name === '/learn/[slug]') {
				assert.equal(
					check.learnFallbackCount,
					1,
					'Expected failed prose <img> on /learn/[slug] to be replaced with .learn-prose-img-fallback'
				);
				assert.equal(
					check.learnHeroFallbackRoleImgCount,
					0,
					'Expected failed hero cover on /learn/[slug] not to render a fallback [role="img"] frame'
				);
				assert.equal(
					check.learnHeaderHasCollapsedRulerGrid,
					true,
					'Expected failed hero cover on /learn/[slug] to collapse into the single-column 3FT ruler header'
				);
			}
			if (tc.name === '/[siteSlug]/gallery') {
				assert.equal(
					check.staggerButtons,
					2,
					'Expected microsite gallery stagger buttons to remain preserved'
				);
			}
		}
	} finally {
		await context.close();
	}
});

test("/learn/volunteers renders kid's_bikes_donation_drive.jpg with collapsed hero, and /learn/new & /learn/[slug]/edit gate media controls until learn-media is active", async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;
	const harness = await ensureHarness();

	const volunteersMarkdown = readFileSync(
		resolve(ROOT_DIR, 'docs/3ftwiki/community/volunteers.md'),
		'utf8'
	);
	const volunteersBodyHtml = await renderLearnMarkdown(volunteersMarkdown);
	const archiveAssets = listWikiArchiveEditorAssets();

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();

	try {
		await page.goto(`${harness.origin}/`, { waitUntil: 'load' });
		await page.waitForFunction(() => /** @type {any} */ (window).__MEDIA_HARNESS_READY === true);

		// 1. /learn/volunteers with stripped dead cover_image_url (null) and real volunteers.md HTML
		await page.evaluate(
			async (payload) => {
				await globalThis.__renderRoute(payload);
			},
			{
				routeKey: '/learn/volunteers',
				pathname: '/learn/volunteers',
				useLearnLayout: true,
				data: {
					currentUser: null,
					canEdit: false,
					viewingRevision: null,
					relatedArticles: [],
					article: {
						id: 'art-volunteers',
						slug: 'volunteers',
						title: 'Volunteers',
						summary: 'Recruiting, onboarding, and celebrating event volunteers.',
						category_name: 'Community',
						category_slug: 'community',
						cover_image_url: null,
						coverImageAlt: 'Volunteers',
						last_revision_number: 2,
						estimatedReadMinutes: 5,
						headings: [],
						bodyHtml: volunteersBodyHtml,
						assets: [],
						comments: [],
						revisions: []
					}
				}
			}
		);

		await page.evaluate(async () => {
			for (let y = 0; y <= document.documentElement.scrollHeight; y += 300) {
				window.scrollTo(0, y);
				await new Promise((r) => setTimeout(r, 35));
			}
			window.scrollTo(0, 0);
		});

		await page.waitForFunction(
			() => {
				const poster = /** @type {HTMLImageElement | null} */ (
					Array.from(document.querySelectorAll('main img')).find((img) =>
						(img.getAttribute('src') || '').includes('bikes_donation_drive.jpg')
					) || null
				);
				return Boolean(poster && poster.complete && poster.naturalWidth > 0);
			},
			null,
			{ timeout: 10_000 }
		);

		const volunteersCheck = await page.evaluate(() => {
			const header = document.querySelector('main header');
			const poster = /** @type {HTMLImageElement | null} */ (
				Array.from(document.querySelectorAll('main img')).find((img) =>
					(img.getAttribute('src') || '').includes('bikes_donation_drive.jpg')
				) || null
			);
			const brokenCount = Array.from(
				/** @type {NodeListOf<HTMLImageElement>} */ (document.querySelectorAll('main img'))
			).filter((img) => img.complete && img.naturalWidth === 0).length;
			return {
				collapsedHeader: Boolean(header?.className.includes('grid-cols-[minmax(0,1fr)_2.5rem]')),
				headerImgs: header ? header.querySelectorAll('img').length : -1,
				posterNaturalWidth: poster?.naturalWidth ?? 0,
				brokenCount
			};
		});

		assert.equal(volunteersCheck.collapsedHeader, true);
		assert.equal(volunteersCheck.headerImgs, 0);
		assert.ok(
			volunteersCheck.posterNaturalWidth > 0,
			"Expected kid's_bikes_donation_drive.jpg poster to load with naturalWidth > 0"
		);
		assert.equal(volunteersCheck.brokenCount, 0);

		// 2. /learn/volunteers/edit in read-only media mode (learnMediaAvailable: false) with stale cover URL
		const baseEditorCategories = [{ slug: 'community', name: 'Community' }];
		await page.evaluate(
			async (payload) => {
				await globalThis.__renderRoute(payload);
			},
			{
				routeKey: '/learn/volunteers/edit',
				pathname: '/learn/volunteers/edit',
				useLearnLayout: true,
				data: {
					categories: baseEditorCategories,
					subcategories: [],
					recentAssets: [],
					articleAssets: [],
					learnMediaAvailable: false,
					archiveAssets,
					article: {
						id: 'art-volunteers',
						slug: 'volunteers',
						title: 'Volunteers'
					},
					initialValues: {
						title: 'Volunteers',
						slug: 'volunteers',
						summary: 'Recruiting, onboarding, and celebrating event volunteers.',
						categoryName: 'Community',
						subcategorySlug: '',
						coverImageUrl:
							'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/covers/volunteers.jpg',
						coverImageAlt: '',
						editorMode: 'markdown',
						bodyMarkdown: '## Volunteer Onboarding\n\nWelcome to the crew.',
						changeSummary: ''
					}
				}
			}
		);

		await page.locator('[role="status"]', { hasText: 'Media uploads paused' }).waitFor();

		const editPausedSnapshot = await page.evaluate(() => {
			const buttons = Array.from(document.querySelectorAll('button, label')).map((el) =>
				(el.textContent || '').replace(/\s+/g, ' ').trim()
			);
			const statusBanner = Array.from(document.querySelectorAll('[role="status"]')).find((el) =>
				(el.textContent || '').includes('Media uploads paused')
			);
			const bannerStyle = statusBanner ? window.getComputedStyle(statusBanner) : null;
			const dropzone = document.querySelector('.cover-media-dropzone');
			const coverInput = /** @type {HTMLInputElement | null} */ (
				document.querySelector('input[name="coverImageUrl"]')
			);
			const brokenPreviewImgs = Array.from(
				document.querySelectorAll('.cover-media-field img')
			).length;

			return {
				hasUploadPhoto: buttons.some(
					(text) => text.includes('Upload photo') || text.includes('Replace photo')
				),
				hasCreateCoverArt: buttons.some((text) => text.includes('Create cover art')),
				hasSelectFiles: buttons.some((text) => text.includes('Select files')),
				hasRemoveBrokenCover: buttons.some((text) => text.includes('Remove broken cover')),
				hasDropzone: Boolean(dropzone),
				brokenPreviewImgs,
				coverInputValue: coverInput?.value ?? null,
				bannerText: statusBanner?.textContent?.trim() ?? null,
				bannerBorderRadius: bannerStyle?.borderRadius ?? null
			};
		});

		assert.equal(editPausedSnapshot.hasUploadPhoto, false);
		assert.equal(editPausedSnapshot.hasCreateCoverArt, false);
		assert.equal(editPausedSnapshot.hasSelectFiles, false);
		assert.equal(editPausedSnapshot.hasDropzone, false);
		assert.equal(editPausedSnapshot.brokenPreviewImgs, 0);
		assert.equal(editPausedSnapshot.hasRemoveBrokenCover, true);
		assert.match(editPausedSnapshot.bannerText || '', /Media uploads paused/i);
		assert.equal(editPausedSnapshot.bannerBorderRadius, '0px');
		assert.match(editPausedSnapshot.coverInputValue || '', /vhrvkhrvdtzgpagcmkzd\.supabase\.co/);

		// Clear stale cover URL and verify hidden input resets to empty string
		await page.getByRole('button', { name: 'Remove broken cover' }).click();
		const clearedCoverValue = await page.inputValue('input[name="coverImageUrl"]');
		assert.equal(clearedCoverValue, '');

		// Expand collapsed archive disclosure, filter archive assets, and insert kid's_bikes_donation_drive.jpg into the draft
		await page.locator('form details summary', { hasText: /Archive files & attachments/i }).click();
		await page
			.getByPlaceholder('Search files, alt text, types, or paths')
			.fill("kid's_bikes_donation_drive");
		await page
			.getByRole('button', { name: /Insert\s*,\s*kid's_bikes_donation_drive\.jpg into article/i })
			.click();

		const bodyAfterArchiveInsert = await page.inputValue('textarea[name="bodyMarkdown"]');
		assert.match(
			bodyAfterArchiveInsert,
			/\/api\/learn\/archive\/social-media\/kid(?:'|%27)s_bikes_donation_drive\.jpg/
		);

		// 3. /learn/new with learnMediaAvailable: false hides all upload/studio controls, then restores when true
		await page.evaluate(
			async (payload) => {
				await globalThis.__renderRoute(payload);
			},
			{
				routeKey: '/learn/new',
				pathname: '/learn/new',
				useLearnLayout: true,
				data: {
					categories: baseEditorCategories,
					subcategories: [],
					recentAssets: [],
					learnMediaAvailable: false,
					archiveAssets,
					initialValues: {
						title: '',
						slug: '',
						summary: '',
						categoryName: 'Community',
						subcategorySlug: '',
						coverImageUrl: '',
						coverImageAlt: '',
						editorMode: 'markdown',
						bodyMarkdown: ''
					}
				}
			}
		);

		assert.equal(await page.getByText('Upload photo', { exact: true }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Create cover art' }).count(), 0);
		assert.equal(await page.locator('.cover-media-dropzone').count(), 0);
		assert.equal(await page.getByText('Select files', { exact: true }).count(), 0);

		// Restore learnMediaAvailable: true and verify upload controls + ArtworkStudioModal return automatically
		await page.evaluate(
			async (payload) => {
				await globalThis.__renderRoute(payload);
			},
			{
				routeKey: '/learn/new',
				pathname: '/learn/new',
				useLearnLayout: true,
				data: {
					categories: baseEditorCategories,
					subcategories: [],
					recentAssets: [],
					learnMediaAvailable: true,
					archiveAssets,
					initialValues: {
						title: 'Bike Bus Starter Kit',
						slug: 'bike-bus-starter-kit',
						summary: 'Start a neighborhood school bike bus.',
						categoryName: 'Community',
						subcategorySlug: '',
						coverImageUrl: '',
						coverImageAlt: '',
						editorMode: 'markdown',
						bodyMarkdown: ''
					}
				}
			}
		);

		assert.equal(await page.getByText('Upload photo', { exact: true }).count(), 1);
		assert.equal(await page.locator('.cover-media-dropzone').count(), 1);
		assert.equal(await page.getByRole('button', { name: 'Create cover art' }).count(), 1);
		assert.equal(await page.getByText('Select files', { exact: true }).count(), 1);

		await page.getByRole('button', { name: 'Create cover art' }).click();
		await page.waitForSelector('dialog.artwork-studio-dialog[open]', { timeout: 10_000 });
	} finally {
		await context.close();
	}
});

test('/groups suppresses duplicate logo and favicon covers to 3FT bands and /groups/tempe-bicycle-action-group/membership swaps failing legacy logo to .hero-logo-placeholder', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;
	const harness = await ensureHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();

	try {
		await page.goto(`${harness.origin}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => /** @type {any} */ (window).__MEDIA_HARNESS_READY === true);

		harness.requestedMediaUrls.length = 0;

		await page.evaluate(
			async ({ storageBase }) => {
				await globalThis.__renderRoute({
					routeKey: '/groups',
					pathname: '/groups',
					data: {
						groups: [
							{
								id: 'g-1',
								slug: 'bike-east-bay',
								name: '(Oakland) Bike East Bay',
								city: 'Oakland',
								state_region: 'CA',
								country: 'US',
								tagline: 'Bicycle advocacy organization',
								logo_url: `${storageBase}/group-assets/eb-logo.png`,
								cover_photo_url: `${storageBase}/group-assets/eb-logo.png`
							},
							{
								id: 'g-2',
								slug: 'maine-mtb',
								name: '207MTB - Maine Mountain Biking',
								city: 'Portland',
								state_region: 'ME',
								country: 'US',
								tagline: 'Cycling club',
								logo_url: '/3fp-64.webp',
								cover_photo_url: '/images/default-ride.webp'
							},
							{
								id: 'g-3',
								slug: 'favicon-club',
								name: '3 Feet Cycling',
								city: 'Olathe',
								state_region: 'KS',
								country: 'US',
								tagline: 'Community riders',
								logo_url: '/3fp-64.webp',
								cover_photo_url: 'https://club.example.org/favicon.ico'
							}
						],
						group_types: [{ id: 1, name: 'Social' }],
						group_types_map: {
							'g-1': ['Social'],
							'g-2': ['Social'],
							'g-3': ['Advocacy']
						},
						totalGroups: 3,
						directoryTotalGroups: 3,
						regionCount: 3,
						mapPoints: [],
						filters: { page: 1, limit: 24, view: 'list', sort: 'name' }
					}
				});
			},
			{ storageBase: LEGACY_STORAGE_BASE }
		);

		await page.waitForFunction(
			() => {
				const cards = Array.from(document.querySelectorAll('#group-list a[href^="/groups/"]'));
				if (cards.length < 3) return false;
				const broken = Array.from(document.querySelectorAll('img')).filter((img) => {
					const rect = img.getBoundingClientRect();
					return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
				});
				return broken.length === 0;
			},
			null,
			{ timeout: 10_000 }
		);

		const groupsResult = await page.evaluate(() => {
			const cards = Array.from(document.querySelectorAll('#group-list a[href^="/groups/"]'));
			const cardStates = cards.map((card) => {
				const banner = card.querySelector('.aspect-\\[16\\/9\\]');
				const coverImg = banner?.querySelector('img') ?? null;
				const has3ftBand = Boolean(
					banner?.querySelector('.bg-secondary-500')?.textContent?.includes('3FT')
				);
				return {
					href: card.getAttribute('href'),
					hasCoverImg: Boolean(coverImg),
					has3ftBand
				};
			});
			const visibleBroken = Array.from(document.querySelectorAll('img')).filter((img) => {
				const rect = img.getBoundingClientRect();
				return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
			}).length;
			return { cardStates, visibleBroken };
		});

		assert.equal(groupsResult.visibleBroken, 0);
		assert.deepEqual(groupsResult.cardStates, [
			{ href: '/groups/bike-east-bay', hasCoverImg: false, has3ftBand: true },
			{ href: '/groups/maine-mtb', hasCoverImg: true, has3ftBand: false },
			{ href: '/groups/favicon-club', hasCoverImg: false, has3ftBand: true }
		]);
		assert.equal(
			harness.requestedMediaUrls.some((entry) => entry.includes('favicon.ico')),
			false,
			'Expected suppressed favicon cover never to request /api/media/image'
		);

		// Verify /groups/tempe-bicycle-action-group/membership swaps failing active storage logo to .hero-logo-placeholder
		harness.requestedMediaUrls.length = 0;

		await page.evaluate(
			async ({ storageBase }) => {
				await globalThis.__renderRoute({
					routeKey: '/groups/tempe-bicycle-action-group/membership',
					pathname: '/groups/tempe-bicycle-action-group/membership',
					data: {
						group: {
							id: 'group-tbag',
							slug: 'tempe-bicycle-action-group',
							name: 'Tempe Bicycle Action Group',
							logo_url: `${storageBase}/group-assets/tbag-logo.png`
						},
						is_claimed: true,
						program_data: {
							program: { enabled: false, access_mode: 'public' },
							tiers: [],
							stripe_connection: null
						},
						my_memberships: [],
						my_applications: []
					}
				});
			},
			{ storageBase: ACTIVE_STORAGE_BASE }
		);

		await page.waitForSelector('.hero-logo-placeholder', { timeout: 10_000 });

		const membershipResult = await page.evaluate(() => {
			const brokenImgs = Array.from(document.querySelectorAll('img')).filter(
				(img) => img.complete && img.naturalWidth === 0
			);
			return {
				placeholderCount: document.querySelectorAll('.hero-logo-placeholder').length,
				heroLogoImgCount: document.querySelectorAll('img.hero-logo').length,
				brokenImgCount: brokenImgs.length
			};
		});

		assert.equal(membershipResult.placeholderCount, 1);
		assert.equal(membershipResult.heroLogoImgCount, 0);
		assert.equal(membershipResult.brokenImgCount, 0);
		assert.ok(
			harness.requestedMediaUrls.some(
				(entry) =>
					entry.includes('tbag-logo.png') &&
					entry.includes('width=128') &&
					entry.includes('height=128') &&
					entry.includes('quality=68')
			),
			'Expected membership hero logo to route through /api/media/image with 128x128 q68'
		);

		// Verify retired *.supabase.co logo on membership page renders .hero-logo-placeholder with zero proxy requests
		harness.requestedMediaUrls.length = 0;
		await page.evaluate(
			async ({ storageBase }) => {
				await globalThis.__renderRoute({
					routeKey: '/groups/tempe-bicycle-action-group/membership',
					pathname: '/groups/tempe-bicycle-action-group/membership',
					data: {
						group: {
							id: 'group-tbag',
							slug: 'tempe-bicycle-action-group',
							name: 'Tempe Bicycle Action Group',
							logo_url: `${storageBase}/group-assets/tbag-logo-retired.png`
						},
						is_claimed: true,
						program_data: {
							program: { enabled: false, access_mode: 'public' },
							tiers: [],
							stripe_connection: null
						},
						my_memberships: [],
						my_applications: []
					}
				});
			},
			{ storageBase: LEGACY_STORAGE_BASE }
		);
		await page.waitForSelector('.hero-logo-placeholder', { timeout: 10_000 });
		assert.equal(
			harness.requestedMediaUrls.some((entry) => entry.includes('tbag-logo-retired.png')),
			false,
			'Expected retired *.supabase.co membership logo to skip /api/media/image'
		);
	} finally {
		await context.close();
	}
});
