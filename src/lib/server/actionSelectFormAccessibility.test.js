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
const ACTION_SELECT_FORM_PATH = resolve(ROOT_DIR, 'src/lib/components/ui/ActionSelectForm.svelte');
const ADMIN_HEALTH_PAGE_PATH = resolve(ROOT_DIR, 'src/routes/admin/groups/health/+page.svelte');
const ACCOUNTING_PAGE_PATH = resolve(
	ROOT_DIR,
	'src/routes/groups/[slug]/manage/accounting/+page.svelte'
);
const SAFER_CYCLING_PAGE_PATH = resolve(
	ROOT_DIR,
	'src/routes/learn/safer-cycling-better-messages/+page.svelte'
);
const REPORT_DATA_PATH = resolve(ROOT_DIR, 'src/lib/content/safetyReport.json');

const reportData = JSON.parse(readFileSync(REPORT_DATA_PATH, 'utf8'));

function findCachedPlaywrightShells() {
	/** @type {string[]} */
	const cacheDirs = [];
	if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
		cacheDirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
	}
	cacheDirs.push(join(homedir(), '.cache/ms-playwright'));
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!existsSync(baseDir)) continue;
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

/**
 * @param {any} t
 */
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

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/**
 * @param {any} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	sharedBrowser = await launchChromiumOrSkip(t);
	return sharedBrowser;
}

function buildAdminHealthData(windowDays = 30) {
	return {
		windowDays,
		healthData: {
			totals: {
				claimed_groups: 2,
				healthy: 1,
				watch: 1,
				critical: 0,
				inactive: 0
			},
			groups: [
				{
					group: {
						id: 'grp-1',
						name: 'Tempe Bike Club',
						slug: 'tempe-bike-club',
						city: 'Tempe',
						state_region: 'AZ'
					},
					health: {
						status: 'healthy',
						score: windowDays >= 90 ? 94 : 88,
						reasons: [],
						signals: {}
					},
					activity: {
						rides_upcoming: 3,
						volunteer_events_upcoming: 1,
						news_published_total: 4
					},
					social: {
						accounts_active: 2,
						accounts_connected: 2,
						posts_failed_in_window: 0
					},
					monetization: {
						donations_connected: true
					},
					microsite: {
						config_published: true
					},
					membership: {
						program_enabled: true,
						active_members: 42,
						pending_applications: 0
					},
					signals: {
						last_activity_at: '2026-12-01T12:00:00Z',
						days_since_last_activity: 7
					}
				},
				{
					group: {
						id: 'grp-2',
						name: 'Mesa Cyclists',
						slug: 'mesa-cyclists',
						city: 'Mesa',
						state_region: 'AZ'
					},
					health: {
						status: 'watch',
						score: 62,
						reasons: ['No rides scheduled in the next 14 days'],
						signals: {}
					},
					activity: {
						rides_upcoming: 0,
						volunteer_events_upcoming: 0,
						news_published_total: 1
					},
					social: {
						accounts_active: 0,
						accounts_connected: 1,
						posts_failed_in_window: 0
					},
					monetization: {
						donations_connected: false
					},
					microsite: {
						config_published: false
					},
					membership: {
						program_enabled: false,
						active_members: 0,
						pending_applications: 0
					},
					signals: {
						last_activity_at: '2026-11-15T12:00:00Z',
						days_since_last_activity: 23
					}
				}
			],
			warnings: []
		}
	};
}

function buildAccountingData(year = 2026) {
	return {
		group: {
			id: 'group-1',
			slug: 'tempe-bike-club',
			name: 'Tempe Bike Club'
		},
		accounting_error: null,
		settings: {
			fiscal_year_start_month: 1,
			accounting_method: 'cash',
			currency: 'usd'
		},
		accounts: [
			{
				id: 'acct-1',
				code: '5010',
				name: 'Community Rides',
				kind: 'expense',
				display_group: 'Programs',
				is_archived: false
			}
		],
		report: {
			from: `${year}-01-01`,
			to: `${year}-12-31`,
			totals: {},
			monthly: [],
			income: [],
			expenses: [],
			assets: [],
			liabilities: [],
			equity: []
		},
		entries: [],
		budgets: [
			{
				id: `budget-${year}`,
				account_id: 'acct-1',
				account: { name: 'Community Rides' },
				amount_cents: 50000,
				actual_cents: 25000,
				notes: `FY ${year} budget`
			}
		],
		feed_items: [],
		connections: [],
		reconciliations: [],
		public_reports: [],
		year,
		fiscal_year_label: `FY ${year}`,
		fiscal_year_from: `${year}-01-01`,
		fiscal_year_to: `${year}-12-31`,
		report_period_key: 'this_year',
		report_period_label: 'This year',
		report_from: `${year}-01-01`,
		report_to: `${year}-12-31`,
		report_filter_active: false
	};
}

/** @type {any} */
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
		'$env/dynamic/public': `
			export const env = {};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
			export async function applyAction() {}
		`,
		'$app/navigation': `
			export async function goto(href, opts) {
				if (typeof window !== 'undefined') {
					window.__gotoCalls = window.__gotoCalls || [];
					window.__gotoCalls.push({ href: String(href), opts: opts ?? null });
					window.history.pushState({}, '', String(href));
				}
			}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export function beforeNavigate() {}
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				},
				params: { slug: 'tempe-bike-club' },
				data: {}
			};
		`,
		'virtual:admin-health-shell.svelte': `
			<script>
				import AdminHealthPage from '/src/routes/admin/groups/health/+page.svelte';
				let pageData = $state(window.__INITIAL_DATA__);
				window.__setPageData = (nextData) => {
					pageData = nextData;
				};
			</script>
			<AdminHealthPage data={pageData} />
		`,
		'virtual:accounting-shell.svelte': `
			<script>
				import AccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';
				let pageData = $state(window.__INITIAL_DATA__);
				window.__setPageData = (nextData) => {
					pageData = nextData;
				};
			</script>
			<AccountingPage data={pageData} form={null} />
		`,
		'virtual:mount-admin-health.svelte.js': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import AdminHealthShell from 'virtual:admin-health-shell.svelte';
			const target = document.getElementById('app');
			if (target) {
				target.innerHTML = '';
				mount(AdminHealthShell, { target });
			}
		`,
		'virtual:mount-accounting.svelte.js': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import AccountingShell from 'virtual:accounting-shell.svelte';
			mount(AccountingShell, {
				target: document.getElementById('app')
			});
		`,
		'virtual:mount-safer-cycling.svelte.js': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import SafetyReportPage from '/src/routes/learn/safer-cycling-better-messages/+page.svelte';
			const initialData = window.__INITIAL_DATA__;
			mount(SafetyReportPage, {
				target: document.getElementById('app'),
				props: { data: initialData }
			});
		`
	};

	const cacheDir = mkdtempSync(join(tmpdir(), '3fp-action-select-vite-'));
	/** @type {any} */
	let vite = null;
	const server = http.createServer(async (req, res) => {
		try {
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			if (reqUrl.pathname === '/admin/groups/health') {
				const rawWindow = Number.parseInt(reqUrl.searchParams.get('window_days') || '30', 10);
				const windowDays = Number.isFinite(rawWindow) ? rawWindow : 30;
				const initialData = buildAdminHealthData(windowDays);
				const { render } = await vite.ssrLoadModule('svelte/server');
				const mod = await vite.ssrLoadModule('/src/routes/admin/groups/health/+page.svelte');
				const rendered = render(mod.default, { props: { data: initialData } });
				const html = await vite.transformIndexHtml(
					reqUrl.pathname,
					`<!doctype html>
