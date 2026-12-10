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

async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND, MAP i.pravatar.cc ~NOTFOUND'
	];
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
			t.skip('No Chromium or Chrome executable available for Playwright SMS/profile test');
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
 *   baseUrl: string,
 *   vite: import('vite').ViteDevServer,
 *   registerFixture: (route: 'messages' | 'profile' | 'sms-sheet' | 'sms-inline', payload: any) => string,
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
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/messages');
				}
			};
		`,
		'virtual:messages-page-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MessagesPage from '/src/routes/messages/+page.svelte';
			mount(MessagesPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:profile-page-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import ProfilePage from '/src/routes/profile/+page.svelte';
			mount(ProfilePage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:sms-sheet-harness': `
			import { mount, unmount } from 'svelte';
			import '/src/app.css';
			import SmsPreferencesSheet from '/src/lib/components/sms/SmsPreferencesSheet.svelte';
			const instance = mount(SmsPreferencesSheet, {
				target: document.getElementById('app'),
				props: window.__FIXTURE_DATA || {}
			});
			window.__UNMOUNT_SMS_SHEET = () => unmount(instance);
			window.__TEST_READY = true;
		`,
		'virtual:sms-inline-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import SmsInlineSection from '/src/lib/components/sms/SmsInlineSection.svelte';
			mount(SmsInlineSection, {
				target: document.getElementById('app'),
				props: window.__FIXTURE_DATA || {}
			});
			window.__TEST_READY = true;
		`
	};

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-sms-profile-browser-test-'));
	const fixtures = new Map();
	let nextFixtureId = 1;
	const registerFixture = (route, payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, { route, payload });
		return id;
	};

	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite server initializing');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (
				url.pathname === '/__test/messages' ||
				url.pathname === '/__test/profile' ||
				url.pathname === '/__test/sms-sheet' ||
				url.pathname === '/__test/sms-inline'
			) {
				const id = url.searchParams.get('id') || '';
				const headerHeight = Number(url.searchParams.get('header') || '0');
				const entry = fixtures.get(id) || { payload: {} };
				const serialized = JSON.stringify(entry.payload).replace(/</g, '\\u003c');
				const virtualHarness =
					url.pathname === '/__test/messages'
						? 'virtual:messages-page-harness'
						: url.pathname === '/__test/sms-sheet'
							? 'virtual:sms-sheet-harness'
							: url.pathname === '/__test/sms-inline'
								? 'virtual:sms-inline-harness'
								: 'virtual:profile-page-harness';
				const stickyHeaderMarkup =
					headerHeight > 0
						? `<header class="app-header sticky top-0 z-50 bg-surface-950 text-surface-50 border-b-2 border-surface-800 flex items-center px-4 text-xs font-black tracking-widest uppercase" style="height:${headerHeight}px;box-sizing:border-box;">3 Feet Please</header>`
						: '';
				const sheetSpacers =
					url.pathname === '/__test/sms-sheet'
						? {
								before: '<div style="height:260px"></div>',
								after: '<div style="height:1600px"></div>'
							}
						: { before: '', after: '' };
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark" style="--app-header-height: ${headerHeight > 0 ? headerHeight : 48}px;">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body class="app-shell" style="margin:0">
	${stickyHeaderMarkup}
	<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
		${sheetSpacers.before}
		<div id="app"></div>
		${sheetSpacers.after}
	</main>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__${virtualHarness}"></script>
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
		configFile: false,
		appType: 'custom',
		cacheDir: viteCacheDir,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/messages/+page.svelte',
				'src/routes/profile/+page.svelte',
				'src/lib/components/sms/SmsPreferencesSheet.svelte',
				'src/lib/components/sms/SmsInlineSection.svelte'
			]
		},
		plugins: [
			{
				name: 'virtual-sveltekit-sms-profile-mocks',
				enforce: 'pre',
				resolveId(id) {
					if (Object.prototype.hasOwnProperty.call(virtualModules, id)) {
						return `\0${id}`;
					}
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const raw = id.slice(1);
						if (Object.prototype.hasOwnProperty.call(virtualModules, raw)) {
							return virtualModules[raw];
						}
					}
					return null;
				}
			},
			tailwindcss(),
			svelte({
				preprocess: vitePreprocess(),
				compilerOptions: { css: 'injected' }
			})
		],
		server: { middlewareMode: true, hmr: false }
	});

	sharedHarness = {
		baseUrl: `http://127.0.0.1:${address.port}`,
		vite,
		registerFixture,
		async close() {
			await vite?.close();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	await sharedHarness?.close();
});

test('/messages renders compact asphalt header above the fold, participant roles/links, failed reply recovery, and retains queued replies across thread switches', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const fixtureId = sharedHarness.registerFixture('messages', {
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			canManageSms: true,
			threads: [
				{
					id: 'thread-vol-1',
					user_id: 'vol-user-1',
					phone_e164: '+14805550192',
					formatted_phone: '(480) 555-0192',
					participant_name: 'Maya Lin',
					participant_role: 'Volunteer',
					volunteer_event_id: 'vol-event-1',
					volunteer_signup_id: 'signup-1',
					context_title: 'Tempe Town Lake Aid Station',
					context_href: '/volunteer/tempe-aid-station/manage',
					context_link_label: 'Open volunteer event',
					status: 'open',
					last_message_at: '2026-10-12T15:44:00.000Z',
					last_activity_at: '2026-10-12T15:44:00.000Z',
					messages: [
						{
							id: 'msg-in-1',
							thread_id: 'thread-vol-1',
							direction: 'inbound',
							kind: 'system',
							body: 'Running 5 mins late to the morning setup tent, see you soon!',
							provider_status: 'received',
							created_at: '2026-10-12T15:41:00.000Z'
						},
						{
							id: 'outbox:fail-1',
							outbox_id: 'fail-1',
							thread_id: 'thread-vol-1',
							direction: 'outbound',
							kind: 'admin',
							body: 'Check in at the 6th St tent by 7:45 AM. Reply STOP to opt out.',
							status: 'failed',
							provider_status: 'failed',
							last_error: 'Carrier rejected: destination unreachable (30005)',
							created_at: '2026-10-12T15:44:00.000Z',
							from_outbox: true
						}
					]
				},
				{
					id: 'thread-ride-2',
					user_id: 'rider-user-2',
					phone_e164: '+16025550148',
					formatted_phone: '(602) 555-0148',
					participant_name: 'Jordan Alvarez',
					participant_role: 'Rider',
					activity_event_id: 'ride-event-2',
					context_title: 'Tuesday Loops Ride',
					context_href: '/ride/tuesday-loops',
					context_link_label: 'Open ride',
					status: 'open',
					last_message_at: '2026-10-12T14:20:00.000Z',
					last_activity_at: '2026-10-12T14:20:00.000Z',
					messages: [
						{
							id: 'msg-in-2',
							thread_id: 'thread-ride-2',
							direction: 'inbound',
							kind: 'system',
							body: 'Where is the meetup corner tonight?',
							provider_status: 'received',
							created_at: '2026-10-12T14:20:00.000Z'
						}
					]
				}
			]
		});

		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();

		await page.route('**/api/sms/threads/thread-vol-1/messages', async (route) => {
			const reqBody = route.request().postDataJSON();
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					queued: true,
					duplicate: false,
					threadId: 'thread-vol-1',
					outbox: {
						id: 'outbox-new-99',
						thread_id: 'thread-vol-1',
						kind: 'admin',
						body: `${reqBody.body} Reply STOP to opt out.`,
						status: 'queued',
						provider_status: 'queued',
						created_at: '2026-10-12T15:46:00.000Z'
					},
					message: {
						id: 'outbox:outbox-new-99',
						outbox_id: 'outbox-new-99',
						thread_id: 'thread-vol-1',
						direction: 'outbound',
						kind: 'admin',
						body: `${reqBody.body} Reply STOP to opt out.`,
						status: 'queued',
						provider_status: 'queued',
						last_error: null,
						created_at: '2026-10-12T15:46:00.000Z',
						from_outbox: true
					}
				})
			});
		});

		await page.goto(`${sharedHarness.baseUrl}/__test/messages?id=${fixtureId}`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		// Compact asphalt header keeps two-pane workspace visible above the fold at 1280x800
		const layoutCheck = await page.evaluate(() => {
			const header = document.querySelector('#inbox-heading')?.closest('header');
			const aside = document.querySelector('aside[aria-label="SMS conversations"]');
			const pane = document.querySelector('section[aria-label="Selected SMS conversation"]');
			const headerStyle = header ? getComputedStyle(header) : null;
			return {
				headerHeight: header?.getBoundingClientRect().height ?? 0,
				asideTop: aside?.getBoundingClientRect().top ?? 9999,
				paneTop: pane?.getBoundingClientRect().top ?? 9999,
				headerBg: headerStyle?.backgroundColor ?? '',
				hasRounded: Array.from(document.querySelectorAll('#app *')).some(
					(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
				)
			};
		});
		assert.ok(layoutCheck.headerHeight > 0 && layoutCheck.headerHeight < 220);
		assert.ok(layoutCheck.asideTop < 300, 'Conversation list must start well above the fold');
		assert.ok(layoutCheck.paneTop < 300, 'Selected conversation pane must start above the fold');
		assert.equal(layoutCheck.hasRounded, false, 'Lane Lines square geometry must have 0px radius');

		// Participant name, Volunteer role, formatted phone, and volunteer manage link render
		const conversationSection = page.locator('section[aria-label="Selected SMS conversation"]');
		await conversationSection.getByRole('heading', { name: 'Maya Lin' }).waitFor();
		const eventLink = conversationSection.getByRole('link', { name: /Open volunteer event/i });
		assert.equal(await eventLink.getAttribute('href'), '/volunteer/tempe-aid-station/manage');
		const paneText = await conversationSection.innerText();
		assert.match(paneText, /\(480\) 555-0192/);
		assert.match(paneText, /Volunteer/i);
		assert.equal(
			paneText.includes('Rider · received'),
			false,
			'Volunteer inbound message must not display hardcoded Rider label'
		);

		// Failed outbox row renders Failed tag, error reason, and Restore to composer restores text
		assert.match(paneText, /FAILED/i);
		assert.match(paneText, /Carrier rejected: destination unreachable \(30005\)/);
		await conversationSection.getByRole('button', { name: /Restore to composer/i }).click();
		const composerValue = await page.locator('#sms-reply').inputValue();
		assert.equal(composerValue, 'Check in at the 6th St tent by 7:45 AM.');

		// Posting a reply appends an outbound message with a Queued tag immediately
		await page.locator('#sms-reply').fill('Thanks Maya, check in at the 6th St tent when ready.');
		await conversationSection.getByRole('button', { name: /Queue reply/i }).click();

		await conversationSection
			.locator('text=Thanks Maya, check in at the 6th St tent when ready.')
			.waitFor();
		const afterSendText = await conversationSection.innerText();
		assert.match(afterSendText, /QUEUED/i);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/sms-inbox-verified.png' });
		}

		// Switch to second conversation (Rider) and verify link, then switch back and verify Queued reply persists
		await page
			.locator('aside[aria-label="SMS conversations"]')
			.getByRole('button', { name: /Jordan Alvarez/i })
			.click();
		await conversationSection.getByRole('heading', { name: 'Jordan Alvarez' }).waitFor();
		const rideLink = conversationSection.getByRole('link', { name: /Open ride/i });
		assert.equal(await rideLink.getAttribute('href'), '/ride/tuesday-loops');

		await page
			.locator('aside[aria-label="SMS conversations"]')
			.getByRole('button', { name: /Maya Lin/i })
			.click();
		await conversationSection.getByRole('heading', { name: 'Maya Lin' }).waitFor();
		const switchedBackText = await conversationSection.innerText();
		assert.match(switchedBackText, /Thanks Maya, check in at the 6th St tent when ready\./);
		assert.match(switchedBackText, /QUEUED/i);

		await context.close();
	} finally {
		await browser.close();
	}
});

