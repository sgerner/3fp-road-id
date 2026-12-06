import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { isRedirect } from '@sveltejs/kit';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';
import safetyReport from '../content/safetyReport.json' with { type: 'json' };
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import {
	isHostMountedMicrosite,
	normalizeHostname,
	resolveMicrositeBasePath,
	resolveMicrositePublicPathname
} from '../microsites/host.js';
import {
	SITE_NAME,
	formatGroupSubpageTitle,
	formatPageTitle,
	formatStudioTitle,
	resolveAppShellFallbackTitle,
	resolveGroupManageSectionTitle,
	resolveGroupManageStudioLabel,
	resolvePageTitle
} from '../seo.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../..');
const ROUTES_DIR = path.resolve(ROOT_DIR, 'src/routes');

const PURE_REDIRECT_ROUTES = new Map([
	[
		'src/routes/groups/[slug]/manage/edit/+page.svelte',
		{
			serverModule: '/src/routes/groups/[slug]/manage/edit/+page.server.js',
			url: 'https://3fp.org/groups/tempe-bicycle-action-group/manage/edit',
			expectedLocation: '/groups/tempe-bicycle-action-group/manage/presence'
		}
	],
	[
		'src/routes/groups/[slug]/manage/site/+page.svelte',
		{
			serverModule: '/src/routes/groups/[slug]/manage/site/+page.server.js',
			url: 'https://3fp.org/groups/tempe-bicycle-action-group/manage/site',
			expectedLocation: '/groups/tempe-bicycle-action-group/manage/presence?view=builder'
		}
	]
]);

const mockPageState = {
	url: new URL('https://3fp.org/'),
	params: /** @type {Record<string, string>} */ ({}),
	error: null,
	status: 200,
	state: {}
};

/**
 * @param {string} urlString
 * @param {Record<string, string>} [params]
 */
function setMockPage(urlString, params = {}) {
	mockPageState.url = new URL(urlString);
	mockPageState.params = params;
	mockPageState.error = null;
	mockPageState.status = 200;
	mockPageState.state = {};
}

const globalScope = /** @type {any} */ (globalThis);
globalScope.__ROUTE_TITLE_TEST_PAGE__ = mockPageState;

/**
 * @param {string} dir
 * @param {string[]} [acc]
 * @returns {string[]}
 */
function listFilesRecursive(dir, acc = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			listFilesRecursive(fullPath, acc);
		} else {
			acc.push(fullPath);
		}
	}
	return acc;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function decodeHtmlEntities(raw) {
	return raw
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.trim();
}

/**
 * @param {string} head
 * @returns {string | null}
 */
function findRenderedHeadTitle(head) {
	const matches = [...head.matchAll(/<title>([\s\S]*?)<\/title>/g)];
	const lastMatch = matches.at(-1);
	if (!lastMatch) return null;
	return decodeHtmlEntities(lastMatch[1]);
}

/**
 * @param {string} head
 * @returns {string}
 */
function extractHeadTitle(head) {
	const title = findRenderedHeadTitle(head);
	assert.notEqual(title, null, `Expected at least one <title> in head, got: ${head}`);
	return /** @type {string} */ (title);
}

const SAMPLE_GROUP = {
	id: 'group-tbag',
	slug: 'tempe-bicycle-action-group',
	microsite_slug: 'biketempe',
	name: 'Tempe Bicycle Action Group',
	tagline: 'Safer streets in Tempe',
	description: 'Community bicycle advocacy group in Tempe, Arizona.',
	city: 'Tempe',
	state_region: 'AZ',
	country: 'US',
	is_published: true
};

function buildSampleMicrositeConfig() {
	const base = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(SAMPLE_GROUP), {
		site_title: 'Tempe Bicycle Action Group',
		theme_mode: 'repo'
	});
	const existingPages = Array.isArray(base.site_pages) ? base.site_pages : [];
	const hasAbout = existingPages.some((entry) => entry.slug === 'about');
	return {
		...base,
		site_pages: hasAbout
			? existingPages
			: [
					...existingPages,
					{
						id: 'about-page',
						slug: 'about',
						title: 'About',
						nav_label: 'About',
						description: 'About our riders and advocacy work.',
						is_home: false,
						blocks: []
					}
				]
	};
}

/**
 * @param {{ basePath?: string, isHostMounted?: boolean }} [options]
 */
function buildSampleMicrosite({ basePath = '/biketempe', isHostMounted = false } = {}) {
	const siteConfig = buildSampleMicrositeConfig();
	return {
		group: SAMPLE_GROUP,
		micrositeSlug: 'biketempe',
		isHostMounted,
		siteConfig,
		basePath,
		previewPath: '/biketempe',
		siteUrl: `https://3fp.org${basePath}`,
		theme: { dataTheme: '3fp', style: '', palette: {} },
		capabilities: {},
		contactLinks: [{ label: 'Instagram', href: 'https://instagram.com/biketempe' }],
		primaryCta: null,
		actions: [],
		stats: [],
		taxonomy: { audiences: [], disciplines: [], skills: [] },
		weekSpotlight: { ride: null, volunteer: null, news: null },
		trust: {},
		announcementIsActive: false,
		storyParagraphs: [],
		assetBuckets: [
			{
				slug: 'documents',
				name: 'Documents',
				asset_count: 1,
				link_assets: [{ id: 'l1', title: 'Bike Map', href: 'https://example.org/map' }],
				file_assets: [],
				image_assets: []
			}
		],
		photoBucket: { slug: 'photos', name: 'Photos', asset_count: 1, image_assets: [] },
		newsPosts: [
			{ id: 'post-1', slug: 'spring-ride', title: 'Spring Ride', published_at: '2026-04-01' }
		],
		rides: [],
		widgetRides: [],
		volunteerEvents: [],
		membershipProgram: { enabled: true, cta_label: 'Join' },
		membershipTiers: [{ id: 'tier-1', name: 'Supporter', price_cents: 0, is_active: true }],
		membershipFormFields: [],
		donationEnabled: false,
		donationUrl: ''
	};
}

/**
 * Builds URL, route params, and realistic page `data` props for any discovered
 * `+page*.svelte` route so SSR `render()` executes the real route component.
 *
 * @param {string} relPath
 * @returns {{ url: string, params: Record<string, string>, data: Record<string, any>, form: any }}
 */
