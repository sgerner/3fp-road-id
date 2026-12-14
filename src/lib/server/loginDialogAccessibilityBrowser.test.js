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
			t.skip('No Chromium or Chrome executable available for login dialog browser test');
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
		'virtual:login-dialog-layout': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';

			const children = createRawSnippet(() => ({
				render: () =>
					'<section class="space-y-4 p-6" style="min-height: 200vh;"><h1>Home</h1><button type="button" id="route-login-cta" class="btn preset-filled-primary-500">Join ride</button><button type="button" id="outside-action-btn" class="btn preset-tonal-surface">Outside action</button></section>',
				setup(node) {
					const button = node.querySelector('#route-login-cta');
					const outsideBtn = node.querySelector('#outside-action-btn');
					window.__OUTSIDE_ACTION_CLICKS = 0;
					const onClick = () => {
						window.dispatchEvent(
							new CustomEvent('open-login', {
								detail: { returnTo: '/rides', message: 'Sign in to join this ride.' }
							})
						);
					};
					const onOutsideClick = () => {
						window.__OUTSIDE_ACTION_CLICKS += 1;
					};
					button?.addEventListener('click', onClick);
					outsideBtn?.addEventListener('click', onOutsideClick);
					return () => {
						button?.removeEventListener('click', onClick);
						outsideBtn?.removeEventListener('click', onOutsideClick);
					};
				}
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

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'login-dialog-vite-'));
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
	<script type="module" src="/@id/__x00__virtual:login-dialog-layout"></script>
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
			entries: ['src/routes/+layout.svelte']
		},
		plugins: [
			{
				name: 'login-dialog-virtual-entries',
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
 * @param {{
 *   viewport?: { width: number, height: number },
 *   hasTouch?: boolean
 * }} [options]
 */
async function openSignedOutPage(
	browser,
	{ viewport = { width: 1280, height: 800 }, hasTouch = false } = {}
) {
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

	const context = await browser.newContext({ viewport, hasTouch });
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
			await page.waitForSelector('header button[aria-controls="login-dialog-container"]');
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

test('desktop login popover exposes dialog ARIA semantics, cycles Tab between email and Close, and announces live feedback', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const { context, page, pageErrors } = await openSignedOutPage(browser, {
		viewport: { width: 1280, height: 800 }
	});

	let loginBehavior = 'error';
	await context.route('**/api/v1/auth/login', async (route) => {
		if (loginBehavior === 'error') {
			await route.fulfill({
				status: 400,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Unable to send magic link right now.' })
			});
			return;
		}
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});

	try {
		const trigger = page.locator('header button[aria-controls="login-dialog-container"]');
		const initialTriggerAttrs = await trigger.evaluate((el) => ({
			type: el.getAttribute('type'),
			ariaExpanded: el.getAttribute('aria-expanded'),
			ariaHaspopup: el.getAttribute('aria-haspopup'),
			ariaControls: el.getAttribute('aria-controls')
		}));
		assert.equal(initialTriggerAttrs.type, 'button');
		assert.equal(initialTriggerAttrs.ariaExpanded, 'false');
		assert.equal(initialTriggerAttrs.ariaHaspopup, 'dialog');
		assert.equal(initialTriggerAttrs.ariaControls, 'login-dialog-container');

		// Open desktop popover via header trigger
		await trigger.click();
		await page.waitForSelector('#login-email');
		await page.waitForFunction(() => document.activeElement?.id === 'login-email');

		const openDialogState = await page.evaluate(() => {
			const triggerEl = document.querySelector(
				'header button[aria-controls="login-dialog-container"]'
			);
			const controlsId = triggerEl?.getAttribute('aria-controls') ?? '';
			const controlledEl = controlsId ? document.getElementById(controlsId) : null;
			const dialog = document.querySelector('#login-email')?.closest('[role="dialog"]');
			const labelledBy = dialog?.getAttribute('aria-labelledby') ?? '';
			const heading = labelledBy ? document.getElementById(labelledBy) : null;
			const submitBtn = dialog?.querySelector('button[type="submit"]');
			const closeBtn = Array.from(dialog?.querySelectorAll('button[type="button"]') || []).find(
				(btn) => btn.textContent?.trim() === 'Close'
			);
			return {
				ariaExpanded: triggerEl?.getAttribute('aria-expanded'),
				controlledExists: Boolean(controlledEl),
				role: dialog?.getAttribute('role'),
				ariaModal: dialog?.getAttribute('aria-modal'),
				headingText: heading?.textContent?.trim(),
				submitDisabled: submitBtn instanceof HTMLButtonElement ? submitBtn.disabled : null,
				closeEnabled: closeBtn instanceof HTMLButtonElement ? !closeBtn.disabled : false,
				activeId: document.activeElement?.id ?? '',
				docOverflow: document.documentElement.style.overflow
			};
		});

		assert.equal(openDialogState.ariaExpanded, 'true');
		assert.equal(openDialogState.controlledExists, true);
		assert.equal(openDialogState.role, 'dialog');
		assert.equal(openDialogState.ariaModal, 'false');
		assert.equal(openDialogState.headingText, 'Log in / Register');
		assert.equal(openDialogState.submitDisabled, true);
		assert.equal(openDialogState.closeEnabled, true);
		assert.equal(openDialogState.activeId, 'login-email');
		assert.equal(openDialogState.docOverflow, '');

		// Tab moves focus from #login-email to Close even while email is empty
		await page.keyboard.press('Tab');
		const afterFirstTab = await page.evaluate(() => ({
			tagName: document.activeElement?.tagName,
			text: document.activeElement?.textContent?.trim()
		}));
		assert.equal(afterFirstTab.tagName, 'BUTTON');
		assert.equal(afterFirstTab.text, 'Close');

		// Tab again cycles back to #login-email
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'login-email');

		// Shift+Tab cycles back to Close
		await page.keyboard.press('Shift+Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Close');

		// If focus falls outside the visible dialog, Tab and Shift+Tab recover into it
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
		});
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Close');

		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
		});
		await page.keyboard.press('Shift+Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'login-email');

		// Move back to Close and activate via Enter to dismiss and restore focus to trigger
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Close');

		// Activating Close via Enter dismisses the popover and returns focus to trigger
		await page.keyboard.press('Enter');
		await page.waitForSelector('#login-email', { state: 'detached' });
		const afterCloseButton = await page.evaluate(() => {
			const triggerEl = document.querySelector(
				'header button[aria-controls="login-dialog-container"]'
			);
			return {
				ariaExpanded: triggerEl?.getAttribute('aria-expanded'),
				focusedTrigger: document.activeElement === triggerEl
			};
		});
		assert.equal(afterCloseButton.ariaExpanded, 'false');
		assert.equal(afterCloseButton.focusedTrigger, true);

		// Open via route CTA dispatching open-login, verify Escape returns focus to that CTA
		await page.click('#route-login-cta');
		await page.waitForSelector('#login-email');
		await page.waitForFunction(() => document.activeElement?.id === 'login-email');
		await page.keyboard.press('Escape');
		await page.waitForSelector('#login-email', { state: 'detached' });
		const focusedCta = await page.evaluate(
			() => document.activeElement === document.getElementById('route-login-cta')
		);
		assert.equal(focusedCta, true);

		// Re-open, submit error and success responses, and verify live regions
		await trigger.click();
		await page.waitForSelector('#login-email');
		await page.fill('#login-email', 'rider@3fp.org');

		const desktopDialog = page.locator(
			'[role="dialog"][aria-labelledby="login-dialog-title-desktop"]'
		);
		await desktopDialog.locator('button[type="submit"]').click();
		const alertBanner = desktopDialog.locator('[role="alert"]');
		await alertBanner.waitFor({ state: 'visible' });
		assert.equal((await alertBanner.textContent())?.trim(), 'Unable to send magic link right now.');

		loginBehavior = 'success';
		await desktopDialog.locator('button[type="submit"]').click();
		const statusBanner = desktopDialog.locator('[role="status"]:not([data-turnstile-status])');
		await statusBanner.waitFor({ state: 'visible' });
		assert.equal(await statusBanner.getAttribute('aria-live'), 'polite');
		assert.equal(
			(await statusBanner.textContent())?.trim(),
			'We sent a login link to rider@3fp.org.'
		);

		// Outside click dismisses the nonmodal desktop popover while keeping background controls active
		await page.locator('#outside-action-btn').click();
		await page.waitForSelector('#login-email', { state: 'detached' });
		assert.equal(await page.evaluate(() => /** @type {any} */ (window).__OUTSIDE_ACTION_CLICKS), 1);
		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});

