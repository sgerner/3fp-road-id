import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { syncSiteConfigWithCoreGroup } from '../groups/presenceStudio.js';
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_BANNER_DATA_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675"><rect width="1200" height="675" fill="#0d0d11"/><rect y="540" width="1200" height="135" fill="#2b26d9"/><rect x="80" y="90" width="260" height="24" fill="#d7ff1f"/><text x="80" y="240" fill="#fafaf7" font-family="sans-serif" font-size="76" font-weight="900">MESA MORNING VELO</text><text x="80" y="320" fill="#d7ff1f" font-family="sans-serif" font-size="34" font-weight="700">SUNRISE PELOTON · USERY PASS</text></svg>'
	);

const SVG_LOGO_DATA_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#d7ff1f"/><rect x="24" y="24" width="80" height="80" fill="#0d0d11"/></svg>'
	);

function buildUnpublishedPresenceFixture() {
	const group = {
		id: 'group-hidden-spokes',
		slug: 'hidden-spokes',
		microsite_slug: 'hiddenspokes',
		name: 'Hidden Spokes Collective',
		tagline: 'Neighborhood night rides preparing for spring launch.',
		description: 'Casual Tuesday evening loops through downtown Flagstaff and urban trails.',
		city: 'Flagstaff',
		state_region: 'AZ',
		country: 'US',
		zip_code: '86001',
		latitude: 35.1983,
		longitude: -111.6513,
		logo_url: SVG_LOGO_DATA_URL,
		cover_photo_url: SVG_BANNER_DATA_URL,
		website_url: '',
		public_contact_email: 'hello@hiddenspokes.example.org',
		public_phone_number: '',
		preferred_contact_method_instructions: '',
		how_to_join_instructions: 'Roll up 10 minutes before rollout with front and rear lights.',
		membership_info: '',
		activity_frequency: 'Weekly on Tuesdays',
		typical_activity_day_time: 'Tuesdays at 6:30 PM',
		preferred_cta_kind: 'strava',
		preferred_cta_label: '',
		preferred_cta_url: '',
		is_published: false,
		social_links: {
			instagram: 'https://www.instagram.com/hiddenspokes',
			cover_photo_alt: 'Cyclists gathered with lights in downtown Flagstaff'
		}
	};

	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const siteConfig = syncSiteConfigWithCoreGroup(
		{
			...defaultSiteConfig,
			sponsor_items: []
		},
		group
	);

	return {
		group,
		can_edit: true,
		can_manage_group: true,
		can_manage_social: true,
		pending_sponsorship_count: 0,
		is_admin: false,
		sponsorship_requests: [],
		group_types: [{ id: 1, name: 'Riding Club' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Road' }],
		skill_levels: [{ id: 1, name: 'Casual' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'owner@hiddenspokes.example.org' }],
		pending_invites: [],
		owner_invite_ttl_minutes: 60,
		currentUserId: 'owner-1',
		saved: false,
		republished: false,
		initialView: 'profile',
		stripe_return: { status: '', reason: '' },
		domain_return: null,
		stripe_billing_guard: { canDeleteOrDisconnect: true, blockingReasons: [] },
		siteConfig,
		micrositeSlug: 'hiddenspokes',
		micrositeUrl: 'https://3fp.org/hiddenspokes',
		recommendedSiteTemplateId: 'community',
		domains: [],
		domainOrders: [],
		customDomainIngressEnabled: false
	};
}

function buildNewGroupReloadFixture() {
	return {
		data: {
			groupsNavUser: { id: 'owner-1', email: 'owner@mesavelo.example.org' },
			group_types: [
				{ id: 1, name: 'Riding Club' },
				{ id: 2, name: 'Community Ride' }
			],
			audience_focuses: [{ id: 1, name: 'All Riders' }],
			riding_disciplines: [
				{ id: 1, name: 'Road' },
				{ id: 2, name: 'Gravel' }
			],
			skill_levels: [{ id: 1, name: 'Intermediate' }]
		},
		form: {
			error:
				'Possible duplicate group found. Review the matches below, then confirm override to create anyway.',
			needs_duplicate_override: true,
			duplicate_candidates: [
				{
					id: 'dup-mesa',
					slug: 'mesa-morning-velo',
					name: 'Mesa Morning Velo',
					city: 'Mesa',
					state_region: 'AZ',
					country: 'US',
					duplicate_reason: 'exact name match, same city'
				}
			],
			values: {
				name: 'Mesa Morning Velo',
				slug: 'mesa-morning-velo',
				city: 'Mesa',
				state_region: 'AZ',
				country: 'US',
				tagline: 'Sunrise road loops up Usery Pass.',
				website_url: 'https://mesamorningvelo.org',
				public_contact_email: 'rides@mesamorningvelo.org',
				cover_photo_url: SVG_BANNER_DATA_URL,
				cover_photo_alt: 'Sunrise peloton climbing Usery Pass in East Mesa',
				social_links: JSON.stringify({
					instagram: 'https://www.instagram.com/mesamorningvelo',
					facebook: 'https://www.facebook.com/mesamorningvelo',
					discord: 'https://discord.gg/mesavelo',
					strava: 'https://www.strava.com/clubs/mesavelo',
					cover_photo_alt: 'Sunrise peloton climbing Usery Pass in East Mesa'
				})
			}
		}
	};
}

function buildMyGroupsFixture() {
	return {
		currentUser: { id: 'owner-1', email: 'owner@hiddenspokes.example.org' },
		ownedGroups: [
			{
				id: 'group-hidden-spokes',
				slug: 'hidden-spokes',
				name: 'Hidden Spokes Collective',
				tagline: 'Neighborhood night rides preparing for spring launch.',
				city: 'Flagstaff',
				state_region: 'AZ',
				country: 'US',
				logo_url: SVG_LOGO_DATA_URL,
				cover_photo_url: SVG_BANNER_DATA_URL,
				social_links: {
					cover_photo_alt: 'Cyclists gathered with lights in downtown Flagstaff'
				},
				is_published: false
			},
			{
				id: 'group-mesa-velo',
				slug: 'mesa-morning-velo',
				name: 'Mesa Morning Velo',
				tagline: 'Sunrise road loops up Usery Pass.',
				city: 'Mesa',
				state_region: 'AZ',
				country: 'US',
				logo_url: SVG_LOGO_DATA_URL,
				cover_photo_url: SVG_BANNER_DATA_URL,
				social_links: {
					cover_photo_alt: 'Sunrise peloton climbing Usery Pass in East Mesa'
				},
				is_published: true
			}
		]
	};
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available for Playwright test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/** @type {any} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups/new');
				},
				data: {
					turnstileEnabled: false
				}
			};
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
			export async function applyAction() {}
			export function deserialize() {
				return {};
			}
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function refreshAll() {}
			export async function invalidateAll() {}
			export function replaceState(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
			export async function goto(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:CoverAltHarnessShell.svelte': `
			<script>
				import NewGroupPage from '/src/routes/groups/new/+page.svelte';
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
				import MyGroupsPage from '/src/routes/groups/my/+page.svelte';

				let { payload } = $props();
			</script>

			{#if payload.screen === 'new-group'}
				<NewGroupPage data={payload.data} form={payload.form} />
			{:else if payload.screen === 'presence'}
				<ManageLayout data={payload.data}>
					<PresenceStudioPage data={payload.data} form={null} />
				</ManageLayout>
			{:else if payload.screen === 'my-groups'}
				<MyGroupsPage data={payload.data} />
			{/if}
		`,
		'virtual:cover-alt-browser-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import CoverAltHarnessShell from 'virtual:CoverAltHarnessShell.svelte';

			mount(CoverAltHarnessShell, {
				target: document.getElementById('app'),
				props: { payload: window.__FIXTURE_PAYLOAD }
			});
			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let handleRequest = (_req, res) => {
		res.statusCode = 503;
		res.end('Starting');
	};
	const server = http.createServer((req, res) => handleRequest(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-cover-alt-guarded-links-'));
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: tempCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/groups/new/+page.svelte',
				'src/routes/groups/[slug]/manage/+layout.svelte',
				'src/routes/groups/[slug]/manage/presence/+page.svelte',
				'src/routes/groups/my/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'cover-alt-test-virtual-entries',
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
		server: { middlewareMode: true, hmr: { server } }
	});

	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {Record<string, any>} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	handleRequest = (req, res) => {
		const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${address.port}`);
		if (parsedUrl.pathname === '/api/groups/check-slug') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					slug: parsedUrl.searchParams.get('slug') || 'mesa-morning-velo',
					available: true
				})
			);
			return;
		}
		if (parsedUrl.pathname.startsWith('/__fixture__/')) {
			const id = parsedUrl.pathname.split('/')[2] || '';
			const payload = fixtures.get(id);
			if (!payload) {
				res.writeHead(404);
				res.end('Fixture not found');
				return;
			}
			const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>3FP Test Harness</title>
</head>
<body class="bg-surface-950 text-surface-50">
	<main id="main-content"><div id="app"></div></main>
	<script>window.__FIXTURE_PAYLOAD = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:cover-alt-browser-entry"></script>
</body>
</html>`);
			return;
		}
		vite.middlewares(req, res);
	};

	sharedHarness = {
		vite,
		server,
		tempCacheDir,
		baseUrl: `http://127.0.0.1:${address.port}`,
		registerFixture
	};
});

after(async () => {
	if (!sharedHarness) return;
	await sharedHarness.vite.close();
	await new Promise((resolveClose) => sharedHarness.server.close(() => resolveClose(undefined)));
	rmSync(sharedHarness.tempCacheDir, { recursive: true, force: true });
});

test('Playwright verifies /groups/new reload sync guard, cover alt binding, unpublished Presence Studio + GroupSitePreview + My Groups guards, and CTA preview guard', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});

		/** @param {string} url */
		const gotoReady = async (url) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(url, { waitUntil: 'load' });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 15_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 15_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		// 1. /groups/new 409 reload hydration restores visible Website + Social Links with zero hidden fallback fields
		const newGroupReload = buildNewGroupReloadFixture();
		const newGroupId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: newGroupReload.data,
			form: newGroupReload.form
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${newGroupId}`);
		await page.waitForTimeout(150);

		const initialFormState = await page.evaluate(() => {
			const readVal = (name) =>
				/** @type {HTMLInputElement | null} */ (document.querySelector(`input[name="${name}"]`))
					?.value ?? null;
			return {
				websiteUrl: readVal('website_url'),
				suggestedWebsite: readVal('suggested_website_url'),
				membershipInfo: readVal('membership_info'),
				meetingAddress: readVal('specific_meeting_point_address'),
				serviceArea: readVal('service_area_description'),
				activityFrequency: readVal('activity_frequency'),
				typicalTime: readVal('typical_activity_day_time'),
				logoUrl: readVal('logo_url'),
				coverAlt: readVal('cover_photo_alt'),
				socialLinks: JSON.parse(readVal('social_links') || '{}')
			};
		});

		assert.equal(initialFormState.websiteUrl, 'https://mesamorningvelo.org');
		assert.equal(initialFormState.suggestedWebsite, null);
		assert.equal(initialFormState.membershipInfo, null);
		assert.equal(initialFormState.meetingAddress, null);
		assert.equal(initialFormState.serviceArea, null);
		assert.equal(initialFormState.activityFrequency, null);
		assert.equal(initialFormState.typicalTime, null);
		assert.equal(initialFormState.logoUrl, null);
		assert.equal(
			initialFormState.socialLinks.instagram,
			'https://www.instagram.com/mesamorningvelo'
		);
		assert.equal(initialFormState.socialLinks.facebook, 'https://www.facebook.com/mesamorningvelo');
		assert.equal(initialFormState.socialLinks.discord, 'https://discord.gg/mesavelo');
		assert.equal(initialFormState.socialLinks.strava, 'https://www.strava.com/clubs/mesavelo');
		assert.equal(initialFormState.coverAlt, 'Sunrise peloton climbing Usery Pass in East Mesa');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.locator('#new-group-heading').scrollIntoViewIfNeeded();
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'groups-new-top.png'),
				fullPage: false
			});
			await page.locator('[data-autofill-bar]').scrollIntoViewIfNeeded();
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'groups-new-contact-links.png'),
				fullPage: false
			});
		}

		// Top AI Autofill banner and duplicate stateless lookup inputs are removed
		assert.equal(await page.locator('#ai-autofill-heading').count(), 0);
		assert.equal(await page.locator('#aiInstagram').count(), 0);
		assert.equal(await page.locator('#aiFacebook').count(), 0);
		assert.equal(await page.locator('#aiWebsite').count(), 0);

		// Autofill from Links inside 04 · Contact & Links reads canonical website_url + social_links
		// and populates returned visible fields without overwriting user-entered links omitted from the response
		/** @type {any[]} */
		const enrichRequests = [];
		await page.route('**/api/ai/enrich-group', async (route) => {
			enrichRequests.push(route.request().postDataJSON());
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: {
						tagline: 'Dawn patrol road and gravel rides across East Mesa.',
						public_contact_email: 'rides@mesamorningvelo.org',
						website_url: '',
						social_links: {
							youtube: 'https://youtube.com/@mesamorningvelo'
						}
					},
					categories: {}
				})
			});
		});

		// Clear tagline and public_contact_email so Autofill from Links populates those blank fields
		// while preserving existing website_url and social_links
		await page.fill('input[name="tagline"]', '');
		await page.fill('input[name="public_contact_email"]', '');

		const autofillButton = page.getByRole('button', { name: 'Autofill from Links' });
		assert.equal(await autofillButton.isDisabled(), false);
		await autofillButton.click();
		await page.waitForFunction(
			() =>
				/** @type {HTMLInputElement | null} */ (document.querySelector('input[name="tagline"]'))
					?.value === 'Dawn patrol road and gravel rides across East Mesa.'
		);
		await page.unroute('**/api/ai/enrich-group');

		assert.equal(enrichRequests.length, 1);
		assert.deepEqual(enrichRequests[0], {
			instagram: 'https://www.instagram.com/mesamorningvelo',
			facebook: 'https://www.facebook.com/mesamorningvelo',
			website: 'https://mesamorningvelo.org',
			name: 'Mesa Morning Velo',
			scope: 'create'
		});

		const afterAutofill = await page.evaluate(() => ({
			websiteUrl: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="website_url"]')
			).value,
			publicEmail: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="public_contact_email"]')
			).value,
			coverAlt: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="cover_photo_alt"]')
			).value,
			socialLinks: JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('input[name="social_links"]'))
					.value || '{}'
			)
		}));
		assert.equal(afterAutofill.websiteUrl, 'https://mesamorningvelo.org');
		assert.equal(afterAutofill.publicEmail, 'rides@mesamorningvelo.org');
		assert.equal(afterAutofill.coverAlt, 'Sunrise peloton climbing Usery Pass in East Mesa');
		assert.equal(afterAutofill.socialLinks.instagram, 'https://www.instagram.com/mesamorningvelo');
		assert.equal(afterAutofill.socialLinks.facebook, 'https://www.facebook.com/mesamorningvelo');
		assert.equal(afterAutofill.socialLinks.discord, 'https://discord.gg/mesavelo');
		assert.equal(afterAutofill.socialLinks.strava, 'https://www.strava.com/clubs/mesavelo');
		assert.equal(afterAutofill.socialLinks.youtube, 'https://youtube.com/@mesamorningvelo');

		// Clearing Website via the Clear button empties input[name="website_url"]
		await page.getByRole('button', { name: 'Clear', exact: true }).click();
		assert.equal(await page.inputValue('input[name="website_url"]'), '');

		// Editing and removing visible Social Link rows updates serialized input[name="social_links"]
		await page
			.getByRole('textbox', { name: 'Instagram link' })
			.fill('https://instagram.com/mesamorningclub');
		await page.getByRole('button', { name: 'Remove Discord link' }).click();
		const updatedSocials = await page.evaluate(() =>
			JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('input[name="social_links"]'))
					.value || '{}'
			)
		);
		assert.equal(updatedSocials.instagram, 'https://instagram.com/mesamorningclub');
		assert.equal(updatedSocials.facebook, 'https://www.facebook.com/mesamorningvelo');
		assert.equal(updatedSocials.strava, 'https://www.strava.com/clubs/mesavelo');
		assert.equal('discord' in updatedSocials, false);

		// Clearing Instagram and Facebook while Website is blank disables Autofill from Links
		await page.getByRole('textbox', { name: 'Instagram link' }).fill('');
		await page.getByRole('textbox', { name: 'Facebook link' }).fill('');
		assert.equal(await autofillButton.isDisabled(), true);

		// Editing CoverMediaField alt text updates hidden input[name="cover_photo_alt"]
		const altInput = page.getByLabel('Cover image alt text');
		await altInput.fill('Peloton cresting Usery Pass at dawn');
		const syncedAlt = await page.inputValue('input[name="cover_photo_alt"]');
		assert.equal(syncedAlt, 'Peloton cresting Usery Pass at dawn');

		// 1b. Signed-out /groups/new renders only sign-in prompt and zero <form> elements
		const signedOutNewGroupId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: {
				groupsNavUser: null,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: []
			},
			form: null
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${signedOutNewGroupId}`);
		assert.equal(await page.locator('form').count(), 0);
		await page.getByText('Sign in to add a cycling group').waitFor({ state: 'visible' });

		// 2. Presence Studio + Manage Layout when is_published === false
		const presenceId = sharedHarness.registerFixture({
			screen: 'presence',
			data: buildUnpublishedPresenceFixture()
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${presenceId}`);

		const deadLinksCount = await page.locator('a[href="/groups/hidden-spokes"]').count();
		assert.equal(deadLinksCount, 0, 'expected zero dead /groups/hidden-spokes links');

		// Leaflet's lazily mounted zoom controls are role="button" anchors with href="#", so they appear
		// whenever the map chunk finishes loading. Only non-Leaflet anchors can be fallback CTA links.
		const hashAnchorsCount = await page.locator('a[href="#"]:not(.leaflet-container a)').count();
		assert.equal(hashAnchorsCount, 0, 'expected zero href="#" fallback CTA anchors');

		const presenceInitialAlt = await page.inputValue('input[name="cover_photo_alt"]');
		assert.equal(presenceInitialAlt, 'Cyclists gathered with lights in downtown Flagstaff');
		await page.getByLabel('Cover image alt text').fill('Flagstaff cyclists rolling out at dusk');
		assert.equal(
			await page.inputValue('input[name="cover_photo_alt"]'),
			'Flagstaff cyclists rolling out at dusk'
		);

		await page.getByRole('button', { name: 'Show Live Preview' }).click();
		await page.getByText('Directory listing is currently hidden').waitFor({ state: 'visible' });
		assert.equal(
			await page.locator('iframe').count(),
			0,
			'unpublished preview must not render 404 iframe'
		);
		assert.equal(
			await page.getByRole('button', { name: 'Republish Group' }).count(),
			1,
			'expected exactly one consolidated Republish Group button in the management shell'
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'presence-unpublished-preview.png'),
				fullPage: false
			});
		}

		// Switching to Sections & Pages hides GroupSitePreview and disables Show Live Preview
		await page.getByRole('tab', { name: /Sections & Pages/i }).click();
		await page.getByText('Arrange Pages & Sections').waitFor({ state: 'visible' });
		assert.equal(
			await page.getByText('Directory listing is currently hidden').count(),
			0,
			'Sections & Pages must hide GroupSitePreview'
		);
		assert.equal(
			await page
				.getByRole('button', { name: /Show Live Preview \(available on form tabs\)/i })
				.isDisabled(),
			true,
			'Show Live Preview toggle must be disabled on Sections & Pages'
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'presence-sections-pages.png'),
				fullPage: false
			});
		}

		// Add a custom page, verify single-source page fields, and edit its menu label in Menu
		await page.getByRole('button', { name: /Add page/i }).click();
		await page.getByLabel('Page title').fill('Local Routes');
		assert.equal(
			await page.getByLabel('Menu label').count(),
			0,
			'Sections & Pages must not render duplicate Menu label input'
		);
		assert.equal(
			await page.getByLabel('Show in website menu').count(),
			0,
			'Sections & Pages must not render duplicate Show in website menu checkbox'
		);
		await page.getByRole('button', { name: /Edit menu label & placement in Menu/i }).click();
		const newPageNavInput = page.locator('input[maxlength="40"]').last();
		await newPageNavInput.fill('Canal Loops');
		const syncedSitePages = await page.evaluate(() =>
			JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('input[name="site_pages_json"]'))
					.value || '[]'
			)
		);
		const customPage = syncedSitePages.find((p) => !p.is_home);
		assert.equal(customPage?.nav_label, 'Canal Loops');
		assert.equal(
			syncedSitePages[0]?.navigation?.items?.find((i) => i.id === `page:${customPage?.id}`)?.label,
			'Canal Loops'
		);

		// Editing a custom hex color in Theme & Style seeds all 4 colors and sets theme_mode = 'custom'
		await page.getByRole('tab', { name: /Theme & Style/i }).click();
		await page.locator('summary', { hasText: /Fine-tune typography/i }).click();
		const primaryColorInput = page.locator('input[type="color"]').first();
		const initialColor = await primaryColorInput.inputValue();
		assert.match(initialColor, /^#[0-9a-f]{6}$/i);
		assert.notEqual(initialColor.toLowerCase(), '#000000');
		await primaryColorInput.fill('#12ab34');
		const themeState = await page.evaluate(() => ({
			mode: /** @type {HTMLInputElement} */ (document.querySelector('input[name="theme_mode"]'))
				?.value,
			primary: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="theme_primary"]')
			)?.value,
			secondary: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="theme_secondary"]')
			)?.value,
			accent: /** @type {HTMLInputElement} */ (document.querySelector('input[name="theme_accent"]'))
				?.value,
			surface: /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="theme_surface"]')
			)?.value
		}));
		assert.equal(themeState.mode, 'custom');
		assert.equal(themeState.primary?.toLowerCase(), '#12ab34');
		for (const slot of [themeState.secondary, themeState.accent, themeState.surface]) {
			assert.match(slot || '', /^#[0-9a-f]{6}$/i);
			assert.notEqual((slot || '').toLowerCase(), '#000000');
		}

		// Switching to Publishing shows disabled Allow search engine indexing checkbox with notice
		await page.getByRole('tab', { name: /Publishing/i }).click();
		const indexingCheckbox = page.getByLabel(/Allow search engine indexing/i);
		await indexingCheckbox.waitFor({ state: 'visible' });
		assert.equal(
			await indexingCheckbox.isDisabled(),
			true,
			'Allow search engine indexing must be disabled when non-flagship group is unpublished'
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'presence-publishing-unpublished.png'),
				fullPage: false
			});
		}

		// 3. My Groups when owning both unpublished and published groups
		const myGroupsId = sharedHarness.registerFixture({
			screen: 'my-groups',
			data: buildMyGroupsFixture()
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${myGroupsId}`);

		assert.equal(
			await page.locator('a[href="/groups/hidden-spokes"]').count(),
			0,
			'unpublished group card on /groups/my must not link to dead /groups/hidden-spokes'
		);
		assert.ok(
			(await page.locator('a[href="/groups/mesa-morning-velo"]').count()) >= 1,
			'published group card on /groups/my keeps View Profile link'
		);
		assert.ok(
			(await page.getByRole('button', { name: 'Republish Group' }).count()) >= 1,
			'unpublished group card on /groups/my exposes Republish Group'
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.getByRole('button', { name: 'Republish Group' }).first().scrollIntoViewIfNeeded();
			await page.screenshot({
				path: join(sharedHarness.tempCacheDir, 'my-groups-unpublished.png'),
				fullPage: false
			});
		}

		await context.close();
	} finally {
		await browser.close();
	}
});