function buildRouteRenderContext(relPath) {
	const routePattern = relPath
		.replace(/^src\/routes\/?/, '')
		.replace(/\+page(?:@[^.]*)?\.svelte$/, '')
		.replace(/\/+$/, '');

	const resolvedPath = routePattern
		.replace(/\[siteSlug\]/g, 'biketempe')
		.replace(/\[pageSlug\]/g, 'about')
		.replace(/\[reportSlug\]/g, '2026-annual')
		.replace(/\[code\]/g, 'ABC12345')
		.replace(/\[slug\]/g, SAMPLE_GROUP.slug);

	const url = resolvedPath ? `https://3fp.org/${resolvedPath}` : 'https://3fp.org/';
	/** @type {Record<string, string>} */
	const params = {};
	if (routePattern.includes('[siteSlug]')) params.siteSlug = 'biketempe';
	if (routePattern.includes('[pageSlug]')) params.pageSlug = 'about';
	if (routePattern.includes('[reportSlug]')) params.reportSlug = '2026-annual';
	if (routePattern.includes('[code]')) params.code = 'ABC12345';
	if (routePattern.includes('[slug]')) {
		params.slug = routePattern.startsWith('learn/category/')
			? 'safety'
			: routePattern.startsWith('learn/')
				? 'safe-passing'
				: routePattern.startsWith('ride/')
					? 'morning-spin'
					: routePattern.startsWith('volunteer/') && !routePattern.startsWith('volunteer/groups/')
						? 'bike-valet'
						: SAMPLE_GROUP.slug;
	}

	const site = buildSampleMicrosite({ basePath: '/biketempe', isHostMounted: false });
	const aboutPage = site.siteConfig.site_pages.find((entry) => entry.slug === 'about') || null;

	/** @type {Record<string, any>} */
	const data = {
		isMicrosite: routePattern.startsWith('[siteSlug]'),
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		currentUser: { id: 'user-1', email: 'rider@example.org' },
		user: { id: 'user-1', email: 'rider@example.org' },
		profile: { id: 'user-1', full_name: 'Alex Rider', email: 'rider@example.org' },
		group: SAMPLE_GROUP,
		groups: [SAMPLE_GROUP],
		totalGroups: 1,
		site,
		siteConfig: site.siteConfig,
		currentPage: routePattern === '[siteSlug]/[pageSlug]' ? aboutPage : undefined,
		previewPath: '/biketempe',
		basePath: '/biketempe',
		micrositeSlug: 'biketempe',
		slug: SAMPLE_GROUP.slug,
		code: 'ABC12345',
		group_types: [],
		audience_focuses: [],
		riding_disciplines: [],
		skill_levels: [],
		selected_ids: {
			group_type_ids: [],
			audience_focus_ids: [],
			riding_discipline_ids: [],
			skill_level_ids: []
		},
		filters: {},
		healthData: {
			groups: [],
			totals: { total: 0, healthy: 0, needs_attention: 0, inactive: 0 }
		},
		windowDays: 30,
		ride: {
			id: 'ride-1',
			slug: 'morning-spin',
			title: 'Morning Spin',
			summary: 'Easy morning spin',
			activity: {
				id: 'ride-1',
				slug: 'morning-spin',
				title: 'Morning Spin',
				start_location_name: 'Tempe Beach Park'
			},
			rideDetails: {},
			host_group: SAMPLE_GROUP,
			occurrences: []
		},
		rides: [],
		event: {
			id: 'vol-1',
			slug: 'bike-valet',
			title: 'Tempe Bike Valet',
			summary: 'Help park bikes at Tempe Beach Park.',
			start_time: '2026-05-01T14:00:00Z',
			end_time: '2026-05-01T18:00:00Z',
			host_group: SAMPLE_GROUP,
			shifts: []
		},
		events: [],
		opportunities: [],
		shifts: [],
		featuredReport: {
			sourceCount: safetyReport.sources.length,
			stepCount: safetyReport.quickGuide.steps.length,
			templateCount: safetyReport.meta.campaignTemplateCount,
			quickPdfUrl: safetyReport.meta.quickPdfUrl,
			posters: []
		},
		article: {
			id: 'art-1',
			slug: 'safe-passing',
			title: 'Safe Passing Guide',
			summary: 'How three-foot passing laws protect riders.',
			body_markdown: '## Safe Passing\n\nGive at least three feet when overtaking.',
			html: '<h2 id="safe-passing">Safe Passing</h2><p>Give at least three feet when overtaking.</p>',
			headings: [{ id: 'safe-passing', text: 'Safe Passing', depth: 2 }],
			key_takeaways: [],
			category_name: 'Safety',
			category_slug: 'safety',
			revisions: [],
			comments: [],
			assets: []
		},
		relatedArticles: [],
		articles: [],
		categories: [{ slug: 'safety', name: 'Safety', description: 'Safety guides' }],
		category: { slug: 'safety', name: 'Safety', description: 'Safety guides' },
		subcategories: [],
		posts: [],
		selectedPost: null,
		selectedSlug: '',
		initialValues: {},
		buckets: [{ slug: 'photos', label: 'Photos', asset_count: 0, assets: [] }],
		active_bucket: 'photos',
		settings: null,
		accounts: [],
		entries: [],
		budgets: [],
		feed_items: [],
		connections: [],
		reconciliations: [],
		public_reports: [],
		report:
			routePattern === 'learn/safer-cycling-better-messages'
				? safetyReport
				: routePattern === 'groups/[slug]/reports/[reportSlug]'
					? {
							slug: '2026-annual',
							title: '2026 Annual Report',
							period_label: 'FY 2026',
							summary: 'Annual financial summary',
							lines: [],
							totals: {}
						}
					: null,
		fiscalYearStartMonth: 1,
		selectedBudgetYear: 2026,
		campaigns: [],
		domains: [],
		subscribers: [],
		templates: [],
		welcomeFailures: [],
		senderIdentity: null,
		initial_view: 'members',
		program_data: {
			group: SAMPLE_GROUP,
			program: { enabled: true },
			tiers: [{ id: 't1', name: 'Member', is_active: true }],
			form_fields: []
		},
		current_membership: null,
		current_user_profile: null,
		members: [],
		applications: [],
		owners: [],
		sponsorship_requests: [],
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'user-1',
		products: [],
		orders: [],
		order: { id: 'ord-1', order_number: '1001', status: 'paid', items: [], total_cents: 2500 },
		cart: [],
		recipient: { name: '3 Feet Please', slug: '3-feet-please', type: 'organization' },
		conversations: [],
		messages: []
	};

	return { url, params, data, form: null };
}

/**
 * Renders a Svelte route module via `svelte/server` `render()` (without layout
 * wrappers) and verifies that it actually emits a non-empty descriptive `<title>`.
 *
 * @param {import('vite').ViteDevServer} vite
 * @param {(component: any, options?: Record<string, any>) => { head: string, body: string }} renderFn
 * @param {string} moduleId
 * @param {{ url: string, params?: Record<string, string>, data?: Record<string, any>, form?: any }} context
 * @returns {Promise<{ ok: boolean, title: string, reason: string }>}
 */
async function verifyRenderedRouteTitle(vite, renderFn, moduleId, context) {
	setMockPage(context.url, context.params ?? {});
	const mod = await vite.ssrLoadModule(moduleId);
	const rendered = renderFn(mod.default, {
		props: {
			data: context.data ?? {},
			form: context.form ?? null
		}
	});
	const title = findRenderedHeadTitle(rendered.head);
	if (title === null) {
		return {
			ok: false,
			title: '',
			reason: 'missing rendered <title> in SSR head'
		};
	}
	if (!title || title.toLowerCase() === SITE_NAME.toLowerCase()) {
		return {
			ok: false,
			title,
			reason: `rendered generic or empty <title> (${JSON.stringify(title)})`
		};
	}
	return {
		ok: true,
		title,
		reason: ''
	};
}

/**
 * Minimal Supabase stub for exercising `/src/routes/[siteSlug]/+layout.server.js`
 * end-to-end with `/src/routes/[siteSlug]/+layout.svelte` SSR rendering.
 */
