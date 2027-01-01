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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'accounting-control-labels-vite-'));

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
			export async function refreshAll() {
				await globalThis.__REFRESH_ALL_HANDLER?.();
			}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(form, submit) {
				const onSubmit = async (event) => {
					event.preventDefault();
					const handler = globalThis.__ENHANCE_SUBMIT_HANDLER;
					if (typeof handler !== 'function') return;
					const action =
						event.submitter?.getAttribute?.('formaction') || form.getAttribute('action') || '';
					const formData = new FormData(form, event.submitter || undefined);
					let cancelled = false;
					const callback =
						typeof submit === 'function'
							? await submit({
									formElement: form,
									formData,
									action: new URL(action, window.location.href),
									cancel: () => {
										cancelled = true;
									},
									submitter: event.submitter || null
								})
							: null;
					if (cancelled) return;
					const response = await handler({
						action,
						formData,
						form,
						submitter: event.submitter || null
					});
					const result = response?.result ?? response ?? { type: 'success', status: 200, data: {} };
					if (typeof callback === 'function') {
						await callback({
							result,
							update: async () => {
								await response?.applyUpdate?.();
							},
							formElement: form,
							formData,
							action: new URL(action, window.location.href)
						});
					} else {
						await response?.applyUpdate?.();
					}
				};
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
		'virtual:accounting-a11y-entry.svelte.js': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import AccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';
			import ReconciliationWorkspace from '/src/lib/components/accounting/ReconciliationWorkspace.svelte';

			const ROUTES = {
				'/groups/tempe-bicycle-action-group/manage/accounting': AccountingPage,
				'/__test/reconciliation-workspace': ReconciliationWorkspace
			};

			let activeInstance = null;
			let activeProps = null;

			globalThis.__updateMountedRouteData = async (updater) => {
				if (!activeProps || !('data' in activeProps)) return;
				const nextData = typeof updater === 'function' ? updater(activeProps.data) : updater;
				activeProps.data = nextData;
				globalThis.__PAGE_DATA = nextData ?? {};
				flushSync();
				await tick();
			};

			globalThis.__mountRoute = async ({ pathname, data, form = null, componentProps = null }) => {
				const Component = ROUTES[pathname];
				if (!Component) throw new Error('Unknown route: ' + pathname);
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
					activeProps = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.href).href;
				globalThis.__PAGE_DATA = data ?? {};

				const resolvedProps = $state(
					componentProps
						? {
								...componentProps,
								...(pathname === '/__test/reconciliation-workspace'
									? {
											accountLabel: (id) => {
												const match = (componentProps.cashAccounts || []).find((a) => a.id === id);
												return match ? match.code + ' · ' + match.name : 'Account';
											},
											formatDate: (value) => String(value || ''),
											formatCents: (cents) => '$' + (Number(cents || 0) / 100).toFixed(2)
										}
									: {})
							}
						: { data, form }
				);
				activeProps = resolvedProps;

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
				name: 'accounting-a11y-virtuals',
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
				input: 'virtual:accounting-a11y-entry.svelte.js',
				output: {
					codeSplitting: false,
					entryFileNames: 'accounting-a11y-client.js',
					assetFileNames: 'accounting-a11y-client.[ext]'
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
		<link rel="stylesheet" href="/accounting-a11y-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/accounting-a11y-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/accounting-a11y-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/accounting-a11y-client.css') {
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

function buildAccountingFixtureData() {
	const accounts = [
		{
			id: 'acct-checking',
			code: '1000',
			name: 'Operating Checking',
			kind: 'asset',
			display_group: 'Operating Cash',
			normal_side: 'debit',
			is_archived: false
		},
		{
			id: 'acct-donations',
			code: '4000',
			name: 'Member Donations',
			kind: 'income',
			display_group: 'Community Support',
			normal_side: 'credit',
			is_archived: false
		},
		{
			id: 'acct-events',
			code: '5100',
			name: 'Ride Supplies',
			kind: 'expense',
			display_group: 'Program Costs',
			normal_side: 'debit',
			is_archived: false
		}
	];

	return {
		group: {
			id: 'group-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		},
		settings: {
			currency: 'usd',
			public_visibility: {}
		},
		accounts,
		entries: [],
		feed_items: [],
		provider_accounts: [],
		connections: [],
		receipts: [
			{
				id: 'rcpt-101',
				file_name: 'bike-parts-invoice.pdf',
				classification_status: 'unclassified'
			},
			{
				id: 'rcpt-102',
				file_name: 'event-snacks-receipt.jpg',
				classification_status: 'needs_review'
			}
		],
		audit_events: [],
		reconciliations: [
			{
				id: 'rec-2026-03',
				account_id: 'acct-checking',
				account: { code: '1000', name: 'Operating Checking' },
				status: 'completed',
				verification_mode: 'statement',
				verification_status: 'verified',
				period_start_date: '2026-03-01',
				statement_ending_date: '2026-03-31',
				statement_ending_balance_cents: 125000,
				book_balance_cents: 125000,
				difference_cents: 0
			}
		],
		reconciliation_feed_items: [],
		reconciliation_entries: [],
		reconciliation_statement_lines: [],
		reconciliation_matches: [],
		report: {
			from: '2026-01-01',
			to: '2026-12-31',
			totals: {
				income_cents: 50000,
				expense_cents: 12000,
				net_cents: 38000,
				cash_cents: 125000
			},
			monthly: [],
			income: [],
			expenses: [],
			assets: [],
			liabilities: [],
			equity: []
		}
	};
}

/**
 * Inspects all visible form controls in the DOM and returns any that lack a programmatic label
 * (`labels.length > 0`, non-empty `aria-label`, or valid `aria-labelledby`).
 *
 * @param {import('playwright').Page} page
 */
async function findUnlabeledVisibleControls(page) {
	return page.evaluate(() => {
		const controls = Array.from(
			document.querySelectorAll('input:not([type="hidden"]), select, textarea')
		);
		/** @type {Array<{ tag: string, name: string, id: string, placeholder: string }>} */
		const unlabeled = [];

		for (const control of controls) {
			if (!(control instanceof HTMLElement)) continue;
			const rect = control.getBoundingClientRect();
			const style = getComputedStyle(control);
			if (
				style.display === 'none' ||
				style.visibility === 'hidden' ||
				(rect.width === 0 && rect.height === 0)
			) {
				continue;
			}
			// Ignore visually hidden file inputs inside FileUploadTrigger
			if (control instanceof HTMLInputElement && control.type === 'file' && rect.width <= 1) {
				continue;
			}

			const ariaLabel = (control.getAttribute('aria-label') || '').trim();
			const labelledBy = (control.getAttribute('aria-labelledby') || '')
				.trim()
				.split(/\s+/)
				.filter(Boolean)
				.map((id) => (document.getElementById(id)?.textContent || '').trim())
				.filter(Boolean)
				.join(' ');
			const labelList =
				control instanceof HTMLInputElement ||
				control instanceof HTMLSelectElement ||
				control instanceof HTMLTextAreaElement
					? control.labels
					: null;
			const htmlLabels = labelList
				? Array.from(labelList)
						.map((label) => (label.textContent || '').replace(/\s+/g, ' ').trim())
						.filter(Boolean)
						.join(' ')
				: '';

			if (!ariaLabel && !labelledBy && !htmlLabels) {
				unlabeled.push({
					tag: control.tagName.toLowerCase(),
					name: control.getAttribute('name') || '',
					id: control.id || '',
					placeholder: control.getAttribute('placeholder') || ''
				});
			}
		}

		return unlabeled;
	});
}

for (const viewport of [
	{ name: 'desktop', width: 1280, height: 900 },
	{ name: 'mobile', width: 390, height: 844 }
]) {
	test(`accounting controls expose programmatic labels on ${viewport.name} viewport`, async (t) => {
		const browser = await getBrowserOrSkip(t);
		if (!browser || !sharedHarness) return;

		const context = await browser.newContext({
			viewport: { width: viewport.width, height: viewport.height }
		});
		const page = await context.newPage();

		try {
			await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
			await page.waitForFunction(() =>
				Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
			);

			const fixtureData = buildAccountingFixtureData();
			await page.evaluate(
				async ({ pathname, data }) => {
					await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
				},
				{
					pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
					data: fixtureData
				}
			);

			// 1. Buckets (accounts) tab: inline account group rename input
			await page.getByRole('button', { name: 'Buckets', exact: true }).click();
			await page.getByRole('button', { name: 'Edit Operating Cash label' }).click();

			const groupRenameInput = page.getByRole('textbox', {
				name: 'Group label for Operating Cash'
			});
			await groupRenameInput.waitFor({ state: 'visible' });
			assert.equal(
				await groupRenameInput.getAttribute('name'),
				'displayGroup',
				'Inline group rename input must preserve name="displayGroup"'
			);
			const groupRenameId = await groupRenameInput.getAttribute('id');
			assert.ok(groupRenameId, 'Inline group rename input must have an explicit id');
			const accountsUnlabeled = await findUnlabeledVisibleControls(page);
			assert.deepEqual(
				accountsUnlabeled,
				[],
				`Expected 0 unlabeled controls on Accounts tab (${viewport.name})`
			);
			await groupRenameInput.press('Escape');

			// 2. Advanced tab: manual journal rows (4 controls x 2 rows) + receipt vendor & amount inputs
			await page.getByRole('button', { name: 'Advanced', exact: true }).click();

			for (const rowNumber of [1, 2]) {
				const accountSelect = page.getByRole('combobox', {
					name: `Account for row ${rowNumber}`
				});
				const debitInput = page.getByRole('spinbutton', {
					name: `Debit for row ${rowNumber}`
				});
				const creditInput = page.getByRole('spinbutton', {
					name: `Credit for row ${rowNumber}`
				});
				const noteInput = page.getByRole('textbox', {
					name: `Line Note for row ${rowNumber}`
				});

				await accountSelect.waitFor({ state: 'visible' });
				await debitInput.waitFor({ state: 'visible' });
				await creditInput.waitFor({ state: 'visible' });
				await noteInput.waitFor({ state: 'visible' });

				assert.equal(await accountSelect.getAttribute('id'), `journal-line-account-${rowNumber}`);
				assert.equal(await debitInput.getAttribute('id'), `journal-line-debit-${rowNumber}`);
				assert.equal(await creditInput.getAttribute('id'), `journal-line-credit-${rowNumber}`);
				assert.equal(await noteInput.getAttribute('id'), `journal-line-note-${rowNumber}`);
			}

			// Verify responsive label visibility & desktop 5-column grid alignment on manual journal rows
			const journalRowMetrics = await page.evaluate(() => {
				const accountLabel = document.querySelector('label[for="journal-line-account-1"]');
				const accountEl = document.getElementById('journal-line-account-1');
				const debitEl = document.getElementById('journal-line-debit-1');
				const creditEl = document.getElementById('journal-line-credit-1');
				const noteEl = document.getElementById('journal-line-note-1');
				const row = accountEl?.closest('.grid');
				const removeBtn = row?.querySelector('button[title="Remove Line"]');
				if (
					!(accountLabel instanceof HTMLElement) ||
					!(accountEl instanceof HTMLElement) ||
					!(debitEl instanceof HTMLElement) ||
					!(creditEl instanceof HTMLElement) ||
					!(noteEl instanceof HTMLElement) ||
					!(removeBtn instanceof HTMLElement) ||
					!(row instanceof HTMLElement)
				) {
					return null;
				}
				const labelRect = accountLabel.getBoundingClientRect();
				return {
					directChildCount: row.children.length,
					labelWidth: labelRect.width,
					labelHeight: labelRect.height,
					tops: [
						accountEl.getBoundingClientRect().top,
						debitEl.getBoundingClientRect().top,
						creditEl.getBoundingClientRect().top,
						noteEl.getBoundingClientRect().top,
						removeBtn.getBoundingClientRect().top
					]
				};
			});
			assert.ok(journalRowMetrics, 'Expected manual journal row metrics');
			assert.equal(
				journalRowMetrics.directChildCount,
				5,
				'Manual journal row grid must keep exactly 5 direct children'
			);
			if (viewport.name === 'desktop') {
				assert.ok(
					journalRowMetrics.labelWidth <= 1 && journalRowMetrics.labelHeight <= 1,
					`Expected md:sr-only label on desktop, got ${journalRowMetrics.labelWidth}x${journalRowMetrics.labelHeight}`
				);
				const minTop = Math.min(...journalRowMetrics.tops);
				const maxTop = Math.max(...journalRowMetrics.tops);
				assert.ok(
					maxTop - minTop <= 12,
					`Expected all 5 desktop journal columns aligned on one row, got tops=${JSON.stringify(journalRowMetrics.tops)}`
				);
			} else {
				assert.ok(
					journalRowMetrics.labelWidth > 20 && journalRowMetrics.labelHeight > 8,
					`Expected visible label on mobile, got ${journalRowMetrics.labelWidth}x${journalRowMetrics.labelHeight}`
				);
			}

			const advancedUnlabeled = await findUnlabeledVisibleControls(page);
			assert.deepEqual(
				advancedUnlabeled,
				[],
				`Expected 0 unlabeled controls on Advanced tab (${viewport.name})`
			);

			// 3. Settings tab: receipt vendor & amount inputs scoped to each receipt ID
			await page.getByRole('button', { name: 'Settings', exact: true }).click();
			for (const receipt of fixtureData.receipts) {
				const vendorInput = page.getByRole('textbox', {
					name: `Vendor for ${receipt.file_name}`
				});
				const amountInput = page.getByRole('spinbutton', {
					name: `Amount for ${receipt.file_name}`
				});
				await vendorInput.waitFor({ state: 'visible' });
				await amountInput.waitFor({ state: 'visible' });
				assert.equal(await vendorInput.getAttribute('id'), `receipt-vendor-${receipt.id}`);
				assert.equal(await vendorInput.getAttribute('name'), 'vendor');
				assert.equal(await amountInput.getAttribute('id'), `receipt-amount-${receipt.id}`);
				assert.equal(await amountInput.getAttribute('name'), 'amount');
			}

			const settingsUnlabeled = await findUnlabeledVisibleControls(page);
			assert.deepEqual(
				settingsUnlabeled,
				[],
				`Expected 0 unlabeled controls on Settings tab (${viewport.name})`
			);

			// 4. Audit remaining tabs on accounting/+page.svelte for 0 unlabeled visible controls
			for (const tabLabel of [
				'Overview',
				'Add Activity',
				'Budgets',
				'Reports',
				'Transactions',
				'Bank Feeds'
			]) {
				await page.getByRole('button', { name: tabLabel, exact: true }).click();
				const unlabeled = await findUnlabeledVisibleControls(page);
				assert.deepEqual(
					unlabeled,
					[],
					`Expected 0 unlabeled controls on ${tabLabel} tab (${viewport.name})`
				);
			}

			// 4. ReconciliationWorkspace: completed reconciliation reopen reason input
			await page.evaluate(
				async ({ pathname, componentProps }) => {
					await /** @type {any} */ (globalThis).__mountRoute({ pathname, componentProps });
				},
				{
					pathname: '/__test/reconciliation-workspace',
					componentProps: {
						data: fixtureData,
						cashAccounts: fixtureData.accounts.filter((account) => account.kind === 'asset'),
						today: '2026-04-01'
					}
				}
			);

			await page.getByRole('button', { name: 'View history' }).click();
			const reopenReasonInput = page.getByRole('textbox', {
				name: 'Reason for reopening Operating Checking reconciliation ending 2026-03-31'
			});
			await reopenReasonInput.waitFor({ state: 'visible' });
			assert.equal(
				await reopenReasonInput.getAttribute('id'),
				'reconciliation-reopen-reason-rec-2026-03'
			);
			assert.equal(await reopenReasonInput.getAttribute('name'), 'reason');

			const reconciliationUnlabeled = await findUnlabeledVisibleControls(page);
			assert.deepEqual(
				reconciliationUnlabeled,
				[],
				`Expected 0 unlabeled controls in ReconciliationWorkspace (${viewport.name})`
			);
		} finally {
			await context.close();
		}
	});
}

test('accounting errors use role="alert", receipt disclosures wire aria-controls, and status banners keep role="status"', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		const fixtureData = {
			...buildAccountingFixtureData(),
			settings: {
				currency: 'usd',
				public_visibility: {},
				mercury_connected: true,
				mercury_sync_enabled: true
			},
			entries: [
				{
					id: 'entry-posted-1',
					entry_date: '2026-04-01',
					entry_type: 'expense',
					description: 'Ride hydration supplies',
					memo: 'Spring metric century',
					source: 'manual',
					status: 'posted',
					amount_cents: 4500,
					receipts: [],
					lines: [
						{
							id: 'line-1',
							account_id: 'acct-events',
							debit_cents: 4500,
							credit_cents: 0,
							account: { code: '5100', name: 'Ride Supplies', kind: 'expense' }
						},
						{
							id: 'line-2',
							account_id: 'acct-checking',
							debit_cents: 0,
							credit_cents: 4500,
							account: { code: '1000', name: 'Operating Checking', kind: 'asset' }
						}
					]
				}
			],
			feed_items: [
				{
					id: 'feed-item-1',
					provider: 'mercury',
					status: 'needs_review',
					transaction_date: '2026-04-02',
					description: 'Bike shop tubes',
					amount_cents: -3200,
					account_id: 'acct-checking'
				}
			],
			connections: [
				{
					id: 'conn-stripe',
					provider: 'stripe',
					display_name: 'Stripe',
					status: 'error',
					last_sync_error_message: 'Stripe token expired. Reconnect to resume sync.'
				},
				{
					id: 'conn-mercury',
					provider: 'mercury',
					display_name: 'Mercury',
					status: 'active',
					last_sync_error_message: 'Mercury API rate limit exceeded.'
				}
			],
			sync_runs: [
				{
					id: 'sync-run-1',
					provider: 'mercury',
					trigger: 'manual',
					status: 'failed',
					started_at: '2026-04-01T12:00:00Z',
					completed_at: '2026-04-01T12:00:05Z',
					inserted_count: 0,
					updated_count: 0,
					correction_count: 0,
					skipped_count: 0,
					error_message: 'Mercury sync failed with HTTP 503.'
				}
			]
		};

		await page.evaluate(
			async ({ pathname, data, form }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data, form });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureData,
				form: { accounting_success: true }
			}
		);

		// 1. Non-error status banners keep role="status"
		const successBanner = page.locator('[role="status"]', { hasText: 'Saved successfully.' });
		await successBanner.waitFor({ state: 'visible' });
		assert.equal(await successBanner.getAttribute('role'), 'status');

		await page.getByRole('button', { name: 'Buckets', exact: true }).click();
		const politeStatusRegion = page.locator('p.sr-only[aria-live="polite"][aria-atomic="true"]');
		assert.equal(await politeStatusRegion.count(), 1);
		assert.equal(await politeStatusRegion.getAttribute('role'), 'status');

		// 2. Report custom date range validation error uses role="alert"
		await page.getByRole('button', { name: 'Reports', exact: true }).click();
		await page.getByRole('combobox', { name: 'Reporting period' }).selectOption('custom');
		await page.getByLabel('Report period start date').fill('2026-06-15');
		await page.getByLabel('Report period end date').fill('2026-06-01');
		const reportDateAlert = page.locator('[role="alert"]', {
			hasText: 'Start date must be on or before the end date.'
		});
		await reportDateAlert.waitFor({ state: 'visible' });
		assert.equal(await reportDateAlert.getAttribute('role'), 'alert');

		// 3. Transaction custom date range validation error uses role="alert"
		//    and posted ledger entry receipt toggle links aria-controls to panel ID
		await page.getByRole('button', { name: 'Transactions', exact: true }).click();
		await page.getByLabel('Date range').selectOption('custom');
		await page.getByLabel('From', { exact: true }).fill('2026-06-15');
		await page.getByLabel('To', { exact: true }).fill('2026-06-01');
		const transactionDateAlert = page.locator('[role="alert"]', {
			hasText: 'Start date must be on or before the end date.'
		});
		await transactionDateAlert.waitFor({ state: 'visible' });
		assert.equal(await transactionDateAlert.getAttribute('role'), 'alert');

		const entryReceiptToggle = page.getByRole('button', { name: 'Add receipt' });
		await entryReceiptToggle.waitFor({ state: 'visible' });
		assert.equal(await entryReceiptToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await entryReceiptToggle.getAttribute('aria-controls'),
			null,
			'Collapsed entry receipt toggle must not expose a dangling aria-controls IDREF'
		);
		assert.equal(await page.locator('#entry-receipt-uploader-entry-posted-1').count(), 0);

		await entryReceiptToggle.click();
		const entryCancelToggle = page.getByRole('button', { name: 'Cancel receipt' });
		assert.equal(await entryCancelToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await entryCancelToggle.getAttribute('aria-controls'),
			'entry-receipt-uploader-entry-posted-1'
		);
		await page.locator('#entry-receipt-uploader-entry-posted-1').waitFor({ state: 'visible' });

		await entryCancelToggle.click();
		assert.equal(await entryReceiptToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await entryReceiptToggle.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#entry-receipt-uploader-entry-posted-1').count(), 0);

		// 4. Bank Feeds: sync errors only render after user interaction and use role="alert",
		//    and feed receipt toggle links aria-controls to panel ID
		await page.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		assert.equal(
			await page.getByText('Stripe token expired. Reconnect to resume sync.').count(),
			0,
			'Provider sync alert must not render before Connections is expanded'
		);
		assert.equal(
			await page.getByText('Mercury API rate limit exceeded.').count(),
			0,
			'Mercury sync alert must not render before Connections is expanded'
		);
		assert.equal(
			await page.getByText('Mercury sync failed with HTTP 503.').count(),
			0,
			'Sync details dialog alert must not render before View details is clicked'
		);

		const connectionsToggle = page.locator('button[aria-controls="bank-connections-content"]');
		await connectionsToggle.click();

		const providerSyncAlert = page.locator('[role="alert"]', {
			hasText: 'Stripe token expired. Reconnect to resume sync.'
		});
		await providerSyncAlert.waitFor({ state: 'visible' });
		assert.equal(await providerSyncAlert.getAttribute('role'), 'alert');

		const mercurySyncAlert = page.locator('[role="alert"]', {
			hasText: 'Mercury API rate limit exceeded.'
		});
		await mercurySyncAlert.waitFor({ state: 'visible' });
		assert.equal(await mercurySyncAlert.getAttribute('role'), 'alert');

		await page.getByRole('button', { name: /View details/ }).click();
		const dialogSyncAlert = page.locator('dialog[open] [role="alert"]', {
			hasText: 'Mercury sync failed with HTTP 503.'
		});
		await dialogSyncAlert.waitFor({ state: 'visible' });
		assert.equal(await dialogSyncAlert.getAttribute('role'), 'alert');
		await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();

		const feedReceiptToggle = page.getByRole('button', { name: 'Add receipt' });
		await feedReceiptToggle.waitFor({ state: 'visible' });
		assert.equal(await feedReceiptToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await feedReceiptToggle.getAttribute('aria-controls'),
			null,
			'Collapsed feed receipt toggle must not expose a dangling aria-controls IDREF'
		);
		assert.equal(await page.locator('#feed-receipt-uploader-feed-item-1').count(), 0);

		await feedReceiptToggle.click();
		const feedCancelToggle = page.getByRole('button', { name: 'Cancel receipt' });
		assert.equal(await feedCancelToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await feedCancelToggle.getAttribute('aria-controls'),
			'feed-receipt-uploader-feed-item-1'
		);
		await page.locator('#feed-receipt-uploader-feed-item-1').waitFor({ state: 'visible' });

		await feedCancelToggle.click();
		assert.equal(await feedReceiptToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await feedReceiptToggle.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#feed-receipt-uploader-feed-item-1').count(), 0);
	} finally {
		await context.close();
	}
});

test('accounting toggle exposes role="group", aria-pressed, and >=4.5:1 active contrast in light and dark modes, and touch targets meet 44px on coarse pointers', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const fixtureData = {
		...buildAccountingFixtureData(),
		entries: [
			{
				id: 'entry-posted-1',
				entry_date: '2026-04-01',
				entry_type: 'expense',
				description: 'Ride hydration supplies',
				memo: 'Spring metric century',
				source: 'manual',
				status: 'posted',
				amount_cents: 4500,
				receipts: [],
				lines: [
					{
						id: 'line-1',
						account_id: 'acct-events',
						debit_cents: 4500,
						credit_cents: 0,
						account: { code: '5100', name: 'Ride Supplies', kind: 'expense' }
					},
					{
						id: 'line-2',
						account_id: 'acct-checking',
						debit_cents: 0,
						credit_cents: 4500,
						account: { code: '1000', name: 'Operating Checking', kind: 'asset' }
					}
				]
			}
		]
	};

	/**
	 * Measure rendered WCAG contrast ratio of an element's computed color against its backgroundColor.
	 * @param {import('playwright').Locator} locator
	 */
	async function measureComputedContrast(locator) {
		return locator.evaluate((el) => {
			for (const animation of el.getAnimations()) {
				animation.finish();
			}
			const style = getComputedStyle(el);
			const canvas = document.createElement('canvas');
			canvas.width = 1;
			canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Failed to create 2D canvas context');

			/** @param {string} cssColor */
			const toLinearRgb = (cssColor) => {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = cssColor;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
				return [r, g, b].map((channel) => {
					const s = channel / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				});
			};

			/** @param {number[]} rgb */
			const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
			const fgLum = luminance(toLinearRgb(style.color));
			const bgLum = luminance(toLinearRgb(style.backgroundColor));
			const ratio = (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
			return { ratio, color: style.color, backgroundColor: style.backgroundColor };
		});
	}

	// 1. Verify toggle semantics, computed contrast in both light and dark modes, and compact desktop edit button
	const desktopContext = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		hasTouch: false
	});
	const desktopPage = await desktopContext.newPage();

	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureData
			}
		);

		await desktopPage.getByRole('button', { name: 'Add Activity', exact: true }).click();
		const toggleGroup = desktopPage.getByRole('group', { name: 'Transaction direction' });
		await toggleGroup.waitFor({ state: 'visible' });

		const moneyInButton = toggleGroup.getByRole('button', { name: 'Money in', exact: true });
		const moneyOutButton = toggleGroup.getByRole('button', { name: 'Money out', exact: true });

		for (const theme of ['dark', 'light']) {
			await desktopPage.evaluate((mode) => {
				document.documentElement.classList.toggle('dark', mode === 'dark');
			}, theme);

			await moneyInButton.click();
			assert.equal(await moneyInButton.getAttribute('aria-pressed'), 'true');
			assert.equal(await moneyOutButton.getAttribute('aria-pressed'), 'false');
			const moneyInContrast = await measureComputedContrast(moneyInButton);
			assert.ok(
				moneyInContrast.ratio >= 4.5,
				`Expected Money in active toggle contrast >= 4.5:1 in ${theme} mode, got ${moneyInContrast.ratio.toFixed(2)}:1 (${moneyInContrast.color} on ${moneyInContrast.backgroundColor})`
			);

			await moneyOutButton.click();
			assert.equal(await moneyInButton.getAttribute('aria-pressed'), 'false');
			assert.equal(await moneyOutButton.getAttribute('aria-pressed'), 'true');
			const moneyOutContrast = await measureComputedContrast(moneyOutButton);
			assert.ok(
				moneyOutContrast.ratio >= 4.5,
				`Expected Money out active toggle contrast >= 4.5:1 in ${theme} mode, got ${moneyOutContrast.ratio.toFixed(2)}:1 (${moneyOutContrast.color} on ${moneyOutContrast.backgroundColor})`
			);
		}

		// Desktop fine-pointer edit button remains compact (36x36)
		await desktopPage.getByRole('button', { name: 'Buckets', exact: true }).click();
		const desktopEditBtn = desktopPage.getByRole('button', { name: 'Edit Operating Cash label' });
		await desktopEditBtn.waitFor({ state: 'visible' });
		const desktopEditBox = await desktopEditBtn.boundingBox();
		assert.ok(desktopEditBox, 'Expected bounding box for desktop edit button');
		assert.ok(
			desktopEditBox.width <= 38 && desktopEditBox.height <= 38,
			`Expected compact desktop edit button (~36x36), got ${desktopEditBox.width}x${desktopEditBox.height}`
		);
	} finally {
		await desktopContext.close();
	}

	// 2. Verify coarse-pointer 44x44px touch target floor on mobile viewport
	const mobileContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	const mobilePage = await mobileContext.newPage();

	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureData
			}
		);

		const isCoarse = await mobilePage.evaluate(
			() => window.matchMedia('(pointer: coarse)').matches
		);
		assert.equal(isCoarse, true, 'Expected mobile touch context to match (pointer: coarse)');

		// Account group edit button on Buckets tab
		await mobilePage.getByRole('button', { name: 'Buckets', exact: true }).click();
		const mobileEditBtn = mobilePage.getByRole('button', { name: 'Edit Operating Cash label' });
		await mobileEditBtn.waitFor({ state: 'visible' });
		const mobileEditBox = await mobileEditBtn.boundingBox();
		assert.ok(mobileEditBox, 'Expected bounding box for mobile edit button');
		assert.ok(
			Math.round(mobileEditBox.width) >= 44 && Math.round(mobileEditBox.height) >= 44,
			`Expected mobile edit button >= 44x44px on coarse pointer, got ${mobileEditBox.width}x${mobileEditBox.height}`
		);

		// Add receipt button on Transactions tab
		await mobilePage.getByRole('button', { name: 'Transactions', exact: true }).click();
		const mobileReceiptBtn = mobilePage.getByRole('button', { name: 'Add receipt' });
		await mobileReceiptBtn.waitFor({ state: 'visible' });
		const mobileReceiptBox = await mobileReceiptBtn.boundingBox();
		assert.ok(mobileReceiptBox, 'Expected bounding box for mobile Add receipt button');
		assert.ok(
			Math.round(mobileReceiptBox.width) >= 44 && Math.round(mobileReceiptBox.height) >= 44,
			`Expected mobile Add receipt button >= 44x44px on coarse pointer, got ${mobileReceiptBox.width}x${mobileReceiptBox.height}`
		);
	} finally {
		await mobileContext.close();
	}
});