test('Playwright verifies /groups/new coarse-pointer 44px touch targets and wrapped slug preview at 320px and 375px viewports', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const LONG_SLUG = 'greater-phoenix-gravel-and-road-cycling-club';

	/**
	 * @param {import('playwright').Page} page
	 * @param {string} url
	 */
	const gotoReady = async (page, url) => {
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		const onPageError = (/** @type {any} */ err) => pageErrors.push(String(err?.stack || err));
		const onResponse = (/** @type {import('playwright').Response} */ res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		};
		page.on('pageerror', onPageError);
		page.on('response', onResponse);
		try {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(url, { waitUntil: 'load' });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 15_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 15_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		} finally {
			page.off('pageerror', onPageError);
			page.off('response', onResponse);
		}
	};

	/**
	 * @param {import('playwright').Page} page
	 * @param {string} statusText
	 * @param {number} viewportWidth
	 */
	const assertSlugPreviewLayout = async (page, statusText, viewportWidth) => {
		const statusLocator = page.getByText(statusText, { exact: true });
		await statusLocator.waitFor({ state: 'visible', timeout: 5_000 });

		const metrics = await page.evaluate((expectedStatus) => {
			const handleInput = document.querySelector('#handle');
			const previewRow = handleInput?.nextElementSibling;
			const slugP = previewRow?.querySelector('p');
			const slugCode = slugP?.querySelector('code');
			const statusSpan = Array.from(previewRow?.querySelectorAll('span') || []).find(
				(el) => el.textContent?.trim() === expectedStatus
			);
			if (!previewRow || !slugP || !slugCode || !statusSpan) return null;
			const rowRect = previewRow.getBoundingClientRect();
			const slugRect = slugP.getBoundingClientRect();
			const codeRect = slugCode.getBoundingClientRect();
			const statusRect = statusSpan.getBoundingClientRect();
			const rectOverlaps = (/** @type {DOMRect} */ a, /** @type {DOMRect} */ b) =>
				!(
					a.right <= b.left + 0.5 ||
					b.right <= a.left + 0.5 ||
					a.bottom <= b.top + 0.5 ||
					b.bottom <= a.top + 0.5
				);
			const overlaps = rectOverlaps(slugRect, statusRect) || rectOverlaps(codeRect, statusRect);
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				innerWidth: window.innerWidth,
				rowRight: rowRect.right,
				slugRight: Math.max(slugRect.right, codeRect.right),
				statusRight: statusRect.right,
				overlaps
			};
		}, statusText);

		assert.ok(metrics, `Expected slug preview row and status "${statusText}" to render`);
		assert.equal(
			metrics.overlaps,
			false,
			`Slug preview and "${statusText}" badge must not overlap at ${viewportWidth}px`
		);
		assert.ok(
			metrics.docScrollWidth <= metrics.innerWidth + 1,
			`Page must not overflow horizontally at ${viewportWidth}px for "${statusText}" (scrollWidth=${metrics.docScrollWidth}, innerWidth=${metrics.innerWidth})`
		);
		assert.ok(
			metrics.slugRight <= metrics.innerWidth + 1 && metrics.statusRight <= metrics.innerWidth + 1,
			`Slug preview (${metrics.slugRight}) and "${statusText}" (${metrics.statusRight}) must fit within ${viewportWidth}px viewport`
		);
	};

	try {
		const newGroupReload = buildNewGroupReloadFixture();
		const newGroupId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: newGroupReload.data,
			form: newGroupReload.form
		});

		for (const width of [320, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 844 },
				hasTouch: true,
				isMobile: true
			});
			await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
			const page = await context.newPage();

			let slugCheckMode = 'available';
			/** @type {{ resolve: (() => void) | null }} */
			const pendingCheck = { resolve: null };
			await page.route('**/api/groups/check-slug*', async (route) => {
				const parsed = new URL(route.request().url());
				const slug = parsed.searchParams.get('slug') || '';
				if (slugCheckMode === 'pending') {
					await new Promise((resolvePending) => {
						pendingCheck.resolve = () => resolvePending(undefined);
					});
				}
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						slug,
						available: slugCheckMode === 'available',
						...(slugCheckMode === 'invalid' ? { reason: 'too_short_or_invalid' } : {})
					})
				});
			});

			await gotoReady(page, `${sharedHarness.baseUrl}/__fixture__/${newGroupId}`);
			await page.waitForTimeout(150);

			const isCoarsePointer = await page.evaluate(
				() => window.matchMedia('(pointer: coarse)').matches
			);
			assert.equal(
				isCoarsePointer,
				true,
				`Expected (pointer: coarse) to match at ${width}px mobile emulation`
			);

			// Verify all required interactive targets measure >= 44px tall under coarse pointer
			const targetHeights = await page.evaluate(() => {
				const measure = (/** @type {Element[]} */ elements) =>
					elements.map((el) => ({
						text: (el.textContent || '').trim(),
						height: Math.round(el.getBoundingClientRect().height * 100) / 100
					}));

				const clearButtons = Array.from(document.querySelectorAll('button')).filter(
					(btn) => btn.textContent?.trim() === 'Clear'
				);
				const removeButtons = Array.from(document.querySelectorAll('button')).filter(
					(btn) => btn.textContent?.trim() === 'Remove'
				);
				const addSocialButtons = Array.from(document.querySelectorAll('button')).filter(
					(btn) => btn.textContent?.trim() === '+ Add Social Link'
				);
				const duplicateLinks = Array.from(
					document.querySelectorAll('section ul li a[href^="/groups/"]')
				);
				const taxonomyGroups = [
					'group_type_ids',
					'audience_focus_ids',
					'riding_discipline_ids',
					'skill_level_ids'
				].map((name) => ({
					name,
					labels: measure(
						Array.from(document.querySelectorAll(`input[name="${name}"]`)).map(
							(input) => /** @type {Element} */ (input.closest('label'))
						)
					)
				}));

				return {
					clearButtons: measure(clearButtons),
					removeButtons: measure(removeButtons),
					addSocialButtons: measure(addSocialButtons),
					duplicateLinks: measure(duplicateLinks),
					taxonomyGroups
				};
			});

			assert.ok(targetHeights.clearButtons.length >= 1, 'Expected Website Clear button');
			assert.ok(targetHeights.removeButtons.length >= 1, 'Expected social Remove buttons');
			assert.ok(targetHeights.addSocialButtons.length >= 1, 'Expected + Add Social Link button');
			assert.ok(targetHeights.duplicateLinks.length >= 1, 'Expected duplicate candidate link');

			/** @type {Array<[string, Array<{ text: string; height: number }>]>} */
			const targetGroups = [
				['Website Clear', targetHeights.clearButtons],
				['Social Remove', targetHeights.removeButtons],
				['+ Add Social Link', targetHeights.addSocialButtons],
				['Duplicate candidate link', targetHeights.duplicateLinks]
			];
			for (const [label, items] of targetGroups) {
				for (const item of items) {
					assert.ok(
						item.height >= 44,
						`${label} ("${item.text}") must be >= 44px tall at ${width}px (got ${item.height}px)`
					);
				}
			}

			for (const group of targetHeights.taxonomyGroups) {
				assert.ok(
					group.labels.length >= 1,
					`Expected taxonomy checkbox labels for ${group.name} at ${width}px`
				);
				for (const item of group.labels) {
					assert.ok(
						item.height >= 44,
						`Taxonomy label "${item.text}" (${group.name}) must be >= 44px tall at ${width}px (got ${item.height}px)`
					);
				}
			}

			// Verify 40+ character slug wraps cleanly with zero overlap/overflow across status states
			slugCheckMode = 'available';
			await page.fill('#handle', LONG_SLUG);
			await assertSlugPreviewLayout(page, '✓ Available', width);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && width === 375) {
				await page.locator('#tagline').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: join(sharedHarness.tempCacheDir, 'groups-new-mobile-375-identity.png'),
					fullPage: false
				});
				await page.locator('#contact-heading').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: join(sharedHarness.tempCacheDir, 'groups-new-mobile-375-contact.png'),
					fullPage: false
				});
				await page.locator('#categories-heading').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: join(sharedHarness.tempCacheDir, 'groups-new-mobile-375-categories.png'),
					fullPage: false
				});
			}

			slugCheckMode = 'taken';
			await page.fill('#handle', `${LONG_SLUG}-2`);
			await assertSlugPreviewLayout(page, '✗ Already taken', width);

			slugCheckMode = 'pending';
			await page.fill('#handle', `${LONG_SLUG}-3`);
			await assertSlugPreviewLayout(page, 'Checking…', width);
			pendingCheck.resolve?.();
			pendingCheck.resolve = null;

			slugCheckMode = 'invalid';
			await page.fill('#handle', `${LONG_SLUG}-4`);
			await assertSlugPreviewLayout(page, 'Use 3+ letters/numbers', width);

			await context.close();
		}

		// Verify 1280px desktop layout keeps multi-column Identity, Contact, and 4-column Categories intact
		const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await desktopContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const desktopPage = await desktopContext.newPage();
		await gotoReady(desktopPage, `${sharedHarness.baseUrl}/__fixture__/${newGroupId}`);
		await desktopPage.waitForTimeout(150);

		const desktopLayout = await desktopPage.evaluate(() => {
			const nameRect = document.querySelector('#name')?.getBoundingClientRect();
			const handleRect = document.querySelector('#handle')?.getBoundingClientRect();
			const websiteRect = document.querySelector('#website_url')?.getBoundingClientRect();
			const emailRect = document.querySelector('#public_contact_email')?.getBoundingClientRect();
			const categoryFieldsets = Array.from(
				document.querySelectorAll('section[aria-labelledby="categories-heading"] fieldset')
			).map((el) => el.getBoundingClientRect());
			return {
				identityTwoCol: Boolean(
					nameRect && handleRect && Math.abs(nameRect.top - handleRect.top) < 20
				),
				contactTwoCol: Boolean(
					websiteRect && emailRect && Math.abs(websiteRect.top - emailRect.top) < 20
				),
				categoryFourCol:
					categoryFieldsets.length === 4 &&
					categoryFieldsets.every((r, i) => i === 0 || r.left > categoryFieldsets[i - 1].left)
			};
		});

		assert.equal(desktopLayout.identityTwoCol, true, 'Desktop Identity must stay 2-column');
		assert.equal(desktopLayout.contactTwoCol, true, 'Desktop Contact must stay 2-column');
		assert.equal(
			desktopLayout.categoryFourCol,
			true,
			'Desktop Categories & Tags must stay 4-column'
		);

		await desktopContext.close();
	} finally {
		await browser.close();
	}
});

