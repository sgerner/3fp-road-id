import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

function buildMerchFixture() {
	return {
		isAdmin: true,
		tab: 'settings',
		section: 'printful',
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
		fulfillmentMethods: [
			{
				id: 'method-pickup-1',
				name: 'Phoenix Ride Pickup',
				method_type: 'pickup',
				base_fee_cents: 0,
				shipping_speed_label: '',
				rate_rule_mode: 'flat',
				requires_address: false,
				is_active: true,
				description: 'Pick up at the Saturday ride.',
				shipping_rules: []
			}
		],
		products: [
			{
				id: 'prod-jersey-1',
				name: 'Hi-Vis Cycling Jersey',
				description: 'Full-zip breathable advocacy jersey.',
				status: 'active',
				source_of_truth: 'local',
				default_partner: 'manual',
				variants: [
					{
						id: 'var-jersey-m',
						name: 'Medium / Lemon',
						price_cents: 6800,
						sku: '3FP-JRSY-M',
						partner_provider: 'manual',
						is_active: true,
						option_values: { size: 'M', color: 'Lemon' }
					}
				]
			}
		],
		orders: [],
		orderItemsByOrderId: new Map(),
		recoveredRefunds: {},
		refundIdempotencyKeys: {},
		printfulAccount: {
			connected_at: '2026-11-01T12:00:00Z',
			disconnected_at: null,
			last_refreshed_at: '2026-12-07T17:30:00Z',
			last_error: ''
		},
		printfulStores: [
			{ id: '101', name: '3 Feet Please Printful' },
			{ id: '202', name: '3 Feet Please Secondary' }
		]
	};
}

function buildVolunteerFixture() {
	return {
		event: {
			id: 'evt-spring-rodeo',
			slug: 'spring-bike-rodeo',
			title: 'Spring Bike Rodeo',
			status: 'published',
			event_start: '2026-05-16T14:00:00.000Z',
			event_end: '2026-05-16T23:00:00.000Z',
			timezone: 'America/Phoenix',
			location_name: 'Central Park Velodrome',
			location_address: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			summary: 'Corner marshals and registration desk.',
			contact_email: 'ops@3fp.org',
			contact_phone: '(602) 555-0100'
		},
		opportunities: [
			{
				id: 'opp-marshal',
				event_id: 'evt-spring-rodeo',
				title: 'Course Marshal',
				shifts: [
					{
						id: 'shift-morning',
						opportunity_id: 'opp-marshal',
						starts_at: '2026-05-16T15:00:00.000Z',
						ends_at: '2026-05-16T18:00:00.000Z',
						timezone: 'America/Phoenix',
						capacity: 12
					}
				]
			}
		],
		signups: [
			{
				id: 'signup-1',
				event_id: 'evt-spring-rodeo',
				volunteer_name: 'Elena Rostova',
				volunteer_email: 'elena@example.org',
				volunteer_phone: '(602) 555-0198',
				signed_up_at: '2026-05-01T12:00:00.000Z'
			}
		],
		signupShifts: [
			{
				id: 'asgn-1',
				signup_id: 'signup-1',
				shift_id: 'shift-morning',
				status: 'approved',
				revision: 1
			}
		],
		signupResponses: [],
		customQuestions: [],
		eventEmails: [
			{
				id: 'email-rem-1',
				event_id: 'evt-spring-rodeo',
				email_type: 'reminder',
				subject: 'Reminder: Spring Bike Rodeo',
				body: 'See you Saturday!',
				send_offset_minutes: 1440,
				require_confirmation: false,
				is_active: true,
				last_sent_at: null
			}
		],
		profiles: [],
		eventHosts: [],
		groupOwners: [],
		primaryHost: null,
		hostGroup: null,
		organizerEmail: 'ops@3fp.org',
		returnTo: '',
		user: { id: 'host-user-1', email: 'host@3fp.org' }
	};
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string; close: () => Promise<void> } | null} */
let sharedHarness = null;

/**
 * @param {import('node:test').TestContext} t
 */
