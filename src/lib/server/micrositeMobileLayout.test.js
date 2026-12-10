import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { createGroupSiteBlock } from '../microsites/blocks.js';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import { buildTempeBicycleActionGroupSite } from '../microsites/tempeBicycleActionGroup.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const MICROSITE_VITE_CACHE_DIR = resolve(ROOT_DIR, 'node_modules/.vite-microsite-test');
const WEBHOOK_SERVER_SOURCE_PATH = resolve(ROOT_DIR, 'scripts/with-webhook-test-server.mjs');
const MICROSITE_PAGE_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/+page.svelte');
const JOIN_PAGE_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/join/+page.svelte');
const ASSETS_PAGE_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/assets/+page.svelte');
const UPDATES_PAGE_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/updates/+page.svelte');
const ARCHIVE_VIEW_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/groups/GroupNewsArchiveView.svelte'
);
const LIGHTBOX_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/microsites/MicrositeGalleryLightbox.svelte'
);
const BLOCK_EDITOR_SOURCE_PATH = resolve(
	ROOT_DIR,
	'src/lib/components/groups/GroupSiteBlockEditor.svelte'
);

const SVG_DATA_COVER =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0f3d56"/><stop offset="100%" stop-color="#1d6f72"/></linearGradient></defs><rect width="1200" height="600" fill="url(#g)"/></svg>'
	);

const SVG_DATA_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="24" fill="#d7f205"/><circle cx="64" cy="64" r="34" fill="#0b2533"/></svg>'
	);

const LONG_UNBROKEN_URL =
	'https://evansvillebicycleclub.example.org/membership/registration/2026-spring-century-and-weekly-peloton-schedule-information';
const LONG_UNBROKEN_FOOTER_URL =
	'https://evansvillebicycleclub.example.org/membership/registration/springcenturyandweeklypelotonschedulewaiverpacketguidelinesoverview';
const LONG_EMAIL =
	'membership-and-new-rider-welcome-coordinator@southerntierbicycleclub-binghamton.example.org';
const LONG_PLAIN_TEXT_URL_INSTRUCTION =
	'Register online at https://southerntierbicycleclub.example.org/join/new-rider-orientation-packet-and-waiver-form before your first ride.';
const EIGHTY_CHAR_BUTTON_LABEL =
	'Register for the Saturday morning beginner no-drop group ride and waiver check';

/**
 * @param {Record<string, any>} [options]
 */
function buildMicrositeFixture({
	slug = 'reston-bike-club',
	name = 'Reston Bike Club',
	heroStyle = 'immersive',
	withMedia = true,
	buttonLabel = '',
	buttonUrl = '',
	isSubpage = false,
	isTbag = false,
	isAdvocacy = false,
	includeContactBlock = false,
	advocacyPageSlug = '',
	footerBlurb = undefined,
	siteTitleOverride = '',
	photoBucket = null,
	assetBuckets = [],
	trust = undefined
} = {}) {
	const group = {
		id: `group-${slug}`,
		slug: isAdvocacy ? '3-feet-please' : slug,
		microsite_slug: slug,
		name: isAdvocacy ? '3 Feet Please' : isTbag ? 'Tempe Bicycle Action Group' : name,
		city: isTbag ? 'Tempe' : 'Reston',
		state_region: isTbag ? 'AZ' : 'VA',
		latitude: 38.9586,
		longitude: -77.357,
		cover_photo_url: withMedia ? SVG_DATA_COVER : '',
		logo_url: withMedia ? SVG_DATA_LOGO : '',
		activity_frequency: 'Weekly no-drop road and gravel rides',
		specific_meeting_point_address:
			'11900 Market Street Plaza North Pavilion, Reston Town Center, VA 20190',
		audience_focus: 'Beginners, commuters, and experienced road cyclists',
		how_to_join_instructions: LONG_PLAIN_TEXT_URL_INSTRUCTION,
		typical_activity_day_time: 'Tuesdays 6:00 PM & Saturdays 8:00 AM',
		primary_discipline: 'Road & Gravel',
		typical_skill_level: 'All paces welcome (A/B/C groups)',
		zip_code: '20190',
		website_url: LONG_UNBROKEN_URL,
		public_contact_email: LONG_EMAIL,
		public_phone_number: '703-555-0199',
		social_links: {
			instagram: 'https://www.instagram.com/tempebicycleactiongroup/',
			facebook: 'https://www.facebook.com/southerntierbicycleclubbinghamtonny/'
		},
		preferred_contact_method_instructions:
			'Send questions via https://restonbikeclub.example.org/contact/weekly-ride-leaders-directory or email us.'
	};

	const baseConfig = isAdvocacy
		? buildThreeFeetPleaseSite({ group })
		: mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
				site_title: group.name,
				site_tagline:
					'Friendly rides, safer streets, and welcoming miles for every rider in our community.',
				home_intro:
					'We host weekly rides across northern Virginia with clear route sheets and ride leaders at every pace.',
				new_rider_note: 'Bring a helmet, water bottle, and front/rear lights.',
				hero_style: heroStyle,
				site_variant: isTbag ? 'tbag' : 'standard'
			});

	const heroBlock = createGroupSiteBlock('hero', {
		overrides: {
			eyebrow: isAdvocacy ? 'Safe passing saves lives' : 'Welcome',
			title: isSubpage ? 'Routes & Weekly Schedule' : group.name,
			button_label: buttonLabel,
			button_url: buttonUrl || (buttonLabel ? '/join' : '')
		}
	});
	const storyBlock = createGroupSiteBlock('story');
	const blocks = includeContactBlock
		? [heroBlock, storyBlock, createGroupSiteBlock('contact')]
		: [heroBlock, storyBlock];

	const matchedAdvocacyPage =
		isAdvocacy && advocacyPageSlug
			? (baseConfig.site_pages || []).find((p) => p.slug === advocacyPageSlug) || null
			: null;

	const currentPage = matchedAdvocacyPage
		? matchedAdvocacyPage
		: isSubpage
			? {
					id: 'routes',
					title: 'Routes & Weekly Schedule',
					slug: 'routes',
					description: 'Explore weekly start locations, pace expectations, and seasonal routes.',
					is_home: false,
					blocks
				}
			: {
					id: 'home',
					title: 'Home',
					slug: '',
					description: baseConfig.site_tagline,
					is_home: true,
					blocks
				};

	const siteConfig = {
		...baseConfig,
		...(siteTitleOverride ? { site_title: siteTitleOverride } : {}),
		...(footerBlurb !== undefined ? { footer_blurb: footerBlurb } : {}),
		hero_style: heroStyle,
		site_variant: isTbag ? 'tbag' : baseConfig.site_variant,
		page_blocks: currentPage.blocks,
		site_pages: matchedAdvocacyPage
			? baseConfig.site_pages
			: isSubpage
				? [baseConfig.site_pages[0], currentPage]
				: [currentPage]
	};

	return {
		site: {
			group,
			siteConfig,
			basePath: `/${slug}`,
			announcementIsActive: false,
			taxonomy: {
				audiences: ['All riders welcome'],
				disciplines: ['Road'],
				skills: ['All levels']
			},
			rides: [],
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket,
			assetBuckets,
			trust,
			contactLinks: [],
			storyParagraphs: [
				baseConfig.home_intro ||
					'We host weekly rides across our region with clear route sheets and welcoming ride leaders.'
			],
			actions: buttonLabel
				? []
				: [
						{ label: 'Explore the club', href: `/${slug}/join`, external: false },
						{ label: 'Visit website', href: LONG_UNBROKEN_URL, external: true }
					]
		},
		currentPage
	};
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

async function launchChromiumOrSkip(t) {
	return launchChromiumWithSystemFallbackOrSkip(t);
}

/**
 * @param {any} t
 */
async function launchChromiumWithSystemFallbackOrSkip(t) {
	if (sharedBrowser?.isConnected()) {
		return sharedBrowser;
	}
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		sharedBrowser = await chromium.launch({
			headless: true,
			args: launchArgs
		});
		return sharedBrowser;
	} catch (error) {
		if (!process.env.CI) {
			const candidates = [
				'/usr/bin/google-chrome',
				'/usr/bin/google-chrome-stable',
				'/usr/bin/chromium',
				'/usr/bin/chromium-browser'
			];
			const executablePath = candidates.find((candidate) => existsSync(candidate));
			if (executablePath) {
				sharedBrowser = await chromium.launch({
					headless: true,
					executablePath,
					args: launchArgs
				});
				return sharedBrowser;
			}
		}
		const message = error instanceof Error ? error.message : String(error ?? '');
		if (process.env.CI || !message.includes("Executable doesn't exist")) {
			throw error;
		}
		t.skip(
			'Playwright chromium-headless-shell is not installed; run `npx playwright install chromium --only-shell` before `npm test`'
		);
		return null;
	}
}

let sharedHarness = null;