test('ReconciliationWorkspace meets >=4.5:1 contrast in light and dark modes, wires history disclosure ARIA, and enforces >=44px touch targets', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const fixtureData = {
		...buildAccountingFixtureData(),
		reconciliation_feed_items: [
			{
				id: 'rec-feed-1',
				account_id: 'acct-checking',
				transaction_date: '2026-04-01',
				description: 'Bike shop tubes and CO2 cartridges for spring metric century',
				amount_cents: -3200,
				cleared_at: null
			}
		],
		reconciliation_entries: [
			{
				id: 'rec-entry-1',
				entry_date: '2026-04-01',
				status: 'posted',
				description: 'Ride hydration supplies and volunteer snacks for event support',
				amount_cents: 4500,
				lines: [
					{
						id: 'rec-line-1',
						account_id: 'acct-checking',
						debit_cents: 0,
						credit_cents: 4500,
						cleared_at: null
					}
				]
			}
		]
	};

	const workspaceProps = {
		data: fixtureData,
		cashAccounts: fixtureData.accounts.filter((account) => account.kind === 'asset'),
		today: '2026-04-15'
	};

	/**
	 * Measure rendered WCAG contrast ratio of an element's computed text color against its effective
	 * composited background color across ancestor containers.
	 * @param {import('playwright').Locator} locator
	 */
	async function measureEffectiveContrast(locator) {
		return locator.evaluate((el) => {
			for (const animation of el.getAnimations()) {
				animation.finish();
			}
			const canvas = document.createElement('canvas');
			canvas.width = 1;
			canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Failed to create 2D canvas context');

			/** @param {string} cssColor */
			const parseRgba = (cssColor) => {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = cssColor;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
				return [r, g, b, a / 255];
			};

			// Walk ancestors from root down to element and alpha-composite backgrounds
			/** @type {Element[]} */
			const chain = [];
			/** @type {Element | null} */
			let cur = el;
			while (cur) {
				chain.push(cur);
				cur = cur.parentElement;
			}
			chain.reverse();

			const isDark = document.documentElement.classList.contains('dark');
			// Default viewport canvas base color (white in light mode, near-black in dark mode)
			let bg = isDark ? [0, 0, 0] : [255, 255, 255];
			for (const node of chain) {
				const [r, g, b, a] = parseRgba(getComputedStyle(node).backgroundColor);
				if (a > 0) {
					bg = [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
				}
			}

			const style = getComputedStyle(el);
			const [fr, fg, fb, fa] = parseRgba(style.color);
			const fgRgb = [
				fr * fa + bg[0] * (1 - fa),
				fg * fa + bg[1] * (1 - fa),
				fb * fa + bg[2] * (1 - fa)
			];

			/** @param {number[]} rgb */
			const luminance = (rgb) => {
				const [r, g, b] = rgb.map((channel) => {
					const s = channel / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			};

			const fgLum = luminance(fgRgb);
			const bgLum = luminance(bg);
			const ratio = (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
			return {
				ratio,
				color: style.color,
				effectiveBg: `rgb(${Math.round(bg[0])}, ${Math.round(bg[1])}, ${Math.round(bg[2])})`
			};
		});
	}

	// 1. Desktop checks: disclosure ARIA and light/dark WCAG contrast across all semantic token families
	const desktopContext = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		hasTouch: false
	});
	const desktopPage = await desktopContext.newPage();

	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate(
			async ({ pathname, componentProps }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, componentProps });
			},
			{
				pathname: '/__test/reconciliation-workspace',
				componentProps: workspaceProps
			}
		);

		// History disclosure ARIA: collapsed -> expanded -> collapsed
		const historyToggle = desktopPage.getByRole('button', { name: 'View history' });
		await historyToggle.waitFor({ state: 'visible' });
		assert.equal(await historyToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await historyToggle.getAttribute('aria-controls'),
			null,
			'Collapsed history toggle must not expose a dangling aria-controls IDREF'
		);
		assert.equal(await desktopPage.locator('#reconciliation-history-rec-2026-03').count(), 0);

		await historyToggle.click();
		const hideHistoryToggle = desktopPage.getByRole('button', { name: 'Hide history' });
		assert.equal(await hideHistoryToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await hideHistoryToggle.getAttribute('aria-controls'),
			'reconciliation-history-rec-2026-03'
		);
		await desktopPage.locator('#reconciliation-history-rec-2026-03').waitFor({ state: 'visible' });

		await hideHistoryToggle.click();
		assert.equal(await historyToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await historyToggle.getAttribute('aria-controls'), null);
		assert.equal(await desktopPage.locator('#reconciliation-history-rec-2026-03').count(), 0);

		// Populate workspace to render surface captions, discrepancy links, warning, success, and error text
		await desktopPage.getByRole('button', { name: 'Add line' }).click();
		await desktopPage.getByPlaceholder('Statement description').fill('Unmatched statement debit');
		await desktopPage.locator('fieldset input[placeholder="0.00"]').last().fill('-10.00');
		await desktopPage.getByLabel('Opening balance').fill('100.00');
		await desktopPage.getByLabel('Ending balance').fill('50.00');
		await desktopPage.getByLabel('Period begins').fill('2026-04-10');
		await desktopPage.getByLabel('Statement ending date').fill('2026-04-01');

		const surfaceCaption = desktopPage.getByText(
			'Each confirmed row links one statement line, one bank feed item, and one ledger entry.'
		);
		const discrepancyLink = desktopPage.getByRole('link', { name: 'Record ledger activity' });
		const feedDiscrepancyLink = desktopPage.getByRole('link', {
			name: 'Review, post, or match this feed item'
		});
		const ledgerDiscrepancyLink = desktopPage.getByRole('link', {
			name: 'Review ledger activity'
		});
		const dateRangeError = desktopPage.getByText(
			'The period start must be on or before the ending date.'
		);
		const differenceValue = desktopPage
			.locator('div', { hasText: /^Difference/ })
			.locator('strong')
			.first();

		for (const theme of ['dark', 'light']) {
			await desktopPage.evaluate((mode) => {
				document.documentElement.classList.toggle('dark', mode === 'dark');
			}, theme);

			// Non-zero difference -> warning semantic token
			await desktopPage.getByLabel('Ending balance').fill('50.00');

			/** @type {Array<[string, import('playwright').Locator]>} */
			const contrastTargets = [
				['surface caption', surfaceCaption],
				['discrepancy action link', discrepancyLink],
				['feed discrepancy link', feedDiscrepancyLink],
				['ledger discrepancy link', ledgerDiscrepancyLink],
				['date range error', dateRangeError],
				['non-zero rollforward difference (warning)', differenceValue]
			];
			for (const [label, locator] of contrastTargets) {
				const contrast = await measureEffectiveContrast(locator);
				assert.ok(
					contrast.ratio >= 4.5,
					`Expected ${label} contrast >= 4.5:1 in ${theme} mode, got ${contrast.ratio.toFixed(2)}:1 (${contrast.color} on ${contrast.effectiveBg})`
				);
			}

			// Zero difference -> success semantic token
			await desktopPage.getByLabel('Ending balance').fill('90.00');
			const successContrast = await measureEffectiveContrast(differenceValue);
			assert.ok(
				successContrast.ratio >= 4.5,
				`Expected zero rollforward difference (success) contrast >= 4.5:1 in ${theme} mode, got ${successContrast.ratio.toFixed(2)}:1 (${successContrast.color} on ${successContrast.effectiveBg})`
			);
		}
	} finally {
		await desktopContext.close();
	}

	// 2. Mobile coarse-pointer touch target checks (>= 44px height)
	const mobileContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	const mobilePage = await mobileContext.newPage();

	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate(
			async ({ pathname, componentProps }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, componentProps });
			},
			{
				pathname: '/__test/reconciliation-workspace',
				componentProps: workspaceProps
			}
		);

		// Add an outstanding statement line so all three discrepancy queue links render
		await mobilePage.getByRole('button', { name: 'Add line' }).click();
		for (const linkName of [
			'Record ledger activity',
			'Review, post, or match this feed item',
			'Review ledger activity'
		]) {
			const link = mobilePage.getByRole('link', { name: linkName });
			await link.waitFor({ state: 'visible' });
			const box = await link.boundingBox();
			assert.ok(box, `Expected bounding box for discrepancy link "${linkName}"`);
			assert.ok(
				Math.round(box.height) >= 44,
				`Expected discrepancy link "${linkName}" height >= 44px, got ${box.height}px`
			);
		}

		// Expand Balance-only manual review and switch to balance_only mode
		await mobilePage.getByText('Balance-only manual review').click();
		await mobilePage.getByLabel(/Balance-only, statement lines unverified/).check();

		const feedCheckboxLabel = mobilePage
			.locator('label', { hasText: 'Bike shop tubes and CO2 cartridges' })
			.first();
		await feedCheckboxLabel.waitFor({ state: 'visible' });
		const feedRowBox = await feedCheckboxLabel.boundingBox();
		assert.ok(feedRowBox, 'Expected bounding box for balance-only bank feed checkbox row');
		assert.ok(
			Math.round(feedRowBox.height) >= 44,
			`Expected balance-only bank feed checkbox row height >= 44px, got ${feedRowBox.height}px`
		);

		const ledgerCheckboxLabel = mobilePage
			.locator('label', { hasText: 'Ride hydration supplies and volunteer snacks' })
			.first();
		await ledgerCheckboxLabel.waitFor({ state: 'visible' });
		const ledgerRowBox = await ledgerCheckboxLabel.boundingBox();
		assert.ok(ledgerRowBox, 'Expected bounding box for balance-only ledger checkbox row');
		assert.ok(
			Math.round(ledgerRowBox.height) >= 44,
			`Expected balance-only ledger checkbox row height >= 44px, got ${ledgerRowBox.height}px`
		);
	} finally {
		await mobileContext.close();
	}
});