async function getSharedBrowserOrSkip(t) {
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
		/** @type {string[]} */
		const candidates = [];
		const cacheDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			'/tmp/pw-browsers',
			join(homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
		];
		for (const baseDir of cacheDirs) {
			if (!baseDir || !existsSync(baseDir)) continue;
			for (const entry of readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find(
			(candidate) => Boolean(candidate) && existsSync(candidate)
		);
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const cacheDir = mkdtempSync(join(tmpdir(), 'manage-unsaved-guards-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__CURRENT_URL || globalThis.location?.href || 'https://3fp.org/merch/manage');
				},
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
			export function beforeNavigate(fn) {
				window.__BEFORE_NAVIGATE_HANDLERS = window.__BEFORE_NAVIGATE_HANDLERS || [];
				window.__BEFORE_NAVIGATE_HANDLERS.push(fn);
			}
			export function afterNavigate() {}
			export function onNavigate() {}
			export async function goto(url) {
				const target = String(url);
				window.__GOTO_CALLS = window.__GOTO_CALLS || [];
				window.__GOTO_CALLS.push(target);
				const resolvedUrl = new URL(target, 'https://3fp.org');
				const nav = {
					type: 'goto',
					delta: null,
					shallow: false,
					willUnload: false,
					from: { url: new URL(window.__CURRENT_URL || 'https://3fp.org/') },
					to: { url: resolvedUrl },
					cancel: () => {
						window.__RESUMED_GOTO_CANCELLED = true;
					}
				};
				for (const fn of window.__BEFORE_NAVIGATE_HANDLERS || []) {
					fn(nav);
				}
			}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(formElement, submit = () => {}) {
				async function handleSubmit(event) {
					event.preventDefault();
					const actionAttr =
						event.submitter?.getAttribute('formaction') ||
						formElement.getAttribute('action') ||
						window.location.href;
					const action = new URL(actionAttr, window.location.href);
					const formData = new FormData(formElement);
					const controller = new AbortController();
					let cancelled = false;
					const cancel = () => { cancelled = true; };
					const callback = await submit({
						action,
						cancel,
						controller,
						formData,
						formElement,
						submitter: event.submitter ?? null
					});
					if (cancelled) return;
					window.__FORM_SUBMISSIONS = window.__FORM_SUBMISSIONS || [];
					window.__FORM_SUBMISSIONS.push(action.search || action.pathname);
					if (window.__HOLD_NEXT_FORM_RESPONSE) {
						window.__HOLD_NEXT_FORM_RESPONSE = false;
						await new Promise((resolve) => {
							window.__RELEASE_FORM_RESPONSE = resolve;
						});
						window.__RELEASE_FORM_RESPONSE = null;
					}
					const result = window.__NEXT_FORM_RESULT || { type: 'success', status: 200, data: { success: true } };
					if (typeof callback === 'function') {
						await callback({
							action,
							formData,
							formElement,
							result,
							submitter: event.submitter ?? null,
							update: async () => {}
						});
					}
				}
				formElement.addEventListener('submit', handleSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', handleSubmit);
					}
				};
			}
		`,
		'virtual:manage-guards-harness': `
			import { mount, unmount } from 'svelte';
			import '/src/app.css';
			import MerchManagePage from '/src/routes/merch/manage/+page.svelte';
			import VolunteerManagePage from '/src/routes/volunteer/[slug]/manage/+page.svelte';

			let activeInstance = null;

			const origAdd = window.addEventListener.bind(window);
			const origRemove = window.removeEventListener.bind(window);
			window.__BEFORE_UNLOAD_LISTENERS = [];
			window.addEventListener = function(type, listener, options) {
				if (type === 'beforeunload') {
					window.__BEFORE_UNLOAD_LISTENERS.push(listener);
				}
				return origAdd(type, listener, options);
			};
			window.removeEventListener = function(type, listener, options) {
				if (type === 'beforeunload') {
					window.__BEFORE_UNLOAD_LISTENERS = window.__BEFORE_UNLOAD_LISTENERS.filter((l) => l !== listener);
				}
				return origRemove(type, listener, options);
			};

			window.__MOUNT_ROUTE = (routeKey, fixture) => {
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				window.__BEFORE_NAVIGATE_HANDLERS = [];
				window.__GOTO_CALLS = [];
				window.__FORM_SUBMISSIONS = [];
				window.__RESUMED_GOTO_CANCELLED = false;
				window.__CURRENT_URL = routeKey === 'merch'
					? 'https://3fp.org/merch/manage?tab=settings'
					: 'https://3fp.org/volunteer/spring-bike-rodeo/manage';
				const target = document.getElementById('app');
				target.innerHTML = '';
				const Component = routeKey === 'merch' ? MerchManagePage : VolunteerManagePage;
				activeInstance = mount(Component, {
					target,
					props: { data: fixture, form: null }
				});
			};

			window.__UNMOUNT_ROUTE = () => {
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
			};

			window.__TRIGGER_BEFORE_NAVIGATE = (targetPath) => {
				let cancelled = false;
				const nav = {
					type: 'link',
					delta: null,
					shallow: false,
					willUnload: false,
					from: { url: new URL(window.__CURRENT_URL || 'https://3fp.org/') },
					to: { url: new URL(targetPath, 'https://3fp.org') },
					cancel: () => {
						cancelled = true;
					}
				};
				for (const fn of window.__BEFORE_NAVIGATE_HANDLERS || []) {
					fn(nav);
				}
				return cancelled;
			};

			window.__DISPATCH_BEFORE_UNLOAD = () => {
				const event = new Event('beforeunload', { cancelable: true });
				window.dispatchEvent(event);
				return {
					defaultPrevented: event.defaultPrevented,
					listenerCount: window.__BEFORE_UNLOAD_LISTENERS.length
				};
			};
		`
	};

	const buildResult = await buildVite({
		configFile: false,
		root: ROOT_DIR,
		cacheDir,
		logLevel: 'silent',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'virtual-manage-guards-harness',
				enforce: 'pre',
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
				configFile: false,
				preprocess: vitePreprocess()
			})
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:manage-guards-harness',
				output: {
					format: 'es',
					entryFileNames: 'harness.js',
					assetFileNames: 'harness[extname]'
				}
			}
		}
	});

	const bundle = Array.isArray(buildResult) ? buildResult[0] : buildResult;
	const jsChunk = bundle.output.find((item) => item.type === 'chunk');
	const cssAsset = bundle.output.find(
		(item) => item.type === 'asset' && item.fileName.endsWith('.css')
	);
	assert.ok(jsChunk && jsChunk.type === 'chunk', 'Expected JS bundle chunk');
	const harnessJs = jsChunk.code;
	const harnessCss = cssAsset && cssAsset.type === 'asset' ? String(cssAsset.source) : '';

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		if (url.pathname === '/api/sms/preferences') {
			if (req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						preferences: {
							phone: '',
							admin_messages: false,
							volunteer_updates: false
						},
						consentText: 'I agree to receive organizer SMS updates.'
					})
				);
				return;
			}
			if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						preferences: {
							phone: '+16025550199',
							status: 'active',
							admin_messages: true,
							volunteer_updates: false
						},
						consentText: 'I agree to receive organizer SMS updates.'
					})
				);
				return;
			}
		}
		if (url.pathname.startsWith('/api/')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true, data: { id: 'saved-1' }, sentCount: 1 }));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/harness.css" />
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/harness.js"></script>
</body>
</html>`);
	});

	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(cacheDir, { recursive: true, force: true });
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