<html lang="en" data-theme="3fp">
<head><meta charset="utf-8" /><title>Admin Health Fixture</title></head>
<body>
	<div id="app">${rendered.body}</div>
	<script>window.__INITIAL_DATA__ = ${JSON.stringify(initialData)};</script>
	<script type="module" src="/@id/__x00__virtual:mount-admin-health.svelte.js"></script>
</body>
</html>`
				);
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}

			if (reqUrl.pathname === '/groups/tempe-bike-club/manage/accounting') {
				const rawYear = Number.parseInt(reqUrl.searchParams.get('year') || '2026', 10);
				const year = Number.isFinite(rawYear) ? rawYear : 2026;
				const initialData = buildAccountingData(year);
				const html = await vite.transformIndexHtml(
					reqUrl.pathname,
					`<!doctype html>
<html lang="en" data-theme="3fp">
<head><meta charset="utf-8" /><title>Accounting Fixture</title></head>
<body>
	<div id="app"></div>
	<script>window.__INITIAL_DATA__ = ${JSON.stringify(initialData)};</script>
	<script type="module" src="/@id/__x00__virtual:mount-accounting.svelte.js"></script>
</body>
</html>`
				);
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}

			if (reqUrl.pathname === '/learn/safer-cycling-better-messages') {
				const initialData = { report: reportData };
				const html = await vite.transformIndexHtml(
					reqUrl.pathname,
					`<!doctype html>
