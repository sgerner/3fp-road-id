import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

function findCachedPlaywrightChromium() {
	const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache/ms-playwright');
	if (!existsSync(cacheRoot)) return [];
	/** @type {string[]} */
	const matches = [];
	try {
		const entries = readdirSync(cacheRoot).sort().reverse();
		for (const entry of entries) {
			if (entry.startsWith('chromium_headless_shell-')) {
				matches.push(
					join(cacheRoot, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell')
				);
			} else if (entry.startsWith('chromium-')) {
				matches.push(join(cacheRoot, entry, 'chrome-linux64', 'chrome'));
			}
		}
	} catch {
		return [];
	}
	return matches;
}

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<import('playwright').Browser | null>}
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			...findCachedPlaywrightChromium(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for global assistant browser test');
			return null;
		}
		const extraArgs = executablePath.includes('chrome-headless-shell') ? [] : ['--no-zygote'];
		return chromium.launch({
			headless: true,
			executablePath,
			args: [...launchArgs, ...extraArgs]
		});
	}
}

/**
 * @type {{
 *   origin: string,
 *   vite: import('vite').ViteDevServer,
 *   registerFixture: (payload: any) => string,
 *   getBrowser: (t: import('node:test').TestContext) => Promise<import('playwright').Browser | null>,
 *   close: () => Promise<void>
 * } | null}
 */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = true;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = true;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
			export const pushState = () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				},
				get params() {
					return {};
				},
				get route() {
					return { id: '/' };
				},
				get error() {
					return null;
				}
			};
		`,
		'virtual:global-assistant-layout': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<section class="space-y-4 p-6"><h1>Home</h1></section>'
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA.layoutData, children }
			});
			window.__TEST_READY = true;
		`
	};

	/** @type {Map<string, any>} */
	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {any} payload */
	const registerFixture = (payload) => {
		const id = `fixture-${nextFixtureId++}`;
		fixtures.set(id, payload);
		return id;
	};

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'global-assistant-a11y-vite-'));
	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite not ready');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const fixtureId = url.searchParams.get('fixture') || '';
			if (fixtureId && fixtures.has(fixtureId)) {
				const payload = fixtures.get(fixtureId);
				const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>
		window.__FIXTURE_DATA = ${serialized};
	</script>
	<script type="module" src="/@id/__x00__virtual:global-assistant-layout"></script>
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
			res.end(String(err instanceof Error ? err.stack || err.message : err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		publicDir: resolve(ROOT_DIR, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/routes/+layout.svelte', 'src/lib/components/ai/GlobalAssistant.svelte']
		},
		plugins: [
			{
				name: 'global-assistant-a11y-virtual-entries',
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
		server: { middlewareMode: true, hmr: false, ws: { server }, watch: null }
	});

	/** @type {import('playwright').Browser | null} */
	let sharedBrowser = null;
	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		vite,
		registerFixture,
		async getBrowser(t) {
			if (!sharedBrowser) {
				sharedBrowser = await launchChromiumOrSkip(t);
			}
			return sharedBrowser;
		},
		async close() {
			await sharedBrowser?.close().catch(() => {});
			await vite?.close().catch(() => {});
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	await sharedHarness?.close();
});

/**
 * @param {import('playwright').Browser} browser
 */
async function openLayoutPage(browser) {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const fixtureId = sharedHarness.registerFixture({
		layoutData: {
			user: null,
			userProfile: null,
			ownedGroups: [],
			claimedCodes: [],
			canManageSms: false,
			isAdmin: false,
			turnstileEnabled: false
		}
	});

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	await context.route('https://example.supabase.co/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ user: null })
		});
	});
	await context.route('**/api/v1/auth/session', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});
	await context.route('**/api/ai/article-feedback', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});

	/** @type {unknown} */
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});
		try {
			await page.goto(`${sharedHarness.origin}/?fixture=${fixtureId}`, {
				waitUntil: 'networkidle'
			});
			if (sawOutdatedOptimizeDep) {
				await sharedHarness.vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 30000
			});
			await page.waitForSelector('header .assistant-lane-root > button');
			await page.waitForTimeout(50);
			return { context, page, pageErrors };
		} catch (err) {
			lastError = err;
			await sharedHarness.vite?.waitForRequestsIdle?.().catch?.(() => {});
			await page.close().catch(() => {});
		}
	}
	await context.close().catch(() => {});
	throw lastError;
}