test('/profile#sms-heading without a saved primary phone renders visible <input type="tel"> on #panel-sms and saves preferences without tab errors', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const fixtureId = sharedHarness.registerFixture('profile', {
			currentUser: {
				id: '00000000-0000-4000-8000-000000000244',
				email: 'taylor@3fp.org',
				user_metadata: { full_name: 'Taylor Rivera' }
			},
			profile: {
				user_id: '00000000-0000-4000-8000-000000000244',
				full_name: 'Taylor Rivera',
				email: 'taylor@3fp.org',
				phone: null,
				avatar_url: '',
				bio: 'Phoenix rider'
			},
			context: {
				location: 'Phoenix, AZ',
				home_location: { label: 'Phoenix, AZ', latitude: 33.4484, longitude: -112.074 },
				interests: ['Commuting'],
				recommendation_focus: ['rides']
			},
			recommendationOptions: [
				{ value: 'rides', label: 'Community Rides', description: 'Local rides.' }
			],
			interestSuggestions: ['Commuting', 'Gravel'],
			smsPreferences: {
				phone: '',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			hasSmsSubscription: false,
			roadIdProfile: null,
			safetyProfile: {
				blood_type: '',
				allergies: 'None known',
				medication: 'None known'
			},
			emergencyContacts: [],
			linkedCodes: [],
			claimedCode: null,
			claimStatus: null,
			publicOrigin: 'https://3fp.org'
		});

		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();

		/** @type {any} */
		let capturedPutBody = null;
		await page.route('**/api/profile', async (route) => {
			if (route.request().method() !== 'PUT') {
				await route.continue();
				return;
			}
			capturedPutBody = route.request().postDataJSON();
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					profile: {
						user_id: '00000000-0000-4000-8000-000000000244',
						full_name: 'Taylor Rivera',
						email: 'taylor@3fp.org',
						phone: null,
						avatar_url: '',
						bio: 'Phoenix rider'
					},
					context: {
						location: 'Phoenix, AZ',
						home_location: { label: 'Phoenix, AZ', latitude: 33.4484, longitude: -112.074 },
						interests: ['Commuting'],
						recommendation_focus: ['rides']
					},
					smsPreferences: {
						phone: '+14805550164',
						status: 'active',
						ride_reminders: true,
						volunteer_reminders: false,
						admin_messages: true,
						bike_valet_messages: false
					},
					hasSmsSubscription: true,
					roadIdProfile: null,
					safetyProfile: {
						blood_type: '',
						allergies: 'None known',
						medication: 'None known'
					},
					emergencyContacts: [],
					linkedCodes: []
				})
			});
		});

		await page.goto(`${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}#sms-heading`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		const smsPanel = page.locator('#panel-sms');
		await smsPanel.waitFor({ state: 'visible' });

		const telInput = smsPanel.locator('input[type="tel"]#sms-mobile-phone');
		await telInput.waitFor({ state: 'visible' });

		await telInput.fill('(480) 555-0164');
		await smsPanel.getByRole('switch', { name: /Ride reminders/i }).click();
		await smsPanel.getByRole('switch', { name: /Ride and volunteer admin messages/i }).click();
		await smsPanel.getByRole('checkbox', { name: /I agree to receive recurring/i }).check();

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/profile-sms-phone-verified.png' });
		}

		// Submit unified profile workspace form via sticky save bar
		await page.locator('#profile-sticky-save-bar').getByRole('button', { name: /save/i }).click();

		await page.waitForFunction(() => {
			const statusText = document.body.innerText;
			return statusText.includes('Saved') || statusText.includes('saved');
		});

		assert.ok(capturedPutBody, 'Expected PUT /api/profile request');
		assert.equal(capturedPutBody.phone, '');
		assert.equal(capturedPutBody.sms.use_separate_phone, true);
		assert.equal(capturedPutBody.sms.phone, '(480) 555-0164');
		assert.equal(capturedPutBody.sms.sms_consent, true);
		assert.equal(capturedPutBody.sms.ride_reminders, true);
		assert.equal(capturedPutBody.sms.admin_messages, true);

		// Confirm we remained on #panel-sms with zero error alerts and tel input still visible
		assert.equal(await smsPanel.isVisible(), true);
		assert.equal(await telInput.isVisible(), true);
		assert.equal(await page.locator('[role="alert"]').count(), 0);

		await context.close();
	} finally {
		await browser.close();
	}
});

/**
 * Waits until smooth or instant window scrolling settles.
 * @param {import('playwright').Page} page
 */
async function waitForScrollSettle(page) {
	await page.evaluate(async () => {
		let last = window.scrollY;
		let stable = 0;
		for (let i = 0; i < 90; i += 1) {
			await new Promise((r) => requestAnimationFrame(r));
			const cur = window.scrollY;
			if (Math.abs(cur - last) < 0.5) {
				stable += 1;
				if (stable >= 6) break;
			} else {
				stable = 0;
			}
			last = cur;
		}
	});
}