before(async () => {
	const virtualModules = {
		// The standalone Vite harness has no SvelteKit runtime, so stub the page store.
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				}
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
		`,
		'virtual:microsite-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MicrositePage from '/src/routes/[siteSlug]/+page.svelte';
			mount(MicrositePage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:subpage-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import Subpage from '/src/routes/[siteSlug]/[pageSlug]/+page.svelte';
			mount(Subpage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:join-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import JoinPage from '/src/routes/[siteSlug]/join/+page.svelte';
			mount(JoinPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:assets-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import AssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
			mount(AssetsPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:updates-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import UpdatesPage from '/src/routes/[siteSlug]/updates/+page.svelte';
			mount(UpdatesPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:gallery-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GalleryPage from '/src/routes/[siteSlug]/gallery/+page.svelte';
			mount(GalleryPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:shell-subpage-harness': `
			import { createRawSnippet, mount, unmount } from 'svelte';
			import '/src/app.css';
			import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
			import MicrositePage from '/src/routes/[siteSlug]/+page.svelte';
			import Subpage from '/src/routes/[siteSlug]/[pageSlug]/+page.svelte';
			import JoinPage from '/src/routes/[siteSlug]/join/+page.svelte';
			import AssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
			import GalleryPage from '/src/routes/[siteSlug]/gallery/+page.svelte';
			import UpdatesPage from '/src/routes/[siteSlug]/updates/+page.svelte';
			const fixture = window.__FIXTURE_DATA;
			const LeafComponent =
				fixture.__shellRoute === 'updates'
					? UpdatesPage
					: fixture.__shellRoute === 'gallery'
						? GalleryPage
						: fixture.__shellRoute === 'assets'
							? AssetsPage
							: fixture.__shellRoute === 'join'
								? JoinPage
								: fixture.__shellRoute === 'home'
									? MicrositePage
									: Subpage;
			const children = createRawSnippet(() => ({
				render: () => '<div data-microsite-leaf></div>',
				setup(target) {
					const leaf = mount(LeafComponent, {
						target,
						props: { data: fixture }
					});
					return () => unmount(leaf);
				}
			}));
			const shellInstance = mount(MicrositeLayout, {
				target: document.getElementById('app'),
				props: { data: fixture, children }
			});
			window.__UNMOUNT_MICROSITE_SHELL = () => unmount(shellInstance);
			window.__TEST_READY = true;
		`,
		'virtual:editor-harness': `
			import { mount, unmount } from 'svelte';
			import '/src/app.css';
			import EditorHarness from '/src/lib/components/groups/GroupSiteBlockEditor.svelte';
			const initial = window.__FIXTURE_DATA;
			let currentInstance = null;
			function remount(heroStyle) {
				const target = document.getElementById('app');
				if (currentInstance) {
					unmount(currentInstance);
					currentInstance = null;
				}
				target.innerHTML = '';
				currentInstance = mount(EditorHarness, {
					target,
					props: {
						blocks: initial.blocks,
						config: { ...initial.config, hero_style: heroStyle },
						group: initial.group,
						page: initial.page
					}
				});
			}
			remount(initial.config.hero_style || 'immersive');
			document.getElementById('set-style-immersive').onclick = () => remount('immersive');
			document.getElementById('set-style-bold').onclick = () => remount('bold');
			document.getElementById('set-style-orbit').onclick = () => remount('orbit');
			window.__TEST_READY = true;
		`
	};

	const fixtures = new Map();
	const shellRoutes = new Map();
	let nextFixtureId = 1;
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};
	const registerShellRoute = (pathname, payload) => {
		const normalized = pathname === '/' ? '/' : pathname.replace(/\/+$/, '');
		shellRoutes.set(normalized, payload);
	};

	/** @type {import('vite').ViteDevServer | null} */
	let activeVite = null;

	const server = http.createServer(async (req, res) => {
		try {
			if (!activeVite) {
				res.statusCode = 503;
				res.end('Vite not ready');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const normalizedPath = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '');
			if (normalizedPath === '/ride/widget/frame') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end('<!doctype html><html lang="en"><body>Ride widget stub</body></html>');
				return;
			}
			if (shellRoutes.has(normalizedPath)) {
				const fixtureData = shellRoutes.get(normalizedPath) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:shell-subpage-harness"></script>
</body>
</html>`;
				const html = await activeVite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			if (url.pathname.startsWith('/__test/')) {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				let rawHtml = '';

				const routeEntryMap = {
					'/__test/microsite': 'virtual:microsite-harness',
					'/__test/subpage': 'virtual:subpage-harness',
					'/__test/join': 'virtual:join-harness',
					'/__test/assets': 'virtual:assets-harness',
					'/__test/updates': 'virtual:updates-harness',
					'/__test/gallery': 'virtual:gallery-harness'
				};

				if (url.pathname in routeEntryMap) {
					const entry = routeEntryMap[url.pathname];
					const isTbagShell = fixtureData?.site?.siteConfig?.site_variant === 'tbag';
					const isAdvocacyShell = fixtureData?.site?.group?.slug === '3-feet-please';
					const shellClasses = [
						'microsite-shell',
						isTbagShell ? 'site-tbag' : '',
						isAdvocacyShell ? 'site-advocacy' : ''
					]
						.filter(Boolean)
						.join(' ');
					const themeAttr = String(fixtureData?.site?.theme?.dataTheme || '3fp').replace(
						/"/g,
						'&quot;'
					);
					const styleAttr = String(fixtureData?.site?.theme?.style || '').replace(/"/g, '&quot;');
					rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<style>
		.microsite-shell .microsite-page > section:not([data-site-block-type='hero']),
		.microsite-shell .microsite-page > footer {
			content-visibility: auto;
			contain-intrinsic-size: auto 520px;
		}
	</style>
</head>
<body style="margin:0">
	<div class="${shellClasses}" data-theme="${themeAttr}" data-color-mode="light" style="${styleAttr}" id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__${entry}"></script>
</body>
</html>`;
				} else if (url.pathname === '/__test/shell-subpage') {
					rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:shell-subpage-harness"></script>
</body>
</html>`;
				} else if (url.pathname === '/__test/editor') {
					rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="app-shell">
		<main style="padding:1rem">
			<div id="editor-controls" style="margin-bottom:0.5rem;display:flex;gap:0.5rem">
				<button type="button" id="set-style-immersive">Style: immersive</button>
				<button type="button" id="set-style-bold">Style: bold</button>
				<button type="button" id="set-style-orbit">Style: orbit</button>
			</div>
			<div id="app"></div>
		</main>
	</div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:editor-harness"></script>
</body>
</html>`;
				}

				const html = await activeVite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			activeVite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(/** @type {any} */ (err)?.stack || err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: MICROSITE_VITE_CACHE_DIR,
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
				'src/routes/[siteSlug]/+layout.svelte',
				'src/routes/[siteSlug]/+page.svelte',
				'src/routes/[siteSlug]/[pageSlug]/+page.svelte',
				'src/routes/[siteSlug]/join/+page.svelte',
				'src/routes/[siteSlug]/assets/+page.svelte',
				'src/routes/[siteSlug]/updates/+page.svelte',
				'src/routes/[siteSlug]/gallery/+page.svelte',
				'src/lib/components/groups/GroupSiteBlockEditor.svelte'
			]
		},
		plugins: [
			{
				name: 'microsite-test-virtual-entries',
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
		server: { middlewareMode: true, hmr: false, ws: { server }, watch: null }
	});
	activeVite = vite;
	await vite.waitForRequestsIdle?.();

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		registerShellRoute,
		async close() {
			await vite.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(resolveClose));
		}
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('microsite page removes dead hero CSS selectors and preserves key mobile/wrap contracts', () => {
	const pageSource = readFileSync(MICROSITE_PAGE_SOURCE_PATH, 'utf8');
	const editorSource = readFileSync(BLOCK_EDITOR_SOURCE_PATH, 'utf8');
	const webhookServerSource = readFileSync(WEBHOOK_SERVER_SOURCE_PATH, 'utf8');

	const defaultViteCacheDir = resolve(ROOT_DIR, 'node_modules/.vite');
	const nodeModulesPrefix = `${resolve(ROOT_DIR, 'node_modules')}${sep}`;
	const micrositeCacheDir = resolve(sharedHarness.vite.config.cacheDir);
	const webhookCacheMatch = webhookServerSource.match(
		/WEBHOOK_VITE_CACHE_DIR\s*=\s*resolve\(\s*import\.meta\.dirname,\s*['"]([^'"]+)['"]\s*\)/
	);
	if (!webhookCacheMatch?.[1]) {
		assert.fail(
			'Expected scripts/with-webhook-test-server.mjs to resolve WEBHOOK_VITE_CACHE_DIR from import.meta.dirname'
		);
	}
	assert.match(
		webhookServerSource,
		/createServer\(\{[\s\S]*?cacheDir:\s*WEBHOOK_VITE_CACHE_DIR/,
		'Expected scripts/with-webhook-test-server.mjs to pass WEBHOOK_VITE_CACHE_DIR to createServer'
	);
	const webhookCacheDir = resolve(dirname(WEBHOOK_SERVER_SOURCE_PATH), webhookCacheMatch[1]);

	assert.equal(micrositeCacheDir, MICROSITE_VITE_CACHE_DIR);
	assert.notEqual(micrositeCacheDir, defaultViteCacheDir);
	assert.notEqual(webhookCacheDir, defaultViteCacheDir);
	assert.notEqual(micrositeCacheDir, webhookCacheDir);
	assert.equal(micrositeCacheDir.startsWith(nodeModulesPrefix), true);
	assert.equal(webhookCacheDir.startsWith(nodeModulesPrefix), true);

	for (const removedSelector of ['.hero-section', '.hero-bold', '.hero-orbit', '.hero-immersive']) {
		assert.equal(
			pageSource.includes(`${removedSelector} {`),
			false,
			`Expected unused selector ${removedSelector} to be deleted from +page.svelte`
		);
	}

	assert.match(pageSource, /grid[\s\S]{0,60}min-h-72[\s\S]{0,80}md:min-h-80/);
	assert.match(
		pageSource,
		/site-advocacy-hero-content relative z-10 flex h-full min-w-0 flex-col justify-end/
	);
	assert.equal(pageSource.includes('site-advocacy-hero-content absolute inset-0'), false);
	assert.match(pageSource, /max-md:whitespace-normal/);
	assert.match(
		pageSource,
		/\.about-facts-grid\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/
	);
	assert.match(
		pageSource,
		/\.about-facts-grid--tbag\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/
	);
	assert.match(pageSource, /\.about-fact\s*\{[\s\S]*?min-width:\s*0/);
	assert.match(pageSource, /\.about-fact-value\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);
	assert.match(pageSource, /\.about-fact-link\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);

	// Editor preview must react to device === 'phone' and avoid .app-shell [class*='orb'] / [class*='glow'] hiding
	assert.match(editorSource, /device === 'phone'/);
	assert.equal(/class="[^"]*(?:orb|glow)[^"]*"/i.test(editorSource), false);

	// Contact link formatting, wrapping, 16px search inputs, and 2.75rem mobile controls
	const joinSource = readFileSync(JOIN_PAGE_SOURCE_PATH, 'utf8');
	const assetsSource = readFileSync(ASSETS_PAGE_SOURCE_PATH, 'utf8');
	const updatesSource = readFileSync(UPDATES_PAGE_SOURCE_PATH, 'utf8');
	const archiveViewSource = readFileSync(ARCHIVE_VIEW_SOURCE_PATH, 'utf8');
	const lightboxSource = readFileSync(LIGHTBOX_SOURCE_PATH, 'utf8');

	assert.match(joinSource, /formatContactValue[\s\S]*from '#lib\/groups\/contactLinks'/);
	assert.match(pageSource, /formatContactValue[\s\S]*from '#lib\/groups\/contactLinks'/);
	assert.match(joinSource, /\.join-link-meta\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);
	assert.match(pageSource, /\.contact-link-value\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);
	assert.match(assetsSource, /search-input[^"]*text-base/);
	assert.match(updatesSource, /class="input min-h-11 w-full"/);
	assert.match(updatesSource, /<GroupNewsArchiveView[\s\S]*?variant="microsite"/);
	assert.match(archiveViewSource, /pointer-events-none/);
	assert.match(lightboxSource, /\.lightbox-close\s*\{[\s\S]*?min-height:\s*2\.75rem/);
	assert.match(lightboxSource, /\.lightbox-nav\s*\{[\s\S]*?min-height:\s*2\.75rem/);
});

test('SSR renders hero variants, AutoLinkText plain-text URLs in facts, fallbacks, and editor preview', async () => {
	const { render } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { formatContactValue } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/groups/contactLinks.js'
	);
	const { default: MicrositePage } = await sharedHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/+page.svelte'
	);
	const { default: BlockEditor } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/components/groups/GroupSiteBlockEditor.svelte'
	);

	assert.equal(
		formatContactValue('https://www.southerntierbicycleclub.org/'),
		'southerntierbicycleclub.org'
	);
	assert.equal(
		formatContactValue('http://instagram.com/tempebicycleactiongroup/'),
		'instagram.com/tempebicycleactiongroup'
	);
	assert.equal(formatContactValue(`mailto:${LONG_EMAIL}`), LONG_EMAIL);
	assert.equal(formatContactValue('tel:703-555-0199'), '703-555-0199');
	assert.equal(formatContactValue(null), '');

	const expectedCoverFallbacks = {
		immersive: /from-primary-500\/30/,
		bold: /from-secondary-500\/30/,
		orbit: /from-primary-500\/25/
	};

	for (const heroStyle of ['immersive', 'bold', 'orbit']) {
		const data = buildMicrositeFixture({
			heroStyle,
			buttonLabel: EIGHTY_CHAR_BUTTON_LABEL
		});
		const rendered = render(MicrositePage, { props: { data } });
		assert.match(rendered.body, /Reston Bike Club/);
		assert.match(rendered.body, /<picture\b/);
		assert.ok(rendered.body.includes('Reston, VA'), `Expected location badge for ${heroStyle}`);
		assert.ok(rendered.body.includes(EIGHTY_CHAR_BUTTON_LABEL));
		assert.ok(
			rendered.body.includes(
				'href="https://southerntierbicycleclub.example.org/join/new-rider-orientation-packet-and-waiver-form"'
			),
			`Expected plain-text URL in How to join fact to render as AutoLinkText anchor for ${heroStyle}`
		);
		assert.ok(rendered.body.includes(`href="mailto:${LONG_EMAIL}"`));

		// Gradient and logo fallbacks when cover_photo_url and logo_url are absent
		const fallbackRendered = render(MicrositePage, {
			props: { data: buildMicrositeFixture({ heroStyle, withMedia: false }) }
		});
		assert.doesNotMatch(fallbackRendered.body, /<picture\b/);
		assert.match(fallbackRendered.body, expectedCoverFallbacks[heroStyle]);
		assert.match(fallbackRendered.body, /bg-primary-500 text-primary-contrast-500/);
		assert.match(fallbackRendered.body, />R<\/span>/);

		// Advocacy hero variants suppress location badge and preserve kicker contract
		const advocacyRendered = render(MicrositePage, {
			props: { data: buildMicrositeFixture({ heroStyle, isAdvocacy: true }) }
		});
		assert.match(advocacyRendered.body, /3 Feet Please/);
		assert.equal(
			advocacyRendered.body.includes('Reston, VA'),
			false,
			`Expected advocacy hero to suppress location badge for ${heroStyle}`
		);
		if (heroStyle === 'orbit') {
			assert.equal(advocacyRendered.body.includes('site-advocacy-hero-kicker'), false);
		} else {
			assert.match(
				advocacyRendered.body,
				/class="site-advocacy-hero-kicker(?:\s[^"]*)?"[^>]*>Safe passing saves lives<\/div>/
			);
		}
	}

	// Gradient cover and monogram logo fallback when cover_photo_url and logo_url are absent
	const fallbackRendered = render(MicrositePage, {
		props: { data: buildMicrositeFixture({ heroStyle: 'immersive', withMedia: false }) }
	});
	assert.match(fallbackRendered.body, /from-primary-500\/30/);
	assert.match(fallbackRendered.body, /bg-primary-500 text-primary-contrast-500/);
	assert.match(fallbackRendered.body, />R<\/span>/);

	// Linked, unlinked, and unnamed sponsor_items SSR output
	const sponsorsBase = buildMicrositeFixture({ heroStyle: 'immersive' });
	const sponsorsBlock = createGroupSiteBlock('sponsors', {
		overrides: { title: 'Community Partners', body: 'Local shops supporting safe rides.' }
	});
	const sponsorsPage = {
		...sponsorsBase.currentPage,
		blocks: [...sponsorsBase.currentPage.blocks, sponsorsBlock]
	};
	const sponsorsRendered = render(MicrositePage, {
		props: {
			data: {
				site: {
					...sponsorsBase.site,
					siteConfig: {
						...sponsorsBase.site.siteConfig,
						page_blocks: sponsorsPage.blocks,
						site_pages: [sponsorsPage],
						sponsor_items: [
							{
								name: 'Desert Cyclery',
								text: 'Neutral support and repairs',
								logo: SVG_DATA_LOGO,
								url: 'https://desertcyclery.example.org'
							},
							{
								name: '',
								text: 'Unnamed linked supporter',
								logo: SVG_DATA_LOGO,
								url: 'https://unnamed-linked.example.org'
							},
							{
								name: 'Neighborhood Coffee',
								text: 'Post-ride espresso',
								logo: '',
								url: ''
							},
							{
								name: '',
								text: 'Anonymous community donor',
								logo: '',
								url: ''
							}
						]
					}
				},
				currentPage: sponsorsPage
			}
		}
	});
	assert.match(
		sponsorsRendered.body,
		/<a[^>]*href="https:\/\/desertcyclery\.example\.org"[^>]*class="sponsor-item-link(?:\s[^"]*)?"[\s\S]*?class="sponsor-logo-frame logo-bg-auto(?:\s[^"]*)?"[\s\S]*?alt="Desert Cyclery logo"[\s\S]*?<h3[^>]*class="sponsor-name(?:\s[^"]*)?"[^>]*>Desert Cyclery<\/h3>[\s\S]*?<p[^>]*class="sponsor-text(?:\s[^"]*)?"[^>]*>Neutral support and repairs<\/p>[\s\S]*?sponsor-arrow[\s\S]*?<\/a>/
	);
	assert.match(
		sponsorsRendered.body,
		/<a[^>]*href="https:\/\/unnamed-linked\.example\.org"[^>]*class="sponsor-item-link(?:\s[^"]*)?"[\s\S]*?alt="Sponsor logo"[\s\S]*?<h3[^>]*class="sponsor-name(?:\s[^"]*)?"[^>]*>https:\/\/unnamed-linked\.example\.org<\/h3>[\s\S]*?sponsor-arrow[\s\S]*?<\/a>/
	);
	const unlinkedNamedMatch = sponsorsRendered.body.match(
		/<div[^>]*class="sponsor-item(?:\s[^"]*)?"[^>]*>[\s\S]*?Neighborhood Coffee[\s\S]*?<\/div>\s*(?:<!--[\s\S]*?-->\s*)*<\/div>/
	);
	assert.ok(unlinkedNamedMatch, 'Expected unlinked named sponsor card to render as .sponsor-item');
	assert.equal(unlinkedNamedMatch[0].includes('sponsor-arrow'), false);
	const unlinkedUnnamedMatch = sponsorsRendered.body.match(
		/<div[^>]*class="sponsor-item(?:\s[^"]*)?"[^>]*>[\s\S]*?<h3[^>]*class="sponsor-name(?:\s[^"]*)?"[^>]*>Sponsor<\/h3>[\s\S]*?Anonymous community donor[\s\S]*?<\/div>\s*(?:<!--[\s\S]*?-->\s*)*<\/div>/
	);
	assert.ok(
		unlinkedUnnamedMatch,
		'Expected unlinked unnamed sponsor card to fall back to "Sponsor"'
	);
	assert.equal(unlinkedUnnamedMatch[0].includes('sponsor-arrow'), false);

	// TBAG keeps compact grid modifier class
	const tbagRendered = render(MicrositePage, {
		props: { data: buildMicrositeFixture({ heroStyle: 'bold', isTbag: true }) }
	});
	assert.match(tbagRendered.body, /about-facts-grid--tbag/);

	// Block editor mirrors hero_style, configured button_label, and group facts
	const fixture = buildMicrositeFixture({
		heroStyle: 'orbit',
		buttonLabel: EIGHTY_CHAR_BUTTON_LABEL
	});
	const editorRendered = render(BlockEditor, {
		props: {
			blocks: fixture.currentPage.blocks,
			config: fixture.site.siteConfig,
			group: fixture.site.group,
			page: fixture.currentPage
		}
	});
	assert.match(editorRendered.body, /data-preview-hero-style="orbit"/);
	assert.ok(editorRendered.body.includes(EIGHTY_CHAR_BUTTON_LABEL));
	assert.ok(editorRendered.body.includes(LONG_EMAIL));
});

test('Playwright 375x667 verifies mobile heroes, unclipped About facts, breakpoints, and Website Studio phone preview', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	try {
		const page = await context.newPage();
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) {
				sawOutdatedOptimizeDep = true;
			}
		});

		const gotoReady = async (url) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => window.__TEST_READY === true, null, {
					timeout: 30_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await page.waitForFunction(() => window.__TEST_READY === true, null, {
				timeout: 30_000
			});
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		// 1. Verify immersive, bold, and orbit heroes + About facts at 375x667
		for (const heroStyle of ['immersive', 'bold', 'orbit']) {
			const id = sharedHarness.registerFixture(
				buildMicrositeFixture({
					heroStyle,
					buttonLabel: EIGHTY_CHAR_BUTTON_LABEL
				})
			);
			await page.setViewportSize({ width: 375, height: 667 });
			await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${id}`);

			const metrics = await page.evaluate(() => {
				const heroSection = document.querySelector('[data-site-block-type="hero"]');
				const heroCard = heroSection?.firstElementChild;
				const h1 = heroSection?.querySelector('h1');
				const cta = heroSection?.querySelector('a');
				const aboutSection = document.querySelector('.about-section');
				aboutSection?.scrollIntoView({ block: 'start' });
				const factsGrid = document.querySelector('.about-facts-grid');
				const factItems = [...document.querySelectorAll('.about-fact')];
				const inlineAutoLink = document.querySelector('.about-fact-value a');
				if (!heroCard || !h1 || !cta || !aboutSection || !factsGrid) {
					throw new Error('Missing expected microsite hero or about DOM elements');
				}

				const heroRect = heroCard.getBoundingClientRect();
				const h1Rect = h1.getBoundingClientRect();
				const ctaRect = cta.getBoundingClientRect();
				const aboutRect = aboutSection.getBoundingClientRect();
				const gridStyle = getComputedStyle(factsGrid);
				const columnCount = gridStyle.gridTemplateColumns.trim().split(/\s+/).length;

				const overflowingFacts = factItems
					.map((el) => {
						const rect = el.getBoundingClientRect();
						const childRects = [...el.querySelectorAll('*')].map((child) =>
							child.getBoundingClientRect()
						);
						const maxChildRight = Math.max(rect.right, ...childRects.map((r) => r.right));
						return {
							label: el.querySelector('.about-fact-label')?.textContent?.trim(),
							right: maxChildRight,
							scrollWidth: el.scrollWidth,
							clientWidth: el.clientWidth
						};
					})
					.filter(
						(item) => item.right > aboutRect.right + 0.5 || item.scrollWidth > item.clientWidth + 1
					);

				return {
					scrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					heroHeight: heroRect.height,
					h1Height: h1Rect.height,
					h1Width: h1Rect.width,
					h1InsideHero:
						h1Rect.top >= heroRect.top - 1 &&
						h1Rect.bottom <= heroRect.bottom + 1 &&
						h1Rect.right <= heroRect.right + 1,
					ctaHeight: ctaRect.height,
					ctaInsideHero:
						ctaRect.top >= heroRect.top - 1 &&
						ctaRect.bottom <= heroRect.bottom + 1 &&
						ctaRect.left >= heroRect.left - 1 &&
						ctaRect.right <= heroRect.right + 1,
					columnCount,
					factCount: factItems.length,
					overflowingFacts,
					hasInlineAutoLink: Boolean(inlineAutoLink)
				};
			});

			assert.ok(
				metrics.heroHeight >= (heroStyle === 'immersive' ? 288 : 240),
				`Expected non-collapsed ${heroStyle} hero height at 375x667, got ${metrics.heroHeight}px`
			);
			assert.ok(
				metrics.h1Height > 20 && metrics.h1Width > 100,
				`Expected visible h1 in ${heroStyle}`
			);
			assert.equal(metrics.h1InsideHero, true, `Expected h1 inside ${heroStyle} hero bounds`);
			assert.ok(metrics.ctaHeight >= 32, `Expected visible CTA button in ${heroStyle}`);
			assert.equal(
				metrics.ctaInsideHero,
				true,
				`Expected 80-char CTA inside ${heroStyle} hero bounds`
			);
			assert.equal(metrics.columnCount, 1, 'Expected single-column About facts below 640px');
			assert.ok(metrics.factCount >= 10, 'Expected full set of group quick facts');
			assert.deepEqual(metrics.overflowingFacts, [], 'Expected zero clipped or overflowing facts');
			assert.equal(
				metrics.hasInlineAutoLink,
				true,
				'Expected AutoLinkText anchor inside fact value'
			);
			assert.ok(
				metrics.scrollWidth <= metrics.viewportWidth,
				`Expected no horizontal scrollbar (${metrics.scrollWidth} <= ${metrics.viewportWidth})`
			);
		}

		// 2. Verify narrowest 320px viewport, 640px 2-column breakpoint, and 768px 4-column breakpoint
		const responsiveId = sharedHarness.registerFixture(
			buildMicrositeFixture({
				heroStyle: 'immersive',
				withMedia: false,
				buttonLabel: EIGHTY_CHAR_BUTTON_LABEL
			})
		);
		await page.setViewportSize({ width: 320, height: 667 });
		await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${responsiveId}`);
		const narrow320 = await page.evaluate(() => {
			const heroCard = document.querySelector('[data-site-block-type="hero"]')?.firstElementChild;
			const aboutSection = document.querySelector('.about-section');
			const factsGrid = document.querySelector('.about-facts-grid');
			if (!heroCard || !aboutSection || !factsGrid) {
				throw new Error('Missing expected microsite elements at 320px');
			}
			const heroRect = heroCard.getBoundingClientRect();
			aboutSection.scrollIntoView({ block: 'start' });
			const aboutRect = aboutSection.getBoundingClientRect();
			const cols = getComputedStyle(factsGrid).gridTemplateColumns.trim().split(/\s+/).length;
			const maxFactRight = Math.max(
				...[...document.querySelectorAll('.about-fact *')].map(
					(el) => el.getBoundingClientRect().right
				)
			);
			return {
				heroHeight: heroRect.height,
				cols,
				maxFactRight,
				aboutRight: aboutRect.right,
				scrollWidth: document.documentElement.scrollWidth
			};
		});
		assert.ok(narrow320.heroHeight >= 288);
		assert.equal(narrow320.cols, 1);
		assert.ok(narrow320.maxFactRight <= narrow320.aboutRight + 0.5);
		assert.ok(narrow320.scrollWidth <= 320);

		await page.setViewportSize({ width: 640, height: 800 });
		const colsAt640 = await page.evaluate(() => {
			const grid = document.querySelector('.about-facts-grid');
			if (!grid) throw new Error('Missing .about-facts-grid');
			return getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
		});
		assert.equal(colsAt640, 2, 'Expected 2-column About facts at 640px');

		await page.setViewportSize({ width: 768, height: 900 });
		const colsAt768 = await page.evaluate(() => {
			const grid = document.querySelector('.about-facts-grid');
			if (!grid) throw new Error('Missing .about-facts-grid');
			return getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
		});
		assert.equal(colsAt768, 4, 'Expected 4-column About facts at 768px');

		// 3. Verify custom subpage forwarding, TBAG 2-column mobile grid, and 3-feet-please hero override
		await page.setViewportSize({ width: 375, height: 667 });
		const subpageId = sharedHarness.registerFixture(
			buildMicrositeFixture({ heroStyle: 'immersive', isSubpage: true })
		);
		await gotoReady(`${sharedHarness.origin}/__test/subpage?id=${subpageId}`);
		const subpageHero = await page.evaluate(() => {
			const hero = document.querySelector('[data-site-block-type="hero"] > .card');
			const h1 = hero?.querySelector('h1');
			return {
				height: hero?.getBoundingClientRect().height || 0,
				title: h1?.textContent?.trim() || ''
			};
		});
		assert.ok(subpageHero.height >= 288);
		assert.equal(subpageHero.title, 'Routes & Weekly Schedule');

		const tbagId = sharedHarness.registerFixture(
			buildMicrositeFixture({ heroStyle: 'bold', isTbag: true })
		);
		await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${tbagId}`);
		const tbagCols = await page.evaluate(() => {
			const grid = document.querySelector('.about-facts-grid--tbag');
			if (!grid) throw new Error('Missing .about-facts-grid--tbag');
			return getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
		});
		assert.equal(tbagCols, 2, 'Expected TBAG mobile facts grid to keep 2 compact columns');

		const advocacyId = sharedHarness.registerFixture(
			buildMicrositeFixture({ heroStyle: 'immersive', isAdvocacy: true })
		);
		await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${advocacyId}`);
		const advocacyHeroHeight = await page.evaluate(() => {
			const card = document.querySelector(
				'.site-advocacy-home [data-site-block-type="hero"] > .card'
			);
			if (!card) throw new Error('Missing advocacy hero card');
			return card.getBoundingClientRect().height;
		});
		assert.ok(
			advocacyHeroHeight >= 550,
			`Expected 3 Feet Please advocacy hero min-height override to remain intact, got ${advocacyHeroHeight}px`
		);

		// 4. Verify Website Studio phone preview inside a 1280x900 desktop browser window
		await page.setViewportSize({ width: 1280, height: 900 });
		const editorFixture = buildMicrositeFixture({
			heroStyle: 'immersive',
			buttonLabel: EIGHTY_CHAR_BUTTON_LABEL
		});
		const editorId = sharedHarness.registerFixture({
			blocks: editorFixture.currentPage.blocks,
			config: editorFixture.site.siteConfig,
			group: editorFixture.site.group,
			page: editorFixture.currentPage
		});
		await gotoReady(`${sharedHarness.origin}/__test/editor?id=${editorId}`);

		for (const style of ['immersive', 'bold', 'orbit']) {
			await page.click(`#set-style-${style}`);
			await page.click('button[aria-label="Phone preview"]');
			await page.waitForFunction(
				() => {
					const root = document.querySelector('.site-preview-root');
					return (
						root &&
						root.getAttribute('aria-label') === 'phone page preview' &&
						root.getBoundingClientRect().width <= 385
					);
				},
				null,
				{ timeout: 5_000 }
			);

			const previewMetrics = await page.evaluate(() => {
				const root = document.querySelector('.site-preview-root');
				if (!root) throw new Error('Missing .site-preview-root');
				const hero = root.querySelector('[data-preview-hero-style]');
				const heroHeading = hero?.querySelector('h2');
				const heroButton = hero?.querySelector('.btn');
				const factsGrid = root.querySelector('[data-preview-facts-grid]');
				if (!hero || !heroHeading || !heroButton || !factsGrid) {
					throw new Error('Missing expected preview elements');
				}
				const rootRect = root.getBoundingClientRect();
				const heroRect = hero.getBoundingClientRect();
				const btnRect = heroButton.getBoundingClientRect();
				const factRight = Math.max(
					...[...factsGrid.querySelectorAll('*')].map((el) => el.getBoundingClientRect().right)
				);
				return {
					styleAttr: hero.getAttribute('data-preview-hero-style'),
					rootWidth: rootRect.width,
					heroHeight: heroRect.height,
					headingFontSize: parseFloat(getComputedStyle(heroHeading).fontSize),
					btnText: (heroButton.textContent || '').trim(),
					btnInsideHero:
						btnRect.left >= heroRect.left - 1 &&
						btnRect.right <= heroRect.right + 1 &&
						btnRect.bottom <= heroRect.bottom + 1,
					factsColumns: getComputedStyle(factsGrid).gridTemplateColumns.trim().split(/\s+/).length,
					factFitsInRoot: factRight <= rootRect.right + 0.5
				};
			});

			assert.equal(previewMetrics.styleAttr, style);
			assert.ok(previewMetrics.rootWidth <= 385, 'Expected phone preview width <= 384px');
			assert.ok(
				previewMetrics.heroHeight >= 288,
				`Expected visible ${style} hero in phone preview`
			);
			assert.ok(
				previewMetrics.headingFontSize <= 34,
				`Expected mobile heading size in phone preview on 1280px desktop, got ${previewMetrics.headingFontSize}px`
			);
			assert.equal(previewMetrics.btnText, EIGHTY_CHAR_BUTTON_LABEL);
			assert.equal(previewMetrics.btnInsideHero, true);
			assert.equal(previewMetrics.factsColumns, 1);
			assert.equal(previewMetrics.factFitsInRoot, true);
		}

		// 5. Verify wrapped contact links on microsite home and /join at 375x667 and 320x667
		const contactHomeFixture = buildMicrositeFixture({
			slug: 'southerntierbicycleclubbinghamtonny',
			name: 'Southern Tier Bicycle Club',
			heroStyle: 'immersive',
			includeContactBlock: true
		});
		const contactHomeId = sharedHarness.registerFixture(contactHomeFixture);
		for (const width of [375, 320]) {
			await page.setViewportSize({ width, height: 667 });
			await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${contactHomeId}`);
			const contactMetrics = await page.evaluate(() => {
				const section = document.querySelector('.contact-section');
				section?.scrollIntoView({ block: 'start' });
				const rows = [...document.querySelectorAll('.contact-link')];
				return {
					scrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					rowCount: rows.length,
					rows: rows.map((row) => {
						const rowRect = row.getBoundingClientRect();
						const valueEl = row.querySelector('.contact-link-value');
						const labelEl = row.querySelector('.contact-link-label');
						const arrowEl = row.querySelector('.contact-link-arrow');
						const arrowRect = arrowEl?.getBoundingClientRect();
						const valueStyle = valueEl ? getComputedStyle(valueEl) : null;
						return {
							height: rowRect.height,
							valueText: valueEl?.textContent?.trim() || '',
							valueClipped: valueEl ? valueEl.scrollWidth > valueEl.clientWidth + 1 : true,
							labelClipped: labelEl ? labelEl.scrollWidth > labelEl.clientWidth + 1 : true,
							textOverflow: valueStyle?.textOverflow || '',
							whiteSpace: valueStyle?.whiteSpace || '',
							arrowVisibleInsideRow: Boolean(
								arrowRect &&
								arrowRect.width >= 12 &&
								arrowRect.right <= rowRect.right + 0.5 &&
								arrowRect.right <= window.innerWidth
							)
						};
					})
				};
			});

			assert.ok(contactMetrics.rowCount >= 4, 'Expected website, social, email, and phone rows');
			assert.ok(
				contactMetrics.scrollWidth <= contactMetrics.viewportWidth,
				`Expected zero horizontal overflow on contact home at ${width}px (${contactMetrics.scrollWidth} <= ${contactMetrics.viewportWidth})`
			);
			for (const row of contactMetrics.rows) {
				assert.ok(row.height >= 44, `Expected >=44px contact row height, got ${row.height}px`);
				assert.equal(row.valueClipped, false, `Expected unclipped value: ${row.valueText}`);
				assert.equal(row.labelClipped, false, `Expected unclipped label for: ${row.valueText}`);
				assert.notEqual(row.textOverflow, 'ellipsis');
				assert.notEqual(row.whiteSpace, 'nowrap');
				assert.equal(
					/^https?:\/\/|^mailto:|^tel:|\/$/i.test(row.valueText),
					false,
					`Expected stripped contact display value, got ${row.valueText}`
				);
				assert.equal(row.arrowVisibleInsideRow, true, 'Expected trailing arrow icon in view');
			}
		}

		for (const isClaimed of [false, true]) {
			const joinFixture = buildMicrositeFixture({
				slug: 'southerntierbicycleclubbinghamtonny',
				name: 'Southern Tier Bicycle Club',
				trust: { isClaimed, ownerCount: isClaimed ? 1 : 0 }
			});
			const joinId = sharedHarness.registerFixture(joinFixture);

			for (const width of [375, 320]) {
				await page.setViewportSize({ width, height: 667 });
				await gotoReady(`${sharedHarness.origin}/__test/join?id=${joinId}`);
				const joinMetrics = await page.evaluate(() => {
					const contactSection = document.querySelector('#contact');
					contactSection?.scrollIntoView({ block: 'start' });
					const rows = [...document.querySelectorAll('.join-link-row')];
					return {
						scrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						rows: rows.map((row) => {
							const rowRect = row.getBoundingClientRect();
							const metaEl = row.querySelector('.join-link-meta');
							const trailingSvg = row.querySelector(':scope > svg');
							const svgRect = trailingSvg?.getBoundingClientRect();
							const metaStyle = metaEl ? getComputedStyle(metaEl) : null;
							return {
								height: rowRect.height,
								metaText: metaEl?.textContent?.trim() || '',
								metaClipped: metaEl ? metaEl.scrollWidth > metaEl.clientWidth + 1 : true,
								textOverflow: metaStyle?.textOverflow || '',
								svgVisibleInsideRow: Boolean(
									svgRect &&
									svgRect.width >= 14 &&
									svgRect.right <= rowRect.right + 0.5 &&
									svgRect.right <= window.innerWidth
								)
							};
						})
					};
				});

				assert.ok(joinMetrics.rows.length >= 5, 'Expected website, social, email, phone, and 3fp');
				assert.ok(
					joinMetrics.scrollWidth <= joinMetrics.viewportWidth,
					`Expected zero horizontal overflow on /join at ${width}px`
				);
				for (const row of joinMetrics.rows) {
					assert.ok(row.height >= 44, `Expected >=44px join link row, got ${row.height}px`);
					assert.equal(
						row.metaClipped,
						false,
						`Expected unclipped .join-link-meta: ${row.metaText}`
					);
					assert.notEqual(row.textOverflow, 'ellipsis');
					assert.equal(
						/^https?:\/\/|^mailto:|^tel:/i.test(row.metaText),
						false,
						`Expected stripped URI prefix in .join-link-meta, got ${row.metaText}`
					);
					assert.equal(row.svgVisibleInsideRow, true, 'Expected trailing icon to stay in view');
				}
			}
		}

		// 6. Verify 16px search inputs and >=44px controls on /3-feet-please/laws, /assets, /updates, and /gallery lightbox
		const lawsId = sharedHarness.registerFixture(
			buildMicrositeFixture({
				slug: '3-feet-please',
				isAdvocacy: true,
				advocacyPageSlug: 'laws'
			})
		);
		for (const width of [375, 320]) {
			await page.setViewportSize({ width, height: 667 });
			await gotoReady(`${sharedHarness.origin}/__test/subpage?id=${lawsId}`);
			await page.fill('.laws-directory-search input', 'Arizona');
			const lawsMetrics = await page.evaluate(() => {
				const searchSection = document.querySelector('#state-laws');
				searchSection?.scrollIntoView({ block: 'start' });
				const input = document.querySelector('.laws-directory-search input');
				const clearBtn = document.querySelector('button[aria-label="Clear law search"]');
				const filterBtns = [...document.querySelectorAll('.laws-directory-filters button')];
				const sourceLink = document.querySelector('.law-entry-source');
				if (!input || !clearBtn || !filterBtns.length || !sourceLink) {
					throw new Error('Missing expected law directory controls');
				}
				const inputRect = input.getBoundingClientRect();
				const clearRect = clearBtn.getBoundingClientRect();
				return {
					scrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					inputFontSize: parseFloat(getComputedStyle(input).fontSize),
					inputHeight: inputRect.height,
					inputWidth: inputRect.width,
					clearWidth: clearRect.width,
					clearHeight: clearRect.height,
					clearFlexShrink: getComputedStyle(clearBtn).flexShrink,
					filters: filterBtns.map((btn) => {
						const r = btn.getBoundingClientRect();
						return {
							width: r.width,
							height: r.height,
							flexShrink: getComputedStyle(btn).flexShrink
						};
					}),
					sourceHeight: sourceLink.getBoundingClientRect().height
				};
			});

			assert.ok(
				lawsMetrics.inputFontSize >= 16,
				`Expected >=16px law search font-size, got ${lawsMetrics.inputFontSize}px`
			);
			assert.ok(
				lawsMetrics.inputHeight >= 44,
				`Expected >=44px law search input height, got ${lawsMetrics.inputHeight}px`
			);
			assert.ok(
				lawsMetrics.inputWidth >= (width === 375 ? 170 : 120),
				`Expected uncrowded law search input at ${width}px, got ${lawsMetrics.inputWidth}px`
			);
			assert.ok(lawsMetrics.clearWidth >= 44 && lawsMetrics.clearHeight >= 44);
			assert.equal(lawsMetrics.clearFlexShrink, '0');
			for (const filter of lawsMetrics.filters) {
				assert.ok(filter.width >= 44 && filter.height >= 44);
				assert.equal(filter.flexShrink, '0');
			}
			assert.ok(lawsMetrics.sourceHeight >= 44);
			assert.ok(lawsMetrics.scrollWidth <= lawsMetrics.viewportWidth);
		}

		await page.setViewportSize({ width: 375, height: 667 });
		const assetsFixture = buildMicrositeFixture({
			isTbag: true,
			assetBuckets: [
				{
					name: 'Club Resources',
					link_assets: [
						{
							title: 'Tempe Bikeways Map',
							description: 'Official city bike lanes and multi-use path network.',
							href: 'https://www.tempe.gov/bikeways'
						}
					],
					file_assets: [
						{
							title: 'Group Ride Waiver',
							file_name: 'ride-waiver.pdf',
							mime_type: 'application/pdf',
							sizeLabel: '142 KB',
							href: 'https://example.org/ride-waiver.pdf'
						}
					]
				}
			]
		});
		const assetsId = sharedHarness.registerFixture(assetsFixture);
		await gotoReady(`${sharedHarness.origin}/__test/assets?id=${assetsId}`);
		const assetsMetrics = await page.evaluate(() => {
			const input = document.querySelector('.search-input');
			if (!input) throw new Error('Missing .search-input on assets page');
			const rect = input.getBoundingClientRect();
			return {
				scrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				fontSize: parseFloat(getComputedStyle(input).fontSize),
				height: rect.height
			};
		});
		assert.ok(
			assetsMetrics.fontSize >= 16,
			`Expected >=16px assets search input, got ${assetsMetrics.fontSize}px`
		);
		assert.ok(
			assetsMetrics.height >= 44,
			`Expected >=44px assets search input height, got ${assetsMetrics.height}px`
		);
		assert.ok(assetsMetrics.scrollWidth <= assetsMetrics.viewportWidth);

		const updatesBase = buildMicrositeFixture({ slug: 'tempe-bicycle-action-group', isTbag: true });
		const updatesId = sharedHarness.registerFixture({
			...updatesBase,
			search: 'ride',
			page: 2,
			pageSize: 2,
			totalCount: 6,
			initialOpenSlug: '',
			openPost: null,
			posts: [
				{
					id: 'post-1',
					slug: 'tempe-spring-bike-count',
					title: 'Tempe Spring Bike Count Volunteers Needed',
					preview_text: 'Sign up for morning and evening intersections across Tempe.',
					published_at: '2026-03-15T16:00:00Z'
				},
				{
					id: 'post-2',
					slug: 'southeast-canal-path-update',
					title: 'Southeast Canal Path Detour Notes',
					preview_text: 'Updated crossing guidance near Baseline Road.',
					published_at: '2026-03-08T16:00:00Z'
				}
			]
		});
		await gotoReady(`${sharedHarness.origin}/__test/updates?id=${updatesId}`);
		const updatesMetrics = await page.evaluate(() => {
			const input = document.querySelector('input[name="q"]');
			const submitBtn = document.querySelector('form button[type="submit"]');
			const clearLink = document.querySelector('form a');
			const pageLinks = [...document.querySelectorAll('nav[aria-label="Updates archive pages"] a')];
			const readPill = document.querySelector('article button .pointer-events-none');
			const articleBtn = document.querySelector('article > button');
			if (
				!input ||
				!submitBtn ||
				!clearLink ||
				pageLinks.length !== 2 ||
				!readPill ||
				!articleBtn
			) {
				throw new Error('Missing expected updates archive controls');
			}
			const inputRect = input.getBoundingClientRect();
			return {
				scrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				inputFontSize: parseFloat(getComputedStyle(input).fontSize),
				inputHeight: inputRect.height,
				controls: [submitBtn, clearLink, ...pageLinks].map((el) => {
					const r = el.getBoundingClientRect();
					return { text: el.textContent?.trim(), width: r.width, height: r.height };
				}),
				readPillPointerEvents: getComputedStyle(readPill).pointerEvents,
				articleBtnHeight: articleBtn.getBoundingClientRect().height
			};
		});
		assert.ok(
			updatesMetrics.inputFontSize >= 16,
			`Expected >=16px archive search input, got ${updatesMetrics.inputFontSize}px`
		);
		assert.ok(
			updatesMetrics.inputHeight >= 44,
			`Expected >=44px archive search input height, got ${updatesMetrics.inputHeight}px`
		);
		for (const ctrl of updatesMetrics.controls) {
			assert.ok(
				ctrl.width >= 44 && ctrl.height >= 44,
				`Expected >=44x44px archive control "${ctrl.text}", got ${ctrl.width}x${ctrl.height}px`
			);
		}
		assert.equal(updatesMetrics.readPillPointerEvents, 'none');
		assert.ok(updatesMetrics.articleBtnHeight >= 44);
		assert.ok(updatesMetrics.scrollWidth <= updatesMetrics.viewportWidth);

		const galleryFixture = buildMicrositeFixture({
			slug: 'tempe-bicycle-action-group',
			isTbag: true,
			photoBucket: {
				asset_count: 3,
				image_assets: [
					{ id: 'img-1', title: 'Morning rollout', href: SVG_DATA_COVER },
					{ id: 'img-2', title: 'Canal path group ride', href: SVG_DATA_LOGO },
					{ id: 'img-3', title: 'Sunset social ride', href: SVG_DATA_COVER }
				]
			}
		});
		const galleryId = sharedHarness.registerFixture(galleryFixture);
		await gotoReady(`${sharedHarness.origin}/__test/gallery?id=${galleryId}`);
		await page.click('.gallery-item');
		await page.waitForSelector('dialog.lightbox-dialog[open]');
		const lightboxMetrics = await page.evaluate(async () => {
			const dialog = document.querySelector('dialog.lightbox-dialog[open]');
			if (!dialog) throw new Error('Expected open lightbox dialog');
			await Promise.all(
				dialog.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
			);
			const closeBtn = dialog.querySelector('.lightbox-close');
			const prevBtn = dialog.querySelector('.lightbox-prev');
			const nextBtn = dialog.querySelector('.lightbox-next');
			if (!closeBtn || !prevBtn || !nextBtn) {
				throw new Error('Missing lightbox close/nav buttons');
			}
			return {
				scrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				buttons: [closeBtn, prevBtn, nextBtn].map((btn) => {
					const r = btn.getBoundingClientRect();
					return {
						label: btn.getAttribute('aria-label'),
						width: r.width,
						height: r.height,
						opacity: parseFloat(getComputedStyle(btn).opacity)
					};
				})
			};
		});
		for (const btn of lightboxMetrics.buttons) {
			assert.ok(
				btn.width >= 44 && btn.height >= 44,
				`Expected >=44x44px lightbox button "${btn.label}", got ${btn.width}x${btn.height}px`
			);
			assert.ok(
				btn.opacity >= 0.85,
				`Expected elevated resting opacity on "${btn.label}", got ${btn.opacity}`
			);
		}
		assert.ok(lightboxMetrics.scrollWidth <= lightboxMetrics.viewportWidth);
	} finally {
		await context.close();
	}
});

test('Playwright narrow subpages wrap long unbroken configured footer URLs without horizontal overflow and keep footer links usable', async (t) => {
	const browser = await launchChromiumWithSystemFallbackOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 320, height: 667 } });
	try {
		/**
		 * @param {import('playwright').Page} page
		 * @param {string} url
		 */
		const gotoReadyPage = async (page, url) => {
			/** @type {string[]} */
			const pageErrors = [];
			let sawOutdatedOptimizeDep = false;
			/** @param {Error} err */
			const onPageError = (err) => pageErrors.push(String(err?.stack || err));
			/** @param {import('playwright').Response} res */
			const onResponse = (res) => {
				if (res.status() === 504) {
					sawOutdatedOptimizeDep = true;
				}
			};
			page.on('pageerror', onPageError);
			page.on('response', onResponse);

			try {
				for (let attempt = 0; attempt < 3; attempt++) {
					sawOutdatedOptimizeDep = false;
					pageErrors.length = 0;
					await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
					if (sawOutdatedOptimizeDep) {
						await sharedHarness.vite.waitForRequestsIdle?.();
						continue;
					}
					await page.waitForFunction(
						() => /** @type {any} */ (window).__TEST_READY === true,
						null,
						{ timeout: 30_000 }
					);
					assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
					return;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 30_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
			} finally {
				page.off('pageerror', onPageError);
				page.off('response', onResponse);
			}
		};

		/**
		 * @template T
		 * @param {string} url
		 * @param {{ width: number, height: number }} viewport
		 * @param {(page: import('playwright').Page) => Promise<T>} fn
		 */
		const withReadySubpage = async (url, viewport, fn) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				const page = await context.newPage();
				try {
					await page.setViewportSize(viewport);
					await gotoReadyPage(page, url);
					return await fn(page);
				} catch (err) {
					const msg = String(/** @type {any} */ (err)?.message || err);
					if (attempt < 2 && (msg.includes('Page crashed') || msg.includes('Target closed'))) {
						continue;
					}
					throw err;
				} finally {
					await page.close().catch(() => {});
				}
			}
			throw new Error(`Failed to open ready subpage for ${url}`);
		};

		const customSubpageFixture = {
			...buildMicrositeFixture({
				slug: 'evansville-bicycle-club',
				name: 'Evansville Bicycle Club',
				heroStyle: 'immersive',
				isSubpage: true,
				footerBlurb: `Review seasonal century packets and rider waivers at ${LONG_UNBROKEN_FOOTER_URL} before rollout.`
			}),
			isMicrosite: true,
			__shellRoute: 'subpage'
		};
		const updatesSubpageFixture = {
			...buildMicrositeFixture({
				slug: 'tempe-bicycle-action-group',
				isTbag: true,
				siteTitleOverride:
					'TempeBicycleActionGroupNeighborhoodSafeStreetsAndCommuterCoalitionChapter',
				footerBlurb: `Archive policy packets: [${LONG_UNBROKEN_FOOTER_URL}](${LONG_UNBROKEN_FOOTER_URL}).`
			}),
			isMicrosite: true,
			__shellRoute: 'updates',
			search: '',
			page: 1,
			pageSize: 24,
			totalCount: 1,
			initialOpenSlug: '',
			openPost: null,
			posts: [
				{
					id: 'post-1',
					slug: 'tempe-spring-bike-count',
					title: 'Tempe Spring Bike Count Volunteers Needed',
					preview_text: 'Sign up for morning and evening intersections across Tempe.',
					published_at: '2026-03-15T16:00:00Z'
				}
			]
		};

		const scenarios = [
			{ label: 'custom subpage', id: sharedHarness.registerFixture(customSubpageFixture) },
			{ label: 'updates subpage', id: sharedHarness.registerFixture(updatesSubpageFixture) }
		];

		for (const scenario of scenarios) {
			for (const width of [320, 375]) {
				await withReadySubpage(
					`${sharedHarness.origin}/__test/shell-subpage?id=${scenario.id}`,
					{ width, height: 667 },
					async (page) => {
						const footerLinkLocator = page.locator('footer.site-footer a.footer-link');
						assert.equal(
							await footerLinkLocator.count(),
							1,
							`Expected one configured .footer-link in ${scenario.label} at ${width}px`
						);
						await footerLinkLocator.scrollIntoViewIfNeeded();
						assert.equal(
							await footerLinkLocator.isVisible(),
							true,
							`Expected .footer-link to be visible on ${scenario.label} at ${width}px`
						);

						const metrics = await page.evaluate(() => {
							const footer = document.querySelector('footer.site-footer');
							const main = document.querySelector('main#main-content');
							const blurb = document.querySelector('footer.site-footer .footer-blurb');
							const link = /** @type {HTMLAnchorElement | null} */ (
								document.querySelector('footer.site-footer a.footer-link')
							);
							const powered = document.querySelector('footer.site-footer .footer-powered');
							if (!footer || !main || !blurb || !link || !powered) {
								throw new Error('Missing hoisted MicrositeFooter elements on subpage');
							}

							const footerRect = footer.getBoundingClientRect();
							const blurbRect = blurb.getBoundingClientRect();
							const linkRect = link.getBoundingClientRect();
							const poweredRect = powered.getBoundingClientRect();
							const linkClientRects = [...link.getClientRects()].filter(
								(r) => r.width > 0 && r.height > 0
							);
							const firstRect = linkClientRects[0];
							const hitTarget = firstRect
								? document.elementFromPoint(
										firstRect.left + Math.min(firstRect.width / 2, 24),
										firstRect.top + firstRect.height / 2
									)
								: null;

							const blurbStyle = getComputedStyle(blurb);
							const linkStyle = getComputedStyle(link);
							const poweredStyle = getComputedStyle(powered);

							return {
								docScrollWidth: document.documentElement.scrollWidth,
								bodyScrollWidth: document.body.scrollWidth,
								viewportWidth: window.innerWidth,
								footerOutsideMain: !main.contains(footer),
								footerLeft: footerRect.left,
								footerRight: footerRect.right,
								blurbLeft: blurbRect.left,
								blurbRight: blurbRect.right,
								blurbOverflowWrap: blurbStyle.overflowWrap,
								linkHref: link.getAttribute('href') || '',
								linkTarget: link.getAttribute('target') || '',
								linkRel: link.getAttribute('rel') || '',
								linkLeft: linkRect.left,
								linkRight: linkRect.right,
								linkWidth: linkRect.width,
								linkHeight: linkRect.height,
								linkLineCount: linkClientRects.length,
								linkMaxRight: Math.max(...linkClientRects.map((r) => r.right)),
								linkMinLeft: Math.min(...linkClientRects.map((r) => r.left)),
								linkOverflowWrap: linkStyle.overflowWrap,
								linkPointerEvents: linkStyle.pointerEvents,
								linkVisibility: linkStyle.visibility,
								linkHitUnobstructed: Boolean(
									hitTarget && (hitTarget === link || link.contains(hitTarget))
								),
								poweredLeft: poweredRect.left,
								poweredRight: poweredRect.right,
								poweredOverflowWrap: poweredStyle.overflowWrap
							};
						});

						assert.equal(
							metrics.footerOutsideMain,
							true,
							`Expected <footer class="site-footer"> outside <main> on ${scenario.label}`
						);
						assert.ok(
							metrics.docScrollWidth <= metrics.viewportWidth &&
								metrics.bodyScrollWidth <= metrics.viewportWidth,
							`Expected zero horizontal overflow on ${scenario.label} at ${width}px (doc=${metrics.docScrollWidth}, body=${metrics.bodyScrollWidth}, viewport=${metrics.viewportWidth})`
						);
						assert.equal(metrics.blurbOverflowWrap, 'anywhere');
						assert.equal(metrics.linkOverflowWrap, 'anywhere');
						assert.equal(metrics.poweredOverflowWrap, 'anywhere');
						assert.ok(
							metrics.footerLeft >= -0.5 && metrics.footerRight <= metrics.viewportWidth + 0.5,
							`Expected .site-footer within ${width}px viewport on ${scenario.label}, got [${metrics.footerLeft}, ${metrics.footerRight}]`
						);
						assert.ok(
							metrics.blurbLeft >= -0.5 && metrics.blurbRight <= metrics.viewportWidth + 0.5,
							`Expected .footer-blurb within ${width}px viewport on ${scenario.label}, got [${metrics.blurbLeft}, ${metrics.blurbRight}]`
						);
						assert.ok(
							metrics.poweredLeft >= -0.5 && metrics.poweredRight <= metrics.viewportWidth + 0.5,
							`Expected .footer-powered within ${width}px viewport on ${scenario.label}, got [${metrics.poweredLeft}, ${metrics.poweredRight}]`
						);
						assert.equal(metrics.linkHref, LONG_UNBROKEN_FOOTER_URL);
						assert.equal(metrics.linkTarget, '_blank');
						assert.equal(metrics.linkRel, 'noopener noreferrer');
						assert.ok(
							metrics.linkWidth > 0 && metrics.linkHeight > 0 && metrics.linkLineCount >= 2,
							`Expected long unbroken .footer-link to wrap across >=2 lines on ${scenario.label} at ${width}px, got ${metrics.linkLineCount} lines`
						);
						assert.ok(
							metrics.linkMinLeft >= -0.5 &&
								metrics.linkMaxRight <= metrics.viewportWidth + 0.5 &&
								metrics.linkRight <= metrics.footerRight + 0.5,
							`Expected wrapped .footer-link rects inside ${width}px viewport on ${scenario.label}, got [${metrics.linkMinLeft}, ${metrics.linkMaxRight}]`
						);
						assert.notEqual(metrics.linkPointerEvents, 'none');
						assert.equal(metrics.linkVisibility, 'visible');
						assert.equal(
							metrics.linkHitUnobstructed,
							true,
							`Expected .footer-link hit target to be unobstructed on ${scenario.label} at ${width}px`
						);

						await footerLinkLocator.focus();
						const isFocused = await footerLinkLocator.evaluate(
							(el) => document.activeElement === el
						);
						assert.equal(isFocused, true, 'Expected .footer-link to receive keyboard focus');
						await footerLinkLocator.click({ trial: true });
					}
				);
			}
		}
	} finally {
		await context.close();
	}
});

test('Playwright verifies microsite template guards, internal events links, 3fp.org link cap, contact labels, block body copy, and Website Studio Body inspector', async (t) => {
	const browser = await launchChromiumWithSystemFallbackOrSkip(t);
	if (!browser) return;

	const { normalizeGroupSiteConfig } = await import('../microsites/config.js');

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		await context.route('**/ride/widget/frame**', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html lang="en"><body style="margin:0;padding:1.5rem;font-family:system-ui,sans-serif"><strong>Upcoming Rides</strong></body></html>'
			})
		);
		const page = await context.newPage();
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});

		const gotoReady = async (url) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30_000 });
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30_000 });
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		// 1. /3feetplease Home: <= 2 external https://3fp.org links, News nav hidden when 0 posts and shown when >=1 post
		const threeFpGroup = {
			id: 'group-3fp',
			slug: '3-feet-please',
			microsite_slug: '3feetplease',
			name: '3 Feet Please',
			is_published: false,
			cover_photo_url: SVG_DATA_COVER,
			logo_url: SVG_DATA_LOGO,
			public_contact_email: 'hi@3fp.org',
			public_phone_number: '480-555-0133'
		};
		const threeFpConfig = buildThreeFeetPleaseSite({ group: threeFpGroup });
		const threeFpHomeEmptyId = sharedHarness.registerFixture({
			isMicrosite: true,
			__shellRoute: 'subpage',
			site: {
				group: threeFpGroup,
				siteConfig: threeFpConfig,
				basePath: '/3feetplease',
				announcementIsActive: false,
				taxonomy: { audiences: [], disciplines: [], skills: [] },
				rides: [],
				volunteerEvents: [],
				newsPosts: [],
				instagramPosts: [],
				photoBucket: null,
				assetBuckets: [],
				donationEnabled: true,
				contactLinks: [],
				storyParagraphs: [],
				actions: []
			},
			currentPage: threeFpConfig.site_pages[0]
		});
		await gotoReady(`${sharedHarness.origin}/__test/shell-subpage?id=${threeFpHomeEmptyId}`);
		const homeMetrics = await page.evaluate(() => {
			const communityAnchors = [
				...document.querySelectorAll('a[href="https://3fp.org"], a[href="https://3fp.org/"]')
			];
			const navTexts = [...document.querySelectorAll('header nav a')].map((el) =>
				(el.textContent || '').trim()
			);
			const footerPowered = document.querySelector('footer.site-footer .footer-powered');
			return {
				communityHrefCount: communityAnchors.length,
				communityLabels: communityAnchors.map((el) => (el.textContent || '').trim()),
				navTexts,
				hasFooterBrandLink: Boolean(footerPowered?.querySelector('a.footer-brand'))
			};
		});
		assert.ok(
			homeMetrics.communityHrefCount <= 2,
			`Expected <=2 https://3fp.org links on /3feetplease Home, got ${homeMetrics.communityHrefCount}: ${homeMetrics.communityLabels.join(', ')}`
		);
		assert.equal(homeMetrics.hasFooterBrandLink, false);
		assert.equal(homeMetrics.navTexts.includes('News'), false);
		/**
		 * @param {string} outputPath
		 */
		const captureFullMicrositeScreenshot = async (outputPath) => {
			await page.addStyleTag({
				content:
					'.microsite-shell .microsite-page > section { content-visibility: visible !important; } .microsite-scroll-reveal { opacity: 1 !important; transform: none !important; } *, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }'
			});
			await page.waitForTimeout(80);
			await page.screenshot({ path: outputPath, fullPage: true });
		};

		if (process.env.CAPTURE_VERIFICATION_SCREENSHOTS === '1') {
			await captureFullMicrositeScreenshot('/tmp/3feetplease-home.png');
		}

		const threeFpHomeWithNewsId = sharedHarness.registerFixture({
			isMicrosite: true,
			__shellRoute: 'subpage',
			site: {
				group: threeFpGroup,
				siteConfig: threeFpConfig,
				basePath: '/3feetplease',
				announcementIsActive: false,
				taxonomy: { audiences: [], disciplines: [], skills: [] },
				rides: [],
				volunteerEvents: [],
				newsPosts: [
					{
						id: 'post-1',
						slug: 'safe-passing-week',
						title: 'Safe Passing Week Launches Nationwide',
						published_at: '2026-04-01T12:00:00Z'
					}
				],
				instagramPosts: [],
				photoBucket: null,
				assetBuckets: [],
				donationEnabled: true,
				contactLinks: [],
				storyParagraphs: [],
				actions: []
			},
			currentPage: threeFpConfig.site_pages[0]
		});
		await gotoReady(`${sharedHarness.origin}/__test/shell-subpage?id=${threeFpHomeWithNewsId}`);
		const newsLinkHref = await page.evaluate(() => {
			const newsLink = [...document.querySelectorAll('header nav a')].find(
				(el) => (el.textContent || '').trim() === 'News'
			);
			return newsLink?.getAttribute('href') || '';
		});
		assert.equal(newsLinkHref, '/3feetplease/updates');

		// 2. /3feetplease/get-involved: resolves unpublished volunteer CTA to #contact fallback, renders Give eyebrow + donation body, renders single Email/Phone labels + contact body
		const getInvolvedPage = threeFpConfig.site_pages.find((p) => p.slug === 'get-involved');
		assert.ok(getInvolvedPage);
		const getInvolvedId = sharedHarness.registerFixture({
			isMicrosite: true,
			__shellRoute: 'subpage',
			site: {
				group: threeFpGroup,
				siteConfig: threeFpConfig,
				basePath: '/3feetplease',
				announcementIsActive: false,
				taxonomy: { audiences: [], disciplines: [], skills: [] },
				rides: [],
				volunteerEvents: [{ id: 'v1', slug: 'outreach', title: 'Outreach' }],
				newsPosts: [],
				instagramPosts: [],
				photoBucket: null,
				assetBuckets: [],
				donationEnabled: true,
				contactLinks: [],
				storyParagraphs: [],
				actions: []
			},
			currentPage: getInvolvedPage
		});
		await gotoReady(`${sharedHarness.origin}/__test/shell-subpage?id=${getInvolvedId}`);
		const getInvolvedCheck = await page.evaluate(() => {
			const volunteerSection = document.querySelector('[data-site-block-type="volunteer"]');
			const volunteerButton = volunteerSection?.querySelector('a.custom-content-button');
			const donateSection = document.querySelector('[data-site-block-type="donation"]');
			const contactSection = document.querySelector('[data-site-block-type="contact"]');
			const contactRows = [...document.querySelectorAll('.contact-link')].map((row) => ({
				label: row.querySelector('.contact-link-label')?.textContent?.trim() || '',
				value: row.querySelector('.contact-link-value')?.textContent?.trim() || ''
			}));
			return {
				volunteerLinks: [...document.querySelectorAll('a[href*="/volunteer/groups/"]')].map((el) =>
					el.getAttribute('href')
				),
				volunteerButtonHref: volunteerButton?.getAttribute('href') || '',
				volunteerButtonLabel: volunteerButton?.textContent?.trim() || '',
				donateEyebrow: donateSection?.querySelector('.donate-label')?.textContent?.trim() || '',
				donateBody: donateSection?.querySelector('.donate-body')?.textContent?.trim() || '',
				contactBody:
					contactSection?.querySelector('.section-intro-body')?.textContent?.trim() || '',
				contactRows
			};
		});
		assert.deepEqual(getInvolvedCheck.volunteerLinks, []);
		assert.equal(getInvolvedCheck.volunteerButtonHref, '#contact');
		assert.equal(getInvolvedCheck.volunteerButtonLabel, 'Contact us to volunteer');
		assert.equal(getInvolvedCheck.donateEyebrow, 'Give');
		assert.match(getInvolvedCheck.donateBody, /CycleSafe Coalition/);
		assert.match(getInvolvedCheck.contactBody, /Email hi@3fp\.org/);
		assert.deepEqual(getInvolvedCheck.contactRows, [
			{ label: 'Email', value: 'hi@3fp.org' },
			{ label: 'Phone', value: '480-555-0133' }
		]);
		if (process.env.CAPTURE_VERIFICATION_SCREENSHOTS === '1') {
			await captureFullMicrositeScreenshot('/tmp/3feetplease-get-involved.png');
		}

		// 3. /biketempe/calendar: events block links stay inside /biketempe and #rides-widget
		const tbagGroup = {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			microsite_slug: 'biketempe',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			is_published: true,
			public_contact_email: 'info@biketempe.org'
		};
		const tbagConfig = normalizeGroupSiteConfig({ site_variant: 'tbag' }, { group: tbagGroup });
		const baseCalendarPage = tbagConfig.site_pages.find((p) => p.slug === 'calendar');
		assert.ok(baseCalendarPage);
		const calendarWithEventsPage = {
			...baseCalendarPage,
			blocks: baseCalendarPage.blocks.map((b) =>
				b.type === 'events'
					? {
							...b,
							eyebrow: 'Coming up',
							title: "What's happening",
							body: 'Rides, volunteer shifts, and advocacy updates across Tempe.'
						}
					: b
			)
		};
		const tbagCalendarId = sharedHarness.registerFixture({
			site: {
				group: tbagGroup,
				siteConfig: {
					...tbagConfig,
					site_pages: tbagConfig.site_pages.map((p) =>
						p.slug === 'calendar' ? calendarWithEventsPage : p
					)
				},
				basePath: '/biketempe',
				announcementIsActive: false,
				taxonomy: { audiences: [], disciplines: [], skills: [] },
				rides: [
					{
						id: 'ride-1',
						slug: 'tempe-tuesday-cruise',
						title: 'Tempe Tuesday Evening Cruise',
						nextOccurrenceStart: '2026-05-12T01:30:00Z'
					}
				],
				volunteerEvents: [
					{
						id: 'vol-1',
						slug: 'bike-valet-downtown',
						title: 'Downtown Bike Valet',
						event_start: '2026-05-15T17:00:00Z'
					}
				],
				newsPosts: [
					{
						id: 'news-1',
						slug: 'mill-avenue-protected-lanes',
						title: 'Mill Avenue Protected Lanes Update',
						preview_text: 'Council study session recap.',
						published_at: '2026-05-01T15:00:00Z'
					}
				],
				instagramPosts: [],
				photoBucket: null,
				assetBuckets: [],
				donationEnabled: true,
				contactLinks: [],
				storyParagraphs: [],
				actions: []
			},
			currentPage: calendarWithEventsPage
		});
		await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${tbagCalendarId}`);
		const calendarCheck = await page.evaluate(() => {
			const eventsSection = document.querySelector('[data-site-block-type="events"]');
			if (!eventsSection) throw new Error('Missing events section');
			const anchors = [...eventsSection.querySelectorAll('a')].map((a) => ({
				text: (a.textContent || '').trim(),
				href: a.getAttribute('href') || ''
			}));
			return {
				bodyText: eventsSection.querySelector('.section-intro-body')?.textContent?.trim() || '',
				anchors
			};
		});
		assert.equal(
			calendarCheck.bodyText,
			'Rides, volunteer shifts, and advocacy updates across Tempe.'
		);
		assert.equal(
			calendarCheck.anchors.some((a) => a.href.startsWith('/groups/')),
			false,
			`Expected zero /groups/tempe-bicycle-action-group hrefs in events block, got ${JSON.stringify(calendarCheck.anchors)}`
		);
		assert.equal(
			calendarCheck.anchors.find((a) => a.text.includes('All updates'))?.href,
			'/biketempe/updates'
		);
		assert.equal(
			calendarCheck.anchors.find((a) => a.text.includes('Mill Avenue Protected Lanes Update'))
				?.href,
			'/biketempe/updates?open=mill-avenue-protected-lanes'
		);
		assert.equal(
			calendarCheck.anchors.find((a) => a.text.includes('View all rides'))?.href,
			'#rides-widget'
		);
		assert.equal(
			calendarCheck.anchors.find((a) => a.text.includes('Volunteer opportunities'))?.href,
			'/volunteer/groups/tempe-bicycle-action-group'
		);
		if (process.env.CAPTURE_VERIFICATION_SCREENSHOTS === '1') {
			await page.locator('[data-site-block-type="events"]').scrollIntoViewIfNeeded();
			await page.screenshot({ path: '/tmp/biketempe-calendar.png', fullPage: true });
		}

		// 4. Empty updates block is hidden when 0 newsPosts; gallery & sponsors render block.body
		const customBlocksPage = {
			id: 'custom-blocks',
			title: 'Community Highlights',
			slug: 'highlights',
			is_home: false,
			blocks: [
				createGroupSiteBlock('hero', { overrides: { title: 'Community Highlights' } }),
				createGroupSiteBlock('updates', {
					overrides: { title: 'Latest news', body: 'Should stay hidden when empty.' }
				}),
				createGroupSiteBlock('gallery', {
					overrides: { title: 'Photos', body: 'Snapshots from weekend group rides.' }
				}),
				createGroupSiteBlock('sponsors', {
					overrides: { title: 'Sponsors', body: 'Local bike shops keeping tools rolling.' }
				})
			]
		};
		const customBlocksBase = buildMicrositeFixture({ slug: 'mesa-velo', name: 'Mesa Velo' });
		const customBlocksId = sharedHarness.registerFixture({
			site: {
				...customBlocksBase.site,
				siteConfig: {
					...customBlocksBase.site.siteConfig,
					sponsor_items: [
						{ name: 'Desert Cyclery', text: 'Repair support', logo: '', url: 'https://example.org' }
					],
					site_pages: [customBlocksBase.site.siteConfig.site_pages[0], customBlocksPage]
				},
				newsPosts: [],
				photoBucket: {
					asset_count: 1,
					image_assets: [{ id: 'img-1', title: 'Morning rollout', href: SVG_DATA_COVER }]
				}
			},
			currentPage: customBlocksPage
		});
		await gotoReady(`${sharedHarness.origin}/__test/microsite?id=${customBlocksId}`);
		const customBlocksCheck = await page.evaluate(() => ({
			hasUpdatesSection: Boolean(document.querySelector('[data-site-block-type="updates"]')),
			galleryBody:
				document
					.querySelector('[data-site-block-type="gallery"] .section-intro-body')
					?.textContent?.trim() || '',
			sponsorBody:
				document
					.querySelector('[data-site-block-type="sponsors"] .sponsor-body')
					?.textContent?.trim() || ''
		}));
		assert.equal(customBlocksCheck.hasUpdatesSection, false);
		assert.equal(customBlocksCheck.galleryBody, 'Snapshots from weekend group rides.');
		assert.equal(customBlocksCheck.sponsorBody, 'Local bike shops keeping tools rolling.');

		// 5. GroupSiteBlockEditor exposes Body textarea for every non-hero, non-story block
		await page.setViewportSize({ width: 1600, height: 960 });
		const editorBlocks = [
			createGroupSiteBlock('hero'),
			createGroupSiteBlock('events', { overrides: { body: 'Events intro body' } }),
			createGroupSiteBlock('gallery', { overrides: { body: 'Gallery intro body' } }),
			createGroupSiteBlock('ride_calendar', { overrides: { body: 'Calendar intro body' } }),
			createGroupSiteBlock('contact', { overrides: { body: 'Contact intro body' } }),
			createGroupSiteBlock('sponsors', { overrides: { body: 'Sponsors intro body' } }),
			createGroupSiteBlock('donation', { overrides: { body: 'Donation intro body' } }),
			createGroupSiteBlock('law_directory', { overrides: { body: 'Laws intro body' } })
		];
		const editorId = sharedHarness.registerFixture({
			blocks: editorBlocks,
			config: customBlocksBase.site.siteConfig,
			group: customBlocksBase.site.group,
			page: { id: 'home', title: 'Home', is_home: true, blocks: editorBlocks }
		});
		await gotoReady(`${sharedHarness.origin}/__test/editor?id=${editorId}`);
		for (const candidate of editorBlocks.slice(1)) {
			if (!candidate) continue;
			await page.locator(`[data-editor-block-id="${candidate.id}"] > button`).click();
			const bodyValue = await page.evaluate(() => {
				const dialog = document.querySelector('[aria-label="Section settings"]');
				const labels = [...(dialog?.querySelectorAll('label.label') || [])];
				const bodyLabel = labels.find(
					(label) => label.querySelector('span')?.textContent?.trim() === 'Body'
				);
				return bodyLabel?.querySelector('textarea')?.value ?? null;
			});
			assert.equal(
				bodyValue,
				candidate.body,
				`Expected GroupSiteBlockEditor inspector to expose Body textarea for block type ${candidate.type}`
			);
			if (process.env.CAPTURE_VERIFICATION_SCREENSHOTS === '1' && candidate.type === 'donation') {
				await page.screenshot({ path: '/tmp/studio-block-editor.png', fullPage: true });
			}
		}
	} finally {
		await context.close();
	}
});

test('Playwright coarse-pointer verifies 44px .microsite-shell targets, 44px .about-fact-link, 16px inputs, compact static chips, and 0px overflow at 375x667 and 360x800 across 3fp and custom club themes', async (t) => {
	const browser = await launchChromiumWithSystemFallbackOrSkip(t);
	if (!browser) return;

	const clubThemeStyle = [
		'--base-font-family: Georgia, "Times New Roman", Times, serif',
		'--heading-font-family: "Palatino Linotype", "Book Antiqua", Palatino, serif',
		'--anchor-font-color: #38BDF8',
		'--anchor-font-color-dark: #38BDF8',
		'--body-background-color: #F8FAFC',
		'--body-background-color-dark: #060911',
		'--color-primary-400: #38BDF8',
		'--color-primary-500: #0EA5E9',
		'--color-primary-600: #0284C7',
		'--color-primary-contrast-500: #F8FAFC',
		'--color-secondary-500: #22C55E',
		'--color-secondary-contrast-500: #111827',
		'--color-tertiary-500: #F59E0B',
		'--color-surface-50: #F8FAFC',
		'--color-surface-500: #27303F',
		'--color-surface-800: #0B111E',
		'--color-surface-900: #090D18',
		'--color-surface-950: #060911'
	].join('; ');

	const themes = [
		{ label: '3fp', theme: { dataTheme: '3fp', style: '' } },
		{ label: 'custom-club', theme: { dataTheme: 'club', style: clubThemeStyle } }
	];

	const coarseContext = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});
	try {
		const coarsePage = await coarseContext.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		coarsePage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		coarsePage.on('response', (res) => {
			if (res.status() === 504) {
				sawOutdatedOptimizeDep = true;
			}
		});

		/** @param {string} url */
		const gotoCoarseReady = async (url) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await coarsePage.goto(url, { waitUntil: 'load', timeout: 60_000 });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await coarsePage.waitForFunction(
					() => /** @type {any} */ (window).__TEST_READY === true,
					null,
					{ timeout: 30_000 }
				);
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await coarsePage.waitForFunction(
				() => /** @type {any} */ (window).__TEST_READY === true,
				null,
				{ timeout: 30_000 }
			);
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		for (const themeEntry of themes) {
			for (const heroStyle of ['immersive', 'bold', 'orbit']) {
				/** @type {any} */
				const baseFixture = buildMicrositeFixture({
					heroStyle,
					buttonLabel: 'Explore Club Rides',
					includeContactBlock: true
				});
				baseFixture.site.theme = themeEntry.theme;
				baseFixture.site.newsPosts = [
					{
						id: 'news-1',
						slug: 'spring-opener',
						title: 'Spring Opener Route Notes',
						preview_text: 'Meet at 7:30 AM with lights and water.',
						published_at: '2026-04-10T14:00:00Z'
					}
				];
				baseFixture.site.photoBucket = {
					id: 'bucket-photos',
					slug: 'photos',
					name: 'Photos',
					asset_count: 1,
					image_assets: [
						{
							id: 'photo-1',
							title: 'Group Ride Start',
							href: SVG_DATA_COVER
						}
					]
				};
				const extraBlocks = [
					...baseFixture.currentPage.blocks,
					createGroupSiteBlock('events'),
					createGroupSiteBlock('gallery')
				];
				baseFixture.currentPage.blocks = extraBlocks;
				baseFixture.site.siteConfig.page_blocks = extraBlocks;
				baseFixture.site.assetBuckets = [
					{
						id: 'bucket-links',
						slug: 'links',
						name: 'Club Links',
						asset_count: 1,
						link_assets: [
							{
								id: 'link-1',
								title: 'Weekly Route Sheet',
								description: 'Cue sheet and turn-by-turn map',
								href: 'https://example.org/routes'
							}
						],
						file_assets: []
					}
				];
				const fixtureId = sharedHarness.registerFixture(baseFixture);

				for (const viewport of [
					{ width: 375, height: 667 },
					{ width: 360, height: 800 }
				]) {
					await coarsePage.setViewportSize(viewport);
					await gotoCoarseReady(`${sharedHarness.origin}/__test/microsite?id=${fixtureId}`);

					const homeMetrics = await coarsePage.evaluate(() => {
						for (const sel of ['.about-section', '.events-section', '.gallery-section']) {
							document.querySelector(sel)?.scrollIntoView({ block: 'start' });
						}
						const shell = document.querySelector('.microsite-shell');
						const heroButtons = [...document.querySelectorAll('[data-site-block-type="hero"] a')];
						const sectionBtnSm = [
							...document.querySelectorAll('.events-header-cta, .gallery-header-cta')
						];
						const factLinks = [...document.querySelectorAll('.about-fact-link')];

						return {
							pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
							hasAppShell: Boolean(document.querySelector('.app-shell')),
							dataTheme: shell?.getAttribute('data-theme') || '',
							scrollWidth: document.documentElement.scrollWidth,
							viewportWidth: window.innerWidth,
							heroButtons: heroButtons.map((el) => {
								const r = el.getBoundingClientRect();
								return {
									text: el.textContent?.trim() || '',
									width: r.width,
									height: r.height
								};
							}),
							sectionBtnSm: sectionBtnSm.map((el) => {
								const r = el.getBoundingClientRect();
								return {
									text: el.textContent?.trim() || '',
									width: r.width,
									height: r.height
								};
							}),
							factLinks: factLinks.map((el) => {
								const r = el.getBoundingClientRect();
								const s = getComputedStyle(el);
								return {
									text: el.textContent?.trim() || '',
									width: r.width,
									height: r.height,
									alignItems: s.alignItems,
									overflowWrap: s.overflowWrap,
									clipped: el.scrollWidth > el.clientWidth + 1
								};
							})
						};
					});

					assert.equal(homeMetrics.pointerCoarse, true);
					assert.equal(homeMetrics.hasAppShell, false, 'Microsite must not add .app-shell');
					assert.equal(homeMetrics.dataTheme, themeEntry.theme.dataTheme);
					assert.ok(
						homeMetrics.scrollWidth <= homeMetrics.viewportWidth,
						`Expected 0px overflow on ${themeEntry.label}/${heroStyle} at ${viewport.width}x${viewport.height}, got ${homeMetrics.scrollWidth}px`
					);
					assert.ok(
						homeMetrics.heroButtons.length >= 1,
						`Expected >=1 hero CTA button on ${themeEntry.label}/${heroStyle}`
					);
					for (const btn of homeMetrics.heroButtons) {
						assert.ok(
							btn.width >= 43.5 && btn.height >= 43.5,
							`Expected >=44x44px coarse hero CTA "${btn.text}" on ${themeEntry.label}/${heroStyle}, got ${btn.width}x${btn.height}px`
						);
					}
					assert.equal(
						homeMetrics.sectionBtnSm.length,
						2,
						`Expected events and gallery .btn-sm CTAs on ${themeEntry.label}/${heroStyle}`
					);
					for (const btn of homeMetrics.sectionBtnSm) {
						assert.ok(
							btn.width >= 43.5 && btn.height >= 43.5,
							`Expected >=44x44px coarse section .btn-sm "${btn.text}" on ${themeEntry.label}/${heroStyle}, got ${btn.width}x${btn.height}px`
						);
					}
					assert.ok(
						homeMetrics.factLinks.length >= 1,
						`Expected >=1 .about-fact-link anchor on ${themeEntry.label}/${heroStyle}`
					);
					for (const link of homeMetrics.factLinks) {
						assert.ok(
							link.width >= 43.5 && link.height >= 43.5,
							`Expected >=44x44px coarse .about-fact-link "${link.text}" on ${themeEntry.label}/${heroStyle}, got ${link.width}x${link.height}px`
						);
						assert.equal(link.alignItems, 'center');
						assert.equal(link.overflowWrap, 'anywhere');
						assert.equal(link.clipped, false);
					}

					// Verify microsite /assets search input (>=16px), static badge (<36px), and <summary> (>=44px) for immersive per theme & viewport
					if (heroStyle === 'immersive') {
						await gotoCoarseReady(`${sharedHarness.origin}/__test/assets?id=${fixtureId}`);
						const assetsMetrics = await coarsePage.evaluate(() => {
							const searchInput = document.querySelector('.microsite-shell input.search-input');
							const staticBadge = document.querySelector('.microsite-shell span.chip');
							if (!searchInput || !staticBadge) {
								throw new Error('Missing microsite assets search input or static chip badge');
							}
							return {
								hasAppShell: Boolean(document.querySelector('.app-shell')),
								scrollWidth: document.documentElement.scrollWidth,
								viewportWidth: window.innerWidth,
								inputFontSize: parseFloat(getComputedStyle(searchInput).fontSize),
								badgeHeight: staticBadge.getBoundingClientRect().height
							};
						});

						assert.equal(assetsMetrics.hasAppShell, false);
						assert.ok(
							assetsMetrics.scrollWidth <= assetsMetrics.viewportWidth,
							`Expected 0px overflow on ${themeEntry.label} /assets at ${viewport.width}x${viewport.height}, got ${assetsMetrics.scrollWidth}px`
						);
						assert.ok(
							assetsMetrics.inputFontSize >= 16,
							`Expected >=16px microsite search input on ${themeEntry.label} at ${viewport.width}x${viewport.height}, got ${assetsMetrics.inputFontSize}px`
						);
						assert.ok(
							assetsMetrics.badgeHeight < 36,
							`Expected compact static badge on ${themeEntry.label} /assets, got ${assetsMetrics.badgeHeight}px`
						);

						const lawsFixture = buildMicrositeFixture({
							isAdvocacy: true,
							advocacyPageSlug: 'laws'
						});
						lawsFixture.site.theme = themeEntry.theme;
						const lawsId = sharedHarness.registerFixture(lawsFixture);
						await gotoCoarseReady(`${sharedHarness.origin}/__test/subpage?id=${lawsId}`);
						const summaryMetrics = await coarsePage.evaluate(() => {
							const sum = document.querySelector('.microsite-shell summary');
							if (!sum) throw new Error('Missing .microsite-shell summary on advocacy laws page');
							sum.scrollIntoView({ block: 'start' });
							const r = sum.getBoundingClientRect();
							return {
								scrollWidth: document.documentElement.scrollWidth,
								viewportWidth: window.innerWidth,
								width: r.width,
								height: r.height
							};
						});
						assert.ok(summaryMetrics.scrollWidth <= summaryMetrics.viewportWidth);
						assert.ok(
							summaryMetrics.width >= 43.5 && summaryMetrics.height >= 43.5,
							`Expected >=44x44px coarse summary in .microsite-shell (${themeEntry.label}), got ${summaryMetrics.width}x${summaryMetrics.height}px`
						);
					}
				}
			}
		}
	} finally {
		await coarseContext.close();
	}

	// Fine-pointer desktop negative assertions: compact .btn-sm and single-line .about-fact-link preserved
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});
	try {
		const finePage = await fineContext.newPage();
		const desktopFixture = buildMicrositeFixture({ heroStyle: 'immersive' });
		desktopFixture.site.group.phone = '480-555-0199';
		const desktopId = sharedHarness.registerFixture(desktopFixture);
		await finePage.goto(`${sharedHarness.origin}/__test/microsite?id=${desktopId}`, {
			waitUntil: 'load',
			timeout: 60_000
		});
		await finePage.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
			timeout: 30_000
		});
		const desktopMetrics = await finePage.evaluate(() => {
			const heroBtn = document.querySelector('[data-site-block-type="hero"] a.btn-sm');
			const telLink = document.querySelector('.about-fact-link[href^="tel:"]');
			if (!heroBtn || !telLink) {
				throw new Error('Missing desktop microsite hero .btn-sm or tel .about-fact-link');
			}
			return {
				pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
				heroBtnHeight: heroBtn.getBoundingClientRect().height,
				telLinkHeight: telLink.getBoundingClientRect().height
			};
		});
		assert.equal(desktopMetrics.pointerCoarse, false);
		assert.ok(
			desktopMetrics.heroBtnHeight < 40,
			`Expected compact desktop hero .btn-sm (<40px) on fine pointer, got ${desktopMetrics.heroBtnHeight}px`
		);
		assert.ok(
			desktopMetrics.telLinkHeight < 40,
			`Expected compact single-line desktop .about-fact-link (<40px) on fine pointer, got ${desktopMetrics.telLinkHeight}px`
		);
	} finally {
		await fineContext.close();
	}
});

test('Playwright verifies microsite header anchor offsets, focusScrollTarget law jumps, synced law resets, stable in-page jumps, and single-link mobile menu hiding', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const samplePhotoBucket = {
		id: 'bucket-photos',
		slug: 'photos',
		name: 'Photos',
		asset_count: 3,
		image_assets: [
			{ id: 'photo-1', title: 'Tempe Sunset Ride', href: SVG_DATA_COVER },
			{ id: 'photo-2', title: 'Mill Avenue Bike Valet', href: SVG_DATA_COVER },
			{ id: 'photo-3', title: 'Safe Passing Banner', href: SVG_DATA_COVER }
		]
	};

	const joinCapabilitiesExtras = {
		trust: { isClaimed: true, ownerCount: 1 },
		donationEnabled: true,
		membershipProgram: {
			enabled: true,
			access_mode: 'public',
			cta_label: 'Join',
			default_tier_id: 'tier-individual'
		},
		membershipTiers: [
			{
				id: 'tier-individual',
				name: 'Individual Supporter',
				description: 'Annual grassroots advocacy and ride support.',
				billing_type: 'recurring',
				monthly_amount_cents: 500,
				annual_amount_cents: 5000
			}
		]
	};

	// 1. Flagship /3feetplease, /3feetplease/laws, and /3feetplease/join
	const flagshipHomeFixture = buildMicrositeFixture({
		slug: '3feetplease',
		isAdvocacy: true
	});
	flagshipHomeFixture.__shellRoute = 'home';
	flagshipHomeFixture.site.basePath = '/3feetplease';
	flagshipHomeFixture.site.photoBucket = samplePhotoBucket;
	flagshipHomeFixture.currentPage = flagshipHomeFixture.site.siteConfig.site_pages[0];
	flagshipHomeFixture.site.siteConfig.page_blocks = flagshipHomeFixture.currentPage.blocks;

	const flagshipLawsFixture = buildMicrositeFixture({
		slug: '3feetplease',
		isAdvocacy: true,
		advocacyPageSlug: 'laws'
	});
	flagshipLawsFixture.__shellRoute = 'subpage';
	flagshipLawsFixture.site.basePath = '/3feetplease';

	const flagshipJoinFixture = {
		...flagshipHomeFixture,
		__shellRoute: 'join',
		site: {
			...flagshipHomeFixture.site,
			...joinCapabilitiesExtras
		}
	};

	// 2. TBAG /biketempe, /biketempe/join, and /biketempe/calendar
	const tbagGroup = {
		id: 'group-biketempe',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		is_published: true,
		cover_photo_url: SVG_DATA_COVER,
		logo_url: SVG_DATA_LOGO,
		public_contact_email: 'info@biketempe.org',
		social_links: {
			instagram: 'https://www.instagram.com/tempebicycleactiongroup/'
		}
	};
	const tbagConfig = buildTempeBicycleActionGroupSite(tbagGroup);
	const tbagHomePage = tbagConfig.site_pages[0];
	const tbagCalendarPage =
		tbagConfig.site_pages.find((entry) => entry.slug === 'calendar') || tbagHomePage;
	const tbagBaseSite = {
		group: tbagGroup,
		siteConfig: tbagConfig,
		basePath: '/biketempe',
		announcementIsActive: false,
		taxonomy: { audiences: ['All riders'], disciplines: ['Urban'], skills: ['All levels'] },
		rides: [],
		volunteerEvents: [],
		newsPosts: [
			{
				id: 'tbag-news-1',
				slug: 'tempe-bike-count',
				title: 'Tempe Bike Count Volunteers Needed',
				preview_text: 'Sign up for a two-hour shift.',
				published_at: '2026-05-01T15:00:00Z'
			}
		],
		instagramPosts: [],
		photoBucket: samplePhotoBucket,
		assetBuckets: [],
		contactLinks: [
			{ key: 'email', href: 'mailto:info@biketempe.org', label: 'info@biketempe.org' },
			{ key: 'instagram', href: 'https://www.instagram.com/tempebicycleactiongroup/' }
		],
		storyParagraphs: [tbagConfig.home_intro],
		actions: [],
		...joinCapabilitiesExtras
	};
	const tbagHomeFixture = {
		__shellRoute: 'home',
		site: {
			...tbagBaseSite,
			siteConfig: { ...tbagConfig, page_blocks: tbagHomePage.blocks }
		},
		currentPage: tbagHomePage
	};
	const tbagJoinFixture = {
		__shellRoute: 'join',
		site: tbagBaseSite,
		currentPage: tbagHomePage
	};
	const tbagCalendarFixture = {
		__shellRoute: 'subpage',
		site: {
			...tbagBaseSite,
			siteConfig: { ...tbagConfig, page_blocks: tbagCalendarPage.blocks }
		},
		currentPage: tbagCalendarPage
	};

	// 3. Standard single-page unclaimed partner club (/madisonbikesincmadisonwi)
	const madisonGroup = {
		id: 'group-madison',
		slug: 'madison-bikes-inc-madison-wi',
		microsite_slug: 'madisonbikesincmadisonwi',
		name: 'Madison Bikes Inc',
		city: 'Madison',
		state_region: 'WI',
		is_published: true,
		cover_photo_url: SVG_DATA_COVER,
		logo_url: SVG_DATA_LOGO,
		website_url: 'https://www.madisonbikes.org',
		public_contact_email: 'info@madisonbikes.org'
	};
	const madisonConfig = buildDefaultGroupSiteConfig(madisonGroup);
	const madisonHomeFixture = {
		__shellRoute: 'home',
		site: {
			group: madisonGroup,
			siteConfig: madisonConfig,
			basePath: '/madisonbikesincmadisonwi',
			announcementIsActive: false,
			taxonomy: { audiences: [], disciplines: [], skills: [] },
			rides: [],
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket: null,
			assetBuckets: [],
			trust: { isClaimed: false, ownerCount: 0 },
			donationEnabled: false,
			contactLinks: [{ key: 'website', href: 'https://www.madisonbikes.org', label: 'Website' }],
			storyParagraphs: ['Community bike advocacy across Madison, Wisconsin.'],
			actions: []
		},
		currentPage: madisonConfig.site_pages[0]
	};

	sharedHarness.registerShellRoute('/3feetplease', flagshipHomeFixture);
	sharedHarness.registerShellRoute('/3feetplease/laws', flagshipLawsFixture);
	sharedHarness.registerShellRoute('/3feetplease/join', flagshipJoinFixture);
	sharedHarness.registerShellRoute('/biketempe', tbagHomeFixture);
	sharedHarness.registerShellRoute('/biketempe/join', tbagJoinFixture);
	sharedHarness.registerShellRoute('/biketempe/calendar', tbagCalendarFixture);
	sharedHarness.registerShellRoute('/madisonbikesincmadisonwi', madisonHomeFixture);

	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});

	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});

		/** @param {string} pathWithQueryAndHash */
		const gotoShellReady = async (pathWithQueryAndHash) => {
			const fullUrl = `${sharedHarness.origin}${pathWithQueryAndHash}`;
			if (page.url() === fullUrl) {
				await page.goto('about:blank');
			}
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(fullUrl, { waitUntil: 'load', timeout: 60_000 });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 30_000
				});
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
		};

		// Criterion 1 & 2: /3feetplease/laws?state=UT#utah clears .microsite-nav-shell by >= 8px and focuses #utah > summary
		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 390, height: 844 }
		]) {
			await page.setViewportSize(viewport);
			await gotoShellReady('/3feetplease/laws?state=UT#utah');
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);

			const utahMetrics = await page.evaluate(() => {
				const header = document.querySelector('.microsite-nav-shell');
				const summary = document.querySelector('#utah > summary');
				const details = document.getElementById('utah');
				const active = document.activeElement;
				if (!header || !summary || !details) {
					return {
						missing: true,
						href: window.location.href,
						hasHeader: Boolean(header),
						hasDetails: Boolean(details),
						hasSummary: Boolean(summary),
						lawIds: Array.from(document.querySelectorAll('details.law-entry')).map((el) => el.id)
					};
				}
				const headerRect = header.getBoundingClientRect();
				const summaryRect = summary.getBoundingClientRect();
				return {
					missing: false,
					href: window.location.href,
					headerBottom: headerRect.bottom,
					summaryTop: summaryRect.top,
					clearance: summaryRect.top - headerRect.bottom,
					isOpen: details.hasAttribute('open'),
					focusedIsSummary: active === summary,
					activeTag: active?.tagName || '',
					activeId: active?.id || '',
					activeClass: active?.className || ''
				};
			});

			assert.equal(
				utahMetrics.missing,
				false,
				`Expected .microsite-nav-shell and #utah > summary to render: ${JSON.stringify(utahMetrics)}`
			);
			assert.equal(utahMetrics.isOpen, true, 'Expected #utah disclosure to be open');
			assert.equal(
				utahMetrics.focusedIsSummary,
				true,
				`Expected keyboard focus on #utah > summary at ${viewport.width}x${viewport.height}, got ${JSON.stringify(utahMetrics)}`
			);
			assert.ok(
				utahMetrics.clearance >= 8,
				`Expected #utah summary >= 8px below .microsite-nav-shell at ${viewport.width}x${viewport.height}, got ${utahMetrics.clearance}px (summaryTop=${utahMetrics.summaryTop}, headerBottom=${utahMetrics.headerBottom})`
			);
		}

		// Criterion 4: Clear law search after UT or Virginia and Show all states after zero-match query leave only #alabama open
		await page.locator('button[aria-label="Clear law search"]').click();
		const afterClearUtah = await page.evaluate(() => {
			const rows = Array.from(document.querySelectorAll('.laws-directory-list details.law-entry'));
			return {
				total: rows.length,
				openIds: rows.filter((el) => el.hasAttribute('open')).map((el) => el.id)
			};
		});
		assert.equal(afterClearUtah.total, 51);
		assert.deepEqual(afterClearUtah.openIds, ['alabama']);

		const lawSearchInput = page.locator('.laws-directory-search input[type="search"]');
		await lawSearchInput.fill('Virginia');
		await page.locator('#virginia > summary').click();
		await page.locator('button[aria-label="Clear law search"]').click();
		const afterClearVirginia = await page.evaluate(() => {
			const rows = Array.from(document.querySelectorAll('.laws-directory-list details.law-entry'));
			return {
				total: rows.length,
				openIds: rows.filter((el) => el.hasAttribute('open')).map((el) => el.id)
			};
		});
		assert.equal(afterClearVirginia.total, 51);
		assert.deepEqual(afterClearVirginia.openIds, ['alabama']);

		await lawSearchInput.fill('zzznomatch');
		await page.locator('.laws-directory-empty button', { hasText: 'Show all states' }).click();
		const afterShowAllStates = await page.evaluate(() => {
			const rows = Array.from(document.querySelectorAll('.laws-directory-list details.law-entry'));
			return {
				total: rows.length,
				openIds: rows.filter((el) => el.hasAttribute('open')).map((el) => el.id)
			};
		});
		assert.equal(afterShowAllStates.total, 51);
		assert.deepEqual(afterShowAllStates.openIds, ['alabama']);

		// In-page hashchange navigation to #colorado also clears .microsite-nav-shell and focuses #colorado > summary
		await page.evaluate(() => {
			window.location.hash = '#colorado';
		});
		await page.waitForFunction(
			() => document.activeElement === document.querySelector('#colorado > summary'),
			null,
			{ timeout: 5_000 }
		);
		const coloradoHashMetrics = await page.evaluate(() => {
			const header = document.querySelector('.microsite-nav-shell');
			const summary = document.querySelector('#colorado > summary');
			const details = document.getElementById('colorado');
			if (!header || !summary || !details) return null;
			return {
				clearance: summary.getBoundingClientRect().top - header.getBoundingClientRect().bottom,
				isOpen: details.hasAttribute('open'),
				focusedIsSummary: document.activeElement === summary
			};
		});
		assert.ok(coloradoHashMetrics, 'Expected #colorado > summary after hashchange');
		assert.equal(coloradoHashMetrics.isOpen, true);
		assert.equal(coloradoHashMetrics.focusedIsSummary, true);
		assert.ok(
			coloradoHashMetrics.clearance >= 8,
			`Expected #colorado summary >= 8px below .microsite-nav-shell on hashchange, got ${coloradoHashMetrics.clearance}px`
		);

		// Criterion 2 & 3: Anchor links (#follow, #membership, #donate, #contact, #rides-widget) keep 100% of target headings visible
		/**
		 * @param {string} targetSelector
		 * @param {string} headingSelector
		 */
		const measureAnchorHeadingVisibility = async (targetSelector, headingSelector) => {
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
			return page.evaluate(
				({ targetSel, headingSel }) => {
					const header = document.querySelector('.microsite-nav-shell');
					const section = document.querySelector(targetSel);
					const heading = document.querySelector(headingSel);
					if (!header || !section || !heading) return null;
					const headerRect = header.getBoundingClientRect();
					const sectionRect = section.getBoundingClientRect();
					const headingRect = heading.getBoundingClientRect();
					return {
						headerBottom: headerRect.bottom,
						sectionTop: sectionRect.top,
						headingTop: headingRect.top,
						headingBottom: headingRect.bottom,
						viewportHeight: window.innerHeight,
						opacity: getComputedStyle(section).opacity
					};
				},
				{ targetSel: targetSelector, headingSel: headingSelector }
			);
		};

		for (const joinRoute of ['/3feetplease/join', '/biketempe/join']) {
			await page.setViewportSize({ width: 390, height: 844 });
			await gotoShellReady(joinRoute);
			for (const [hash, headingId] of [
				['#follow', '#join-email-heading'],
				['#membership', '#join-membership-heading'],
				['#donate', '#join-donate-heading'],
				['#contact', '#join-contact-heading']
			]) {
				await page.evaluate(() => window.scrollTo(0, 0));
				await page.locator(`.join-quick-jumps a[href="${hash}"]`).click();
				const metrics = await measureAnchorHeadingVisibility(hash, headingId);
				assert.ok(metrics, `Expected ${hash} and ${headingId} on ${joinRoute}`);
				assert.ok(
					metrics.sectionTop >= metrics.headerBottom,
					`Expected ${hash} top (${metrics.sectionTop}) >= headerBottom (${metrics.headerBottom}) on ${joinRoute}`
				);
				assert.ok(
					metrics.headingTop >= metrics.headerBottom &&
						metrics.headingBottom <= metrics.viewportHeight,
					`Expected 100% of ${headingId} visible below header on ${joinRoute} (headingTop=${metrics.headingTop}, headingBottom=${metrics.headingBottom}, headerBottom=${metrics.headerBottom}, viewportHeight=${metrics.viewportHeight})`
				);
			}
		}

		// /biketempe mobile menu -> Contact lands #contact below header with zero negative top overscroll and keeps lazy gallery images intact
		await page.setViewportSize({ width: 390, height: 844 });
		await gotoShellReady('/biketempe');
		const lazyGalleryAttrs = await page.evaluate(() => {
			const imgs = Array.from(document.querySelectorAll('#gallery img'));
			const sections = Array.from(
				document.querySelectorAll(".microsite-page > section:not([data-site-block-type='hero'])")
			);
			return {
				imageCount: imgs.length,
				allLazyAttr: imgs.every((img) => img.getAttribute('loading') === 'lazy'),
				contentVisibilityValues: sections.map((sec) => getComputedStyle(sec).contentVisibility)
			};
		});
		assert.ok(lazyGalleryAttrs.imageCount >= 1, 'Expected gallery images on /biketempe');
		assert.equal(lazyGalleryAttrs.allLazyAttr, true, 'Expected gallery images to stay lazy-loaded');
		assert.ok(
			lazyGalleryAttrs.contentVisibilityValues.every((value) => value !== 'auto'),
			'Expected bounded .microsite-page sections not to use content-visibility: auto placeholders'
		);

		await page.locator('button.microsite-menu-btn').click();
		await page.locator('.microsite-mobile-menu a', { hasText: 'Contact' }).click();
		const biketempeContactMetrics = await measureAnchorHeadingVisibility(
			'#contact',
			'#contact h2.contact-title'
		);
		assert.ok(biketempeContactMetrics, 'Expected #contact and h2.contact-title on /biketempe');
		assert.ok(
			biketempeContactMetrics.sectionTop >= 0,
			`Expected zero negative top overscroll on /biketempe#contact, got sectionTop=${biketempeContactMetrics.sectionTop}`
		);
		assert.ok(
			biketempeContactMetrics.sectionTop >= biketempeContactMetrics.headerBottom &&
				biketempeContactMetrics.headingTop >= biketempeContactMetrics.headerBottom &&
				biketempeContactMetrics.headingBottom <= biketempeContactMetrics.viewportHeight,
			`Expected 100% of /biketempe #contact heading visible below header (sectionTop=${biketempeContactMetrics.sectionTop}, headingTop=${biketempeContactMetrics.headingTop}, headingBottom=${biketempeContactMetrics.headingBottom}, headerBottom=${biketempeContactMetrics.headerBottom})`
		);
		assert.equal(biketempeContactMetrics.opacity, '1');

		// /biketempe/calendar -> #rides-widget leaves 100% of heading visible and keeps lazy iframe loading intact
		await gotoShellReady('/biketempe/calendar');
		await page.locator('a[href="#rides-widget"]').click();
		const calendarMetrics = await measureAnchorHeadingVisibility(
			'#rides-widget',
			'#rides-widget h2.rides-widget-title'
		);
		const calendarIframeLazy = await page
			.locator('#rides-widget iframe.rides-widget-iframe')
			.getAttribute('loading');
		assert.equal(
			calendarIframeLazy,
			'lazy',
			'Expected ride calendar iframe to keep loading="lazy"'
		);
		assert.ok(calendarMetrics, 'Expected #rides-widget heading on /biketempe/calendar');
		assert.ok(
			calendarMetrics.sectionTop >= calendarMetrics.headerBottom &&
				calendarMetrics.headingTop >= calendarMetrics.headerBottom &&
				calendarMetrics.headingBottom <= calendarMetrics.viewportHeight,
			`Expected 100% of #rides-widget heading visible below header on /biketempe/calendar (headingTop=${calendarMetrics.headingTop}, headingBottom=${calendarMetrics.headingBottom}, headerBottom=${calendarMetrics.headerBottom})`
		);

		// Criterion 5: Single-page microsite with only Home hides .microsite-menu-btn below 1024px and exposes <= 1 Primary nav landmark, while /3feetplease preserves Visit the 3fp.org community
		for (const mobileViewport of [
			{ width: 320, height: 568 },
			{ width: 390, height: 844 },
			{ width: 1023, height: 768 }
		]) {
			await page.setViewportSize(mobileViewport);
			await gotoShellReady('/madisonbikesincmadisonwi');
			const singleLinkMobileNav = await page.evaluate(() => {
				const menuBtn = document.querySelector('.microsite-menu-btn');
				const themeBtn = document.querySelector('.microsite-theme-btn');
				const primaryNavs = Array.from(document.querySelectorAll('nav[aria-label="Primary"]'));
				const visiblePrimaryNavs = primaryNavs.filter(
					(nav) => getComputedStyle(nav).display !== 'none'
				);
				return {
					hasMenuBtn: Boolean(menuBtn),
					hasThemeBtn: Boolean(themeBtn && getComputedStyle(themeBtn).display !== 'none'),
					visiblePrimaryNavCount: visiblePrimaryNavs.length
				};
			});
			assert.equal(
				singleLinkMobileNav.hasMenuBtn,
				false,
				`Expected .microsite-menu-btn to be hidden on single-link microsite at ${mobileViewport.width}x${mobileViewport.height}`
			);
			assert.equal(
				singleLinkMobileNav.hasThemeBtn,
				true,
				'Expected theme toggle to remain visible'
			);
			assert.ok(
				singleLinkMobileNav.visiblePrimaryNavCount <= 1,
				`Expected at most 1 visible Primary nav landmark, got ${singleLinkMobileNav.visiblePrimaryNavCount}`
			);
		}

		await page.setViewportSize({ width: 1280, height: 800 });
		await gotoShellReady('/madisonbikesincmadisonwi');
		const singleLinkDesktopNav = await page.evaluate(() => {
			const primaryNavs = Array.from(document.querySelectorAll('nav[aria-label="Primary"]')).filter(
				(nav) => getComputedStyle(nav).display !== 'none'
			);
			return {
				visiblePrimaryNavCount: primaryNavs.length,
				links: primaryNavs.flatMap((nav) =>
					Array.from(nav.querySelectorAll('a')).map((a) => a.textContent?.trim() || '')
				)
			};
		});
		assert.equal(singleLinkDesktopNav.visiblePrimaryNavCount, 0);
		assert.deepEqual(singleLinkDesktopNav.links, []);

		await page.setViewportSize({ width: 390, height: 844 });
		await gotoShellReady('/3feetplease');
		await page.locator('button.microsite-menu-btn').click();
		const flagshipMobileMenu = await page.evaluate(() => {
			const communityLink = document.querySelector(
				'.microsite-mobile-menu a.microsite-mobile-community-link'
			);
			const primaryNavs = Array.from(document.querySelectorAll('nav[aria-label="Primary"]')).filter(
				(nav) => getComputedStyle(nav).display !== 'none'
			);
			return {
				communityText: communityLink?.textContent?.trim() || '',
				visiblePrimaryNavCount: primaryNavs.length
			};
		});
		assert.equal(flagshipMobileMenu.communityText, 'Visit the 3fp.org community');
		assert.equal(flagshipMobileMenu.visiblePrimaryNavCount, 1);
	} finally {
		await context.close();
	}
});

