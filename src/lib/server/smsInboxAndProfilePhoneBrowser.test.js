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
 *   registerFixture: (route: 'messages' | 'profile', payload: any) => string,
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
		'$app/env/public': `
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
			if (url.pathname === '/__test/messages' || url.pathname === '/__test/profile') {
				const id = url.searchParams.get('id') || '';
				const entry = fixtures.get(id) || { payload: {} };
				const serialized = JSON.stringify(entry.payload).replace(/</g, '\\u003c');
				const virtualHarness =
					url.pathname === '/__test/messages'
						? 'virtual:messages-page-harness'
						: 'virtual:profile-page-harness';
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark" style="--app-header-height: 48px;">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
		<div id="app"></div>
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
			entries: ['src/routes/messages/+page.svelte', 'src/routes/profile/+page.svelte']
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

		// Check consent with zero categories, move to Emergency ID tab, and click Save -> client focuses #tab-sms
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
			'tab-sms',
			'Off-tab client SMS validation error must transfer keyboard focus to #tab-sms'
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
			'tab-sms',
			'Off-tab server HTTP 409 must switch to #tab-sms and transfer keyboard focus'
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