test('mobile /profile viewports (320x568, 360x800, 375x667) prevent pillar/QR clipping, keep clean tablist visible & save bar static, align #sms/#road-id below 77px header, and center/focus cross-tab invalid fields', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const fixtureId = sharedHarness.registerFixture('profile', {
			currentUser: {
				id: '00000000-0000-4000-8000-000000000320',
				email: 'alexandria.rivera@3fp.org',
				user_metadata: { full_name: 'Alexandria Montgomery-Rivera' }
			},
			profile: {
				user_id: '00000000-0000-4000-8000-000000000320',
				full_name: 'Alexandria Montgomery-Rivera',
				email: 'alexandria.rivera@3fp.org',
				phone: '+14805550199',
				avatar_url: '',
				bio: 'Tempe daily commuter'
			},
			context: {
				location: 'Tempe, AZ',
				home_location: { label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 },
				interests: ['Commuting'],
				recommendation_focus: ['rides']
			},
			recommendationOptions: [
				{ value: 'rides', label: 'Community Rides', description: 'Local rides.' }
			],
			interestSuggestions: ['Commuting', 'Gravel'],
			smsPreferences: {
				phone: '+14805550199',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			hasSmsSubscription: false,
			roadIdProfile: null,
			safetyProfile: {
				blood_type: '',
				allergies: '',
				medication: ''
			},
			emergencyContacts: [],
			linkedCodes: [],
			claimedCode: null,
			claimStatus: null,
			publicOrigin: 'https://3fp.org'
		});

		const viewports = [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		];

		for (const viewport of viewports) {
			const context = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();
			const profileUrl = `${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}&header=77`;

			await page.goto(profileUrl, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(window.__TEST_READY));

			// 1. Clean initial load: tablist inside viewport, static save bar, 0px pillar clipping, 0px radius
			const cleanMetrics = await page.evaluate(() => {
				const tablist = document.querySelector('[role="tablist"]');
				const tlRect = tablist?.getBoundingClientRect();
				const saveBar = document.getElementById('profile-sticky-save-bar');
				const pillars = Array.from(
					document.querySelectorAll(
						'section[aria-labelledby="profile-heading"] .grid > button[data-readiness-pillar]'
					)
				)
					.filter((el) => /Discovery|Medical|Contacts|Bracelets/i.test(el.textContent || ''))
					.map((el) => ({
						text: (el.textContent || '').trim().replace(/\s+/g, ' '),
						clientWidth: el.clientWidth,
						scrollWidth: el.scrollWidth
					}));
				const hasRounded = Array.from(document.querySelectorAll('#app *')).some(
					(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
				);
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					tablistTop: tlRect?.top ?? -1,
					tablistBottom: tlRect?.bottom ?? 9999,
					saveBarPosition: saveBar ? getComputedStyle(saveBar).position : '',
					pillars,
					hasRounded
				};
			});

			assert.equal(cleanMetrics.docScrollWidth <= cleanMetrics.viewportWidth, true);
			assert.ok(
				cleanMetrics.tablistTop >= 77 && cleanMetrics.tablistBottom <= cleanMetrics.viewportHeight,
				`Expected tablist inside ${viewport.width}x${viewport.height}, got top=${cleanMetrics.tablistTop} bottom=${cleanMetrics.tablistBottom}`
			);
			assert.equal(cleanMetrics.saveBarPosition, 'static');
			assert.equal(cleanMetrics.pillars.length, 4);
			for (const pillar of cleanMetrics.pillars) {
				assert.ok(
					pillar.scrollWidth <= pillar.clientWidth,
					`Readiness pillar clipped at ${viewport.width}x${viewport.height}: ${JSON.stringify(pillar)}`
				);
			}
			assert.equal(cleanMetrics.hasRounded, false);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width !== 360) {
				await page.screenshot({
					path: `/tmp/profile-mobile-clean-${viewport.width}x${viewport.height}.png`
				});
			}

			// 2. Activating Emergency ID keeps tablist >= 77px, QR button unclipped, and readiness tiles + keyboard roving tabs working
			await page.locator('#tab-road-id').click();
			await waitForScrollSettle(page);
			const roadIdCheck = await page.evaluate(() => {
				const tablist = document.querySelector('[role="tablist"]');
				const qrBtn = Array.from(document.querySelectorAll('button')).find((btn) =>
					/Generate Digital QR Code/i.test(btn.textContent || '')
				);
				return {
					tablistTop: tablist?.getBoundingClientRect().top ?? -1,
					panelHidden: document.getElementById('panel-road-id')?.hidden ?? true,
					qrClientWidth: qrBtn?.clientWidth ?? 0,
					qrScrollWidth: qrBtn?.scrollWidth ?? 9999
				};
			});
			assert.ok(
				roadIdCheck.tablistTop >= 77,
				`Expected #road-id tablist top >= 77 at ${viewport.width}x${viewport.height}, got ${roadIdCheck.tablistTop}`
			);
			assert.equal(roadIdCheck.panelHidden, false);
			assert.ok(
				roadIdCheck.qrClientWidth > 0 && roadIdCheck.qrScrollWidth <= roadIdCheck.qrClientWidth,
				`Generate Digital QR Code clipped at ${viewport.width}x${viewport.height}`
			);

			if (viewport.width === 375) {
				await page.locator('button[data-readiness-pillar="contacts"]').click();
				await waitForScrollSettle(page);
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'road-id-contacts');
				await page.locator('button[data-readiness-pillar="discovery"]').click();
				await waitForScrollSettle(page);
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'essentials-heading');
				await page.locator('#tab-road-id').focus();
				await page.keyboard.press('Home');
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-profile');
				await page.keyboard.press('ArrowRight');
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-sms');
				await page.keyboard.press('End');
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-road-id');
				await page.keyboard.press('ArrowLeft');
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-sms');
			}

			// 3. Direct /profile#sms navigation keeps tablist >= 77px and all coarse SMS controls >= 44px
			const smsPage = await context.newPage();
			await smsPage.goto(`${profileUrl}#sms`, { waitUntil: 'networkidle' });
			await smsPage.waitForFunction(() => Boolean(window.__TEST_READY));
			await waitForScrollSettle(smsPage);
			const smsHashMetrics = await smsPage.evaluate(() => {
				const tablist = document.querySelector('[role="tablist"]');
				const panelSms = document.getElementById('panel-sms');
				const controls = Array.from(
					panelSms?.querySelectorAll('a, input[role="switch"], input[type="checkbox"]') ?? []
				).map((el) => ({
					tag: el.tagName,
					id: el.id || el.textContent?.trim() || '',
					height: el.getBoundingClientRect().height
				}));
				return {
					tablistTop: tablist?.getBoundingClientRect().top ?? -1,
					controls
				};
			});
			assert.ok(
				smsHashMetrics.tablistTop >= 77,
				`Expected /profile#sms tablist top >= 77 at ${viewport.width}x${viewport.height}, got ${smsHashMetrics.tablistTop}`
			);
			assert.ok(smsHashMetrics.controls.length >= 8);
			for (const ctrl of smsHashMetrics.controls) {
				assert.ok(
					ctrl.height >= 44,
					`Expected >=44px SMS control on /profile#sms (${ctrl.id}), got ${ctrl.height}`
				);
			}
			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width === 375) {
				await smsPage.screenshot({ path: '/tmp/profile-mobile-sms-hash-375x667.png' });
			}
			await smsPage.close();

			// 4. Cross-tab saveProfile validation from Profile tab: invalid SMS phone, consent box, and contact draft
			await page.goto(profileUrl, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(window.__TEST_READY));
			await page.locator('#tab-sms').click();
			await page.locator('#sms-separate-phone-switch').click();
			await page.locator('#sms-mobile-phone').fill('123');
			await page
				.locator('#panel-sms')
				.getByRole('switch', { name: /Ride reminders/i })
				.click();
			await page.locator('#tab-profile').click();
			await page.locator('#profile-unified-save-button').click();
			await waitForScrollSettle(page);

			const checkCenteredAndFocused = async (expectedTabId, expectedFieldId) => {
				const metrics = await page.evaluate((fieldId) => {
					const el = document.getElementById(fieldId);
					const rect = el?.getBoundingClientRect();
					const saveBar = document.getElementById('profile-sticky-save-bar');
					const sbRect = saveBar?.getBoundingClientRect();
					return {
						selectedTabId: document.querySelector('[role="tab"][aria-selected="true"]')?.id ?? '',
						activeElementId: document.activeElement?.id ?? '',
						saveBarPosition: saveBar ? getComputedStyle(saveBar).position : '',
						top: rect?.top ?? -1,
						bottom: rect?.bottom ?? 9999,
						center: rect ? (rect.top + rect.bottom) / 2 : -1,
						viewportHeight: window.innerHeight,
						saveBarTop: sbRect?.top ?? window.innerHeight
					};
				}, expectedFieldId);
				assert.equal(metrics.selectedTabId, expectedTabId);
				assert.equal(metrics.activeElementId, expectedFieldId);
				assert.equal(metrics.saveBarPosition, 'sticky');
				assert.ok(
					metrics.top >= 77 && metrics.bottom <= metrics.saveBarTop,
					`Expected ${expectedFieldId} unobstructed at ${viewport.width}x${viewport.height}, got ${JSON.stringify(metrics)}`
				);
				assert.ok(
					Math.abs(metrics.center - metrics.viewportHeight / 2) <= 75,
					`Expected ${expectedFieldId} centered near ${metrics.viewportHeight / 2}, got ${metrics.center}`
				);
			};

			await checkCenteredAndFocused('tab-sms', 'sms-mobile-phone');

			// Valid SMS phone, missing consent checkbox -> centers & focuses #sms-consent-checkbox
			await page.locator('#sms-mobile-phone').fill('(480) 555-0144');
			await page.locator('#tab-profile').click();
			await page.locator('#profile-unified-save-button').click();
			await waitForScrollSettle(page);
			await checkCenteredAndFocused('tab-sms', 'sms-consent-checkbox');

			// Check consent, leave partial emergency contact draft -> centers & focuses #new-emergency-contact-phone
			await page.locator('#sms-consent-checkbox').check();
			await page.locator('#tab-road-id').click();
			await page.locator('#new-emergency-contact-name').fill('Jordan Contact');
			await page.locator('#tab-profile').click();
			await page.locator('#profile-unified-save-button').click();
			await waitForScrollSettle(page);
			await checkCenteredAndFocused('tab-road-id', 'new-emergency-contact-phone');

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width === 375) {
				await page.screenshot({ path: '/tmp/profile-mobile-validation-focus-375x667.png' });
			}

			await context.close();
		}

		// Also verify prefers-reduced-motion: reduce uses instant scroll without delay
		const rmContext = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			isMobile: true,
			reducedMotion: 'reduce'
		});
		const rmPage = await rmContext.newPage();
		await rmPage.goto(`${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}&header=77`, {
			waitUntil: 'networkidle'
		});
		await rmPage.waitForFunction(() => Boolean(window.__TEST_READY));
		await rmPage.locator('#tab-road-id').click();
		await rmPage.locator('#new-emergency-contact-name').fill('Reduced Motion');
		await rmPage.locator('#tab-profile').click();
		await rmPage.locator('#profile-unified-save-button').click();
		const rmInstant = await rmPage.evaluate(() => {
			const el = document.getElementById('new-emergency-contact-phone');
			const r = el?.getBoundingClientRect();
			return {
				activeId: document.activeElement?.id ?? '',
				top: r?.top ?? -1,
				bottom: r?.bottom ?? 9999
			};
		});
		assert.equal(rmInstant.activeId, 'new-emergency-contact-phone');
		assert.ok(rmInstant.top >= 77 && rmInstant.bottom < 560);
		await rmContext.close();
	} finally {
		await browser.close();
	}
});