test('Playwright verifies >=44px microsite header buttons, events/join action links, desktop header guard, and gallery lightbox scroll lock across themes', async (t) => {
	assert.ok(sharedHarness, 'Expected shared harness');
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const samplePhotoBucket = {
		id: 'bucket-touch-lightbox',
		name: 'Community Rides',
		image_assets: Array.from({ length: 12 }, (_, index) => ({
			id: `photo-touch-${index + 1}`,
			title: `Community Ride Photo ${index + 1}`,
			href: index % 2 === 0 ? SVG_DATA_COVER : SVG_DATA_LOGO
		}))
	};

	const tbagGroup = {
		id: 'group-biketempe-touch',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		is_published: true,
		cover_photo_url: SVG_DATA_COVER,
		logo_url: SVG_DATA_LOGO,
		public_contact_email: 'info@biketempe.org',
		social_links: {
			instagram: 'https://www.instagram.com/tempebicycleactiongroup/'
		}
	};
	const tbagConfig = buildTempeBicycleActionGroupSite(tbagGroup);
	const tbagHomePage = tbagConfig.site_pages[0];
	const tbagCalendarPage =
		tbagConfig.site_pages.find((entry) => entry.slug === 'calendar') || tbagHomePage;
	const tbagBaseSite = {
		group: tbagGroup,
		siteConfig: tbagConfig,
		basePath: '/biketempe',
		announcementIsActive: false,
		taxonomy: { audiences: ['All riders'], disciplines: ['Urban'], skills: ['All levels'] },
		rides: [
			{
				id: 'ride-tbag-1',
				slug: 'tempe-town-lake-sunset',
				title: 'Tempe Town Lake Sunset Loop',
				nextOccurrenceStart: '2026-12-14T23:30:00Z',
				summary: '4:30 PM · Tempe Beach Park'
			}
		],
		volunteerEvents: [
			{
				id: 'vol-tbag-1',
				slug: 'mill-ave-safety-audit',
				title: 'Mill Ave Bikeway Safety Audit',
				event_start: '2026-12-21T16:00:00Z',
				summary: '9:00 AM · 5th St & Mill Ave'
			}
		],
		newsPosts: [
			{
				id: 'tbag-news-touch-1',
				slug: 'tempe-bike-count',
				title: 'Tempe Bike Count Volunteers Needed',
				preview_text: 'Sign up for a two-hour shift.',
				published_at: '2026-05-01T15:00:00Z'
			}
		],
		instagramPosts: [],
		photoBucket: samplePhotoBucket,
		assetBuckets: [],
		contactLinks: [
			{ key: 'email', href: 'mailto:info@biketempe.org', label: 'info@biketempe.org' }
		],
		storyParagraphs: [tbagConfig.home_intro],
		actions: [],
		trust: { isClaimed: true, ownerCount: 1 },
		donationEnabled: true
	};

	const tbagHomeTouchFixture = {
		__shellRoute: 'home',
		site: {
			...tbagBaseSite,
			siteConfig: { ...tbagConfig, page_blocks: tbagHomePage.blocks }
		},
		currentPage: tbagHomePage
	};
	const tbagCalendarTouchFixture = {
		__shellRoute: 'subpage',
		site: {
			...tbagBaseSite,
			siteConfig: { ...tbagConfig, page_blocks: tbagCalendarPage.blocks }
		},
		currentPage: tbagCalendarPage
	};
	const tbagGalleryTouchFixture = {
		__shellRoute: 'gallery',
		site: tbagBaseSite,
		currentPage: tbagHomePage
	};

	const flagshipHomeTouchFixture = buildMicrositeFixture({
		slug: '3feetplease',
		isAdvocacy: true
	});
	flagshipHomeTouchFixture.__shellRoute = 'home';
	flagshipHomeTouchFixture.site.basePath = '/3feetplease';
	flagshipHomeTouchFixture.site.photoBucket = samplePhotoBucket;
	flagshipHomeTouchFixture.currentPage = flagshipHomeTouchFixture.site.siteConfig.site_pages[0];
	flagshipHomeTouchFixture.site.siteConfig.page_blocks =
		flagshipHomeTouchFixture.currentPage.blocks;

	const flagshipJoinTouchFixture = {
		...flagshipHomeTouchFixture,
		__shellRoute: 'join',
		site: {
			...flagshipHomeTouchFixture.site,
			group: {
				...flagshipHomeTouchFixture.site.group,
				how_to_join_instructions: 'Visit [3fp.org](https://3fp.org) for details.'
			},
			trust: { isClaimed: true, ownerCount: 1 },
			donationEnabled: true
		}
	};

	const defaultClubTouchFixture = buildMicrositeFixture({
		slug: 'reston-bike-club',
		name: 'Reston Bike Club',
		photoBucket: samplePhotoBucket
	});
	defaultClubTouchFixture.__shellRoute = 'home';
	defaultClubTouchFixture.site.basePath = '/reston-bike-club';
	defaultClubTouchFixture.site.siteConfig = mergeGroupSiteConfig(
		defaultClubTouchFixture.site.siteConfig,
		{
			site_pages: [
				defaultClubTouchFixture.site.siteConfig.site_pages[0],
				{
					id: 'page-rides',
					slug: 'rides',
					title: 'Rides',
					nav_label: 'Rides',
					show_in_nav: true,
					blocks: []
				}
			]
		}
	);
	defaultClubTouchFixture.currentPage = defaultClubTouchFixture.site.siteConfig.site_pages[0];
	defaultClubTouchFixture.site.siteConfig.page_blocks = defaultClubTouchFixture.currentPage.blocks;

	sharedHarness.registerShellRoute('/touch-biketempe', tbagHomeTouchFixture);
	sharedHarness.registerShellRoute('/touch-biketempe/calendar', tbagCalendarTouchFixture);
	sharedHarness.registerShellRoute('/touch-biketempe/gallery', tbagGalleryTouchFixture);
	sharedHarness.registerShellRoute('/touch-3feetplease', flagshipHomeTouchFixture);
	sharedHarness.registerShellRoute('/touch-3feetplease/join', flagshipJoinTouchFixture);
	sharedHarness.registerShellRoute('/touch-default', defaultClubTouchFixture);

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		hasTouch: true,
		isMobile: true
	});

	try {
		const page = await context.newPage();
		/** @param {string} pathname */
		const gotoShellReady = async (pathname) => {
			const fullUrl = `${sharedHarness.origin}${pathname}`;
			if (page.url() === fullUrl) {
				await page.goto('about:blank');
			}
			for (let attempt = 0; attempt < 3; attempt++) {
				await page.goto(fullUrl, { waitUntil: 'domcontentloaded' });
				try {
					await page.waitForFunction(() => window.__TEST_READY === true, null, {
						timeout: 10_000
					});
					break;
				} catch (error) {
					if (attempt === 2) throw error;
				}
			}
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
		};

		// 1. Header buttons >= 44x44px with zero horizontal overflow at 320x568 and 375x667 across all themes
		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(viewport);
			for (const routePath of [
				'/touch-biketempe',
				'/touch-biketempe/calendar',
				'/touch-3feetplease',
				'/touch-default'
			]) {
				await gotoShellReady(routePath);
				const headerMetrics = await page.evaluate(() => {
					const themeBtn = document.querySelector('.microsite-theme-btn');
					const menuBtn = document.querySelector('.microsite-menu-btn');
					const themeRect = themeBtn?.getBoundingClientRect();
					const menuRect = menuBtn?.getBoundingClientRect();
					return {
						overflowX: document.documentElement.scrollWidth - window.innerWidth,
						themeWidth: themeRect?.width ?? 0,
						themeHeight: themeRect?.height ?? 0,
						menuWidth: menuRect?.width ?? 0,
						menuHeight: menuRect?.height ?? 0
					};
				});
				assert.ok(
					headerMetrics.overflowX <= 0,
					`Expected 0px horizontal overflow on ${routePath} at ${viewport.width}x${viewport.height}, got ${headerMetrics.overflowX}px`
				);
				assert.ok(
					headerMetrics.themeWidth >= 44 && headerMetrics.themeHeight >= 44,
					`Expected .microsite-theme-btn >= 44x44px on ${routePath} at ${viewport.width}x${viewport.height}, got ${headerMetrics.themeWidth}x${headerMetrics.themeHeight}`
				);
				assert.ok(
					headerMetrics.menuWidth >= 44 && headerMetrics.menuHeight >= 44,
					`Expected .microsite-menu-btn >= 44x44px on ${routePath} at ${viewport.width}x${viewport.height}, got ${headerMetrics.menuWidth}x${headerMetrics.menuHeight}`
				);
			}
		}

		// 2. Desktop header guard above 1024px on /3feetplease
		await page.setViewportSize({ width: 1280, height: 800 });
		await gotoShellReady('/touch-3feetplease');
		const desktopHeader = await page.evaluate(() => {
			const menuBtn = document.querySelector('.microsite-menu-btn');
			const communityLink = document.querySelector('.microsite-community-link');
			return {
				menuDisplay: menuBtn ? getComputedStyle(menuBtn).display : 'missing',
				communityDisplay: communityLink ? getComputedStyle(communityLink).display : 'missing',
				communityWidth: communityLink?.getBoundingClientRect().width ?? 0
			};
		});
		assert.equal(desktopHeader.menuDisplay, 'none');
		assert.notEqual(desktopHeader.communityDisplay, 'none');
		assert.ok(desktopHeader.communityWidth > 0);

		// 3. View all rides ->, Volunteer opportunities ->, and .join-inline-link >= 44px tall on mobile
		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(viewport);
			await gotoShellReady('/touch-biketempe/calendar');
			const calendarLinks = await page.evaluate(() => {
				const anchors = Array.from(document.querySelectorAll('a'));
				const ridesLink = anchors.find((a) => a.textContent?.trim() === 'View all rides →');
				const volunteerLink = anchors.find(
					(a) => a.textContent?.trim() === 'Volunteer opportunities →'
				);
				return {
					ridesHeight: ridesLink?.getBoundingClientRect().height ?? 0,
					ridesHasInlineFlex: ridesLink?.classList.contains('inline-flex') ?? false,
					ridesDisplay: ridesLink ? getComputedStyle(ridesLink).display : '',
					volunteerHeight: volunteerLink?.getBoundingClientRect().height ?? 0,
					volunteerHasInlineFlex: volunteerLink?.classList.contains('inline-flex') ?? false,
					volunteerDisplay: volunteerLink ? getComputedStyle(volunteerLink).display : ''
				};
			});
			assert.equal(calendarLinks.ridesHasInlineFlex, true);
			assert.ok(
				calendarLinks.ridesDisplay === 'inline-flex' || calendarLinks.ridesDisplay === 'flex'
			);
			assert.ok(
				calendarLinks.ridesHeight >= 44,
				`Expected View all rides link >= 44px tall at ${viewport.width}x${viewport.height}, got ${calendarLinks.ridesHeight}`
			);
			assert.equal(calendarLinks.volunteerHasInlineFlex, true);
			assert.ok(
				calendarLinks.volunteerDisplay === 'inline-flex' ||
					calendarLinks.volunteerDisplay === 'flex'
			);
			assert.ok(
				calendarLinks.volunteerHeight >= 44,
				`Expected Volunteer opportunities link >= 44px tall at ${viewport.width}x${viewport.height}, got ${calendarLinks.volunteerHeight}`
			);

			await gotoShellReady('/touch-3feetplease/join');
			const joinLinkMetrics = await page.evaluate(() => {
				const link = document.querySelector('.join-inline-link');
				if (!link) return null;
				const rect = link.getBoundingClientRect();
				const cs = getComputedStyle(link);
				return {
					height: rect.height,
					overflowWrap: cs.overflowWrap,
					overflowX: document.documentElement.scrollWidth - window.innerWidth
				};
			});
			assert.ok(joinLinkMetrics, 'Expected .join-inline-link on /touch-3feetplease/join');
			assert.ok(
				joinLinkMetrics.height >= 44,
				`Expected .join-inline-link >= 44px tall at ${viewport.width}x${viewport.height}, got ${joinLinkMetrics.height}`
			);
			assert.equal(joinLinkMetrics.overflowWrap, 'anywhere');
			assert.ok(joinLinkMetrics.overflowX <= 0);
		}

		// 4. MicrositeGalleryLightbox scroll lock & overscroll-behavior on /biketempe/gallery and /biketempe home preview
		await page.setViewportSize({ width: 375, height: 667 });
		for (const scenario of [
			{
				route: '/touch-biketempe/gallery',
				triggerSelector: '.gallery-item'
			},
			{
				route: '/touch-biketempe',
				triggerSelector: '#gallery .gallery-item'
			}
		]) {
			await gotoShellReady(scenario.route);
			await page.evaluate(() => {
				window.scrollTo(0, 260);
				document.documentElement.style.overflow = 'auto';
			});
			const scrollBeforeOpen = await page.evaluate(() => window.scrollY);
			assert.ok(scrollBeforeOpen > 0, `Expected scrollable page on ${scenario.route}`);

			await page.locator(scenario.triggerSelector).first().click();
			await page.waitForSelector('dialog.lightbox-dialog[open]');

			const openState = await page.evaluate(() => {
				const dialogEl = document.querySelector('dialog.lightbox-dialog');
				return {
					htmlInlineOverflow: document.documentElement.style.overflow,
					htmlComputedOverflow: getComputedStyle(document.documentElement).overflow,
					dialogOverscroll: dialogEl ? getComputedStyle(dialogEl).overscrollBehavior : '',
					scrollY: window.scrollY
				};
			});
			assert.equal(openState.htmlInlineOverflow, 'hidden');
			assert.equal(openState.htmlComputedOverflow, 'hidden');
			assert.equal(openState.dialogOverscroll, 'contain');

			// Wheel and touch-drag scroll gestures must not shift background window.scrollY
			await page.mouse.move(180, 320);
			await page.mouse.wheel(0, 500);
			const cdp = await context.newCDPSession(page);
			try {
				await cdp.send('Input.dispatchTouchEvent', {
					type: 'touchStart',
					touchPoints: [{ x: 180, y: 420, id: 1 }]
				});
				for (const y of [360, 300, 240, 180]) {
					await cdp.send('Input.dispatchTouchEvent', {
						type: 'touchMove',
						touchPoints: [{ x: 180, y, id: 1 }]
					});
				}
				await cdp.send('Input.dispatchTouchEvent', {
					type: 'touchEnd',
					touchPoints: []
				});
			} finally {
				await cdp.detach();
			}
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
			const scrollAfterAttempt = await page.evaluate(() => window.scrollY);
			assert.equal(
				scrollAfterAttempt - openState.scrollY,
				0,
				`Expected 0px background scroll delta while lightbox open on ${scenario.route}`
			);

			// Close via close button -> restores exact prior inline overflow ('auto') and resumes scrolling
			await page.locator('button.lightbox-close').click();
			await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
			const afterCloseButton = await page.evaluate(() => {
				const htmlInlineOverflow = document.documentElement.style.overflow;
				const beforeScroll = window.scrollY;
				window.scrollBy(0, 120);
				return {
					htmlInlineOverflow,
					scrollDelta: window.scrollY - beforeScroll
				};
			});
			assert.equal(afterCloseButton.htmlInlineOverflow, 'auto');
			assert.notEqual(
				afterCloseButton.scrollDelta,
				0,
				`Expected normal page scrolling to resume after closing lightbox on ${scenario.route}`
			);

			// Close via Escape key -> restores exact prior inline overflow ('')
			await page.evaluate(() => {
				document.documentElement.style.overflow = '';
			});
			await page.locator(scenario.triggerSelector).first().click();
			await page.waitForSelector('dialog.lightbox-dialog[open]');
			await page.keyboard.press('Escape');
			await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

			// Close via backdrop click -> restores exact prior inline overflow ('clip')
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
			});
			await page.locator(scenario.triggerSelector).first().click();
			await page.waitForSelector('dialog.lightbox-dialog[open]');
			await page.evaluate(() => {
				const dialogEl = document.querySelector('dialog.lightbox-dialog');
				dialogEl?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
			});
			await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// Close via route navigation / component unmount -> restores exact prior inline overflow ('auto')
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'auto';
			});
			await page.locator(scenario.triggerSelector).first().click();
			await page.waitForSelector('dialog.lightbox-dialog[open]');
			await page.evaluate(() => {
				/** @type {any} */ (window).__UNMOUNT_MICROSITE_SHELL?.();
			});
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'auto');
		}
	} finally {
		await context.close();
	}
});