function createMicrositeLayoutSupabaseStub() {
	return {
		from(/** @type {string} */ table) {
			/** @type {Record<string, any>} */
			const state = { head: false };
			const execute = async () => {
				if (table === 'groups') {
					return { data: [SAMPLE_GROUP], error: null };
				}
				if (table === 'group_site_configs') {
					return { data: buildSampleMicrositeConfig(), error: null };
				}
				if (table === 'group_members') {
					return { data: null, count: 1, error: null };
				}
				if (table === 'group_asset_buckets') {
					return {
						data: [
							{
								id: 'bucket-docs',
								group_id: SAMPLE_GROUP.id,
								slug: 'documents',
								name: 'Documents',
								is_public: true,
								sort_order: 1
							}
						],
						error: null
					};
				}
				if (table === 'group_assets') {
					return {
						data: [
							{
								id: 'asset-1',
								group_id: SAMPLE_GROUP.id,
								bucket_id: 'documents',
								asset_kind: 'link',
								title: 'Tempe Bike Map',
								external_url: 'https://example.org/tempe-bike-map',
								metadata: { bucket: 'documents' },
								sort_order: 1
							}
						],
						error: null
					};
				}
				if (table === 'group_news_posts') {
					return {
						data: [
							{
								id: 'news-1',
								group_id: SAMPLE_GROUP.id,
								slug: 'spring-ride',
								title: 'Spring Ride',
								summary: 'Join us this weekend.',
								published_at: '2026-04-01T12:00:00Z'
							}
						],
						error: null
					};
				}
				if (table === 'donation_accounts') {
					return { data: null, error: null };
				}
				return { data: state.head ? null : [], count: 0, error: null };
			};

			const builder = {
				select(/** @type {any} */ _cols, /** @type {any} */ opts) {
					state.head = Boolean(opts?.head);
					return builder;
				},
				or() {
					return builder;
				},
				eq() {
					return builder;
				},
				in() {
					return builder;
				},
				not() {
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				maybeSingle() {
					return execute().then((res) => ({
						data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data,
						error: res.error
					}));
				},
				then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
					return execute().then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

function createMicrositeLayoutFetchStub() {
	return async (/** @type {any} */ input) => {
		const url = String(input);
		if (url.includes('/membership/program')) {
			return new Response(
				JSON.stringify({
					data: {
						program: { id: 'prog-tbag', enabled: true, cta_label: 'Join' },
						tiers: [{ id: 'tier-free', name: 'Supporter', price_cents: 0 }],
						form_fields: []
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({ data: [] }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	sharedBrowser = await launchChromiumOrSkip(t);
	return sharedBrowser;
}

/** @type {{ vite: import('vite').ViteDevServer, server: import('node:http').Server, baseUrl: string, cacheDir: string } | null} */
let harness = null;

function requireHarness() {
	if (!harness) {
		throw new Error('Expected Vite test harness to be initialized');
	}
	return harness;
}

function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		path.join(os.homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !fs.existsSync(baseDir)) continue;
		try {
			const entries = fs.readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					paths.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function launchChromiumOrSkip(t) {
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
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright navigation test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

before(async () => {
	const virtualModules = {
		'$app/state': `
			import { createSubscriber } from 'svelte/reactivity';
			let currentUrl = new URL(
				globalThis.__ROUTE_TITLE_TEST_PAGE__?.url?.toString() ??
					globalThis.location?.href ??
					'https://3fp.org/'
			);
			let currentParams = globalThis.__ROUTE_TITLE_TEST_PAGE__?.params ?? {};
			const listeners = new Set();
			const subscribe = createSubscriber((update) => {
				listeners.add(update);
				return () => listeners.delete(update);
			});
			export function __setClientRoute(nextHref, nextParams = {}) {
				currentUrl = new URL(nextHref, globalThis.location?.origin ?? 'https://3fp.org');
				currentParams = nextParams;
				globalThis.history?.replaceState({}, '', currentUrl.pathname + currentUrl.search + currentUrl.hash);
				for (const notify of listeners) notify();
			}
			export const page = {
				get url() {
					if (globalThis.__ROUTE_TITLE_TEST_PAGE__) {
						return globalThis.__ROUTE_TITLE_TEST_PAGE__.url;
					}
					subscribe();
					return currentUrl;
				},
				get params() {
					if (globalThis.__ROUTE_TITLE_TEST_PAGE__) {
						return globalThis.__ROUTE_TITLE_TEST_PAGE__.params;
					}
					subscribe();
					return currentParams;
				},
				get error() {
					if (globalThis.__ROUTE_TITLE_TEST_PAGE__) {
						return globalThis.__ROUTE_TITLE_TEST_PAGE__.error;
					}
					subscribe();
					return null;
				},
				get status() {
					if (globalThis.__ROUTE_TITLE_TEST_PAGE__) {
						return globalThis.__ROUTE_TITLE_TEST_PAGE__.status;
					}
					subscribe();
					return 200;
				},
				state: {}
			};
			export const navigating = { to: null, from: null, type: null };
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const invalidate = async () => {};
			export const replaceState = () => {};
			export const pushState = () => {};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const invalidateAll = async () => {};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
			export const applyAction = async () => {};
			export const deserialize = () => ({});
		`,
		'$app/paths': `
			export const base = '';
			export const assets = '';
			export const resolveRoute = (id) => id;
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
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_MAPBOX_ACCESS_TOKEN = '';
		`,
		'$app/env/private': `
			export const TURNSTILE_ENABLED = '';
			export const TURNSTILE_SECRET_KEY = '';
			export const SUPABASE_SERVICE_ROLE_KEY = '';
			export const STRIPE_SECRET_KEY = '';
			export const STRIPE_WEBHOOK_SECRET = '';
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_URL_BASE: 'https://3fp.org',
				PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'anon',
				PUBLIC_TURNSTILE_SITE_KEY: '',
				PUBLIC_STRIPE_PUBLISHABLE_KEY: ''
			};
		`,
		'$env/static/public': `
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		`,
		'virtual:regression-delegated-title.svelte': `
			<script>
				import PageTitle from '#lib/components/ui/PageTitle.svelte';
			</script>

			<PageTitle title="Delegated Banner" />
			<section>Delegated wrapper content</section>
		`,
		'virtual:regression-unused-title-import.svelte': `
			<script>
				import PageTitle from '#lib/components/ui/PageTitle.svelte';
				import DelegatedTitle from 'virtual:regression-delegated-title.svelte';

				const unusedTitleImports = [PageTitle, DelegatedTitle];
			</script>

			<div data-unused-count={unusedTitleImports.length}>
				Route imports titled components without rendering them
			</div>
		`,
		'virtual:regression-unrendered-branch-title.svelte': `
			<script>
				import PageTitle from '#lib/components/ui/PageTitle.svelte';

				const shouldRenderTitle = false;
			</script>

			{#if shouldRenderTitle}
				<PageTitle title="Unrendered Conditional Title" />
			{/if}
			<div>Route conditionally skips rendering its title</div>
		`,
		'virtual:regression-empty-page-title.svelte': `
			<script>
				import PageTitle from '#lib/components/ui/PageTitle.svelte';
			</script>

			<PageTitle title="" />
			<div>Route renders empty PageTitle prop</div>
		`,
		'virtual:regression-bare-site-title.svelte': `
			<svelte:head>
				<title>3 Feet Please</title>
			</svelte:head>
			<div>Route renders bare site name only</div>
		`,
		'virtual:regression-rendered-delegated-title.svelte': `
			<script>
				import DelegatedTitle from 'virtual:regression-delegated-title.svelte';
			</script>

			<DelegatedTitle />
		`,
		'virtual:title-studio-layout.svelte': `
			<script>
				import { page } from '$app/state';
				import { resolveGroupManageSectionTitle } from '#lib/seo';

				const { group, children } = $props();
				const pathname = $derived(page.url.pathname);
				const studioFallbackTitle = $derived(
					resolveGroupManageSectionTitle(pathname, group?.name || '')
				);
			</script>

			<svelte:head>
				<title>{pathname ? studioFallbackTitle : studioFallbackTitle}</title>
			</svelte:head>

			{#key pathname}
				{@render children()}
			{/key}
		`,
		'virtual:title-accounting-page.svelte': `
			<script>
				import { page } from '$app/state';
				const { group } = $props();
			</script>

			<svelte:head>
				<title
					>{page.url.searchParams.get('tab') === 'banking'
						? 'Bank Feeds'
						: 'Accounting'} | {group.name}</title
				>
			</svelte:head>
		`,
		'virtual:title-microsite-layout.svelte': `
			<script>
				import { page } from '$app/state';
				import { resolveMicrositeBasePath } from '#lib/microsites/host';

				const { group, isHostMounted = false, children } = $props();
				const micrositeBasePath = $derived(
					resolveMicrositeBasePath({
						pathname: page.url.pathname,
						siteSlug: page.params?.siteSlug || '',
						group,
						isHostMounted
					})
				);
				const micrositeSection = $derived.by(() => {
					const current = page.url.pathname.replace(/\\/+$/, '') || '/';
					const base = micrositeBasePath || '/';
					if (current === base) return '';
					return current.startsWith(base + '/') ? current.slice(base.length + 1).split('/')[0] : '';
				});
			</script>

			<svelte:head>
				<title
					>{micrositeSection === 'assets'
						? 'Resources — ' + group.name
						: group.name}</title
				>
			</svelte:head>

			{@render children()}
		`,
		'virtual:title-nav-shell.svelte': `
			<script>
				import { tick } from 'svelte';
				import { page, __setClientRoute } from '$app/state';
				import PageTitle from '#lib/components/ui/PageTitle.svelte';
				import { resolveAppShellFallbackTitle } from '#lib/seo';
				import StudioLayout from 'virtual:title-studio-layout.svelte';
				import AccountingPage from 'virtual:title-accounting-page.svelte';
				import MicrositeLayout from 'virtual:title-microsite-layout.svelte';

				let routeMode = $state('ride');
				let announcedTitle = $state('');
				let hasNavigated = $state(false);

				const group = {
					slug: 'tempe-bicycle-action-group',
					microsite_slug: 'biketempe',
					name: 'Tempe Bicycle Action Group'
				};

				const rootFallbackTitle = $derived(resolveAppShellFallbackTitle(page.url.pathname));

				async function navigate(nextMode, nextPath, nextParams = {}) {
					__setClientRoute(nextPath, nextParams);
					routeMode = nextMode;
					await tick();
					hasNavigated = true;
					announcedTitle = document.title;
				}

				window.__NAVIGATE_TEST__ = navigate;
			</script>

			<svelte:head>
				<title>{page.url.pathname ? rootFallbackTitle : rootFallbackTitle}</title>
			</svelte:head>

			{#if routeMode === 'ride'}
				<PageTitle title="Ride" />
			{:else if routeMode === 'ride-detail'}
				<PageTitle title="Tuesday Night Worlds" context="3 Feet Please" separator=" | " />
			{:else if routeMode === 'ride-untitled'}
				<div>Untitled sibling route relying on app-shell fallback</div>
			{:else if routeMode === 'groups'}
				<PageTitle title="Groups" />
			{:else if routeMode === 'auth-confirm'}
				<PageTitle title="Auth Confirmation" />
			{:else if routeMode.startsWith('studio-')}
				<StudioLayout {group}>
					{#if routeMode === 'studio-overview'}
						<PageTitle title="Overview" context={group.name} separator=" | " />
					{:else if routeMode === 'studio-membership'}
						<PageTitle
							title={page.url.searchParams.get('view') === 'program'
								? 'Program and Tiers · Membership Studio'
								: 'Membership Studio'}
							context={group.name}
							separator=" | "
						/>
					{:else if routeMode === 'studio-accounting'}
						<AccountingPage {group} />
					{:else if routeMode === 'studio-untitled'}
						<div>Studio relying on ManageLayout section fallback</div>
					{/if}
				</StudioLayout>
			{:else if routeMode.startsWith('microsite-')}
				<MicrositeLayout {group}>
					{#if routeMode === 'microsite-assets'}
						<PageTitle title="Resources" context={group.name} separator=" — " />
					{:else}
						<div>Microsite home</div>
					{/if}
				</MicrositeLayout>
			{/if}

			<div id="svelte-announcer" aria-live="assertive" aria-atomic="true">
				{#if hasNavigated}{announcedTitle}{/if}
			</div>
		`,
		'virtual:nested-manage-accounting-ssr.svelte': `
			<script>
				import RootLayout from '/src/routes/+layout.svelte';
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import ManageAccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';

				const { rootData, manageData, accountingData } = $props();
			</script>

			<RootLayout data={rootData}>
				<ManageLayout data={manageData}>
					<ManageAccountingPage data={accountingData} form={null} />
				</ManageLayout>
			</RootLayout>
		`,
		'virtual:title-nav-entry': `
			import { mount } from 'svelte';
			import Shell from 'virtual:title-nav-shell.svelte';
			mount(Shell, { target: document.getElementById('app') });
			window.__TITLE_HARNESS_READY__ = true;
		`
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-route-titles-vite-'));
	const clientCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-route-titles-client-'));
	const virtualPlugin = {
		name: 'virtual-title-nav-modules',
		resolveId(/** @type {string} */ id) {
			if (id in virtualModules) return `\0${id}`;
			return null;
		},
		load(/** @type {string} */ id) {
			if (!id.startsWith('\0')) return null;
			const key = id.slice(1);
			return virtualModules[key] ?? null;
		}
	};

	let clientBundleCode = '';
	try {
		const clientBuildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() })],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:title-nav-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});
		const outputs = Array.isArray(clientBuildResult)
			? clientBuildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in clientBuildResult
				? clientBuildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk' && item.fileName === 'harness.js');
		clientBundleCode = jsChunk && 'code' in jsChunk ? jsChunk.code : '';
	} finally {
		fs.rmSync(clientCacheDir, { recursive: true, force: true });
	}

	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			noDiscovery: true
		},
		resolve: {
			alias: {
				'#lib': path.resolve(ROOT_DIR, 'src/lib')
			}
		},
		ssr: {
			resolve: {
				conditions: ['svelte']
			}
		},
		plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() })],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(clientBundleCode);
			return;
		}
		if (url.pathname === '/__test/title-nav') {
			const rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<link rel="icon" href="data:," />
	<title>Initial</title>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/harness.js"></script>
</body>
</html>`;
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(rawHtml);
			return;
		}
		res.writeHead(404);
		res.end('Not found');
	});

	await new Promise((resolvePromise) =>
		server.listen(0, '127.0.0.1', () => resolvePromise(undefined))
	);
	const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
	harness = { vite, server, baseUrl: `http://127.0.0.1:${addr.port}`, cacheDir };
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
	const activeHarness = harness;
	if (!activeHarness) return;
	await new Promise((resolvePromise) =>
		activeHarness.server.close(() => resolvePromise(undefined))
	);
	await activeHarness.vite.close();
	fs.rmSync(activeHarness.cacheDir, { recursive: true, force: true });
	harness = null;
});

test('client-side navigation updates document.title and #svelte-announcer across .app-shell, studio tabs, and microsite routes without stale titles', async (t) => {
	const activeHarness = requireHarness();
	globalScope.__ROUTE_TITLE_TEST_PAGE__ = undefined;
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) {
		globalScope.__ROUTE_TITLE_TEST_PAGE__ = mockPageState;
		return;
	}

	const context = await browser.newContext();
	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		await page.goto(`${activeHarness.baseUrl}/__test/title-nav`, { waitUntil: 'networkidle' });
		assert.deepEqual(pageErrors, [], `Browser page errors: ${pageErrors.join('\n')}`);
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TITLE_HARNESS_READY__));

		assert.equal(await page.title(), 'Ride · 3 Feet Please');

		const transitions = [
			{
				mode: 'groups',
				path: '/groups',
				params: {},
				expected: 'Groups · 3 Feet Please'
			},
			{
				mode: 'auth-confirm',
				path: '/auth/confirm',
				params: {},
				expected: 'Auth Confirmation · 3 Feet Please'
			},
			{
				mode: 'ride-detail',
				path: '/ride/tuesday-night-worlds',
				params: { slug: 'tuesday-night-worlds' },
				expected: 'Tuesday Night Worlds | 3 Feet Please'
			},
			{
				mode: 'ride-untitled',
				path: '/ride/other-ride',
				params: { slug: 'other-ride' },
				expected: 'Ride · 3 Feet Please'
			},
			{
				mode: 'studio-overview',
				path: '/groups/tempe-bicycle-action-group/manage',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Overview | Tempe Bicycle Action Group'
			},
			{
				mode: 'studio-membership',
				path: '/groups/tempe-bicycle-action-group/manage/membership',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Membership Studio | Tempe Bicycle Action Group'
			},
			{
				mode: 'studio-membership',
				path: '/groups/tempe-bicycle-action-group/manage/membership?view=program',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Program and Tiers · Membership Studio | Tempe Bicycle Action Group'
			},
			{
				mode: 'studio-accounting',
				path: '/groups/tempe-bicycle-action-group/manage/accounting',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Accounting | Tempe Bicycle Action Group'
			},
			{
				mode: 'studio-accounting',
				path: '/groups/tempe-bicycle-action-group/manage/accounting?tab=banking',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Bank Feeds | Tempe Bicycle Action Group'
			},
			{
				mode: 'studio-untitled',
				path: '/groups/tempe-bicycle-action-group/manage/social',
				params: { slug: 'tempe-bicycle-action-group' },
				expected: 'Social Media | Tempe Bicycle Action Group'
			},
			{
				mode: 'microsite-home',
				path: '/biketempe',
				params: { siteSlug: 'biketempe' },
				expected: 'Tempe Bicycle Action Group'
			},
			{
				mode: 'microsite-assets',
				path: '/biketempe/assets',
				params: { siteSlug: 'biketempe' },
				expected: 'Resources — Tempe Bicycle Action Group'
			},
			{
				mode: 'microsite-home',
				path: '/tempe-bicycle-action-group',
				params: { siteSlug: 'tempe-bicycle-action-group' },
				expected: 'Tempe Bicycle Action Group'
			},
			{
				mode: 'microsite-assets',
				path: '/tempe-bicycle-action-group/assets',
				params: { siteSlug: 'tempe-bicycle-action-group' },
				expected: 'Resources — Tempe Bicycle Action Group'
			}
		];

		for (const step of transitions) {
			await page.evaluate(
				({ mode, nextPath, params }) =>
					/** @type {any} */ (window).__NAVIGATE_TEST__(mode, nextPath, params),
				{ mode: step.mode, nextPath: step.path, params: step.params }
			);
			const docTitle = await page.title();
			const announcerText = await page.locator('#svelte-announcer').textContent();
			assert.equal(docTitle, step.expected, `document.title mismatch on ${step.path}`);
			assert.equal(
				(announcerText || '').trim(),
				step.expected,
				`#svelte-announcer mismatch on ${step.path}`
			);
		}
	} finally {
		await context.close();
		globalScope.__ROUTE_TITLE_TEST_PAGE__ = mockPageState;
	}
});

test('automated SSR route title guard discovers all page routes, renders each non-redirect route, and rejects unused title imports', async () => {
	const activeHarness = requireHarness();
	const { render } = await activeHarness.vite.ssrLoadModule('svelte/server');

	const discoveredRoutes = listFilesRecursive(ROUTES_DIR)
		.filter((filePath) => /\+page(?:@[^.]*)?\.svelte$/.test(filePath))
		.map((filePath) => path.relative(ROOT_DIR, filePath).replace(/\\/g, '/'))
		.sort();

	assert.ok(discoveredRoutes.length > 0, 'expected route discovery to find +page*.svelte files');

	// Verify pure redirect routes exist in the discovered set and still throw HTTP 307 redirects.
	for (const [redirectRoute, spec] of PURE_REDIRECT_ROUTES.entries()) {
		assert.equal(
			discoveredRoutes.includes(redirectRoute),
			true,
			`expected discovered route set to include redirect route ${redirectRoute}`
		);
		const serverMod = await activeHarness.vite.ssrLoadModule(spec.serverModule);
		/** @type {any} */
		let thrown = null;
		try {
			await serverMod.load({
				params: { slug: SAMPLE_GROUP.slug },
				url: new URL(spec.url)
			});
		} catch (err) {
			thrown = err;
		}
		assert.equal(isRedirect(thrown), true, `expected ${redirectRoute} load() to redirect`);
		assert.equal(thrown.status, 307);
		assert.equal(thrown.location, spec.expectedLocation);
	}

	const renderedRoutes = discoveredRoutes.filter((relPath) => !PURE_REDIRECT_ROUTES.has(relPath));
	assert.equal(
		discoveredRoutes.length,
		renderedRoutes.length + PURE_REDIRECT_ROUTES.size,
		'rendered routes plus pure redirect routes should partition the discovered route set'
	);
	assert.ok(renderedRoutes.length > 0, 'expected non-empty rendered route set');

	/** @type {Map<string, string>} */
	const renderedTitlesByRoute = new Map();
	/** @type {string[]} */
	const failures = [];

	for (const relPath of renderedRoutes) {
		try {
			const context = buildRouteRenderContext(relPath);
			const check = await verifyRenderedRouteTitle(
				activeHarness.vite,
				render,
				`/${relPath}`,
				context
			);
			if (!check.ok) {
				failures.push(`${relPath}: ${check.reason}`);
				continue;
			}
			renderedTitlesByRoute.set(relPath, check.title);
		} catch (err) {
			failures.push(`${relPath}: SSR render threw ${/** @type {any} */ (err)?.message || err}`);
		}
	}

	assert.deepEqual(
		failures,
		[],
		`Every discovered non-redirect route must emit a descriptive rendered <title>:\n${failures.join('\n')}`
	);
	assert.equal(
		renderedTitlesByRoute.size,
		renderedRoutes.length,
		'expected every discovered non-redirect route to produce a verified rendered <title>'
	);

	// Spot-check rendered titles across direct and delegated wrapper routes.
	assert.equal(
		renderedTitlesByRoute.get('src/routes/+page.svelte'),
		'3 Feet Please | Find your cycling community'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/groups/+page.svelte'),
		'Groups · 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/auth/confirm/+page.svelte'),
		'Auth Confirmation · 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/privacy/+page.svelte'),
		'Privacy Policy | 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/terms/+page.svelte'),
		'Terms of Service | 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/data-deletion/+page.svelte'),
		'Data Deletion Instructions | 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/groups/[slug]/donate/+page.svelte'),
		'Donate • 3 Feet Please'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/learn/new/+page.svelte'),
		'Create article · Learn'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/learn/[slug]/edit/+page.svelte'),
		'Edit Safe Passing Guide · Learn'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/[siteSlug]/[pageSlug]/+page.svelte'),
		'About — Tempe Bicycle Action Group'
	);
	assert.equal(
		renderedTitlesByRoute.get('src/routes/[siteSlug]/assets/+page.svelte'),
		'Resources — Tempe Bicycle Action Group'
	);

	// Regression: importing a titled component (PageTitle or a delegated Svelte wrapper)
	// without rendering it MUST fail the guard.
	const unusedImportCheck = await verifyRenderedRouteTitle(
		activeHarness.vite,
		render,
		'virtual:regression-unused-title-import.svelte',
		{ url: 'https://3fp.org/regression-unused-import' }
	);
	assert.equal(unusedImportCheck.ok, false);
	assert.match(unusedImportCheck.reason, /missing rendered <title>/);

	// Regression: placing a titled component inside an unrendered conditional branch MUST fail.
	const unrenderedBranchCheck = await verifyRenderedRouteTitle(
		activeHarness.vite,
		render,
		'virtual:regression-unrendered-branch-title.svelte',
		{ url: 'https://3fp.org/regression-unrendered-branch' }
	);
	assert.equal(unrenderedBranchCheck.ok, false);
	assert.match(unrenderedBranchCheck.reason, /missing rendered <title>/);

	// Regression: rendering an empty or bare generic site title MUST fail.
	const emptyTitleCheck = await verifyRenderedRouteTitle(
		activeHarness.vite,
		render,
		'virtual:regression-empty-page-title.svelte',
		{ url: 'https://3fp.org/regression-empty' }
	);
	assert.equal(emptyTitleCheck.ok, false);
	assert.match(emptyTitleCheck.reason, /generic or empty <title>/);

	const bareSiteTitleCheck = await verifyRenderedRouteTitle(
		activeHarness.vite,
		render,
		'virtual:regression-bare-site-title.svelte',
		{ url: 'https://3fp.org/regression-bare-site' }
	);
	assert.equal(bareSiteTitleCheck.ok, false);
	assert.match(bareSiteTitleCheck.reason, /generic or empty <title>/);

	// Positive control: actually rendering a delegated titled component passes with its emitted title.
	const renderedDelegatedCheck = await verifyRenderedRouteTitle(
		activeHarness.vite,
		render,
		'virtual:regression-rendered-delegated-title.svelte',
		{ url: 'https://3fp.org/regression-delegated' }
	);
	assert.equal(renderedDelegatedCheck.ok, true);
	assert.equal(renderedDelegatedCheck.title, 'Delegated Banner · 3 Feet Please');
});

