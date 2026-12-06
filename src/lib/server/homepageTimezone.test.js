import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const VINTAGE_BIKE_SHOW_DATA = {
	siteOrigin: 'https://3fp.org',
	groupsHref: '/groups',
	rideSource: 'local',
	area: 'Tucson, AZ',
	locationSource: 'approximate',
	featuredGroups: [],
	localGroups: [
		{
			id: 'g-bicas',
			slug: 'bicas-tucson',
			name: 'BICAS Community Cycling',
			tagline: 'Art, salvage, and community rides in Tucson.',
			city: 'Tucson',
			state_region: 'AZ',
			country: 'US',
			logo_url: '',
			cover_photo_url: ''
		}
	],
	localRides: [
		{
			id: 'ride-vintage-show',
			slug: '4th-annual-vintage-bike-show',
			title: '4th annual Vintage Bike Show',
			timezone: 'America/Phoenix',
			startLocationName: 'Historic Fourth Avenue',
			startLocationAddress: 'Tucson, AZ',
			nextOccurrenceStart: '2026-12-05T02:00:00Z',
			nextOccurrenceEnd: '2026-12-05T05:00:00Z',
			imageUrls: []
		}
	]
};

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void>, ssrHtml: string, ssrHead: string } | null} */
let sharedHarness = null;

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright hydration test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

function createVirtualPlugin(/** @type {Record<string, string>} */ virtualModules) {
	return {
		name: 'virtual-sveltekit-homepage-tz-stubs',
		/** @param {string} id */
		resolveId(id) {
			if (id in virtualModules) return `\0${id}`;
			if (id.startsWith('#lib/')) {
				return resolve(ROOT_DIR, 'src/lib', id.slice('#lib/'.length));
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
	};
}

const BASE_VIRTUAL_MODULES = {
	'$app/state': `
		export const page = {
			get url() {
				return new URL('https://3fp.org/');
			},
			get data() {
				return {};
			},
			error: null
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
		export async function goto() {}
		export function afterNavigate() {}
		export function beforeNavigate() {}
	`,
	'$app/forms': `
		export function enhance() {
			return { destroy() {} };
		}
	`
};

before(async () => {
	// 1. Render SSR HTML strictly under TZ=UTC (matching Farin production container)
	const ssrScript = `
		import { mkdtempSync, rmSync } from 'node:fs';
		import { tmpdir } from 'node:os';
		import { join, resolve } from 'node:path';
		import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
		import { createServer } from 'vite';

		const rootDir = ${JSON.stringify(ROOT_DIR)};
		const cacheDir = mkdtempSync(join(tmpdir(), 'vite-homepage-tz-ssr-'));
		const virtuals = ${JSON.stringify(BASE_VIRTUAL_MODULES)};
		const nullPrefix = String.fromCharCode(0);
		const vite = await createServer({
			root: rootDir,
			cacheDir,
			configFile: false,
			logLevel: 'silent',
			appType: 'custom',
			optimizeDeps: { noDiscovery: true },
			server: { middlewareMode: true, hmr: false, ws: false, watch: null },
			plugins: [
				{
					name: 'virtual-ssr',
					resolveId(id) {
						if (id in virtuals) return nullPrefix + id;
						if (id.startsWith('#lib/')) return resolve(rootDir, 'src/lib', id.slice(5));
						return null;
					},
					load(id) {
						if (id.startsWith(nullPrefix) && id.slice(1) in virtuals) return virtuals[id.slice(1)];
						return null;
					}
				},
				svelte({ preprocess: vitePreprocess(), compilerOptions: { dev: false } })
			]
		});
		try {
			const { render } = await vite.ssrLoadModule('svelte/server');
			const mod = await vite.ssrLoadModule('/src/routes/+page.svelte');
			const rendered = render(mod.default, { props: { data: ${JSON.stringify(VINTAGE_BIKE_SHOW_DATA)} } });
			process.stdout.write(JSON.stringify({ body: rendered.body, head: rendered.head }));
		} finally {
			await vite.close();
			rmSync(cacheDir, { recursive: true, force: true });
		}
	`;

	const ssrRaw = execFileSync(process.execPath, ['--input-type=module', '-e', ssrScript], {
		cwd: ROOT_DIR,
		env: { ...process.env, TZ: 'UTC' },
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024
	});
	const ssrResult = JSON.parse(ssrRaw);

	// 2. Build client hydration bundle
	const clientVirtuals = {
		...BASE_VIRTUAL_MODULES,
		'virtual:homepage-client-entry': `
			import { flushSync, hydrate, tick } from 'svelte';
			import '/src/app.css';
			import HomePage from '/src/routes/+page.svelte';

			const target = document.getElementById('app');
			const data = window.__HOME_DATA__;
			flushSync(() => {
				hydrate(HomePage, { target, props: { data } });
			});
			await tick();
			window.__HYDRATED__ = true;
		`
	};

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-homepage-tz-client-'));
	/** @type {Awaited<ReturnType<typeof buildVite>>} */
	let clientBuild;
	try {
		clientBuild = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			configFile: false,
			logLevel: 'silent',
			plugins: [
				createVirtualPlugin(clientVirtuals),
				tailwindcss(),
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:homepage-client-entry',
					output: {
						format: 'es',
						codeSplitting: false,
						entryFileNames: 'bundle.js',
						assetFileNames: 'bundle[extname]'
					}
				}
			}
		});
	} finally {
		rmSync(clientCacheDir, { recursive: true, force: true });
	}

	const rawBuild = /** @type {any} */ (clientBuild);
	const outputs = Array.isArray(rawBuild) ? rawBuild[0].output : rawBuild.output;
	const jsChunk = outputs.find((item) => item.type === 'chunk' && item.fileName === 'bundle.js');
	const cssAsset = outputs.find(
		(item) => item.type === 'asset' && String(item.fileName).endsWith('.css')
	);
	assert.ok(jsChunk, 'Expected client JS bundle');

	const htmlDoc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${cssAsset ? '<link rel="stylesheet" href="/bundle.css" />' : ''}
${ssrResult.head}
</head>
<body>
<div id="app">${ssrResult.body}</div>
<script>window.__HOME_DATA__ = ${JSON.stringify(VINTAGE_BIKE_SHOW_DATA)};</script>
<script type="module" src="/bundle.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/bundle.js') {
			res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/bundle.css' && cssAsset) {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssAsset.source);
			return;
		}
		if (reqUrl.pathname.endsWith('.webp') || reqUrl.pathname.endsWith('.png')) {
			res.writeHead(200, { 'content-type': 'image/svg+xml' });
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="10"></svg>');
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(htmlDoc);
	});

	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(null)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		ssrHtml: ssrResult.body,
		ssrHead: ssrResult.head,
		close: () => {
			server.closeAllConnections?.();
			return new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		}
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('UTC SSR renders evening America/Phoenix ride on Friday at 7:00 PM with MST badge (zero Saturday rollover)', () => {
	assert.ok(sharedHarness);
	// 2026-12-05T02:00:00Z is Saturday 2:00 AM in UTC, but Friday December 4 at 7:00 PM in America/Phoenix
	assert.match(sharedHarness.ssrHtml, />\s*Fri\s*</);
	assert.match(sharedHarness.ssrHtml, /December 4 at 7:00 PM/);
	assert.match(sharedHarness.ssrHtml, />\s*MST\s*</);
	assert.doesNotMatch(sharedHarness.ssrHtml, />\s*Sat\s*</);
});

