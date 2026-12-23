import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
const DOMAIN_PANEL_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/groups/DomainPurchasePanel.svelte'
);
const MANAGE_LAYOUT_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/routes/groups/[slug]/manage/+layout.svelte'
);
const PARTNER_EDITOR_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/groups/GroupSitePartnerEditor.svelte'
);
const PRESENCE_PAGE_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/routes/groups/[slug]/manage/presence/+page.svelte'
);

const SVG_DATA_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#d7f205"/><circle cx="64" cy="64" r="34" fill="#0b2533"/></svg>'
	);

const SIXTY_SEVEN_CHAR_COMMUNITY_DOMAIN =
	'southerntierbicycleclubbinghamtonandendicottweeklypeloton.community';
const SIXTY_THREE_CHAR_LABEL = 'southerntierbicycleclubbinghamtonendicottandowegoareaweeklyride';
const SIXTY_SEVEN_CHAR_COM_DOMAIN = `${SIXTY_THREE_CHAR_LABEL}.com`;
const MAX_LABEL_COMMUNITY_DOMAIN = `${SIXTY_THREE_CHAR_LABEL}.community`;
const SEVENTY_SIX_CHAR_FILENAME =
	'southerntierbicycleclubbinghamton2026springcenturysponsorprimarylockupv2.png';

assert.equal(SIXTY_SEVEN_CHAR_COMMUNITY_DOMAIN.length, 67);
assert.equal(SIXTY_THREE_CHAR_LABEL.length, 63);
assert.equal(SIXTY_SEVEN_CHAR_COM_DOMAIN.length, 67);
assert.equal(SEVENTY_SIX_CHAR_FILENAME.length, 76);

function buildPresenceStudioFixture({ initialView = 'profile' } = {}) {
	const group = {
		id: 'group-stbc',
		slug: 'southern-tier-bicycle-club',
		microsite_slug: 'southerntierbike',
		name: 'Southern Tier Bicycle Club',
		tagline: 'Friendly road and gravel rides across Binghamton and Endicott.',
		description:
			'Weekly no-drop rides, century prep, and welcoming group rollouts across the Southern Tier.',
		city: 'Binghamton',
		state_region: 'NY',
		country: 'US',
		zip_code: '13901',
		latitude: 42.0987,
		longitude: -75.918,
		logo_url: SVG_DATA_LOGO,
		cover_photo_url: '',
		website_url: 'https://southerntierbicycleclub.example.org',
		public_contact_email: 'rides@southerntierbicycleclub.example.org',
		public_phone_number: '607-555-0142',
		preferred_contact_method_instructions: 'Email or message us before your first Saturday ride.',
		how_to_join_instructions: 'Meet 15 minutes early with a helmet, water, and rear light.',
		membership_info: 'Annual club membership supports ride insurance and route markings.',
		activity_frequency: 'Weekly on Tuesdays and Saturdays',
		typical_activity_day_time: 'Saturdays at 8:00 AM',
		preferred_cta_kind: 'auto',
		preferred_cta_label: '',
		preferred_cta_url: '',
		social_links: { instagram: 'southerntierbike' }
	};

	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const siteConfig = syncSiteConfigWithCoreGroup(
		{
			...defaultSiteConfig,
			sponsor_items: [
				{
					name: 'Chenango River Cyclery',
					text: 'Mechanical support and neutral water stops.',
					logo: '',
					url: 'https://chenangocyclery.example.org'
				}
			],
			faq_1_q: 'Are rides no-drop?',
			faq_1_a: 'Yes, every C-pace social ride has a sweep leader.'
		},
		group
	);

	return {
		group,
		is_admin: false,
		can_manage_social: true,
		sponsorship_requests: [],
		group_types: [
			{ id: 1, name: 'Riding Club' },
			{ id: 2, name: 'Community Ride' }
		],
		audience_focuses: [
			{ id: 1, name: 'All Riders' },
			{ id: 2, name: 'Beginners Welcome' }
		],
		riding_disciplines: [
			{ id: 1, name: 'Road' },
			{ id: 2, name: 'Gravel' }
		],
		skill_levels: [{ id: 1, name: 'Casual / No-Drop' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1, 2],
			riding_discipline_ids: [1, 2],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'organizer@southerntierbicycleclub.example.org' }],
		donation_account: null,
		membership_billing_guard: { active_tier_count: 0 },
		stripe_status: '',
		stripe_reason: '',
		current_user_id: 'owner-1',
		current_profile: {
			user_id: 'owner-1',
			email: 'organizer@southerntierbicycleclub.example.org',
			admin: false
		},
		turnstileEnabled: false,
		customDomainIngressEnabled: true,
		micrositeSlug: 'southerntierbike',
		availableGroups: [
			{
				id: group.id,
				slug: group.slug,
				name: group.name,
				city: group.city,
				state_region: group.state_region
			}
		],
		groupTypeNames: ['Riding Club'],
		recommendedSiteTemplateId: 'community',
		siteConfig,
		defaultSiteConfig,
		previewPath: '/southerntierbike',
		directoryPreviewPath: `/groups/${group.slug}`,
		liveUrl: 'https://3fp.org/southerntierbike',
		directoryUrl: `https://3fp.org/groups/${group.slug}`,
		initialView,
		saved: '',
		generated: '',
		reset: ''
	};
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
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