test('coarse-pointer SmsPreferencesSheet and SmsInlineSection size all links/switches/checkboxes >=44px, lock window.scrollY on open dialog, and restore overflow across all close/unmount paths', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const sheetFixtureId = sharedHarness.registerFixture('sms-sheet', {});
		const inlineFixtureId = sharedHarness.registerFixture('sms-inline', {
			categories: [
				{
					key: 'volunteer_reminders',
					label: 'Volunteer shift reminders',
					description: 'Upcoming shifts you sign up for.'
				},
				{
					key: 'admin_messages',
					label: 'Coordinator updates',
					description: 'Messages from event organizers.'
				}
			],
			preferences: {
				phone: '+14805550199',
				status: 'unsubscribed',
				volunteer_reminders: false,
				admin_messages: false
			},
			selected: { volunteer_reminders: true },
			phone: '(480) 555-0199',
			consentChecked: false,
			showPhoneInput: true,
			standalone: true
		});

		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		]) {
			const context = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();

			await page.route('**/api/sms/preferences', async (route) => {
				if (route.request().method() === 'GET') {
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({
							preferences: {
								phone: '+14805550199',
								status: 'unsubscribed',
								ride_reminders: false,
								admin_messages: false
							},
							consentText:
								'By checking this box, I agree to receive recurring 3 Feet Please SMS messages about the categories I select. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help. Additional disclosure paragraph to ensure vertical dialog overflow on compact mobile screens.'
						})
					});
					return;
				}
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						preferences: {
							phone: '+14805550199',
							status: 'active',
							ride_reminders: true,
							admin_messages: false
						}
					})
				});
			});

			await page.goto(`${sharedHarness.baseUrl}/__test/sms-sheet?id=${sheetFixtureId}&header=77`, {
				waitUntil: 'networkidle'
			});
			await page.waitForFunction(() => Boolean(window.__TEST_READY));
			await page.waitForSelector('button[aria-haspopup="dialog"]:not([disabled])');

			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
				window.scrollTo(0, 180);
			});

			// Banner presents a single action without duplicating /profile#sms or full START instructions
			const bannerMetrics = await page.evaluate(() => {
				const section = document.querySelector('#app section');
				return {
					profileLinks: section?.querySelectorAll('a[href="/profile#sms"]').length ?? 0,
					mentionsStart: /Reply START/i.test(section?.textContent || '')
				};
			});
			assert.equal(bannerMetrics.profileLinks, 0);
			assert.equal(bannerMetrics.mentionsStart, false);

			await page.locator('button[aria-haspopup="dialog"]').click();

			// Collapsed state (both switches off): enrollment fields hidden, submit hint wired via aria-describedby, >=44px touch targets
			const collapsedMetrics = await page.evaluate(() => {
				const dialog = document.querySelector('dialog[open]');
				const submitBtn = dialog?.querySelector('button[type="submit"]');
				const hintId = submitBtn?.getAttribute('aria-describedby') || '';
				const hintEl = hintId ? document.getElementById(hintId) : null;
				const controls = Array.from(
					document.querySelectorAll(
						'#app a, #app input[role="switch"], #app input[type="checkbox"]'
					)
				).map((el) => {
					const r = el.getBoundingClientRect();
					return {
						tag: el.tagName,
						label: (el.textContent || el.className || '').trim().slice(0, 32),
						width: r.width,
						height: r.height
					};
				});
				const hasRounded = Array.from(document.querySelectorAll('#app *')).some(
					(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
				);
				return {
					dialogOpen: Boolean(dialog),
					htmlOverflow: document.documentElement.style.overflow,
					scrollYBeforeWheel: window.scrollY,
					hasPhoneInput: Boolean(dialog?.querySelector('input[type="tel"]')),
					hasConsentBox: Boolean(dialog?.querySelector('input.sms-consent-box')),
					hasProfileFooterLink: Boolean(dialog?.querySelector('a[href="/profile#sms"]')),
					submitDisabled: Boolean(submitBtn?.hasAttribute('disabled')),
					hintText: hintEl?.textContent?.trim() || '',
					controls,
					hasRounded
				};
			});

			assert.equal(collapsedMetrics.dialogOpen, true);
			assert.equal(collapsedMetrics.htmlOverflow, 'hidden');
			assert.equal(collapsedMetrics.hasRounded, false);
			assert.equal(collapsedMetrics.hasPhoneInput, false);
			assert.equal(collapsedMetrics.hasConsentBox, false);
			assert.equal(collapsedMetrics.hasProfileFooterLink, true);
			assert.equal(collapsedMetrics.submitDisabled, true);
			assert.match(collapsedMetrics.hintText, /Turn on at least one alert/i);
			assert.ok(collapsedMetrics.controls.length >= 3);
			for (const ctrl of collapsedMetrics.controls) {
				assert.ok(
					ctrl.height >= 44,
					`Expected >=44px collapsed control in SmsPreferencesSheet at ${viewport.width}x${viewport.height}: ${JSON.stringify(ctrl)}`
				);
			}

			// Expanded enrollment state (turn on Ride reminders): enrollment fields render, hint updates, >=44px touch targets
			await page.locator('dialog input[role="switch"]').first().click();

			const expandedMetrics = await page.evaluate(() => {
				const dialog = document.querySelector('dialog[open]');
				const submitBtn = dialog?.querySelector('button[type="submit"]');
				const hintId = submitBtn?.getAttribute('aria-describedby') || '';
				const hintEl = hintId ? document.getElementById(hintId) : null;
				const controls = Array.from(
					document.querySelectorAll(
						'#app a, #app input[role="switch"], #app input[type="checkbox"]'
					)
				).map((el) => {
					const r = el.getBoundingClientRect();
					return {
						tag: el.tagName,
						label: (el.textContent || el.className || '').trim().slice(0, 32),
						width: r.width,
						height: r.height
					};
				});
				const hasRounded = Array.from(document.querySelectorAll('#app *')).some(
					(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
				);
				return {
					hasPhoneInput: Boolean(dialog?.querySelector('input[type="tel"]')),
					hasConsentBox: Boolean(dialog?.querySelector('input.sms-consent-box')),
					submitDisabled: Boolean(submitBtn?.hasAttribute('disabled')),
					hintText: hintEl?.textContent?.trim() || '',
					controls,
					hasRounded
				};
			});

			assert.equal(expandedMetrics.hasPhoneInput, true);
			assert.equal(expandedMetrics.hasConsentBox, true);
			assert.equal(expandedMetrics.submitDisabled, true);
			assert.match(expandedMetrics.hintText, /consent/i);
			assert.equal(expandedMetrics.hasRounded, false);
			assert.ok(expandedMetrics.controls.length >= 6);
			for (const ctrl of expandedMetrics.controls) {
				assert.ok(
					ctrl.height >= 44,
					`Expected >=44px expanded control in SmsPreferencesSheet at ${viewport.width}x${viewport.height}: ${JSON.stringify(ctrl)}`
				);
			}

			// Preserves phone and consent state when toggling switch off and back on in the same dialog session
			await page.locator('dialog input[type="tel"]').fill('(480) 555-0144');
			await page.locator('dialog input.sms-consent-box').check();
			await page.locator('dialog input[role="switch"]').first().click();
			await page.locator('dialog input[role="switch"]').first().click();
			assert.equal(await page.locator('dialog input[type="tel"]').inputValue(), '(480) 555-0144');
			assert.equal(await page.locator('dialog input.sms-consent-box').isChecked(), true);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width === 375) {
				await page.screenshot({ path: '/tmp/sms-preferences-sheet-mobile-375x667.png' });
			}

			// Scrolling the open SMS modal moves window.scrollY by 0px
			await page.mouse.move(viewport.width / 2, viewport.height / 2);
			await page.mouse.wheel(0, 500);
			await page.mouse.wheel(0, -500);
			await page.waitForTimeout(80);
			const scrollYAfterWheel = await page.evaluate(() => window.scrollY);
			assert.equal(scrollYAfterWheel - collapsedMetrics.scrollYBeforeWheel, 0);

			// 1. Close button restores prior document.documentElement.style.overflow ('clip')
			await page.getByRole('button', { name: 'Close SMS preferences' }).click();
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// 2. Escape (cancel) restores overflow
			await page.locator('button[aria-haspopup="dialog"]').click();
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.keyboard.press('Escape');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// 3. Backdrop click restores overflow
			await page.locator('button[aria-haspopup="dialog"]').click();
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.mouse.click(2, 2);
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// 4. Save submission restores overflow
			await page.locator('button[aria-haspopup="dialog"]').click();
			await page.locator('dialog input[role="switch"]').first().click();
			await page.locator('dialog input.sms-consent-box').check();
			await page.locator('dialog button[type="submit"]').click();
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// 5. Opt-out state hides enrollment fields, explains phone preservation, and keeps Turn off ride SMS enabled
			await page.locator('button[aria-haspopup="dialog"]').click();
			await page.locator('dialog input[role="switch"]').first().click();
			const optOutMetrics = await page.evaluate(() => {
				const dialog = document.querySelector('dialog[open]');
				const submitBtn = dialog?.querySelector('button[type="submit"]');
				return {
					hasPhoneInput: Boolean(dialog?.querySelector('input[type="tel"]')),
					hasConsentBox: Boolean(dialog?.querySelector('input.sms-consent-box')),
					submitDisabled: Boolean(submitBtn?.hasAttribute('disabled')),
					submitLabel: submitBtn?.textContent?.trim() || '',
					bodyText: dialog?.textContent || ''
				};
			});
			assert.equal(optOutMetrics.hasPhoneInput, false);
			assert.equal(optOutMetrics.hasConsentBox, false);
			assert.equal(optOutMetrics.submitDisabled, false);
			assert.equal(optOutMetrics.submitLabel, 'Turn off ride SMS');
			assert.match(optOutMetrics.bodyText, /without changing your saved phone number/i);

			// 6. Unmounting while open restores overflow
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SMS_SHEET());
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// Verify SmsInlineSection coarse-pointer touch targets >= 44px and 0px horizontal overflow
			const inlinePage = await context.newPage();
			await inlinePage.goto(
				`${sharedHarness.baseUrl}/__test/sms-inline?id=${inlineFixtureId}&header=77`,
				{ waitUntil: 'networkidle' }
			);
			await inlinePage.waitForFunction(() => Boolean(window.__TEST_READY));
			const inlineMetrics = await inlinePage.evaluate(() => {
				const controls = Array.from(
					document.querySelectorAll('#app a, #app input[type="checkbox"]')
				).map((el) => {
					const r = el.getBoundingClientRect();
					return {
						tag: el.tagName,
						label: (el.textContent || el.className || '').trim().slice(0, 32),
						width: r.width,
						height: r.height
					};
				});
				const hasRounded = Array.from(document.querySelectorAll('#app *')).some(
					(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
				);
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					controls,
					hasRounded
				};
			});
			assert.equal(inlineMetrics.docScrollWidth <= inlineMetrics.viewportWidth, true);
			assert.equal(inlineMetrics.hasRounded, false);
			assert.ok(inlineMetrics.controls.length >= 6);
			for (const ctrl of inlineMetrics.controls) {
				assert.ok(
					ctrl.height >= 44,
					`Expected >=44px control in SmsInlineSection at ${viewport.width}x${viewport.height}: ${JSON.stringify(ctrl)}`
				);
			}
			await inlinePage.close();
			await context.close();
		}
	} finally {
		await browser.close();
	}
});

