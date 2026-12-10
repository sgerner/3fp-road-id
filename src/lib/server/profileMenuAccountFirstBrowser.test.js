import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const LAYOUT_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/+layout.svelte');

const EXPECTED_THEMES = [
	{ value: '3fp', label: '3FP' },
	{ value: 'mint', label: 'Mint' },
	{ value: 'cerberus', label: 'Cerberus' },
	{ value: 'catppuccin', label: 'Catppuccin' },
	{ value: 'legacy', label: 'Legacy' },
	{ value: 'nouveau', label: 'Nouveau' },
	{ value: 'rose', label: 'Rose' },
	{ value: 'sahara', label: 'Sahara' },
	{ value: 'seafoam', label: 'Seafoam' },
	{ value: 'wintry', label: 'Wintry' }
];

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
			t.skip('No Chromium or Chrome executable available for profile menu browser test');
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

function buildMockAuthSession(userId, email, fullName) {
	const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
	const exp = Math.floor(Date.now() / 1000) + 3600;
	const jwtPayload = Buffer.from(
		JSON.stringify({
			sub: userId,
			email,
			role: 'authenticated',
			aud: 'authenticated',
			exp
		})
	).toString('base64url');
	return {
		access_token: `${jwtHeader}.${jwtPayload}.sig`,
		refresh_token: 'mock-refresh-token',
		expires_in: 3600,
		expires_at: exp,
		token_type: 'bearer',
		user: {
			id: userId,
			aud: 'authenticated',
			role: 'authenticated',
			email,
			user_metadata: { full_name: fullName }
		}
	};
}

/**
 * @type {{
 *   origin: string,
 *   vite: import('vite').ViteDevServer,
 *   registerFixture: (payload: any) => string,
 *   getBrowser: (t: any) => Promise<import('playwright').Browser | null>,
 *   close: () => Promise<void>
 * } | null}
 */
let sharedHarness = null;