test('hardened microsite mobile touch targets and blocks hold 44px height and zero clipping at 320px/375px while preserving 1280px desktop layout', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	// 1. 3 Feet Please Get Involved fixture with donate presets, active notice button, and sponsors block
	const getInvolvedFixture = buildMicrositeFixture({
		slug: '3feetplease',
		isAdvocacy: true,
		advocacyPageSlug: 'get-involved'
	});
	const sponsorBlock = createGroupSiteBlock('sponsors', {
		overrides: {
			eyebrow: 'Community Partners',
			title: 'Local Cycling Sponsors',
			body: 'Thank you to the bike shops and advocacy partners supporting safer streets.'
		}
	});
	getInvolvedFixture.__shellRoute = 'subpage';
	getInvolvedFixture.site.basePath = '/3feetplease';
	getInvolvedFixture.site.donationEnabled = true;
	getInvolvedFixture.site.announcementIsActive = true;
	getInvolvedFixture.site.siteConfig = {
		...getInvolvedFixture.site.siteConfig,
		microsite_notice: 'Spring safety clinics are open for registration this month.',
		microsite_notice_href: 'https://3fp.org/events/spring-clinics',
		sponsor_items: [
			{
				name: 'Desert Spokes Bicycle Collective',
				text: 'Community service and safety workshops.',
				url: 'https://example.org/desert-spokes',
				logo: SVG_DATA_LOGO
			},
			{
				name: 'East Valley Trail Alliance',
				text: 'Protected bike lane advocacy and route maps.',
				url: 'https://example.org/east-valley',
				logo: SVG_DATA_LOGO
			},
			{
				name: 'Valley Commuter Coalition',
				text: 'Lights, helmets, and youth bike rodeos.',
				url: 'https://example.org/valley-commuter',
				logo: SVG_DATA_LOGO
			}
		],
		page_blocks: [...getInvolvedFixture.currentPage.blocks, sponsorBlock]
	};
	getInvolvedFixture.currentPage = {
		...getInvolvedFixture.currentPage,
		blocks: [...getInvolvedFixture.currentPage.blocks, sponsorBlock]
	};

	// 2. Non-flagship club fixture (Oakland Bike East Bay style) with unclaimed footer bridge
	const nonFlagshipFixture = buildMicrositeFixture({
		slug: 'oakland-bike-east-bay-ca',
		name: 'Oakland Bike East Bay',
		trust: { isClaimed: false, ownerCount: 0 }
	});
	nonFlagshipFixture.__shellRoute = 'home';
	nonFlagshipFixture.site.basePath = '/oakland-bike-east-bay-ca';

	// 3. Bike Tempe Assets fixture with both matching files and matching links for ?q=bike&panel=files
	const assetsFixture = buildMicrositeFixture({
		slug: 'biketempe',
		isTbag: true,
		assetBuckets: [
			{
				id: 'bucket-resources',
				name: 'Advocacy Resources',
				slug: 'advocacy-resources',
				file_assets: [
					{
						id: 'asset-file-1',
						bucket_id: 'bucket-resources',
						title: 'Tempe Bike Map and Protected Lane Guide 2026',
						description:
							'Printable PDF showing low-stress neighborhood bikeways, multi-use paths, and downtown bike parking across Tempe.',
						file_name: 'tempe-bike-map-2026.pdf',
						mime_type: 'application/pdf',
						size_bytes: 1843200,
						created_at: '2026-03-01T12:00:00Z',
						href: 'https://3fp.org/files/tempe-bike-map-2026.pdf',
						external_url: null
					}
				],
				link_assets: [
					{
						id: 'asset-link-1',
						bucket_id: 'bucket-resources',
						title: 'Bike Tempe Route Library',
						description: 'Curated local bike routes and commuter tips.',
						file_name: null,
						mime_type: null,
						size_bytes: null,
						created_at: '2026-03-02T12:00:00Z',
						href: 'https://biketempe.org/routes',
						external_url: 'https://biketempe.org/routes'
					}
				]
			}
		]
	});
	assetsFixture.__shellRoute = 'assets';
	assetsFixture.site.basePath = '/biketempe';
	assetsFixture.site.trust = { isClaimed: true, ownerCount: 1 };

	sharedHarness.registerShellRoute('/hardened-3feetplease/get-involved', getInvolvedFixture);
	sharedHarness.registerShellRoute('/hardened-oakland', nonFlagshipFixture);
	sharedHarness.registerShellRoute('/hardened-biketempe/assets', assetsFixture);

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		hasTouch: true,
		isMobile: true
	});

	try {
		const page = await context.newPage();
		/** @param {string} pathWithQuery */
		const gotoReady = async (pathWithQuery) => {
			await page.goto(`${sharedHarness.origin}${pathWithQuery}`, { waitUntil: 'domcontentloaded' });
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 10_000 });
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
			);
		};

		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 },
			{ width: 390, height: 844 }
		]) {
			await page.setViewportSize(viewport);

			// Get Involved: microsite-mark, notice-btn, donate-presets, sponsor-grid
			await gotoReady('/hardened-3feetplease/get-involved');
			const getInvolvedMetrics = await page.evaluate(() => {
				const mark = document.querySelector('a.microsite-mark');
				const markImg = mark?.querySelector('img');
				const noticeBtn = document.querySelector('a.notice-btn');
				const presetsWrap = document.querySelector('.donate-presets');
				const donateSection = document.querySelector('.donate-section');
				const presetBtns = Array.from(document.querySelectorAll('button.donate-preset'));
				const sponsorSection = document.querySelector('.sponsor-section');
				const sponsorItems = Array.from(
					document.querySelectorAll('.sponsor-grid .sponsor-item-link, .sponsor-grid .sponsor-item')
				);
				const sponsorStyle = sponsorSection ? getComputedStyle(sponsorSection) : null;
				const sponsorRect = sponsorSection?.getBoundingClientRect() || null;
				const sponsorInnerRight =
					sponsorRect && sponsorStyle
						? sponsorRect.right - parseFloat(sponsorStyle.paddingRight || '0')
						: 0;
				const sponsorInnerWidth =
					sponsorRect && sponsorStyle
						? sponsorRect.width -
							parseFloat(sponsorStyle.paddingLeft || '0') -
							parseFloat(sponsorStyle.paddingRight || '0')
						: 0;
				const donateRect = donateSection?.getBoundingClientRect() || null;
				return {
					overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					markHeight: mark?.getBoundingClientRect().height || 0,
					markImgHeight: markImg?.getBoundingClientRect().height || 0,
					noticeBtnHeight: noticeBtn?.getBoundingClientRect().height || 0,
					presetsFlexWrap: presetsWrap ? getComputedStyle(presetsWrap).flexWrap : '',
					presetMetrics: presetBtns.map((btn) => {
						const r = btn.getBoundingClientRect();
						return {
							height: r.height,
							right: r.right,
							exceedsSectionRight: donateRect ? r.right > donateRect.right + 1 : true
						};
					}),
					sponsorInnerWidth,
					sponsorInnerRight,
					sponsorMetrics: sponsorItems.map((item) => {
						const r = item.getBoundingClientRect();
						return { width: r.width, right: r.right };
					})
				};
			});

			assert.ok(
				getInvolvedMetrics.overflowX <= 0,
				`Expected no horizontal overflow on get-involved at ${viewport.width}px, got ${getInvolvedMetrics.overflowX}`
			);
			assert.ok(
				getInvolvedMetrics.markHeight >= 44,
				`Expected .microsite-mark >= 44px at ${viewport.width}px, got ${getInvolvedMetrics.markHeight}`
			);
			assert.ok(
				getInvolvedMetrics.markImgHeight >= 39 && getInvolvedMetrics.markImgHeight <= 41,
				`Expected 40px logo image inside .microsite-mark, got ${getInvolvedMetrics.markImgHeight}`
			);
			assert.ok(
				getInvolvedMetrics.noticeBtnHeight >= 44,
				`Expected .notice-btn >= 44px at ${viewport.width}px, got ${getInvolvedMetrics.noticeBtnHeight}`
			);
			assert.equal(getInvolvedMetrics.presetsFlexWrap, 'wrap');
			assert.ok(getInvolvedMetrics.presetMetrics.length >= 4);
			for (const preset of getInvolvedMetrics.presetMetrics) {
				assert.ok(
					preset.height >= 44,
					`Expected .donate-preset >= 44px at ${viewport.width}px, got ${preset.height}`
				);
				assert.equal(
					preset.exceedsSectionRight,
					false,
					`Expected .donate-preset not to crowd/exceed right container edge at ${viewport.width}px`
				);
			}
			assert.ok(getInvolvedMetrics.sponsorMetrics.length >= 3);
			for (const item of getInvolvedMetrics.sponsorMetrics) {
				assert.ok(
					item.width <= getInvolvedMetrics.sponsorInnerWidth + 1,
					`Expected .sponsor-grid item width (${item.width}) <= .sponsor-section inner width (${getInvolvedMetrics.sponsorInnerWidth}) at ${viewport.width}px`
				);
				assert.ok(
					item.right <= getInvolvedMetrics.sponsorInnerRight + 1,
					`Expected .sponsor-grid item right (${item.right}) <= .sponsor-section inner right (${getInvolvedMetrics.sponsorInnerRight}) at ${viewport.width}px`
				);
			}

			// Non-flagship footer: .footer-brand >= 44px and zero overflow
			await gotoReady('/hardened-oakland');
			const footerMetrics = await page.evaluate(() => {
				const brands = Array.from(document.querySelectorAll('footer.site-footer a.footer-brand'));
				return {
					overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					brandHeights: brands.map((el) => el.getBoundingClientRect().height),
					brandMaxRight: Math.max(...brands.map((el) => el.getBoundingClientRect().right), 0)
				};
			});
			assert.ok(
				footerMetrics.overflowX <= 0,
				`Expected no horizontal overflow on non-flagship club at ${viewport.width}px, got ${footerMetrics.overflowX}`
			);
			assert.ok(
				footerMetrics.brandHeights.length >= 2,
				'Expected non-flagship .footer-brand links'
			);
			for (const h of footerMetrics.brandHeights) {
				assert.ok(h >= 44, `Expected .footer-brand >= 44px at ${viewport.width}px, got ${h}`);
			}
			assert.ok(footerMetrics.brandMaxRight <= viewport.width + 1);

			// Bike Tempe Assets: .cross-panel-link >= 44px and .resource-row.file-row stacks vertically
			await gotoReady('/hardened-biketempe/assets?q=bike&panel=files');
			const assetsMetrics = await page.evaluate(() => {
				const crossLink = document.querySelector('a.cross-panel-link');
				const fileRow = document.querySelector('a.resource-row.file-row');
				const textCol = fileRow?.querySelector(':scope > div');
				const actionLabel = fileRow?.querySelector('.file-action-label');
				const rowStyle = fileRow ? getComputedStyle(fileRow) : null;
				const rowRect = fileRow?.getBoundingClientRect() || null;
				const rowInnerWidth =
					rowRect && rowStyle
						? rowRect.width -
							parseFloat(rowStyle.paddingLeft || '0') -
							parseFloat(rowStyle.paddingRight || '0') -
							parseFloat(rowStyle.borderLeftWidth || '0') -
							parseFloat(rowStyle.borderRightWidth || '0')
						: 0;
				return {
					overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					crossLinkDisplay: crossLink ? getComputedStyle(crossLink).display : '',
					crossLinkHeight: crossLink?.getBoundingClientRect().height || 0,
					rowInnerWidth,
					textRect: textCol?.getBoundingClientRect().toJSON() || null,
					actionRect: actionLabel?.getBoundingClientRect().toJSON() || null
				};
			});
			assert.ok(
				assetsMetrics.overflowX <= 0,
				`Expected no horizontal overflow on assets at ${viewport.width}px, got ${assetsMetrics.overflowX}`
			);
			assert.equal(assetsMetrics.crossLinkDisplay, 'inline-flex');
			assert.ok(
				assetsMetrics.crossLinkHeight >= 44,
				`Expected .cross-panel-link >= 44px at ${viewport.width}px, got ${assetsMetrics.crossLinkHeight}`
			);
			assert.ok(assetsMetrics.textRect && assetsMetrics.actionRect);
			assert.ok(
				assetsMetrics.actionRect.top >= assetsMetrics.textRect.bottom - 1,
				`Expected .file-action-label to stack below text column at ${viewport.width}px`
			);
			assert.ok(
				assetsMetrics.textRect.width >= assetsMetrics.rowInnerWidth - 2,
				`Expected file-row text column (${assetsMetrics.textRect.width}) to span full card width (${assetsMetrics.rowInnerWidth}) at ${viewport.width}px`
			);
		}

		// Desktop (1280x800): preserve horizontal alignment for donate presets, sponsor grids, file rows, and footer links
		await page.setViewportSize({ width: 1280, height: 800 });

		await gotoReady('/hardened-3feetplease/get-involved');
		const desktopGetInvolved = await page.evaluate(() => {
			const presets = Array.from(document.querySelectorAll('button.donate-preset')).map((el) =>
				el.getBoundingClientRect()
			);
			const sponsors = Array.from(
				document.querySelectorAll('.sponsor-grid .sponsor-item-link, .sponsor-grid .sponsor-item')
			).map((el) => el.getBoundingClientRect());
			return {
				presetTopSpread:
					presets.length > 1
						? Math.max(...presets.map((r) => r.top)) - Math.min(...presets.map((r) => r.top))
						: 0,
				distinctSponsorLefts: new Set(sponsors.map((r) => Math.round(r.left))).size
			};
		});
		assert.ok(
			desktopGetInvolved.presetTopSpread <= 2,
			`Expected desktop donate presets on one horizontal row, got spread ${desktopGetInvolved.presetTopSpread}`
		);
		assert.ok(
			desktopGetInvolved.distinctSponsorLefts >= 2,
			`Expected desktop sponsor grid multi-column layout, got ${desktopGetInvolved.distinctSponsorLefts} column(s)`
		);

		await gotoReady('/hardened-biketempe/assets?q=bike&panel=files');
		const desktopAssets = await page.evaluate(() => {
			const fileRow = document.querySelector('a.resource-row.file-row');
			const textCol = fileRow?.querySelector(':scope > div');
			const actionLabel = fileRow?.querySelector('.file-action-label');
			return {
				flexDirection: fileRow ? getComputedStyle(fileRow).flexDirection : '',
				textRight: textCol?.getBoundingClientRect().right || 0,
				actionLeft: actionLabel?.getBoundingClientRect().left || 0
			};
		});
		assert.equal(desktopAssets.flexDirection, 'row');
		assert.ok(
			desktopAssets.actionLeft >= desktopAssets.textRight - 1,
			`Expected desktop file-row action label beside text column, got actionLeft=${desktopAssets.actionLeft}, textRight=${desktopAssets.textRight}`
		);

		await gotoReady('/hardened-oakland');
		const desktopFooter = await page.evaluate(() => {
			const text = document.querySelector('footer.site-footer .footer-powered-text');
			const brands = Array.from(document.querySelectorAll('footer.site-footer a.footer-brand'));
			const textRect = text?.getBoundingClientRect();
			const brandRects = brands.map((el) => el.getBoundingClientRect());
			return {
				textCenterY: textRect ? textRect.top + textRect.height / 2 : 0,
				brandCentersY: brandRects.map((r) => r.top + r.height / 2)
			};
		});
		for (const centerY of desktopFooter.brandCentersY) {
			assert.ok(
				Math.abs(centerY - desktopFooter.textCenterY) <= 4,
				`Expected desktop footer links horizontally aligned with footer text`
			);
		}
	} finally {
		await context.close();
	}
});