test('/profile#sms gates inactive switches, renders flat paused and STOP guidance, and focuses offending tabs on client and HTTP 400/409 errors', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	const harness = sharedHarness;
	if (!browser || !harness) return;

	/** @param {'paused' | 'unsubscribed'} status */
	const makeInactiveProfileFixture = (status) =>
		harness.registerFixture('profile', {
			currentUser: {
				id: `00000000-0000-4000-8000-0000000003${status === 'paused' ? '01' : '02'}`,
				email: `${status}@3fp.org`,
				user_metadata: { full_name: 'Jordan Marquez' }
			},
			profile: {
				user_id: `00000000-0000-4000-8000-0000000003${status === 'paused' ? '01' : '02'}`,
				full_name: 'Jordan Marquez',
				email: `${status}@3fp.org`,
				phone: '+14805550177',
				avatar_url: '',
				bio: 'Tempe commuter'
			},
			context: {
				location: 'Tempe, AZ',
				home_location: { label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 },
				interests: ['Commuting'],
				recommendation_focus: ['rides']
			},
			recommendationOptions: [
				{ value: 'rides', label: 'Community Rides', description: 'Local rides.' }
			],
			interestSuggestions: ['Commuting', 'Gravel'],
			smsPreferences: {
				phone: '+14805550177',
				status,
				ride_reminders: true,
				volunteer_reminders: true,
				admin_messages: true,
				bike_valet_messages: true
			},
			hasSmsSubscription: true,
			roadIdProfile: {
				user_id: `00000000-0000-4000-8000-0000000003${status === 'paused' ? '01' : '02'}`,
				full_name: null,
				phone: null,
				has_explicit_name: false,
				has_explicit_phone: false,
				blood_type: 'O+',
				allergies: 'Latex',
				medication: 'None known'
			},
			safetyProfile: {
				blood_type: 'O+',
				allergies: 'Latex',
				medication: 'None known'
			},
			emergencyContacts: [
				{
					id: 1,
					contact_name: 'Sam Marquez',
					contact_phone: '+14805550188',
					contact_relationship: 'Partner'
				}
			],
			linkedCodes: [{ code: 'BAND2026', created_at: '2026-11-01T00:00:00Z' }],
			claimedCode: null,
			claimStatus: null,
			publicOrigin: 'https://3fp.org'
		});

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();

		// 1. Paused subscription: all 4 category switches render unchecked with square flat paused callout
		const pausedFixtureId = makeInactiveProfileFixture('paused');
		await page.goto(`${harness.baseUrl}/__test/profile?id=${pausedFixtureId}#sms`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		const smsPanel = page.locator('#panel-sms');
		await smsPanel.waitFor({ state: 'visible' });

		const pausedStatusCallout = smsPanel.locator('[role="status"]');
		await pausedStatusCallout.waitFor({ state: 'visible' });
		const pausedText = await pausedStatusCallout.innerText();
		assert.match(pausedText, /SMS updates paused/i);
		assert.match(pausedText, /Select at least one category, check consent below, and save/i);

		const pausedRadius = await pausedStatusCallout.evaluate(
			(el) => getComputedStyle(el).borderRadius
		);
		assert.equal(pausedRadius, '0px', 'Paused status callout must use 0px square Lane Lines edges');
		assert.equal(await page.locator('#profile-unified-save-button').count(), 1);

		const categoryNames = [
			/Ride reminders/i,
			/Volunteer shift reminders/i,
			/Ride and volunteer admin messages/i,
			/Bike valet coordination/i
		];
		for (const label of categoryNames) {
			const toggle = smsPanel.getByRole('switch', { name: label });
			assert.equal(await toggle.isChecked(), false);
			assert.equal(await toggle.getAttribute('aria-checked'), 'false');
		}
		assert.equal(
			await smsPanel.getByRole('checkbox', { name: /I agree to receive recurring/i }).isChecked(),
			false
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/profile-sms-paused.png' });
		}

		// 2. Unsubscribed (STOP) subscription: all 4 category switches unchecked, updated STOP guidance,
		//    off-tab zero-category consent client validation focuses #tab-sms, and server 400/409 focus targetTab
		const stopFixtureId = makeInactiveProfileFixture('unsubscribed');
		let nextServerOutcome = /** @type {'ok' | 'road-id-400' | 'sms-409'} */ ('road-id-400');
		let putCalls = 0;

		await page.route('**/api/profile', async (route) => {
			if (route.request().method() !== 'PUT') {
				await route.continue();
				return;
			}
			putCalls += 1;
			const reqBody = route.request().postDataJSON();
			if (nextServerOutcome === 'road-id-400') {
				await route.fulfill({
					status: 400,
					contentType: 'application/json',
					body: JSON.stringify({
						error: 'Enter a valid emergency contact phone number.',
						targetTab: 'road-id'
					})
				});
				return;
			}
			if (nextServerOutcome === 'sms-409') {
				await route.fulfill({
					status: 409,
					contentType: 'application/json',
					body: JSON.stringify({
						error: 'That mobile number is already associated with another account.',
						targetTab: 'sms'
					})
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					profile: {
						user_id: '00000000-0000-4000-8000-000000000302',
						full_name: reqBody.full_name,
						email: 'unsubscribed@3fp.org',
						phone: '+14805550177',
						avatar_url: '',
						bio: reqBody.bio
					},
					context: {
						location: 'Tempe, AZ',
						home_location: { label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 },
						interests: ['Commuting'],
						recommendation_focus: ['rides']
					},
					smsPreferences: {
						phone: '+14805550177',
						status: 'unsubscribed',
						ride_reminders: true,
						volunteer_reminders: true,
						admin_messages: true,
						bike_valet_messages: true
					},
					hasSmsSubscription: true,
					roadIdProfile: {
						user_id: '00000000-0000-4000-8000-000000000302',
						full_name: null,
						phone: null,
						has_explicit_name: false,
						has_explicit_phone: false,
						blood_type: 'O+',
						allergies: reqBody.safety.allergies,
						medication: 'None known'
					},
					safetyProfile: {
						blood_type: 'O+',
						allergies: reqBody.safety.allergies,
						medication: 'None known'
					},
					emergencyContacts: reqBody.safety.emergency_contacts,
					linkedCodes: [{ code: 'BAND2026', created_at: '2026-11-01T00:00:00Z' }]
				})
			});
		});

		await page.goto(`${harness.baseUrl}/__test/profile?id=${stopFixtureId}#sms`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		const stopStatusCallout = smsPanel.locator('[role="status"]');
		await stopStatusCallout.waitFor({ state: 'visible' });
		const stopText = await stopStatusCallout.innerText();
		assert.match(stopText, /SMS opted out via STOP/i);
		assert.match(stopText, /select at least one category, check consent below, and save/i);
		for (const label of categoryNames) {
			assert.equal(await smsPanel.getByRole('switch', { name: label }).isChecked(), false);
		}

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/profile-sms-unsubscribed.png' });
		}

		// Check consent with zero categories, move to Emergency ID tab, and click Save -> client focuses the first category
		const consentCheckbox = smsPanel.getByRole('checkbox', {
			name: /I agree to receive recurring/i
		});
		await consentCheckbox.check();
		await page.locator('#tab-road-id').click();
		await page.locator('#panel-road-id').waitFor({ state: 'visible' });

		await page.locator('#profile-unified-save-button').click();
		await smsPanel.waitFor({ state: 'visible' });
		assert.equal(putCalls, 0, 'Client zero-category consent check must block PUT /api/profile');
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'sms-ride-reminders',
			'Off-tab client SMS validation must focus the first category'
		);
		assert.match(
			await page.locator('[role="alert"]').first().innerText(),
			/at least one SMS category/i
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/profile-sms-zero-category-validation.png' });
		}

		// Uncheck consent and make a Profile edit while staying on #panel-profile; server HTTP 400 with targetTab: 'road-id' switches & focuses #tab-road-id
		await consentCheckbox.uncheck();
		await page.locator('#tab-profile').click();
		await page.locator('#panel-profile').waitFor({ state: 'visible' });
		await page.locator('#panel-profile textarea').fill('Updated Tempe commuter bio');

		nextServerOutcome = 'road-id-400';
		await page.locator('#profile-unified-save-button').click();
		await page.locator('#panel-road-id').waitFor({ state: 'visible' });
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'tab-road-id',
			'Off-tab server HTTP 400 must switch to targetTab and transfer keyboard focus'
		);

		// From #panel-road-id, server HTTP 409 switches & focuses #tab-sms
		nextServerOutcome = 'sms-409';
		await page.locator('#profile-unified-save-button').click();
		await smsPanel.waitFor({ state: 'visible' });
		assert.equal(
			await page.evaluate(() => document.activeElement?.id),
			'sms-separate-phone-switch',
			'Off-tab server HTTP 409 must focus the SMS phone control'
		);

		// Saving Emergency ID allergy edits from #panel-road-id while unsubscribed succeeds with HTTP 200 and keeps switches unchecked
		await page.locator('#tab-road-id').click();
		await page.locator('#panel-road-id').waitFor({ state: 'visible' });
		await page.locator('#panel-road-id').getByRole('button', { name: 'Penicillin' }).click();
		nextServerOutcome = 'ok';
		await page.locator('#profile-unified-save-button').click();
		await page.waitForFunction(() =>
			document.body.innerText
				.toLowerCase()
				.includes('profile, sms preferences, and emergency id saved.')
		);

		await page.locator('#tab-sms').click();
		await smsPanel.waitFor({ state: 'visible' });
		for (const label of categoryNames) {
			assert.equal(await smsPanel.getByRole('switch', { name: label }).isChecked(), false);
		}

		await context.close();
	} finally {
		await browser.close();
	}
});

