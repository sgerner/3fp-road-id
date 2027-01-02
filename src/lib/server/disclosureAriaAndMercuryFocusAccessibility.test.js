import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

function findCachedChromiumExecutables() {
	/** @type {string[]} */
	const paths = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright'),
		'/opt/ms-playwright'
	].filter(Boolean);
	for (const baseDir of baseDirs) {
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir).sort().reverse()) {
			if (entry.startsWith('chromium_headless_shell-')) {
				paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
			} else if (entry.startsWith('chromium-')) {
				paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
				paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
			}
		}
	}
	return paths;
}

/**
 * @param {import('node:test').TestContext} t
 */
async function getBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args });
		return sharedBrowser;
	} catch {
		const executablePath = [
			...findCachedChromiumExecutables(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'disclosure-aria-mercury-focus-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
			export const navigating = { to: null };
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
		'$env/dynamic/public': `
			export const env = {};
		`,
		'$app/navigation': `
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(form) {
				const onSubmit = (event) => event.preventDefault();
				form?.addEventListener('submit', onSubmit);
				return {
					destroy() {
						form?.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'@stripe/stripe-js': `
			export async function loadStripe() {
				return {
					elements() {
						return {
							create() {
								return {
									mount() {},
									unmount() {},
									destroy() {}
								};
							}
						};
					},
					async confirmPayment() {
						return { error: null };
					}
				};
			}
		`,
		'virtual:disclosure-aria-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import HostOrganizationSelector from '/src/lib/components/groups/HostOrganizationSelector.svelte';
			import EmailManagePage from '/src/routes/groups/[slug]/manage/email/+page.svelte';
			import AccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';
			import LearnArticlePage from '/src/routes/learn/[slug]/+page.svelte';
			import MerchManagePage from '/src/routes/merch/manage/+page.svelte';

			const ROUTES = {
				'/__test/host-organization-selector': HostOrganizationSelector,
				'/groups/tempe-bicycle-action-group/manage/email': EmailManagePage,
				'/groups/tempe-bicycle-action-group/manage/accounting': AccountingPage,
				'/learn/policy-audit-template': LearnArticlePage,
				'/merch/manage': MerchManagePage
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data, form = null, componentProps = null }) => {
				const Component = ROUTES[pathname];
				if (!Component) throw new Error('Unknown route: ' + pathname);
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data ?? {};

				const resolvedProps = componentProps ?? { data, form };
				activeInstance = mount(Component, {
					target: appTarget,
					props: resolvedProps
				});
				flushSync();
				await tick();
			};
			globalThis.__ROUTE_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		publicDir: false,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
		},
		plugins: [
			{
				name: 'disclosure-aria-virtuals',
				enforce: 'pre',
				resolveId(id) {
					return id in virtualModules ? `\0${id}` : null;
				},
				load(id) {
					return id.startsWith('\0') && id.slice(1) in virtualModules
						? virtualModules[id.slice(1)]
						: null;
				}
			},
			tailwindcss(),
			svelte({ configFile: false, preprocess: vitePreprocess() })
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:disclosure-aria-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'disclosure-aria-client.js',
					assetFileNames: 'disclosure-aria-client.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
		: 'output' in buildResult
			? buildResult.output
			: [];
	const jsChunk = outputs.find((item) => item.type === 'chunk');
	const cssAsset = outputs.find(
		(item) =>
			item.type === 'asset' && typeof item.fileName === 'string' && item.fileName.endsWith('.css')
	);
	assert.ok(jsChunk, 'Expected compiled JS chunk');
	assert.ok(cssAsset && cssAsset.type === 'asset', 'Expected compiled CSS asset');

	const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<link rel="stylesheet" href="/disclosure-aria-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/disclosure-aria-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/disclosure-aria-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/disclosure-aria-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(html);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object', 'Expected HTTP server address');

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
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

function buildAccountingFixtureData({ mercuryConnected }) {
	return {
		group: {
			id: 'group-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		},
		settings: {
			currency: 'usd',
			public_visibility: {},
			mercury_connected: mercuryConnected,
			mercury_api_key_hint: mercuryConnected ? '4821' : null,
			mercury_sync_enabled: mercuryConnected
		},
		accounts: [
			{
				id: 'acct-checking',
				code: '1000',
				name: 'Operating Checking',
				kind: 'asset',
				display_group: 'Operating Cash',
				normal_side: 'debit',
				is_archived: false
			}
		],
		entries: [],
		feed_items: [],
		provider_accounts: [],
		connections: mercuryConnected
			? [
					{
						id: 'conn-mercury',
						provider: 'mercury',
						status: 'active',
						last_synced_at: '2026-04-20T12:00:00.000Z'
					}
				]
			: [],
		receipts: [],
		audit_events: [],
		reconciliations: [],
		reconciliation_feed_items: [],
		reconciliation_entries: [],
		reconciliation_statement_lines: [],
		reconciliation_matches: [],
		report: {
			from: '2026-01-01',
			to: '2026-12-31',
			totals: {
				income_cents: 0,
				expense_cents: 0,
				net_cents: 0,
				cash_cents: 0
			},
			monthly: [],
			income: [],
			expenses: [],
			assets: [],
			liabilities: [],
			equity: []
		},
		active_tab: 'banking'
	};
}

test('HostOrganizationSelector directory toggle exposes aria-expanded and conditional aria-controls matching the combobox listbox', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		await page.evaluate(async () => {
			await /** @type {any} */ (globalThis).__mountRoute({
				pathname: '/__test/host-organization-selector',
				componentProps: {
					inputId: 'host-org-search',
					hostGroups: [
						{
							id: 'grp-tbag',
							name: 'Tempe Bicycle Action Group',
							city: 'Tempe',
							state_region: 'AZ',
							isClaimed: true,
							canManage: true
						},
						{
							id: 'grp-phx',
							name: 'Phoenix Spokes People',
							city: 'Phoenix',
							state_region: 'AZ',
							isClaimed: true,
							canManage: false
						}
					]
				}
			});
		});

		const toggleBtn = page.getByRole('button', { name: 'Toggle organization directory' });
		await toggleBtn.waitFor({ state: 'visible' });

		assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await toggleBtn.getAttribute('aria-controls'),
			null,
			'Closed directory toggle must not expose a dangling aria-controls IDREF'
		);
		assert.equal(await page.locator('#host-org-search-listbox').count(), 0);

		await toggleBtn.click();
		await page.locator('#host-org-search-listbox').waitFor({ state: 'visible' });
		assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await toggleBtn.getAttribute('aria-controls'), 'host-org-search-listbox');

		await toggleBtn.click();
		assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await toggleBtn.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#host-org-search-listbox').count(), 0);
	} finally {
		await page.close();
	}
});

test('Newsletter Studio sender Edit button exposes aria-expanded and conditional aria-controls referencing the inline editor panel', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	const emailRouteData = {
		group: {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and better bicycling.',
			website_url: 'https://tbag.example.org'
		},
		canManageSiteDomains: true,
		defaultActionUrl: 'https://3fp.org/groups/tempe-bicycle-action-group',
		senderDomains: [
			{
				id: 'sender-1',
				domain: 'tbag.example.org',
				from_name: 'Tempe Bicycle Action Group',
				from_email_address: 'rides@tbag.example.org',
				formatted_from_address: 'Tempe Bicycle Action Group <rides@tbag.example.org>',
				ses_verified_for_sending: true,
				is_default: true,
				verification_status: 'verified',
				dns_records: []
			}
		],
		emailHistory: [],
		audienceSummary: {
			active: 12,
			past_due: 0,
			cancelled: 0,
			newsletter: 5,
			total: 17
		},
		siteDomains: [],
		welcomeFailures: [],
		initialView: 'senders'
	};

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/email',
					data
				});
			},
			{ data: emailRouteData }
		);

		const editBtn = page.getByRole('button', { name: 'Edit', exact: true }).first();
		await editBtn.waitFor({ state: 'visible' });

		assert.equal(await editBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await editBtn.getAttribute('aria-controls'),
			null,
			'Collapsed sender Edit toggle must not expose a dangling aria-controls IDREF'
		);

		await editBtn.click();
		assert.equal(await editBtn.getAttribute('aria-expanded'), 'true');
		const panelId = await editBtn.getAttribute('aria-controls');
		assert.ok(
			panelId && panelId.endsWith('-edit-sender-sender-1'),
			`Unexpected panel id: ${panelId}`
		);
		const panel = page.locator(`[id="${panelId}"]`);
		await panel.waitFor({ state: 'visible' });

		await page.getByRole('button', { name: 'Cancel', exact: true }).click();
		assert.equal(await editBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await editBtn.getAttribute('aria-controls'), null);
		assert.equal(await panel.count(), 0);

		await editBtn.click();
		assert.equal(await editBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await editBtn.getAttribute('aria-controls'), panelId);
		await editBtn.click();
		assert.equal(await editBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await editBtn.getAttribute('aria-controls'), null);
	} finally {
		await page.close();
	}
});

test('Group Accounting Mercury edit toggle exposes aria-expanded, transfers focus on open and cancel, and does not steal focus when unconnected', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		// 1. Connected Mercury state: aria-expanded="false", open focuses password input, cancel restores focus to edit button
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
					data
				});
			},
			{ data: buildAccountingFixtureData({ mercuryConnected: true }) }
		);

		await page.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		await page.getByRole('button', { name: /^Connections/ }).click();
		const editMercuryBtn = page.getByRole('button', { name: 'Edit Mercury connection' });
		await editMercuryBtn.waitFor({ state: 'visible' });
		assert.equal(await editMercuryBtn.getAttribute('aria-expanded'), 'false');

		await editMercuryBtn.click();
		assert.equal(await editMercuryBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await editMercuryBtn.getAttribute('aria-controls'), 'mercury-connection-form');
		await page.locator('#mercury-connection-form').waitFor({ state: 'visible' });
		const mercuryInput = page.getByLabel('Mercury API key');
		await mercuryInput.waitFor({ state: 'visible' });
		assert.equal(
			await mercuryInput.evaluate((el) => document.activeElement === el),
			true,
			'Opening Mercury edit mode must move focus to the Mercury API key password input'
		);

		await page.getByRole('button', { name: 'Cancel', exact: true }).click();
		await editMercuryBtn.waitFor({ state: 'visible' });
		assert.equal(await editMercuryBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await editMercuryBtn.evaluate((el) => document.activeElement === el),
			true,
			'Canceling Mercury edit mode must restore focus to the Edit Mercury connection button'
		);

		// 2. Unconnected Mercury state: form renders immediately on load without stealing initial focus
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
					data
				});
			},
			{ data: buildAccountingFixtureData({ mercuryConnected: false }) }
		);

		await page.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		const connectionsToggle = page.getByRole('button', { name: /^Connections/ });
		await connectionsToggle.click();
		const unconnectedInput = page.getByLabel('Mercury API key');
		await unconnectedInput.waitFor({ state: 'visible' });
		assert.equal(
			await unconnectedInput.evaluate((el) => document.activeElement === el),
			false,
			'Unconnected Mercury API key input must not steal initial focus on load'
		);
	} finally {
		await page.close();
	}
});

test('Email Studio setup toggles expose conditional aria-controls only for the active mounted panel', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	const emailRouteData = {
		group: {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and better bicycling.',
			website_url: 'https://tbag.example.org'
		},
		canManageSiteDomains: true,
		defaultActionUrl: 'https://3fp.org/groups/tempe-bicycle-action-group',
		senderDomains: [
			{
				id: 'sender-1',
				domain: 'tbag.example.org',
				from_name: 'Tempe Bicycle Action Group',
				from_email_address: 'rides@tbag.example.org',
				formatted_from_address: 'Tempe Bicycle Action Group <rides@tbag.example.org>',
				ses_verified_for_sending: true,
				is_default: true,
				verification_status: 'verified',
				dns_records: []
			}
		],
		emailHistory: [],
		audienceSummary: {
			active: 12,
			past_due: 0,
			cancelled: 0,
			newsletter: 5,
			total: 17
		},
		siteDomains: [],
		welcomeFailures: [],
		initialView: 'compose'
	};

	const setupDisclosures = [
		{ name: /^Template:/i, panelId: 'email-setup-panel-template' },
		{ name: /^Audience:/i, panelId: 'email-setup-panel-audience' },
		{ name: /^From:/i, panelId: 'email-setup-panel-sender' },
		{ name: /^Colors:/i, panelId: 'email-setup-panel-colors' }
	];

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/email',
					data
				});
			},
			{ data: emailRouteData }
		);

		await page.locator('#email-subject-input').waitFor({ state: 'visible' });

		for (const item of setupDisclosures) {
			const button = page.getByRole('button', { name: item.name });
			assert.equal(await button.getAttribute('aria-expanded'), 'false');
			assert.equal(
				await button.getAttribute('aria-controls'),
				null,
				`Collapsed ${item.panelId} toggle must omit aria-controls`
			);
			assert.equal(await page.locator(`#${item.panelId}`).count(), 0);
		}

		for (const active of setupDisclosures) {
			const activeButton = page.getByRole('button', { name: active.name });
			await activeButton.click();
			await page.locator(`#${active.panelId}`).waitFor({ state: 'visible' });

			for (const item of setupDisclosures) {
				const button = page.getByRole('button', { name: item.name });
				if (item.panelId === active.panelId) {
					assert.equal(await button.getAttribute('aria-expanded'), 'true');
					assert.equal(await button.getAttribute('aria-controls'), item.panelId);
					assert.equal(await page.locator(`#${item.panelId}`).count(), 1);
				} else {
					assert.equal(await button.getAttribute('aria-expanded'), 'false');
					assert.equal(
						await button.getAttribute('aria-controls'),
						null,
						`Inactive ${item.panelId} toggle must omit aria-controls while ${active.panelId} is open`
					);
					assert.equal(await page.locator(`#${item.panelId}`).count(), 0);
				}
			}
		}

		const lastButton = page.getByRole('button', { name: setupDisclosures.at(-1).name });
		await lastButton.click();
		for (const item of setupDisclosures) {
			const button = page.getByRole('button', { name: item.name });
			assert.equal(await button.getAttribute('aria-expanded'), 'false');
			assert.equal(await button.getAttribute('aria-controls'), null);
			assert.equal(await page.locator(`#${item.panelId}`).count(), 0);
		}
	} finally {
		await page.close();
	}
});

