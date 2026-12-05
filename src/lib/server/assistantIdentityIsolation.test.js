import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

async function launchChromium() {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/**
 * @param {import('playwright').BrowserContext} context
 * @param {string} url
 * @param {import('vite').ViteDevServer | null} vite
 */
async function gotoFixturePage(context, url, vite) {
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
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			if (sawOutdatedOptimizeDep) {
				await vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
				timeout: 15000
			});
			const bootError = await page.evaluate(() => /** @type {any} */ (window).__BOOT_ERROR || '');
			if (bootError) {
				throw new Error(`Fixture boot error: ${bootError}`);
			}
			return { page, pageErrors };
		} catch (err) {
			lastError = err;
			await vite?.waitForRequestsIdle?.().catch?.(() => {});
			await page.close().catch(() => {});
		}
	}
	throw lastError;
}

/** @type {{ vite: import('vite').ViteDevServer, origin: string, getBrowser: (t: any) => Promise<import('playwright').Browser | null>, close: () => Promise<void> } | null} */
let harness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:AssistantIdentityWrapper.svelte': `
			<script>
				import { flushSync } from 'svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';
				import GlobalAssistant from '/src/lib/components/ai/GlobalAssistant.svelte';

				let userId = $state(window.__INITIAL_USER_ID ?? null);
				let pathname = $state(window.__INITIAL_PATHNAME || '/ride');
				const pageMode = window.__INITIAL_PAGE_MODE || '';
				const assistant = setAssistantContext();
				assistant.setPathname(pathname);

				$effect(() => {
					if (!pageMode) return;
					return assistant.register(() => ({
						mode: pageMode
					}));
				});

				window.__setUserId = (nextId) => {
					flushSync(() => {
						userId = nextId ?? null;
					});
				};
				window.__setPathname = (nextPath) => {
					flushSync(() => {
						pathname = nextPath;
						assistant.setPathname(nextPath);
					});
				};
			</script>
			<GlobalAssistant {userId} {pathname} initialOpen={true} />
		`,
		'virtual:assistant-identity-entry': `
			import { mount } from 'svelte';
			import Wrapper from 'virtual:AssistantIdentityWrapper.svelte';

			try {
				mount(Wrapper, {
					target: document.getElementById('app')
				});
			} catch (err) {
				window.__BOOT_ERROR = String(err?.stack || err);
			}
			window.__TEST_READY = true;
		`
	};

	const cacheParent = resolve(ROOT_DIR, '.cache');
	mkdirSync(cacheParent, { recursive: true });
	const viteCacheDir = mkdtempSync(resolve(cacheParent, 'vite-assistant-identity-'));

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
			if (url.pathname === '/fixture') {
				const initialUserId = url.searchParams.get('userId');
				const initialPathname = url.searchParams.get('pathname') || '/ride';
				const initialPageMode = url.searchParams.get('pageMode') || '';
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body>
	<div id="app"></div>
	<script>
		window.__INITIAL_USER_ID = ${JSON.stringify(initialUserId || null)};
		window.__INITIAL_PATHNAME = ${JSON.stringify(initialPathname)};
		window.__INITIAL_PAGE_MODE = ${JSON.stringify(initialPageMode)};
	</script>
	<script type="module" src="/@id/__x00__virtual:assistant-identity-entry"></script>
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
			entries: ['src/lib/components/ai/GlobalAssistant.svelte']
		},
		plugins: [
			{
				name: 'assistant-identity-virtual-entries',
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
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: { server }, watch: null }
	});

	/** @type {import('playwright').Browser | null} */
	let sharedBrowser = null;

	harness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		async getBrowser(t) {
			if (!sharedBrowser) {
				sharedBrowser = await launchChromium();
			}
			if (!sharedBrowser) {
				if (process.env.CI) {
					throw new Error('Chromium executable is required in CI');
				}
				t.skip('No Chromium executable available for GlobalAssistant identity test');
				return null;
			}
			return sharedBrowser;
		},
		async close() {
			if (sharedBrowser) {
				await sharedBrowser.close().catch(() => {});
				sharedBrowser = null;
			}
			if (vite) {
				await vite.close();
			}
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (harness) {
		await harness.close();
		harness = null;
	}
});

test('mounted GlobalAssistant isolates in-flight prompts, late replies, and location hints across user-to-user and user-to-guest switches', async (t) => {
	assert.ok(harness, 'Expected Vite test harness');
	const browser = await harness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		/** @type {Array<{ body: any, fulfill: (payload: Record<string, any>) => Promise<void> }>} */
		const pendingRequests = [];
		/** @type {Array<() => void>} */
		const requestWaiters = [];

		await context.route('**/api/ai/article-feedback', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		await context.route('**/api/ai/assistant', async (route) => {
			const rawBody = route.request().postData() || '{}';
			const parsedBody = JSON.parse(rawBody);
			pendingRequests.push({
				body: parsedBody,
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

		const waitForNextAssistantRequest = () =>
			new Promise((resolveReq) => {
				if (pendingRequests.length > 0) {
					resolveReq(undefined);
					return;
				}
				requestWaiters.push(() => resolveReq(undefined));
			});

		// Seed User B's pre-existing chat and location hint before mounting as User A
		await context.addInitScript(() => {
			if (window.sessionStorage.getItem('__seeded')) return;
			window.sessionStorage.setItem('__seeded', '1');
			window.localStorage.setItem(
				'3fp-assistant-chat-user-beta',
				JSON.stringify([
					{
						id: 'welcome',
						role: 'assistant',
						synthetic: true,
						mode: 'discover',
						content: 'Welcome'
					},
					{
						id: 'beta-prior-user',
						role: 'user',
						synthetic: false,
						mode: 'discover',
						content: 'Show rides in Flagstaff, AZ'
					},
					{
						id: 'beta-prior-assistant',
						role: 'assistant',
						synthetic: false,
						mode: 'discover',
						content: 'Flagstaff Tuesday Night Social Roll meets at Heritage Square.'
					}
				])
			);
			window.localStorage.setItem('3fp-assistant-location-user-beta', 'Flagstaff, AZ');
		});

		const { page, pageErrors } = await gotoFixturePage(
			context,
			`${harness.origin}/fixture?userId=user-alpha`,
			harness.vite
		);
		assert.deepEqual(pageErrors, []);
		await page.waitForSelector('.assistant-lane-dialog');

		// --- 1. User-to-User switch (user-alpha -> user-beta) during in-flight request ---
		const textarea = page.locator('#assistant-message-input');
		await textarea.fill('Find rides near my home in Tempe, AZ');
		await page.getByRole('button', { name: 'Send message' }).click();
		await waitForNextAssistantRequest();
		assert.equal(pendingRequests.length, 1);
		const alphaReq = pendingRequests.shift();
		assert.ok(alphaReq);

		// Confirm User A's bubble is rendered while User A is active
		const alphaActiveText = await page.locator('.assistant-lane-dialog').innerText();
		assert.match(alphaActiveText, /Find rides near my home in Tempe, AZ/);

		// Switch active identity from user-alpha to user-beta while alphaReq is still in flight
		await page.evaluate(() => {
			/** @type {any} */ (window).__setUserId('user-beta');
		});

		const betaDuringInFlight = await page.evaluate(() => {
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const betaStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-beta') || '[]'
			);
			const locationBadge =
				document.querySelector('[data-testid="assistant-location-hint"]')?.textContent || '';
			const inputDisabled =
				/** @type {HTMLTextAreaElement | null} */ (
					document.getElementById('assistant-message-input')
				)?.disabled ?? true;
			return { dialogText, betaStored, locationBadge, inputDisabled };
		});

		assert.doesNotMatch(
			betaDuringInFlight.dialogText,
			/Tempe, AZ/,
			'User A in-flight prompt must not appear in User B rendered view'
		);
		assert.match(betaDuringInFlight.dialogText, /Show rides in Flagstaff, AZ/);
		assert.match(betaDuringInFlight.locationBadge, /Flagstaff, AZ/);
		assert.equal(betaDuringInFlight.inputDisabled, false);
		assert.equal(
			betaDuringInFlight.betaStored.some((/** @type {any} */ m) => /Tempe/i.test(m.content)),
			false,
			'User A in-flight prompt must not be copied into User B storage'
		);

		// Resolve User A's late response while User B is active
		await alphaReq.fulfill({
			mode: 'discover',
			reply: 'Found 3 rides near Tempe, AZ.',
			recommendations: [],
			context: { locationHint: 'Tempe, AZ' }
		});
		await page.waitForTimeout(80);

		const afterAlphaResolves = await page.evaluate(() => {
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const betaStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-beta') || '[]'
			);
			const alphaStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-alpha') || '[]'
			);
			return {
				dialogText,
				betaStored,
				alphaStored,
				betaLocation: window.localStorage.getItem('3fp-assistant-location-user-beta'),
				alphaLocation: window.localStorage.getItem('3fp-assistant-location-user-alpha')
			};
		});

		assert.doesNotMatch(
			afterAlphaResolves.dialogText,
			/Tempe, AZ/,
			'Late User A reply must not render into active User B view'
		);
		assert.equal(
			afterAlphaResolves.betaStored.some((/** @type {any} */ m) => /Tempe/i.test(m.content)),
			false,
			'Late User A reply must not save into User B storage'
		);
		assert.equal(afterAlphaResolves.betaLocation, 'Flagstaff, AZ');
		assert.deepEqual(
			afterAlphaResolves.alphaStored
				.filter((/** @type {any} */ m) => !m.synthetic)
				.map((/** @type {any} */ m) => ({ role: m.role, content: m.content })),
			[
				{ role: 'user', content: 'Find rides near my home in Tempe, AZ' },
				{ role: 'assistant', content: 'Found 3 rides near Tempe, AZ.' }
			]
		);
		assert.equal(afterAlphaResolves.alphaLocation, 'Tempe, AZ');

		// --- 2. User-to-Guest switch (user-beta signs out -> null) during in-flight request ---
		await textarea.fill('Show private club rides in Sedona, AZ');
		await page.getByRole('button', { name: 'Send message' }).click();
		await waitForNextAssistantRequest();
		assert.equal(pendingRequests.length, 1);
		const betaReq = pendingRequests.shift();
		assert.ok(betaReq);

		// Confirm User B only sent User B's own Flagstaff + Sedona turns (zero Tempe turns)
		assert.deepEqual(betaReq.body.messages, [
			{ role: 'user', content: 'Show rides in Flagstaff, AZ' },
			{
				role: 'assistant',
				content: 'Flagstaff Tuesday Night Social Roll meets at Heritage Square.'
			},
			{ role: 'user', content: 'Show private club rides in Sedona, AZ' }
		]);

		// Sign out User B -> active identity becomes guest (null) while betaReq is still in flight
		await page.evaluate(() => {
			/** @type {any} */ (window).__setUserId(null);
		});

		const guestDuringInFlight = await page.evaluate(() => {
			const userBubbles = document.querySelectorAll('[data-message-role="user"]').length;
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const guestStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-guest') || '[]'
			);
			const hasLocationBadge = Boolean(
				document.querySelector('[data-testid="assistant-location-hint"]')
			);
			return { userBubbles, dialogText, guestStored, hasLocationBadge };
		});

		assert.equal(guestDuringInFlight.userBubbles, 0);
		assert.doesNotMatch(guestDuringInFlight.dialogText, /Flagstaff|Sedona|Tempe/);
		assert.equal(guestDuringInFlight.hasLocationBadge, false);
		assert.equal(
			guestDuringInFlight.guestStored.filter((/** @type {any} */ m) => !m.synthetic).length,
			0,
			'Signed-out user in-flight prompt must not copy into guest storage'
		);

		// Resolve User B's late response while guest is active
		await betaReq.fulfill({
			mode: 'discover',
			reply: 'Here are club rides in Sedona, AZ.',
			recommendations: [],
			context: { locationHint: 'Sedona, AZ' }
		});
		await page.waitForTimeout(80);

		const afterBetaResolves = await page.evaluate(() => {
			const userBubbles = document.querySelectorAll('[data-message-role="user"]').length;
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const guestStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-guest') || '[]'
			);
			const betaStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-beta') || '[]'
			);
			return {
				userBubbles,
				dialogText,
				guestStored,
				betaStored,
				guestLocation: window.localStorage.getItem('3fp-assistant-location-guest'),
				betaLocation: window.localStorage.getItem('3fp-assistant-location-user-beta')
			};
		});

		assert.equal(afterBetaResolves.userBubbles, 0);
		assert.doesNotMatch(afterBetaResolves.dialogText, /Flagstaff|Sedona|Tempe/);
		assert.equal(
			afterBetaResolves.guestStored.filter((/** @type {any} */ m) => !m.synthetic).length,
			0,
			'Late signed-out user reply must not save into guest storage'
		);
		assert.equal(afterBetaResolves.guestLocation, null);
		assert.deepEqual(
			afterBetaResolves.betaStored
				.filter((/** @type {any} */ m) => !m.synthetic)
				.map((/** @type {any} */ m) => ({ role: m.role, content: m.content })),
			[
				{ role: 'user', content: 'Show rides in Flagstaff, AZ' },
				{
					role: 'assistant',
					content: 'Flagstaff Tuesday Night Social Roll meets at Heritage Square.'
				},
				{ role: 'user', content: 'Show private club rides in Sedona, AZ' },
				{ role: 'assistant', content: 'Here are club rides in Sedona, AZ.' }
			]
		);
		assert.equal(afterBetaResolves.betaLocation, 'Sedona, AZ');
	} finally {
		await context.close();
	}
});

test('mounted GlobalAssistant keeps in-flight responses in the originating mode when switching modes before resolution', async (t) => {
	assert.ok(harness, 'Expected Vite test harness');
	const browser = await harness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		/** @type {Array<{ body: any, fulfill: (payload: Record<string, any>) => Promise<void> }>} */
		const pendingRequests = [];
		/** @type {Array<() => void>} */
		const requestWaiters = [];

		await context.route('**/api/ai/article-feedback', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		await context.route('**/api/ai/assistant', async (route) => {
			const rawBody = route.request().postData() || '{}';
			const parsedBody = JSON.parse(rawBody);
			pendingRequests.push({
				body: parsedBody,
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

		const waitForNextAssistantRequest = () =>
			new Promise((resolveReq) => {
				if (pendingRequests.length > 0) {
					resolveReq(undefined);
					return;
				}
				requestWaiters.push(() => resolveReq(undefined));
			});

		// Seed pre-existing Discover conversation for user-alpha before mounting on the Safety Report page
		await context.addInitScript(() => {
			if (window.sessionStorage.getItem('__mode_seeded')) return;
			window.sessionStorage.setItem('__mode_seeded', '1');
			window.localStorage.setItem(
				'3fp-assistant-chat-user-alpha',
				JSON.stringify([
					{
						id: 'welcome',
						role: 'assistant',
						synthetic: true,
						mode: 'discover',
						content: 'Welcome'
					},
					{
						id: 'discover-prior-user',
						role: 'user',
						synthetic: false,
						mode: 'discover',
						content: 'Show group rides in Flagstaff, AZ'
					},
					{
						id: 'discover-prior-assistant',
						role: 'assistant',
						synthetic: false,
						mode: 'discover',
						content: 'Flagstaff Tuesday Night Social Roll meets at Heritage Square.'
					}
				])
			);
		});

		const { page, pageErrors } = await gotoFixturePage(
			context,
			`${harness.origin}/fixture?userId=user-alpha&pathname=${encodeURIComponent('/learn/safer-cycling-better-messages')}&pageMode=safety-report`,
			harness.vite
		);
		assert.deepEqual(pageErrors, []);
		await page.waitForSelector('.assistant-lane-dialog');

		// Submit a question in Report Q&A (safety-report mode) while holding the response in flight
		const textarea = page.locator('#assistant-message-input');
		await textarea.fill('What makes lateral passing signage effective?');
		await page.getByRole('button', { name: 'Send message' }).click();
		await waitForNextAssistantRequest();
		assert.equal(pendingRequests.length, 1);
		const reportReq = pendingRequests.shift();
		assert.ok(reportReq);
		assert.equal(reportReq.body.mode, 'safety-report');
		assert.deepEqual(reportReq.body.messages, [
			{ role: 'user', content: 'What makes lateral passing signage effective?' }
		]);

		const reportWhileSending = await page.locator('.assistant-lane-dialog').innerText();
		assert.match(reportWhileSending, /What makes lateral passing signage effective\?/);
		assert.match(reportWhileSending, /Reading the review & sources/);

		// Switch to Discover tab while safety-report request is still in flight
		await page.getByRole('button', { name: 'Discover' }).click();

		const discoverDuringInFlight = await page.evaluate(() => {
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const discoverStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-alpha') || '[]'
			);
			const inputDisabled =
				/** @type {HTMLTextAreaElement | null} */ (
					document.getElementById('assistant-message-input')
				)?.disabled ?? true;
			return { dialogText, discoverStored, inputDisabled };
		});

		assert.doesNotMatch(
			discoverDuringInFlight.dialogText,
			/lateral passing signage/i,
			'Originating safety-report prompt must not appear in newly selected Discover view'
		);
		assert.doesNotMatch(
			discoverDuringInFlight.dialogText,
			/Reading the review & sources/i,
			'Originating safety-report loading state must not appear in Discover view'
		);
		assert.match(discoverDuringInFlight.dialogText, /Show group rides in Flagstaff, AZ/);
		assert.equal(discoverDuringInFlight.inputDisabled, false);
		assert.equal(
			discoverDuringInFlight.discoverStored.some((/** @type {any} */ m) =>
				/lateral passing/i.test(m.content)
			),
			false
		);

		// Resolve the in-flight safety-report response while Discover remains selected
		await reportReq.fulfill({
			mode: 'safety-report',
			reply: 'Pair specific passing-distance cues with physical lane separation.',
			reportEvidence: {
				nextSteps: ['Combine signage with protected bike lanes'],
				sections: [{ id: 'chapter-4', title: '4. Passing Encounters' }],
				sources: [{ record: 'R42', title: 'Lateral Passing Study', url: 'https://example.org/r42' }]
			}
		});
		await page.waitForTimeout(80);

		const afterReportResolves = await page.evaluate(() => {
			const dialogText =
				/** @type {HTMLElement | null} */ (document.querySelector('.assistant-lane-dialog'))
					?.innerText || '';
			const discoverStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-alpha') || '[]'
			);
			const reportStored = JSON.parse(
				window.localStorage.getItem('3fp-assistant-chat-user-alpha:safety-report') || '[]'
			);
			return { dialogText, discoverStored, reportStored };
		});

		assert.doesNotMatch(
			afterReportResolves.dialogText,
			/lateral passing|physical lane separation/i,
			'Late safety-report reply must not render into active Discover view'
		);
		assert.deepEqual(
			afterReportResolves.discoverStored
				.filter((/** @type {any} */ m) => !m.synthetic)
				.map((/** @type {any} */ m) => ({ role: m.role, content: m.content })),
			[
				{ role: 'user', content: 'Show group rides in Flagstaff, AZ' },
				{
					role: 'assistant',
					content: 'Flagstaff Tuesday Night Social Roll meets at Heritage Square.'
				}
			]
		);
		assert.deepEqual(
			afterReportResolves.reportStored
				.filter((/** @type {any} */ m) => !m.synthetic)
				.map((/** @type {any} */ m) => ({ role: m.role, mode: m.mode, content: m.content })),
			[
				{
					role: 'user',
					mode: 'safety-report',
					content: 'What makes lateral passing signage effective?'
				},
				{
					role: 'assistant',
					mode: 'safety-report',
					content: 'Pair specific passing-distance cues with physical lane separation.'
				}
			]
		);

		// Switch back to Safety report and confirm both the prompt and resolved answer are present
		await page.getByRole('button', { name: 'Safety report' }).click();
		const restoredReportText = await page.locator('.assistant-lane-dialog').innerText();
		assert.match(restoredReportText, /What makes lateral passing signage effective\?/);
		assert.match(
			restoredReportText,
			/Pair specific passing-distance cues with physical lane separation\./
		);
		assert.match(restoredReportText, /4\. Passing Encounters/);
		assert.doesNotMatch(restoredReportText, /Flagstaff, AZ/);
	} finally {
		await context.close();
	}
});