/** @type {any} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups/southern-tier-bicycle-club/manage/presence');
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
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function refreshAll() {}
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
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:PresenceStudioShell.svelte': `
			<script>
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
				let { data } = $props();
			</script>
			<ManageLayout {data}>
				<PresenceStudioPage {data} form={null} />
			</ManageLayout>
		`,
		'virtual:presence-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import PresenceStudioShell from 'virtual:PresenceStudioShell.svelte';
			mount(PresenceStudioShell, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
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

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-presence-studio-layout-'));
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
				'src/routes/groups/[slug]/manage/+layout.svelte',
				'src/routes/groups/[slug]/manage/presence/+page.svelte',
				'src/lib/components/groups/DomainPurchasePanel.svelte',
				'src/lib/components/groups/GroupSitePartnerEditor.svelte'
			]
		},
		plugins: [
			{
				name: 'presence-studio-test-virtual-entries',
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

	const domainQuotes = [
		{
			domain: SIXTY_SEVEN_CHAR_COMMUNITY_DOMAIN,
			pricing: {
				purchase: { totalCents: 1899 },
				renewal: { totalCents: 2199 }
			}
		},
		{
			domain: SIXTY_SEVEN_CHAR_COM_DOMAIN,
			pricing: {
				purchase: { totalCents: 1499 },
				renewal: { totalCents: 1699 }
			}
		},
		{
			domain: MAX_LABEL_COMMUNITY_DOMAIN,
			pricing: {
				purchase: { totalCents: 1899 },
				renewal: { totalCents: 2199 }
			}
		}
	];

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname === '/api/groups/check-microsite-slug') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ available: true, reason: 'current' }));
				return;
			}

			if (url.pathname.endsWith('/domains/search') && req.method === 'POST') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { results: domainQuotes } }));
				return;
			}

			if (url.pathname.endsWith('/domains') && req.method === 'GET') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { domains: [] } }));
				return;
			}

			if (url.pathname.startsWith('/__test/presence')) {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="app-shell">
		<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
			<div id="app"></div>
		</main>
	</div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:presence-harness"></script>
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
	};

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('Presence Studio mobile layout CSS and markup contracts hold across modified components', () => {
	const domainPanelSource = readFileSync(DOMAIN_PANEL_SOURCE_PATH, 'utf8');
	const manageLayoutSource = readFileSync(MANAGE_LAYOUT_SOURCE_PATH, 'utf8');
	const partnerEditorSource = readFileSync(PARTNER_EDITOR_SOURCE_PATH, 'utf8');
	const presencePageSource = readFileSync(PRESENCE_PAGE_SOURCE_PATH, 'utf8');

	for (const selector of [
		'\\.domain-purchase-panel',
		'\\.domain-results',
		'\\.domain-checkout-fields'
	]) {
		assert.match(
			domainPanelSource,
			new RegExp(`${selector}\\s*\\{[\\s\\S]*?grid-template-columns:\\s*minmax\\(0,\\s*1fr\\)`),
			`Expected ${selector} to use minmax(0, 1fr)`
		);
		assert.match(
			domainPanelSource,
			new RegExp(`${selector}\\s*\\{[\\s\\S]*?min-width:\\s*0`),
			`Expected ${selector} to set min-width: 0`
		);
	}

	for (const selector of [
		'\\.domain-result',
		'\\.domain-result-name',
		'\\.domain-checkout-header',
		'\\.domain-checkout-domain'
	]) {
		assert.match(
			domainPanelSource,
			new RegExp(`${selector}\\s*\\{[\\s\\S]*?min-width:\\s*0`),
			`Expected ${selector} to set min-width: 0`
		);
		assert.match(
			domainPanelSource,
			new RegExp(`${selector}\\s*\\{[\\s\\S]*?overflow-wrap:\\s*anywhere`),
			`Expected ${selector} to set overflow-wrap: anywhere`
		);
	}

	assert.match(
		domainPanelSource,
		/@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.domain-result\s*\{[\s\S]*?flex-direction:\s*column/
	);
	assert.match(
		domainPanelSource,
		/@media\s*\(min-width:\s*900px\)\s*\{[\s\S]*?\.domain-results\s*\{[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/
	);

	assert.match(
		manageLayoutSource,
		/:is\(\.grid,\s*\.inline-grid,\s*\[class\*=':grid'\]\)\s*>\s*\*/
	);
	assert.match(
		manageLayoutSource,
		/:is\(\.grid,\s*\.inline-grid,\s*\[class\*=':grid'\]\)\s*>\s*\.contents\s*>\s*\*/
	);

	assert.match(partnerEditorSource, /class="label min-w-0"/);
	assert.match(partnerEditorSource, /class="btn preset-tonal-surface w-fit max-w-full"/);
	assert.match(partnerEditorSource, /class="block max-w-full truncate text-xs opacity-60"/);

	assert.match(
		presencePageSource,
		/import ManageActionRow from '#lib\/components\/groups\/ManageActionRow\.svelte';/
	);
	assert.equal(presencePageSource.includes('pb-28 sm:pb-12'), false);
	assert.match(presencePageSource, /class="mx-auto grid max-w-\[1800px\] gap-4 pb-12"/);
	assert.equal(presencePageSource.includes('fixed inset-x-3 bottom-3'), false);
	assert.match(
		presencePageSource,
		/data-testid="presence-publish-bar"[\s\S]{0,220}sticky bottom-3/
	);
	assert.equal(presencePageSource.includes('order-first'), false);
	assert.equal(presencePageSource.includes('2xl:order-last'), false);
	assert.match(
		presencePageSource,
		/<LandmarkAside[\s\S]{0,240}id="presence-live-preview"[\s\S]{0,240}tabindex=\{-1\}/
	);
	assert.match(
		presencePageSource,
		/<a[\s\S]{0,160}href="#presence-live-preview"[\s\S]{0,160}2xl:hidden/
	);
	assert.ok(
		presencePageSource.indexOf('<TabPanelShell') <
			presencePageSource.indexOf('id="presence-live-preview"'),
		'Expected <TabPanelShell> to precede <LandmarkAside id="presence-live-preview"> in DOM order'
	);
});