test('Learn article Version history toggle binds conditional aria-controls with and without revisions', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const buildLearnFixture = (revisions) => ({
		currentUser: null,
		canEdit: false,
		siteOrigin: 'https://3fp.org',
		article: {
			id: 'article-policy-audit-template',
			slug: 'policy-audit-template',
			title: 'Policy Audit Template',
			summary: 'Complete Streets policy audit scoring template.',
			category_name: 'Advocacy & Policy',
			category_slug: 'advocacy-policy',
			cover_image_url: null,
			last_revision_number: revisions.length,
			updated_at: '2026-03-15T12:00:00Z',
			estimatedReadMinutes: 5,
			authorProfile: { full_name: '3 Feet Please' },
			keyTakeaways: [],
			headings: [],
			bodyHtml: '<p>Audit notes.</p>',
			assets: [],
			comments: [],
			revisions
		},
		relatedArticles: []
	});

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		for (const revisions of [
			[
				{
					id: 'rev-1',
					revision_number: 1,
					created_at: '2026-03-15T12:00:00Z',
					authorProfile: { full_name: '3 Feet Please' }
				}
			],
			[]
		]) {
			await page.evaluate(
				async ({ data }) => {
					await /** @type {any} */ (globalThis).__mountRoute({
						pathname: '/learn/policy-audit-template',
						data
					});
				},
				{ data: buildLearnFixture(revisions) }
			);

			const toggleBtn = page.getByRole('button', { name: /Version history/i });
			await toggleBtn.waitFor({ state: 'visible' });

			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
			assert.equal(
				await toggleBtn.getAttribute('aria-controls'),
				null,
				'Collapsed Version history button must omit aria-controls'
			);
			assert.equal(await page.locator('#learn-version-history').count(), 0);

			await toggleBtn.click();
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
			assert.equal(await toggleBtn.getAttribute('aria-controls'), 'learn-version-history');
			assert.equal(await page.locator('#learn-version-history').count(), 1);

			await toggleBtn.click();
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
			assert.equal(await toggleBtn.getAttribute('aria-controls'), null);
			assert.equal(await page.locator('#learn-version-history').count(), 0);
		}
	} finally {
		await page.close();
	}
});