test('accounting inputs meet 44px coarse-pointer targets, bank metadata uses text-surface-700-300 with >=4.5:1 contrast, and journal remove buttons expose row-specific aria-labels', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const fixtureWithFeedItem = {
		...buildAccountingFixtureData(),
		year: 2026,
		budgets: [],
		feed_items: [
			{
				id: 'feed-item-mercury-1',
				provider: 'mercury',
				status: 'needs_review',
				transaction_date: '2026-04-02',
				description: 'Local Bike Shop tubes',
				amount_cents: -3200,
				account_id: 'acct-checking',
				raw: {
					counterpartyName: 'Local Bike Shop',
					method: 'ACH'
				},
				match_candidates: [
					{
						id: 'entry-match-1',
						entry_date: '2026-04-02',
						description: 'Tube restock',
						amount_cents: 3200,
						reason: 'Exact amount'
					}
				]
			}
		]
	};

	/**
	 * Measure rendered WCAG contrast ratio of an element's computed text color against its effective
	 * composited background color across ancestor containers.
	 * @param {import('playwright').Locator} locator
	 */
	async function measureEffectiveContrast(locator) {
		return locator.evaluate((el) => {
			for (const animation of el.getAnimations()) {
				animation.finish();
			}
			const canvas = document.createElement('canvas');
			canvas.width = 1;
			canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Failed to create 2D canvas context');

			/** @param {string} cssColor */
			const parseRgba = (cssColor) => {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = cssColor;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
				return [r, g, b, a / 255];
			};

			/** @type {Element[]} */
			const chain = [];
			/** @type {Element | null} */
			let cur = el;
			while (cur) {
				chain.push(cur);
				cur = cur.parentElement;
			}
			chain.reverse();

			const isDark = document.documentElement.classList.contains('dark');
			let bg = isDark ? [0, 0, 0] : [255, 255, 255];
			for (const node of chain) {
				const [r, g, b, a] = parseRgba(getComputedStyle(node).backgroundColor);
				if (a > 0) {
					bg = [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
				}
			}

			const style = getComputedStyle(el);
			const opacity = Number.parseFloat(style.opacity || '1');
			const [fr, fg, fb, fa] = parseRgba(style.color);
			const effectiveAlpha = fa * opacity;
			const fgRgb = [
				fr * effectiveAlpha + bg[0] * (1 - effectiveAlpha),
				fg * effectiveAlpha + bg[1] * (1 - effectiveAlpha),
				fb * effectiveAlpha + bg[2] * (1 - effectiveAlpha)
			];

			/** @param {number[]} rgb */
			const luminance = (rgb) => {
				const [r, g, b] = rgb.map((channel) => {
					const s = channel / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			};

			const fgLum = luminance(fgRgb);
			const bgLum = luminance(bg);
			const ratio = (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
			return {
				ratio,
				color: style.color,
				opacity: style.opacity,
				effectiveBg: `rgb(${Math.round(bg[0])}, ${Math.round(bg[1])}, ${Math.round(bg[2])})`
			};
		});
	}

	/**
	 * @param {import('playwright').Locator} locator
	 */
	async function getClassSet(locator) {
		const className = (await locator.getAttribute('class')) || '';
		return new Set(className.split(/\s+/).filter(Boolean));
	}

	// 1. Mobile coarse-pointer checks: all 8 inputs/selects declare coarse-pointer classes and render >= 44px tall
	const mobileContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	const mobilePage = await mobileContext.newPage();

	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureWithFeedItem
			}
		);

		const isCoarse = await mobilePage.evaluate(
			() => window.matchMedia('(pointer: coarse)').matches
		);
		assert.equal(isCoarse, true, 'Expected mobile touch context to match (pointer: coarse)');

		/**
		 * @param {string} label
		 * @param {import('playwright').Locator} locator
		 * @param {string[]} expectedClasses
		 */
		async function assertCoarseControl(label, locator, expectedClasses) {
			await locator.waitFor({ state: 'visible' });
			const classes = await getClassSet(locator);
			for (const cls of expectedClasses) {
				assert.ok(classes.has(cls), `${label} must include class ${cls}`);
			}
			const box = await locator.boundingBox();
			assert.ok(box, `Expected bounding box for ${label}`);
			assert.ok(
				Math.round(box.height) >= 44,
				`Expected ${label} height >= 44px on coarse pointer, got ${box.height}px`
			);
		}

		// Buckets tab: inline account name, code, and bucket select
		await mobilePage.getByRole('button', { name: 'Buckets', exact: true }).click();
		await assertCoarseControl(
			'inline account name input',
			mobilePage.locator('#account-name-acct-checking'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);
		await assertCoarseControl(
			'inline account code input',
			mobilePage.locator('#account-code-acct-checking'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);
		await assertCoarseControl(
			'inline account bucket select',
			mobilePage.locator('#account-bucket-acct-checking'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);

		// Budgets tab: fiscal year select
		await mobilePage.getByRole('button', { name: 'Budgets', exact: true }).click();
		await assertCoarseControl(
			'budget fiscal year select',
			mobilePage.locator('#accounting-budget-fiscal-year'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);

		// Reports tab: reporting period select and custom start/end date inputs
		await mobilePage.getByRole('button', { name: 'Reports', exact: true }).click();
		const reportingPeriodSelect = mobilePage.getByRole('combobox', { name: 'Reporting period' });
		await assertCoarseControl('reporting period select', reportingPeriodSelect, [
			'pointer-coarse:h-auto',
			'pointer-coarse:min-h-11'
		]);
		await reportingPeriodSelect.selectOption('custom');
		await assertCoarseControl(
			'custom report start date input',
			mobilePage.locator('#report-period-from'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);
		await assertCoarseControl(
			'custom report end date input',
			mobilePage.locator('#report-period-to'),
			['pointer-coarse:h-auto', 'pointer-coarse:min-h-11']
		);

		// Bank Feeds tab: match candidate select
		await mobilePage.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		await assertCoarseControl(
			'bank feed match candidate select',
			mobilePage.getByRole('combobox', { name: 'Existing transaction match' }),
			['pointer-coarse:min-h-11', 'pointer-coarse:py-2']
		);
	} finally {
		await mobileContext.close();
	}

	// 2. Desktop checks: compact desktop heights preserved, 5 bank metadata/heading elements use
	//    text-surface-700-300 with >= 4.5:1 contrast in dark & light modes, and journal remove buttons
	//    expose row-specific aria-labels while keeping title="Remove Line"
	const desktopContext = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		hasTouch: false
	});
	const desktopPage = await desktopContext.newPage();

	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureWithFeedItem
			}
		);

		// Compact desktop height preserved on fine pointer
		await desktopPage.getByRole('button', { name: 'Buckets', exact: true }).click();
		const desktopAccountNameBox = await desktopPage
			.locator('#account-name-acct-checking')
			.boundingBox();
		assert.ok(desktopAccountNameBox, 'Expected desktop account name bounding box');
		assert.ok(
			desktopAccountNameBox.height <= 38,
			`Expected compact desktop account name input (~36px), got ${desktopAccountNameBox.height}px`
		);

		// Bank Feeds tab with feed item: Connections headings + bank transaction metadata + Mercury detail label
		await desktopPage.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		await desktopPage.locator('button[aria-controls="bank-connections-content"]').click();

		const connectedAccountsHeading = desktopPage.locator('p', { hasText: /^Connected Accounts$/ });
		const importCsvHeading = desktopPage.locator('p', { hasText: /^Import CSV$/ });
		const bankTxMetadata = desktopPage.locator('span', { hasText: /·\s*mercury/i }).first();
		const mercuryDetailLabel = desktopPage.locator('span', { hasText: /^To\/From:$/ }).first();

		/** @type {Array<[string, import('playwright').Locator]>} */
		const populatedBankTargets = [
			['Connected Accounts heading', connectedAccountsHeading],
			['Import CSV heading', importCsvHeading],
			['bank transaction date and provider metadata', bankTxMetadata],
			['Mercury detail label', mercuryDetailLabel]
		];

		for (const [label, locator] of populatedBankTargets) {
			await locator.waitFor({ state: 'visible' });
			const classes = await getClassSet(locator);
			assert.ok(classes.has('text-surface-700-300'), `${label} must use text-surface-700-300`);
			for (const lowOpacity of ['opacity-40', 'opacity-50', 'opacity-60']) {
				assert.ok(!classes.has(lowOpacity), `${label} must not use ${lowOpacity}`);
			}
		}

		for (const theme of ['dark', 'light']) {
			await desktopPage.evaluate((mode) => {
				document.documentElement.classList.toggle('dark', mode === 'dark');
			}, theme);

			for (const [label, locator] of populatedBankTargets) {
				const contrast = await measureEffectiveContrast(locator);
				assert.ok(
					contrast.ratio >= 4.5,
					`Expected ${label} contrast >= 4.5:1 in ${theme} mode, got ${contrast.ratio.toFixed(2)}:1 (${contrast.color} on ${contrast.effectiveBg}, opacity=${contrast.opacity})`
				);
			}
		}

		// Advanced tab: journal row remove buttons
		await desktopPage.getByRole('button', { name: 'Advanced', exact: true }).click();
		for (const rowNumber of [1, 2]) {
			const removeBtn = desktopPage.getByRole('button', {
				name: `Remove journal line ${rowNumber}`,
				exact: true
			});
			await removeBtn.waitFor({ state: 'visible' });
			assert.equal(await removeBtn.getAttribute('aria-label'), `Remove journal line ${rowNumber}`);
			assert.equal(await removeBtn.getAttribute('title'), 'Remove Line');
			assert.equal(await removeBtn.isDisabled(), true);
			const hiddenGlyph = removeBtn.locator('span[aria-hidden="true"]');
			assert.equal(await hiddenGlyph.count(), 1);
			assert.equal((await hiddenGlyph.textContent())?.trim(), '×');
		}

		await desktopPage.getByRole('button', { name: '+ Add Line', exact: true }).click();
		const thirdRemoveBtn = desktopPage.getByRole('button', {
			name: 'Remove journal line 3',
			exact: true
		});
		await thirdRemoveBtn.waitFor({ state: 'visible' });
		assert.equal(await thirdRemoveBtn.getAttribute('title'), 'Remove Line');
		assert.equal(await thirdRemoveBtn.isDisabled(), false);
		assert.equal(
			await desktopPage.locator('button[title="Remove Line"]').count(),
			3,
			'All three journal remove buttons must keep title="Remove Line"'
		);

		// Empty bank-feed state instruction
		await desktopPage.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: buildAccountingFixtureData()
			}
		);
		await desktopPage.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		const emptyBankInstruction = desktopPage.locator('p', {
			hasText: 'No bank feeds need review.'
		});
		await emptyBankInstruction.waitFor({ state: 'visible' });
		const emptyClasses = await getClassSet(emptyBankInstruction);
		assert.ok(
			emptyClasses.has('text-surface-700-300'),
			'Empty bank-feed instruction must use text-surface-700-300'
		);
		assert.ok(
			!emptyClasses.has('opacity-60'),
			'Empty bank-feed instruction must not use opacity-60'
		);
		for (const theme of ['dark', 'light']) {
			await desktopPage.evaluate((mode) => {
				document.documentElement.classList.toggle('dark', mode === 'dark');
			}, theme);
			const contrast = await measureEffectiveContrast(emptyBankInstruction);
			assert.ok(
				contrast.ratio >= 4.5,
				`Expected empty bank-feed instruction contrast >= 4.5:1 in ${theme} mode, got ${contrast.ratio.toFixed(2)}:1 (${contrast.color} on ${contrast.effectiveBg}, opacity=${contrast.opacity})`
			);
		}
	} finally {
		await desktopContext.close();
	}
});