test('centralized SEO title and server-validated microsite basePath helpers format topics first and preserve unregistered path-mounted previews', () => {
	assert.equal(formatPageTitle('Groups'), 'Groups · 3 Feet Please');
	assert.equal(formatPageTitle('Auth Confirmation'), 'Auth Confirmation · 3 Feet Please');
	assert.equal(formatPageTitle('3 Feet Please'), '3 Feet Please');
	assert.equal(formatPageTitle(''), '3 Feet Please');

	assert.equal(
		formatGroupSubpageTitle('Membership', 'Tempe Bicycle Action Group'),
		'Membership · Tempe Bicycle Action Group | 3 Feet Please'
	);
	assert.equal(formatGroupSubpageTitle('Shared Assets', ''), 'Shared Assets | 3 Feet Please');

	assert.equal(
		formatStudioTitle('Updates Studio', 'Tempe Bicycle Action Group'),
		'Updates Studio | Tempe Bicycle Action Group'
	);
	assert.equal(
		resolvePageTitle({
			title: 'Membership',
			context: 'Tempe Bicycle Action Group',
			separator: ' · ',
			suffix: ' | 3 Feet Please'
		}),
		'Membership · Tempe Bicycle Action Group | 3 Feet Please'
	);

	assert.equal(
		resolveGroupManageStudioLabel('/groups/tempe-bicycle-action-group/manage'),
		'Overview'
	);
	assert.equal(
		resolveGroupManageStudioLabel('/groups/tempe-bicycle-action-group/manage/news'),
		'Updates'
	);
	assert.equal(
		resolveGroupManageSectionTitle(
			'/groups/tempe-bicycle-action-group/manage/assets',
			'Tempe Bicycle Action Group'
		),
		'Assets | Tempe Bicycle Action Group'
	);

	assert.equal(resolveAppShellFallbackTitle('/'), '3 Feet Please');
	assert.equal(resolveAppShellFallbackTitle('/groups'), 'Groups · 3 Feet Please');
	assert.equal(resolveAppShellFallbackTitle('/ride'), 'Ride · 3 Feet Please');
	assert.equal(resolveAppShellFallbackTitle('/auth/confirm'), 'Auth Confirmation · 3 Feet Please');
	assert.equal(
		resolveAppShellFallbackTitle('/groups/tempe-bicycle-action-group/manage/social'),
		'Social Media · 3 Feet Please'
	);

	// IPv6 loopback normalization preserves the full address instead of stripping :1 as a port.
	assert.equal(normalizeHostname('[::1]:5173'), '[::1]');
	assert.equal(normalizeHostname('[::1]'), '[::1]');
	assert.equal(normalizeHostname('::1'), '::1');

	assert.equal(isHostMountedMicrosite({}), false);
	assert.equal(isHostMountedMicrosite({ isHostMounted: false }), false);
	assert.equal(isHostMountedMicrosite({ isHostMounted: true }), true);
	assert.equal(isHostMountedMicrosite({ micrositeSlug: 'biketempe' }), true);
	assert.equal(isHostMountedMicrosite({ site: { isHostMounted: true } }), true);

	// Path-mounted on core hosts and unregistered hostnames (e.g. IPv6 loopback) retains /{siteSlug}
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/biketempe/assets',
			siteSlug: 'biketempe',
			group: SAMPLE_GROUP,
			isHostMounted: false,
			fallbackBasePath: '/biketempe'
		}),
		'/biketempe'
	);
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/tempe-bicycle-action-group/assets',
			siteSlug: 'tempe-bicycle-action-group',
			group: SAMPLE_GROUP,
			isHostMounted: false
		}),
		'/tempe-bicycle-action-group'
	);

	// Validated host-mounted microsites resolve an empty basePath and root-relative public pathnames
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/assets',
			siteSlug: 'biketempe',
			group: SAMPLE_GROUP,
			isHostMounted: true,
			micrositeSlug: 'biketempe'
		}),
		''
	);
	assert.equal(
		resolveMicrositePublicPathname({
			pathname: '/biketempe/assets',
			basePath: '/biketempe',
			isHostMounted: false
		}),
		'/biketempe/assets'
	);
	assert.equal(
		resolveMicrositePublicPathname({
			pathname: '/assets',
			basePath: '',
			isHostMounted: true,
			micrositeSlug: 'biketempe'
		}),
		'/assets'
	);
});

