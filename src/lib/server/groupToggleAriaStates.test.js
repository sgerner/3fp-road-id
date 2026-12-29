import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

const SVG_POSTER_A =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480"><rect width="640" height="480" fill="#133b4d"/><circle cx="320" cy="240" r="110" fill="#d7f205"/></svg>'
	);

const SVG_POSTER_B =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480"><rect width="640" height="480" fill="#0f172a"/><rect x="80" y="80" width="480" height="320" fill="#22c55e"/></svg>'
	);

async function launchChromium() {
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
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		/** @type {string[]} */
		const candidates = [];
		for (const baseDir of [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			path.join(os.homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
		]) {
			if (!baseDir || !fs.existsSync(baseDir)) continue;
			for (const entry of fs.readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/** @type {{ browser: import('playwright').Browser | null, server: http.Server | null, baseUrl: string }} */
const harness = {
	browser: null,
	server: null,
	baseUrl: ''
};

before(async () => {
	const browser = await launchChromium();
	if (!browser) return;

	const slug = 'tempe-bicycle-action-group';
	const now = new Date();
	const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
	tomorrow.setHours(10, 0, 0, 0);

	const newsPosts = Array.from({ length: 5 }, (_, index) => ({
		id: `post-${index + 1}`,
		slug: `community-update-${index + 1}`,
		title: `Community Update ${index + 1}`,
		preview_text: `Summary for community update ${index + 1}.`,
		is_published: true,
		is_private: false,
		published_at: new Date(now.getTime() - index * 86_400_000).toISOString(),
		updated_at: new Date(now.getTime() - index * 86_400_000).toISOString(),
		created_at: new Date(now.getTime() - index * 86_400_000).toISOString(),
		delivery_summary: null
	}));

	const assetBuckets = [
		{
			slug: 'photos',
			label: 'Photos',
			title: 'Photos',
			count: 3,
			assets: [
				{ id: 'photo-1', title: 'Morning Ride Rollout', href: SVG_POSTER_A },
				{ id: 'photo-2', title: 'Protected Lane Audit', href: SVG_POSTER_B },
				{ id: 'photo-3', title: 'Bike Valet Station', href: SVG_POSTER_A }
			]
		}
	];

	const socialFixture = {
		group: {
			id: 'group-tbag',
			slug,
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			logo_url: SVG_POSTER_A
		},
		accounts: [
			{
				platform: 'facebook',
				status: 'active',
				account_name: 'Tempe Bicycle Action Group'
			}
		],
		pending_connections: []
	};

	const socialPosts = [
		{
			id: 'social-post-1',
			status: 'scheduled',
			post_target: 'page',
			platforms: ['facebook'],
			caption: 'Join our twilight safe-passing community ride this Tuesday at 6:30 PM.',
			scheduled_for: tomorrow.toISOString(),
			media: [{ url: SVG_POSTER_A, file_name: 'twilight-ride.png', mime_type: 'image/png' }]
		}
	];

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href || 'http://127.0.0.1/groups/${slug}/manage/news');
				},
				params: { slug: '${slug}' },
				data: {},
				state: {},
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
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
			export async function applyAction() {}
		`,
		'virtual:group-toggles-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import GroupNewsManagePage from '/src/routes/groups/[slug]/manage/news/+page.svelte';
			import GroupAssetShowcase from '/src/lib/components/groups/GroupAssetShowcase.svelte';
			import GroupSocialManager from '/src/lib/components/groups/GroupSocialManager.svelte';

			const mode = window.__HARNESS_MODE;
			const target = document.getElementById('app');

			flushSync(() => {
				if (mode === 'news') {
					mount(GroupNewsManagePage, {
						target,
						props: {
							data: window.__FIXTURE_DATA,
							form: null
						}
					});
				} else if (mode === 'assets') {
					mount(GroupAssetShowcase, {
						target,
						props: window.__FIXTURE_DATA
					});
				} else if (mode === 'social') {
					mount(GroupSocialManager, {
						target,
						props: window.__FIXTURE_DATA
					});
				}
			});
			window.__HARNESS_READY = true;
		`
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-toggle-aria-vite-'));
	/** @type {any} */
	let buildResult;
	try {
		buildResult = await buildVite({
			root: repoRoot,
			cacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'group-toggle-aria-virtual',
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
				assetsInlineLimit: 0,
				rollupOptions: {
					input: 'virtual:group-toggles-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'bundle.js',
						assetFileNames: 'bundle[extname]'
					}
				}
			}
		});
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}

	const outputs = Array.isArray(buildResult) ? buildResult[0].output : buildResult.output;
	const jsChunk = outputs.find(
		(/** @type {any} */ item) => item.type === 'chunk' && item.fileName === 'bundle.js'
	);
	const cssAssets = outputs.filter(
		(/** @type {any} */ item) => item.type === 'asset' && String(item.fileName).endsWith('.css')
	);
	assert.ok(jsChunk, 'expected compiled client bundle.js');
	const cssText = cssAssets.map((/** @type {any} */ asset) => String(asset.source)).join('\n');

	const newsData = {
		group: socialFixture.group,
		posts: newsPosts,
		initialValues: {
			title: '',
			summary: '',
			bodyMarkdown: '',
			isPublished: false,
			isPrivate: false
		},
		selectedSlug: '',
		selectedPost: null,
		deliveryByPostId: {},
		memberEmailCount: 12,
		memberEmailCountsByStatus: { active: 12 }
	};

	const assetsData = {
		slug,
		buckets: assetBuckets
	};

	const socialData = {
		slug,
		canManageSocial: true,
		showClaimMessage: false,
		group: socialFixture.group
	};

	/**
	 * @param {string} mode
	 * @param {unknown} fixtureData
	 */
	function renderHtml(mode, fixtureData) {
		const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
		return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/bundle.css" />
</head>
<body class="bg-surface-950 text-surface-50">
	<div id="app"></div>
	<script>
		window.__HARNESS_MODE = ${JSON.stringify(mode)};
		window.__FIXTURE_DATA = ${serialized};
	</script>
	<script type="module" src="/bundle.js"></script>
</body>
</html>`;
	}

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/bundle.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/bundle.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssText);
			return;
		}
		if (reqUrl.pathname === '/news') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(renderHtml('news', newsData));
			return;
		}
		if (reqUrl.pathname === '/assets') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(renderHtml('assets', assetsData));
			return;
		}
		if (reqUrl.pathname === '/social') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(renderHtml('social', socialData));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: socialFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: socialPosts }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: [] }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: [], total: 0 }));
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ data: [] }));
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object', 'expected HTTP server address');

	harness.browser = browser;
	harness.server = server;
	harness.baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	await harness.browser?.close().catch(() => {});
	if (harness.server) {
		await new Promise((resolveClose) => {
			harness.server?.close(() => resolveClose(undefined));
		});
	}
});

test('group news manage page exposes aria-expanded and aria-controls on .btn-show-more', async (t) => {
	if (!harness.browser) {
		t.skip('No Chromium or Chrome executable available for Playwright test');
		return;
	}

	const context = await harness.browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.baseUrl}/news`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => /** @type {any} */ (window).__HARNESS_READY === true);

		const showMoreButton = page.locator('.btn-show-more');
		await showMoreButton.waitFor({ state: 'visible' });

		const initialState = await page.evaluate(() => {
			const button = document.querySelector('.btn-show-more');
			const controlsId = button?.getAttribute('aria-controls') || '';
			const controlledEl = controlsId ? document.getElementById(controlsId) : null;
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: controlsId,
				ariaLabel: button?.getAttribute('aria-label'),
				text: button?.textContent?.trim(),
				controlledMatchesPostsContainer: Boolean(
					controlledEl?.classList.contains('posts-container')
				),
				postCount: document.querySelectorAll('.posts-container .post-row').length
			};
		});

		assert.equal(initialState.ariaExpanded, 'false');
		assert.equal(initialState.ariaControls, 'manage-updates-posts-list');
		assert.equal(initialState.ariaLabel, null);
		assert.equal(initialState.text, 'Show 2 more');
		assert.equal(initialState.controlledMatchesPostsContainer, true);
		assert.equal(initialState.postCount, 3);

		await showMoreButton.click();

		const expandedState = await page.evaluate(() => {
			const button = document.querySelector('.btn-show-more');
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: button?.getAttribute('aria-controls'),
				text: button?.textContent?.trim(),
				postCount: document.querySelectorAll('.posts-container .post-row').length
			};
		});

		assert.equal(expandedState.ariaExpanded, 'true');
		assert.equal(expandedState.ariaControls, 'manage-updates-posts-list');
		assert.equal(expandedState.text, 'Show less');
		assert.equal(expandedState.postCount, 5);

		await showMoreButton.click();

		const collapsedAgainState = await page.evaluate(() => {
			const button = document.querySelector('.btn-show-more');
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				text: button?.textContent?.trim(),
				postCount: document.querySelectorAll('.posts-container .post-row').length
			};
		});

		assert.equal(collapsedAgainState.ariaExpanded, 'false');
		assert.equal(collapsedAgainState.text, 'Show 2 more');
		assert.equal(collapsedAgainState.postCount, 3);
	} finally {
		await context.close();
	}
});