test('Merch settings accordions expose conditional aria-controls only while mounted', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const merchRouteData = {
		isAdmin: true,
		tab: 'settings',
		section: '',
		status: 'paid',
		updated: '',
		printfulStatus: '',
		printfulReason: '',
		store: {
			id: 'store-main',
			slug: 'main',
			name: '3 Feet Please Merch',
			printful_store_id: '101',
			printful_sync_enabled: true,
			printful_last_synced_at: '2026-12-07T18:00:00Z',
			printful_last_sync_error: ''
		},
		taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
		fulfillmentMethods: [],
		products: [],
		orders: [],
		orderItemsByOrderId: new Map(),
		recoveredRefunds: {},
		refundIdempotencyKeys: {},
		printfulAccount: null,
		printfulStores: []
	};

	const accordions = [
		{ name: /01 Printful/i, panelId: 'settings-printful-panel' },
		{ name: /02 Sales Tax Settings/i, panelId: 'settings-tax-panel' },
		{ name: /03 Fulfillment Methods/i, panelId: 'settings-fulfillment-panel' }
	];

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({
					pathname: '/merch/manage',
					data: { ...data, orderItemsByOrderId: new Map() }
				});
			},
			{ data: { ...merchRouteData, orderItemsByOrderId: undefined } }
		);

		for (const { name, panelId } of accordions) {
			const toggleBtn = page.getByRole('button', { name });
			await toggleBtn.waitFor({ state: 'visible' });

			if ((await toggleBtn.getAttribute('aria-expanded')) === 'true') {
				assert.equal(await toggleBtn.getAttribute('aria-controls'), panelId);
				assert.equal(await page.locator(`#${panelId}`).count(), 1);
				await toggleBtn.click();
			}

			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
			assert.equal(
				await toggleBtn.getAttribute('aria-controls'),
				null,
				`Collapsed ${panelId} accordion must omit aria-controls`
			);
			assert.equal(await page.locator(`#${panelId}`).count(), 0);

			await toggleBtn.click();
			await page.locator(`#${panelId}`).waitFor({ state: 'visible' });
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
			assert.equal(await toggleBtn.getAttribute('aria-controls'), panelId);
			assert.equal(await page.locator(`#${panelId}`).count(), 1);

			await toggleBtn.click();
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
			assert.equal(await toggleBtn.getAttribute('aria-controls'), null);
			assert.equal(await page.locator(`#${panelId}`).count(), 0);
		}
	} finally {
		await page.close();
	}
});
