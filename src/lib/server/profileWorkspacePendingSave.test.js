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

function buildProfilePageFixture() {
	return {
		currentUser: {
			id: '00000000-0000-4000-8000-000000000197',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		},
		profile: {
			user_id: '00000000-0000-4000-8000-000000000197',
			full_name: 'Maya Chen',
			email: 'maya@3fp.org',
			phone: '+14805550101',
			avatar_url: '',
			bio: 'Initial commuter bio'
		},
		context: {
			location: 'Tempe, AZ',
			home_location: {
				label: 'Tempe, AZ',
				latitude: 33.4255,
				longitude: -111.94
			},
			interests: ['Road riding'],
			recommendation_focus: ['rides']
		},
		recommendationOptions: [
			{
				value: 'rides',
				label: 'Community Rides',
				description: 'Local casual and social rides near you.'
			},
			{
				value: 'volunteer',
				label: 'Volunteer Shifts',
				description: 'Open Streets, bike valet, and advocacy shifts.'
			}
		],
		interestSuggestions: ['Road riding', 'Gravel', 'Commuting'],
		smsPreferences: {
			phone: '+14805550101',
			status: 'active',
			ride_reminders: true,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		hasSmsSubscription: true,
		roadIdProfile: {
			user_id: '00000000-0000-4000-8000-000000000197',
			full_name: 'Maya Chen',
			phone: '+14805550101',
			blood_type: 'O+',
			allergies: 'None known',
			medication: 'None known'
		},
		safetyProfile: {
			blood_type: 'O+',
			allergies: 'None known',
			medication: 'None known'
		},
		emergencyContacts: [
			{
				id: 11,
				contact_name: 'Jordan Chen',
				contact_phone: '+14805550111',
				contact_relationship: 'Spouse'
			}
		],
		linkedCodes: [{ code: 'BAND197', created_at: '2026-11-29T00:00:00.000Z' }],
		claimedCode: null,
		claimStatus: null,
		publicOrigin: 'https://3fp.org'
	};
}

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
			t.skip('No Chromium or Chrome executable available for Playwright pending-save test');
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

/** @type {{ baseUrl: string, vite: import('vite').ViteDevServer, registerFixture: (payload: any) => string, close: () => Promise<void> } | null} */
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
			export const refreshAll = async () => {};
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/profile');
				}
			};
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

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-profile-pending-save-test-'));
	const fixtures = new Map();
	let nextFixtureId = 1;
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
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
			if (url.pathname === '/__test/profile') {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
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
	<script type="module" src="/@id/__x00__virtual:profile-page-harness"></script>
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
			entries: ['src/routes/profile/+page.svelte']
		},
		plugins: [
			{
				name: 'virtual-sveltekit-profile-mocks',
				enforce: 'pre',
				resolveId(id) {
					if (Object.prototype.hasOwnProperty.call(virtualModules, id)) {
						return `\0${id}`;
					}
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (Object.prototype.hasOwnProperty.call(virtualModules, key)) {
							return virtualModules[key];
						}
					}
					return null;
				}
			},
			tailwindcss(),
			svelte({
				preprocess: vitePreprocess(),
				compilerOptions: {
					dev: true
				}
			})
		],
		server: {
			middlewareMode: true,
			hmr: false,
			ws: { server },
			watch: null
		}
	});

	sharedHarness = {
		baseUrl: `http://127.0.0.1:${address.port}`,
		vite,
		registerFixture,
		async close() {
			await vite?.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('/profile preserves edits typed while PUT /api/profile is in flight and keeps the workspace marked dirty until saved again', async (t) => {
	assert.ok(sharedHarness, 'Expected Vite test harness');
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

		/** @type {Array<Record<string, any>>} */
		const receivedPutBodies = [];
		/** @type {((responsePayload: Record<string, any>) => void) | null} */
		let releaseFirstSave = null;
		const firstSaveStarted = new Promise((resolveStarted) => {
			context.route('**/api/profile', async (route) => {
				const request = route.request();
				if (request.method() !== 'PUT') {
					await route.fallback();
					return;
				}
				const parsedBody = JSON.parse(request.postData() || '{}');
				receivedPutBodies.push(parsedBody);

				const buildSavedResponse = (submittedBody) => ({
					profile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: submittedBody.full_name,
						phone: '+14805550101',
						avatar_url: submittedBody.avatar_url ?? '',
						bio: submittedBody.bio ?? ''
					},
					context: {
						location: submittedBody.location ?? 'Tempe, AZ',
						home_location: {
							label: 'Tempe, AZ',
							latitude: 33.4255,
							longitude: -111.94
						},
						interests: submittedBody.interests ?? ['Road riding'],
						recommendation_focus: submittedBody.recommendation_focus ?? ['rides']
					},
					roadIdProfile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: submittedBody.full_name,
						phone: '+14805550101'
					},
					safetyProfile: {
						blood_type: submittedBody.blood_type ?? 'O+',
						allergies: submittedBody.allergies ?? 'None known',
						medication: submittedBody.medication ?? 'None known'
					},
					emergencyContacts: [
						{
							id: 11,
							contact_name: 'Jordan Chen',
							contact_phone: '+14805550111',
							contact_relationship: 'Spouse'
						}
					],
					linkedCodes: [{ code: 'BAND197', created_at: '2026-11-29T00:00:00.000Z' }],
					smsPreferences: {
						phone: '+14805550101',
						status: 'active',
						ride_reminders: true,
						volunteer_reminders: false,
						admin_messages: false,
						bike_valet_messages: false
					},
					hasSmsSubscription: true
				});

				if (receivedPutBodies.length === 1) {
					resolveStarted(parsedBody);
					const deferredPayload = await new Promise((resolveRelease) => {
						releaseFirstSave = resolveRelease;
					});
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify(deferredPayload)
					});
					return;
				}

				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify(buildSavedResponse(parsedBody))
				});
			});
		});

		const fixtureId = sharedHarness.registerFixture(buildProfilePageFixture());
		const targetUrl = `${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}`;
		/** @type {import('playwright').Page | null} */
		let page = null;
		for (let navAttempt = 0; navAttempt < 4; navAttempt += 1) {
			if (!page || page.isClosed()) {
				page = await context.newPage();
			}
			let sawOutdatedDep = false;
			const onResponse = (res) => {
				if (res.status() === 504) sawOutdatedDep = true;
			};
			page.on('response', onResponse);
			try {
				await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
				if (sawOutdatedDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => window.__TEST_READY === true, null, {
					timeout: 20_000
				});
				page.off('response', onResponse);
				break;
			} catch (err) {
				page.off('response', onResponse);
				await page.close().catch(() => {});
				page = null;
				if (navAttempt === 3) throw err;
				await sharedHarness.vite.waitForRequestsIdle?.();
			}
		}
		assert.ok(page, 'Expected ready Playwright page');

		const bioField = page.getByLabel('Short bio (optional)');
		const fullNameField = page.locator('#profile-full-name');
		const stickyBar = page.locator('#profile-sticky-save-bar');
		const saveButton = page.locator('#profile-unified-save-button');

		assert.equal(await bioField.inputValue(), 'Initial commuter bio');
		assert.match((await stickyBar.textContent()) || '', /in sync/i);

		// 1. Edit bio and trigger unified save
		await bioField.fill('Submitted bio before network resolved');
		assert.match(
			(await stickyBar.textContent()) || '',
			/Unsaved edits across profile & Emergency ID/
		);

		await saveButton.click();
		const firstSubmittedBody = await firstSaveStarted;
		assert.equal(firstSubmittedBody.bio, 'Submitted bio before network resolved');
		assert.match((await saveButton.textContent()) || '', /Saving/i);

		// 2. While the PUT request is still pending in flight, edit bio and full name in the live DOM
		await bioField.fill('Edited mid-request while save was pending');
		await fullNameField.fill('Maya Chen Midflight');

		// 3. Complete the first in-flight save with the values that were originally submitted
		assert.ok(releaseFirstSave, 'Expected deferred first-save resolver');
		const resolveDeferredFirstSave = /** @type {(responsePayload: Record<string, any>) => void} */ (
			releaseFirstSave
		);
		resolveDeferredFirstSave({
			profile: {
				user_id: '00000000-0000-4000-8000-000000000197',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				avatar_url: '',
				bio: 'Submitted bio before network resolved'
			},
			context: {
				location: 'Tempe, AZ',
				home_location: { label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 },
				interests: ['Road riding'],
				recommendation_focus: ['rides']
			},
			roadIdProfile: {
				user_id: '00000000-0000-4000-8000-000000000197',
				full_name: 'Maya Chen',
				phone: '+14805550101'
			},
			safetyProfile: {
				blood_type: 'O+',
				allergies: 'None known',
				medication: 'None known'
			},
			emergencyContacts: [
				{
					id: 11,
					contact_name: 'Jordan Chen',
					contact_phone: '+14805550111',
					contact_relationship: 'Spouse'
				}
			],
			linkedCodes: [{ code: 'BAND197', created_at: '2026-11-29T00:00:00.000Z' }],
			smsPreferences: {
				phone: '+14805550101',
				status: 'active',
				ride_reminders: true,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			hasSmsSubscription: true
		});

		await page.waitForFunction(() => {
			const btn = document.getElementById('profile-unified-save-button');
			return Boolean(btn && !btn.hasAttribute('disabled'));
		});

		// 4. Both post-submit edits AND dirty state MUST survive after the first response resolves
		assert.equal(await bioField.inputValue(), 'Edited mid-request while save was pending');
		assert.equal(await fullNameField.inputValue(), 'Maya Chen Midflight');

		const stickyTextAfterFirstSave = (await stickyBar.textContent()) || '';
		assert.match(stickyTextAfterFirstSave, /Unsaved edits across profile & Emergency ID/);
		assert.doesNotMatch(stickyTextAfterFirstSave, /in sync/i);
		assert.doesNotMatch(stickyTextAfterFirstSave, /Emergency ID saved\./i);

		const stickyClassAfterFirstSave = (await stickyBar.getAttribute('class')) || '';
		assert.match(stickyClassAfterFirstSave, /border-t-warning-500/);

		const beforeUnloadPreventedWhileDirty = await page.evaluate(() => {
			const evt = new Event('beforeunload', { cancelable: true });
			window.dispatchEvent(evt);
			return evt.defaultPrevented;
		});
		assert.equal(beforeUnloadPreventedWhileDirty, true);

		// 5. Saving a second time sends the preserved post-submit edits and marks the workspace clean
		await saveButton.click();
		await page.waitForFunction(() => {
			const bar = document.getElementById('profile-sticky-save-bar');
			return Boolean(bar && /Emergency ID saved\./i.test(bar.textContent || ''));
		});

		assert.equal(receivedPutBodies.length, 2);
		assert.equal(receivedPutBodies[1].bio, 'Edited mid-request while save was pending');
		assert.equal(receivedPutBodies[1].full_name, 'Maya Chen Midflight');

		const beforeUnloadPreventedAfterSecondSave = await page.evaluate(() => {
			const evt = new Event('beforeunload', { cancelable: true });
			window.dispatchEvent(evt);
			return evt.defaultPrevented;
		});
		assert.equal(beforeUnloadPreventedAfterSecondSave, false);

		await context.close();
	} finally {
		await browser.close();
	}
});