test('Playwright verifies Merch Manager dirty guards for accordions, tabs, Product Editor modal (close/backdrop/Escape), save reset, beforeNavigate, and beforeunload', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.evaluate((fixture) => {
			window.__MOUNT_ROUTE('merch', fixture);
		}, buildMerchFixture());

		// 1. Clean accordion collapse and clean tab switch do not prompt
		await page.locator('#settings-printful-toggle').click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		await page.locator('#settings-printful-toggle').click();
		assert.equal(await page.locator('#settings-printful-panel').isVisible(), true);

		// 2. Edit Printful settings -> collapse prompts -> cancel keeps edits -> save clears dirty -> collapse succeeds
		await page.locator('#printful_store_id').selectOption('202');
		await page.locator('#settings-printful-toggle').click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved Printful changes/i);

		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		assert.equal(await page.locator('#printful_store_id').inputValue(), '202');

		// Submit Printful save -> dirty clears -> clean collapse proceeds
		await page.getByRole('button', { name: 'Save Printful Store' }).click();
		await page.locator('#settings-printful-toggle').click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		assert.equal(await page.locator('#settings-printful-panel').count(), 0);

		// 3. Edit Sales Tax -> tab switch prompts -> confirm discards and switches to Catalog
		await page.getByRole('button', { name: /02 Sales Tax Settings/i }).click();
		await page.locator('#tax_notes').fill('AZ local sales tax note');
		await page.getByRole('button', { name: /^Catalog/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved changes/i);
		await confirmDialog.getByRole('button', { name: 'Discard changes' }).click();
		assert.equal(await page.locator('#catalog-product-search').isVisible(), true);

		// 4. Edit Catalog New Product -> beforeunload warns -> tab switch prompts -> cancel keeps value
		await page.locator('#create-product-toggle').click();
		await page.locator('#new_product_name').fill('Reflective Musette Bag');
		const unloadDirty = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(unloadDirty.defaultPrevented, true);
		assert.equal(unloadDirty.listenerCount, 1);

		await page.getByRole('button', { name: /^Orders/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
		assert.equal(await page.locator('#new_product_name').inputValue(), 'Reflective Musette Bag');

		// Confirm discarding New Product draft by switching to Orders then back to Catalog
		await page.getByRole('button', { name: /^Orders/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Discard changes' }).click();
		await page.getByRole('button', { name: /^Catalog/i }).click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);

		// 5. Open Product Editor modal -> edit product -> test Close button, Escape, backdrop click, and beforeNavigate
		await page.locator('button[data-catalog-edit-product="prod-jersey-1"]').click();
		const productDialog = page.locator('dialog[open]:not(.confirm-dialog)');
		await productDialog.waitFor({ state: 'visible' });

		// Clean Escape closes modal without prompt
		await page.keyboard.press('Escape');
		assert.equal(await page.locator('dialog[open]').count(), 0);

		// Reopen, edit product name
		await page.locator('button[data-catalog-edit-product="prod-jersey-1"]').click();
		await productDialog.waitFor({ state: 'visible' });
		await page.locator('#modal-product-name-prod-jersey-1').fill('Hi-Vis Cycling Jersey v2');

		// Close button triggers ConfirmDialog; Keep editing keeps modal + edits intact
		await page.locator('[data-product-modal-close]').click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved product changes/i);
		if (process.env.CAPTURE_GUARD_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/merch-discard-dialog.png', fullPage: false });
		}
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
		assert.equal(await productDialog.isVisible(), true);
		assert.equal(
			await page.locator('#modal-product-name-prod-jersey-1').inputValue(),
			'Hi-Vis Cycling Jersey v2'
		);

		// Escape triggers ConfirmDialog; Escape again dismisses ConfirmDialog only
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		assert.equal(await productDialog.isVisible(), true);

		// Backdrop click on product dialog triggers ConfirmDialog
		await page.mouse.click(4, 4);
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Discard changes' }).click();
		assert.equal(await page.locator('dialog[open]').count(), 0);

		// 6. Client navigation (beforeNavigate) while dirty -> UnsavedNavigationDialog -> Leave page resumes goto
		await page.locator('button[data-catalog-edit-product="prod-jersey-1"]').click();
		await productDialog.waitFor({ state: 'visible' });
		await page.locator('#modal-variant-price-var-jersey-m').fill('72.00');
		const navCancelled = await page.evaluate(() => window.__TRIGGER_BEFORE_NAVIGATE('/merch'));
		assert.equal(navCancelled, true);
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Leave without saving/i);
		await confirmDialog.getByRole('button', { name: 'Leave page' }).click();
		const gotoCalls = await page.evaluate(() => window.__GOTO_CALLS);
		assert.deepEqual(gotoCalls, ['/merch']);

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => window.__UNMOUNT_ROUTE());
		const afterUnmount = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(afterUnmount.listenerCount, 0);
	} finally {
		await context.close();
	}
});

