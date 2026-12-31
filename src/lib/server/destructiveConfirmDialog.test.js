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

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'destructive-confirm-dialog-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			import { createSubscriber } from 'svelte/reactivity';
			let routeListeners = new Set();
			const subscribeRoute = createSubscriber((update) => {
				routeListeners.add(update);
				return () => routeListeners.delete(update);
			});
			globalThis.__notifyRouteChange = () => {
				for (const fn of routeListeners) fn();
			};
			export const page = {
				get url() {
					subscribeRoute();
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
				},
				get data() {
					subscribeRoute();
					return globalThis.__PAGE_DATA || {};
				},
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
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
				globalThis.__notifyRouteChange?.();
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
				globalThis.__notifyRouteChange?.();
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'virtual:destructive-confirm-harness.svelte.js': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			import HostOrganizationSelector from '/src/lib/components/groups/HostOrganizationSelector.svelte';
			import ProfilePage from '/src/routes/profile/+page.svelte';

			let activeInstance = null;
			let reactiveProps = null;

			globalThis.__DELETE_LOG = [];
			globalThis.__DEFER_NEXT_DELETE = false;
			globalThis.__RESOLVE_DEFERRED_DELETE = null;
			globalThis.__NEXT_DELETE_ERROR = '';
			globalThis.__POST_LOG = [];
			globalThis.__DEFER_NEXT_POST = false;
			globalThis.__RESOLVE_DEFERRED_POST = null;
			globalThis.__NEXT_POST_ERROR = '';
			globalThis.__NEXT_POST_DATA = null;

			const originalFetch = window.fetch.bind(window);
			window.fetch = async (input, init = {}) => {
				const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
				const method = String(init?.method || 'GET').toUpperCase();
				if (method === 'DELETE') {
					let parsedBody = null;
					if (typeof init?.body === 'string' && init.body) {
						try {
							parsedBody = JSON.parse(init.body);
						} catch {
							parsedBody = init.body;
						}
					}
					globalThis.__DELETE_LOG.push({ url, method, body: parsedBody });
					if (globalThis.__DEFER_NEXT_DELETE) {
						globalThis.__DEFER_NEXT_DELETE = false;
						await new Promise((resolve) => {
							globalThis.__RESOLVE_DEFERRED_DELETE = resolve;
						});
					}
					if (globalThis.__NEXT_DELETE_ERROR) {
						const errMsg = globalThis.__NEXT_DELETE_ERROR;
						globalThis.__NEXT_DELETE_ERROR = '';
						return new Response(JSON.stringify({ error: errMsg }), {
							status: 500,
							headers: { 'content-type': 'application/json' }
						});
					}
					return new Response(JSON.stringify({ ok: true, profile: { avatar_url: null } }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				if (method === 'POST') {
					let parsedBody = null;
					if (typeof init?.body === 'string' && init.body) {
						try {
							parsedBody = JSON.parse(init.body);
						} catch {
							parsedBody = init.body;
						}
					}
					globalThis.__POST_LOG.push({ url, method, body: parsedBody });
					if (globalThis.__DEFER_NEXT_POST) {
						globalThis.__DEFER_NEXT_POST = false;
						await new Promise((resolve) => {
							globalThis.__RESOLVE_DEFERRED_POST = resolve;
						});
					}
					if (globalThis.__NEXT_POST_ERROR) {
						const errMsg = globalThis.__NEXT_POST_ERROR;
						globalThis.__NEXT_POST_ERROR = '';
						return new Response(JSON.stringify({ error: errMsg }), {
							status: 500,
							headers: { 'content-type': 'application/json' }
						});
					}
					const responseData = globalThis.__NEXT_POST_DATA ?? { sent: 0 };
					globalThis.__NEXT_POST_DATA = null;
					return new Response(JSON.stringify({ ok: true, data: responseData }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				if (url.startsWith('/api/')) {
					return new Response(JSON.stringify({ ok: true, data: [] }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				return originalFetch(input, init);
			};

			async function resetTarget(pathname) {
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				globalThis.__DELETE_LOG = [];
				globalThis.__DEFER_NEXT_DELETE = false;
				globalThis.__RESOLVE_DEFERRED_DELETE = null;
				globalThis.__NEXT_DELETE_ERROR = '';
				globalThis.__POST_LOG = [];
				globalThis.__DEFER_NEXT_POST = false;
				globalThis.__RESOLVE_DEFERRED_POST = null;
				globalThis.__NEXT_POST_ERROR = '';
				globalThis.__NEXT_POST_DATA = null;
				window.history.replaceState({}, '', pathname);
				globalThis.__ROUTE_HREF = window.location.href;
				globalThis.__notifyRouteChange?.();
				const appTarget = document.getElementById('app');
				appTarget.innerHTML = '';
				return appTarget;
			}

			async function settle() {
				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			}

			globalThis.__mountRideEditor = async (props) => {
				const appTarget = await resetTarget('/ride/ride-1/manage');
				const nextProps = $state({ ...props });
				reactiveProps = nextProps;
				flushSync(() => {
					activeInstance = mount(RideEditor, {
						target: appTarget,
						props: nextProps
					});
				});
				await settle();
			};

			globalThis.__mountHostSelector = async (props) => {
				const appTarget = await resetTarget('/ride/ride-1/manage');
				const wrapper = document.createElement('div');
				wrapper.className = 'mx-auto max-w-2xl p-8';
				appTarget.appendChild(wrapper);
				const nextProps = $state({
					...props,
					onActiveSponsorshipRequestChange: (next) => {
						nextProps.activeSponsorshipRequest = next;
					}
				});
				reactiveProps = nextProps;
				flushSync(() => {
					activeInstance = mount(HostOrganizationSelector, {
						target: wrapper,
						props: nextProps
					});
				});
				await settle();
			};

			globalThis.__mountProfilePage = async (data) => {
				const appTarget = await resetTarget('/profile');
				globalThis.__PAGE_DATA = data;
				const nextProps = $state({ data });
				reactiveProps = nextProps;
				flushSync(() => {
					activeInstance = mount(ProfilePage, {
						target: appTarget,
						props: nextProps
					});
				});
				await settle();
			};

			window.__DESTRUCTIVE_CONFIRM_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'destructive-confirm-virtuals',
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
			rollupOptions: {
				input: 'virtual:destructive-confirm-harness.svelte.js',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}

	const appHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/__harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/__harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		async close() {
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

/**
 * @param {import('playwright').Page} page
 */
async function getDeleteLog(page) {
	return page.evaluate(
		() =>
			/** @type {Array<{ url: string; method: string; body: any }>} */ (
				Reflect.get(globalThis, '__DELETE_LOG')
			)
	);
}

/**
 * @param {import('playwright').Page} page
 */
async function getPostLog(page) {
	return page.evaluate(
		() =>
			/** @type {Array<{ url: string; method: string; body: any }>} */ (
				Reflect.get(globalThis, '__POST_LOG')
			)
	);
}

/**
 * @param {import('playwright').Page} page
 * @param {string} expectedText
 * @param {string} label
 */
async function assertFocusedButtonText(page, expectedText, label) {
	await page.waitForFunction(
		(text) => document.activeElement?.textContent?.trim() === text,
		expectedText,
		{ timeout: 5_000 }
	);
	const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
	assert.equal(focusedText, expectedText, `${label}: expected focus on "${expectedText}"`);
}

test('Ride co-host removal, sponsorship cancellation, and profile photo removal gate behind ConfirmDialog with unique co-host labels, busy guards, and surviving focus restoration', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__DESTRUCTIVE_CONFIRM_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		const confirmDialog = page.locator('dialog.confirm-dialog[open]');

		// =========================================================================
		// 1. RIDE CO-HOST REMOVAL (RideEditor.svelte)
		// =========================================================================
		await page.evaluate(async () => {
			const mountRideEditor = Reflect.get(globalThis, '__mountRideEditor');
			await mountRideEditor({
				pageTitle: 'Manage Saturday Morning Ride',
				manageMode: true,
				currentUser: { id: 'owner-1', email: 'owner@example.com' },
				currentProfile: { full_name: 'Ride Owner', email: 'owner@example.com' },
				initialRide: {
					activity: {
						id: 'ride-1',
						title: 'Saturday Morning Ride',
						slug: 'saturday-morning-ride',
						status: 'published',
						timezone: 'America/Phoenix',
						host_user_id: 'owner-1',
						starts_at: '2026-12-28T15:00:00Z',
						ends_at: '2026-12-28T17:00:00Z',
						start_location_name: 'Tempe Town Lake',
						contact_email: 'owner@example.com'
					},
					rideDetails: {
						participant_visibility: 'public',
						is_no_drop: true,
						image_urls: []
					},
					hosts: [
						{
							userId: 'cohost-1',
							profile: { fullName: 'Alice Rider', email: 'alice@example.com' }
						},
						{
							userId: 'cohost-2',
							profile: { fullName: '', email: 'bob@example.com' }
						}
					],
					occurrences: [],
					emailTemplates: [],
					exclusions: [],
					difficultyLevels: [],
					ridingDisciplines: []
				}
			});
		});

		await page
			.locator('[aria-label="Ride management sections"] button', {
				hasText: 'Hosts and Participants'
			})
			.click();

		// Verify unique accessible names on each co-host Remove button (using sr-only text, not aria-label)
		const removeAliceBtn = page.getByRole('button', { name: 'Remove Alice Rider', exact: true });
		const removeBobBtn = page.getByRole('button', { name: 'Remove bob@example.com', exact: true });
		await removeAliceBtn.waitFor();
		await removeBobBtn.waitFor();
		assert.equal(await removeAliceBtn.count(), 1, 'Alice Remove button should have unique label');
		assert.equal(
			await removeBobBtn.count(),
			1,
			'Bob Remove button should fall back to email label'
		);
		assert.equal(
			await removeAliceBtn.getAttribute('aria-label'),
			null,
			'Co-host Remove button should not override visible text with aria-label'
		);

		// Initial click opens danger ConfirmDialog without sending DELETE
		await removeAliceBtn.click();
		await confirmDialog.waitFor();
		assert.equal((await getDeleteLog(page)).length, 0, 'Co-host Remove must not DELETE on click');
		await assertFocusedButtonText(page, 'Cancel', 'ride co-host remove');

		const hostDialogText = (await confirmDialog.textContent()) || '';
		assert.match(hostDialogText, /Remove ride co-host\?/);
		assert.match(hostDialogText, /Alice Rider/);
		assert.match(hostDialogText, /alice@example\.com/);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Co-host remove dialog should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-ride-cohost-remove.png' });
		}

		// Dismiss via Cancel -> zero DELETE calls, focus restored to Alice Remove button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.replace(/\s+/g, ' ').trim()),
			'Remove Alice Rider',
			'Cancel should restore focus to the co-host Remove button'
		);

		// Dismiss via Escape -> zero DELETE calls
		await removeAliceBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);

		// Dismiss via close icon -> zero DELETE calls
		await removeAliceBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);

		// Dismiss via backdrop -> zero DELETE calls
		await removeAliceBtn.click();
		await confirmDialog.waitFor();
		await page.mouse.click(8, 8);
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);

		// Confirm with deferred DELETE -> verify busy guard blocks Escape/backdrop and focus moves to #ride-cohost-email
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_DELETE', true);
		});
		await removeAliceBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Remove co-host' }).click();

		const hostBusyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await hostBusyBtn.waitFor();
		assert.equal(await hostBusyBtn.isDisabled(), true);
		assert.match((await hostBusyBtn.textContent()) || '', /Removing co-host…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);

		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(await confirmDialog.count(), 1, 'Dialog must stay open while DELETE is in flight');

		await page.evaluate(() => {
			const resolveDelete = Reflect.get(globalThis, '__RESOLVE_DEFERRED_DELETE');
			resolveDelete?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const hostDeleteLog = await getDeleteLog(page);
		assert.equal(hostDeleteLog.length, 1);
		assert.equal(hostDeleteLog[0].url, '/api/rides/ride-1/hosts');
		assert.deepEqual(hostDeleteLog[0].body, { userId: 'cohost-1' });
		assert.equal(await removeAliceBtn.count(), 0, 'Removed co-host row should unmount');

		await page.waitForFunction(() => document.activeElement?.id === 'ride-cohost-email', null, {
			timeout: 5_000
		});
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'ride-cohost-email',
			'Focus should move to #ride-cohost-email after co-host row unmounts'
		);

		// =========================================================================
		// 2. PENDING SPONSORSHIP CANCELLATION (HostOrganizationSelector.svelte)
		// =========================================================================
		await page.evaluate(async () => {
			const mountHostSelector = Reflect.get(globalThis, '__mountHostSelector');
			await mountHostSelector({
				inputId: 'host-organization-search',
				hostGroups: [
					{
						id: 'group-1',
						name: 'Desert Spokes Cycling Club',
						city: 'Tempe',
						state: 'AZ',
						isClaimed: true,
						canManage: false
					}
				],
				activeSponsorshipRequest: {
					id: 'req-42',
					groupId: 'group-1',
					groupName: 'Desert Spokes Cycling Club',
					status: 'pending'
				}
			});
		});

		const cancelReqBtn = page.locator('.host-org-selector button', { hasText: 'Cancel request' });
		await cancelReqBtn.waitFor();
		await cancelReqBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getDeleteLog(page)).length,
			0,
			'Cancel request must not send DELETE on initial click'
		);
		await assertFocusedButtonText(page, 'Keep request', 'sponsorship cancel');

		const sponsorshipDialogText = (await confirmDialog.textContent()) || '';
		assert.match(sponsorshipDialogText, /Cancel sponsorship request\?/);
		assert.match(sponsorshipDialogText, /Desert Spokes Cycling Club/);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Sponsorship cancel dialog should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-sponsorship-cancel.png' });
		}

		// Dismiss via Keep request -> zero DELETE calls, focus returns to Cancel request button
		await confirmDialog.locator('button', { hasText: 'Keep request' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Cancel request',
			'Dismissal should restore focus to Cancel request button'
		);

		// Dismiss via Escape -> zero DELETE calls
		await cancelReqBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);

		// Confirm with deferred DELETE -> busy guard + focus restored to #host-organization-search
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_DELETE', true);
		});
		await cancelReqBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Cancel request' }).click();

		const sponsorshipBusyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await sponsorshipBusyBtn.waitFor();
		assert.equal(await sponsorshipBusyBtn.isDisabled(), true);
		assert.match((await sponsorshipBusyBtn.textContent()) || '', /Cancelling…/);
		assert.equal(
			await confirmDialog.locator('button', { hasText: 'Keep request' }).isDisabled(),
			true
		);

		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'Sponsorship cancel dialog must stay open while DELETE is in flight'
		);

		await page.evaluate(() => {
			const resolveDelete = Reflect.get(globalThis, '__RESOLVE_DEFERRED_DELETE');
			resolveDelete?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const sponsorshipDeleteLog = await getDeleteLog(page);
		assert.equal(sponsorshipDeleteLog.length, 1);
		assert.equal(sponsorshipDeleteLog[0].url, '/api/event-sponsorship-requests');
		assert.deepEqual(sponsorshipDeleteLog[0].body, { requestId: 'req-42' });
		assert.equal(await cancelReqBtn.count(), 0, 'Cancel request button should unmount');

		await page.waitForFunction(
			() => document.activeElement?.id === 'host-organization-search',
			null,
			{ timeout: 5_000 }
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'host-organization-search',
			'Focus should move to host organization search input after pending request unmounts'
		);

		// =========================================================================
		// 3. PROFILE PHOTO REMOVAL (src/routes/profile/+page.svelte)
		// =========================================================================
		await page.evaluate(async () => {
			const mountProfilePage = Reflect.get(globalThis, '__mountProfilePage');
			await mountProfilePage({
				currentUser: { id: 'user-1', email: 'rider@example.com' },
				profile: {
					user_id: 'user-1',
					full_name: 'Jordan Cyclist',
					email: 'rider@example.com',
					avatar_url:
						'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2280%22 height=%2280%22%3E%3Crect width=%2280%22 height=%2280%22 fill=%22%23f59e0b%22/%3E%3C/svg%3E'
				},
				roadIdProfile: null,
				context: { location: 'Phoenix, AZ', interests: [], recommendation_focus: [] },
				emergencyContacts: [],
				linkedCodes: [],
				claimedCodes: [],
				recommendationOptions: [],
				interestSuggestions: [],
				smsPreferences: { phone: '', enabled: false }
			});
		});

		const removePhotoBtn = page.locator('.roadid-screen-workspace button', {
			hasText: 'Remove photo'
		});
		await removePhotoBtn.waitFor();
		await removePhotoBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getDeleteLog(page)).length,
			0,
			'Remove photo must not send DELETE on initial click'
		);
		await assertFocusedButtonText(page, 'Cancel', 'profile photo remove');

		const avatarDialogText = (await confirmDialog.textContent()) || '';
		assert.match(avatarDialogText, /Remove profile photo\?/);
		assert.match(avatarDialogText, /immediately across 3 Feet Please/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Remove photo dialog should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-profile-avatar-remove.png' });
		}

		// Dismiss via Cancel -> zero DELETE calls, focus returns to Remove photo button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Remove photo',
			'Cancel should restore focus to Remove photo button'
		);

		// Dismiss via Escape -> zero DELETE calls
		await removePhotoBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getDeleteLog(page)).length, 0);

		// Confirm with deferred DELETE -> busy guard + focus restored to Upload photo button
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_DELETE', true);
		});
		await removePhotoBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Remove photo' }).click();

		const avatarBusyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await avatarBusyBtn.waitFor();
		assert.equal(await avatarBusyBtn.isDisabled(), true);
		assert.match((await avatarBusyBtn.textContent()) || '', /Removing…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);

		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'Remove photo dialog must stay open while DELETE is in flight'
		);

		await page.evaluate(() => {
			const resolveDelete = Reflect.get(globalThis, '__RESOLVE_DEFERRED_DELETE');
			resolveDelete?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const avatarDeleteLog = await getDeleteLog(page);
		assert.equal(avatarDeleteLog.length, 1);
		assert.equal(avatarDeleteLog[0].url, '/api/profile/avatar');
		assert.equal(await removePhotoBtn.count(), 0, 'Remove photo button should unmount');

		await assertFocusedButtonText(page, 'Upload photo', 'profile photo remove surviving focus');

		// =========================================================================
		// 4. PARTICIPANT EMAIL BROADCAST (RideEditor.svelte)
		// =========================================================================
		await page.evaluate(async () => {
			const mountRideEditor = Reflect.get(globalThis, '__mountRideEditor');
			await mountRideEditor({
				pageTitle: 'Manage Saturday Morning Ride',
				manageMode: true,
				currentUser: { id: 'owner-1', email: 'owner@example.com' },
				currentProfile: { full_name: 'Ride Owner', email: 'owner@example.com' },
				initialRide: {
					activity: {
						id: 'ride-1',
						title: 'Saturday Morning Ride',
						slug: 'saturday-morning-ride',
						status: 'published',
						timezone: 'America/Phoenix',
						host_user_id: 'owner-1',
						starts_at: '2026-12-28T15:00:00Z',
						ends_at: '2026-12-28T17:00:00Z',
						start_location_name: 'Tempe Town Lake',
						contact_email: 'owner@example.com'
					},
					rideDetails: {
						participant_visibility: 'public',
						is_no_drop: true,
						image_urls: []
					},
					hosts: [],
					occurrences: [
						{
							id: 'occ-active',
							status: 'scheduled',
							starts_at: '2026-12-28T15:00:00Z',
							ends_at: '2026-12-28T17:00:00Z',
							title_override: 'Canal Loop',
							rsvps: [
								{ id: 'rsvp-1', status: 'going', participantEmail: 'rider1@example.com' },
								{ id: 'rsvp-2', status: 'going', participantEmail: 'rider2@example.com' },
								{ id: 'rsvp-3', status: 'going', participantEmail: 'rider1@example.com' },
								{ id: 'rsvp-4', status: 'cancelled', participantEmail: 'cancelled@example.com' }
							]
						},
						{
							id: 'occ-empty',
							status: 'scheduled',
							starts_at: '2027-01-04T15:00:00Z',
							ends_at: '2027-01-04T17:00:00Z',
							title_override: 'Quiet Ride',
							rsvps: [{ id: 'rsvp-5', status: 'cancelled', participantEmail: 'gone@example.com' }]
						}
					],
					emailTemplates: [],
					exclusions: [],
					difficultyLevels: [],
					ridingDisciplines: []
				}
			});
		});

		await page
			.locator('[aria-label="Ride management sections"] button', {
				hasText: 'Email Participants'
			})
			.click();

		const occurrenceSelect = page.getByLabel('Occurrence');
		const subjectInput = page.getByLabel('Subject');
		const messageInput = page.getByLabel('Message');
		const sendEmailBtn = page.getByRole('button', { name: 'Send to participants' });
		const emailAlert = page.locator('[role="alert"]');
		await sendEmailBtn.waitFor();

		// Blank subject & message -> inline error, no ConfirmDialog, no POST
		await sendEmailBtn.click();
		await emailAlert.waitFor({ state: 'visible' });
		assert.match((await emailAlert.textContent()) || '', /subject and message/i);
		assert.equal(await confirmDialog.count(), 0, 'Blank fields must not open ConfirmDialog');
		assert.equal((await getPostLog(page)).length, 0, 'Blank fields must not POST');

		// Blank message only -> inline error, no ConfirmDialog, no POST
		await subjectInput.fill('   Route change   ');
		await sendEmailBtn.click();
		assert.match((await emailAlert.textContent()) || '', /message/i);
		assert.equal(await confirmDialog.count(), 0, 'Blank message must not open ConfirmDialog');
		assert.equal((await getPostLog(page)).length, 0);

		// Blank subject only -> inline error, no ConfirmDialog, no POST
		await subjectInput.fill('   ');
		await messageInput.fill('Meet at the north pavilion.');
		await sendEmailBtn.click();
		assert.match((await emailAlert.textContent()) || '', /subject/i);
		assert.equal(await confirmDialog.count(), 0, 'Blank subject must not open ConfirmDialog');
		assert.equal((await getPostLog(page)).length, 0);

		// Zero active recipients -> inline error, no ConfirmDialog, no POST
		await subjectInput.fill('  Route change  ');
		await occurrenceSelect.selectOption('occ-empty');
		await sendEmailBtn.click();
		assert.match((await emailAlert.textContent()) || '', /no active participants/i);
		assert.equal(await confirmDialog.count(), 0, 'Zero recipients must not open ConfirmDialog');
		assert.equal((await getPostLog(page)).length, 0);

		// Active recipients + filled fields -> opens primary ConfirmDialog with occurrence, recipient count, trimmed subject, and irreversible warning
		await occurrenceSelect.selectOption('occ-active');
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		assert.equal((await getPostLog(page)).length, 0, 'Opening ConfirmDialog must not POST');
		await assertFocusedButtonText(page, 'Cancel', 'participant email confirm');

		const emailDialogText = (await confirmDialog.textContent()) || '';
		assert.match(emailDialogText, /Send email to participants\?/);
		assert.match(emailDialogText, /Canal Loop/);
		assert.match(emailDialogText, /2 active recipients/);
		assert.match(emailDialogText, /Route change/);
		assert.match(emailDialogText, /cannot be unsent/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__icon--primary').count(),
			1,
			'Participant email dialog should use primary tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/confirm-ride-participant-email.png' });
		}

		// Dismiss via Cancel -> zero POST calls, focus restored to Send to participants, draft preserved
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);
		await assertFocusedButtonText(page, 'Send to participants', 'participant email cancel');
		assert.equal(await subjectInput.inputValue(), '  Route change  ');
		assert.equal(await messageInput.inputValue(), 'Meet at the north pavilion.');

		// Dismiss via Escape -> zero POST calls
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);

		// Dismiss via close icon -> zero POST calls
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);

		// Dismiss via backdrop -> zero POST calls
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		await page.mouse.click(8, 8);
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);

		// Confirm with deferred POST -> busy guards block Escape/backdrop, then delivers POST and clears draft
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_POST', true);
			Reflect.set(globalThis, '__NEXT_POST_DATA', { sent: 2 });
		});
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Send email' }).click();

		const emailBusyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await emailBusyBtn.waitFor();
		assert.equal(await emailBusyBtn.isDisabled(), true);
		assert.match((await emailBusyBtn.textContent()) || '', /Sending…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);

		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'Participant email dialog must stay open while POST is in flight'
		);

		await page.evaluate(() => {
			const resolvePost = Reflect.get(globalThis, '__RESOLVE_DEFERRED_POST');
			resolvePost?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLog = await getPostLog(page);
		assert.equal(postLog.length, 1);
		assert.equal(postLog[0].url, '/api/rides/ride-1/emails');
		assert.deepEqual(postLog[0].body, {
			occurrenceId: 'occ-active',
			subject: '  Route change  ',
			body: 'Meet at the north pavilion.'
		});

		const emailStatus = page.locator('[role="status"]');
		await emailStatus.waitFor({ state: 'visible' });
		assert.match((await emailStatus.textContent()) || '', /Sent 2 emails\./);
		assert.equal(await subjectInput.inputValue(), '');
		assert.equal(await messageInput.inputValue(), '');
		await assertFocusedButtonText(page, 'Send to participants', 'participant email send focus');

		// Failed POST clears previous success status, shows error, and preserves draft for retry
		await subjectInput.fill('Weather alert');
		await messageInput.fill('Bring rain shells.');
		await page.evaluate(() => {
			Reflect.set(globalThis, '__NEXT_POST_ERROR', 'Email service unavailable.');
		});
		await sendEmailBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Send email' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		await emailAlert.waitFor({ state: 'visible' });
		assert.match((await emailAlert.textContent()) || '', /Email service unavailable\./);
		assert.equal(await emailStatus.count(), 0, 'Previous success status should clear before retry');
		assert.equal(await subjectInput.inputValue(), 'Weather alert');
		assert.equal(await messageInput.inputValue(), 'Bring rain shells.');

		assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
	} finally {
		await context.close();
	}
});