test('SSR render() emits descriptive <title> elements on PageTitle, /groups, /auth/confirm, public group subpages, and all management studios', async () => {
	const activeHarness = requireHarness();
	const { render } = await activeHarness.vite.ssrLoadModule('svelte/server');
	const { default: PageTitle } = await activeHarness.vite.ssrLoadModule(
		'/src/lib/components/ui/PageTitle.svelte'
	);
	const { default: GroupsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/+page.svelte'
	);
	const { default: AuthConfirmPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/auth/confirm/+page.svelte'
	);
	const { default: GroupMembershipPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/membership/+page.svelte'
	);
	const { default: GroupAssetsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/assets/+page.svelte'
	);
	const legacySocialServer = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/social/+server.js'
	);
	const { default: ManageOverviewPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/+page.svelte'
	);
	const { default: ManageMembershipPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/membership/+page.svelte'
	);
	const { default: ManageNewsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/news/+page.svelte'
	);
	const { default: ManageAssetsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/assets/+page.svelte'
	);
	const { default: ManageSocialPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/social/+page.svelte'
	);

	const customPageTitle = render(PageTitle, {
		props: {
			title: 'Groups',
			description: 'Cycling groups directory.'
		}
	});
	assert.equal(extractHeadTitle(customPageTitle.head), 'Groups · 3 Feet Please');
	assert.match(
		customPageTitle.head,
		/<meta\s+name="description"\s+content="Cycling groups directory\."\s*\/?>/
	);

	setMockPage('https://3fp.org/groups');
	const groupsRender = render(GroupsPage, {
		props: {
			data: {
				groups: [],
				totalGroups: 12,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				filters: {}
			}
		}
	});
	assert.equal(extractHeadTitle(groupsRender.head), 'Groups · 3 Feet Please');

	setMockPage('https://3fp.org/auth/confirm');
	const authConfirmRender = render(AuthConfirmPage, {
		props: { data: {} }
	});
	assert.equal(extractHeadTitle(authConfirmRender.head), 'Auth Confirmation · 3 Feet Please');

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/membership', {
		slug: SAMPLE_GROUP.slug
	});
	const groupMembershipRender = render(GroupMembershipPage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				program_data: {
					group: SAMPLE_GROUP,
					program: { enabled: false },
					tiers: [],
					form_fields: []
				},
				current_membership: null,
				current_user_profile: null
			}
		}
	});
	assert.equal(
		extractHeadTitle(groupMembershipRender.head),
		'Membership · Tempe Bicycle Action Group | 3 Feet Please'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/assets', {
		slug: SAMPLE_GROUP.slug
	});
	const groupAssetsRender = render(GroupAssetsPage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				buckets: [{ slug: 'photos', label: 'Photos', asset_count: 0, assets: [] }],
				active_bucket: 'photos',
				can_edit: false
			}
		}
	});
	assert.equal(
		extractHeadTitle(groupAssetsRender.head),
		'Shared Assets · Tempe Bicycle Action Group | 3 Feet Please'
	);

	for (const [
		method,
		handler,
		expectedStatus
	] of /** @type {Array<[string, Function, number]>} */ ([
		['GET', legacySocialServer.GET, 308],
		['POST', legacySocialServer.POST, 303],
		['PUT', legacySocialServer.PUT, 307],
		['PATCH', legacySocialServer.PATCH, 307],
		['DELETE', legacySocialServer.DELETE, 307]
	])) {
		assert.throws(
			() =>
				handler({
					params: { slug: SAMPLE_GROUP.slug },
					url: new URL(
						'https://3fp.org/groups/tempe-bicycle-action-group/social?social=connected&platform=instagram'
					)
				}),
			(/** @type {any} */ redirected) => {
				assert.equal(redirected?.status, expectedStatus, `expected ${expectedStatus} on ${method}`);
				assert.equal(
					redirected?.location,
					'/groups/tempe-bicycle-action-group/manage/social?social=connected&platform=instagram'
				);
				return true;
			}
		);
	}

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage', {
		slug: SAMPLE_GROUP.slug
	});
	const manageOverviewRender = render(ManageOverviewPage, {
		props: { data: { group: SAMPLE_GROUP, sponsorship_requests: [], can_manage_social: true } }
	});
	assert.equal(
		extractHeadTitle(manageOverviewRender.head),
		'Overview | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership', {
		slug: SAMPLE_GROUP.slug
	});
	const manageMembershipDefaultRender = render(ManageMembershipPage, {
		props: {
			data: {
				slug: SAMPLE_GROUP.slug,
				group: SAMPLE_GROUP,
				initial_view: 'members',
				program_data: {
					group: SAMPLE_GROUP,
					program: { enabled: true },
					tiers: [{ id: 't1', is_active: true }]
				},
				members: [],
				applications: []
			}
		}
	});
	assert.equal(
		extractHeadTitle(manageMembershipDefaultRender.head),
		'Membership Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership?view=program', {
		slug: SAMPLE_GROUP.slug
	});
	const manageMembershipProgramRender = render(ManageMembershipPage, {
		props: {
			data: {
				slug: SAMPLE_GROUP.slug,
				group: SAMPLE_GROUP,
				initial_view: 'program',
				program_data: { group: SAMPLE_GROUP, program: { enabled: true }, tiers: [] },
				members: [],
				applications: []
			}
		}
	});
	assert.equal(
		extractHeadTitle(manageMembershipProgramRender.head),
		'Program and Tiers · Membership Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/news', {
		slug: SAMPLE_GROUP.slug
	});
	const manageNewsRender = render(ManageNewsPage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				posts: [],
				initialValues: {},
				selectedSlug: '',
				selectedPost: null
			},
			form: null
		}
	});
	assert.equal(
		extractHeadTitle(manageNewsRender.head),
		'Updates Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/assets', {
		slug: SAMPLE_GROUP.slug
	});
	const manageAssetsRender = render(ManageAssetsPage, {
		props: { data: { group: SAMPLE_GROUP, buckets: [] }, form: null }
	});
	assert.equal(
		extractHeadTitle(manageAssetsRender.head),
		'Assets Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/social', {
		slug: SAMPLE_GROUP.slug
	});
	const manageSocialRender = render(ManageSocialPage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				can_manage_social: true,
				is_claimed: true,
				session_user_id: 'u1'
			}
		}
	});
	assert.equal(
		extractHeadTitle(manageSocialRender.head),
		'Social Media Studio | Tempe Bicycle Action Group'
	);
});

