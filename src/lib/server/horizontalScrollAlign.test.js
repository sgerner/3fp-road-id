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
import {
	ACTIVE_HORIZONTAL_SCROLL_SELECTOR,
	alignHorizontalScroll,
	computeHorizontalCenterScrollLeft,
	findActiveHorizontalItem,
	horizontalScrollAlign,
	resolveHorizontalScrollBehavior
} from '#lib/client/horizontalScrollAlign.js';
import { syncSiteConfigWithCoreGroup } from '../groups/presenceStudio.js';
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';
import { createGroupSitePage, normalizeGroupSitePages } from '../microsites/pages.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#ffd600"/><circle cx="64" cy="64" r="36" fill="#09090b"/></svg>'
	);

/**
 * Creates a lightweight mock horizontal scroll container + child targets for pure Node unit tests.
 *
 * @param {{
 *   clientWidth?: number,
 *   scrollWidth?: number,
 *   scrollLeft?: number,
 *   clientLeft?: number,
 *   containerLeft?: number,
 *   role?: string,
 *   items?: Array<{ left: number, width: number, attrs?: Record<string, string> }>
 * }} [options]
 */
function createMockScrollStrip({
	clientWidth = 375,
	scrollWidth = 1000,
	scrollLeft = 0,
	clientLeft = 0,
	containerLeft = 0,
	role = '',
	items = []
} = {}) {
	/** @type {Array<{ left: number, behavior: ScrollBehavior }>} */
	const scrollToCalls = [];
	let currentScrollLeft = scrollLeft;

	/** @type {any} */
	const container = {
		clientWidth,
		scrollWidth,
		clientLeft,
		scrollToCalls,
		scrollIntoViewCalled: false,
		get scrollLeft() {
			return currentScrollLeft;
		},
		set scrollLeft(next) {
			currentScrollLeft = next;
		},
		getAttribute(name) {
			if (name === 'role' && role) return role;
			return null;
		},
		getBoundingClientRect() {
			return {
				left: containerLeft,
				right: containerLeft + clientWidth,
				top: 0,
				bottom: 56,
				width: clientWidth,
				height: 56
			};
		},
		scrollTo(opts) {
			scrollToCalls.push(opts);
			currentScrollLeft = opts.left;
		},
		scrollIntoView() {
			container.scrollIntoViewCalled = true;
		}
	};

	const childEls = items.map((spec) => {
		const attrs = new Map(Object.entries(spec.attrs ?? {}));
		/** @type {any} */
		const itemEl = {
			scrollIntoViewCalled: false,
			setAttribute(name, val) {
				if (val === undefined || val === null) {
					attrs.delete(name);
				} else {
					attrs.set(name, String(val));
				}
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			closest(sel) {
				if (sel === '[role="tablist"]' && role === 'tablist') return container;
				return null;
			},
			getBoundingClientRect() {
				const viewportLeft = containerLeft + clientLeft + spec.left - currentScrollLeft;
				return {
					left: viewportLeft,
					right: viewportLeft + spec.width,
					top: 6,
					bottom: 50,
					width: spec.width,
					height: 44
				};
			},
			scrollIntoView() {
				itemEl.scrollIntoViewCalled = true;
			}
		};
		return itemEl;
	});

	container.querySelectorAll = (selector) => {
		if (selector === ACTIVE_HORIZONTAL_SCROLL_SELECTOR) {
			return childEls.filter(
				(el) =>
					el.getAttribute('aria-current') === 'page' ||
					el.getAttribute('aria-selected') === 'true' ||
					el.getAttribute('data-scroll-active') === 'true'
			);
		}
		return [];
	};
	container.querySelector = (selector) => container.querySelectorAll(selector)[0] ?? null;

	return { container, childEls };
}

test('horizontalScrollAlign.js stays free of SvelteKit imports and never invokes scrollIntoView', () => {
	const source = readFileSync(resolve(ROOT_DIR, 'src/lib/client/horizontalScrollAlign.js'), 'utf8');
	// Strip comments and ensure zero SvelteKit imports and zero scrollIntoView calls
	const codeWithoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	assert.doesNotMatch(codeWithoutComments, /\$app\//);
	assert.doesNotMatch(codeWithoutComments, /@sveltejs\/kit/);
	assert.doesNotMatch(codeWithoutComments, /\bscrollIntoView\b/);

	const assetsPageSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/assets/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(assetsPageSource, /\.manage-tabs\s*\{[\s\S]*?scrollbar-width:\s*none/);
	assert.doesNotMatch(assetsPageSource, /\.manage-tabs::-webkit-scrollbar/);
});

test('computeHorizontalCenterScrollLeft centers middle items, clamps start/end bounds, and handles oversized items and non-overflow no-ops', () => {
	// 1. Middle pill centering (clientWidth 375, scrollWidth 1000, pill at [420, 530], width 110 -> center 475 -> 475 - 187.5 = 287.5 -> 288)
	const middle = computeHorizontalCenterScrollLeft({
		containerRect: { left: 0, width: 375 },
		targetRect: { left: 420, width: 110 },
		currentScrollLeft: 0,
		scrollWidth: 1000,
		clientWidth: 375
	});
	assert.equal(middle.aligned, true);
	assert.equal(middle.scrollLeft, 288);
	assert.equal(middle.maxScrollLeft, 625);

	// 2. Invariant across in-progress currentScrollLeft (if already scrolled 150px, targetRect.left in viewport is 270 -> same 288!)
	const midInProgress = computeHorizontalCenterScrollLeft({
		containerRect: { left: 16, width: 375 },
		targetRect: { left: 16 + 2 + 420 - 150, width: 110 },
		currentScrollLeft: 150,
		scrollWidth: 1000,
		clientWidth: 375,
		clientLeft: 2
	});
	assert.equal(midInProgress.aligned, true);
	assert.equal(midInProgress.scrollLeft, 288);

	// 3. Clamping at start (0)
	const startClamped = computeHorizontalCenterScrollLeft({
		containerRect: { left: 0, width: 375 },
		targetRect: { left: 16, width: 120 },
		currentScrollLeft: 0,
		scrollWidth: 1000,
		clientWidth: 375
	});
	assert.equal(startClamped.aligned, true);
	assert.equal(startClamped.scrollLeft, 0);

	// 4. Clamping at end (scrollWidth - clientWidth = 625)
	const endClamped = computeHorizontalCenterScrollLeft({
		containerRect: { left: 0, width: 375 },
		targetRect: { left: 890, width: 96 },
		currentScrollLeft: 0,
		scrollWidth: 1000,
		clientWidth: 375
	});
	assert.equal(endClamped.aligned, true);
	assert.equal(endClamped.scrollLeft, 625);

	// 5. Oversized control (targetRect.width > clientWidth) aligns start edge so icon/opening label fill 100% of container width
	const oversized = computeHorizontalCenterScrollLeft({
		containerRect: { left: 0, width: 320 },
		targetRect: { left: 260, width: 360 },
		currentScrollLeft: 0,
		scrollWidth: 900,
		clientWidth: 320
	});
	assert.equal(oversized.aligned, true);
	assert.equal(oversized.scrollLeft, 260);

	// 6. Non-overflow no-op when scrollWidth <= clientWidth
	const nonOverflow = computeHorizontalCenterScrollLeft({
		containerRect: { left: 0, width: 900 },
		targetRect: { left: 400, width: 120 },
		currentScrollLeft: 0,
		scrollWidth: 900,
		clientWidth: 900
	});
	assert.equal(nonOverflow.aligned, false);
	assert.equal(nonOverflow.scrollLeft, 0);
	assert.equal(nonOverflow.maxScrollLeft, 0);
});

test('alignHorizontalScroll and horizontalScrollAlign enforce SSR guards, non-overflow no-ops, selector matching, and prefers-reduced-motion', async () => {
	// SSR guards: null/undefined containers or missing window do not throw
	assert.deepEqual(alignHorizontalScroll(null, { win: undefined }), {
		aligned: false,
		scrollLeft: 0,
		maxScrollLeft: 0,
		behavior: 'smooth',
		target: null
	});
	const ssrAction = horizontalScrollAlign(null, 'ssr-key');
	ssrAction.update('next');
	ssrAction.destroy();

	// Behavior resolution with prefers-reduced-motion
	const normalWin = {
		scrollY: 140,
		matchMedia: () => ({ matches: false })
	};
	const reducedMotionWin = {
		scrollY: 140,
		matchMedia: (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' })
	};
	assert.equal(resolveHorizontalScrollBehavior({ win: normalWin }), 'smooth');
	assert.equal(resolveHorizontalScrollBehavior({ win: reducedMotionWin }), 'instant');
	assert.equal(resolveHorizontalScrollBehavior({ behavior: 'instant', win: normalWin }), 'instant');

	// Non-overflow strip makes zero scrollTo calls and leaves scrollLeft untouched
	const nonOverflowStrip = createMockScrollStrip({
		clientWidth: 800,
		scrollWidth: 800,
		items: [
			{ left: 16, width: 120 },
			{ left: 150, width: 140, attrs: { 'aria-current': 'page' } }
		]
	});
	const noOpRes = alignHorizontalScroll(nonOverflowStrip.container, { win: normalWin });
	assert.equal(noOpRes.aligned, false);
	assert.equal(nonOverflowStrip.container.scrollToCalls.length, 0);
	assert.equal(nonOverflowStrip.container.scrollLeft, 0);

	// Selector matching across aria-current="page", aria-selected="true", and data-scroll-active="true"
	const overflowingStrip = createMockScrollStrip({
		clientWidth: 360,
		scrollWidth: 1080,
		role: 'tablist',
		items: [
			{ left: 12, width: 110 },
			{ left: 400, width: 120, attrs: { 'aria-current': 'page' } },
			{ left: 680, width: 130 },
			{ left: 930, width: 138 }
		]
	});
	assert.equal(findActiveHorizontalItem(overflowingStrip.container), overflowingStrip.childEls[1]);

	// Action lifecycle: mount uses instant alignment, update uses smooth (normal) or instant (reduced-motion), and never touches window.scrollY
	const action = horizontalScrollAlign(overflowingStrip.container, {
		key: 'news',
		win: normalWin
	});
	assert.equal(overflowingStrip.container.scrollLeft, 280);
	assert.deepEqual(overflowingStrip.container.scrollToCalls.at(-1), {
		left: 280,
		behavior: 'instant'
	});
	assert.equal(normalWin.scrollY, 140);

	// Update to aria-selected="true" under normal motion -> smooth
	overflowingStrip.childEls[1].removeAttribute('aria-current');
	overflowingStrip.childEls[2].setAttribute('aria-selected', 'true');
	action.update({ key: 'tab-2', win: normalWin });
	await new Promise((r) => queueMicrotask(() => r(undefined)));
	assert.equal(overflowingStrip.container.scrollLeft, 565);
	assert.deepEqual(overflowingStrip.container.scrollToCalls.at(-1), {
		left: 565,
		behavior: 'smooth'
	});

	// Update to data-scroll-active="true" at trailing end under prefers-reduced-motion -> instant + clamped to maxScrollLeft (720)
	overflowingStrip.childEls[2].removeAttribute('aria-selected');
	overflowingStrip.childEls[3].setAttribute('data-scroll-active', 'true');
	action.update({ key: 'links', win: reducedMotionWin });
	await new Promise((r) => queueMicrotask(() => r(undefined)));
	assert.equal(overflowingStrip.container.scrollLeft, 720);
	assert.deepEqual(overflowingStrip.container.scrollToCalls.at(-1), {
		left: 720,
		behavior: 'instant'
	});
	assert.equal(reducedMotionWin.scrollY, 140);
	for (const el of overflowingStrip.childEls) {
		assert.equal(el.scrollIntoViewCalled, false);
	}
	action.destroy();
});

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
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
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

function buildPresenceManyPagesFixture() {
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for everyday riders across Tempe.',
		description: 'Community rides, bike valet, and safe streets campaigns in Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		zip_code: '85281',
		latitude: 33.4255,
		longitude: -111.94,
		logo_url: SVG_LOGO,
		cover_photo_url: '',
		website_url: 'https://biketempe.example.org',
		public_contact_email: 'hello@biketempe.example.org',
		public_phone_number: '480-555-0148',
		preferred_contact_method_instructions: 'Email hello@biketempe.example.org',
		how_to_join_instructions: 'Join our monthly meeting or Tuesday ride.',
		membership_info: 'Sustaining memberships support community bike valet.',
		activity_frequency: 'Weekly',
		typical_activity_day_time: 'Tuesdays at 6:30 PM',
		preferred_cta_kind: 'auto',
		preferred_cta_label: '',
		preferred_cta_url: '',
		social_links: {}
	};

	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const customPages = [
		createGroupSitePage({ id: 'home', title: 'Home', nav_label: 'Home', is_home: true }),
		createGroupSitePage({
			id: 'rides-calendar',
			title: 'Weekly Rides',
			nav_label: 'Weekly Rides',
			slug: 'weekly-rides'
		}),
		createGroupSitePage({
			id: 'bike-valet',
			title: 'Bike Valet Service',
			nav_label: 'Bike Valet',
			slug: 'bike-valet'
		}),
		createGroupSitePage({
			id: 'safe-streets',
			title: 'Safe Streets Advocacy',
			nav_label: 'Advocacy',
			slug: 'advocacy'
		})
	];
	const siteConfig = syncSiteConfigWithCoreGroup(
		{
			...defaultSiteConfig,
			site_pages: normalizeGroupSitePages(customPages, {
				homeBlocks: defaultSiteConfig.page_blocks
			})
		},
		group
	);

	return {
		group,
		is_admin: false,
		can_manage_social: true,
		sponsorship_requests: [],
		group_types: [{ id: 1, name: 'Advocacy Organization' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Commuter / Urban' }],
		skill_levels: [{ id: 1, name: 'Casual / No-Drop' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'board@biketempe.example.org' }],
		donation_account: null,
		membership_billing_guard: { active_tier_count: 0 },
		stripe_status: '',
		stripe_reason: '',
		current_user_id: 'owner-1',
		current_profile: { user_id: 'owner-1', email: 'board@biketempe.example.org', admin: false },
		turnstileEnabled: false,
		micrositeSlug: 'biketempe',
		availableGroups: [
			{
				id: group.id,
				slug: group.slug,
				name: group.name,
				city: group.city,
				state_region: group.state_region
			}
		],
		groupTypeNames: ['Advocacy Organization'],
		recommendedSiteTemplateId: 'advocacy',
		siteConfig,
		defaultSiteConfig,
		previewPath: '/biketempe',
		directoryPreviewPath: `/groups/${group.slug}`,
		liveUrl: 'https://3fp.org/biketempe',
		directoryUrl: `https://3fp.org/groups/${group.slug}`,
		initialView: 'builder',
		saved: '',
		generated: '',
		reset: ''
	};
}

/** @type {any} */
let sharedHarness = null;

before(async () => {
	const cacheDir = mkdtempSync(join(tmpdir(), 'vite-mobile-rail-scroll-test-'));
	/** @type {Map<string, any>} */
	const fixtures = new Map();
	let seq = 0;

	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:AppStateStore.svelte': `
			<script module>
				let hrefState = $state(globalThis.__INITIAL_HREF || globalThis.location?.href || 'http://127.0.0.1/');
				let pageDataState = $state(globalThis.__INITIAL_PAGE_DATA || {});
				globalThis.__setTestRoute = (nextHref, nextPageData) => {
					if (nextHref) {
						hrefState = new URL(nextHref, globalThis.location?.origin || 'http://127.0.0.1').href;
						if (typeof history !== 'undefined') {
							history.replaceState(history.state, '', hrefState);
						}
					}
					if (nextPageData !== undefined) {
						pageDataState = nextPageData;
					}
				};
				export const page = {
					get url() {
						return new URL(hrefState);
					},
					get data() {
						return pageDataState;
					},
					state: {},
					error: null
				};
			</script>
		`,
		'$app/state': `
			export { page } from 'virtual:AppStateStore.svelte';
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export function replaceState(url) {
				if (url && globalThis.__setTestRoute) {
					globalThis.__setTestRoute(String(url));
				}
			}
			export async function goto(url) {
				if (url && globalThis.__setTestRoute) {
					globalThis.__setTestRoute(String(url));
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
		`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:MobileNavScrollHarness.svelte': `
			<script>
				import GroupsLayout from '/src/routes/groups/+layout.svelte';
				import VolunteerLayout from '/src/routes/volunteer/+layout.svelte';
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';
				import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
				import GroupAssetManager from '/src/lib/components/groups/GroupAssetManager.svelte';

				let { shell, layoutData = {}, pageData = {} } = $props();
			</script>

			<main id="main-content" tabindex="-1" class="min-w-0 p-4">
				{#if shell === 'groups-news'}
					<GroupsLayout data={layoutData}>
						<section class="space-y-4">
							<h1 class="text-2xl font-black uppercase">Club Updates</h1>
							<p class="text-sm">Latest route announcements, street safety recaps, and ride notes.</p>
							<div style="height: 900px"></div>
						</section>
					</GroupsLayout>
				{:else if shell === 'volunteer-manage'}
					<VolunteerLayout data={layoutData}>
						<section class="space-y-4" data-testid="volunteer-triage-workspace">
							<h1 class="text-2xl font-black uppercase">Event Triage & Shifts</h1>
							<p class="text-sm">Review pending signups, check in marshals, and message shifts.</p>
							<div style="height: 900px"></div>
						</section>
					</VolunteerLayout>
				{:else if shell === 'groups-manage'}
					<GroupsLayout data={layoutData}>
						<ManageLayout data={pageData}>
							<section class="space-y-4" data-testid="manage-accounting-workspace">
								<h2 class="text-xl font-black uppercase">Accounting Ledger</h2>
								<p class="text-sm">Reconcile club dues, Stripe payouts, and event receipts.</p>
								<div style="height: 900px"></div>
							</section>
						</ManageLayout>
					</GroupsLayout>
				{:else if shell === 'groups-assets'}
					<GroupsLayout data={layoutData}>
						<GroupAssetsPage data={pageData} />
						<div style="height: 900px"></div>
					</GroupsLayout>
				{:else if shell === 'groups-presence'}
					<GroupsLayout data={layoutData}>
						<ManageLayout data={pageData}>
							<PresenceStudioPage data={pageData} form={null} />
						</ManageLayout>
					</GroupsLayout>
				{:else if shell === 'asset-manager'}
					<div class="mx-auto max-w-xl">
						<GroupAssetManager
							slug={pageData.slug}
							buckets={pageData.buckets}
							initialTab={pageData.initialTab ?? 'photos'}
							form={null}
						/>
						<div style="height: 900px"></div>
					</div>
				{/if}
			</main>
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
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			entries: [
				'src/routes/groups/+layout.svelte',
				'src/routes/volunteer/+layout.svelte',
				'src/routes/groups/[slug]/manage/+layout.svelte',
				'src/routes/groups/[slug]/assets/+page.svelte',
				'src/routes/groups/[slug]/manage/presence/+page.svelte',
				'src/lib/components/groups/GroupAssetManager.svelte'
			]
		},
		server: { middlewareMode: true, hmr: false, ws: { server }, watch: null },
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib'),
				$lib: resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'mobile-rail-virtual-modules',
				resolveId(id) {
					if (id in virtualModules) return '\0' + id;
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
			svelte({ preprocess: vitePreprocess() })
		]
	});

	handleRequest = (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		if (url.pathname === '/api/groups/check-microsite-slug') {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ available: true, reason: 'current' }));
			return;
		}
		if (url.pathname.endsWith('/domains') && req.method === 'GET') {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ domains: [] }));
			return;
		}
		if (url.pathname.startsWith('/__test/')) {
			const shell = url.searchParams.get('shell') || 'groups-news';
			const fixtureId = url.searchParams.get('id') || '';
			const fixture = fixtures.get(fixtureId) ?? {};
			const serialized = JSON.stringify(fixture).replace(/</g, '\\u003c');
			const html = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<title>Mobile Nav Scroll Sync Harness</title>
</head>
<body class="bg-surface-950 text-surface-50 m-0">
	<div id="app"></div>
	<script type="module">
		import '/src/app.css';
		import { mount } from 'svelte';
		import Harness from 'virtual:MobileNavScrollHarness.svelte';
		const fixture = ${serialized};
		globalThis.__setTestRoute(fixture.pathname || '/', fixture.pageData || {});
		mount(Harness, {
			target: document.getElementById('app'),
			props: {
				shell: ${JSON.stringify(shell)},
				layoutData: fixture.layoutData || {},
				pageData: fixture.pageData || {}
			}
		});
		window.__TEST_READY = true;
	</script>
</body>
</html>`;
			vite
				.transformIndexHtml(url.pathname + url.search, html)
				.then((transformed) => {
					res.statusCode = 200;
					res.setHeader('content-type', 'text/html; charset=utf-8');
					res.end(transformed);
				})
				.catch((err) => {
					res.statusCode = 500;
					res.end(String(err?.stack || err));
				});
			return;
		}
		if (
			url.pathname === '/favicon.ico' ||
			url.pathname === '/biketempe' ||
			url.pathname.startsWith('/groups/')
		) {
			res.statusCode = 200;
			res.setHeader('content-type', 'text/html; charset=utf-8');
			res.end(
				'<!doctype html><html><head><link rel="icon" href="data:," /></head><body>Preview</body></html>'
			);
			return;
		}
		vite.middlewares(req, res, () => {
			res.statusCode = 404;
			res.end('Not found');
		});
	};

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		registerFixture(data) {
			const id = `fx-${++seq}`;
			fixtures.set(id, data);
			return id;
		},
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(cacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

/**
 * Measures a horizontal scroll container and its active item in Playwright.
 *
 * @param {import('playwright').Page} page
 * @param {string} containerSelector
 * @param {string} itemSelector
 * @param {string} [activeSelector]
 */
async function measureStripState(
	page,
	containerSelector,
	itemSelector,
	activeSelector = '[aria-current="page"], [aria-selected="true"], [data-scroll-active="true"]'
) {
	return page.evaluate(
		({ cSel, iSel, aSel }) => {
			const container = document.querySelector(cSel);
			if (!(container instanceof HTMLElement)) return null;
			const style = getComputedStyle(container);
			const containerRect = container.getBoundingClientRect();
			const items = Array.from(container.querySelectorAll(iSel)).filter(
				(el) => el instanceof HTMLElement && getComputedStyle(el).display !== 'none'
			);
			const rowTops = [];
			for (const item of items) {
				const top = Math.round(item.getBoundingClientRect().top);
				if (!rowTops.some((existing) => Math.abs(existing - top) <= 4)) {
					rowTops.push(top);
				}
			}
			const activeEl = container.querySelector(aSel);
			const activeRect = activeEl instanceof HTMLElement ? activeEl.getBoundingClientRect() : null;
			const visibleLeft = activeRect ? Math.max(containerRect.left, activeRect.left) : 0;
			const visibleRight = activeRect ? Math.min(containerRect.right, activeRect.right) : 0;
			const visibleWidth = Math.max(0, visibleRight - visibleLeft);
			const expectedMaxVisible = activeRect ? Math.min(activeRect.width, container.clientWidth) : 0;

			return {
				display: style.display,
				flexWrap: style.flexWrap,
				overflowX: style.overflowX,
				scrollbarWidth: style.scrollbarWidth,
				height: containerRect.height,
				clientWidth: container.clientWidth,
				scrollWidth: container.scrollWidth,
				scrollLeft: container.scrollLeft,
				maxScrollLeft: Math.max(0, container.scrollWidth - container.clientWidth),
				itemCount: items.length,
				rowCount: rowTops.length,
				activeText: (activeEl?.textContent || '').trim(),
				activeWidth: activeRect?.width ?? 0,
				visibleWidth,
				expectedMaxVisible,
				activeCenterOffset: activeRect
					? activeRect.left + activeRect.width / 2 - (containerRect.left + containerRect.width / 2)
					: null,
				docScrollWidth: document.documentElement.scrollWidth,
				innerWidth: window.innerWidth,
				scrollY: window.scrollY
			};
		},
		{ cSel: containerSelector, iSel: itemSelector, aSel: activeSelector }
	);
}

test('Playwright verifies compact mobile SecondarySectionNav rail, hidden duplicate Groups bar on /manage/*, and horizontal scroll sync across all strips', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const sampleGroup = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'USA',
		logo_url: SVG_LOGO
	};

	try {
		const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
		const page = await context.newPage();

		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('console', (msg) => {
			if (msg.type() === 'error') {
				pageErrors.push(msg.text());
			}
		});

		/**
		 * @param {string} shell
		 * @param {Record<string, any>} fixtureData
		 */
		async function loadHarness(shell, fixtureData) {
			const id = sharedHarness.registerFixture(fixtureData);
			for (let attempt = 0; attempt < 3; attempt++) {
				let saw504 = false;
				const onRes = (/** @type {import('playwright').Response} */ res) => {
					if (res.status() === 504) saw504 = true;
				};
				page.on('response', onRes);
				try {
					await page.goto(`${sharedHarness.origin}/__test/nav?shell=${shell}&id=${id}`, {
						waitUntil: 'domcontentloaded'
					});
					if (saw504) {
						await new Promise((r) => setTimeout(r, 200));
						continue;
					}
					await page.waitForFunction(
						() => /** @type {any} */ (window).__TEST_READY === true,
						null,
						{ timeout: 20_000 }
					);
					break;
				} finally {
					page.off('response', onRes);
				}
			}
			// Allow async dynamic action import in SecondarySectionNav + layout frame to settle
			await page.evaluate(
				() =>
					new Promise((resolveFrame) =>
						requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
					)
			);
		}

		// 1. /groups/[slug]/news across 375x667, 360x800, 320x256, and 1280x800
		await loadHarness('groups-news', {
			pathname: '/groups/tempe-bicycle-action-group/news',
			layoutData: {
				groupsNavUser: { id: 'owner-1' },
				groupsNavOwnedGroups: [
					sampleGroup,
					{ id: 'group-phx', slug: 'phoenix-spokes', name: 'Phoenix Spokes' }
				]
			},
			pageData: {
				group: sampleGroup,
				can_edit: true
			}
		});

		for (const vp of [
			{ width: 375, height: 667 },
			{ width: 360, height: 800 },
			{ width: 320, height: 256 }
		]) {
			await page.setViewportSize(vp);
			await page.waitForFunction(
				() => {
					const nav = document.querySelector('nav[aria-label="Groups secondary navigation"]');
					return nav instanceof HTMLElement && nav.scrollLeft > 0;
				},
				null,
				{ timeout: 5_000 }
			);
			const state = await measureStripState(
				page,
				'nav[aria-label="Groups secondary navigation"]',
				'a[href]'
			);
			assert.ok(state, `Expected Groups secondary navigation at ${vp.width}x${vp.height}`);
			assert.equal(state.rowCount, 1, `Expected 1 horizontal row at ${vp.width}x${vp.height}`);
			assert.ok(
				state.height <= 68,
				`Expected SecondarySectionNav height <= 68px at ${vp.width}x${vp.height}, got ${state.height}px`
			);
			assert.notEqual(state.scrollbarWidth, 'none');
			assert.equal(state.activeText, 'Updates');
			assert.ok(
				Math.abs(state.visibleWidth - state.expectedMaxVisible) <= 1,
				`Expected 100% of Updates pill visible (${state.visibleWidth} vs ${state.expectedMaxVisible})`
			);
			assert.ok(
				state.docScrollWidth <= state.innerWidth,
				`Expected zero horizontal document overflow at ${vp.width}x${vp.height} (${state.docScrollWidth} <= ${state.innerWidth})`
			);

			// Verify Owned section divider is visible on mobile (< 768px)
			const hasMobileDivider = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Groups secondary navigation"]');
				if (!nav) return false;
				return Array.from(nav.querySelectorAll('div')).some(
					(div) => Number.parseFloat(getComputedStyle(div).borderLeftWidth) >= 2
				);
			});
			assert.equal(hasMobileDivider, true, 'Expected visible section divider on mobile rail');
		}

		if (saveScreenshots) {
			await page.setViewportSize({ width: 375, height: 667 });
			await page.waitForTimeout(100);
			await page.screenshot({ path: '/tmp/mobile-groups-news-375.png' });
		}

		// Desktop >= 768px preserves multi-section flex-wrap layout and removes mobile left border divider
		await page.setViewportSize({ width: 1280, height: 800 });
		const desktopGroupsNav = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Groups secondary navigation"]');
			if (!nav) return null;
			const style = getComputedStyle(nav);
			const anyDivider = Array.from(nav.querySelectorAll('div')).some(
				(div) => Number.parseFloat(getComputedStyle(div).borderLeftWidth) >= 2
			);
			return { flexWrap: style.flexWrap, overflowX: style.overflowX, anyDivider };
		});
		assert.deepEqual(desktopGroupsNav, {
			flexWrap: 'wrap',
			overflowX: 'visible',
			anyDivider: false
		});

		// 2. /volunteer/[slug]/manage with all 9 primary + Host + Host Tools pills on 375x667 & 360x800
		await page.setViewportSize({ width: 375, height: 667 });
		await loadHarness('volunteer-manage', {
			pathname: '/volunteer/tempe-open-streets-marshal-crew/manage',
			layoutData: {
				volunteerNavUser: { id: 'host-1', email: 'host@3fp.org' }
			},
			pageData: {
				group: sampleGroup,
				canManageEvent: true,
				event: {
					slug: 'tempe-open-streets-marshal-crew',
					title: 'Tempe Open Streets Marshal Crew'
				}
			}
		});

		for (const vp of [
			{ width: 375, height: 667 },
			{ width: 360, height: 800 }
		]) {
			await page.setViewportSize(vp);
			await page.waitForFunction(
				() => {
					const nav = document.querySelector('nav[aria-label="Volunteer secondary navigation"]');
					return nav instanceof HTMLElement && nav.scrollLeft > 0;
				},
				null,
				{ timeout: 5_000 }
			);
			const volState = await measureStripState(
				page,
				'nav[aria-label="Volunteer secondary navigation"]',
				'a[href]'
			);
			assert.ok(volState);
			assert.equal(volState.itemCount, 9, 'Expected all 9 primary, Host, and Host Tools pills');
			assert.equal(volState.rowCount, 1, `Expected 1 swipeable row at ${vp.width}x${vp.height}`);
			assert.ok(
				volState.height <= 68,
				`Expected Volunteer SecondarySectionNav height <= 68px, got ${volState.height}px`
			);
			assert.equal(volState.activeText, 'Manage Event');
			assert.ok(Math.abs(volState.visibleWidth - volState.expectedMaxVisible) <= 1);
			assert.ok(volState.docScrollWidth <= volState.innerWidth);
		}

		if (saveScreenshots) {
			await page.setViewportSize({ width: 375, height: 667 });
			await page.waitForTimeout(100);
			await page.screenshot({ path: '/tmp/mobile-volunteer-manage-375.png' });
		}

		// 3. /groups/[slug]/manage/accounting hides outer Groups bar below 768px and centers Accounting tab without vertical scroll drift
		await page.setViewportSize({ width: 375, height: 667 });
		await loadHarness('groups-manage', {
			pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
			layoutData: {
				groupsNavUser: { id: 'owner-1' },
				groupsNavOwnedGroups: [sampleGroup]
			},
			pageData: {
				group: sampleGroup,
				is_owner: true,
				can_manage_social: true,
				sponsorship_requests: [{ status: 'pending' }]
			}
		});

		const mobileManageOuter = await measureStripState(
			page,
			'nav[aria-label="Groups secondary navigation"]',
			'a[href]'
		);
		assert.ok(mobileManageOuter);
		assert.equal(mobileManageOuter.display, 'none');
		assert.equal(mobileManageOuter.height, 0);

		const manageStripAccounting = await measureStripState(
			page,
			'nav[aria-label="Group management sections"]',
			'a[href]'
		);
		assert.ok(manageStripAccounting);
		assert.ok(manageStripAccounting.activeText.startsWith('Accounting'));
		assert.ok(Math.abs(manageStripAccounting.activeCenterOffset ?? 999) <= 2);
		assert.ok(
			Math.abs(manageStripAccounting.visibleWidth - manageStripAccounting.expectedMaxVisible) <= 1
		);
		assert.notEqual(manageStripAccounting.scrollbarWidth, 'none');

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/mobile-group-manage-accounting-375.png' });
		}

		// Scroll vertically to 120px, then select trailing Social Media route -> centers tab with 0px scrollY drift
		await page.evaluate(() => window.scrollTo(0, 120));
		const beforeManageScrollY = await page.evaluate(() => window.scrollY);
		assert.equal(beforeManageScrollY, 120);
		await page.evaluate(() =>
			/** @type {any} */ (globalThis).__setTestRoute(
				'/groups/tempe-bicycle-action-group/manage/social'
			)
		);
		await page.waitForFunction(() => {
			const nav = document.querySelector('nav[aria-label="Group management sections"]');
			const active = nav?.querySelector('[aria-current="page"]');
			if (!(nav instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
			const nr = nav.getBoundingClientRect();
			const ar = active.getBoundingClientRect();
			return (
				active.textContent?.includes('Social Media') &&
				ar.left >= nr.left - 1 &&
				ar.right <= nr.right + 1
			);
		});
		assert.equal(
			await page.evaluate(() => window.scrollY),
			120,
			'Expected 0px vertical scroll drift'
		);

		// At >= 768px on /groups/[slug]/manage/*, outer Groups bar stays visible
		await page.setViewportSize({ width: 1024, height: 800 });
		const desktopManageOuter = await measureStripState(
			page,
			'nav[aria-label="Groups secondary navigation"]',
			'a[href]'
		);
		assert.ok(desktopManageOuter);
		assert.equal(desktopManageOuter.display, 'flex');
		assert.ok(desktopManageOuter.height > 0);

		// 4. Public /groups/[slug]/assets?bucket=links shows native scrollbar (scrollbarWidth !== 'none') and centers trailing Links tab
		await page.setViewportSize({ width: 375, height: 667 });
		await loadHarness('groups-assets', {
			pathname: '/groups/tempe-bicycle-action-group/assets?bucket=links',
			layoutData: {
				groupsNavUser: null,
				groupsNavOwnedGroups: []
			},
			pageData: {
				group: sampleGroup,
				can_edit: false,
				active_bucket: 'links',
				buckets: [
					{ slug: 'photos', label: 'Event Photos & Flyers', asset_count: 14, image_assets: [] },
					{ slug: 'files', label: 'Documents & Waivers', asset_count: 8, assets: [] },
					{
						slug: 'links',
						label: 'Route Maps & Partner Links',
						asset_count: 5,
						link_assets: [
							{
								id: 'link-1',
								title: 'Tempe Bikeways Map',
								description: 'Citywide bike lanes and multi-use paths.',
								href: 'https://biketempe.example.org/map'
							}
						]
					}
				]
			}
		});

		const publicAssetsStrip = await measureStripState(
			page,
			'nav[aria-label="Asset categories"]',
			'a[href]'
		);
		assert.ok(publicAssetsStrip);
		assert.notEqual(
			publicAssetsStrip.scrollbarWidth,
			'none',
			'Expected Asset categories nav scrollbarWidth to no longer be none'
		);
		assert.ok(
			publicAssetsStrip.scrollLeft > 0,
			'Expected Asset categories strip to scroll to Links'
		);
		assert.ok(publicAssetsStrip.activeText.includes('Route Maps & Partner Links'));
		assert.ok(Math.abs(publicAssetsStrip.visibleWidth - publicAssetsStrip.expectedMaxVisible) <= 1);
		assert.ok(publicAssetsStrip.docScrollWidth <= publicAssetsStrip.innerWidth);

		if (saveScreenshots) {
			await page.waitForTimeout(550);
			await page.screenshot({ path: '/tmp/mobile-group-assets-links-375.png' });
		}

		// 5. Presence Studio Website pages RovingTabList aligns on mount, Add page, and ArrowLeft/ArrowRight with focus({ preventScroll: true })
		await page.setViewportSize({ width: 375, height: 667 });
		await loadHarness('groups-presence', {
			pathname: '/groups/tempe-bicycle-action-group/manage/presence',
			layoutData: {
				groupsNavUser: { id: 'owner-1' },
				groupsNavOwnedGroups: [sampleGroup]
			},
			pageData: buildPresenceManyPagesFixture()
		});

		const pagesTablistSel = '[role="tablist"][aria-label="Website pages"]';
		await page.locator(pagesTablistSel).waitFor({ state: 'visible' });

		// Scroll page vertically so any missing preventScroll or scrollIntoView would drift window.scrollY
		await page.evaluate(() => window.scrollTo(0, 180));
		const baselineScrollY = await page.evaluate(() => window.scrollY);
		assert.equal(baselineScrollY, 180);

		// Click "Add page" -> trailing new page tab is added and scrolled into view without changing window.scrollY
		await page
			.getByRole('button', { name: 'Add page' })
			.evaluate((btn) => /** @type {HTMLButtonElement} */ (btn).click());
		await page.waitForFunction((sel) => {
			const list = document.querySelector(sel);
			const active = list?.querySelector('[role="tab"][aria-selected="true"]');
			if (!(list instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
			const lr = list.getBoundingClientRect();
			const ar = active.getBoundingClientRect();
			return list.scrollLeft > 0 && ar.left >= lr.left - 1 && ar.right <= lr.right + 1;
		}, pagesTablistSel);
		assert.equal(
			await page.evaluate(() => window.scrollY),
			180,
			'Adding and selecting trailing website page must not alter window.scrollY'
		);

		if (saveScreenshots) {
			await page.locator(pagesTablistSel).scrollIntoViewIfNeeded();
			await page.waitForTimeout(100);
			await page.screenshot({ path: '/tmp/mobile-presence-pages-tablist-375.png' });
			await page.evaluate(() => window.scrollTo(0, 180));
		}

		// Keyboard Home / End / ArrowLeft / ArrowRight on horizontal RovingTabList keeps window.scrollY === 180 and centers tabs
		await page.evaluate((sel) => {
			const active = document.querySelector(`${sel} [role="tab"][aria-selected="true"]`);
			if (active instanceof HTMLElement) active.focus({ preventScroll: true });
		}, pagesTablistSel);
		await page.keyboard.press('Home');
		await page.waitForFunction((sel) => {
			const list = document.querySelector(sel);
			return list instanceof HTMLElement && list.scrollLeft === 0;
		}, pagesTablistSel);
		assert.equal(await page.evaluate(() => window.scrollY), 180);

		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction((sel) => {
			const list = document.querySelector(sel);
			const active = list?.querySelector('[role="tab"][aria-selected="true"]');
			if (!(list instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
			const lr = list.getBoundingClientRect();
			const ar = active.getBoundingClientRect();
			return list.scrollLeft > 0 && ar.left >= lr.left - 1 && ar.right <= lr.right + 1;
		}, pagesTablistSel);
		assert.equal(
			await page.evaluate(() => window.scrollY),
			180,
			'Arrow key navigation in RovingTabList must preserve window.scrollY'
		);

		// 6. GroupAssetManager bucket tabs align on mount and interactive selection without changing window.scrollY
		await page.setViewportSize({ width: 320, height: 667 });
		await loadHarness('asset-manager', {
			pathname: '/groups/tempe-bicycle-action-group/manage/assets',
			pageData: {
				slug: 'tempe-bicycle-action-group',
				initialTab: 'photos',
				buckets: [
					{
						slug: 'photos',
						label: 'Event Photography & Banners',
						description: 'Club photos',
						asset_count: 12,
						assets: []
					},
					{
						slug: 'files',
						label: 'Printable Waivers & Bylaws',
						description: 'PDF documents',
						asset_count: 4,
						assets: []
					},
					{
						slug: 'links',
						label: 'Partner & Route Resources',
						description: 'External links',
						asset_count: 7,
						assets: []
					}
				]
			}
		});

		const managerStripSel = '.tabs-wrapper > div.overflow-x-auto';
		await page.evaluate(() => window.scrollTo(0, 95));
		assert.equal(await page.evaluate(() => window.scrollY), 95);

		await page.evaluate(() => {
			const buttons = Array.from(document.querySelectorAll('.tabs-wrapper button.tab-button'));
			const trailing = buttons.at(-1);
			if (trailing instanceof HTMLButtonElement) trailing.click();
		});
		await page.waitForFunction((sel) => {
			const strip = document.querySelector(sel);
			const active = strip?.querySelector('[data-scroll-active="true"]');
			if (!(strip instanceof HTMLElement) || !(active instanceof HTMLElement)) return false;
			const sr = strip.getBoundingClientRect();
			const ar = active.getBoundingClientRect();
			return strip.scrollLeft > 0 && ar.left >= sr.left - 1 && ar.right <= sr.right + 1;
		}, managerStripSel);

		const managerStripState = await measureStripState(
			page,
			managerStripSel,
			'button.tab-button',
			'[data-scroll-active="true"]'
		);
		assert.ok(managerStripState);
		assert.notEqual(managerStripState.scrollbarWidth, 'none');
		assert.ok(managerStripState.activeText.includes('Partner & Route Resources'));
		assert.ok(Math.abs(managerStripState.visibleWidth - managerStripState.expectedMaxVisible) <= 1);
		assert.equal(await page.evaluate(() => window.scrollY), 95);

		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		await context.close();
	} finally {
		await browser.close();
	}
});