test('Playwright verifies Volunteer Event Management dirty guards for immediate broadcast, organizer SMS, scheduled email auto-save, section switch, beforeNavigate, and single beforeunload', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.evaluate((fixture) => {
			window.__MOUNT_ROUTE('volunteer', fixture);
		}, buildVolunteerFixture());

		// 1. Clean section switch to Communications and back proceeds without prompt
		await page.getByRole('button', { name: /^Communications$/i }).click();
		await page.locator('#section-communications').waitFor({ state: 'visible' });
		await page.getByRole('button', { name: /^Hosts$/i }).click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		await page.getByRole('button', { name: /^Communications$/i }).click();
		await page.locator('#section-communications').waitFor({ state: 'visible' });

		// Verify unified single beforeunload listener (CommunicationsStep does not register a duplicate)
		const cleanUnload = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(cleanUnload.listenerCount, 1);
		assert.equal(cleanUnload.defaultPrevented, false);

		// 2. Typing an immediate broadcast subject triggers section switch, beforeNavigate, and beforeunload guards
		const immediateSubject = page.locator('#immediate-email-subject');
		await immediateSubject.fill('Weather update for Saturday');
		const dirtyUnload = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(dirtyUnload.listenerCount, 1);
		assert.equal(dirtyUnload.defaultPrevented, true);

		await page.getByRole('button', { name: /^Volunteers$/i }).click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved communications/i);
		if (process.env.CAPTURE_GUARD_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/volunteer-discard-dialog.png', fullPage: false });
		}
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
		assert.equal(await page.locator('#section-communications').isVisible(), true);
		assert.equal(await immediateSubject.inputValue(), 'Weather update for Saturday');

		// beforeNavigate while dirty opens UnsavedNavigationDialog; Stay on page keeps edits
		const navBlocked = await page.evaluate(() => window.__TRIGGER_BEFORE_NAVIGATE('/volunteer'));
		assert.equal(navBlocked, true);
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Leave without saving/i);
		await confirmDialog.getByRole('button', { name: 'Stay on page' }).click();
		assert.equal(await immediateSubject.inputValue(), 'Weather update for Saturday');

		// Confirming section switch discards draft and switches to Volunteers
		await page.getByRole('button', { name: /^Volunteers$/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Discard changes' }).click();
		await page.locator('#section-volunteers').waitFor({ state: 'visible' });

		// 3. Return to Communications, edit organizer SMS fields -> switching section prompts -> saving SMS clears dirty
		await page.getByRole('button', { name: /^Communications$/i }).click();
		await page.locator('#section-communications').waitFor({ state: 'visible' });

		const smsCheckbox = page.locator('#section-communications input[type="checkbox"]').first();
		await smsCheckbox.check();
		await page.getByRole('button', { name: /^Hosts$/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
		assert.equal(await smsCheckbox.isChecked(), true);

		// Fill phone + consent and save SMS preferences -> dirty state clears
		const smsPhoneInput = page.locator('#section-communications input[type="tel"]').first();
		await smsPhoneInput.fill('6025550199');
		const smsCheckboxes = page.locator('#section-communications input[type="checkbox"]');
		const smsCheckboxCount = await smsCheckboxes.count();
		// Check consent checkbox (second checkbox in SMS section)
		if (smsCheckboxCount >= 2) {
			await smsCheckboxes.nth(1).check();
		}
		await page.getByRole('button', { name: /Enable admin texts/i }).click();
		await page.getByText(/Organizer text messages are enabled/i).waitFor({ state: 'visible' });

		// Now switching to Hosts proceeds without prompting
		await page.getByRole('button', { name: /^Hosts$/i }).click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		await page.locator('#section-hosts').waitFor({ state: 'visible' });

		// 4. Scheduled email auto-save edits do NOT trigger false dirty warnings
		await page.getByRole('button', { name: /^Communications$/i }).click();
		await page.locator('#section-communications').waitFor({ state: 'visible' });
		const scheduledBody = page.locator('#email-body-email-rem-1');
		await scheduledBody.fill('Updated auto-saved scheduled reminder body');
		await page.getByRole('button', { name: /^Volunteers$/i }).click();
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 0);
		await page.locator('#section-volunteers').waitFor({ state: 'visible' });

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => window.__UNMOUNT_ROUTE());
		const afterUnmount = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(afterUnmount.listenerCount, 0);
	} finally {
		await context.close();
	}
});