test('void, snapshot unpublish, and bank feed ignore confirm before submit and restore focus after refresh', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const fixtureData = {
		...buildAccountingFixtureData(),
		entries: [
			{
				id: 'entry-void-1',
				description: 'Emergency bike parts',
				entry_date: '2026-04-01',
				entry_type: 'expense',
				status: 'posted',
				source: 'manual',
				amount_cents: -4800,
				locked_at: null
			}
		],
		public_reports: [
			{
				id: 'snapshot-q1-2026',
				title: 'Q1 2026 Treasurer Summary',
				slug: 'q1-2026-treasurer-summary',
				report_period_start: '2026-01-01',
				report_period_end: '2026-03-31',
				published: true
			}
		],
		feed_items: [
			{
				id: 'feed-ignore-1',
				provider: 'mercury',
				status: 'needs_review',
				transaction_date: '2026-04-02',
				description: 'Local Bike Shop tubes',
				amount_cents: -3200,
				account_id: 'acct-checking'
			}
		]
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		await page.evaluate(
			async ({ pathname, data }) => {
				/** @type {any} */ (globalThis).__ACTION_SUBMISSIONS = [];
				/** @type {any} */ (globalThis).__ACTION_PHASES = [];
				/** @type {any} */ (globalThis).__REFRESH_ALL_HANDLER = null;
				/** @type {any} */ (globalThis).__ENHANCE_SUBMIT_HANDLER = async ({
					action,
					formData,
					submitter
				}) => {
					const record = {
						action,
						entryId: formData.get('entryId'),
						reportId: formData.get('reportId'),
						feedItemId: formData.get('feedItemId'),
						formNoValidate: Boolean(submitter?.formNoValidate)
					};
					/** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.push(record);
					/** @type {any} */ (globalThis).__REFRESH_ALL_HANDLER = async () => {
						/** @type {any} */ (globalThis).__ACTION_PHASES.push(`${action}:refresh`);
						if (action === '?/unpublishSnapshot') {
							await /** @type {any} */ (globalThis).__updateMountedRouteData((prev) => ({
								...prev,
								public_reports: (prev.public_reports || []).map((snapshot) =>
									snapshot.id === record.reportId ? { ...snapshot, published: false } : snapshot
								)
							}));
						} else if (action === '?/ignoreFeedItem') {
							await /** @type {any} */ (globalThis).__updateMountedRouteData((prev) => ({
								...prev,
								feed_items: (prev.feed_items || []).filter((item) => item.id !== record.feedItemId)
							}));
						} else if (action === '?/voidEntry') {
							await /** @type {any} */ (globalThis).__updateMountedRouteData((prev) => ({
								...prev,
								entries: (prev.entries || []).map((entry) =>
									entry.id === record.entryId ? { ...entry, status: 'void' } : entry
								)
							}));
						}
					};
					return {
						result: { type: 'success', status: 200, data: { accounting_success: true } },
						applyUpdate: async () => {
							/** @type {any} */ (globalThis).__ACTION_PHASES.push(`${action}:update`);
						}
					};
				};
				await /** @type {any} */ (globalThis).__mountRoute({ pathname, data });
			},
			{
				pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
				data: fixtureData
			}
		);

		const confirmDialog = page.locator('dialog.confirm-dialog[open]');

		// =========================================================================
		// 1. UNPUBLISH SNAPSHOT (Settings tab)
		// =========================================================================
		await page.getByRole('button', { name: 'Settings', exact: true }).click();
		const unpublishBtn = page
			.locator('#accounting-published-snapshots-card button[type="submit"]', {
				hasText: 'Unpublish'
			})
			.first();
		await unpublishBtn.waitFor({ state: 'visible' });

		// Initial click opens danger ConfirmDialog without submitting
		await unpublishBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			0,
			'Clicking Unpublish must not submit before confirmation'
		);

		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Cancel',
			null,
			{ timeout: 5_000 }
		);
		const unpublishDialogText = (await confirmDialog.textContent()) || '';
		assert.match(unpublishDialogText, /Unpublish snapshot\?/);
		assert.match(unpublishDialogText, /Q1 2026 Treasurer Summary/);
		assert.match(unpublishDialogText, /Jan 1, 2026 to Mar 31, 2026/);
		assert.match(unpublishDialogText, /no Republish button/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Unpublish dialog must use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-unpublish-snapshot.png' });
		}

		// Cancel closes dialog, sends 0 POSTs, restores focus to Unpublish button
		await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			0
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Unpublish',
			null,
			{ timeout: 5_000 }
		);

		// Escape closes dialog, sends 0 POSTs, restores focus to Unpublish button
		await unpublishBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			0
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Unpublish',
			null,
			{ timeout: 5_000 }
		);

		// Confirm submits ?/unpublishSnapshot, disables Unpublish button, moves focus to fallback card
		await unpublishBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Unpublish snapshot', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const afterUnpublish = await page.evaluate(
			() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS
		);
		assert.equal(afterUnpublish.length, 1);
		assert.equal(afterUnpublish[0].action, '?/unpublishSnapshot');
		assert.equal(afterUnpublish[0].reportId, 'snapshot-q1-2026');
		assert.deepEqual(await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_PHASES), [
			'?/unpublishSnapshot:update',
			'?/unpublishSnapshot:refresh'
		]);
		assert.equal(await unpublishBtn.isDisabled(), true);

		await page.waitForFunction(
			() => document.activeElement?.id === 'accounting-published-snapshots-card',
			null,
			{ timeout: 5_000 }
		);

		// =========================================================================
		// 2. IGNORE BANK FEED ITEM (Bank Feeds tab)
		// =========================================================================
		await page.getByRole('button', { name: 'Bank Feeds', exact: true }).click();
		const ignoreBtn = page
			.locator('#accounting-bank-review-queue button[formaction="?/ignoreFeedItem"]')
			.first();
		await ignoreBtn.waitFor({ state: 'visible' });

		// Verify Post remains the first submit button in the feed form (Enter triggers Post, not Ignore)
		const firstSubmitText = await page.evaluate(() => {
			const form = document.querySelector('#accounting-bank-review-queue form');
			const firstSubmit = form?.querySelector('button[type="submit"]');
			return firstSubmit?.textContent?.trim() || '';
		});
		assert.equal(firstSubmitText, 'Post', 'Post must remain the first submit button in feed form');

		// Initial click opens danger ConfirmDialog without submitting
		await ignoreBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			1,
			'Clicking Ignore must not submit before confirmation'
		);

		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Cancel',
			null,
			{ timeout: 5_000 }
		);
		const ignoreDialogText = (await confirmDialog.textContent()) || '';
		assert.match(ignoreDialogText, /Ignore bank feed item\?/);
		assert.match(ignoreDialogText, /Local Bike Shop tubes/);
		assert.match(ignoreDialogText, /-\$32\.00/);
		assert.match(ignoreDialogText, /Apr 2, 2026/);
		assert.match(ignoreDialogText, /cannot be restored/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Ignore dialog must use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-ignore-feed-item.png' });
		}

		// Cancel closes dialog, sends 0 new POSTs, restores focus to Ignore button
		await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			1
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Ignore',
			null,
			{ timeout: 5_000 }
		);

		// Escape closes dialog, sends 0 new POSTs, restores focus to Ignore button
		await ignoreBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS.length),
			1
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Ignore',
			null,
			{ timeout: 5_000 }
		);

		// Confirm submits ?/ignoreFeedItem with formnovalidate, unmounts row, moves focus to queue container
		await ignoreBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Ignore item', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const afterIgnore = await page.evaluate(
			() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS
		);
		assert.equal(afterIgnore.length, 2);
		assert.equal(afterIgnore[1].action, '?/ignoreFeedItem');
		assert.equal(afterIgnore[1].feedItemId, 'feed-ignore-1');
		assert.equal(afterIgnore[1].formNoValidate, true);
		assert.deepEqual(await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_PHASES), [
			'?/unpublishSnapshot:update',
			'?/unpublishSnapshot:refresh',
			'?/ignoreFeedItem:update',
			'?/ignoreFeedItem:refresh'
		]);
		assert.equal(await ignoreBtn.count(), 0, 'Ignored bank feed row should unmount');

		await page.waitForFunction(
			() => document.activeElement?.id === 'accounting-bank-review-queue',
			null,
			{ timeout: 5_000 }
		);

		// Confirm void updates the dashboard row during refresh, then moves focus to its card.
		await page.getByRole('button', { name: 'Overview', exact: true }).click();
		const voidBtn = page.getByRole('button', { name: /Void.*transaction Emergency bike parts/ });
		await voidBtn.waitFor({ state: 'visible' });
		await voidBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Void transaction', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const afterVoid = await page.evaluate(
			() => /** @type {any} */ (globalThis).__ACTION_SUBMISSIONS
		);
		assert.equal(afterVoid.length, 3);
		assert.equal(afterVoid[2].action, '?/voidEntry');
		assert.equal(afterVoid[2].entryId, 'entry-void-1');
		assert.equal(await voidBtn.count(), 0, 'Voided dashboard action should be removed');
		assert.deepEqual(await page.evaluate(() => /** @type {any} */ (globalThis).__ACTION_PHASES), [
			'?/unpublishSnapshot:update',
			'?/unpublishSnapshot:refresh',
			'?/ignoreFeedItem:update',
			'?/ignoreFeedItem:refresh',
			'?/voidEntry:update',
			'?/voidEntry:refresh'
		]);
		await page.waitForFunction(
			() => document.activeElement?.id === 'accounting-recent-activity-card',
			null,
			{ timeout: 5_000 }
		);
	} finally {
		await context.close();
	}
});