test('/messages shows live eligibility tags, cancelled outbox replies with reasons, inline REPLIES BLOCKED banner, and disabled composer', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const fixtureId = sharedHarness.registerFixture('messages', {
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			canManageSms: true,
			threads: [
				{
					id: 'thread-unsub-1',
					user_id: 'vol-user-1',
					phone_e164: '+14805550148',
					formatted_phone: '(480) 555-0148',
					participant_name: 'Maya Morales',
					participant_role: 'Volunteer',
					volunteer_event_id: 'vol-event-1',
					context_title: 'Tempe Bike Count',
					context_href: '/volunteer/tempe-bike-count/manage',
					context_link_label: 'Open volunteer event',
					status: 'closed',
					reply_eligibility: {
						can_reply: false,
						reason: 'unsubscribed',
						subscription_status: 'unsubscribed',
						required_category: 'admin_messages'
					},
					last_message_at: '2026-12-07T18:18:00.000Z',
					last_activity_at: '2026-12-07T18:18:00.000Z',
					messages: [
						{
							id: 'outbox:cancelled-1',
							outbox_id: 'cancelled-1',
							thread_id: 'thread-unsub-1',
							direction: 'outbound',
							kind: 'admin',
							body: 'Shift check-in moves to the north tent at 7:45 AM. Reply STOP to opt out.',
							status: 'cancelled',
							provider_status: 'cancelled',
							last_error: 'Cancelled after STOP request.',
							created_at: '2026-12-07T18:16:00.000Z',
							from_outbox: true
						},
						{
							id: 'msg-stop-in',
							thread_id: 'thread-unsub-1',
							direction: 'inbound',
							kind: 'opt_out',
							body: 'STOP',
							provider_status: 'received',
							created_at: '2026-12-07T18:18:00.000Z'
						},
						{
							id: 'msg-stop-auto',
							thread_id: 'thread-unsub-1',
							direction: 'outbound',
							kind: 'auto_reply',
							body: '3FP: You are unsubscribed and will receive no further messages. Reply START to rejoin.',
							provider_status: 'auto_reply',
							created_at: '2026-12-07T18:18:05.000Z'
						}
					]
				},
				{
					id: 'thread-catoff-2',
					user_id: 'rider-user-2',
					phone_e164: '+14805550192',
					formatted_phone: '(480) 555-0192',
					participant_name: 'Devon Park',
					participant_role: 'Rider',
					activity_event_id: 'ride-event-2',
					context_title: 'Sunday Canal Cruise',
					context_href: '/ride/sunday-canal-cruise',
					context_link_label: 'Open ride',
					status: 'open',
					reply_eligibility: {
						can_reply: false,
						reason: 'category_disabled',
						subscription_status: 'active',
						required_category: 'admin_messages'
					},
					last_message_at: '2026-12-07T17:45:00.000Z',
					last_activity_at: '2026-12-07T17:45:00.000Z',
					messages: [
						{
							id: 'msg-catoff-in',
							thread_id: 'thread-catoff-2',
							direction: 'inbound',
							kind: 'system',
							body: 'Is the canal path open?',
							provider_status: 'received',
							created_at: '2026-12-07T17:45:00.000Z'
						}
					]
				},
				{
					id: 'thread-valet-3',
					user_id: 'guest-user-3',
					phone_e164: '+14805550114',
					formatted_phone: '(480) 555-0114',
					participant_name: 'Elena Chen',
					participant_role: 'Valet guest',
					bike_valet_reference: 'BV-204',
					context_title: 'Claim BV-204',
					status: 'open',
					reply_eligibility: {
						can_reply: true,
						reason: 'eligible',
						subscription_status: 'active',
						required_category: 'bike_valet_messages'
					},
					last_message_at: '2026-12-07T17:42:00.000Z',
					last_activity_at: '2026-12-07T17:42:00.000Z',
					messages: [
						{
							id: 'msg-valet-in',
							thread_id: 'thread-valet-3',
							direction: 'inbound',
							kind: 'system',
							body: 'Heading back to bike valet now.',
							provider_status: 'received',
							created_at: '2026-12-07T17:42:00.000Z'
						}
					]
				}
			]
		});

		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();

		await page.route('**/api/sms/threads/thread-valet-3/messages', async (route) => {
			await route.fulfill({
				status: 429,
				contentType: 'application/json',
				body: JSON.stringify({
					error: 'This recipient has reached the daily SMS limit. Try again tomorrow.'
				})
			});
		});

		await page.goto(`${sharedHarness.baseUrl}/__test/messages?id=${fixtureId}`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		const aside = page.locator('aside[aria-label="SMS conversations"]');
		const pane = page.locator('section[aria-label="Selected SMS conversation"]');

		// Left list shows UNSUBSCRIBED and CATEGORY OFF tags
		const asideText = await aside.innerText();
		assert.match(asideText, /UNSUBSCRIBED/i);
		assert.match(asideText, /CATEGORY OFF/i);

		// Selected unsubscribed thread header shows UNSUBSCRIBED (not OPEN), cancelled message + reason, blocked banner, disabled composer
		const paneText = await pane.innerText();
		assert.match(paneText, /UNSUBSCRIBED/i);
		assert.match(paneText, /CANCELLED/i);
		assert.match(paneText, /Cancelled after STOP request\./);
		assert.match(paneText, /REPLIES BLOCKED:/i);
		assert.match(paneText, /3fp\.org\/profile#sms/);
		assert.equal(await page.locator('#sms-reply').isDisabled(), true);
		assert.equal(await pane.getByRole('button', { name: /Queue reply/i }).isDisabled(), true);

		// Verify 0px square geometry
		const hasRounded = await page.evaluate(() =>
			Array.from(document.querySelectorAll('#app *')).some(
				(el) => parseFloat(getComputedStyle(el).borderTopLeftRadius || '0') > 0
			)
		);
		assert.equal(hasRounded, false, 'Lane Lines square geometry must have 0px radius');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/sms-inbox-eligibility-blocked.png', fullPage: true });
		}

		// Switch to Category Off thread -> shows CATEGORY OFF tag and disabled composer
		await aside.getByRole('button', { name: /Devon Park/i }).click();
		await pane.getByRole('heading', { name: 'Devon Park' }).waitFor();
		assert.match(await pane.innerText(), /CATEGORY OFF/i);
		assert.equal(await page.locator('#sms-reply').isDisabled(), true);

		// Switch to eligible Valet Guest thread -> composer enabled; HTTP 429 keeps draft and shows plain-language alert
		await aside.getByRole('button', { name: /Elena Chen/i }).click();
		await pane.getByRole('heading', { name: 'Elena Chen' }).waitFor();
		assert.equal(await page.locator('#sms-reply').isDisabled(), false);
		await page.locator('#sms-reply').fill('Your bike is ready at rack B.');
		await pane.getByRole('button', { name: /Queue reply/i }).click();
		await pane.locator('[role="alert"]').waitFor();
		assert.match(await pane.locator('[role="alert"]').innerText(), /reached the daily SMS limit/i);
		assert.equal(
			await page.locator('#sms-reply').inputValue(),
			'Your bike is ready at rack B.',
			'Failed reply submit must preserve drafted message text'
		);

		await context.close();
	} finally {
		await browser.close();
	}
});