<html lang="en" data-theme="3fp">
<head><meta charset="utf-8" /><title>Safer Cycling Fixture</title></head>
<body>
	<div id="app"></div>
	<script>window.__INITIAL_DATA__ = ${JSON.stringify(initialData)};</script>
	<script type="module" src="/@id/__x00__virtual:mount-safer-cycling.svelte.js"></script>
</body>
</html>`
				);
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}

			vite.middlewares(req, res, () => {
				res.writeHead(404);
				res.end('Not found');
			});
		} catch (err) {
			res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
			res.end(String(err));
		}
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const origin = `http://127.0.0.1:${address.port}`;

	vite = await createViteServer({
		root: ROOT_DIR,
		configFile: false,
		appType: 'custom',
		cacheDir,
		publicDir: false,
		logLevel: 'silent',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib'),
				$lib: resolve(ROOT_DIR, 'src/lib')
			}
		},
		server: {
			middlewareMode: true,
			hmr: false,
			ws: { server },
			watch: null
		},
		optimizeDeps: {
			entries: [
				'src/routes/admin/groups/health/+page.svelte',
				'src/routes/groups/[slug]/manage/accounting/+page.svelte',
				'src/routes/learn/safer-cycling-better-messages/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'virtual-action-select-fixtures',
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
			tailwindcss(),
			svelte({
				preprocess: vitePreprocess()
			})
		]
	});

	sharedHarness = {
		origin,
		vite,
		server,
		cacheDir
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.vite.close();
		sharedHarness.server.closeAllConnections?.();
		await new Promise((resolveClose) => sharedHarness.server.close(() => resolveClose(undefined)));
		rmSync(sharedHarness.cacheDir, { recursive: true, force: true });
		sharedHarness = null;
	}
});