test('GroupAssetShowcase exposes aria-pressed on lightbox mode toggle and resets on grid selection', async (t) => {
	if (!harness.browser) {
		t.skip('No Chromium or Chrome executable available for Playwright test');
		return;
	}

	const context = await harness.browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.baseUrl}/assets`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => /** @type {any} */ (window).__HARNESS_READY === true);

		await page.locator('button[aria-label^="Preview "]').first().click();

		const dialog = page.locator('dialog[open]');
		await dialog.waitFor({ state: 'visible' });

		const modeToggle = dialog.locator('button', { hasText: /Grid|Large/i });
		await modeToggle.waitFor({ state: 'visible' });

		assert.equal(await modeToggle.getAttribute('aria-pressed'), 'false');
		assert.equal(await modeToggle.getAttribute('aria-label'), null);
		assert.equal((await modeToggle.textContent())?.trim(), 'Grid');

		await modeToggle.click();

		assert.equal(await modeToggle.getAttribute('aria-pressed'), 'true');
		assert.equal(await modeToggle.getAttribute('aria-label'), null);
		assert.equal((await modeToggle.textContent())?.trim(), 'Large');

		// Selecting a grid thumbnail returns to single mode and resets aria-pressed to false
		await dialog.locator('button[aria-label="Select Protected Lane Audit"]').click();

		assert.equal(await modeToggle.getAttribute('aria-pressed'), 'false');
		assert.equal((await modeToggle.textContent())?.trim(), 'Grid');

		// Toggling directly from Grid -> Large -> Grid also updates aria-pressed cleanly
		await modeToggle.click();
		assert.equal(await modeToggle.getAttribute('aria-pressed'), 'true');
		assert.equal((await modeToggle.textContent())?.trim(), 'Large');

		await modeToggle.click();
		assert.equal(await modeToggle.getAttribute('aria-pressed'), 'false');
		assert.equal((await modeToggle.textContent())?.trim(), 'Grid');
	} finally {
		await context.close();
	}
});

test('GroupSocialManager exposes aria-expanded and aria-controls on connections, desktop preview, and mobile preview toggles', async (t) => {
	if (!harness.browser) {
		t.skip('No Chromium or Chrome executable available for Playwright test');
		return;
	}

	const context = await harness.browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.baseUrl}/social`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => /** @type {any} */ (window).__HARNESS_READY === true);

		// 1. Connections toggle: collapsed omits aria-controls; expanded sets aria-controls to mounted section
		const connectionsToggle = page.locator('button', {
			hasText: /^(Manage Connections|Hide Connections)$/
		});
		await connectionsToggle.waitFor({ state: 'visible' });

		assert.equal(
			await connectionsToggle.textContent().then((s) => s?.trim()),
			'Manage Connections'
		);
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#social-connections-panel').count(), 0);

		await connectionsToggle.click();
		await page.locator('#social-connections-panel').waitFor({ state: 'visible' });

		assert.equal(await connectionsToggle.textContent().then((s) => s?.trim()), 'Hide Connections');
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), 'social-connections-panel');
		assert.equal(await page.locator('section#social-connections-panel').count(), 1);

		await connectionsToggle.click();
		await page.locator('#social-connections-panel').waitFor({ state: 'detached' });

		assert.equal(
			await connectionsToggle.textContent().then((s) => s?.trim()),
			'Manage Connections'
		);
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), null);

		// 2. Desktop composer preview toggle (.composer-preview-toggle--desktop)
		await page.locator('[aria-label="Calendar view"] button', { hasText: 'Upcoming' }).click();
		await page.locator('button[aria-label="Edit/Reschedule"]').first().click();

		const desktopPreviewToggle = page.locator('.composer-preview-toggle--desktop');
		await desktopPreviewToggle.waitFor({ state: 'visible' });

		const initialDesktop = await page.evaluate(() => {
			const button = document.querySelector('.composer-preview-toggle--desktop');
			const controlsId = button?.getAttribute('aria-controls') || '';
			const panel = controlsId ? document.getElementById(controlsId) : null;
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: controlsId,
				ariaLabel: button?.getAttribute('aria-label'),
				panelMatchesComposerPreview: Boolean(panel?.classList.contains('composer-preview')),
				isExpandedClass: Boolean(panel?.classList.contains('composer-preview--expanded'))
			};
		});

		assert.equal(initialDesktop.ariaExpanded, 'false');
		assert.equal(initialDesktop.ariaControls, 'social-composer-preview-panel');
		assert.equal(initialDesktop.ariaLabel, null);
		assert.equal(initialDesktop.panelMatchesComposerPreview, true);
		assert.equal(initialDesktop.isExpandedClass, false);

		await desktopPreviewToggle.click();

		assert.equal(await desktopPreviewToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await desktopPreviewToggle.getAttribute('aria-controls'),
			'social-composer-preview-panel'
		);
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--expanded').count(),
			1
		);

		await desktopPreviewToggle.click();

		assert.equal(await desktopPreviewToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--expanded').count(),
			0
		);

		// 3. Mobile composer preview toggle (.composer-mobile-preview-toggle)
		await page.setViewportSize({ width: 390, height: 844 });

		const mobilePreviewToggle = page.locator('.composer-mobile-preview-toggle');
		await mobilePreviewToggle.waitFor({ state: 'visible' });

		const initialMobile = await page.evaluate(() => {
			const button = document.querySelector('.composer-mobile-preview-toggle');
			const controlsId = button?.getAttribute('aria-controls') || '';
			const panel = controlsId ? document.getElementById(controlsId) : null;
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: controlsId,
				ariaLabel: button?.getAttribute('aria-label'),
				panelMatchesComposerPreview: Boolean(panel?.classList.contains('composer-preview'))
			};
		});

		assert.equal(initialMobile.ariaExpanded, 'false');
		assert.equal(initialMobile.ariaControls, 'social-composer-preview-panel');
		assert.equal(initialMobile.ariaLabel, null);
		assert.equal(initialMobile.panelMatchesComposerPreview, true);

		await mobilePreviewToggle.click();

		const backToEditorButton = page.locator('.composer-preview-toggle--mobile');
		await backToEditorButton.waitFor({ state: 'visible' });
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--mobile-open').count(),
			1
		);

		await backToEditorButton.click();
		await mobilePreviewToggle.waitFor({ state: 'visible' });
		assert.equal(await mobilePreviewToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await mobilePreviewToggle.getAttribute('aria-controls'),
			'social-composer-preview-panel'
		);
	} finally {
		await context.close();
	}
});