test('mobile /messages viewports (320x568, 375x667) bound inbox height, hide hero, scroll internally to newest message, wrap header metadata, and size Restore to composer >= 44px', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	try {
		const fixtureId = sharedHarness.registerFixture('messages', {
			currentUser: { id: 'host-mobile-1', email: 'host@3fp.org' },
			canManageSms: true,
			threads: [
				{
					id: 'thread-mobile-vol-1',
					user_id: 'vol-user-1',
					phone_e164: '+14805550192',
					formatted_phone: '(480) 555-0192',
					participant_name: 'Maya Lin',
					participant_role: 'Volunteer',
					volunteer_event_id: 'vol-event-1',
					volunteer_signup_id: 'signup-1',
					context_title: 'Tempe Town Lake Aid Station',
					context_href: '/volunteer/tempe-aid-station/manage',
					context_link_label: 'Open volunteer event',
					status: 'open',
					last_message_at: '2026-10-12T15:44:00.000Z',
					last_activity_at: '2026-10-12T15:44:00.000Z',
					messages: [
						{
							id: 'msg-m-1',
							thread_id: 'thread-mobile-vol-1',
							direction: 'inbound',
							kind: 'system',
							body: 'Good morning! Are we still setting up near the south boat ramp?',
							provider_status: 'received',
							created_at: '2026-10-12T15:10:00.000Z'
						},
						{
							id: 'msg-m-2',
							thread_id: 'thread-mobile-vol-1',
							direction: 'outbound',
							kind: 'admin',
							body: 'Yes, look for the neon green 3FP canopy by the 6th St path.',
							status: 'delivered',
							provider_status: 'delivered',
							created_at: '2026-10-12T15:14:00.000Z'
						},
						{
							id: 'msg-m-3',
							thread_id: 'thread-mobile-vol-1',
							direction: 'inbound',
							kind: 'system',
							body: 'Got it, bringing extra hydration jugs and the bike pump.',
							provider_status: 'received',
							created_at: '2026-10-12T15:20:00.000Z'
						},
						{
							id: 'msg-m-4',
							thread_id: 'thread-mobile-vol-1',
							direction: 'outbound',
							kind: 'admin',
							body: 'Awesome, thank you! We also have spare tubes at the check-in table.',
							status: 'delivered',
							provider_status: 'delivered',
							created_at: '2026-10-12T15:26:00.000Z'
						},
						{
							id: 'msg-m-5',
							thread_id: 'thread-mobile-vol-1',
							direction: 'inbound',
							kind: 'system',
							body: 'Parking is a little backed up near Rio Salado Pkwy.',
							provider_status: 'received',
							created_at: '2026-10-12T15:33:00.000Z'
						},
						{
							id: 'msg-m-6',
							thread_id: 'thread-mobile-vol-1',
							direction: 'inbound',
							kind: 'system',
							body: 'Running 5 mins late to the morning setup tent, see you soon!',
							provider_status: 'received',
							created_at: '2026-10-12T15:41:00.000Z'
						},
						{
							id: 'outbox:fail-mobile-1',
							outbox_id: 'fail-mobile-1',
							thread_id: 'thread-mobile-vol-1',
							direction: 'outbound',
							kind: 'admin',
							body: 'Check in at the 6th St tent by 7:45 AM. Reply STOP to opt out.',
							status: 'failed',
							provider_status: 'failed',
							last_error: 'Carrier rejected: destination unreachable (30005)',
							created_at: '2026-10-12T15:44:00.000Z',
							from_outbox: true
						}
					]
				},
				{
					id: 'thread-mobile-blocked-2',
					user_id: 'rider-user-2',
					phone_e164: '+16025550148',
					formatted_phone: '(602) 555-0148',
					participant_name: 'Jordan Alvarez',
					participant_role: 'Rider',
					activity_event_id: 'ride-event-2',
					context_title: 'Tuesday Loops Ride',
					context_href: '/ride/tuesday-loops',
					context_link_label: 'Open ride',
					status: 'open',
					reply_eligibility: {
						can_reply: false,
						reason: 'unsubscribed',
						subscription_status: 'unsubscribed',
						required_category: 'admin_messages'
					},
					last_message_at: '2026-10-12T14:20:00.000Z',
					last_activity_at: '2026-10-12T14:20:00.000Z',
					messages: [
						{
							id: 'msg-m-blocked-1',
							thread_id: 'thread-mobile-blocked-2',
							direction: 'inbound',
							kind: 'system',
							body: 'STOP',
							provider_status: 'received',
							created_at: '2026-10-12T14:20:00.000Z'
						}
					]
				}
			]
		});

		const viewports = [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		];

		for (const viewport of viewports) {
			const context = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();

			await page.route('**/api/sms/threads/thread-mobile-vol-1/messages', async (route) => {
				const reqBody = route.request().postDataJSON();
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({
						queued: true,
						duplicate: false,
						threadId: 'thread-mobile-vol-1',
						message: {
							id: 'outbox:mobile-new-1',
							outbox_id: 'mobile-new-1',
							thread_id: 'thread-mobile-vol-1',
							direction: 'outbound',
							kind: 'admin',
							body: `${reqBody.body} Reply STOP to opt out.`,
							status: 'queued',
							provider_status: 'queued',
							last_error: null,
							created_at: '2026-10-12T15:46:00.000Z',
							from_outbox: true
						}
					})
				});
			});

			await page.goto(`${sharedHarness.baseUrl}/__test/messages?id=${fixtureId}&header=56`, {
				waitUntil: 'networkidle'
			});
			await page.waitForFunction(() => Boolean(window.__TEST_READY));

			// Hero heading is visible on the mobile conversation list before opening a thread
			assert.equal(await page.locator('#inbox-heading').isVisible(), true);

			// Open Maya Lin conversation
			await page
				.locator('aside[aria-label="SMS conversations"]')
				.getByRole('button', { name: /Maya Lin/i })
				.click();

			const conversationSection = page.locator('section[aria-label="Selected SMS conversation"]');
			await conversationSection.getByRole('heading', { name: 'Maya Lin' }).waitFor();

			// Hero header is hidden on mobile while a conversation is open
			assert.equal(
				await page.locator('#inbox-heading').isVisible(),
				false,
				`Top hero header must hide on ${viewport.width}x${viewport.height} when thread is open`
			);

			const metrics = await page.evaluate(() => {
				const section = document.querySelector('section[aria-label="Selected SMS conversation"]');
				const convHeader = section?.querySelector('header');
				const backBtn = Array.from(convHeader?.querySelectorAll('button') ?? []).find((btn) =>
					/Conversations/i.test(btn.textContent || '')
				);
				const heading = convHeader?.querySelector('h2');
				const metaBlock = heading?.parentElement?.parentElement;
				const msgList = section?.querySelector('div.overflow-y-auto');
				const replyInput = document.getElementById('sms-reply');
				const restoreBtn = Array.from(section?.querySelectorAll('button') ?? []).find((btn) =>
					/Restore to composer/i.test(btn.textContent || '')
				);
				const headerStyle = convHeader ? getComputedStyle(convHeader) : null;
				const headerInnerWidth = convHeader
					? convHeader.clientWidth -
						parseFloat(headerStyle?.paddingLeft || '0') -
						parseFloat(headerStyle?.paddingRight || '0')
					: 0;
				return {
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					docScrollWidth: document.documentElement.scrollWidth,
					windowScrollY: window.scrollY,
					replyRect: replyInput?.getBoundingClientRect().toJSON() ?? null,
					backBtnRect: backBtn?.getBoundingClientRect().toJSON() ?? null,
					metaRect: metaBlock?.getBoundingClientRect().toJSON() ?? null,
					headerInnerWidth,
					restoreBtnRect: restoreBtn?.getBoundingClientRect().toJSON() ?? null,
					msgListScrollHeight: msgList?.scrollHeight ?? 0,
					msgListClientHeight: msgList?.clientHeight ?? 0,
					msgListScrollTop: msgList?.scrollTop ?? 0
				};
			});

			assert.equal(
				metrics.docScrollWidth <= metrics.viewportWidth,
				true,
				`Horizontal overflow at ${viewport.width}x${viewport.height}: scrollWidth=${metrics.docScrollWidth}`
			);
			assert.equal(
				metrics.windowScrollY,
				0,
				`Opening thread must not scroll window at ${viewport.width}x${viewport.height}`
			);
			assert.ok(metrics.replyRect, 'Expected #sms-reply bounding rect');
			assert.ok(
				metrics.replyRect.top >= 56 && metrics.replyRect.bottom <= metrics.viewportHeight + 1,
				`Expected #sms-reply inside ${viewport.width}x${viewport.height}, got top=${metrics.replyRect.top} bottom=${metrics.replyRect.bottom}`
			);
			assert.ok(
				metrics.msgListScrollHeight > metrics.msgListClientHeight,
				`Expected internally scrollable message list at ${viewport.width}x${viewport.height}, got scrollHeight=${metrics.msgListScrollHeight} clientHeight=${metrics.msgListClientHeight}`
			);
			const distanceFromBottom =
				metrics.msgListScrollHeight - metrics.msgListClientHeight - metrics.msgListScrollTop;
			assert.ok(
				distanceFromBottom <= 2,
				`Expected message list scrolled to bottom at ${viewport.width}x${viewport.height}, got distanceFromBottom=${distanceFromBottom}`
			);
			assert.ok(
				metrics.metaRect && metrics.backBtnRect,
				'Expected header metadata and back button rects'
			);
			assert.ok(
				metrics.metaRect.top >= metrics.backBtnRect.bottom - 1,
				`Expected participant metadata wrapped below Conversations button at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				metrics.metaRect.width >= metrics.headerInnerWidth - 2,
				`Expected participant metadata to span full header width at ${viewport.width}x${viewport.height}, got ${metrics.metaRect.width} vs ${metrics.headerInnerWidth}`
			);
			assert.ok(
				metrics.restoreBtnRect && metrics.restoreBtnRect.height >= 44,
				`Expected Restore to composer height >= 44px at ${viewport.width}x${viewport.height}, got ${metrics.restoreBtnRect?.height}`
			);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
				await page.screenshot({
					path: `/tmp/sms-inbox-mobile-${viewport.width}x${viewport.height}.png`
				});
			}

			// Restore failed message and send a reply; message list stays scrolled to bottom and composer stays in viewport
			await conversationSection.getByRole('button', { name: /Restore to composer/i }).click();
			assert.equal(
				await page.locator('#sms-reply').inputValue(),
				'Check in at the 6th St tent by 7:45 AM.'
			);
			await conversationSection.getByRole('button', { name: /Queue reply/i }).click();
			await conversationSection.locator('text=QUEUED').waitFor();

			const afterSend = await page.evaluate(() => {
				const section = document.querySelector('section[aria-label="Selected SMS conversation"]');
				const msgList = section?.querySelector('div.overflow-y-auto');
				const replyRect = document.getElementById('sms-reply')?.getBoundingClientRect().toJSON();
				return {
					viewportHeight: window.innerHeight,
					replyRect,
					distanceFromBottom: msgList
						? msgList.scrollHeight - msgList.clientHeight - msgList.scrollTop
						: 9999
				};
			});
			assert.ok(
				afterSend.distanceFromBottom <= 2,
				`Expected message list scrolled to bottom after sending reply at ${viewport.width}x${viewport.height}, got ${afterSend.distanceFromBottom}`
			);
			assert.ok(
				afterSend.replyRect && afterSend.replyRect.bottom <= afterSend.viewportHeight + 1,
				`Expected #sms-reply inside viewport after sending reply at ${viewport.width}x${viewport.height}`
			);

			// Verify blocked/unsubscribed thread callout + #sms-reply stay inside viewport
			await conversationSection.getByRole('button', { name: /Conversations/i }).click();
			await page
				.locator('aside[aria-label="SMS conversations"]')
				.getByRole('button', { name: /Jordan Alvarez/i })
				.click();
			await conversationSection.getByRole('heading', { name: 'Jordan Alvarez' }).waitFor();

			const blockedMetrics = await page.evaluate(() => {
				const blocked = document.getElementById('sms-reply-blocked');
				const reply = document.getElementById('sms-reply');
				return {
					viewportHeight: window.innerHeight,
					blockedRect: blocked?.getBoundingClientRect().toJSON() ?? null,
					replyRect: reply?.getBoundingClientRect().toJSON() ?? null
				};
			});
			assert.ok(blockedMetrics.blockedRect, 'Expected #sms-reply-blocked callout');
			assert.ok(
				blockedMetrics.replyRect &&
					blockedMetrics.replyRect.bottom <= blockedMetrics.viewportHeight + 1,
				`Expected blocked #sms-reply inside ${viewport.width}x${viewport.height}, got bottom=${blockedMetrics.replyRect?.bottom}`
			);

			await context.close();
		}
	} finally {
		await browser.close();
	}
});