before(async () => {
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
		'virtual:profile-menu-layout': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<section class="p-6"><h1>Home</h1></section>',
				setup() {
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA.layoutData, children }
			});
			window.__TEST_READY = true;
		`
	};

	const fixtures = new Map();
	let nextFixtureId = 1;
	const registerFixture = (payload) => {
		const id = `fixture-${nextFixtureId++}`;
		fixtures.set(id, payload);
		return id;
	};

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'profile-menu-vite-'));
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
	<script type="module" src="/@id/__x00__virtual:profile-menu-layout"></script>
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
				name: 'profile-menu-virtual-entries',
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
 *   claimedCodes?: string[],
 *   ownedGroups?: Array<{ id: string, slug: string, name: string, is_published?: boolean }>,
 *   canManageSms?: boolean,
 *   viewport?: { width: number, height: number },
 *   hasTouch?: boolean
 * }} [options]
 */
async function openSignedInPage(
	browser,
	{
		claimedCodes = [],
		ownedGroups = [],
		canManageSms = false,
		viewport = { width: 1280, height: 900 },
		hasTouch = false
	} = {}
) {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const userId = 'user-alex';
	const email = 'alex@3fp.org';
	const fullName = 'Alex Rivera';
	const userProfile = {
		id: 1,
		user_id: userId,
		full_name: fullName,
		admin: false
	};
	const fixtureId = sharedHarness.registerFixture({
		layoutData: {
			user: { id: userId, email },
			userProfile,
			ownedGroups,
			claimedCodes,
			canManageSms,
			isAdmin: false
		}
	});

	const context = await browser.newContext({ viewport, hasTouch });
	const authSession = buildMockAuthSession(userId, email, fullName);
	await context.addInitScript((sessionPayload) => {
		window.localStorage.setItem('sb-example-auth-token', JSON.stringify(sessionPayload));
	}, authSession);

	let resolveProfileLoaded = () => {};
	let profileLoaded = new Promise((resolve) => {
		resolveProfileLoaded = () => resolve(undefined);
	});

	await context.route('**/api/profile', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				profile: userProfile,
				claimedCodes,
				canManageSms
			})
		});
		resolveProfileLoaded();
	});
	await context.route('**/api/v1/group-members**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				data: ownedGroups.map((group) => ({ group_id: group.id, role: 'owner' }))
			})
		});
	});
	await context.route('**/api/v1/groups**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ data: ownedGroups })
		});
	});
	await context.route('**/api/v1/auth/session', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});
	await context.route('https://example.supabase.co/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ user: authSession.user })
		});
	});

	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		profileLoaded = new Promise((resolve) => {
			resolveProfileLoaded = () => resolve(undefined);
		});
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
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30000 });
			await page.waitForSelector('button.profile-trigger');
			await Promise.race([profileLoaded, page.waitForTimeout(3000)]);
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

test('src/routes/+layout.svelte has no manual themeOptions.length index arithmetic', () => {
	const source = readFileSync(LAYOUT_SOURCE_PATH, 'utf8');
	assert.doesNotMatch(
		source,
		/themeOptions\.length/,
		'Profile menu keyboard handlers and tabindex expressions must not use manual themeOptions.length arithmetic'
	);
});

test('signed-in profile menu renders account links first, collapses themes by default, persists theme/mode, and resets on close', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const { context, page, pageErrors } = await openSignedInPage(browser, {
		claimedCodes: ['3FP-042'],
		ownedGroups: [{ id: 'g-1', slug: 'phx-riders', name: 'PHX Riders', is_published: true }],
		canManageSms: true
	});

	try {
		await page.click('button.profile-trigger');
		await page.waitForSelector('[role="menu"][aria-label="Profile menu"]');

		// Verify initial focus is on Profile and order is account-first with collapsed Color theme
		const initialSnapshot = await page.evaluate(() => {
			const menu = document.querySelector('[role="menu"][aria-label="Profile menu"]');
			if (!menu) throw new Error('Expected open profile menu');
			const items = Array.from(menu.querySelectorAll('[role^="menuitem"]'));
			const active = document.activeElement;
			const menuRect = menu.getBoundingClientRect();
			const firstRect = items[0].getBoundingClientRect();
			const lastRect = items[items.length - 1].getBoundingClientRect();
			const themeToggle = items.find((el) => el.textContent?.includes('Color theme'));
			return {
				labels: items.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()),
				roles: items.map((el) => el.getAttribute('role')),
				tabIndices: items.map((el) => el.getAttribute('tabindex')),
				activeText: active?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
				radioCount: menu.querySelectorAll('[role="menuitemradio"]').length,
				themeExpanded: themeToggle?.getAttribute('aria-expanded'),
				separators: menu.querySelectorAll('[role="separator"]').length,
				menuScrollHeight: menu.scrollHeight,
				menuClientHeight: menu.clientHeight,
				firstVisible: firstRect.top >= menuRect.top && firstRect.bottom <= menuRect.bottom,
				lastVisible: lastRect.top >= menuRect.top && lastRect.bottom <= menuRect.bottom
			};
		});

		assert.deepEqual(initialSnapshot.labels, [
			'Profile',
			'Emergency ID',
			'Bracelet: 3FP-042',
			'My Group',
			'Volunteer shifts',
			'SMS inbox',
			'Light mode',
			'Color theme 3FP',
			'Log out'
		]);
		assert.deepEqual(initialSnapshot.roles, [
			'menuitem',
			'menuitem',
			'menuitem',
			'menuitem',
			'menuitem',
			'menuitem',
			'menuitemcheckbox',
			'menuitem',
			'menuitem'
		]);
		assert.equal(initialSnapshot.activeText, 'Profile');
		assert.equal(initialSnapshot.tabIndices[0], '0');
		assert.ok(initialSnapshot.tabIndices.slice(1).every((value) => value === '-1'));
		assert.equal(initialSnapshot.radioCount, 0);
		assert.equal(initialSnapshot.themeExpanded, 'false');
		assert.equal(initialSnapshot.separators, 2);
		assert.equal(initialSnapshot.firstVisible, true);
		assert.equal(initialSnapshot.lastVisible, true);
		assert.ok(
			initialSnapshot.menuScrollHeight <= initialSnapshot.menuClientHeight + 2,
			'Collapsed profile menu should not require scrolling on desktop'
		);

		// Toggle Light mode and verify persistence
		await page.click('[role="menuitemcheckbox"]');
		const lightModeState = await page.evaluate(() => ({
			ariaChecked: document
				.querySelector('[role="menuitemcheckbox"]')
				?.getAttribute('aria-checked'),
			isDarkClass: document.documentElement.classList.contains('dark'),
			storedMode: window.localStorage.getItem('3fp-color-mode')
		}));
		assert.equal(lightModeState.ariaChecked, 'true');
		assert.equal(lightModeState.isDarkClass, false);
		assert.equal(lightModeState.storedMode, 'light');

		// Expand Color theme and verify all 10 theme radios render inside aria-labelledby group
		await page.click('button[aria-controls="profile-menu-theme-list"]');
		await page.waitForSelector('#profile-menu-theme-list[role="group"]');

		const expandedThemes = await page.evaluate(() => {
			const toggle = document.querySelector('button[aria-controls="profile-menu-theme-list"]');
			const group = document.querySelector('#profile-menu-theme-list[role="group"]');
			const labelId = group?.getAttribute('aria-labelledby');
			const labelEl = labelId ? document.getElementById(labelId) : null;
			const radios = Array.from(group?.querySelectorAll('[role="menuitemradio"]') || []);
			return {
				expanded: toggle?.getAttribute('aria-expanded'),
				groupLabel: labelEl?.textContent?.trim(),
				radios: radios.map((el) => ({
					label: el.textContent.trim(),
					checked: el.getAttribute('aria-checked')
				}))
			};
		});

		assert.equal(expandedThemes.expanded, 'true');
		assert.equal(expandedThemes.groupLabel, 'Color theme');
		assert.equal(expandedThemes.radios.length, EXPECTED_THEMES.length);
		assert.deepEqual(
			expandedThemes.radios.map((item) => item.label),
			EXPECTED_THEMES.map((item) => item.label)
		);
		assert.equal(expandedThemes.radios[0].checked, 'true');

		// Select every theme option and confirm DOM dataset + localStorage + active label update
		for (const option of EXPECTED_THEMES) {
			await page
				.locator('#profile-menu-theme-list [role="menuitemradio"]', { hasText: option.label })
				.click();
			await page.waitForFunction(
				(expectedTheme) => document.documentElement.dataset.theme === expectedTheme,
				option.value
			);
			const themeState = await page.evaluate((expectedLabel) => {
				const toggle = document.querySelector('button[aria-controls="profile-menu-theme-list"]');
				const checkedRadio = document.querySelector(
					'#profile-menu-theme-list [role="menuitemradio"][aria-checked="true"]'
				);
				return {
					datasetTheme: document.documentElement.dataset.theme,
					storedTheme: window.localStorage.getItem('3fp-theme'),
					toggleText: toggle?.textContent?.replace(/\s+/g, ' ').trim(),
					checkedLabel: checkedRadio?.textContent?.trim(),
					expectedLabel
				};
			}, option.label);

			assert.equal(themeState.datasetTheme, option.value);
			assert.equal(themeState.storedTheme, option.value);
			assert.equal(themeState.checkedLabel, option.label);
			assert.equal(themeState.toggleText, `Color theme ${option.label}`);
		}

		// Close and reopen menu -> Color theme resets to collapsed while preserving Wintry
		await page.click('button.profile-trigger');
		await page.waitForSelector('[role="menu"][aria-label="Profile menu"]', { state: 'detached' });
		await page.click('button.profile-trigger');
		await page.waitForSelector('[role="menu"][aria-label="Profile menu"]');

		const reopenedState = await page.evaluate(() => {
			const toggle = document.querySelector('button[aria-controls="profile-menu-theme-list"]');
			return {
				expanded: toggle?.getAttribute('aria-expanded'),
				toggleText: toggle?.textContent?.replace(/\s+/g, ' ').trim(),
				radioCount: document.querySelectorAll('[role="menuitemradio"]').length
			};
		});
		assert.equal(reopenedState.expanded, 'false');
		assert.equal(reopenedState.toggleText, 'Color theme Wintry');
		assert.equal(reopenedState.radioCount, 0);
		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}

	// Verify mobile / touch viewport shows Profile through Log out without scrolling
	const mobile = await openSignedInPage(browser, {
		claimedCodes: ['3FP-042'],
		ownedGroups: [{ id: 'g-1', slug: 'phx-riders', name: 'PHX Riders', is_published: true }],
		canManageSms: true,
		viewport: { width: 390, height: 844 },
		hasTouch: true
	});
	try {
		await mobile.page.click('button.profile-trigger');
		await mobile.page.waitForSelector('[role="menu"][aria-label="Profile menu"]');
		const mobileVisibility = await mobile.page.evaluate(() => {
			const menu = document.querySelector('[role="menu"][aria-label="Profile menu"]');
			if (!menu) throw new Error('Expected open mobile profile menu');
			const items = Array.from(menu.querySelectorAll('[role^="menuitem"]'));
			const menuRect = menu.getBoundingClientRect();
			const firstRect = items[0].getBoundingClientRect();
			const lastRect = items[items.length - 1].getBoundingClientRect();
			return {
				firstLabel: (items[0].textContent || '').trim(),
				lastLabel: (items[items.length - 1].textContent || '').trim(),
				firstVisible: firstRect.top >= menuRect.top && firstRect.bottom <= menuRect.bottom,
				lastVisible: lastRect.top >= menuRect.top && lastRect.bottom <= menuRect.bottom
			};
		});
		assert.equal(mobileVisibility.firstLabel, 'Profile');
		assert.equal(mobileVisibility.lastLabel, 'Log out');
		assert.equal(mobileVisibility.firstVisible, true);
		assert.equal(mobileVisibility.lastVisible, true);
		assert.deepEqual(mobile.pageErrors, []);
	} finally {
		await mobile.context.close();
	}
});

test('keyboard roving focus and Escape work across dynamic claimedCodes and canManageSms combinations', async (t) => {
	assert.ok(sharedHarness, 'Expected sharedHarness to be initialized');
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const combinations = [
		{ name: 'no bracelets, no SMS', claimedCodes: [], canManageSms: false },
		{ name: 'two bracelets, with SMS', claimedCodes: ['3FP-001', '3FP-002'], canManageSms: true }
	];

	for (const combo of combinations) {
		const { context, page, pageErrors } = await openSignedInPage(browser, {
			claimedCodes: combo.claimedCodes,
			ownedGroups: [],
			canManageSms: combo.canManageSms
		});

		try {
			// ArrowUp on trigger opens menu and focuses Log out
			await page.focus('button.profile-trigger');
			await page.keyboard.press('ArrowUp');
			await page.waitForSelector('[role="menu"][aria-label="Profile menu"]');
			await page.waitForFunction(() => {
				const menu = document.querySelector('[role="menu"][aria-label="Profile menu"]');
				return Boolean(menu && menu.contains(document.activeElement));
			});

			const arrowUpFocus = await page.evaluate(() => {
				const items = Array.from(
					document.querySelectorAll('[role="menu"][aria-label="Profile menu"] [role^="menuitem"]')
				);
				return {
					activeText: document.activeElement?.textContent?.replace(/\s+/g, ' ').trim(),
					activeTabIndex: document.activeElement?.getAttribute('tabindex'),
					zeroCount: items.filter((el) => el.getAttribute('tabindex') === '0').length
				};
			});
			assert.equal(arrowUpFocus.activeText, 'Log out', combo.name);
			assert.equal(arrowUpFocus.activeTabIndex, '0', combo.name);
			assert.equal(arrowUpFocus.zeroCount, 1, combo.name);

			// Escape at top menu level closes menu and returns focus to trigger
			await page.keyboard.press('Escape');
			await page.waitForSelector('[role="menu"][aria-label="Profile menu"]', { state: 'detached' });
			const triggerFocusedAfterClose = await page.evaluate(
				() => document.activeElement === document.querySelector('button.profile-trigger')
			);
			assert.equal(triggerFocusedAfterClose, true, combo.name);

			// ArrowDown on trigger opens menu and focuses Profile
			await page.keyboard.press('ArrowDown');
			await page.waitForSelector('[role="menu"][aria-label="Profile menu"]');
			await page.waitForFunction(() => {
				const menu = document.querySelector('[role="menu"][aria-label="Profile menu"]');
				return Boolean(menu && menu.contains(document.activeElement));
			});
			const arrowDownFocus = await page.evaluate(() =>
				document.activeElement?.textContent?.replace(/\s+/g, ' ').trim()
			);
			assert.equal(arrowDownFocus, 'Profile', combo.name);

			// Move to Color theme via End then ArrowUp (Log out -> Color theme)
			await page.keyboard.press('End');
			await page.keyboard.press('ArrowUp');
			const onThemeToggle = await page.evaluate(() =>
				document.activeElement?.textContent?.replace(/\s+/g, ' ').trim()
			);
			assert.equal(onThemeToggle, 'Color theme 3FP', combo.name);

			// Expand Color theme with Enter, move into theme list with ArrowDown
			await page.keyboard.press('Enter');
			await page.waitForSelector('#profile-menu-theme-list[role="group"]');
			await page.keyboard.press('ArrowDown');
			await page.keyboard.press('ArrowDown');
			const onMintRadio = await page.evaluate(() => ({
				role: document.activeElement?.getAttribute('role'),
				text: document.activeElement?.textContent?.trim()
			}));
			assert.equal(onMintRadio.role, 'menuitemradio', combo.name);
			assert.equal(onMintRadio.text, 'Mint', combo.name);

			// Escape inside expanded theme list collapses theme list and returns focus to Color theme toggle
			await page.keyboard.press('Escape');
			await page.waitForSelector('#profile-menu-theme-list', { state: 'detached' });
			const afterInnerEscape = await page.evaluate(() => ({
				menuStillOpen: Boolean(document.querySelector('[role="menu"][aria-label="Profile menu"]')),
				activeText: document.activeElement?.textContent?.replace(/\s+/g, ' ').trim(),
				expanded: document.activeElement?.getAttribute('aria-expanded')
			}));
			assert.equal(afterInnerEscape.menuStillOpen, true, combo.name);
			assert.equal(afterInnerEscape.activeText, 'Color theme 3FP', combo.name);
			assert.equal(afterInnerEscape.expanded, 'false', combo.name);

			// Second Escape closes the menu and returns focus to trigger
			await page.keyboard.press('Escape');
			await page.waitForSelector('[role="menu"][aria-label="Profile menu"]', { state: 'detached' });
			const backOnTrigger = await page.evaluate(
				() => document.activeElement === document.querySelector('button.profile-trigger')
			);
			assert.equal(backOnTrigger, true, combo.name);
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}
});