test('/profile reconciles digital QR issuance while the profile has unsaved identity and contact edits without overwriting dirty fields or explicit blank overrides', async (t) => {
	assert.ok(sharedHarness, 'Expected Vite test harness');
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

		/** @type {Array<Record<string, any>>} */
		const issuePostBodies = [];
		/** @type {Array<Record<string, any>>} */
		const savedPutBodies = [];
		/** @type {Array<{ code: string, created_at: string }>} */
		let serverLinkedCodes = [];

		await context.route('**/api/v1/road-id-profile/codes', async (route) => {
			const request = route.request();
			if (request.method() !== 'POST') {
				await route.fallback();
				return;
			}
			const parsed = JSON.parse(request.postData() || '{}');
			issuePostBodies.push(parsed);
			const nextCode = issuePostBodies.length === 1 ? 'qr-23456789abcdefgh' : 'qr-3456789abcdefghj';
			serverLinkedCodes = [
				...serverLinkedCodes,
				{ code: nextCode, created_at: '2026-12-02T17:00:00.000Z' }
			];
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					ok: true,
					status: 'issued',
					code: nextCode,
					profile:
						issuePostBodies.length === 1
							? {
									user_id: '00000000-0000-4000-8000-000000000197',
									full_name: 'Maya Chen',
									phone: '+14805550101',
									has_explicit_name: true,
									has_explicit_phone: true,
									blood_type: '',
									allergies: '',
									medication: ''
								}
							: {
									user_id: '00000000-0000-4000-8000-000000000197',
									full_name: '',
									phone: '',
									has_explicit_name: true,
									has_explicit_phone: true,
									blood_type: '',
									allergies: '',
									medication: ''
								},
					codes: serverLinkedCodes
				})
			});
		});

		await context.route('**/api/profile', async (route) => {
			const request = route.request();
			if (request.method() !== 'PUT') {
				await route.fallback();
				return;
			}
			const submitted = JSON.parse(request.postData() || '{}');
			savedPutBodies.push(submitted);
			const explicitBlankOverride =
				Object.prototype.hasOwnProperty.call(submitted.safety || {}, 'full_name') &&
				submitted.safety.full_name === '';
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					profile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: submitted.full_name ?? 'Maya Chen',
						phone: '+16025550188',
						avatar_url: '',
						bio: submitted.bio ?? 'Initial commuter bio'
					},
					context: {
						location: 'Tempe, AZ',
						home_location: { label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 },
						interests: ['Road riding'],
						recommendation_focus: ['rides']
					},
					roadIdProfile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: '',
						phone: '',
						has_explicit_name: explicitBlankOverride,
						has_explicit_phone: explicitBlankOverride,
						blood_type: submitted.safety?.blood_type ?? '',
						allergies: submitted.safety?.allergies ?? '',
						medication: submitted.safety?.medication ?? ''
					},
					safetyProfile: {
						blood_type: submitted.safety?.blood_type ?? '',
						allergies: submitted.safety?.allergies ?? '',
						medication: submitted.safety?.medication ?? ''
					},
					emergencyContacts: (submitted.safety?.emergency_contacts || []).map((c, idx) => ({
						id: c.id ?? 50 + idx,
						contact_name: c.contact_name,
						contact_phone: '+16025550177',
						contact_relationship: c.contact_relationship || ''
					})),
					linkedCodes: serverLinkedCodes,
					smsPreferences: {
						phone: '+16025550188',
						status: 'active',
						ride_reminders: true,
						volunteer_reminders: false,
						admin_messages: false,
						bike_valet_messages: false
					},
					hasSmsSubscription: true
				})
			});
		});

		const baseFixture = buildProfilePageFixture();
		const fixtureId = sharedHarness.registerFixture({
			...baseFixture,
			roadIdProfile: null,
			safetyProfile: null,
			linkedCodes: [],
			digitalIssuanceAvailable: true
		});
		const targetUrl = `${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}`;

		/** @type {import('playwright').Page | null} */
		let page = null;
		for (let navAttempt = 0; navAttempt < 4; navAttempt += 1) {
			if (!page || page.isClosed()) {
				page = await context.newPage();
			}
			let sawOutdatedDep = false;
			const onResponse = (res) => {
				if (res.status() === 504) sawOutdatedDep = true;
			};
			page.on('response', onResponse);
			try {
				await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
				if (sawOutdatedDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => window.__TEST_READY === true, null, {
					timeout: 20_000
				});
				page.off('response', onResponse);
				break;
			} catch (err) {
				page.off('response', onResponse);
				await page.close().catch(() => {});
				page = null;
				if (navAttempt === 3) throw err;
				await sharedHarness.vite.waitForRequestsIdle?.();
			}
		}
		assert.ok(page, 'Expected ready Playwright page');

		const fullNameField = page.locator('#profile-full-name');
		const phoneField = page.locator('#profile-phone');
		const bioField = page.getByLabel('Short bio (optional)');
		const stickyBar = page.locator('#profile-sticky-save-bar');
		const saveButton = page.locator('#profile-unified-save-button');

		assert.equal(await phoneField.inputValue(), '(480) 555-0101');
		assert.match((await stickyBar.textContent()) || '', /in sync/i);

		// 1. Make unsaved edits to Section 01 display name & primary phone
		//    and stage an emergency contact edit on the Emergency ID tab
		await fullNameField.fill('Maya Unsaved Rider');
		await phoneField.fill('(602) 555-0188');
		await page.locator('#tab-road-id').click();

		const addContactGroup = page.getByRole('group', { name: /Add Emergency Contact/i });
		await addContactGroup.getByLabel('Name').fill('Alex Unsaved Contact');
		await addContactGroup.getByLabel('Relationship').fill('Friend');
		await addContactGroup.getByLabel('Phone').fill('(602) 555-0177');

		assert.match(
			(await stickyBar.textContent()) || '',
			/Unsaved edits across profile & Emergency ID/
		);

		// 2. Generate a digital QR code while the unified profile has unsaved identity & contact edits
		const generateQrButton = page
			.locator('#panel-road-id')
			.getByRole('button', { name: /Generate Digital QR Code/i })
			.first();
		await generateQrButton.click();

		await page.waitForFunction(() =>
			Boolean(document.body.textContent?.includes('qr-23456789abcdefgh'))
		);
		assert.equal(issuePostBodies.length, 1);
		assert.deepEqual(issuePostBodies[0], { action: 'issue' });

		// Linked code list & local vector QR print/SVG tools reconcile immediately
		assert.equal(await page.getByRole('button', { name: /Print QR Sheet/i }).isVisible(), true);
		assert.equal(
			await page.getByRole('button', { name: /Download Vector SVG/i }).isVisible(),
			true
		);

		// Dirty identity & contact fields, inheritance switch, and single sticky save bar remain untouched
		assert.equal(await addContactGroup.getByLabel('Name').inputValue(), 'Alex Unsaved Contact');
		assert.equal(await addContactGroup.getByLabel('Phone').inputValue(), '(602) 555-0177');
		const overrideSwitch = page.locator('#panel-road-id input[role="switch"]').first();
		assert.equal(await overrideSwitch.getAttribute('aria-checked'), 'false');

		await page.locator('#tab-profile').click();
		assert.equal(await fullNameField.inputValue(), 'Maya Unsaved Rider');
		assert.equal(await phoneField.inputValue(), '(602) 555-0188');
		assert.match(
			(await stickyBar.textContent()) || '',
			/Unsaved edits across profile & Emergency ID/
		);
		const preventedWhileDirtyAfterIssue = await page.evaluate(() => {
			const evt = new Event('beforeunload', { cancelable: true });
			window.dispatchEvent(evt);
			return evt.defaultPrevented;
		});
		assert.equal(preventedWhileDirtyAfterIssue, true);

		// 3. Clicking the single explicit save button persists dirty edits and clears
		//    server-seeded pre-save Ride Tag name & phone so Emergency ID inherits Section 01
		await saveButton.click();
		await page.waitForFunction(() => {
			const bar = document.getElementById('profile-sticky-save-bar');
			return Boolean(bar && /Emergency ID saved\./i.test(bar.textContent || ''));
		});

		assert.equal(savedPutBodies.length, 1);
		assert.equal(savedPutBodies[0].full_name, 'Maya Unsaved Rider');
		assert.equal(savedPutBodies[0].phone, '(602) 555-0188');
		assert.equal(savedPutBodies[0].safety.clear_emergency_name, true);
		assert.equal(savedPutBodies[0].safety.clear_emergency_phone, true);
		assert.deepEqual(
			savedPutBodies[0].safety.emergency_contacts.map((c) => c.contact_name),
			['Jordan Chen', 'Alex Unsaved Contact']
		);

		// 4. Enable explicit blank ("") responder overrides, save, dirty bio, and issue a 2nd code:
		//    explicit blank override flags and dirty bio edit both survive issuance
		await page.locator('#tab-road-id').click();
		await overrideSwitch.click();
		const emergencyNameInput = page.getByLabel('Emergency Name');
		const emergencyPhoneInput = page.getByLabel('Rider Phone (Emergency Card)');
		await emergencyNameInput.fill('');
		await emergencyPhoneInput.fill('');
		await saveButton.click();
		await page.waitForFunction(() => {
			const bar = document.getElementById('profile-sticky-save-bar');
			return Boolean(bar && /Emergency ID saved\./i.test(bar.textContent || ''));
		});
		assert.equal(savedPutBodies.length, 2);
		assert.equal(savedPutBodies[1].safety.full_name, '');
		assert.equal(savedPutBodies[1].safety.phone, '');

		await page.locator('#tab-profile').click();
		await bioField.fill('Unsaved bio during second QR issuance');
		await page.locator('#tab-road-id').click();
		await generateQrButton.click();
		await page.waitForFunction(() =>
			Boolean(document.body.textContent?.includes('qr-3456789abcdefghj'))
		);

		assert.equal(await overrideSwitch.getAttribute('aria-checked'), 'true');
		assert.equal(await emergencyNameInput.inputValue(), '');
		assert.equal(await emergencyPhoneInput.inputValue(), '');
		assert.match(
			(await stickyBar.textContent()) || '',
			/Unsaved edits across profile & Emergency ID/
		);
		await page.locator('#tab-profile').click();
		assert.equal(await bioField.inputValue(), 'Unsaved bio during second QR issuance');

		await context.close();
	} finally {
		await browser.close();
	}
});

