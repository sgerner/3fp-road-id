import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const STATIC_DIR = resolve(ROOT_DIR, 'static');
const REPORT_PAGE_PATH = resolve(
	ROOT_DIR,
	'src/routes/learn/safer-cycling-better-messages/+page.svelte'
);
const DESIGN_GALLERY_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/safety-report/DesignGallery.svelte'
);
const CAMPAIGN_PLANNER_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/safety-report/CampaignPlanner.svelte'
);
const EVIDENCE_EXPLORER_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/safety-report/EvidenceExplorer.svelte'
);
const REPORT_DATA_PATH = resolve(ROOT_DIR, 'src/lib/content/safetyReport.json');

const reportData = JSON.parse(readFileSync(REPORT_DATA_PATH, 'utf8'));

function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		join(homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !existsSync(baseDir)) continue;
		try {
			const entries = readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
				} else if (entry.startsWith('chromium-')) {
					paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

async function launchChromiumOrSkip(t) {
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
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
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

let sharedBrowser = null;

async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	sharedBrowser = await launchChromiumOrSkip(t);
	return sharedBrowser;
}

const MIME_BY_EXT = {
	'.webp': 'image/webp',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
	'.pdf': 'application/pdf',
	'.css': 'text/css; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8'
};

let sharedHarness = null;

before(async () => {
	const virtualModules = {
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
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export async function goto() {}
			export async function refreshAll() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export function replaceState() {}
			export function pushState() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/learn/safer-cycling-better-messages');
				},
				data: {},
				error: null
			};
			export const navigating = { to: null };
		`,
		'virtual:safety-report-shell.svelte': `
			<script>
				import { setAssistantContext } from '#lib/ai/assistantContext.svelte.js';
				import GlobalAssistant from '#lib/components/ai/GlobalAssistant.svelte';
				import SafetyReportPage from '/src/routes/learn/safer-cycling-better-messages/+page.svelte';

				let { data, includeAssistant = false } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname('/learn/safer-cycling-better-messages');
			</script>

			{#if includeAssistant}
				<div class="fixed top-3 right-4 z-[70]">
					<GlobalAssistant pathname="/learn/safer-cycling-better-messages" />
				</div>
			{/if}
			<SafetyReportPage {data} />
		`,
		'virtual:safety-report-unified-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import SafetyReportShell from 'virtual:safety-report-shell.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
			import ProfilePage from '/src/routes/profile/+page.svelte';

			const entry = window.__HARNESS_ENTRY;
			if (entry === 'safety-report') {
				mount(SafetyReportShell, {
					target: document.getElementById('main-content'),
					props: {
						data: window.__REPORT_DATA,
						includeAssistant: Boolean(window.__INCLUDE_ASSISTANT)
					}
				});
			} else if (entry === 'ride-widget') {
				mount(RideWidgetFramePage, {
					target: document.getElementById('widget-shell-mount'),
					props: { data: window.__WIDGET_DATA }
				});
			} else if (entry === 'profile') {
				mount(ProfilePage, {
					target: document.getElementById('main-content'),
					props: { data: window.__PROFILE_DATA }
				});
			}
			window.__TEST_READY = true;
		`
	};

	const virtualPlugin = {
		name: 'safety-report-test-virtual-entries',
		resolveId(id) {
			if (id in virtualModules) return id.endsWith('.svelte') ? id : `\0${id}`;
			return null;
		},
		load(id) {
			if (id in virtualModules && id.endsWith('.svelte')) {
				return virtualModules[id];
			}
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in virtualModules) return virtualModules[key];
			}
			return null;
		}
	};

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'safety-report-client-vite-'));
	const ssrCacheDir = mkdtempSync(join(tmpdir(), 'safety-report-ssr-vite-'));
	const serializedReport = JSON.stringify({ report: reportData }).replace(/</g, '\\u003c');

	const ssrVite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: ssrCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: { noDiscovery: true },
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() })],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	let ssrRendered;
	try {
		const [svelteServerMod, safetyReportPageMod] = await Promise.all([
			ssrVite.ssrLoadModule('svelte/server'),
			ssrVite.ssrLoadModule('/src/routes/learn/safer-cycling-better-messages/+page.svelte')
		]);
		ssrRendered = svelteServerMod.render(safetyReportPageMod.default, {
			props: { data: { report: reportData } }
		});
	} finally {
		await ssrVite.close();
		rmSync(ssrCacheDir, { recursive: true, force: true });
	}

	let clientBuildResult;
	try {
		clientBuildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:safety-report-unified-harness',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});
	} finally {
		rmSync(clientCacheDir, { recursive: true, force: true });
	}

	const clientOutputs = Array.isArray(clientBuildResult)
		? clientBuildResult[0].output
		: 'output' in clientBuildResult
			? clientBuildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of clientOutputs) {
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
	clientBuildResult = null;

	const server = http.createServer(async (req, res) => {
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

			if (url.pathname === '/__test/safety-report') {
				const includeAssistant = url.searchParams.get('assistant') === '1';
				const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
	<style>
		.skip-link {
			position: fixed;
			top: 0.5rem;
			left: 0.5rem;
			z-index: 100;
			transform: translateY(-200%);
			background: #111;
			color: #fff;
			padding: 0.75rem 1rem;
		}
		.skip-link:focus {
			transform: translateY(0);
		}
	</style>
</head>
<body style="margin:0">
	<div class="app-shell" style="--app-header-height: 73px">
		<a href="#main-content" class="skip-link">Skip to main content</a>
		<header class="app-header" style="position:sticky;top:0;z-index:60;height:73px;box-sizing:border-box;background:#111;color:#fff;display:flex;align-items:center;padding:0 1rem">
			<span>3 Feet Please</span>
		</header>
		<main id="main-content" tabindex="-1" style="padding:1rem"></main>
	</div>
	<script>
		window.__HARNESS_ENTRY = 'safety-report';
		window.__REPORT_DATA = ${serializedReport};
		window.__INCLUDE_ASSISTANT = ${includeAssistant ? 'true' : 'false'};
	</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			if (url.pathname === '/__test/ride-widget-frame') {
				const widgetPayload = JSON.stringify({
					center: { label: 'Tempe, AZ' },
					config: {
						theme: 'light',
						density: 'comfortable',
						defaultTab: 'list',
						radiusMiles: 25,
						difficultyColors: true,
						showUserFilters: true,
						showAddButton: true
					},
					rides: [
						{
							id: 'ride-1',
							slug: 'tempe-tuesday-roll',
							title: 'Tempe Tuesday Roll',
							summary: 'Friendly neighborhood social ride.',
							startLocationName: 'Tempe Beach Park',
							nextOccurrenceStart: '2026-12-08T01:30:00Z',
							timezone: 'America/Phoenix',
							difficultyLevels: [{ name: 'Casual' }],
							group: { name: 'Bike Tempe', city: 'Tempe', state_region: 'AZ' }
						},
						{
							id: 'ride-2',
							slug: 'desert-tempo',
							title: 'Desert Tempo',
							summary: 'Midweek tempo ride.',
							startLocationName: 'Papago Park',
							nextOccurrenceStart: '2026-12-10T01:00:00Z',
							timezone: 'America/Phoenix',
							difficultyLevels: [{ name: 'Intermediate' }],
							group: { name: 'Bike Tempe', city: 'Tempe', state_region: 'AZ' }
						}
					]
				}).replace(/</g, '\\u003c');
				const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
	<style>
		.skip-link {
			position: fixed;
			top: 0.5rem;
			left: 0.5rem;
			z-index: 100;
			transform: translateY(-200%);
			background: #111;
			color: #fff;
			padding: 0.75rem 1rem;
		}
		.skip-link:focus {
			transform: translateY(0);
		}
	</style>
</head>
<body style="margin:0">
	<div class="min-h-dvh app-shell">
		<a href="#main-content" class="skip-link">Skip to main content</a>
		<div id="widget-shell-mount" class="min-h-dvh min-w-0 p-0"></div>
	</div>
	<script>
		window.__HARNESS_ENTRY = 'ride-widget';
		window.__WIDGET_DATA = ${widgetPayload};
	</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			if (url.pathname === '/__test/biketempe-calendar') {
				const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<main id="main-content" tabindex="-1">
		<section id="rides-widget" class="rides-widget-section">
			<h2>Upcoming rides</h2>
			<iframe
				src="/__test/ride-widget-frame"
				title="Upcoming rides"
				class="rides-widget-iframe"
				style="width:100%;height:640px;border:0"
			></iframe>
		</section>
	</main>
</body>
</html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			if (url.pathname === '/__test/profile') {
				const profilePayload = JSON.stringify({
					currentUser: { id: 'user-1', email: 'rider@3fp.org' },
					profile: { full_name: 'Alex Rider', phone: '480-555-0199' },
					roadIdProfile: {
						full_name: 'Alex Rider',
						phone: '480-555-0199',
						blood_type: 'O+',
						allergies: 'None',
						medication: 'None'
					},
					emergencyContacts: [],
					linkedCodes: [{ code: 'AZ3FP1' }],
					recommendationOptions: [],
					interestSuggestions: [],
					publicOrigin: 'https://3fp.org'
				}).replace(/</g, '\\u003c');
				const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div class="app-shell" style="--app-header-height: 73px">
		<header class="app-header" style="position:sticky;top:0;z-index:60;height:73px;box-sizing:border-box;background:#111;color:#fff;display:flex;align-items:center;padding:0 1rem">
			<span>3 Feet Please</span>
		</header>
		<main id="main-content" tabindex="-1" style="padding:1rem"></main>
	</div>
	<script>
		window.__HARNESS_ENTRY = 'profile';
		window.__PROFILE_DATA = ${profilePayload};
	</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			const candidateStatic = resolve(STATIC_DIR, `.${decodeURIComponent(url.pathname)}`);
			if (
				(candidateStatic === STATIC_DIR || candidateStatic.startsWith(`${STATIC_DIR}/`)) &&
				existsSync(candidateStatic) &&
				statSync(candidateStatic).isFile()
			) {
				const ext = extname(candidateStatic).toLowerCase();
				res.statusCode = 200;
				res.setHeader('content-type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
				res.end(readFileSync(candidateStatic));
				return;
			}

			res.statusCode = 404;
			res.end('Not found');
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err?.stack || err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}
	sharedHarness = {
		ssrRendered,
		origin: `http://127.0.0.1:${address.port}`,
		async close() {
			await new Promise((resolveClose) => server.close(resolveClose));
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

test('safety report source preserves 3-column mobile mode-bar, open-only flex dialog, 1rem inputs, and print rules', () => {
	const pageSource = readFileSync(REPORT_PAGE_PATH, 'utf8');
	const gallerySource = readFileSync(DESIGN_GALLERY_PATH, 'utf8');
	const plannerSource = readFileSync(CAMPAIGN_PLANNER_PATH, 'utf8');
	const explorerSource = readFileSync(EVIDENCE_EXPLORER_PATH, 'utf8');

	assert.match(
		pageSource,
		/\.mode-bar\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/
	);
	assert.equal(
		/@media\s*\(max-width:\s*720px\)[\s\S]*?\.mode-bar\s*\{[\s\S]*?overflow-x:\s*auto/.test(
			pageSource
		),
		false,
		'Expected mobile .mode-bar not to switch to horizontal flex overflow'
	);
	assert.match(pageSource, /scrollActiveTabIntoView/);
	assert.match(pageSource, /--report-sticky-offset:\s*calc\(var\(--app-header-height/);
	assert.match(pageSource, /#panel-read\.mode-panel\.read-workspace\[hidden\]/);

	// Closed <dialog> must not be forced to display: flex; only dialog[open] gets flex layout.
	const baseDialogMatch = gallerySource.match(/(?:^|\n)\tdialog\s*\{([\s\S]*?)\n\t\}/);
	assert.ok(baseDialogMatch, 'Expected base dialog CSS block in DesignGallery.svelte');
	assert.equal(
		/\bdisplay\s*:/.test(baseDialogMatch[1]),
		false,
		'Expected base dialog rule not to set display so closed <dialog> stays hidden'
	);
	assert.match(
		gallerySource,
		/dialog\[open\]\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column/
	);
	assert.match(gallerySource, /class="dialog-header"/);
	assert.match(gallerySource, /class="dialog-body"/);
	assert.match(gallerySource, /class="dialog-footer"/);
	assert.match(gallerySource, /100dvh/);

	assert.match(pageSource, /\.search-line input\s*\{[\s\S]*?font-size:\s*1rem/);
	assert.match(pageSource, /\.chapter-jump select\s*\{[\s\S]*?font-size:\s*1rem/);
	assert.match(gallerySource, /\tselect\s*\{[\s\S]*?font-size:\s*1rem/);
	assert.match(
		plannerSource,
		/\.fields input,\s*\.kit-label textarea\s*\{[\s\S]*?font-size:\s*1rem/
	);
	assert.match(explorerSource, /\tselect\s*\{[\s\S]*?font-size:\s*1rem/);
});

test('SSR renders all three safety report tabs, panels, and closed DesignGallery modal', () => {
	const rendered = sharedHarness.ssrRendered;
	assert.match(rendered.body, /id="tab-read"/);
	assert.match(rendered.body, /id="tab-campaign"/);
	assert.match(rendered.body, /id="tab-evidence"/);
	assert.match(rendered.body, /id="panel-read"/);
	assert.match(rendered.body, /id="panel-campaign"/);
	assert.match(rendered.body, /id="panel-evidence"/);
	assert.equal(/<dialog[^>]*\bopen\b/.test(rendered.body), false);
});

test('Playwright 375x667 verifies mode-bar tabs, citation jumps, modal bounds, 16px inputs, and 44px touch targets', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		reducedMotion: 'reduce'
	});
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());

	try {
		const page = await context.newPage();
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		const gotoReady = async (url) => {
			await page.goto(url, { waitUntil: 'load' });
			await page.waitForFunction(() => window.__TEST_READY === true, null, {
				timeout: 15_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		// 1. Verify ?mode=evidence initial render at 375x667 keeps all 3 compact single-row tabs visible without horizontal scroll
		await page.setViewportSize({ width: 375, height: 667 });
		await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=evidence`);

		const evidenceInitial = await page.evaluate(() => {
			const modeBar = document.querySelector('.mode-bar');
			const tabs = [...document.querySelectorAll('.mode-tab')];
			const dialog = document.querySelector('dialog');
			if (!modeBar || tabs.length !== 3 || !dialog) {
				throw new Error('Missing expected .mode-bar, tabs, or dialog');
			}
			const gridCols = getComputedStyle(modeBar).gridTemplateColumns.trim().split(/\s+/).length;
			const barRect = modeBar.getBoundingClientRect();
			const appHeaderHeight =
				document.querySelector('.app-header')?.getBoundingClientRect().height ?? 73;
			return {
				scrollY: window.scrollY,
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				gridCols,
				barHeight: barRect.height,
				combinedChromeHeight: appHeaderHeight + barRect.height,
				barScrollWidth: modeBar.scrollWidth,
				barClientWidth: modeBar.clientWidth,
				activeTabId: document.querySelector('.mode-tab[aria-selected="true"]')?.id,
				evidencePanelHidden: document.getElementById('panel-evidence')?.hidden,
				dialogOpen: dialog.open,
				dialogDisplay: getComputedStyle(dialog).display,
				tabs: tabs.map((tab) => {
					const rect = tab.getBoundingClientRect();
					const idxEl = tab.querySelector('.mode-index');
					const fullLabelEl = tab.querySelector('.mode-label-full');
					const shortLabelEl = tab.querySelector('.mode-label-short');
					return {
						id: tab.id,
						left: rect.left,
						right: rect.right,
						height: rect.height,
						scrollWidth: tab.scrollWidth,
						clientWidth: tab.clientWidth,
						indexHidden: idxEl ? getComputedStyle(idxEl).display === 'none' : true,
						fullLabelHidden: fullLabelEl ? getComputedStyle(fullLabelEl).display === 'none' : true,
						shortLabelVisible: shortLabelEl
							? getComputedStyle(shortLabelEl).display !== 'none'
							: false,
						shortLabelText: shortLabelEl?.textContent?.trim() ?? ''
					};
				})
			};
		});

		assert.equal(
			evidenceInitial.scrollY,
			0,
			'Expected ?mode=evidence initial render not to jump window scroll'
		);
		assert.ok(evidenceInitial.docScrollWidth <= 375);
		assert.equal(evidenceInitial.gridCols, 3, 'Expected 3-column .mode-bar grid on 375x667');
		assert.ok(
			evidenceInitial.barHeight <= 48,
			`Expected compact .mode-bar height <= 48px, got ${evidenceInitial.barHeight}px`
		);
		assert.ok(
			evidenceInitial.combinedChromeHeight <= 125,
			`Expected combined sticky chrome <= 125px, got ${evidenceInitial.combinedChromeHeight}px`
		);
		assert.ok(
			evidenceInitial.barScrollWidth <= evidenceInitial.barClientWidth,
			`Expected zero .mode-bar horizontal overflow (${evidenceInitial.barScrollWidth} <= ${evidenceInitial.barClientWidth})`
		);
		assert.equal(evidenceInitial.activeTabId, 'tab-evidence');
		assert.equal(evidenceInitial.evidencePanelHidden, false);
		assert.equal(evidenceInitial.dialogOpen, false);
		assert.equal(
			evidenceInitial.dialogDisplay,
			'none',
			'Expected closed <dialog> to remain hidden'
		);
		assert.deepEqual(
			evidenceInitial.tabs.map((tab) => tab.shortLabelText),
			['Report', 'Kit', 'Evidence'],
			'Expected short mobile tab labels'
		);
		for (const tab of evidenceInitial.tabs) {
			assert.ok(
				tab.left >= -0.5 && tab.right <= 375.5,
				`Expected ${tab.id} fully inside 375px viewport`
			);
			assert.ok(tab.height >= 44, `Expected ${tab.id} height >= 44px, got ${tab.height}px`);
			assert.ok(tab.scrollWidth <= tab.clientWidth + 1, `Expected ${tab.id} label unclipped`);
			assert.equal(tab.indexHidden, true, `Expected .mode-index hidden on mobile in ${tab.id}`);
			assert.equal(tab.fullLabelHidden, true, `Expected full label hidden on mobile in ${tab.id}`);
			assert.equal(
				tab.shortLabelVisible,
				true,
				`Expected short label visible on mobile in ${tab.id}`
			);
		}

		// 2. Verify 320x568, 360x800, and 375x667 viewports: compact mode-bar, zero page overflow,
		// legible SVG labels (>=11px) with swipe cues, cued overflowing chapter tables, and >=44x44px table links
		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
			const evidenceVp = await page.evaluate(() => {
				const modeBar = document.querySelector('.mode-bar');
				const tabs = [...document.querySelectorAll('.mode-tab')];
				const barRect = modeBar?.getBoundingClientRect();
				const appHeaderHeight =
					document.querySelector('.app-header')?.getBoundingClientRect().height ?? 73;
				const chartSvg = document.querySelector('#r42-chart svg');
				const chartScroll = document.querySelector('#r42-chart .chart-scroll');
				const chartCue = document.querySelector('#r42-chart .swipe-cue');
				const chartFade = document.querySelector('#r42-chart .chart-fade');
				const chartViewBoxWidth =
					chartSvg instanceof SVGSVGElement ? chartSvg.viewBox.baseVal.width || 600 : 600;
				const chartScale = chartSvg
					? chartSvg.getBoundingClientRect().width / chartViewBoxWidth
					: 0;
				const chartLabels = [...document.querySelectorAll('#r42-chart svg .chart-label')].map(
					(el) => parseFloat(getComputedStyle(el).fontSize) * chartScale
				);
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					barHeight: barRect?.height ?? 0,
					combinedChromeHeight: appHeaderHeight + (barRect?.height ?? 0),
					barScrollWidth: modeBar?.scrollWidth ?? 0,
					barClientWidth: modeBar?.clientWidth ?? 0,
					clippedTabs: tabs
						.map((tab) => ({
							id: tab.id,
							left: tab.getBoundingClientRect().left,
							right: tab.getBoundingClientRect().right,
							height: tab.getBoundingClientRect().height,
							scrollWidth: tab.scrollWidth,
							clientWidth: tab.clientWidth
						}))
						.filter(
							(tab) =>
								tab.left < -0.5 ||
								tab.right > window.innerWidth + 0.5 ||
								tab.height < 44 ||
								tab.scrollWidth > tab.clientWidth + 1
						),
					chartOverflows: Boolean(
						chartScroll && chartScroll.scrollWidth > chartScroll.clientWidth + 1
					),
					chartCueVisible: Boolean(
						chartCue &&
						getComputedStyle(chartCue).display !== 'none' &&
						chartCue.getBoundingClientRect().height > 0
					),
					chartFadeVisible: Boolean(
						chartFade &&
						getComputedStyle(chartFade).display !== 'none' &&
						chartFade.getBoundingClientRect().width > 0
					),
					minChartLabelPx: chartLabels.length ? Math.min(...chartLabels) : 0
				};
			});

			assert.ok(
				evidenceVp.docScrollWidth <= vp.width,
				`Expected no page overflow in Evidence view at ${vp.width}x${vp.height}, got ${evidenceVp.docScrollWidth}`
			);
			assert.ok(
				evidenceVp.barHeight <= 48,
				`Expected .mode-bar <= 48px at ${vp.width}x${vp.height}, got ${evidenceVp.barHeight}`
			);
			assert.ok(
				evidenceVp.combinedChromeHeight <= 125,
				`Expected combined sticky chrome <= 125px at ${vp.width}x${vp.height}, got ${evidenceVp.combinedChromeHeight}`
			);
			assert.ok(evidenceVp.barScrollWidth <= evidenceVp.barClientWidth);
			assert.deepEqual(
				evidenceVp.clippedTabs,
				[],
				`Expected unclipped single-row tabs at ${vp.width}x${vp.height}`
			);
			assert.ok(
				evidenceVp.minChartLabelPx >= 11,
				`Expected #r42-chart labels >= 11px at ${vp.width}x${vp.height}, got ${evidenceVp.minChartLabelPx.toFixed(2)}px`
			);
			if (evidenceVp.chartOverflows) {
				assert.equal(
					evidenceVp.chartCueVisible,
					true,
					`Expected visible swipe cue on overflowing #r42-chart at ${vp.width}x${vp.height}`
				);
				assert.equal(
					evidenceVp.chartFadeVisible,
					true,
					`Expected visible right-edge fade on overflowing #r42-chart at ${vp.width}x${vp.height}`
				);
			}
		}

		// Switch to Read Report and verify EncounterLab SVG labels/swipe cue, chapter tables, and all 31 table links
		await page.click('#tab-read');
		await page.evaluate(() => {
			for (const details of document.querySelectorAll('.report-reading > details')) {
				if (details instanceof HTMLDetailsElement) details.open = true;
			}
		});
		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
			const readVp = await page.evaluate(() => {
				const labs = [...document.querySelectorAll('.chapter-interactive .lab')].map((lab) => {
					const svg = lab.querySelector('.scene svg');
					const scene = lab.querySelector('.scene');
					const cue = lab.querySelector('.swipe-cue');
					const fade = lab.querySelector('.scene-fade');
					const viewBoxWidth =
						svg instanceof SVGSVGElement ? svg.viewBox.baseVal.width || 760 : 760;
					const scale = svg ? svg.getBoundingClientRect().width / viewBoxWidth : 0;
					const labels = [...lab.querySelectorAll('.scene svg .svg-label')].map(
						(el) => parseFloat(getComputedStyle(el).fontSize) * scale
					);
					return {
						overflows: Boolean(scene && scene.scrollWidth > scene.clientWidth + 1),
						cueVisible: Boolean(
							cue &&
							getComputedStyle(cue).display !== 'none' &&
							cue.getBoundingClientRect().height > 0
						),
						fadeVisible: Boolean(
							fade &&
							getComputedStyle(fade).display !== 'none' &&
							fade.getBoundingClientRect().width > 0
						),
						minLabelPx: labels.length ? Math.min(...labels) : 0
					};
				});
				const tables = [...document.querySelectorAll('.chapter-copy .chapter-table-wrap')].map(
					(wrap) => {
						const scroll = wrap.querySelector('.chapter-table-scroll');
						const cue = wrap.querySelector('.chapter-table-cue');
						const fade = wrap.querySelector('.chapter-table-fade');
						return {
							overflows: Boolean(scroll && scroll.scrollWidth > scroll.clientWidth + 1),
							cueVisible: Boolean(
								cue &&
								getComputedStyle(cue).display !== 'none' &&
								cue.getBoundingClientRect().height > 0
							),
							fadeVisible: Boolean(
								fade &&
								getComputedStyle(fade).display !== 'none' &&
								fade.getBoundingClientRect().width > 0
							)
						};
					}
				);
				const tableLinks = [...document.querySelectorAll('.chapter-copy table a')].map((a) => {
					const rect = a.getBoundingClientRect();
					return {
						text: (a.textContent || '').trim(),
						width: rect.width,
						height: rect.height
					};
				});
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					labs,
					tables,
					tableLinks
				};
			});

			assert.ok(
				readVp.docScrollWidth <= vp.width,
				`Expected zero document overflow in Read Report at ${vp.width}x${vp.height}, got ${readVp.docScrollWidth}`
			);
			assert.ok(readVp.labs.length >= 2, 'Expected both EncounterLab diagrams');
			for (const lab of readVp.labs) {
				assert.ok(
					lab.minLabelPx >= 11,
					`Expected EncounterLab SVG labels >= 11px at ${vp.width}x${vp.height}, got ${lab.minLabelPx.toFixed(2)}px`
				);
				if (lab.overflows) {
					assert.equal(
						lab.cueVisible,
						true,
						`Expected visible swipe cue on overflowing EncounterLab at ${vp.width}x${vp.height}`
					);
					assert.equal(
						lab.fadeVisible,
						true,
						`Expected visible right-edge fade on overflowing EncounterLab at ${vp.width}x${vp.height}`
					);
				}
			}
			for (const table of readVp.tables) {
				if (table.overflows) {
					assert.equal(
						table.cueVisible,
						true,
						`Expected visible "Swipe table" cue on overflowing chapter table at ${vp.width}x${vp.height}`
					);
					assert.equal(
						table.fadeVisible,
						true,
						`Expected visible right-edge fade on overflowing chapter table at ${vp.width}x${vp.height}`
					);
				}
			}
			assert.ok(
				readVp.tableLinks.length >= 31,
				`Expected at least 31 chapter table links, found ${readVp.tableLinks.length}`
			);
			const undersizedTableLinks = readVp.tableLinks.filter(
				(link) => link.width < 43.5 || link.height < 43.5
			);
			assert.deepEqual(
				undersizedTableLinks,
				[],
				`Expected all chapter table links >= 44x44px at ${vp.width}x${vp.height}, got: ${JSON.stringify(undersizedTableLinks)}`
			);
		}

		// 3. Verify citation jump from Read Report into Evidence Table clears sticky header + .mode-bar
		await page.setViewportSize({ width: 375, height: 667 });
		await gotoReady(`${sharedHarness.origin}/__test/safety-report`);

		const targetCitationHref = await page.evaluate(() => {
			for (const details of document.querySelectorAll('.report-reading > details')) {
				const link = details.querySelector('.chapter-copy a[href^="#ref-R"]');
				if (link) {
					if (details instanceof HTMLDetailsElement) details.open = true;
					return link.getAttribute('href');
				}
			}
			return null;
		});
		assert.ok(targetCitationHref, 'Expected an in-chapter #ref-R citation link in Read Report');
		await page.click(`.chapter-copy a[href="${targetCitationHref}"]`);

		const targetRecordId = `ref-${targetCitationHref.replace(/^#ref-/i, '').toUpperCase()}`;
		await page.waitForFunction(
			(expectedId) => {
				const el = document.getElementById(expectedId);
				const panel = document.getElementById('panel-evidence');
				return Boolean(el && panel && !panel.hidden && el instanceof HTMLDetailsElement && el.open);
			},
			targetRecordId,
			{ timeout: 5_000 }
		);
		await page.evaluate(
			() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
		);

		const citationJump = await page.evaluate((expectedId) => {
			const modeBar = document.querySelector('.mode-bar');
			const activeTab = document.getElementById('tab-evidence');
			const recordEl = document.getElementById(expectedId);
			if (!modeBar || !activeTab || !recordEl) {
				throw new Error('Missing modeBar, #tab-evidence, or target record after citation jump');
			}
			const barRect = modeBar.getBoundingClientRect();
			const tabRect = activeTab.getBoundingClientRect();
			const recordRect = recordEl.getBoundingClientRect();
			return {
				activeSelected: activeTab.getAttribute('aria-selected'),
				tabLeft: tabRect.left,
				tabRight: tabRect.right,
				barBottom: barRect.bottom,
				recordTop: recordRect.top,
				recordOpen: recordEl instanceof HTMLDetailsElement && recordEl.open
			};
		}, targetRecordId);

		assert.equal(citationJump.activeSelected, 'true');
		assert.ok(citationJump.tabLeft >= -0.5 && citationJump.tabRight <= 375.5);
		assert.equal(citationJump.recordOpen, true);
		assert.ok(
			citationJump.recordTop >= citationJump.barBottom - 1 && citationJump.recordTop < 667,
			`Expected ${targetRecordId} top (${citationJump.recordTop}px) below sticky .mode-bar bottom (${citationJump.barBottom}px)`
		);

		// 4. Verify all 10 form fields across all 3 workspaces have >=16px font-size and >=44px height,
		// and all visible interactive controls meet >=44px touch height (and WCAG 2.5.8 >=24x24px).
		const collectWorkspaceMetrics = async () =>
			page.evaluate(() => {
				const isVisible = (el) => {
					if (!(el instanceof HTMLElement)) return false;
					if (el.closest('[hidden]')) return false;
					const closedDetails = el.parentElement?.closest('details:not([open])');
					if (closedDetails && !(el.tagName === 'SUMMARY' && el.parentElement === closedDetails)) {
						return false;
					}
					const style = getComputedStyle(el);
					if (style.display === 'none' || style.visibility === 'hidden') return false;
					const rect = el.getBoundingClientRect();
					return rect.width > 0 && rect.height > 0;
				};

				const isInlineProseLink = (el) => {
					if (el.tagName !== 'A') return false;
					return Boolean(
						el.closest(
							'.chapter-copy p, .chapter-copy li, .chapter-copy td, .chapter-copy figcaption'
						)
					);
				};

				const fields = [...document.querySelectorAll('.report-page :is(input, select, textarea)')]
					.filter(isVisible)
					.map((el) => {
						const rect = el.getBoundingClientRect();
						const fontSize = parseFloat(getComputedStyle(el).fontSize);
						return {
							tag: el.tagName.toLowerCase(),
							id:
								el.id ||
								el.getAttribute('aria-label') ||
								el.closest('label')?.textContent?.trim()?.slice(0, 30) ||
								'',
							fontSize,
							height: rect.height
						};
					});

				const controls = [
					...document.querySelectorAll(
						'.report-page :is(button, a[href], select, input, textarea, summary)'
					)
				]
					.filter(
						(el) => isVisible(el) && !el.classList.contains('skip-report') && !isInlineProseLink(el)
					)
					.map((el) => {
						const rect = el.getBoundingClientRect();
						return {
							tag: el.tagName.toLowerCase(),
							cls: el.className,
							text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
							width: rect.width,
							height: rect.height
						};
					});

				return { fields, controls };
			});

		// Workspace A: Read Report (with active search query + open Chapter 4 for EncounterLab & chapter-links)
		await page.click('#tab-read');
		await page.fill('#report-search', 'passing');
		await page.evaluate(() => {
			const ch4 = document.getElementById('chapter-4');
			if (ch4 instanceof HTMLDetailsElement) ch4.open = true;
		});
		const readMetrics = await collectWorkspaceMetrics();

		// Workspace B: Campaign Kit and Templates (activate filter so Reset shows, open Suggested use & kit-preview)
		await page.click('#tab-campaign');
		await page.selectOption('#campaign-gallery select >> nth=0', { index: 1 });
		await page.evaluate(() => {
			const guidance = document.querySelector('.campaign-guidance');
			if (guidance instanceof HTMLDetailsElement) guidance.open = true;
			const kitPreview = document.querySelector('.kit-preview');
			if (kitPreview instanceof HTMLDetailsElement) kitPreview.open = true;
		});
		const campaignMetrics = await collectWorkspaceMetrics();
		// Reset filter back to All so all sets are visible for modal tests
		await page.click('.reset-filters');

		// Workspace C: Evidence Table (select filter so Show all 68 shows, open first study details)
		await page.click('#tab-evidence');
		await page.selectOption('#evidence-outcome', { index: 1 });
		await page.evaluate(() => {
			const firstStudy = document.querySelector('.evidence-explorer .records > details');
			if (firstStudy instanceof HTMLDetailsElement) firstStudy.open = true;
		});
		const evidenceMetrics = await collectWorkspaceMetrics();

		const allFields = [
			...new Map(
				[...readMetrics.fields, ...campaignMetrics.fields, ...evidenceMetrics.fields].map((f) => [
					`${f.tag}:${f.id}`,
					f
				])
			).values()
		];
		assert.equal(
			allFields.length,
			10,
			`Expected all 10 unique form fields across the safety report, found ${allFields.length}: ${JSON.stringify(allFields)}`
		);
		const undersizedFields = allFields.filter((f) => f.fontSize < 16 || f.height < 43.5);
		assert.deepEqual(
			undersizedFields,
			[],
			`Expected all form fields to have >=16px font-size and >=44px height, got: ${JSON.stringify(undersizedFields)}`
		);

		const allControls = [
			...readMetrics.controls,
			...campaignMetrics.controls,
			...evidenceMetrics.controls
		];
		const undersizedTouch = allControls.filter((c) => c.height < 43.5 || c.width < 24);
		assert.deepEqual(
			undersizedTouch,
			[],
			`Expected all interactive controls >=44px tall and >=24px wide, got: ${JSON.stringify(undersizedTouch)}`
		);

		// 5. Verify DesignGallery modal bounds and pinned controls at 375x667 (poster PDF set + social PNG set) and 667x375 landscape
		await page.click('#tab-campaign');
		await page.click('#campaign-gallery .image-button >> nth=0');
		await page.waitForFunction(() => document.querySelector('dialog')?.open === true);

		const inspectOpenModal = () =>
			page.evaluate(() => {
				const dialog = document.querySelector('dialog');
				const closeBtn = dialog?.querySelector('.close');
				const image = dialog?.querySelector('.full-image');
				const primaryDownload = dialog?.querySelector('.actions .download-primary');
				const canvaLink = dialog?.querySelector('.actions .template-link');
				const askBtn = dialog?.querySelector('.actions button');
				const navBtns = [...(dialog?.querySelectorAll('.navigation button') ?? [])];
				const allModalControls = [...(dialog?.querySelectorAll('button, a[href]') ?? [])].map(
					(el) => {
						const r = el.getBoundingClientRect();
						return {
							text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 35),
							width: r.width,
							height: r.height
						};
					}
				);
				if (
					!dialog ||
					!closeBtn ||
					!image ||
					!primaryDownload ||
					!canvaLink ||
					!askBtn ||
					navBtns.length !== 2
				) {
					throw new Error('Missing expected DesignGallery modal elements');
				}

				const dRect = dialog.getBoundingClientRect();
				const checkVisible = (el) => {
					const r = el.getBoundingClientRect();
					return {
						top: r.top,
						bottom: r.bottom,
						width: r.width,
						height: r.height,
						inViewport:
							r.top >= dRect.top - 1 &&
							r.bottom <= Math.min(dRect.bottom + 1, window.innerHeight + 0.5) &&
							r.left >= dRect.left - 1 &&
							r.right <= Math.min(dRect.right + 1, window.innerWidth + 0.5)
					};
				};

				const beforeScrollCloseTop = closeBtn.getBoundingClientRect().top;
				const beforeScrollFooterTop = dialog
					.querySelector('.dialog-footer')
					?.getBoundingClientRect().top;
				const body = dialog.querySelector('.dialog-body');
				if (body) body.scrollTop = 999;
				const afterScrollCloseTop = closeBtn.getBoundingClientRect().top;
				const afterScrollFooterTop = dialog
					.querySelector('.dialog-footer')
					?.getBoundingClientRect().top;

				return {
					dialogDisplay: getComputedStyle(dialog).display,
					dialogTop: dRect.top,
					dialogBottom: dRect.bottom,
					dialogLeft: dRect.left,
					dialogRight: dRect.right,
					close: checkVisible(closeBtn),
					image: checkVisible(image),
					primaryDownload: checkVisible(primaryDownload),
					canvaLink: checkVisible(canvaLink),
					askBtn: checkVisible(askBtn),
					prevSet: checkVisible(navBtns[0]),
					nextSet: checkVisible(navBtns[1]),
					headerPinned: Math.abs(beforeScrollCloseTop - afterScrollCloseTop) < 0.5,
					footerPinned: Math.abs((beforeScrollFooterTop ?? 0) - (afterScrollFooterTop ?? 0)) < 0.5,
					undersizedModalControls: allModalControls.filter((c) => c.height < 43.5 || c.width < 43.5)
				};
			});

		const modal375 = await inspectOpenModal();

		assert.equal(modal375.dialogDisplay, 'flex');
		assert.ok(modal375.dialogTop >= -0.5 && modal375.dialogBottom <= 667.5);
		assert.ok(modal375.dialogLeft >= -0.5 && modal375.dialogRight <= 375.5);
		assert.equal(modal375.close.inViewport, true);
		assert.ok(modal375.close.width >= 44 && modal375.close.height >= 44);
		assert.equal(modal375.image.inViewport, true);
		assert.ok(
			modal375.image.height >= 80,
			`Expected visible modal preview image, got ${modal375.image.height}px`
		);
		assert.equal(modal375.primaryDownload.inViewport, true);
		assert.ok(modal375.primaryDownload.height >= 44);
		assert.equal(modal375.canvaLink.inViewport, true);
		assert.ok(modal375.canvaLink.height >= 44);
		assert.equal(modal375.askBtn.inViewport, true);
		assert.ok(modal375.askBtn.height >= 44);
		assert.equal(modal375.prevSet.inViewport, true);
		assert.ok(modal375.prevSet.height >= 44);
		assert.equal(modal375.nextSet.inViewport, true);
		assert.ok(modal375.nextSet.height >= 44);
		assert.equal(modal375.headerPinned, true);
		assert.equal(modal375.footerPinned, true);
		assert.deepEqual(modal375.undersizedModalControls, []);

		// Also verify social PNG set modal has visible .download-primary at 375x667
		await page.click('dialog .close');
		await page.waitForFunction(() => document.querySelector('dialog')?.open === false);
		await page.selectOption('#campaign-gallery select >> nth=0', 'social');
		await page.click('#campaign-gallery .image-button >> nth=0');
		await page.waitForFunction(() => document.querySelector('dialog')?.open === true);
		const socialModal375 = await inspectOpenModal();
		assert.equal(socialModal375.primaryDownload.inViewport, true);
		assert.equal(socialModal375.canvaLink.inViewport, true);
		assert.deepEqual(socialModal375.undersizedModalControls, []);

		// Landscape phone 667x375: modal height stays within 100dvh (375px)
		await page.setViewportSize({ width: 667, height: 375 });
		const modalLandscape = await page.evaluate(() => {
			const dialog = document.querySelector('dialog');
			const closeBtn = dialog?.querySelector('.close');
			const primaryDownload = dialog?.querySelector('.actions .download-primary');
			const dRect = dialog?.getBoundingClientRect();
			const cRect = closeBtn?.getBoundingClientRect();
			const pRect = primaryDownload?.getBoundingClientRect();
			return {
				dialogHeight: dRect?.height ?? 0,
				dialogTop: dRect?.top ?? -1,
				dialogBottom: dRect?.bottom ?? 999,
				closeInView: Boolean(cRect && cRect.top >= 0 && cRect.bottom <= 375.5),
				downloadInView: Boolean(pRect && pRect.top >= 0 && pRect.bottom <= 375.5)
			};
		});
		assert.ok(
			modalLandscape.dialogHeight <= 375 &&
				modalLandscape.dialogTop >= -0.5 &&
				modalLandscape.dialogBottom <= 375.5,
			`Expected landscape modal bounded by 375px dvh, got height=${modalLandscape.dialogHeight}`
		);
		assert.equal(modalLandscape.closeInView, true);
		assert.equal(modalLandscape.downloadInView, true);

		await page.click('dialog .close');
		await page.waitForFunction(() => document.querySelector('dialog')?.open === false);
		const closedDisplay = await page.evaluate(() => {
			const dialog = document.querySelector('dialog');
			return dialog ? getComputedStyle(dialog).display : '';
		});
		assert.equal(closedDisplay, 'none');

		// 6. Verify desktop 1280x800 three-column layouts and ArrowRight/ArrowLeft keyboard navigation
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.focus('#tab-campaign');
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(
			() => document.getElementById('tab-evidence')?.getAttribute('aria-selected') === 'true'
		);
		await page.keyboard.press('ArrowLeft');
		await page.waitForFunction(
			() => document.getElementById('tab-campaign')?.getAttribute('aria-selected') === 'true'
		);

		const desktopCols = await page.evaluate(() => {
			const modeBar = document.querySelector('.mode-bar');
			const bundles = document.querySelector('.bundle-grid');
			const gallery = document.querySelector('#campaign-gallery .grid');
			if (!modeBar || !bundles || !gallery) {
				throw new Error('Missing expected desktop layout containers');
			}
			return {
				modeBar: getComputedStyle(modeBar).gridTemplateColumns.trim().split(/\s+/).length,
				bundles: getComputedStyle(bundles).gridTemplateColumns.trim().split(/\s+/).length,
				gallery: getComputedStyle(gallery).gridTemplateColumns.trim().split(/\s+/).length
			};
		});
		assert.equal(desktopCols.modeBar, 3);
		assert.equal(desktopCols.bundles, 3);
		assert.equal(desktopCols.gallery, 3);
	} finally {
		await context.close();
	}
});

test('Playwright coarse-pointer sizes all 31 chapter table links >= 44x44px without overflow while desktop fine-pointer and print keep compact 24px minimums', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const coarseContext = await browser.newContext({
		viewport: { width: 1024, height: 768 },
		hasTouch: true,
		reducedMotion: 'reduce'
	});
	await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());

	try {
		const page = await coarseContext.newPage();
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		await page.goto(`${sharedHarness.origin}/__test/safety-report`, { waitUntil: 'load' });
		await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 15_000 });
		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);

		await page.evaluate(() => {
			for (const details of document.querySelectorAll('.report-reading > details')) {
				if (details instanceof HTMLDetailsElement) details.open = true;
			}
		});

		for (const vp of [
			{ width: 1024, height: 768 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
			const metrics = await page.evaluate(() => {
				const chapterIds = ['chapter-1', 'chapter-2'];
				const links = chapterIds.flatMap((id) =>
					[...document.querySelectorAll(`#${id} .chapter-copy table a`)].map((a) => {
						const rect = a.getBoundingClientRect();
						return {
							chapter: id,
							text: (a.textContent || '').trim(),
							width: rect.width,
							height: rect.height
						};
					})
				);
				return {
					pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
					docScrollWidth: document.documentElement.scrollWidth,
					links
				};
			});

			assert.equal(
				metrics.pointerCoarse,
				true,
				`Expected (pointer: coarse) match at ${vp.width}x${vp.height}`
			);
			assert.ok(
				metrics.docScrollWidth <= vp.width,
				`Expected zero document overflow on coarse pointer at ${vp.width}x${vp.height}, got ${metrics.docScrollWidth}`
			);
			assert.equal(
				metrics.links.length,
				31,
				`Expected 31 rendered chapter table links in chapter-1 and chapter-2, got ${metrics.links.length}`
			);
			const undersized = metrics.links.filter((link) => link.width < 43.5 || link.height < 43.5);
			assert.deepEqual(
				undersized,
				[],
				`Expected all 31 coarse-pointer chapter table links >= 44x44px at ${vp.width}x${vp.height}, got: ${JSON.stringify(undersized)}`
			);
		}

		// Print media keeps compact 24px minimums even on a narrow coarse-pointer device
		await page.emulateMedia({ media: 'print' });
		const printStyles = await page.evaluate(() => {
			const firstLink = document.querySelector('#chapter-1 .chapter-copy table a');
			if (!firstLink) return null;
			const cs = getComputedStyle(firstLink);
			return { minWidth: cs.minWidth, minHeight: cs.minHeight };
		});
		assert.deepEqual(
			printStyles,
			{ minWidth: '24px', minHeight: '24px' },
			'Expected @media print to keep compact 24px table link minimums'
		);
	} finally {
		await coarseContext.close();
	}

	const desktopContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		reducedMotion: 'reduce'
	});
	await desktopContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());

	try {
		const page = await desktopContext.newPage();
		await page.goto(`${sharedHarness.origin}/__test/safety-report`, { waitUntil: 'load' });
		await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 15_000 });
		await page.evaluate(() => {
			for (const details of document.querySelectorAll('.report-reading > details')) {
				if (details instanceof HTMLDetailsElement) details.open = true;
			}
		});
		const desktopStyles = await page.evaluate(() => {
			const firstLink = document.querySelector('#chapter-1 .chapter-copy table a');
			if (!firstLink) return null;
			const cs = getComputedStyle(firstLink);
			return {
				pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
				minWidth: cs.minWidth,
				minHeight: cs.minHeight
			};
		});
		assert.deepEqual(
			desktopStyles,
			{ pointerCoarse: false, minWidth: '24px', minHeight: '24px' },
			'Expected desktop fine-pointer viewport (>720px) to keep compact 24px table link minimums'
		);
	} finally {
		await desktopContext.close();
	}
});

test('Playwright verifies keyboard skip links, zero-yank focus order across citations/search/assistant, profile #road-id jumps, and standalone + embedded ride widget skip boundaries', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		reducedMotion: 'reduce'
	});
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());

	try {
		const pageErrors = [];
		const openTrackedPage = async () => {
			const nextPage = await context.newPage();
			nextPage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
			return nextPage;
		};
		let page = await openTrackedPage();

		const gotoReady = async (url) => {
			await page.goto(url, { waitUntil: 'load' });
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30_000 });
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		const assertZeroBackwardScrollOnTab = async (label) => {
			const beforeY = await page.evaluate(() => window.scrollY);
			await page.keyboard.press('Tab');
			const after = await page.evaluate(() => ({
				scrollY: window.scrollY,
				activeTag: document.activeElement?.tagName,
				activeId: document.activeElement?.id || ''
			}));
			assert.notEqual(
				after.activeTag,
				'BODY',
				`Expected Tab after ${label} to stay on an interactive control, not BODY`
			);
			assert.ok(
				after.scrollY >= beforeY - 2,
				`Expected 0px backward scroll on Tab after ${label} (before=${beforeY}px, after=${after.scrollY}px)`
			);
			return after;
		};

		// 1. .skip-report across Read, Campaign, and Evidence modes focuses #panel-* and next Tab enters the panel
		for (const mode of ['read', 'campaign', 'evidence']) {
			await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=${mode}`);
			await page.focus('.skip-report');
			await page.keyboard.press('Enter');
			const panelId = `panel-${mode}`;
			await page.waitForFunction(
				(expectedId) => document.activeElement?.id === expectedId,
				panelId
			);
			const nextInPanel = await page.evaluate((expectedId) => {
				const panel = document.getElementById(expectedId);
				return Boolean(panel && panel === document.activeElement);
			}, panelId);
			assert.equal(nextInPanel, true, `Expected .skip-report to focus #${panelId}`);

			await assertZeroBackwardScrollOnTab(`.skip-report (${mode})`);
			const insidePanel = await page.evaluate((expectedId) => {
				const panel = document.getElementById(expectedId);
				return Boolean(
					panel && panel.contains(document.activeElement) && panel !== document.activeElement
				);
			}, panelId);
			assert.equal(
				insidePanel,
				true,
				`Expected next Tab after .skip-report (${mode}) to enter #${panelId}`
			);
		}

		// 2. .skip-link (#main-content) on ?mode=campaign and ?mode=evidence keeps activeMode instead of resetting to read
		for (const mode of ['campaign', 'evidence']) {
			await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=${mode}`);
			await page.focus('.skip-link');
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => document.activeElement?.id === 'main-content');
			const stateAfterMainSkip = await page.evaluate(() => ({
				activeId: document.activeElement?.id,
				selectedTabId: document.querySelector('.mode-tab[aria-selected="true"]')?.id,
				readHidden: document.getElementById('panel-read')?.hidden
			}));
			assert.equal(stateAfterMainSkip.activeId, 'main-content');
			assert.equal(
				stateAfterMainSkip.selectedTabId,
				`tab-${mode}`,
				`Expected .skip-link on ?mode=${mode} to keep tab-${mode} active`
			);
			assert.equal(stateAfterMainSkip.readHidden, true);
		}

		// 3. In-report jumps (#chapter-4, #section-18, #r42-chart, #asset-*, .search-hit, #ref-R*) move focus with 0px backward Tab scroll
		await gotoReady(`${sharedHarness.origin}/__test/safety-report`);

		// Jump to #chapter-4 via hero example link
		await page.focus('a.primary-link[href="#chapter-4"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const ch4 = document.getElementById('chapter-4');
			return (
				ch4 instanceof HTMLDetailsElement &&
				ch4.open &&
				document.activeElement === ch4.querySelector(':scope > summary')
			);
		});
		await assertZeroBackwardScrollOnTab('#chapter-4');

		// Jump to #section-18 inside Chapter 4
		await page.focus('#chapter-4 .chapter-links a[href="#section-18"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => document.activeElement?.id === 'section-18');
		const section18TabIndex = await page.evaluate(() =>
			document.getElementById('section-18')?.getAttribute('tabindex')
		);
		assert.equal(section18TabIndex, '-1');
		await assertZeroBackwardScrollOnTab('#section-18');

		// Jump to #r42-chart in Evidence mode (previously yanked Tab 6,565px backward)
		await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=evidence`);
		await page.focus('a.chart-link[href="#r42-chart"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => document.activeElement?.id === 'r42-chart');
		const afterR42Tab = await assertZeroBackwardScrollOnTab('#r42-chart');
		assert.equal(afterR42Tab.activeId, 'interval-outcome');

		// Jump from #r42-chart up to #ref-R42 study disclosure
		await page.focus('#r42-chart a[href="#ref-R42"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const r42 = document.getElementById('ref-R42');
			return (
				r42 instanceof HTMLDetailsElement &&
				r42.open &&
				document.activeElement === r42.querySelector(':scope > summary')
			);
		});
		await assertZeroBackwardScrollOnTab('#ref-R42');

		// Jump to #asset-* from CampaignPlanner "View set in gallery ↓" button
		await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=campaign`);
		await page.focus('.planner .material-links button.link-button');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => Boolean(document.activeElement?.id?.startsWith('asset-')));
		await assertZeroBackwardScrollOnTab('#asset-*');

		// Jump via .search-hit item (which unmounts search results on selection)
		await gotoReady(`${sharedHarness.origin}/__test/safety-report`);
		await page.fill('#report-search', 'R42');
		await page.waitForSelector('.search-hit');
		await page.focus('.search-hit >> nth=0');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const r42 = document.getElementById('ref-R42');
			return (
				r42 instanceof HTMLDetailsElement &&
				r42.open &&
				document.activeElement === r42.querySelector(':scope > summary')
			);
		});
		await assertZeroBackwardScrollOnTab('.search-hit -> #ref-R42');

		// 4. GlobalAssistant citation click closes modal and moves activeElement to target record instead of body
		await page.addInitScript(() => {
			window.localStorage.setItem(
				'3fp-assistant-chat-guest:safety-report',
				JSON.stringify([
					{
						id: 'welcome',
						role: 'assistant',
						synthetic: true,
						mode: 'discover',
						content: 'Welcome'
					},
					{
						id: 'msg-user-1',
						role: 'user',
						synthetic: false,
						mode: 'safety-report',
						content: 'What did R42 measure?'
					},
					{
						id: 'msg-assistant-1',
						role: 'assistant',
						synthetic: false,
						mode: 'safety-report',
						content: 'Bicycle light trial findings are documented in [R42] and [Chapter 4].'
					}
				])
			);
		});
		await gotoReady(`${sharedHarness.origin}/__test/safety-report?assistant=1`);
		await page.click('.assistant-lane-root button');
		await page.waitForSelector('[role="dialog"] a[href="#ref-R42"]');
		await page.focus('[role="dialog"] a[href="#ref-R42"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const dialogOpen = Boolean(document.querySelector('[role="dialog"]'));
			const r42 = document.getElementById('ref-R42');
			return (
				!dialogOpen &&
				r42 instanceof HTMLDetailsElement &&
				r42.open &&
				document.activeElement === r42.querySelector(':scope > summary')
			);
		});
		await assertZeroBackwardScrollOnTab('GlobalAssistant citation -> #ref-R42');

		// 5. Profile readiness tile jump opens Emergency ID panel, focuses #road-id-medical, and places next Tab inside controls
		await page.close();
		page = await openTrackedPage();
		await gotoReady(`${sharedHarness.origin}/__test/profile`);
		const initialRoadIdHidden = await page.evaluate(
			() => document.getElementById('panel-road-id')?.hidden
		);
		assert.equal(initialRoadIdHidden, true);
		await page.focus('button[data-readiness-pillar="medical"]');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const panel = document.getElementById('panel-road-id');
			return Boolean(panel && !panel.hidden && document.activeElement?.id === 'road-id-medical');
		});
		await assertZeroBackwardScrollOnTab('profile #road-id-medical');
		const nextFocusInsideRoadId = await page.evaluate(() => {
			const roadId = document.getElementById('road-id');
			return Boolean(
				roadId && roadId.contains(document.activeElement) && roadId !== document.activeElement
			);
		});
		assert.equal(nextFocusInsideRoadId, true, 'Expected next Tab to enter #road-id controls');

		// 6. Standalone /ride/widget/frame and embedded iframe.rides-widget-iframe skip link bypasses all toolbar, legend, and filter controls
		await page.close();
		page = await openTrackedPage();
		await gotoReady(`${sharedHarness.origin}/__test/ride-widget-frame`);
		const headerControlCount = await page.evaluate(
			() =>
				document.querySelectorAll(
					'.widget-shell-header :is(button, a[href], input, select, textarea)'
				).length
		);
		assert.ok(
			headerControlCount >= 8,
			`Expected >=8 widget header/legend/filter controls before main, got ${headerControlCount}`
		);
		await page.focus('.skip-link');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const active = document.activeElement;
			return (
				active?.tagName === 'MAIN' &&
				active.id === 'main-content' &&
				active.classList.contains('widget-body')
			);
		});
		await page.keyboard.press('Tab');
		const firstControlAfterWidgetSkip = await page.evaluate(() => ({
			inMain: Boolean(
				document.querySelector('main#main-content.widget-body')?.contains(document.activeElement)
			),
			isRideCard: Boolean(document.activeElement?.classList.contains('ride-card'))
		}));
		assert.deepEqual(firstControlAfterWidgetSkip, { inMain: true, isRideCard: true });

		// Embedded iframe on partner calendar (/biketempe/calendar equivalent)
		await page.goto(`${sharedHarness.origin}/__test/biketempe-calendar`, {
			waitUntil: 'load'
		});
		const widgetFrame = page.frameLocator('iframe.rides-widget-iframe');
		await widgetFrame.locator('.ride-card').first().waitFor({ state: 'visible', timeout: 15_000 });
		await widgetFrame.locator('.skip-link').focus();
		await page.keyboard.press('Enter');
		const iframeSkipResult = await widgetFrame
			.locator('main#main-content.widget-body')
			.evaluate((mainEl) => document.activeElement === mainEl);
		assert.equal(
			iframeSkipResult,
			true,
			'Expected Skip to main content inside iframe.rides-widget-iframe to focus main#main-content.widget-body'
		);
		await page.keyboard.press('Tab');
		const iframeNextTabOnRideCard = await widgetFrame
			.locator('main#main-content.widget-body')
			.evaluate((mainEl) =>
				Boolean(
					mainEl.contains(document.activeElement) &&
					document.activeElement?.classList.contains('ride-card')
				)
			);
		assert.equal(iframeNextTabOnRideCard, true);
	} finally {
		await context.close();
	}
});

test('Playwright verifies GlobalAssistant coarse-pointer 44px touch targets, 8px spacing, inline link exemption, and desktop compactness', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const seededMessages = [
		{
			id: 'welcome',
			role: 'assistant',
			synthetic: true,
			mode: 'safety-report',
			content:
				'Ask about cycling safety campaigns, or visit [Learn library](/learn) for more guides.'
		},
		{
			id: 'msg-user-1',
			role: 'user',
			synthetic: false,
			mode: 'safety-report',
			content: 'Show evidence from [Learn](/learn) and templates.'
		},
		{
			id: 'msg-assistant-evidence',
			role: 'assistant',
			synthetic: false,
			mode: 'safety-report',
			content: 'Bicycle light findings appear in [R42] and [Chapter 4].',
			reportEvidence: {
				sections: [
					{ id: 'chapter-4', title: 'Passing behavior and visibility' },
					{ id: 'chapter-5', title: 'Campaign messaging strategy' }
				],
				sources: [
					{
						record: 'R42',
						title: 'Daytime running lights field trial',
						url: 'https://example.org/r42'
					}
				]
			},
			templates: [
				{
					assetId: 'tpl-1',
					title: 'Three-Foot Passing Yard Sign',
					src: '/favicon.ico',
					alt: 'Yard sign preview',
					pdfUrl: '/templates/sign.pdf',
					editableUrl: '/templates/sign.pptx',
					canvaTemplateUrl: 'https://www.canva.com/design/example'
				}
			]
		}
	];

	for (const vp of [
		{ width: 375, height: 667 },
		{ width: 390, height: 844 }
	]) {
		const context = await browser.newContext({
			viewport: vp,
			hasTouch: true,
			isMobile: true
		});
		try {
			// Pass 1: Fresh conversation (starter prompts visible alongside mode tabs)
			const freshPage = await context.newPage();
			await freshPage.goto(`${sharedHarness.origin}/__test/safety-report?assistant=1`, {
				waitUntil: 'load'
			});
			await freshPage.waitForFunction(() => window.__TEST_READY === true, null, {
				timeout: 15_000
			});
			await freshPage.click('.assistant-lane-root button');
			await freshPage.waitForSelector('.assistant-lane-dialog');

			const freshMetrics = await freshPage.evaluate(() => {
				const coarseMatches = window.matchMedia('(pointer: coarse)').matches;
				const dialog = document.querySelector('.assistant-lane-dialog');
				if (!dialog) {
					throw new Error('Expected .assistant-lane-dialog to be rendered');
				}

				const measure = (el) => {
					const r = el.getBoundingClientRect();
					return {
						tag: el.tagName.toLowerCase(),
						text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
						width: r.width,
						height: r.height,
						left: r.left,
						right: r.right,
						top: r.top,
						bottom: r.bottom
					};
				};

				const getHorizontalGaps = (els) => {
					const rects = els.map((el) => el.getBoundingClientRect());
					const gaps = [];
					for (let i = 1; i < rects.length; i += 1) {
						if (Math.abs(rects[i].top - rects[i - 1].top) < 8) {
							gaps.push(rects[i].left - rects[i - 1].right);
						}
					}
					return gaps;
				};

				const modeGroup = dialog.querySelector('[role="group"][aria-label="Assistant mode"]');
				if (!modeGroup) {
					throw new Error('Expected Assistant mode group to be rendered');
				}
				const modeTabs = [...modeGroup.querySelectorAll('button')].map(measure);
				const modeTabGaps = getHorizontalGaps([...modeGroup.querySelectorAll('button')]);
				const modeGroupOverflow = modeGroup.scrollWidth - modeGroup.clientWidth;

				const starterGroup = dialog.querySelector('[role="group"][aria-label="Starter prompts"]');
				if (!starterGroup) {
					throw new Error('Expected Starter prompts group to be rendered');
				}
				const starterChips = [...starterGroup.querySelectorAll('button')].map(measure);
				const starterChipGaps = getHorizontalGaps([...starterGroup.querySelectorAll('button')]);

				return {
					coarseMatches,
					modeTabs,
					modeTabGaps,
					modeGroupOverflow,
					starterChips,
					starterChipGaps
				};
			});

			assert.equal(
				freshMetrics.coarseMatches,
				true,
				`Expected (pointer: coarse) to match at ${vp.width}x${vp.height}`
			);
			assert.equal(freshMetrics.modeTabs.length, 2, 'Expected 2 mode switcher tabs');
			for (const tab of freshMetrics.modeTabs) {
				assert.ok(
					tab.height >= 43.5 && tab.width >= 43.5,
					`Expected mode tab "${tab.text}" >= 44x44px at ${vp.width}x${vp.height}, got ${tab.width.toFixed(1)}x${tab.height.toFixed(1)}`
				);
			}
			for (const gap of freshMetrics.modeTabGaps) {
				assert.ok(
					gap >= 7.5,
					`Expected mode tab gap >= 8px at ${vp.width}x${vp.height}, got ${gap.toFixed(1)}px`
				);
			}
			assert.ok(
				freshMetrics.modeGroupOverflow <= 1,
				`Expected no horizontal overflow in mode tab bar at ${vp.width}x${vp.height}, got ${freshMetrics.modeGroupOverflow}px`
			);

			assert.ok(freshMetrics.starterChips.length >= 2, 'Expected starter prompt chips');
			const firstChipTop = freshMetrics.starterChips[0].top;
			for (const chip of freshMetrics.starterChips) {
				assert.ok(
					chip.height >= 43.5 && chip.width >= 43.5,
					`Expected starter chip "${chip.text}" >= 44x44px at ${vp.width}x${vp.height}, got ${chip.width.toFixed(1)}x${chip.height.toFixed(1)}`
				);
				assert.ok(
					Math.abs(chip.top - firstChipTop) < 2,
					`Expected single-row starter prompts at ${vp.width}x${vp.height}`
				);
			}
			for (const gap of freshMetrics.starterChipGaps) {
				assert.ok(
					gap >= 7.5,
					`Expected starter chip gap >= 8px at ${vp.width}x${vp.height}, got ${gap.toFixed(1)}px`
				);
			}
			await freshPage.close();

			// Pass 2: Seeded conversation (evidence links, templates, proposals, inline citations/links)
			const page = await context.newPage();
			await page.addInitScript((messagesJson) => {
				window.localStorage.setItem('3fp-assistant-chat-guest:safety-report', messagesJson);
			}, JSON.stringify(seededMessages));

			await page.goto(`${sharedHarness.origin}/__test/safety-report?assistant=1`, {
				waitUntil: 'load'
			});
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 15_000 });
			await page.click('.assistant-lane-root button');
			await page.waitForSelector('.assistant-lane-dialog');

			const metrics = await page.evaluate(() => {
				const dialog = document.querySelector('.assistant-lane-dialog');
				if (!dialog) {
					throw new Error('Expected .assistant-lane-dialog to be rendered');
				}

				const measure = (el) => {
					const r = el.getBoundingClientRect();
					return {
						tag: el.tagName.toLowerCase(),
						text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
						width: r.width,
						height: r.height,
						left: r.left,
						right: r.right,
						top: r.top,
						bottom: r.bottom
					};
				};

				const inlineCitations = [
					...dialog.querySelectorAll('.assistant-message-copy p a:not(.assistant-link)')
				].map(measure);
				const inlineProseLinks = [
					...dialog.querySelectorAll('.assistant-message-copy a.assistant-link')
				].map(measure);

				const allStandaloneControls = [...dialog.querySelectorAll('button, a[href]')]
					.filter((el) => !el.closest('.assistant-message-copy'))
					.map(measure);

				const getHorizontalGaps = (els) => {
					const rects = els.map((el) => el.getBoundingClientRect());
					const gaps = [];
					for (let i = 1; i < rects.length; i += 1) {
						if (Math.abs(rects[i].top - rects[i - 1].top) < 8) {
							gaps.push(rects[i].left - rects[i - 1].right);
						}
					}
					return gaps;
				};

				const proposalActionGroups = [...dialog.querySelectorAll('.flex.flex-wrap.gap-2')]
					.filter((group) => group.querySelectorAll('button, a[href]').length >= 2)
					.map((group) => getHorizontalGaps([...group.querySelectorAll('button, a[href]')]));

				const chatBody = dialog.querySelector('.overflow-y-auto');
				const chatBodyOverflow = chatBody ? chatBody.scrollWidth - chatBody.clientWidth : 0;

				return {
					inlineCitations,
					inlineProseLinks,
					allStandaloneControls,
					proposalActionGroups,
					chatBodyOverflow
				};
			});

			assert.ok(
				metrics.allStandaloneControls.length >= 12,
				`Expected at least 12 standalone controls in seeded drawer, got ${metrics.allStandaloneControls.length}`
			);
			for (const ctrl of metrics.allStandaloneControls) {
				assert.ok(
					ctrl.height >= 43.5 && ctrl.width >= 43.5,
					`Expected standalone ${ctrl.tag} "${ctrl.text}" >= 44x44px at ${vp.width}x${vp.height}, got ${ctrl.width.toFixed(1)}x${ctrl.height.toFixed(1)}`
				);
			}

			for (const gaps of metrics.proposalActionGroups) {
				for (const gap of gaps) {
					assert.ok(
						gap >= 7.5,
						`Expected adjacent control gap >= 8px at ${vp.width}x${vp.height}, got ${gap.toFixed(1)}px`
					);
				}
			}

			// Inline citation pills must reach >= 44x44px on coarse pointers, while prose links stay compact (< 36px)
			assert.ok(metrics.inlineCitations.length >= 1, 'Expected inline safety-report citations');
			for (const citation of metrics.inlineCitations) {
				assert.ok(
					citation.height >= 43.5 && citation.width >= 43.5,
					`Expected inline citation "${citation.text}" >= 44x44px at ${vp.width}x${vp.height}, got ${citation.width.toFixed(1)}x${citation.height.toFixed(1)}`
				);
			}
			assert.ok(metrics.inlineProseLinks.length >= 1, 'Expected inline .assistant-link prose link');
			for (const link of metrics.inlineProseLinks) {
				assert.ok(
					link.height < 36,
					`Expected inline prose link "${link.text}" to stay compact (<36px), got ${link.height.toFixed(1)}px`
				);
			}

			// Zero horizontal overflow outside the starter prompts strip
			assert.ok(
				metrics.chatBodyOverflow <= 1,
				`Expected no horizontal overflow in chat body at ${vp.width}x${vp.height}, got ${metrics.chatBodyOverflow}px`
			);
		} finally {
			await context.close();
		}
	}

	// Desktop fine-pointer check: ensure desktop dimensions remain compact (< 44px)
	const desktopContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});
	try {
		const page = await desktopContext.newPage();
		await page.goto(`${sharedHarness.origin}/__test/safety-report?assistant=1`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 15_000 });
		await page.click('.assistant-lane-root button');
		await page.waitForSelector('.assistant-lane-dialog');

		const desktopMetrics = await page.evaluate(() => {
			const fineMatches = window.matchMedia('(pointer: fine)').matches;
			const dialog = document.querySelector('.assistant-lane-dialog');
			if (!dialog) {
				throw new Error('Expected .assistant-lane-dialog to be rendered');
			}
			const modeTabs = [
				...dialog.querySelectorAll('[role="group"][aria-label="Assistant mode"] button')
			].map((el) => el.getBoundingClientRect().height);
			const starterChips = [
				...dialog.querySelectorAll('[role="group"][aria-label="Starter prompts"] button')
			].map((el) => el.getBoundingClientRect().height);
			return { fineMatches, modeTabs, starterChips };
		});

		assert.equal(desktopMetrics.fineMatches, true, 'Expected (pointer: fine) on desktop');
		for (const h of desktopMetrics.modeTabs) {
			assert.ok(h < 42, `Expected desktop mode tab to stay compact (<42px), got ${h.toFixed(1)}px`);
		}
		for (const h of desktopMetrics.starterChips) {
			assert.ok(
				h < 36,
				`Expected desktop starter chip to stay compact (<36px), got ${h.toFixed(1)}px`
			);
		}
	} finally {
		await desktopContext.close();
	}
});

test('Playwright verifies keyboard-focusable scroll regions, focus-visible outlines, arrow-key scrolling, and desktop cleanup on safety report', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		reducedMotion: 'reduce'
	});
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());

	try {
		const page = await context.newPage();
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		const gotoReady = async (url) => {
			await page.goto(url, { waitUntil: 'load' });
			await page.waitForFunction(() => window.__TEST_READY === true, null, {
				timeout: 15_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		// 1. Evidence chart (.chart-scroll) at 320x568 and 375x667
		await gotoReady(`${sharedHarness.origin}/__test/safety-report?mode=evidence`);
		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);
			await page.waitForFunction(() => {
				const el = document.querySelector('#r42-chart .chart-scroll');
				return el?.getAttribute('data-overflowing') === 'true';
			});

			const chartAttrs = await page.evaluate(() => {
				const el = document.querySelector('#r42-chart .chart-scroll');
				return {
					tabindex: el?.getAttribute('tabindex'),
					role: el?.getAttribute('role'),
					ariaLabel: el?.getAttribute('aria-label'),
					overflowing: el?.getAttribute('data-overflowing')
				};
			});
			assert.equal(chartAttrs.tabindex, '0', `Expected chart-scroll tabindex=0 at ${vp.width}px`);
			assert.equal(chartAttrs.role, 'region');
			assert.match(chartAttrs.ariaLabel || '', /Study R42 confidence interval chart:/);
			assert.equal(chartAttrs.overflowing, 'true');
		}

		// Verify keyboard focus outline + arrow-key horizontal scroll on .chart-scroll at 320x568
		await page.setViewportSize({ width: 320, height: 568 });
		await page.evaluate(() => {
			const el = document.querySelector('#r42-chart .chart-scroll');
			if (el instanceof HTMLElement) el.scrollLeft = 0;
		});
		await page.locator('#interval-outcome').focus();
		await page.keyboard.press('Tab');
		const chartFocusState = await page.evaluate(() => {
			const el = document.querySelector('#r42-chart .chart-scroll');
			const style = el ? getComputedStyle(el) : null;
			return {
				isActive: document.activeElement === el,
				matchesFocusVisible: Boolean(el?.matches(':focus-visible')),
				outlineStyle: style?.outlineStyle,
				outlineWidth: parseFloat(style?.outlineWidth || '0'),
				scrollLeftBefore: el?.scrollLeft ?? 0
			};
		});
		assert.equal(chartFocusState.isActive, true, 'Expected Tab from select to focus .chart-scroll');
		assert.equal(chartFocusState.matchesFocusVisible, true);
		assert.notEqual(chartFocusState.outlineStyle, 'none');
		assert.ok(chartFocusState.outlineWidth >= 2);
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(() => {
			const el = document.querySelector('#r42-chart .chart-scroll');
			return Boolean(el && el.scrollLeft > 0);
		});

		// Dynamic label updates when outcome changes
		await page.selectOption('#interval-outcome', '2');
		const updatedChartLabel = await page.evaluate(() =>
			document.querySelector('#r42-chart .chart-scroll')?.getAttribute('aria-label')
		);
		assert.match(updatedChartLabel || '', /Multi-party accidents in darkness/);

		// Desktop width: .chart-scroll fits and omits tabindex, role, aria-label
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForFunction(() => {
			const el = document.querySelector('#r42-chart .chart-scroll');
			return el?.getAttribute('data-overflowing') === 'false';
		});
		const desktopChartAttrs = await page.evaluate(() => {
			const el = document.querySelector('#r42-chart .chart-scroll');
			return {
				tabindex: el?.getAttribute('tabindex'),
				role: el?.getAttribute('role'),
				ariaLabel: el?.getAttribute('aria-label')
			};
		});
		assert.deepEqual(desktopChartAttrs, { tabindex: null, role: null, ariaLabel: null });

		// 2. Read Report: chapter tables (.chapter-table-scroll) and EncounterLab (.scene) at 320x568
		await page.setViewportSize({ width: 320, height: 568 });
		await page.click('#tab-read');
		await page.evaluate(() => {
			for (const details of document.querySelectorAll('.report-reading > details')) {
				if (details instanceof HTMLDetailsElement) details.open = true;
			}
		});
		await page.waitForFunction(() => {
			const scene = document.querySelector('#chapter-4 .scene');
			return scene?.getAttribute('data-overflowing') === 'true';
		});

		// Under headless fallback fonts (external fonts aborted), chapter tables may wrap within 280px;
		// force #chapter-12's table wider (matching live web-font / zoomed overflow) to verify
		// syncChapterTableWrap + ResizeObserver delegation, keyboard focus, outline, and arrow scrolling.
		await page.evaluate(() => {
			const table = document.querySelector('#chapter-12 .chapter-table-scroll table');
			if (table instanceof HTMLElement) table.style.minWidth = '460px';
		});
		await page.waitForFunction(() => {
			const tableScroll = document.querySelector('#chapter-12 .chapter-table-scroll');
			return tableScroll?.getAttribute('data-overflowing') === 'true';
		});

		const readRegionState = await page.evaluate(() => {
			const scenes = [...document.querySelectorAll('.chapter-interactive .scene')].map((el) => ({
				overflowing: el.scrollWidth > el.clientWidth + 1,
				dataOverflowing: el.getAttribute('data-overflowing'),
				tabindex: el.getAttribute('tabindex'),
				role: el.getAttribute('role'),
				ariaLabel: el.getAttribute('aria-label')
			}));
			const overflowingTables = [
				...document.querySelectorAll('.chapter-copy .chapter-table-scroll')
			]
				.filter((el) => el.scrollWidth > el.clientWidth + 1)
				.map((el) => ({
					dataOverflowing: el.getAttribute('data-overflowing'),
					tabindex: el.getAttribute('tabindex'),
					role: el.getAttribute('role'),
					ariaLabel: el.getAttribute('aria-label')
				}));
			return { scenes, overflowingTables };
		});

		assert.ok(readRegionState.scenes.length >= 2, 'Expected both EncounterLab .scene elements');
		for (const scene of readRegionState.scenes) {
			assert.equal(scene.overflowing, true);
			assert.equal(scene.dataOverflowing, 'true');
			assert.equal(scene.tabindex, '0');
			assert.equal(scene.role, 'region');
			assert.match(scene.ariaLabel || '', /^Road scene:/);
		}
		assert.equal(
			new Set(readRegionState.scenes.map((s) => s.ariaLabel)).size,
			readRegionState.scenes.length,
			'Expected unique aria-labels across EncounterLab scenes'
		);

		assert.ok(
			readRegionState.overflowingTables.length >= 1,
			'Expected overflowing chapter tables at 320px'
		);
		for (const table of readRegionState.overflowingTables) {
			assert.equal(table.dataOverflowing, 'true');
			assert.equal(table.tabindex, '0');
			assert.equal(table.role, 'region');
			assert.match(table.ariaLabel || '', /^Scrollable table/);
		}

		// Focus #chapter-12 .chapter-table-scroll via keyboard Tab and scroll horizontally with ArrowRight
		await page.evaluate(() => {
			const el = document.querySelector('#chapter-12 .chapter-table-scroll');
			if (el instanceof HTMLElement) {
				el.scrollLeft = 0;
				el.scrollIntoView({ block: 'center' });
			}
		});
		await page.locator('#chapter-12 > summary').focus();
		let focusedTable12 = false;
		for (let i = 0; i < 15; i += 1) {
			await page.keyboard.press('Tab');
			focusedTable12 = await page.evaluate(
				() => document.activeElement === document.querySelector('#chapter-12 .chapter-table-scroll')
			);
			if (focusedTable12) break;
		}
		assert.equal(focusedTable12, true, 'Expected Tab to reach #chapter-12 .chapter-table-scroll');
		const table12FocusStyle = await page.evaluate(() => {
			const el = document.querySelector('#chapter-12 .chapter-table-scroll');
			const style = el ? getComputedStyle(el) : null;
			return {
				matchesFocusVisible: Boolean(el?.matches(':focus-visible')),
				outlineStyle: style?.outlineStyle,
				outlineWidth: parseFloat(style?.outlineWidth || '0')
			};
		});
		assert.equal(table12FocusStyle.matchesFocusVisible, true);
		assert.notEqual(table12FocusStyle.outlineStyle, 'none');
		assert.ok(table12FocusStyle.outlineWidth >= 2);
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(() => {
			const el = document.querySelector('#chapter-12 .chapter-table-scroll');
			return Boolean(el && el.scrollLeft > 0);
		});

		// Focus EncounterLab .scene via keyboard and scroll horizontally with ArrowRight
		await page.evaluate(() => {
			const el = document.querySelector('#chapter-4 .scene');
			if (el instanceof HTMLElement) {
				el.scrollLeft = 0;
				el.scrollIntoView({ block: 'center' });
			}
		});
		await page.locator('#chapter-4 > summary').focus();
		let focusedScene4 = false;
		for (let i = 0; i < 25; i += 1) {
			await page.keyboard.press('Tab');
			focusedScene4 = await page.evaluate(
				() => document.activeElement === document.querySelector('#chapter-4 .scene')
			);
			if (focusedScene4) break;
		}
		assert.equal(focusedScene4, true, 'Expected Tab to reach #chapter-4 .scene');
		const scene4FocusStyle = await page.evaluate(() => {
			const el = document.querySelector('#chapter-4 .scene');
			const style = el ? getComputedStyle(el) : null;
			return {
				matchesFocusVisible: Boolean(el?.matches(':focus-visible')),
				outlineStyle: style?.outlineStyle,
				outlineWidth: parseFloat(style?.outlineWidth || '0')
			};
		});
		assert.equal(scene4FocusStyle.matchesFocusVisible, true);
		assert.notEqual(scene4FocusStyle.outlineStyle, 'none');
		assert.ok(scene4FocusStyle.outlineWidth >= 2);
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(() => {
			const el = document.querySelector('#chapter-4 .scene');
			return Boolean(el && el.scrollLeft > 0);
		});

		// Desktop width: non-overflowing .scene and .chapter-table-scroll omit tabindex/role/aria-label
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForFunction(() => {
			const scene = document.querySelector('#chapter-4 .scene');
			const tableScroll = document.querySelector('#chapter-12 .chapter-table-scroll');
			return (
				scene?.getAttribute('data-overflowing') === 'false' &&
				tableScroll?.getAttribute('data-overflowing') === 'false'
			);
		});
		const desktopReadAttrs = await page.evaluate(() => {
			const scene = document.querySelector('#chapter-4 .scene');
			const tableScroll = document.querySelector('#chapter-12 .chapter-table-scroll');
			return {
				scene: {
					tabindex: scene?.getAttribute('tabindex'),
					role: scene?.getAttribute('role'),
					ariaLabel: scene?.getAttribute('aria-label')
				},
				tableScroll: {
					tabindex: tableScroll?.getAttribute('tabindex'),
					role: tableScroll?.getAttribute('role'),
					ariaLabel: tableScroll?.getAttribute('aria-label')
				}
			};
		});
		assert.deepEqual(desktopReadAttrs.scene, { tabindex: null, role: null, ariaLabel: null });
		assert.deepEqual(desktopReadAttrs.tableScroll, { tabindex: null, role: null, ariaLabel: null });
	} finally {
		await context.close();
	}
});