test('SSR renders Presence Studio views, partner filename truncation markup, and domain purchase panel', async () => {
	const { render } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { default: PresenceStudioShell } = await sharedHarness.vite.ssrLoadModule(
		'virtual:PresenceStudioShell.svelte'
	);
	const { default: GroupSitePartnerEditor } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/components/groups/GroupSitePartnerEditor.svelte'
	);

	const appearanceRendered = render(PresenceStudioShell, {
		props: { data: buildPresenceStudioFixture({ initialView: 'appearance' }) }
	});
	assert.match(appearanceRendered.body, /Refresh colors from logo/);
	assert.match(appearanceRendered.body, /data-testid="presence-publish-bar"/);

	const partnerRendered = render(GroupSitePartnerEditor, {
		props: {
			sponsors: [{ _editorId: 'sp-1', name: 'Partner One', url: '', text: '', logo: '' }],
			fileNames: { 'sp-1': SEVENTY_SIX_CHAR_FILENAME }
		}
	});
	assert.ok(partnerRendered.body.includes(SEVENTY_SIX_CHAR_FILENAME));
	assert.match(partnerRendered.body, /block max-w-full truncate/);
});

test('Playwright 375x667 verifies zero horizontal clipping, domain quotes/checkout, logo refresh button, 76-char partner filenames, and unblocked sticky publish bar across views', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true
		});
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) {
				sawOutdatedOptimizeDep = true;
			}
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

		const assertNoHorizontalOverflow = async (/** @type {string} */ label) => {
			const overflow = await page.evaluate(() => {
				const main = document.getElementById('main-content');
				const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
				if (!main || !panel) {
					throw new Error('Missing #main-content or active tabpanel');
				}
				const viewportWidth = window.innerWidth;
				const offending = [...panel.querySelectorAll('*')]
					.filter((el) => {
						if (el.classList.contains('sr-only')) return false;
						if (el.getAttribute('aria-hidden') === 'true') return false;
						const style = getComputedStyle(el);
						if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
							return false;
						// Allow intentionally scrollable tab strips
						if (el.closest('[overflow-x-auto], .overflow-x-auto')) return false;
						const rect = el.getBoundingClientRect();
						return rect.width > 0 && (rect.right > viewportWidth + 0.5 || rect.left < -0.5);
					})
					.slice(0, 5)
					.map((el) => {
						const rect = el.getBoundingClientRect();
						return {
							tag: el.tagName,
							className: el.className,
							text: (el.textContent || '').trim().slice(0, 50),
							left: Math.round(rect.left * 10) / 10,
							right: Math.round(rect.right * 10) / 10
						};
					});

				return {
					viewportWidth,
					docScrollWidth: document.documentElement.scrollWidth,
					mainScrollWidth: main.scrollWidth,
					mainClientWidth: main.clientWidth,
					offending
				};
			});

			assert.ok(
				overflow.docScrollWidth <= overflow.viewportWidth,
				`Expected document scrollWidth <= ${overflow.viewportWidth} in ${label}, got ${overflow.docScrollWidth}`
			);
			assert.ok(
				overflow.mainScrollWidth <= overflow.mainClientWidth + 1,
				`Expected #main-content scrollWidth <= ${overflow.mainClientWidth} in ${label}, got ${overflow.mainScrollWidth}`
			);
			assert.deepEqual(
				overflow.offending,
				[],
				`Expected zero elements clipped past ${overflow.viewportWidth}px in ${label}: ${JSON.stringify(overflow.offending)}`
			);
		};

		const fixtureId = sharedHarness.registerFixture(
			buildPresenceStudioFixture({ initialView: 'profile' })
		);
		await gotoReady(`${sharedHarness.origin}/__test/presence?id=${fixtureId}`);

		// 1. Verify sticky publish bar stays accessible mid-scroll AND unblocks bottom controls at max scroll in Profile view
		const profileScrollMetrics = await page.evaluate(() => {
			const panel = document.getElementById('presence-panel-profile');
			const bar = document.querySelector('[data-testid="presence-publish-bar"]');
			if (!panel || !bar) throw new Error('Missing presence-panel-profile or presence-publish-bar');
			panel.scrollIntoView({ block: 'start' });
			const midScrollBarRect = bar.getBoundingClientRect();
			const barStyle = getComputedStyle(bar);
			const helperLine = bar.querySelectorAll('p')[1];
			const helperDisplay = helperLine ? getComputedStyle(helperLine).display : 'missing';

			window.scrollTo(0, document.documentElement.scrollHeight);
			const maxScrollBarRect = bar.getBoundingClientRect();
			const ownerInviteInput = document.getElementById('owner-invite-email');
			if (!ownerInviteInput) throw new Error('Missing #owner-invite-email input');
			const ownerInviteRect = ownerInviteInput.getBoundingClientRect();

			return {
				position: barStyle.position,
				helperDisplay,
				barWidth: midScrollBarRect.width,
				pinnedWhileMidScroll:
					midScrollBarRect.bottom <= window.innerHeight &&
					midScrollBarRect.bottom >= window.innerHeight - 20,
				bottomControlAboveBarAtBottom: ownerInviteRect.bottom <= maxScrollBarRect.top
			};
		});

		assert.equal(profileScrollMetrics.position, 'sticky');
		assert.equal(
			profileScrollMetrics.helperDisplay,
			'none',
			'Expected duplicate publish bar helper text to hide below 640px'
		);
		assert.ok(
			profileScrollMetrics.pinnedWhileMidScroll,
			'Expected sticky publish bar to remain visible at viewport bottom while scrolling workspace'
		);
		assert.equal(
			profileScrollMetrics.bottomControlAboveBarAtBottom,
			true,
			'Expected bottom Group Managers invite input to sit above publish bar at max scroll'
		);
		await page.locator('#owner-invite-email').click({ trial: true });
		await assertNoHorizontalOverflow('profile');

		// Toggle dirty state and verify Discard changes + Publish changes wrap cleanly inside the 311px mobile publish bar
		await page.locator('#profile-tagline').fill('Updated Tuesday and Saturday social ride tagline');
		const dirtyBarMetrics = await page.evaluate(() => {
			const bar = document.querySelector('[data-testid="presence-publish-bar"]');
			if (!bar) throw new Error('Missing presence-publish-bar');
			const barRect = bar.getBoundingClientRect();
			const buttons = [...bar.querySelectorAll('button')].map((btn) => {
				const r = btn.getBoundingClientRect();
				return {
					text: (btn.textContent || '').trim(),
					left: r.left,
					right: r.right,
					withinBar: r.left >= barRect.left - 1 && r.right <= barRect.right + 1
				};
			});
			return {
				barWidth: Math.round(barRect.width),
				buttons
			};
		});
		assert.equal(dirtyBarMetrics.buttons.length, 2, 'Expected Discard changes and Publish changes');
		assert.ok(
			dirtyBarMetrics.buttons.every((b) => b.withinBar),
			`Expected dirty publish bar buttons to wrap inside ${dirtyBarMetrics.barWidth}px bar: ${JSON.stringify(dirtyBarMetrics.buttons)}`
		);
		await page.getByRole('button', { name: 'Discard changes' }).click();
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
			.click();
		await page.locator('dialog.confirm-dialog[open]').waitFor({ state: 'hidden' });

		// 2. Verify Appearance view: Refresh colors from logo button + Fine-tune typography details expansion
		await page.locator('#presence-view-appearance').click();
		const refreshBtnMetrics = await page.evaluate(() => {
			const btn = [...document.querySelectorAll('button')].find((el) =>
				(el.textContent || '').includes('Refresh colors from logo')
			);
			if (!btn) throw new Error('Missing Refresh colors from logo button');
			const rect = btn.getBoundingClientRect();
			return {
				left: rect.left,
				right: rect.right,
				width: rect.width,
				height: rect.height,
				whiteSpace: getComputedStyle(btn).whiteSpace,
				hasActionRowWrapper: Boolean(btn.closest('.manage-action-row'))
			};
		});
		assert.equal(refreshBtnMetrics.hasActionRowWrapper, true);
		assert.equal(refreshBtnMetrics.whiteSpace, 'normal');
		assert.ok(
			refreshBtnMetrics.right <= 375,
			`Expected Refresh colors from logo right edge <= 375px, got ${refreshBtnMetrics.right}px`
		);
		await assertNoHorizontalOverflow('appearance (closed details)');

		await page
			.locator('summary', { hasText: 'Fine-tune typography, panels, and custom hex colors' })
			.click();
		await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
		const typographyUnblocked = await page.evaluate(() => {
			const colorInputs = [...document.querySelectorAll('input[type="color"]')];
			const lastColor = colorInputs.at(-1);
			const bar = document.querySelector('[data-testid="presence-publish-bar"]');
			if (!lastColor || !bar) throw new Error('Missing color input or publish bar');
			return lastColor.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top;
		});
		assert.equal(
			typographyUnblocked,
			true,
			'Expected expanded typography color controls to remain above sticky publish bar'
		);
		await page.locator('input[type="color"]').last().click({ trial: true });
		await assertNoHorizontalOverflow('appearance (expanded details)');

		// 3. Verify Quick (AI & Extras) view: 76-character partner filename truncates with ellipsis and zero overflow
		await page.locator('#presence-view-quick').click();
		const sponsorFileInput = page.locator('input[type="file"][id^="sponsor-file-"]').first();
		await sponsorFileInput.setInputFiles({
			name: SEVENTY_SIX_CHAR_FILENAME,
			mimeType: 'image/png',
			buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
		});

		const partnerMetrics = await page.evaluate((expectedName) => {
			const spans = [...document.querySelectorAll('.truncate')];
			const filenameSpan = spans.find((el) => (el.textContent || '').trim() === expectedName);
			const chooseButton = [...document.querySelectorAll('button')].find(
				(el) => (el.textContent || '').trim() === 'Choose file'
			);
			const card = filenameSpan?.closest('article');
			if (!filenameSpan || !chooseButton || !card) {
				throw new Error('Missing partner filename span, Choose file button, or card');
			}
			const spanStyle = getComputedStyle(filenameSpan);
			const spanRect = filenameSpan.getBoundingClientRect();
			const cardRect = card.getBoundingClientRect();
			const chooseRect = chooseButton.getBoundingClientRect();

			return {
				display: spanStyle.display,
				textOverflow: spanStyle.textOverflow,
				overflowX: spanStyle.overflowX,
				spanRight: spanRect.right,
				cardRight: cardRect.right,
				chooseRight: chooseRect.right,
				isTruncated: filenameSpan.scrollWidth > filenameSpan.clientWidth
			};
		}, SEVENTY_SIX_CHAR_FILENAME);

		assert.equal(partnerMetrics.display, 'block');
		assert.equal(partnerMetrics.textOverflow, 'ellipsis');
		assert.equal(partnerMetrics.overflowX, 'hidden');
		assert.equal(
			partnerMetrics.isTruncated,
			true,
			'Expected 76-character filename to activate ellipsis truncation at 375px'
		);
		assert.ok(partnerMetrics.spanRight <= partnerMetrics.cardRight + 0.5);
		assert.ok(partnerMetrics.chooseRight <= partnerMetrics.cardRight + 0.5);
		await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
		await page.locator('button', { hasText: 'Choose file' }).first().click({ trial: true });
		await assertNoHorizontalOverflow('quick (76-char partner filename)');
		await page.getByRole('button', { name: 'Discard changes' }).click();
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
			.click();
		await page.locator('dialog.confirm-dialog[open]').waitFor({ state: 'hidden' });

		// 4. Verify Address view: 67-char domains, vertical stacking <640px, checkout inputs, unblocked Pay button, and 900px 2-col grids
		await page.locator('#presence-view-address').click();
		await page.locator('summary', { hasText: 'Find and buy a domain' }).click();
		await page.locator('.domain-purchase-panel button', { hasText: 'Search' }).click();
		await page.locator('.domain-result').first().waitFor({ state: 'visible' });

		const domainResultsMobile = await page.evaluate(() => {
			const panel = document.querySelector('.domain-purchase-panel');
			const results = [...document.querySelectorAll('.domain-result')];
			if (!panel || results.length < 3) {
				throw new Error('Expected domain search results in .domain-purchase-panel');
			}
			const panelRect = panel.getBoundingClientRect();
			return results.map((row) => {
				const rowStyle = getComputedStyle(row);
				const nameEl = row.querySelector('.domain-result-name');
				const btnEl = row.querySelector('button');
				if (!nameEl || !btnEl) throw new Error('Missing domain name or Select button');
				const rowRect = row.getBoundingClientRect();
				const nameRect = nameEl.getBoundingClientRect();
				const btnRect = btnEl.getBoundingClientRect();
				return {
					domain: (nameEl.textContent || '').trim(),
					flexDirection: rowStyle.flexDirection,
					rowFitsPanel: rowRect.right <= panelRect.right + 0.5,
					nameFitsRow: nameRect.right <= rowRect.right + 0.5,
					nameWrapped: nameRect.height > 24,
					btnFitsRow: btnRect.left >= rowRect.left - 0.5 && btnRect.right <= rowRect.right + 0.5
				};
			});
		});

		for (const item of domainResultsMobile) {
			assert.equal(item.flexDirection, 'column', 'Expected .domain-result to stack below 640px');
			assert.equal(item.rowFitsPanel, true, `Expected ${item.domain} card inside panel`);
			assert.equal(item.nameFitsRow, true, `Expected ${item.domain} label to wrap inside row`);
			assert.equal(item.nameWrapped, true, `Expected ${item.domain} to wrap across lines`);
			assert.equal(item.btnFitsRow, true, `Expected Select button visible for ${item.domain}`);
		}

		// Select the 67-character .community domain and verify checkout header, inputs, and bottom Continue to payment button
		await page.locator('.domain-result button').first().click();
		await page.locator('.domain-checkout-panel').waitFor({ state: 'visible' });
		await assertNoHorizontalOverflow('address (67-char domain checkout)');

		const checkoutMobile = await page.evaluate(() => {
			const checkout = document.querySelector('.domain-checkout-panel');
			const domainLabel = document.querySelector('.domain-checkout-domain');
			const fieldsGrid = document.querySelector('.domain-checkout-fields');
			const inputs = [...document.querySelectorAll('.domain-checkout-fields input')];
			const bar = document.querySelector('[data-testid="presence-publish-bar"]');
			const continueButton = [...document.querySelectorAll('.domain-checkout-panel button')].find(
				(b) => (b.textContent || '').includes('Continue to payment')
			);
			if (!checkout || !domainLabel || !fieldsGrid || !bar || !continueButton) {
				throw new Error('Missing expected domain checkout elements');
			}
			window.scrollTo(0, document.documentElement.scrollHeight);
			const checkoutRect = checkout.getBoundingClientRect();
			const domainRect = domainLabel.getBoundingClientRect();
			const continueRect = continueButton.getBoundingClientRect();
			const barRect = bar.getBoundingClientRect();

			return {
				selectedDomain: (domainLabel.textContent || '').trim(),
				fieldColumns: getComputedStyle(fieldsGrid).gridTemplateColumns.trim().split(/\s+/).length,
				inputCount: inputs.length,
				allInputsFit: inputs.every((inp) => {
					const r = inp.getBoundingClientRect();
					return r.left >= checkoutRect.left - 0.5 && r.right <= checkoutRect.right + 0.5;
				}),
				domainFitsCheckout: domainRect.right <= checkoutRect.right + 0.5,
				continueFitsCheckout: continueRect.right <= checkoutRect.right + 0.5,
				continueAboveBar: continueRect.bottom <= barRect.top
			};
		});

		assert.equal(checkoutMobile.selectedDomain, SIXTY_SEVEN_CHAR_COMMUNITY_DOMAIN);
		assert.equal(checkoutMobile.fieldColumns, 1);
		assert.equal(checkoutMobile.inputCount, 10);
		assert.equal(checkoutMobile.allInputsFit, true);
		assert.equal(checkoutMobile.domainFitsCheckout, true);
		assert.equal(checkoutMobile.continueFitsCheckout, true);
		assert.equal(checkoutMobile.continueAboveBar, true);
		await page
			.locator('.domain-checkout-panel button', { hasText: /Continue to payment/ })
			.click({ trial: true });

		// Verify 900px+ desktop breakpoint preserves 2-column grids in DomainPurchasePanel and shows publish helper line
		await page.setViewportSize({ width: 960, height: 800 });
		const desktopMetrics = await page.evaluate(() => {
			const resultsGrid = document.querySelector('.domain-results');
			const fieldsGrid = document.querySelector('.domain-checkout-fields');
			const firstResult = document.querySelector('.domain-result');
			const bar = document.querySelector('[data-testid="presence-publish-bar"]');
			const helperLine = bar?.querySelectorAll('p')[1];
			if (!resultsGrid || !fieldsGrid || !firstResult || !helperLine) {
				throw new Error('Missing domain grids or publish bar at 960px');
			}
			return {
				resultsCols: getComputedStyle(resultsGrid).gridTemplateColumns.trim().split(/\s+/).length,
				fieldsCols: getComputedStyle(fieldsGrid).gridTemplateColumns.trim().split(/\s+/).length,
				resultDirection: getComputedStyle(firstResult).flexDirection,
				helperDisplay: getComputedStyle(helperLine).display
			};
		});
		assert.equal(desktopMetrics.resultsCols, 2, 'Expected 2-column .domain-results above 900px');
		assert.equal(
			desktopMetrics.fieldsCols,
			2,
			'Expected 2-column .domain-checkout-fields above 900px'
		);
		assert.equal(desktopMetrics.resultDirection, 'row');
		assert.equal(desktopMetrics.helperDisplay, 'block');

		// 5. Restore 375x667 and verify remaining studio views (builder, navigation, rides, more) have zero overflow and unblocked bottom taps
		await page.setViewportSize({ width: 375, height: 667 });
		const remainingViews = [
			{
				view: 'builder',
				bottomButtonSelector: '.site-block-editor button, #presence-panel-builder button'
			},
			{
				view: 'navigation',
				bottomButtonSelector: '#presence-panel-navigation select'
			},
			{
				view: 'rides',
				bottomButtonSelector: '#presence-panel-rides input, #presence-panel-rides button'
			},
			{
				view: 'more',
				bottomButtonSelector: 'button:has-text("Reset to defaults")'
			}
		];

		for (const { view, bottomButtonSelector } of remainingViews) {
			await page.locator(`#presence-view-${view}`).click();
			await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
			await assertNoHorizontalOverflow(view);
			if (view === 'more') {
				const deleteButton = page.getByRole('button', { name: /Delete from display/i });
				await deleteButton.scrollIntoViewIfNeeded();
				await deleteButton.click({ trial: true });
			}
			const target = page.locator(bottomButtonSelector).filter({ visible: true }).last();
			await target.scrollIntoViewIfNeeded();
			await target.click({ trial: true });
		}

		// 6. Verify coarse-pointer 44px touch targets on website tabs, Remove logo, and taxonomy checkbox rows
		await page.locator('#presence-view-profile').click();
		await page.evaluate(() => window.scrollTo(0, 0));
		const touchMetrics = await page.evaluate(() => {
			const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
			const websiteTabIds = [
				'presence-view-builder',
				'presence-view-quick',
				'presence-view-navigation',
				'presence-view-appearance',
				'presence-view-rides',
				'presence-view-address',
				'presence-view-more'
			];
			const websiteTabs = websiteTabIds.map((id) => {
				const el = document.getElementById(id);
				if (!el) throw new Error(`Missing website tab #${id}`);
				const rect = el.getBoundingClientRect();
				return { id, width: rect.width, height: rect.height };
			});
			const removeLogo = document.querySelector('button[aria-label="Remove logo"]');
			if (!removeLogo) throw new Error('Missing Remove logo button');
			const removeLogoRect = removeLogo.getBoundingClientRect();

			const taxonomyHeadings = [
				'Group Types',
				'Audience Focus',
				'Riding Disciplines',
				'Skill Levels'
			];
			const taxonomyLabels = [];
			for (const headingText of taxonomyHeadings) {
				const heading = Array.from(document.querySelectorAll('#presence-panel-profile p')).find(
					(p) => p.textContent?.trim() === headingText
				);
				if (!heading?.parentElement) {
					throw new Error(`Missing taxonomy list for ${headingText}`);
				}
				const labels = Array.from(heading.parentElement.querySelectorAll('label'));
				if (!labels.length) {
					throw new Error(`Expected taxonomy checkbox labels under ${headingText}`);
				}
				for (const label of labels) {
					const rect = label.getBoundingClientRect();
					taxonomyLabels.push({
						headingText,
						text: label.textContent?.trim() || '',
						width: rect.width,
						height: rect.height
					});
				}
			}

			return {
				coarsePointer,
				websiteTabs,
				removeLogo: { width: removeLogoRect.width, height: removeLogoRect.height },
				taxonomyLabels
			};
		});
		assert.equal(touchMetrics.coarsePointer, true, 'Expected coarse pointer emulation');
		for (const tab of touchMetrics.websiteTabs) {
			assert.ok(
				tab.width >= 44 && tab.height >= 44,
				`Expected website tab ${tab.id} >= 44x44, got ${tab.width}x${tab.height}`
			);
		}
		assert.ok(
			touchMetrics.removeLogo.width >= 44 && touchMetrics.removeLogo.height >= 44,
			`Expected Remove logo button >= 44x44, got ${touchMetrics.removeLogo.width}x${touchMetrics.removeLogo.height}`
		);
		for (const row of touchMetrics.taxonomyLabels) {
			assert.ok(
				row.width >= 44 && row.height >= 44,
				`Expected taxonomy label "${row.headingText}: ${row.text}" >= 44x44, got ${row.width}x${row.height}`
			);
		}

		// 7. Verify builder mobile dialogs lock document scroll, contain overscroll, and dirty publish bar has zero Add section overlap at 375px and 320px
		await page.locator('#presence-view-builder').click();
		await page.evaluate(() => window.scrollTo(0, 0));
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

		const addSectionButtons = page.getByRole('button', { name: /Add section/i });
		assert.equal(
			await addSectionButtons.count(),
			2,
			'Expected toolbar and bottom inline Add section buttons below lg'
		);
		await addSectionButtons.first().click();

		const paletteSheet = page.locator('dialog#site-section-library');
		await paletteSheet.waitFor({ state: 'visible' });
		const paletteMetrics = await page.evaluate(() => {
			const dialog = document.querySelector('dialog#site-section-library');
			if (!dialog) throw new Error('Missing Add a section dialog');
			return {
				rootOverflow: document.documentElement.style.overflow,
				overscrollY: getComputedStyle(dialog).overscrollBehaviorY
			};
		});
		assert.equal(paletteMetrics.rootOverflow, 'hidden');
		assert.equal(paletteMetrics.overscrollY, 'contain');

		// Add a Text section to transition to Section settings and set dirty = true
		await paletteSheet.getByRole('button', { name: /^Text\b/i }).click();
		const inspectorSheet = page.locator('dialog#site-section-settings');
		await inspectorSheet.waitFor({ state: 'visible' });
		const inspectorMetrics = await page.evaluate(() => {
			const dialog = document.querySelector('dialog#site-section-settings');
			if (!dialog) throw new Error('Missing Section settings dialog');
			return {
				rootOverflow: document.documentElement.style.overflow,
				overscrollY: getComputedStyle(dialog).overscrollBehaviorY
			};
		});
		assert.equal(inspectorMetrics.rootOverflow, 'hidden');
		assert.equal(inspectorMetrics.overscrollY, 'contain');

		// Closing Section settings restores document scroll
		await inspectorSheet.getByRole('button', { name: /^Done$/ }).click();
		await inspectorSheet.waitFor({ state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

		const assertDirtyBuilderNoOverlap = async (/** @type {string} */ label) => {
			await assertNoHorizontalOverflow(label);
			const overlapCheck = await page.evaluate(() => {
				const bar = document.querySelector('[data-testid="presence-publish-bar"]');
				if (!bar) throw new Error('Missing presence-publish-bar');
				const barText = bar.textContent || '';
				const barRect = bar.getBoundingClientRect();
				const buttons = Array.from(document.querySelectorAll('button')).filter(
					(btn) => /Add section/i.test(btn.textContent || '') && btn.offsetParent !== null
				);
				const overlaps = buttons.map((btn) => {
					const rect = btn.getBoundingClientRect();
					const horizontalOverlap = rect.left < barRect.right && rect.right > barRect.left;
					const verticalOverlap = rect.top < barRect.bottom && rect.bottom > barRect.top;
					return {
						position: getComputedStyle(btn).position,
						overlaps: horizontalOverlap && verticalOverlap,
						rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }
					};
				});
				return {
					hasUnpublished: barText.includes('Unpublished changes ready'),
					hasDiscard: barText.includes('Discard changes'),
					hasPublish: barText.includes('Publish changes'),
					buttonCount: buttons.length,
					overlaps
				};
			});
			assert.equal(overlapCheck.hasUnpublished, true, `${label}: expected dirty publish bar copy`);
			assert.equal(overlapCheck.hasDiscard, true, `${label}: expected Discard changes button`);
			assert.equal(overlapCheck.hasPublish, true, `${label}: expected Publish changes button`);
			assert.equal(overlapCheck.buttonCount, 2, `${label}: expected 2 visible Add section buttons`);
			for (const btn of overlapCheck.overlaps) {
				assert.notEqual(
					btn.position,
					'fixed',
					`${label}: Add section button must not be position: fixed`
				);
				assert.equal(
					btn.overlaps,
					false,
					`${label}: Add section button overlapped presence-publish-bar (${JSON.stringify(btn.rect)})`
				);
			}
		};

		for (const viewport of [
			{ width: 375, height: 667, label: 'builder-dirty-375' },
			{ width: 320, height: 568, label: 'builder-dirty-320' }
		]) {
			await page.setViewportSize({ width: viewport.width, height: viewport.height });
			await page.evaluate(() => window.scrollTo(0, 0));
			await assertDirtyBuilderNoOverlap(`${viewport.label}-top`);
			await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
			await assertDirtyBuilderNoOverlap(`${viewport.label}-bottom`);
		}

		// Leaving the builder view while a dialog is open restores document scroll on unmount
		await page.setViewportSize({ width: 375, height: 667 });
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.getByRole('button', { name: /Hero/i }).first().click();
		await inspectorSheet.waitFor({ state: 'visible' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await inspectorSheet.getByRole('button', { name: /Edit Core Profile/i }).click();
		await page.waitForFunction(() => document.documentElement.style.overflow === '', null, {
			timeout: 5_000
		});
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
	} finally {
		await browser.close();
	}
});