test('ActionSelectForm and all three routes avoid onchange auto-submit, navigation, or focus jumps', () => {
	const componentSource = readFileSync(ACTION_SELECT_FORM_PATH, 'utf8');
	const adminHealthSource = readFileSync(ADMIN_HEALTH_PAGE_PATH, 'utf8');
	const accountingSource = readFileSync(ACCOUNTING_PAGE_PATH, 'utf8');
	const saferCyclingSource = readFileSync(SAFER_CYCLING_PAGE_PATH, 'utf8');

	assert.doesNotMatch(
		componentSource,
		/\bonchange\s*=/,
		'ActionSelectForm.svelte must keep onchange free of side effects'
	);
	assert.match(componentSource, /<form\b/);
	assert.match(componentSource, /<label\s+for=\{id\}/);
	assert.match(componentSource, /<select\b/);
	assert.match(componentSource, /<button\s+type="submit"/);

	for (const [label, source] of [
		['admin/groups/health', adminHealthSource],
		['groups/[slug]/manage/accounting', accountingSource],
		['learn/safer-cycling-better-messages', saferCyclingSource]
	]) {
		assert.match(
			source,
			/import ActionSelectForm from '#lib\/components\/ui\/ActionSelectForm\.svelte'/,
			`${label} must import shared ActionSelectForm`
		);
		assert.match(source, /<ActionSelectForm\b/, `${label} must render ActionSelectForm`);
	}

	assert.doesNotMatch(
		adminHealthSource,
		/\.form\.submit\(\)/,
		'admin/groups/health must not call form.submit() on change'
	);
	assert.match(
		adminHealthSource,
		/healthFilterKey\s*=\s*\$derived\([\s\S]*?data\.windowDays/,
		'admin/groups/health LiveStatusRegion key must include data.windowDays'
	);
	assert.doesNotMatch(
		accountingSource,
		/onchange=\{changeBudgetYear\}/,
		'accounting fiscal year select must not call changeBudgetYear on change'
	);
	assert.doesNotMatch(
		saferCyclingSource,
		/onchange=\{\(event\)\s*=>\s*navigateTo/,
		'safer-cycling chapter select must not call navigateTo on change'
	);
});

test('Admin groups health form works with JavaScript disabled and via explicit Apply with LiveStatusRegion', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	// 1. JavaScript disabled: native GET form submits window_days cleanly
	const noJsContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		javaScriptEnabled: false
	});
	try {
		const page = await noJsContext.newPage();
		await page.goto(`${sharedHarness.origin}/admin/groups/health?window_days=30`, {
			waitUntil: 'domcontentloaded'
		});
		const select = page.locator('#group-health-window');
		assert.equal(await select.inputValue(), '30');
		await select.selectOption('90');
		await Promise.all([
			page.waitForURL((url) => url.searchParams.get('window_days') === '90'),
			page.locator('form:has(#group-health-window) button[type="submit"]').click()
		]);
		assert.equal(await page.locator('#group-health-window').inputValue(), '90');
		const heroText = await page.locator('body').innerText();
		assert.match(heroText, /over 90 days/);
	} finally {
		await noJsContext.close();
	}

	// 2. JavaScript enabled: arrow-key browsing causes zero reloads/focus moves; Apply submits GET; external data syncs
	const jsContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		reducedMotion: 'reduce'
	});
	try {
		const page = await jsContext.newPage();
		await page.goto(`${sharedHarness.origin}/admin/groups/health?window_days=30`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(
			() => typeof (/** @type {any} */ (window).__setPageData) === 'function'
		);

		let navigationCount = 0;
		page.on('framenavigated', () => {
			navigationCount += 1;
		});

		const select = page.locator('#group-health-window');
		await select.focus();
		await page.keyboard.press('ArrowDown');
		await page.waitForTimeout(150);

		assert.equal(navigationCount, 0, 'ArrowDown on Time window select must not reload the page');
		const activeIdAfterArrow = await page.evaluate(() => document.activeElement?.id ?? '');
		assert.equal(
			activeIdAfterArrow,
			'group-health-window',
			'Focus must remain on Time window select while browsing options'
		);

		// Tab moves cleanly to Apply button
		await page.keyboard.press('Tab');
		const focusedTagAndText = await page.evaluate(() => ({
			tag: document.activeElement?.tagName ?? '',
			text: document.activeElement?.textContent?.trim() ?? ''
		}));
		assert.equal(focusedTagAndText.tag, 'BUTTON');
		assert.equal(focusedTagAndText.text, 'Apply');

		// External data update re-syncs select and updates LiveStatusRegion
		await select.selectOption('180');
		await page.evaluate((nextData) => {
			/** @type {any} */ (window).__setPageData(nextData);
		}, buildAdminHealthData(90));
		await page.waitForFunction(
			() =>
				/** @type {HTMLSelectElement | null} */ (document.getElementById('group-health-window'))
					?.value === '90'
		);
		await page.waitForFunction(() => {
			const status = document.querySelector('[role="status"]');
			return Boolean(status && /over 90 days/i.test(status.textContent || ''));
		});

		// Explicit Apply submits GET ?window_days=180
		await select.selectOption('180');
		await Promise.all([
			page.waitForURL((url) => url.searchParams.get('window_days') === '180'),
			page.locator('form:has(#group-health-window) button[type="submit"]').click()
		]);
		assert.equal(await page.locator('#group-health-window').inputValue(), '180');
	} finally {
		await jsContext.close();
	}
});