test('SSR closed triggers in LazyGlobalAssistant and GlobalAssistant expose dialog disclosure attributes without dangling aria-controls', async () => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const { render: ssrRender } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { default: LazyGlobalAssistant } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/components/ai/LazyGlobalAssistant.svelte'
	);
	const { default: GlobalAssistant } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/components/ai/GlobalAssistant.svelte'
	);

	const lazySsr = ssrRender(LazyGlobalAssistant, {
		props: { userId: null, pathname: '/' }
	}).body;
	assert.match(lazySsr, /aria-haspopup="dialog"/);
	assert.match(lazySsr, /aria-expanded="false"/);
	assert.doesNotMatch(lazySsr, /aria-controls=/);

	const hydratedClosedSsr = ssrRender(GlobalAssistant, {
		props: { userId: null, pathname: '/', initialOpen: false }
	}).body;
	assert.match(hydratedClosedSsr, /aria-haspopup="dialog"/);
	assert.match(hydratedClosedSsr, /aria-expanded="false"/);
	assert.doesNotMatch(hydratedClosedSsr, /aria-controls=/);
});

test('GlobalAssistant exposes disclosure semantics, live regions during loading and reply, and visible keyboard focus outline in standard and forced-colors modes', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const { context, page, pageErrors } = await openLayoutPage(browser);

	/** @type {Array<{ fulfill: (payload: Record<string, any>) => Promise<void> }>} */
	const pendingRequests = [];
	/** @type {Array<() => void>} */
	const requestWaiters = [];

	await context.route('**/api/ai/assistant', async (route) => {
		pendingRequests.push({
			async fulfill(payload) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify(payload)
				});
			}
		});
		const waiter = requestWaiters.shift();
		if (waiter) waiter();
	});

	const waitForAssistantRequest = () =>
		new Promise((resolveReq) => {
			if (pendingRequests.length > 0) {
				resolveReq(undefined);
				return;
			}
			requestWaiters.push(() => resolveReq(undefined));
		});

	try {
		// 1. Pre-hydration LazyGlobalAssistant trigger exposes disclosure attributes with no dangling aria-controls
		const trigger = page.locator('header .assistant-lane-root > button');
		const preHydrationAttrs = await trigger.evaluate((el) => ({
			ariaHaspopup: el.getAttribute('aria-haspopup'),
			ariaExpanded: el.getAttribute('aria-expanded'),
			ariaControls: el.getAttribute('aria-controls')
		}));
		assert.equal(preHydrationAttrs.ariaHaspopup, 'dialog');
		assert.equal(preHydrationAttrs.ariaExpanded, 'false');
		assert.equal(preHydrationAttrs.ariaControls, null);

		// 2. Opening the assistant hydrates GlobalAssistant, sets dialog id, and updates trigger disclosure attributes
		await trigger.click();
		await page.waitForSelector('#global-assistant-dialog');
		await page.waitForSelector('#assistant-message-input');

		const openState = await page.evaluate(() => {
			const triggerEl = document.querySelector('header .assistant-lane-root > button');
			const dialogEl = document.getElementById('global-assistant-dialog');
			const transcriptEl = dialogEl?.querySelector(
				'[role="region"][aria-label="Assistant conversation"]'
			);
			const logEl = dialogEl?.querySelector('[role="log"]');
			const announcerEl = dialogEl?.querySelector('[data-testid="assistant-reply-announcer"]');
			const liveSelector = '[aria-live], [role="status"], [role="alert"], [role="log"]';
			const nestedLiveRegions = [...(dialogEl?.querySelectorAll(liveSelector) ?? [])].filter((el) =>
				Boolean(el.parentElement?.closest(liveSelector))
			).length;
			return {
				triggerHaspopup: triggerEl?.getAttribute('aria-haspopup'),
				triggerExpanded: triggerEl?.getAttribute('aria-expanded'),
				triggerControls: triggerEl?.getAttribute('aria-controls'),
				dialogRole: dialogEl?.getAttribute('role'),
				dialogModal: dialogEl?.getAttribute('aria-modal'),
				hasLogRole: Boolean(logEl),
				transcriptRole: transcriptEl?.getAttribute('role'),
				transcriptLive: transcriptEl?.getAttribute('aria-live'),
				transcriptRelevant: transcriptEl?.getAttribute('aria-relevant'),
				transcriptAtomic: transcriptEl?.getAttribute('aria-atomic'),
				transcriptLabel: transcriptEl?.getAttribute('aria-label'),
				transcriptBusy: transcriptEl?.getAttribute('aria-busy'),
				announcerRole: announcerEl?.getAttribute('role'),
				announcerAtomic: announcerEl?.getAttribute('aria-atomic'),
				announcerSrOnly: announcerEl?.classList.contains('sr-only') ?? false,
				announcerOutsideTranscript:
					Boolean(announcerEl) && !(transcriptEl?.contains(announcerEl) ?? false),
				announcerText: announcerEl?.textContent?.trim() ?? '',
				nestedLiveRegions
			};
		});

		assert.equal(openState.triggerHaspopup, 'dialog');
		assert.equal(openState.triggerExpanded, 'true');
		assert.equal(openState.triggerControls, 'global-assistant-dialog');
		assert.equal(openState.dialogRole, 'dialog');
		assert.equal(openState.dialogModal, 'true');
		assert.equal(openState.hasLogRole, false);
		assert.equal(openState.transcriptRole, 'region');
		assert.equal(openState.transcriptLive, null);
		assert.equal(openState.transcriptRelevant, null);
		assert.equal(openState.transcriptAtomic, null);
		assert.equal(openState.transcriptLabel, 'Assistant conversation');
		assert.equal(openState.transcriptBusy, null);
		assert.equal(openState.announcerRole, 'status');
		assert.equal(openState.announcerAtomic, 'true');
		assert.equal(openState.announcerSrOnly, true);
		assert.equal(openState.announcerOutsideTranscript, true);
		assert.equal(openState.announcerText, '');
		assert.equal(openState.nestedLiveRegions, 0);

		// 3. Keyboard focus on #assistant-message-input shows a visible outline in standard mode
		const textarea = page.locator('#assistant-message-input');
		await page.locator('#global-assistant-dialog button[aria-label="Close assistant"]').focus();
		for (let step = 0; step < 12; step++) {
			const focusedId = await page.evaluate(() => document.activeElement?.id ?? '');
			if (focusedId === 'assistant-message-input') break;
			await page.keyboard.press('Tab');
		}
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'assistant-message-input',
			'Expected Tab navigation to focus #assistant-message-input'
		);

		const standardOutline = await textarea.evaluate((el) => {
			const style = window.getComputedStyle(el);
			return {
				matchesFocusVisible: el.matches(':focus-visible'),
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth,
				outlineOffset: style.outlineOffset
			};
		});
		assert.equal(standardOutline.matchesFocusVisible, true);
		assert.notEqual(standardOutline.outlineStyle, 'none');
		assert.notEqual(standardOutline.outlineWidth, '0px');

		// 4. Forced-colors mode preserves a visible outline on keyboard-focused #assistant-message-input
		await page.emulateMedia({ forcedColors: 'active' });
		const forcedColorsOutline = await textarea.evaluate((el) => {
			const style = window.getComputedStyle(el);
			return {
				matchesFocusVisible: el.matches(':focus-visible'),
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth
			};
		});
		assert.equal(forcedColorsOutline.matchesFocusVisible, true);
		assert.notEqual(forcedColorsOutline.outlineStyle, 'none');
		assert.notEqual(forcedColorsOutline.outlineWidth, '0px');
		await page.emulateMedia({ forcedColors: 'none' });

		// 5. Submitting a prompt renders an un-nested in-flight role="status" live region with aria-hidden spinner
		await textarea.fill('Find rides near Tempe, AZ');
		await page.getByRole('button', { name: 'Send message' }).click();
		await waitForAssistantRequest();
		assert.equal(pendingRequests.length, 1);

		const loadingState = await page.evaluate(() => {
			const dialogEl = document.getElementById('global-assistant-dialog');
			const transcriptEl = dialogEl?.querySelector(
				'[role="region"][aria-label="Assistant conversation"]'
			);
			const statusEl = transcriptEl?.querySelector('[role="status"]');
			const loaderSvg = statusEl?.querySelector('svg');
			const liveSelector = '[aria-live], [role="status"], [role="alert"], [role="log"]';
			const nestedLiveRegions = [...(dialogEl?.querySelectorAll(liveSelector) ?? [])].filter((el) =>
				Boolean(el.parentElement?.closest(liveSelector))
			).length;
			return {
				transcriptBusy: transcriptEl?.getAttribute('aria-busy'),
				statusRole: statusEl?.getAttribute('role'),
				statusLive: statusEl?.getAttribute('aria-live'),
				statusText: statusEl?.textContent?.trim() ?? '',
				loaderAriaHidden: loaderSvg?.getAttribute('aria-hidden'),
				nestedLiveRegions
			};
		});

		assert.equal(loadingState.transcriptBusy, null);
		assert.equal(loadingState.statusRole, 'status');
		assert.equal(loadingState.statusLive, 'polite');
		assert.match(loadingState.statusText, /Searching 3 Feet Please/);
		assert.equal(loadingState.loaderAriaHidden, 'true');
		assert.equal(loadingState.nestedLiveRegions, 0);

		// 6. Resolving the response appends the assistant reply inside the conversation region,
		// clears the loading status, and announces the plain-text reply in the sibling sr-only announcer
		const req = pendingRequests.shift();
		assert.ok(req);
		await req.fulfill({
			reply: 'Tempe Tuesday Roll departs at 6:30 PM from Kiwanis Park.',
			recommendations: [],
			navigationTarget: null,
			followUpQuestion: null
		});

		await page.waitForFunction(() => {
			const region = document.querySelector(
				'#global-assistant-dialog [role="region"][aria-label="Assistant conversation"]'
			);
			const announcer = document.querySelector(
				'#global-assistant-dialog [data-testid="assistant-reply-announcer"]'
			);
			return (
				Boolean(region?.textContent?.includes('Tempe Tuesday Roll departs at 6:30 PM')) &&
				Boolean(announcer?.textContent?.includes('Tempe Tuesday Roll departs at 6:30 PM'))
			);
		});

		const afterReplyState = await page.evaluate(() => {
			const dialogEl = document.getElementById('global-assistant-dialog');
			const region = dialogEl?.querySelector(
				'[role="region"][aria-label="Assistant conversation"]'
			);
			const announcer = dialogEl?.querySelector('[data-testid="assistant-reply-announcer"]');
			const liveSelector = '[aria-live], [role="status"], [role="alert"], [role="log"]';
			const nestedLiveRegions = [...(dialogEl?.querySelectorAll(liveSelector) ?? [])].filter((el) =>
				Boolean(el.parentElement?.closest(liveSelector))
			).length;
			return {
				loadingStatusCount: region?.querySelectorAll('[role="status"]').length ?? -1,
				hasReply: Boolean(
					region?.textContent?.includes('Tempe Tuesday Roll departs at 6:30 PM from Kiwanis Park.')
				),
				announcerText: announcer?.textContent?.trim() ?? '',
				nestedLiveRegions
			};
		});
		assert.equal(afterReplyState.loadingStatusCount, 0);
		assert.equal(afterReplyState.hasReply, true);
		assert.equal(
			afterReplyState.announcerText,
			'Tempe Tuesday Roll departs at 6:30 PM from Kiwanis Park.'
		);
		assert.equal(afterReplyState.nestedLiveRegions, 0);

		// 6b. Submitting another prompt clears the announcer, and replies with actions/recommendations include a concise count
		await textarea.fill('Show safety guides and ride links');
		await page.getByRole('button', { name: 'Send message' }).click();
		await waitForAssistantRequest();
		assert.equal(pendingRequests.length, 1);

		const clearedAnnouncerText = await page.evaluate(() => {
			const announcer = document.querySelector(
				'#global-assistant-dialog [data-testid="assistant-reply-announcer"]'
			);
			return announcer?.textContent?.trim() ?? '';
		});
		assert.equal(clearedAnnouncerText, '');

		const secondReq = pendingRequests.shift();
		assert.ok(secondReq);
		await secondReq.fulfill({
			reply: 'Here are **safety** resources for Tempe.',
			navigationTarget: {
				url: '/rides',
				label: 'Browse rides'
			},
			recommendations: [
				{
					id: 'rec-1',
					type: 'guide',
					title: 'Three-Foot Passing Guide',
					url: '/learn/three-foot-passing',
					reason: 'Covers passing distance laws'
				},
				{
					id: 'rec-2',
					type: 'ride',
					title: 'Tempe Tuesday Roll',
					url: '/rides/tempe-tuesday',
					reason: 'Weekly group ride'
				}
			],
			followUpQuestion: '• Which day suits you?',
			proposal: { kind: 'learn-draft', draft: 'Leave three feet.' }
		});

		await page.waitForFunction(() => {
			const announcer = document.querySelector(
				'#global-assistant-dialog [data-testid="assistant-reply-announcer"]'
			);
			return Boolean(
				announcer?.textContent?.includes('Here are safety resources for Tempe.') &&
				announcer?.textContent?.includes('2 actions and 2 recommendations attached.')
			);
		});

		const afterSecondReplyState = await page.evaluate(() => {
			const dialogEl = document.getElementById('global-assistant-dialog');
			const announcer = dialogEl?.querySelector('[data-testid="assistant-reply-announcer"]');
			const liveSelector = '[aria-live], [role="status"], [role="alert"], [role="log"]';
			const nestedLiveRegions = [...(dialogEl?.querySelectorAll(liveSelector) ?? [])].filter((el) =>
				Boolean(el.parentElement?.closest(liveSelector))
			).length;
			return {
				announcerText: announcer?.textContent?.trim() ?? '',
				nestedLiveRegions
			};
		});
		assert.equal(
			afterSecondReplyState.announcerText,
			'Here are safety resources for Tempe. Which day suits you? 2 actions and 2 recommendations attached.'
		);
		assert.equal(afterSecondReplyState.nestedLiveRegions, 0);

		// 6c. Dismissing a proposal removes its buttons, so the outcome is announced
		await page.getByRole('button', { name: 'Keep current' }).click();
		await page.waitForFunction(
			() =>
				document.querySelector('[data-testid="assistant-reply-announcer"]')?.textContent?.trim() ===
				'Kept your current editor content.'
		);

		// 7. Escape closes the dialog, restores focus to the hydrated trigger, and clears aria-controls
		await page.keyboard.press('Escape');
		await page.waitForSelector('#global-assistant-dialog', { state: 'detached' });

		const closedHydratedState = await page.evaluate(() => {
			const triggerEl = document.querySelector('header .assistant-lane-root > button');
			return {
				ariaHaspopup: triggerEl?.getAttribute('aria-haspopup'),
				ariaExpanded: triggerEl?.getAttribute('aria-expanded'),
				ariaControls: triggerEl?.getAttribute('aria-controls'),
				focusedTrigger: document.activeElement === triggerEl
			};
		});
		assert.equal(closedHydratedState.ariaHaspopup, 'dialog');
		assert.equal(closedHydratedState.ariaExpanded, 'false');
		assert.equal(closedHydratedState.ariaControls, null);
		assert.equal(closedHydratedState.focusedTrigger, true);

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});