test('Playwright 1600x900 (2xl) and 390x844 (mobile) verify Tab enters active TabPanelShell before LandmarkAside when Live Preview is enabled', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		await context.route(
			/\/(?:southerntierbike|groups\/southern-tier-bicycle-club)(?:\?.*)?$/,
			(route) =>
				route.fulfill({
					status: 200,
					contentType: 'text/html; charset=utf-8',
					body: '<!doctype html><html lang="en"><body><main>Preview Stub</main></body></html>'
				})
		);

		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		const fixtureId = sharedHarness.registerFixture(
			buildPresenceStudioFixture({ initialView: 'profile' })
		);
		await page.goto(`${sharedHarness.origin}/__test/presence?id=${fixtureId}`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
			timeout: 15_000
		});
		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);

		// Enable Show Live Preview
		const previewToggle = page.getByRole('button', { name: /Show Live Preview/i });
		await previewToggle.click();
		await page.locator('#presence-live-preview').waitFor({ state: 'visible' });

		const viewports = [
			{
				label: '2xl (1600x900)',
				width: 1600,
				height: 900,
				expectSideBySide: true,
				expectJumpLinkVisible: false
			},
			{
				label: 'mobile (390x844)',
				width: 390,
				height: 844,
				expectSideBySide: false,
				expectJumpLinkVisible: true
			}
		];

		for (const vp of viewports) {
			await page.setViewportSize({ width: vp.width, height: vp.height });

			const layout = await page.evaluate(() => {
				const panel = document.getElementById('presence-panel-profile');
				const bar = document.querySelector('[data-testid="presence-publish-bar"]');
				const aside = document.getElementById('presence-live-preview');
				const jumpLink = document.querySelector('a[href="#presence-live-preview"]');
				if (!panel || !bar || !aside || !jumpLink) {
					throw new Error('Missing panel, publish bar, preview aside, or jump link');
				}
				const panelRect = panel.getBoundingClientRect();
				const barRect = bar.getBoundingClientRect();
				const asideRect = aside.getBoundingClientRect();
				const jumpStyle = getComputedStyle(jumpLink);
				return {
					asideTag: aside.tagName,
					asideTabindex: aside.getAttribute('tabindex'),
					asideFollowsPanelInDom: Boolean(
						panel.compareDocumentPosition(aside) & Node.DOCUMENT_POSITION_FOLLOWING
					),
					asideOrder: getComputedStyle(aside).order,
					asideRightOfPanel: asideRect.left >= panelRect.right - 1,
					asideBelowBar: asideRect.top >= barRect.bottom - 1,
					jumpDisplay: jumpStyle.display,
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth
				};
			});

			assert.equal(layout.asideTag, 'ASIDE', `Expected <aside> in ${vp.label}`);
			assert.equal(layout.asideTabindex, '-1', `Expected tabindex="-1" on aside in ${vp.label}`);
			assert.equal(
				layout.asideFollowsPanelInDom,
				true,
				`Expected LandmarkAside to follow TabPanelShell in DOM in ${vp.label}`
			);
			assert.equal(layout.asideOrder, '0', `Expected no CSS order override in ${vp.label}`);
			assert.ok(
				layout.docScrollWidth <= layout.viewportWidth,
				`Expected no horizontal overflow in ${vp.label}, got ${layout.docScrollWidth} > ${layout.viewportWidth}`
			);

			if (vp.expectSideBySide) {
				assert.equal(
					layout.asideRightOfPanel,
					true,
					`Expected preview aside in right column at ${vp.label}`
				);
			} else {
				assert.equal(
					layout.asideBelowBar,
					true,
					`Expected preview aside stacked below publish bar at ${vp.label}`
				);
			}

			if (vp.expectJumpLinkVisible) {
				assert.notEqual(layout.jumpDisplay, 'none', `Expected jump link visible at ${vp.label}`);
			} else {
				assert.equal(layout.jumpDisplay, 'none', `Expected jump link hidden at ${vp.label}`);
			}

			// Verify keyboard Tab moves from active RovingTab directly into active TabPanelShell before LandmarkAside
			await page.locator('#presence-view-profile').focus();
			await page.keyboard.press('Tab');

			const focusResult = await page.evaluate(() => {
				const active = document.activeElement;
				const panel = document.getElementById('presence-panel-profile');
				const aside = document.getElementById('presence-live-preview');
				return {
					activeTag: active?.tagName || null,
					activeId: active?.id || null,
					inActivePanel: Boolean(active && panel?.contains(active)),
					inPreviewAside: Boolean(active && aside?.contains(active))
				};
			});

			assert.equal(
				focusResult.inActivePanel,
				true,
				`Expected Tab from RovingTabList to enter active TabPanelShell at ${vp.label}, landed on ${JSON.stringify(focusResult)}`
			);
			assert.equal(
				focusResult.inPreviewAside,
				false,
				`Expected Tab from RovingTabList not to enter LandmarkAside first at ${vp.label}`
			);
		}

		// At mobile (390x844), activating the jump link focuses #presence-live-preview
		await page.locator('a[href="#presence-live-preview"]').click();
		const jumpedTargetId = await page.evaluate(() => document.activeElement?.id || null);
		assert.equal(
			jumpedTargetId,
			'presence-live-preview',
			'Expected mobile jump link to move focus to #presence-live-preview'
		);

		// Switching to builder view hides both the preview aside and the jump link
		await page.locator('#presence-view-builder').click();
		assert.equal(await page.locator('#presence-live-preview').count(), 0);
		assert.equal(await page.locator('a[href="#presence-live-preview"]').count(), 0);
	} finally {
		await browser.close();
	}
});