test('client hydration keeps Friday 7:00 PM across viewer timezones, shows square MST badge in remote timezone, and hides badge in America/Phoenix', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	// Remote viewer (America/New_York): keeps Fri + December 4 at 7:00 PM and displays square MST badge
	const nyContext = await browser.newContext({
		timezoneId: 'America/New_York',
		viewport: { width: 1280, height: 900 }
	});
	try {
		const nyPage = await nyContext.newPage();
		const hydrationWarnings = [];
		nyPage.on('console', (msg) => {
			if (msg.text().includes('hydration_mismatch')) {
				hydrationWarnings.push(msg.text());
			}
		});
		await nyPage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await nyPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__HYDRATED__));

		assert.deepEqual(hydrationWarnings, []);
		const nyCard = await nyPage.locator('section[aria-label="Next ride"]').evaluate((el) => {
			const text = el.textContent || '';
			const badge = Array.from(el.querySelectorAll('span')).find(
				(span) => span.textContent?.trim() === 'MST'
			);
			const style = badge ? window.getComputedStyle(badge) : null;
			return {
				text,
				hasBadge: Boolean(badge),
				badgeClasses: badge?.className || '',
				borderRadius: style?.borderTopLeftRadius || ''
			};
		});

		assert.match(nyCard.text, /Fri/);
		assert.match(nyCard.text, /December 4 at 7:00 PM/);
		assert.equal(nyCard.hasBadge, true);
		assert.match(nyCard.badgeClasses, /\bbg-primary-500\b/);
		assert.match(nyCard.badgeClasses, /\btext-surface-950\b/);
		assert.equal(nyCard.borderRadius, '0px');
	} finally {
		await nyContext.close();
	}

	// Local viewer (America/Phoenix): keeps Fri + December 4 at 7:00 PM and hides redundant MST badge after mount
	const phxContext = await browser.newContext({
		timezoneId: 'America/Phoenix',
		viewport: { width: 1280, height: 900 }
	});
	try {
		const phxPage = await phxContext.newPage();
		const hydrationWarnings = [];
		phxPage.on('console', (msg) => {
			if (msg.text().includes('hydration_mismatch')) {
				hydrationWarnings.push(msg.text());
			}
		});
		await phxPage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await phxPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__HYDRATED__));

		assert.deepEqual(hydrationWarnings, []);
		const phxCard = await phxPage.locator('section[aria-label="Next ride"]').evaluate((el) => {
			const text = el.textContent || '';
			const badge = Array.from(el.querySelectorAll('span')).find(
				(span) => span.textContent?.trim() === 'MST'
			);
			return {
				text,
				hasBadge: Boolean(badge)
			};
		});

		assert.match(phxCard.text, /Fri/);
		assert.match(phxCard.text, /December 4 at 7:00 PM/);
		assert.equal(phxCard.hasBadge, false);
	} finally {
		await phxContext.close();
	}
});