test('Accounting fiscal year selector waits for Apply button and syncs on external data change', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		reducedMotion: 'reduce'
	});
	try {
		const page = await context.newPage();
		await page.goto(
			`${sharedHarness.origin}/groups/tempe-bike-club/manage/accounting?tab=budgets&year=2026`,
			{ waitUntil: 'domcontentloaded' }
		);
		await page.locator('#accounting-budget-fiscal-year').waitFor({ state: 'visible' });

		const select = page.locator('#accounting-budget-fiscal-year');
		assert.equal(await select.inputValue(), '2026');

		// Browsing options with ArrowUp/ArrowDown triggers zero goto calls and keeps focus
		await select.focus();
		await page.keyboard.press('ArrowUp');
		await page.waitForTimeout(150);

		const gotoCallsAfterArrow = await page.evaluate(
			() => /** @type {any} */ (window).__gotoCalls?.length ?? 0
		);
		assert.equal(gotoCallsAfterArrow, 0, 'Arrow navigation must not trigger goto');
		const activeId = await page.evaluate(() => document.activeElement?.id ?? '');
		assert.equal(activeId, 'accounting-budget-fiscal-year');

		// Tab moves focus cleanly to Apply button
		await page.keyboard.press('Tab');
		const focusedButton = await page.evaluate(() => ({
			tag: document.activeElement?.tagName ?? '',
			text: document.activeElement?.textContent?.trim() ?? ''
		}));
		assert.equal(focusedButton.tag, 'BUTTON');
		assert.equal(focusedButton.text, 'Apply');

		// Select FY 2024 and activate Apply -> calls goto with tab=budgets & year=2024
		await select.selectOption('2024');
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__gotoCalls?.length ?? 0),
			0
		);
		await page.locator('form:has(#accounting-budget-fiscal-year) button[type="submit"]').click();

		const gotoCalls = await page.evaluate(() => /** @type {any} */ (window).__gotoCalls ?? []);
		assert.equal(gotoCalls.length, 1);
		const targetUrl = new URL(gotoCalls[0].href, sharedHarness.origin);
		assert.equal(targetUrl.searchParams.get('tab'), 'budgets');
		assert.equal(targetUrl.searchParams.get('year'), '2024');

		// External data change (e.g. back navigation) re-syncs select value
		await select.selectOption('2023');
		await page.evaluate((nextData) => {
			/** @type {any} */ (window).__setPageData(nextData);
		}, buildAccountingData(2025));
		await page.waitForFunction(
			() =>
				/** @type {HTMLSelectElement | null} */ (
					document.getElementById('accounting-budget-fiscal-year')
				)?.value === '2025'
		);
	} finally {
		await context.close();
	}
});

test('Safer cycling chapter jump waits for Go button, moves focus on submit, and syncs on hashchange', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	for (const viewport of [
		{ width: 1280, height: 800 },
		{ width: 375, height: 667 }
	]) {
		const context = await browser.newContext({
			viewport,
			reducedMotion: 'reduce'
		});
		try {
			const page = await context.newPage();
			await page.goto(`${sharedHarness.origin}/learn/safer-cycling-better-messages?mode=read`, {
				waitUntil: 'domcontentloaded'
			});
			const select = page.locator('#safety-report-chapter-jump');
			await select.waitFor({ state: 'visible' });

			const initialHash = await page.evaluate(() => window.location.hash);

			// Arrow-key browsing triggers zero URL hash changes and zero focus moves
			await select.focus();
			await page.keyboard.press('ArrowDown');
			await page.waitForTimeout(150);

			assert.equal(
				await page.evaluate(() => window.location.hash),
				initialHash,
				'ArrowDown on Chapter select must not change URL hash'
			);
			assert.equal(
				await page.evaluate(() => document.activeElement?.id ?? ''),
				'safety-report-chapter-jump',
				'Focus must stay on Chapter select during option browsing'
			);

			// Tab moves focus cleanly to Go button
			await page.keyboard.press('Tab');
			const focusedButton = await page.evaluate(() => ({
				tag: document.activeElement?.tagName ?? '',
				text: document.activeElement?.textContent?.trim() ?? ''
			}));
			assert.equal(focusedButton.tag, 'BUTTON');
			assert.equal(focusedButton.text, 'Go');

			// Choosing chapter-4 without clicking Go does not navigate
			await select.selectOption('chapter-4');
			assert.equal(await page.evaluate(() => window.location.hash), initialHash);

			// Clicking Go navigates, updates hash, opens chapter-4, and moves focus to it
			await page.locator('form.chapter-jump button[type="submit"]').click();
			await page.waitForFunction(() => window.location.hash === '#chapter-4');
			const chapter4Open = await page.evaluate(() => {
				const el = document.getElementById('chapter-4');
				return el instanceof HTMLDetailsElement ? el.open : false;
			});
			assert.equal(chapter4Open, true);
			const focusInsideChapter4 = await page.evaluate(() => {
				const el = document.getElementById('chapter-4');
				return Boolean(
					el && (document.activeElement === el || el.contains(document.activeElement))
				);
			});
			assert.equal(focusInsideChapter4, true, 'Activating Go must move focus to chosen chapter');

			// External hash change (e.g. browser back/forward) re-syncs select value
			await page.evaluate(() => {
				window.location.hash = '#chapter-2';
			});
			await page.waitForFunction(
				() =>
					/** @type {HTMLSelectElement | null} */ (
						document.getElementById('safety-report-chapter-jump')
					)?.value === 'chapter-2'
			);
		} finally {
			await context.close();
		}
	}
});