test('GlobalAssistant disables Clear when empty, gates clearing behind ConfirmDialog with Escape isolation, and restores focus', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const { context, page, pageErrors } = await openLayoutPage(browser);

	await context.route('**/api/ai/assistant', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				reply: 'Tempe Tuesday Roll departs at 6:30 PM from Kiwanis Park.',
				recommendations: [],
				navigationTarget: null,
				followUpQuestion: null
			})
		});
	});

	/**
	 * Reads persisted assistant message entries from window.localStorage.
	 * @returns {Promise<Array<{ role?: string, synthetic?: boolean, content?: string }>>}
	 */
	const readPersistedMessages = () =>
		page.evaluate(() => {
			for (let i = 0; i < window.localStorage.length; i += 1) {
				const key = window.localStorage.key(i);
				if (!key || !key.includes('assistant')) continue;
				const raw = window.localStorage.getItem(key);
				if (!raw || !raw.trim().startsWith('[')) continue;
				try {
					const parsed = JSON.parse(raw);
					if (Array.isArray(parsed)) return parsed;
				} catch {
					// ignore non-JSON keys
				}
			}
			return [];
		});

	try {
		const trigger = page.locator('header .assistant-lane-root > button');
		await trigger.click();
		await page.waitForSelector('#global-assistant-dialog');

		const assistantDialog = page.locator('#global-assistant-dialog');
		const clearButton = assistantDialog.getByRole('button', { name: 'Clear', exact: true });
		const textarea = page.locator('#assistant-message-input');
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');

		// 1. Before any user turn, Clear is disabled
		assert.equal(await clearButton.isDisabled(), true, 'Clear must be disabled on an empty thread');

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/assistant-clear-disabled.png' });
		}

		// 2. After a user turn completes, Clear is enabled and localStorage holds the user message
		await textarea.fill('Find rides near Tempe, AZ');
		await page.getByRole('button', { name: 'Send message' }).click();
		await page.waitForFunction(() =>
			Boolean(
				document
					.querySelector(
						'#global-assistant-dialog [role="region"][aria-label="Assistant conversation"]'
					)
					?.textContent?.includes('Tempe Tuesday Roll departs at 6:30 PM')
			)
		);

		assert.equal(
			await clearButton.isDisabled(),
			false,
			'Clear must be enabled after a user message exists'
		);
		const storedBeforeClear = await readPersistedMessages();
		assert.equal(
			storedBeforeClear.some(
				(entry) => entry.role === 'user' && entry.content === 'Find rides near Tempe, AZ'
			),
			true,
			'Expected persisted user message in localStorage before Clear'
		);

		// 3. Clicking Clear opens danger ConfirmDialog without clearing messages or localStorage
		await clearButton.click();
		await confirmDialog.waitFor();
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Clear confirmation dialog should use danger tone'
		);
		const dialogCopy = (await confirmDialog.textContent()) || '';
		assert.match(dialogCopy, /Clear assistant chat\?/);
		assert.match(dialogCopy, /saved history/i);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Cancel',
			null,
			{ timeout: 5_000 }
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/assistant-clear-confirm-dialog.png' });
		}

		assert.equal(
			(await readPersistedMessages()).some(
				(entry) => entry.role === 'user' && entry.content === 'Find rides near Tempe, AZ'
			),
			true,
			'Opening ConfirmDialog must not clear localStorage'
		);

		// 4. Escape closes only ConfirmDialog, keeps assistant open & scroll-locked, restores focus to Clear
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await assistantDialog.isVisible(),
			true,
			'Escape on ConfirmDialog must keep GlobalAssistant open'
		);
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Dismissing ConfirmDialog must preserve GlobalAssistant scroll lock'
		);
		assert.equal(
			(await readPersistedMessages()).some(
				(entry) => entry.role === 'user' && entry.content === 'Find rides near Tempe, AZ'
			),
			true,
			'Dismissing ConfirmDialog via Escape must preserve localStorage'
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Clear',
			null,
			{ timeout: 5_000 }
		);

		// 5. Clicking Cancel also preserves messages/localStorage and restores focus to Clear
		await clearButton.click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(await assistantDialog.isVisible(), true);
		assert.equal(
			(await readPersistedMessages()).some(
				(entry) => entry.role === 'user' && entry.content === 'Find rides near Tempe, AZ'
			),
			true,
			'Canceling ConfirmDialog must preserve localStorage'
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Clear',
			null,
			{ timeout: 5_000 }
		);

		// 6. Confirming Clear wipes messages + localStorage, disables Clear, and moves focus to composer
		await clearButton.click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Clear chat', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		assert.equal(
			await assistantDialog.isVisible(),
			true,
			'Confirming Clear must keep GlobalAssistant open'
		);
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Confirming Clear must preserve GlobalAssistant scroll lock'
		);
		assert.equal(
			await clearButton.isDisabled(),
			true,
			'Clear must become disabled again after clearing the thread'
		);
		assert.equal(
			await assistantDialog.locator('[data-message-role="user"]').count(),
			0,
			'User messages should be removed from the conversation after confirming Clear'
		);

		const storedAfterClear = await readPersistedMessages();
		assert.equal(
			storedAfterClear.some((entry) => entry.role === 'user' && !entry.synthetic),
			false,
			'Confirming Clear must overwrite localStorage with no user messages'
		);

		await page.waitForFunction(
			() => document.activeElement?.id === 'assistant-message-input',
			null,
			{
				timeout: 5_000
			}
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'assistant-message-input',
			'Focus must move to #assistant-message-input after confirming Clear'
		);

		// 7. Escape now closes the assistant dialog and releases the scroll lock
		await page.keyboard.press('Escape');
		await page.waitForSelector('#global-assistant-dialog', { state: 'detached' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'',
			'Closing GlobalAssistant must release document scroll lock'
		);
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement === document.querySelector('header .assistant-lane-root > button')
			),
			true,
			'Closing GlobalAssistant via Escape must restore focus to the trigger'
		);

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});