test('Playwright verifies /groups/new Autofill from Links fills blank fields only, respects countryTouched and custom slug, shows status summary, and supports one-click undo', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});

		/** @param {string} url */
		const gotoReady = async (url) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(url, { waitUntil: 'load' });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 15_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 15_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		await page.route('**/api/groups/check-slug*', async (route) => {
			const url = new URL(route.request().url());
			const slug = url.searchParams.get('slug') || '';
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ slug, available: true })
			});
		});

		const baseTaxonomies = {
			groupsNavUser: { id: 'user-1', email: 'rider@example.org' },
			group_types: [
				{ id: 1, name: 'Racing' },
				{ id: 2, name: 'Advocacy' }
			],
			audience_focuses: [
				{ id: 1, name: 'Open to All' },
				{ id: 2, name: 'Women-Only' }
			],
			riding_disciplines: [
				{ id: 1, name: 'Road Cycling' },
				{ id: 2, name: 'Gravel Riding' }
			],
			skill_levels: [
				{ id: 1, name: 'Beginner' },
				{ id: 2, name: 'Intermediate' }
			]
		};

		// 1. Pre-populated fields + custom slug + existing cover/location/links:
		// AI tries to overwrite completed fields, sends empty strings, and supplies remaining blank fields + categories
		const populatedFixtureId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: baseTaxonomies,
			form: {
				values: {
					name: 'Mesa Morning Velo',
					slug: 'custom-mesa-velo',
					tagline: 'User-written sunrise tagline',
					description: 'User-written group description.',
					cover_photo_url: SVG_BANNER_DATA_URL,
					city: 'Mesa',
					state_region: 'Arizona',
					country: 'US',
					latitude: '33.415184',
					longitude: '-111.831472',
					website_url: 'https://mesamorningvelo.org',
					social_links: JSON.stringify({
						instagram: 'https://instagram.com/mesamorningvelo'
					}),
					group_type_ids: ['1']
				}
			}
		});

		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${populatedFixtureId}`);

		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: {
						name: 'AI Overwrite Attempt Name',
						tagline: '   ',
						description: '',
						cover_photo_url: 'https://example.org/ai-cover.jpg',
						city: '',
						state_region: 'AI Overwrite State',
						country: 'CA',
						latitude: 43.6532,
						longitude: -79.3832,
						website_url: 'https://ai-overwrite.example.org',
						public_contact_email: 'rides@mesamorningvelo.org',
						public_phone_number: '(480) 555-0142',
						preferred_contact_method_instructions: 'Instagram DM or email',
						how_to_join_instructions: 'Show up 10 minutes before rollout at Usery Pass trailhead.',
						social_links: {
							instagram: 'https://instagram.com/ai-overwrite',
							facebook: 'https://facebook.com/mesamorningvelo',
							youtube: 'https://youtube.com/@mesamorningvelo'
						}
					},
					categories: {
						group_types: ['Advocacy'],
						riding_disciplines: ['Gravel Riding']
					}
				})
			});
		});

		const autofillBar = page.locator('[data-autofill-bar]');
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();

		const statusEl = autofillBar.locator('[role="status"]');
		await statusEl.waitFor({ state: 'visible' });
		const statusText = (await statusEl.textContent())?.trim() || '';
		assert.match(statusText, /Filled 6 blank fields and 2 categories/);
		assert.match(statusText, /Kept \d+ existing fields?/);

		const afterAutofill = await page.evaluate(() => ({
			name: /** @type {HTMLInputElement} */ (document.querySelector('#name')).value,
			slug: /** @type {HTMLInputElement} */ (document.querySelector('#handle')).value,
			tagline: /** @type {HTMLInputElement} */ (document.querySelector('#tagline')).value,
			description: /** @type {HTMLTextAreaElement} */ (document.querySelector('#description'))
				.value,
			coverUrl: /** @type {HTMLInputElement} */ (document.querySelector('#cover_photo_url')).value,
			city: /** @type {HTMLInputElement} */ (document.querySelector('#city')).value,
			stateRegion: /** @type {HTMLInputElement} */ (document.querySelector('#state_region')).value,
			country: /** @type {HTMLSelectElement} */ (document.querySelector('#country')).value,
			lat: /** @type {HTMLInputElement} */ (document.querySelector('#latitude')).value,
			lng: /** @type {HTMLInputElement} */ (document.querySelector('#longitude')).value,
			websiteUrl: /** @type {HTMLInputElement} */ (document.querySelector('#website_url')).value,
			publicEmail: /** @type {HTMLInputElement} */ (document.querySelector('#public_contact_email'))
				.value,
			publicPhone: /** @type {HTMLInputElement} */ (document.querySelector('#public_phone_number'))
				.value,
			preferredContact: /** @type {HTMLInputElement} */ (
				document.querySelector('#preferred_contact_method_instructions')
			).value,
			howToJoin: /** @type {HTMLTextAreaElement} */ (
				document.querySelector('#how_to_join_instructions')
			).value,
			socialLinks: JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('#social_links')).value || '{}'
			),
			groupTypeIds: Array.from(
				document.querySelectorAll('input[name="group_type_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value),
			ridingDisciplineIds: Array.from(
				document.querySelectorAll('input[name="riding_discipline_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value)
		}));

		// Completed user values & custom slug must remain untouched
		assert.equal(afterAutofill.name, 'Mesa Morning Velo');
		assert.equal(afterAutofill.slug, 'custom-mesa-velo');
		assert.equal(afterAutofill.tagline, 'User-written sunrise tagline');
		assert.equal(afterAutofill.description, 'User-written group description.');
		assert.equal(afterAutofill.coverUrl, SVG_BANNER_DATA_URL);
		assert.equal(afterAutofill.city, 'Mesa');
		assert.equal(afterAutofill.stateRegion, 'Arizona');
		assert.equal(afterAutofill.country, 'US');
		assert.equal(afterAutofill.lat, '33.415184');
		assert.equal(afterAutofill.lng, '-111.831472');
		assert.equal(afterAutofill.websiteUrl, 'https://mesamorningvelo.org');
		assert.equal(afterAutofill.socialLinks.instagram, 'https://instagram.com/mesamorningvelo');

		// Blank fields, blank social row, new social row, and additive categories must be populated
		assert.equal(afterAutofill.publicEmail, 'rides@mesamorningvelo.org');
		assert.equal(afterAutofill.publicPhone, '(480) 555-0142');
		assert.equal(afterAutofill.preferredContact, 'Instagram DM or email');
		assert.equal(
			afterAutofill.howToJoin,
			'Show up 10 minutes before rollout at Usery Pass trailhead.'
		);
		assert.equal(afterAutofill.socialLinks.facebook, 'https://facebook.com/mesamorningvelo');
		assert.equal(afterAutofill.socialLinks.youtube, 'https://youtube.com/@mesamorningvelo');
		assert.deepEqual(afterAutofill.groupTypeIds, ['1', '2']);
		assert.deepEqual(afterAutofill.ridingDisciplineIds, ['2']);

		// Clicking Undo autofill restores every changed field, social row, and category and clears status
		const undoButton = autofillBar.getByRole('button', { name: 'Undo autofill' });
		assert.equal(await undoButton.isVisible(), true);
		await undoButton.click();

		assert.equal(await statusEl.count(), 0, 'Undo autofill must clear the status summary');
		assert.equal(await undoButton.count(), 0, 'Undo autofill button must hide after restoring');

		const afterUndo = await page.evaluate(() => ({
			name: /** @type {HTMLInputElement} */ (document.querySelector('#name')).value,
			slug: /** @type {HTMLInputElement} */ (document.querySelector('#handle')).value,
			publicEmail: /** @type {HTMLInputElement} */ (document.querySelector('#public_contact_email'))
				.value,
			publicPhone: /** @type {HTMLInputElement} */ (document.querySelector('#public_phone_number'))
				.value,
			preferredContact: /** @type {HTMLInputElement} */ (
				document.querySelector('#preferred_contact_method_instructions')
			).value,
			howToJoin: /** @type {HTMLTextAreaElement} */ (
				document.querySelector('#how_to_join_instructions')
			).value,
			socialLinks: JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('#social_links')).value || '{}'
			),
			socialRowPlatforms: Array.from(document.querySelectorAll('[data-social-row]')).map((el) =>
				el.getAttribute('data-social-row')
			),
			groupTypeIds: Array.from(
				document.querySelectorAll('input[name="group_type_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value),
			ridingDisciplineIds: Array.from(
				document.querySelectorAll('input[name="riding_discipline_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value)
		}));

		assert.equal(afterUndo.name, 'Mesa Morning Velo');
		assert.equal(afterUndo.slug, 'custom-mesa-velo');
		assert.equal(afterUndo.publicEmail, '');
		assert.equal(afterUndo.publicPhone, '');
		assert.equal(afterUndo.preferredContact, '');
		assert.equal(afterUndo.howToJoin, '');
		assert.deepEqual(afterUndo.socialLinks, {
			instagram: 'https://instagram.com/mesamorningvelo'
		});
		assert.deepEqual(afterUndo.socialRowPlatforms, ['instagram', 'facebook']);
		assert.deepEqual(afterUndo.groupTypeIds, ['1']);
		assert.deepEqual(afterUndo.ridingDisciplineIds, []);

		// Re-run autofill, make manual post-autofill edits (text, social rows, categories),
		// run a no-op autofill, verify Undo is preserved across the no-op, and verify Undo
		// reverses only the untouched autofill changes while preserving all manual edits made afterward.
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await statusEl.waitFor({ state: 'visible' });

		// Manual edits after autofill:
		// 1) Edit an existing text field and an autofilled text field
		await page.fill('#tagline', 'Manually edited sunrise tagline');
		await page.fill('#public_contact_email', 'custom@mesamorningvelo.org');
		// 2) Edit an existing social row and add a new manual social row
		await page
			.getByRole('textbox', { name: 'Instagram link' })
			.fill('https://instagram.com/mesamorningedited');
		await page.getByRole('button', { name: '+ Add Social Link' }).click();
		const addedSocialRow = page.locator('[data-social-row]').last();
		await addedSocialRow.locator('select').selectOption('strava');
		await addedSocialRow.locator('input[type="text"]').fill('https://strava.com/clubs/mesamorning');
		// 3) Manually edit categories:
		// - uncheck pre-existing group type 1
		// - deselect and deliberately reselect autofill-added group type 2 (must be preserved on Undo)
		// - check discipline 1 and skill level 1 (leaving autofill-added discipline 2 untouched)
		await page.locator('input[name="group_type_ids"][value="1"]').uncheck();
		await page.locator('input[name="group_type_ids"][value="2"]').uncheck();
		await page.locator('input[name="group_type_ids"][value="2"]').check();
		await page.locator('input[name="riding_discipline_ids"][value="1"]').check();
		await page.locator('input[name="skill_level_ids"][value="1"]').check();

		// Click Autofill from Links a second time when everything returned is already filled (no-op)
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await page.waitForFunction(
			() =>
				document.querySelector('[data-autofill-bar] [role="status"]')?.textContent?.trim() ===
				'All details are already filled'
		);
		assert.equal(
			await autofillBar.getByRole('button', { name: 'Undo autofill' }).count(),
			1,
			'Undo autofill must be preserved across a no-op autofill'
		);

		// Click Undo autofill: reverses only untouched autofill changes from the last successful pass
		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();
		assert.equal(await statusEl.count(), 0, 'Undo autofill must clear the status summary');
		assert.equal(await undoButton.count(), 0, 'Undo autofill button must hide after restoring');

		const afterSelectiveUndo = await page.evaluate(() => ({
			tagline: /** @type {HTMLInputElement} */ (document.querySelector('#tagline')).value,
			publicEmail: /** @type {HTMLInputElement} */ (document.querySelector('#public_contact_email'))
				.value,
			publicPhone: /** @type {HTMLInputElement} */ (document.querySelector('#public_phone_number'))
				.value,
			preferredContact: /** @type {HTMLInputElement} */ (
				document.querySelector('#preferred_contact_method_instructions')
			).value,
			howToJoin: /** @type {HTMLTextAreaElement} */ (
				document.querySelector('#how_to_join_instructions')
			).value,
			socialLinks: JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('#social_links')).value || '{}'
			),
			socialRowPlatforms: Array.from(document.querySelectorAll('[data-social-row]')).map((el) =>
				el.getAttribute('data-social-row')
			),
			groupTypeIds: Array.from(
				document.querySelectorAll('input[name="group_type_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value),
			ridingDisciplineIds: Array.from(
				document.querySelectorAll('input[name="riding_discipline_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value),
			skillLevelIds: Array.from(
				document.querySelectorAll('input[name="skill_level_ids"]:checked')
			).map((el) => /** @type {HTMLInputElement} */ (el).value)
		}));

		// Post-autofill manual edits must be preserved
		assert.equal(afterSelectiveUndo.tagline, 'Manually edited sunrise tagline');
		assert.equal(afterSelectiveUndo.publicEmail, 'custom@mesamorningvelo.org');
		assert.deepEqual(afterSelectiveUndo.socialLinks, {
			instagram: 'https://instagram.com/mesamorningedited',
			strava: 'https://strava.com/clubs/mesamorning'
		});
		assert.deepEqual(afterSelectiveUndo.socialRowPlatforms, ['instagram', 'facebook', 'strava']);
		assert.deepEqual(afterSelectiveUndo.groupTypeIds, ['2']);
		assert.deepEqual(afterSelectiveUndo.ridingDisciplineIds, ['1']);
		assert.deepEqual(afterSelectiveUndo.skillLevelIds, ['1']);

		// Untouched autofilled fields must be reverted
		assert.equal(afterSelectiveUndo.publicPhone, '');
		assert.equal(afterSelectiveUndo.preferredContact, '');
		assert.equal(afterSelectiveUndo.howToJoin, '');

		// 1a. Changing the platform of an autofill-filled selectable social row preserves it on Undo
		// while an untouched autofill-filled social row (facebook) is still cleared
		await page.getByRole('button', { name: '+ Add Social Link' }).click();
		const selectableYoutubeRow = page.locator('[data-social-row]').last();
		await selectableYoutubeRow.locator('select').selectOption('youtube');
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await statusEl.waitFor({ state: 'visible' });

		assert.equal(
			await page.locator('[data-social-row="youtube"] input[type="text"]').inputValue(),
			'https://youtube.com/@mesamorningvelo'
		);
		assert.equal(
			await page.locator('[data-social-row="facebook"] input[type="text"]').inputValue(),
			'https://facebook.com/mesamorningvelo'
		);

		// Change the autofill-filled youtube row's platform to discord (keeping its URL)
		await page.locator('[data-social-row="youtube"] select').selectOption('discord');
		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();

		const afterPlatformChangeUndo = await page.evaluate(() => ({
			socialLinks: JSON.parse(
				/** @type {HTMLInputElement} */ (document.querySelector('#social_links')).value || '{}'
			),
			socialRowPlatforms: Array.from(document.querySelectorAll('[data-social-row]')).map((el) =>
				el.getAttribute('data-social-row')
			)
		}));
		assert.deepEqual(afterPlatformChangeUndo.socialLinks, {
			instagram: 'https://instagram.com/mesamorningedited',
			strava: 'https://strava.com/clubs/mesamorning',
			discord: 'https://youtube.com/@mesamorningvelo'
		});
		assert.deepEqual(afterPlatformChangeUndo.socialRowPlatforms, [
			'instagram',
			'facebook',
			'strava',
			'discord'
		]);

		await page.unroute('**/api/ai/enrich-group');

		// 1b. No-op autofill with no prior successful autofill shows "All details are already filled" and no Undo button
		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: {
						name: 'Already Filled Name',
						tagline: 'Already Filled Tagline'
					},
					categories: {}
				})
			});
		});
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await page.waitForFunction(
			() =>
				document.querySelector('[data-autofill-bar] [role="status"]')?.textContent?.trim() ===
				'All details are already filled'
		);
		assert.equal(
			await autofillBar.getByRole('button', { name: 'Undo autofill' }).count(),
			0,
			'Undo autofill must not render when no prior autofill changed anything'
		);
		await page.unroute('**/api/ai/enrich-group');

		// 1c. Coordinate-only update is counted in the summary, updates lat/lng, and offers Undo
		const coordsBlankFixtureId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: baseTaxonomies,
			form: {
				values: {
					name: 'Mesa Morning Velo',
					slug: 'mesa-morning-velo',
					city: 'Mesa',
					state_region: 'Arizona',
					country: 'US',
					website_url: 'https://mesamorningvelo.org'
				}
			}
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${coordsBlankFixtureId}`);
		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: {
						name: 'Ignored Overwrite Name',
						city: 'Ignored Overwrite City',
						latitude: 33.415184,
						longitude: -111.831472
					},
					categories: {}
				})
			});
		});

		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await statusEl.waitFor({ state: 'visible' });
		const coordsStatusText = (await statusEl.textContent())?.trim() || '';
		assert.match(coordsStatusText, /Filled 1 blank field/);
		assert.equal(await page.inputValue('#latitude'), '33.415184');
		assert.equal(await page.inputValue('#longitude'), '-111.831472');
		assert.equal(
			await autofillBar.getByRole('button', { name: 'Undo autofill' }).isVisible(),
			true,
			'Coordinate-only update must offer Undo autofill'
		);

		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();
		assert.equal(await page.inputValue('#latitude'), '');
		assert.equal(await page.inputValue('#longitude'), '');
		assert.equal(await page.inputValue('#city'), 'Mesa');
		assert.equal(await page.inputValue('#state_region'), 'Arizona');
		await page.unroute('**/api/ai/enrich-group');

		// Clearing autofilled location must invalidate a geocoder request already in flight.
		await page.addInitScript(() => {
			const callbacks = [];
			/** @type {any} */ (window).__pendingGeocodeCallbacks = callbacks;
			/** @type {any} */ (window).google = {
				maps: {
					places: {},
					GeocoderStatus: { OK: 'OK' },
					Geocoder: function () {
						this.geocode = (_request, callback) => callbacks.push(callback);
					}
				}
			};
		});
		const pendingGeocodeFixtureId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: baseTaxonomies,
			form: {
				values: {
					name: 'Mesa Morning Velo',
					slug: 'mesa-morning-velo',
					website_url: 'https://mesamorningvelo.org'
				}
			}
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${pendingGeocodeFixtureId}`);
		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: { city: 'Mesa', state_region: 'Arizona', country: 'US' },
					categories: {}
				})
			});
		});
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await page.waitForFunction(
			() => /** @type {any} */ (window).__pendingGeocodeCallbacks?.length === 1
		);
		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();
		assert.equal(await page.inputValue('#city'), '');
		assert.equal(await page.inputValue('#state_region'), '');
		await page.evaluate(() =>
			/** @type {any} */ (window).__pendingGeocodeCallbacks[0](
				[{ geometry: { location: { lat: () => 12.345, lng: () => -67.89 } } }],
				'OK'
			)
		);
		await page.waitForTimeout(50);
		assert.equal(await page.inputValue('#latitude'), '');
		assert.equal(await page.inputValue('#longitude'), '');
		await page.unroute('**/api/ai/enrich-group');

		// Returning from pending location B to previously geocoded A must also invalidate B.
		const returnToKnownLocationFixtureId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: baseTaxonomies,
			form: {
				values: {
					name: 'Mesa Morning Velo',
					slug: 'mesa-morning-velo',
					city: 'Mesa',
					country: 'US',
					website_url: 'https://mesamorningvelo.org'
				}
			}
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${returnToKnownLocationFixtureId}`);
		await page.waitForFunction(
			() => /** @type {any} */ (window).__pendingGeocodeCallbacks?.length === 1
		);
		await page.evaluate(() =>
			/** @type {any} */ (window).__pendingGeocodeCallbacks[0](
				[{ geometry: { location: { lat: () => 33.415184, lng: () => -111.831472 } } }],
				'OK'
			)
		);
		await page.waitForFunction(
			() =>
				/** @type {HTMLInputElement | null} */ (document.querySelector('#latitude'))?.value ===
				'33.415184'
		);
		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ fields: { state_region: 'Arizona' }, categories: {} })
			});
		});
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await page.waitForFunction(
			() => /** @type {any} */ (window).__pendingGeocodeCallbacks?.length === 2
		);
		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();
		assert.equal(await page.inputValue('#state_region'), '');
		await page.evaluate(() =>
			/** @type {any} */ (window).__pendingGeocodeCallbacks[1](
				[{ geometry: { location: { lat: () => 99, lng: () => 99 } } }],
				'OK'
			)
		);
		await page.waitForTimeout(50);
		assert.equal(await page.inputValue('#latitude'), '33.415184');
		assert.equal(await page.inputValue('#longitude'), '-111.831472');
		await page.unroute('**/api/ai/enrich-group');

		// 2. Fresh form: default country ('US', untouched) updates to 'CA', blank name derives slug,
		// undo restores both, and manual country selection blocks country overwrite
		const freshFixtureId = sharedHarness.registerFixture({
			screen: 'new-group',
			data: baseTaxonomies,
			form: null
		});
		await gotoReady(`${sharedHarness.baseUrl}/__fixture__/${freshFixtureId}`);

		await page.fill('#website_url', 'https://torontovelo.example.ca');
		await page.route('**/api/ai/enrich-group', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: {
						name: 'Toronto Sunrise Velo',
						city: 'Toronto',
						state_region: 'Ontario',
						country: 'CA',
						latitude: 43.653226,
						longitude: -79.383184
					},
					categories: {}
				})
			});
		});

		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await statusEl.waitFor({ state: 'visible' });

		assert.equal(await page.inputValue('#name'), 'Toronto Sunrise Velo');
		assert.equal(await page.inputValue('#handle'), 'toronto-sunrise-velo');
		assert.equal(await page.inputValue('#city'), 'Toronto');
		assert.equal(await page.inputValue('#state_region'), 'Ontario');
		assert.equal(await page.inputValue('#country'), 'CA');
		assert.equal(await page.inputValue('#latitude'), '43.653226');
		assert.equal(await page.inputValue('#longitude'), '-79.383184');

		// Undo restores blank name, blank derived slug, and default US country
		await autofillBar.getByRole('button', { name: 'Undo autofill' }).click();
		assert.equal(await page.inputValue('#name'), '');
		assert.equal(await page.inputValue('#handle'), '');
		assert.equal(await page.inputValue('#city'), '');
		assert.equal(await page.inputValue('#state_region'), '');
		assert.equal(await page.inputValue('#country'), 'US');

		// Manually select GB -> countryTouched becomes true, so autofill preserves GB
		await page.selectOption('#country', 'GB');
		await autofillBar.getByRole('button', { name: 'Autofill from Links' }).click();
		await statusEl.waitFor({ state: 'visible' });
		assert.equal(await page.inputValue('#country'), 'GB');

		await page.unroute('**/api/ai/enrich-group');
		await context.close();
	} finally {
		await browser.close();
	}
});