test('mobile login modal sets dialog ARIA semantics, uses non-tabbable backdrop button, and locks/unlocks scroll', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const { context, page, pageErrors } = await openSignedOutPage(browser, {
		viewport: { width: 375, height: 812 },
		hasTouch: true
	});

	let loginBehavior = 'error';
	await context.route('**/api/v1/auth/login', async (route) => {
		if (loginBehavior === 'error') {
			await route.fulfill({
				status: 400,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Mobile login failed.' })
			});
			return;
		}
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});

	try {
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

		const trigger = page.locator('header button[aria-controls="login-dialog-container"]');
		await trigger.click();
		await page.waitForSelector('#login-email-m');
		await page.waitForFunction(() => document.activeElement?.id === 'login-email-m');

		const mobileOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('#login-email-m')?.closest('[role="dialog"]');
			const labelledBy = dialog?.getAttribute('aria-labelledby') ?? '';
			const heading = labelledBy ? document.getElementById(labelledBy) : null;
			const backdropButton = document.querySelector('button[aria-label="Close login"]');
			const legacyDivBackdrop = document.querySelector(
				'div[role="button"][aria-label="Close login"]'
			);
			return {
				role: dialog?.getAttribute('role'),
				ariaModal: dialog?.getAttribute('aria-modal'),
				headingText: heading?.textContent?.trim(),
				backdropTag: backdropButton?.tagName,
				backdropType: backdropButton?.getAttribute('type'),
				backdropTabIndex: backdropButton?.getAttribute('tabindex'),
				legacyDivBackdropCount: legacyDivBackdrop ? 1 : 0,
				docOverflow: document.documentElement.style.overflow
			};
		});

		assert.equal(mobileOpenState.role, 'dialog');
		assert.equal(mobileOpenState.ariaModal, 'true');
		assert.equal(mobileOpenState.headingText, 'Log in / Register');
		assert.equal(mobileOpenState.backdropTag, 'BUTTON');
		assert.equal(mobileOpenState.backdropType, 'button');
		assert.equal(mobileOpenState.backdropTabIndex, '-1');
		assert.equal(mobileOpenState.legacyDivBackdropCount, 0);
		assert.equal(mobileOpenState.docOverflow, 'hidden');

		// Verify mobile error and success live regions
		await page.fill('#login-email-m', 'mobile@3fp.org');
		const mobileDialog = page.locator(
			'[role="dialog"][aria-labelledby="login-dialog-title-mobile"]'
		);
		await mobileDialog.locator('button[type="submit"]').click();
		const alertBanner = mobileDialog.locator('[role="alert"]');
		await alertBanner.waitFor({ state: 'visible' });
		assert.equal((await alertBanner.textContent())?.trim(), 'Mobile login failed.');

		loginBehavior = 'success';
		await mobileDialog.locator('button[type="submit"]').click();
		const statusBanner = mobileDialog.locator('[role="status"]:not([data-turnstile-status])');
		await statusBanner.waitFor({ state: 'visible' });
		assert.equal(await statusBanner.getAttribute('aria-live'), 'polite');
		assert.equal(
			(await statusBanner.textContent())?.trim(),
			'We sent a login link to mobile@3fp.org.'
		);

		// Clicking backdrop closes modal, unlocks scroll, and restores focus to trigger
		await page.locator('button[aria-label="Close login"]').click({ position: { x: 10, y: 10 } });
		await page.waitForSelector('#login-email-m', { state: 'detached' });
		const afterBackdropDismiss = await page.evaluate(() => ({
			docOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement ===
				document.querySelector('header button[aria-controls="login-dialog-container"]')
		}));
		assert.equal(afterBackdropDismiss.docOverflow, '');
		assert.equal(afterBackdropDismiss.focusedTrigger, true);

		// Re-open on mobile, then cross the md breakpoint in both directions and verify
		// scroll lock, focus transfer into the visible form, and Tab/Shift+Tab dialog cycling.
		await trigger.click();
		await page.waitForSelector('#login-email-m');
		await page.waitForFunction(() => document.activeElement?.id === 'login-email-m');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Mobile -> desktop resize: unlocks scroll, moves focus to visible desktop #login-email
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForFunction(
			() =>
				document.documentElement.style.overflow === '' &&
				document.activeElement?.id === 'login-email'
		);

		// Desktop Tab/Shift+Tab cycle within the visible desktop form (email is valid so submit is enabled)
		await page.keyboard.press('Tab');
		const desktopAfterFirstTab = await page.evaluate(() => ({
			text: document.activeElement?.textContent?.trim(),
			insideDesktopDialog: Boolean(
				document.activeElement?.closest(
					'[role="dialog"][aria-labelledby="login-dialog-title-desktop"]'
				)
			)
		}));
		assert.equal(desktopAfterFirstTab.text, 'Send Magic Link');
		assert.equal(desktopAfterFirstTab.insideDesktopDialog, true);

		// Tab wraps from Send Magic Link (last) to Close (first) inside desktop dialog
		await page.keyboard.press('Tab');
		const desktopAfterWrapTab = await page.evaluate(() => ({
			text: document.activeElement?.textContent?.trim(),
			insideDesktopDialog: Boolean(
				document.activeElement?.closest(
					'[role="dialog"][aria-labelledby="login-dialog-title-desktop"]'
				)
			)
		}));
		assert.equal(desktopAfterWrapTab.text, 'Close');
		assert.equal(desktopAfterWrapTab.insideDesktopDialog, true);

		// Shift+Tab wraps from Close (first) back to Send Magic Link (last) inside desktop dialog
		await page.keyboard.press('Shift+Tab');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Send Magic Link'
		);

		// Desktop -> mobile resize: re-locks scroll, moves focus into visible mobile #login-email-m
		await page.setViewportSize({ width: 375, height: 812 });
		await page.waitForFunction(
			() =>
				document.documentElement.style.overflow === 'hidden' &&
				document.activeElement?.id === 'login-email-m'
		);

		// Mobile Tab/Shift+Tab cycle within the visible mobile form
		await page.keyboard.press('Tab');
		const mobileAfterFirstTab = await page.evaluate(() => ({
			text: document.activeElement?.textContent?.trim(),
			insideMobileDialog: Boolean(
				document.activeElement?.closest(
					'[role="dialog"][aria-labelledby="login-dialog-title-mobile"]'
				)
			)
		}));
		assert.equal(mobileAfterFirstTab.text, 'Send Magic Link');
		assert.equal(mobileAfterFirstTab.insideMobileDialog, true);

		// Tab wraps from Send Magic Link (last) to Close (first) inside mobile dialog
		await page.keyboard.press('Tab');
		const mobileAfterWrapTab = await page.evaluate(() => ({
			text: document.activeElement?.textContent?.trim(),
			insideMobileDialog: Boolean(
				document.activeElement?.closest(
					'[role="dialog"][aria-labelledby="login-dialog-title-mobile"]'
				)
			)
		}));
		assert.equal(mobileAfterWrapTab.text, 'Close');
		assert.equal(mobileAfterWrapTab.insideMobileDialog, true);

		// Shift+Tab wraps from Close (first) back to Send Magic Link (last) inside mobile dialog
		await page.keyboard.press('Shift+Tab');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Send Magic Link'
		);

		await mobileDialog.getByRole('button', { name: 'Close' }).click();
		await page.waitForSelector('#login-email-m', { state: 'detached' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});