test('layout head fallbacks provide section defaults while yielding to presence, email, and accounting ?tab=banking child titles', async () => {
	const activeHarness = requireHarness();
	const { render } = await activeHarness.vite.ssrLoadModule('svelte/server');
	const { createRawSnippet } = await activeHarness.vite.ssrLoadModule('svelte');
	const { default: RootLayout } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/+layout.svelte'
	);
	const { default: ManageLayout } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/+layout.svelte'
	);
	const { default: ManagePresencePage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/presence/+page.svelte'
	);
	const { default: ManageEmailPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/email/+page.svelte'
	);
	const { default: ManageAccountingPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/accounting/+page.svelte'
	);

	const untitledChild = createRawSnippet(() => ({
		render: () => '<div>Untitled page body</div>'
	}));

	// RootLayout provides route-aware fallback when child omits <title>
	setMockPage('https://3fp.org/groups');
	const rootFallbackRender = render(RootLayout, {
		props: {
			data: { isMicrosite: false },
			children: untitledChild
		}
	});
	assert.equal(extractHeadTitle(rootFallbackRender.head), 'Groups · 3 Feet Please');

	// ManageLayout provides studio section fallback when a studio omits <title>
	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership', {
		slug: SAMPLE_GROUP.slug
	});
	const manageFallbackOnly = render(ManageLayout, {
		props: {
			data: { group: SAMPLE_GROUP, sponsorship_requests: [], can_manage_social: true },
			children: untitledChild
		}
	});
	assert.equal(
		extractHeadTitle(manageFallbackOnly.head),
		'Membership | Tempe Bicycle Action Group'
	);
	assert.match(
		manageFallbackOnly.head,
		/<meta\s+name="robots"\s+content="noindex,nofollow"\s*\/?>/
	);

	// Preserved studios: presence, email, and accounting (?tab=banking)
	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/presence', {
		slug: SAMPLE_GROUP.slug
	});
	const siteConfig = buildSampleMicrositeConfig();
	const presenceRender = render(ManagePresencePage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				siteConfig,
				previewPath: '/biketempe',
				domains: [],
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				selected_ids: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				owners: [],
				connected_instagram: null,
				instagram_posts: []
			},
			form: null
		}
	});
	assert.equal(
		extractHeadTitle(presenceRender.head),
		'Public Presence Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/email', {
		slug: SAMPLE_GROUP.slug
	});
	const emailRender = render(ManageEmailPage, {
		props: {
			data: {
				group: SAMPLE_GROUP,
				campaigns: [],
				domains: [],
				subscribers: [],
				templates: [],
				welcomeFailures: [],
				senderIdentity: null
			}
		}
	});
	assert.equal(
		extractHeadTitle(emailRender.head),
		'Newsletter Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/accounting?tab=banking', {
		slug: SAMPLE_GROUP.slug
	});
	const accountingData = {
		group: SAMPLE_GROUP,
		settings: null,
		accounts: [],
		entries: [],
		budgets: [],
		report: null,
		feed_items: [],
		connections: [],
		reconciliations: [],
		public_reports: []
	};
	const accountingBankingRender = render(ManageAccountingPage, {
		props: {
			data: accountingData,
			form: null
		}
	});
	assert.equal(
		extractHeadTitle(accountingBankingRender.head),
		'Bank Feeds | Tempe Bicycle Action Group'
	);

	// Full nested RootLayout -> ManageLayout -> ManageAccountingPage (?tab=banking) yields child title
	const { default: NestedManageAccountingSSR } = await activeHarness.vite.ssrLoadModule(
		'virtual:nested-manage-accounting-ssr.svelte'
	);
	const nestedAccountingRender = render(NestedManageAccountingSSR, {
		props: {
			rootData: { isMicrosite: false },
			manageData: { group: SAMPLE_GROUP, sponsorship_requests: [], can_manage_social: true },
			accountingData
		}
	});
	assert.equal(
		extractHeadTitle(nestedAccountingRender.head),
		'Bank Feeds | Tempe Bicycle Action Group'
	);
	assert.equal(
		[...nestedAccountingRender.head.matchAll(/<title>/g)].length,
		1,
		'SSR head should emit a single resolved <title> element'
	);
});