test('Playwright keeps unrelated Merch drafts guarded while another form save is pending', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	const confirmDialog = page.locator('dialog.confirm-dialog[open]');

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.evaluate((fixture) => {
			window.__MOUNT_ROUTE('merch', fixture);
		}, buildMerchFixture());

		// A tax save in flight must not bypass prompts for dirty Printful settings.
		await page.getByRole('button', { name: /02 Sales Tax Settings/i }).click();
		await page.locator('#tax_notes').fill('AZ local sales tax note');
		await page.evaluate(() => {
			window.__HOLD_NEXT_FORM_RESPONSE = true;
		});
		await page.getByRole('button', { name: 'Save Tax Settings' }).click();
		await page.waitForFunction(() => typeof window.__RELEASE_FORM_RESPONSE === 'function');

		await page.locator('#printful_store_id').selectOption('202');
		await page.locator('#settings-printful-toggle').click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved Printful changes/i);
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();

		await page.getByRole('button', { name: /^Catalog/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved changes/i);
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();

		// Let the relevant tax save finish, then start a Printful save and guard an unrelated modal draft.
		await page.evaluate(() => window.__RELEASE_FORM_RESPONSE?.());
		await page.waitForFunction(() => window.__RELEASE_FORM_RESPONSE === null);
		await page.evaluate(() => {
			window.__HOLD_NEXT_FORM_RESPONSE = true;
		});
		await page.getByRole('button', { name: 'Save Printful Store' }).click();
		await page.waitForFunction(() => typeof window.__RELEASE_FORM_RESPONSE === 'function');

		await page.getByRole('button', { name: /^Catalog/i }).click();
		assert.equal(await page.locator('#catalog-product-search').isVisible(), true);
		await page.locator('button[data-catalog-edit-product="prod-jersey-1"]').click();
		const productDialog = page.locator('dialog[open]:not(.confirm-dialog)');
		await productDialog.waitFor({ state: 'visible' });
		await page
			.locator('#modal-product-name-prod-jersey-1')
			.fill('Jersey draft while Printful saves');

		await page.locator('[data-product-modal-close]').click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved product changes/i);
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();

		const unload = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(unload.defaultPrevented, true);
		const navCancelled = await page.evaluate(() => window.__TRIGGER_BEFORE_NAVIGATE('/merch'));
		assert.equal(navCancelled, true);
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Leave without saving/i);
		await confirmDialog.getByRole('button', { name: 'Stay on page' }).click();
	} finally {
		await page.evaluate(() => window.__RELEASE_FORM_RESPONSE?.());
		await context.close();
	}
});