test('/profile readiness tiles navigate to target sections, Enter submits all peer save forms without breaking chips/claim, and unsaved banner Save now persists', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;
	assert.ok(sharedHarness, 'Expected shared profile test harness');

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
		const page = await context.newPage();
		/** @type {Array<Record<string, any>>} */
		const putBodies = [];
		/** @type {Array<Record<string, any>>} */
		const claimBodies = [];

		await page.route('**/api/profile', async (route) => {
			if (route.request().method() !== 'PUT') return route.continue();
			const body = route.request().postDataJSON();
			putBodies.push(body);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					profile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: body.full_name,
						phone: body.phone,
						avatar_url: body.avatar_url,
						bio: body.bio
					},
					context: {
						location: body.location,
						home_location: { label: 'Tempe, AZ' },
						interests: body.interests,
						recommendation_focus: body.recommendation_focus
					},
					smsPreferences: {
						phone: body.sms?.phone || body.phone || '+14805550101',
						status: 'active',
						ride_reminders: body.sms?.ride_reminders === true,
						volunteer_reminders: body.sms?.volunteer_reminders === true,
						admin_messages: body.sms?.admin_messages === true,
						bike_valet_messages: body.sms?.bike_valet_messages === true
					},
					hasSmsSubscription: true,
					roadIdProfile: {
						user_id: '00000000-0000-4000-8000-000000000197',
						full_name: body.safety?.full_name ?? body.full_name,
						phone: body.safety?.phone ?? body.phone,
						blood_type: body.safety?.blood_type ?? 'O+',
						allergies: body.safety?.allergies ?? 'None known',
						medication: body.safety?.medication ?? 'None known'
					},
					emergencyContacts: (body.safety?.emergency_contacts ?? []).map((contact, idx) => ({
						id: contact.id ?? 200 + idx,
						...contact
					}))
				})
			});
		});

		await page.route('**/api/v1/road-id-profile/codes', async (route) => {
			const body = route.request().postDataJSON();
			claimBodies.push(body);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					code: body.code,
					linkedCodes: [
						{ code: 'BAND197', created_at: '2026-11-29T00:00:00.000Z' },
						{ code: body.code, created_at: '2026-12-08T00:00:00.000Z' }
					]
				})
			});
		});

		const fixtureId = sharedHarness.registerFixture(buildProfilePageFixture());
		await page.goto(`${sharedHarness.baseUrl}/__test/profile?id=${fixtureId}`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(window.__TEST_READY));

		// No stale hero jump link or Section 01 copy
		assert.equal(await page.locator('a[href="#road-id"]').count(), 0);
		assert.equal(await page.getByText('Section 01').count(), 0);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/profile-tab-desktop.png' });
		}

		// 1. Interactive readiness tiles switch tabs and focus target sections
		const tileMappings = [
			['medical', 'panel-road-id', 'road-id-medical'],
			['contacts', 'panel-road-id', 'road-id-contacts'],
			['bracelets', 'panel-road-id', 'road-id-bracelets'],
			['discovery', 'panel-profile', 'essentials-heading']
		];
		for (const [pillar, panelId, targetId] of tileMappings) {
			await page.locator(`button[data-readiness-pillar="${pillar}"]`).click();
			await page.waitForFunction(
				({ pId, tId }) => {
					const panel = document.getElementById(pId);
					return Boolean(panel && !panel.hidden && document.activeElement?.id === tId);
				},
				{ pId: panelId, tId: targetId }
			);
		}

		// 2. Custom interest chip Enter adds chip without submitting saveProfile
		const customInterestInput = page.getByLabel('Custom interest');
		await customInterestInput.fill('Bike camping');
		await customInterestInput.press('Enter');
		assert.equal(putBodies.length, 0);
		assert.equal(await page.getByText('Bike camping').isVisible(), true);

		// 3. Enter inside Profile tab input submits saveProfile
		const fullNameInput = page.locator('#profile-full-name');
		await fullNameInput.fill('Maya Chen Enter');
		await fullNameInput.press('Enter');
		await page.waitForFunction(() =>
			Boolean(
				document
					.getElementById('profile-sticky-save-bar')
					?.textContent?.includes('Emergency ID saved.')
			)
		);
		assert.equal(putBodies.length, 1);
		assert.equal(putBodies[0].full_name, 'Maya Chen Enter');

		// 4. SMS tab inline "Edit in Profile tab" link + Enter inside SMS input submits saveProfile
		await page.locator('#tab-sms').click();
		const smsSwitch = page.locator('#sms-separate-phone-switch');
		await smsSwitch.click();
		const smsPhoneInput = page.locator('#sms-mobile-phone');
		await smsPhoneInput.fill('(480) 555-0144');
		await smsPhoneInput.press('Enter');
		await page.waitForFunction(() =>
			Boolean(
				document
					.getElementById('profile-sticky-save-bar')
					?.textContent?.includes('Emergency ID saved.')
			)
		);
		assert.equal(putBodies.length, 2);

		// 5. Emergency ID tab: chip inputs add without saving, Save now in unsaved banner saves directly,
		//    Enter in Medical Details & Emergency Contacts submits saveProfile, and Enter in claim input claims bracelet
		await page.locator('#tab-road-id').click();
		const customAllergy = page.getByLabel('Custom allergy');
		await customAllergy.fill('Bee stings');
		await customAllergy.press('Enter');
		assert.equal(putBodies.length, 2);
		assert.equal(await page.locator('#road-id-medical').getByText('Bee stings').isVisible(), true);

		const unsavedBanner = page.getByTestId('emergency-id-unsaved-banner');
		assert.equal(await unsavedBanner.isVisible(), true);
		assert.equal(await unsavedBanner.getAttribute('role'), null);
		const unsavedStatus = unsavedBanner.locator('[role="status"]');
		assert.equal(await unsavedStatus.count(), 1);
		assert.match(await unsavedStatus.innerText(), /Unsaved Emergency ID draft:/i);
		assert.equal(await unsavedStatus.locator('a, button').count(), 0);
		assert.equal(await unsavedStatus.locator('[role="status"], [role="alert"]').count(), 0);
		assert.equal(await unsavedBanner.getByRole('button', { name: 'Save now' }).isVisible(), true);
		assert.equal(await unsavedBanner.getByText('Jump to Save').count(), 0);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.setViewportSize({ width: 1280, height: 1080 });
			await page.evaluate(() => window.scrollTo(0, 0));
			await page.screenshot({ path: '/tmp/profile-road-id-desktop.png' });
			await page.setViewportSize({ width: 1280, height: 960 });
		}

		await unsavedBanner.getByRole('button', { name: 'Save now' }).click();
		await page.waitForFunction(() =>
			Boolean(
				document
					.getElementById('profile-sticky-save-bar')
					?.textContent?.includes('Emergency ID saved.')
			)
		);
		assert.equal(putBodies.length, 3);

		// Medical Details form Enter submission
		await page.locator('#emergency-identity-override-switch').click();
		const overrideName = page.locator('#emergency-override-name');
		await overrideName.fill('Maya L. Chen');
		await overrideName.press('Enter');
		await page.waitForFunction(() =>
			Boolean(
				document
					.getElementById('profile-sticky-save-bar')
					?.textContent?.includes('Emergency ID saved.')
			)
		);
		assert.equal(putBodies.length, 4);

		// Emergency Contacts form Enter submission
		const contactName = page.locator('#emergency-contact-0-name');
		await contactName.fill('Jordan Chen Updated');
		await contactName.press('Enter');
		await page.waitForFunction(() =>
			Boolean(
				document
					.getElementById('profile-sticky-save-bar')
					?.textContent?.includes('Emergency ID saved.')
			)
		);
		assert.equal(putBodies.length, 5);
		assert.equal(putBodies[4].safety.emergency_contacts[0].contact_name, 'Jordan Chen Updated');

		// Bracelet claim form Enter submission triggers claim endpoint, not saveProfile
		const claimInput = page.locator('#claim-bracelet-code');
		await claimInput.fill('XYZ98765');
		await claimInput.press('Enter');
		await page.waitForFunction(() => Boolean(document.body.textContent?.includes('XYZ98765')));
		assert.equal(claimBodies.length, 1);
		assert.equal(claimBodies[0].code, 'XYZ98765');
		assert.equal(putBodies.length, 5);

		await context.close();
	} finally {
		await browser.close();
	}
});