test('microsite SSR resolves server-validated host-mounted state: unregistered hostnames preserve /{siteSlug} while registered host-mounted sites use root paths', async () => {
	const activeHarness = requireHarness();
	const { render } = await activeHarness.vite.ssrLoadModule('svelte/server');
	const { createRawSnippet } = await activeHarness.vite.ssrLoadModule('svelte');
	const { clearMicrositePageCache } = await activeHarness.vite.ssrLoadModule(
		'/src/lib/server/groupSites.js'
	);
	const { load: loadMicrositeLayout } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/+layout.server.js'
	);
	const { default: MicrositeLayout } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/+layout.svelte'
	);
	const { default: MicrositeAssetsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/assets/+page.svelte'
	);

	clearMicrositePageCache();
	const supabaseClient = createMicrositeLayoutSupabaseStub();
	const fetchStub = createMicrositeLayoutFetchStub();

	const dummyChild = createRawSnippet(() => ({
		render: () => '<div>Resources child</div>'
	}));

	// 1. Path-mounted preview on unregistered hostnames (IPv6 loopback and unregistered preview domain)
	//    locals.micrositeSlug is unset, so server-validated isHostMounted === false.
	for (const origin of ['http://[::1]:5173', 'https://preview.unregistered.example']) {
		clearMicrositePageCache();
		const requestUrl = new URL(`${origin}/biketempe/assets`);
		const layoutData = await loadMicrositeLayout({
			params: { siteSlug: 'biketempe' },
			fetch: fetchStub,
			url: requestUrl,
			locals: {},
			setHeaders: () => {},
			supabaseClient
		});

		assert.equal(layoutData.isHostMounted, false);
		assert.equal(layoutData.resolvedMicrositeSlug, null);
		assert.equal(layoutData.site.isHostMounted, false);
		assert.equal(layoutData.site.basePath, '/biketempe');

		setMockPage(requestUrl.toString(), { siteSlug: 'biketempe' });
		const assetsPageRender = render(MicrositeAssetsPage, {
			props: { data: { site: layoutData.site, basePath: layoutData.site.basePath } }
		});
		assert.equal(extractHeadTitle(assetsPageRender.head), 'Resources — Tempe Bicycle Action Group');

		const unregisteredLayout = render(MicrositeLayout, {
			props: {
				data: layoutData,
				children: dummyChild
			}
		});
		assert.equal(
			extractHeadTitle(unregisteredLayout.head),
			'Resources — Tempe Bicycle Action Group'
		);
		assert.match(
			unregisteredLayout.head,
			/<meta\s+property="og:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
		);
		assert.match(
			unregisteredLayout.head,
			/<meta\s+name="twitter:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
		);
		assert.equal(
			unregisteredLayout.head.includes(`<link rel="canonical" href="${origin}/biketempe/assets"`),
			true,
			`expected canonical on ${origin} to retain /biketempe/assets, got: ${unregisteredLayout.head}`
		);
		const jsonLd = JSON.parse(
			unregisteredLayout.head.match(
				/<script type="application\/ld\+json">([\s\S]*?)<\/script>/
			)?.[1] || '{}'
		);
		assert.equal(jsonLd['@type'], 'WebPage');
		assert.equal(jsonLd.name, 'Resources — Tempe Bicycle Action Group');
		assert.equal(jsonLd.url, `${origin}/biketempe/assets`);
		assert.equal(jsonLd.isPartOf?.url, `${origin}/biketempe`);
		assert.match(unregisteredLayout.body, /href="\/biketempe"/);
		assert.match(unregisteredLayout.body, /href="\/biketempe\/assets"/);
		assert.doesNotMatch(unregisteredLayout.body, /href="\/assets"/);
	}

	// 2. Core host path-mounted requests (/biketempe/assets and /tempe-bicycle-action-group/assets)
	setMockPage('https://3fp.org/biketempe/assets', { siteSlug: 'biketempe' });
	const coreShortSlugLayout = render(MicrositeLayout, {
		props: {
			data: {
				isMicrosite: true,
				isHostMounted: false,
				resolvedMicrositeSlug: null,
				site: buildSampleMicrosite({ basePath: '/biketempe', isHostMounted: false })
			},
			children: dummyChild
		}
	});
	assert.equal(
		extractHeadTitle(coreShortSlugLayout.head),
		'Resources — Tempe Bicycle Action Group'
	);
	assert.match(
		coreShortSlugLayout.head,
		/<link\s+rel="canonical"\s+href="https:\/\/3fp\.org\/biketempe\/assets"\s*\/?>/
	);
	assert.match(coreShortSlugLayout.body, /href="\/biketempe\/assets"/);

	setMockPage('https://3fp.org/tempe-bicycle-action-group/assets', {
		siteSlug: 'tempe-bicycle-action-group'
	});
	const coreFullSlugLayout = render(MicrositeLayout, {
		props: {
			data: {
				isMicrosite: true,
				isHostMounted: false,
				resolvedMicrositeSlug: null,
				site: buildSampleMicrosite({ basePath: '', isHostMounted: false })
			},
			children: dummyChild
		}
	});
	assert.equal(extractHeadTitle(coreFullSlugLayout.head), 'Resources — Tempe Bicycle Action Group');
	assert.match(
		coreFullSlugLayout.head,
		/<link\s+rel="canonical"\s+href="https:\/\/3fp\.org\/tempe-bicycle-action-group\/assets"\s*\/?>/
	);
	assert.match(coreFullSlugLayout.body, /href="\/tempe-bicycle-action-group\/assets"/);

	// 3. Registered host-mounted sites (custom domain + subdomain) resolved via server locals.micrositeSlug
	for (const origin of ['https://biketempe.org', 'https://biketempe.3fp.bike']) {
		clearMicrositePageCache();
		const requestUrl = new URL(`${origin}/assets`);
		const hostLayoutData = await loadMicrositeLayout({
			params: { siteSlug: 'biketempe' },
			fetch: fetchStub,
			url: requestUrl,
			locals: {
				micrositeSlug: 'biketempe',
				micrositePublicPathname: '/assets'
			},
			setHeaders: () => {},
			supabaseClient
		});

		assert.equal(hostLayoutData.isHostMounted, true);
		assert.equal(hostLayoutData.resolvedMicrositeSlug, 'biketempe');
		assert.equal(hostLayoutData.site.isHostMounted, true);
		assert.equal(hostLayoutData.site.basePath, '');

		setMockPage(requestUrl.toString(), { siteSlug: 'biketempe' });
		const domainLayout = render(MicrositeLayout, {
			props: {
				data: hostLayoutData,
				children: dummyChild
			}
		});
		assert.equal(extractHeadTitle(domainLayout.head), 'Resources — Tempe Bicycle Action Group');
		assert.equal(
			domainLayout.head.includes(`<link rel="canonical" href="${origin}/assets"`),
			true,
			`expected root-mounted canonical on ${origin}, got: ${domainLayout.head}`
		);
		const domainJsonLd = JSON.parse(
			domainLayout.head.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ||
				'{}'
		);
		assert.equal(domainJsonLd.url, `${origin}/assets`);
		assert.equal(domainJsonLd.isPartOf?.url, `${origin}/`);
		assert.match(domainLayout.body, /href="\/"/);
		assert.match(domainLayout.body, /href="\/assets"/);
		assert.doesNotMatch(domainLayout.body, /href="\/biketempe\/assets"/);
	}
});