test('Playwright keeps the immediate email draft guarded while organizer SMS preferences are saving', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	/** @type {(() => void) | null} */
	let releaseSmsSave = null;

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.evaluate((fixture) => {
			window.__MOUNT_ROUTE('volunteer', fixture);
		}, buildVolunteerFixture());
		await page.getByRole('button', { name: /^Communications$/i }).click();
		await page.locator('#section-communications').waitFor({ state: 'visible' });

		await page.route('**/api/sms/preferences*', async (route) => {
			if (route.request().method() === 'PUT') {
				await new Promise((resolve) => {
					releaseSmsSave = resolve;
				});
			}
			await route.continue();
		});

		const smsCheckboxes = page.locator('#section-communications input[type="checkbox"]');
		await smsCheckboxes.first().check();
		await page.locator('#section-communications input[type="tel"]').first().fill('6025550199');
		if ((await smsCheckboxes.count()) >= 2) await smsCheckboxes.nth(1).check();
		const smsSaveRequest = page.waitForRequest(
			(request) => request.url().includes('/api/sms/preferences') && request.method() === 'PUT',
			{ timeout: 10_000 }
		);
		await page.getByRole('button', { name: /Enable admin texts/i }).click();
		await smsSaveRequest;
		assert.equal(typeof releaseSmsSave, 'function');

		await page.locator('#immediate-email-subject').fill('Draft during SMS save');
		await page.getByRole('button', { name: /^Volunteers$/i }).click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved communications/i);
		await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();

		const unload = await page.evaluate(() => window.__DISPATCH_BEFORE_UNLOAD());
		assert.equal(unload.listenerCount, 1);
		assert.equal(unload.defaultPrevented, true);

		releaseSmsSave?.();
		await page.getByText(/Organizer text messages are enabled/i).waitFor({ state: 'visible' });
		await page.getByRole('button', { name: /^Volunteers$/i }).click();
		await confirmDialog.waitFor({ state: 'visible' });
		assert.match(await confirmDialog.textContent(), /Discard unsaved communications/i);
		await confirmDialog.getByRole('button', { name: 'Discard changes' }).click();
		await page.locator('#section-volunteers').waitFor({ state: 'visible' });
	} finally {
		releaseSmsSave?.();
		await context.close();
	}
});
