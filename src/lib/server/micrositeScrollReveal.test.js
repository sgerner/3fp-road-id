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
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const SCROLL_REVEAL_SOURCE_PATH = resolve(ROOT_DIR, 'src/lib/microsites/scrollReveal.js');
const MICROSITE_LAYOUT_SOURCE_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/+layout.svelte');
const VIRTUAL_HARNESS_ID = '/__virtual_scroll_reveal_harness.svelte';
const VIRTUAL_HARNESS_RESOLVED = resolve(
	ROOT_DIR,
	'src/routes/[siteSlug]/__virtual_scroll_reveal_harness.svelte'
);
const VIRTUAL_CLIENT_SHELL_ID = '/__virtual_scroll_reveal_client_shell.svelte';
const VIRTUAL_CLIENT_SHELL_RESOLVED = resolve(
	ROOT_DIR,
	'src/routes/[siteSlug]/__virtual_scroll_reveal_client_shell.svelte'
);

const SVG_DATA_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#155e75"/><circle cx="400" cy="300" r="140" fill="#c4d32d"/></svg>'
	);

const SVG_DATA_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="24" fill="#c4d32d"/><circle cx="64" cy="64" r="34" fill="#0b2533"/></svg>'
	);

function buildAdvocacySiteFixture({ pageSlug = '' } = {}) {
	const group = {
		id: 'group-3fp',
		slug: '3-feet-please',
		microsite_slug: '3-feet-please',
		name: '3 Feet Please',
		city: 'Tempe',
		state_region: 'AZ',
		cover_photo_url: SVG_DATA_IMAGE,
		logo_url: SVG_DATA_LOGO,
		public_contact_email: 'hi@3fp.org',
		website_url: 'https://3fp.org'
	};
	const siteConfig = buildThreeFeetPleaseSite({ group });
	const currentPage = pageSlug
		? siteConfig.site_pages.find((candidate) => candidate.slug === pageSlug) ||
			siteConfig.site_pages[0]
		: siteConfig.site_pages[0];

	const galleryAssets = Array.from({ length: 6 }, (_, index) => ({
		id: `advocacy-photo-${index + 1}`,
		title: `Safe passing jersey photo ${index + 1}`,
		href: SVG_DATA_IMAGE,
		mime_type: 'image/svg+xml'
	}));

	return {
		isMicrosite: true,
		pathname: pageSlug ? `/3-feet-please/${pageSlug}` : '/3-feet-please',
		site: {
			group,
			siteConfig: {
				...siteConfig,
				page_blocks: currentPage.blocks
			},
			basePath: '/3-feet-please',
			announcementIsActive: false,
			taxonomy: {
				audiences: ['All road users'],
				disciplines: ['Advocacy'],
				skills: ['All levels']
			},
			rides: [],
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket: {
				slug: 'photos',
				name: 'Photos',
				asset_count: galleryAssets.length,
				image_assets: galleryAssets
			},
			assetBuckets: [],
			contactLinks: [{ key: 'email', label: 'Email', href: 'mailto:hi@3fp.org' }],
			storyParagraphs: ['Making roads safer for cyclists through education, advocacy, and action.'],
			actions: [{ label: 'State Laws', href: '/3-feet-please/laws', external: false }]
		},
		currentPage
	};
}

function buildPartnerSiteFixture({ postCount = 48, photoCount = 12, assetCount = 10 } = {}) {
	const slug = 'tempe-bicycle-action-group';
	const group = {
		id: `group-${slug}`,
		slug,
		microsite_slug: slug,
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		cover_photo_url: SVG_DATA_IMAGE,
		logo_url: SVG_DATA_LOGO,
		public_contact_email: 'info@biketempe.example.org',
		website_url: 'https://3fp.org/tempe-bicycle-action-group',
		accepts_donations: true
	};

	const siteConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
		site_title: group.name,
		site_tagline: 'Advocating for safer, more connected bicycling across Tempe.',
		site_variant: 'tbag',
		sections: {
			news: true,
			gallery: true,
			contact: true
		}
	});

	const posts = Array.from({ length: postCount }, (_, index) => ({
		id: `post-${index + 1}`,
		slug: `tempe-bike-update-${index + 1}`,
		title: `Tempe Bike Count & Street Safety Update #${index + 1}`,
		published_at: '2026-05-15T12:00:00.000Z',
		source_url: `https://www.biketempe.org/archive/post-${index + 1}`,
		preview_text:
			'Volunteers counted riders at neighborhood intersections, reviewed protected bike lane buffers, and shared upcoming council agenda items for safer crossings across Tempe.'
	}));

	const galleryImages = Array.from({ length: photoCount }, (_, index) => ({
		id: `photo-${index + 1}`,
		title: `Community ride photo ${index + 1}`,
		href: SVG_DATA_IMAGE,
		mime_type: 'image/svg+xml'
	}));

	const linkAssets = Array.from({ length: assetCount }, (_, index) => ({
		id: `link-${index + 1}`,
		title: `Tempe Bikeway Map & Corridor Study ${index + 1}`,
		description: 'Official corridor map, crossing counts, and safe route notes.',
		href: `https://example.org/resources/corridor-${index + 1}`
	}));

	const fileAssets = Array.from({ length: assetCount }, (_, index) => ({
		id: `file-${index + 1}`,
		title: `Annual Volunteer Count Packet ${index + 1}`,
		file_name: `tempe-bike-count-${index + 1}.pdf`,
		mime_type: 'application/pdf',
		sizeLabel: '420 KB',
		createdLabel: 'May 2026',
		href: `https://example.org/files/tempe-bike-count-${index + 1}.pdf`
	}));

	return {
		isMicrosite: true,
		pathname: `/${slug}/updates`,
		site: {
			group,
			siteConfig,
			basePath: `/${slug}`,
			announcementIsActive: false,
			donationsEnabled: true,
			membershipProgram: null,
			membershipTiers: [],
			taxonomy: {
				audiences: ['Commuters & families'],
				disciplines: ['Advocacy', 'Urban'],
				skills: ['All levels']
			},
			rides: [],
			volunteerEvents: [],
			newsPosts: posts.slice(0, 3),
			instagramPosts: [],
			photoBucket: {
				slug: 'photos',
				name: 'Photos',
				asset_count: galleryImages.length,
				image_assets: galleryImages
			},
			assetBuckets: [
				{
					slug: 'documents',
					name: 'Advocacy Resources',
					asset_count: linkAssets.length + fileAssets.length,
					link_assets: linkAssets,
					file_assets: fileAssets
				}
			],
			contactLinks: [
				{ key: 'email', label: 'Email organizers', href: 'mailto:info@biketempe.example.org' },
				{ key: 'website', label: 'Website', href: 'https://3fp.org/tempe-bicycle-action-group' }
			],
			storyParagraphs: ['Advocating for safer streets in Tempe.'],
			actions: [{ label: 'Follow updates', href: `/${slug}/join`, external: false }]
		},
		currentPage: siteConfig.site_pages[0],
		posts,
		openPost: null,
		initialOpenSlug: '',
		totalCount: posts.length,
		page: 1,
		pageSize: 60,
		search: ''
	};
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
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
		return await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/**
 * Collects stylesheet module URLs from Vite's module graph so SSR / no-JS pages receive full styles.
 *
 * @param {import('vite').ViteDevServer} vite
 * @param {string[]} entryUrls
 */
async function collectStylesheetHrefs(vite, entryUrls) {
	/** @type {Set<string>} */
	const visited = new Set();
	/** @type {Set<string>} */
	const cssHrefs = new Set(['/src/app.css']);

	/**
	 * @param {string} url
	 */
	async function walk(url) {
		const mod = await vite.moduleGraph.getModuleByUrl(url);
		if (!mod || visited.has(mod.id || url)) return;
		visited.add(mod.id || url);
		if (mod.url && (mod.url.endsWith('.css') || mod.url.includes('&lang.css'))) {
			cssHrefs.add(mod.url);
		}
		for (const imported of mod.importedModules) {
			if (imported.url) await walk(imported.url);
		}
	}

	for (const entryUrl of entryUrls) {
		await walk(entryUrl);
	}
	return Array.from(cssHrefs);
}

/** @type {any} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					const fallback = globalThis.__SSR_PATHNAME || '/';
					const href = globalThis.location?.href ?? ('http://127.0.0.1' + fallback);
					return new URL(href);
				}
			};
		`,
		'$app/navigation': `
			export async function goto() {}
		`,
		'virtual:scroll-reveal-client': `
			import { mount, unmount } from 'svelte';
			import '/src/app.css';
			import ClientShell from '${VIRTUAL_CLIENT_SHELL_ID}';
			const routeModules = {
				home: () => import('/src/routes/[siteSlug]/+page.svelte'),
				subpage: () => import('/src/routes/[siteSlug]/[pageSlug]/+page.svelte'),
				updates: () => import('/src/routes/[siteSlug]/updates/+page.svelte'),
				gallery: () => import('/src/routes/[siteSlug]/gallery/+page.svelte'),
				assets: () => import('/src/routes/[siteSlug]/assets/+page.svelte'),
				join: () => import('/src/routes/[siteSlug]/join/+page.svelte')
			};
			const loader = routeModules[window.__FIXTURE_ROUTE] || routeModules.home;
			const { default: PageComponent } = await loader();
			const target = document.getElementById('app');
			target.innerHTML = '';
			const instance = mount(ClientShell, {
				target,
				props: {
					PageComponent,
					data: window.__FIXTURE_DATA
				}
			});
			window.__UNMOUNT_HARNESS = () => unmount(instance);
			await new Promise((resolveFrame) =>
				requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
			);
			window.__TEST_READY = true;
		`
	};

	const clientShellSvelteSource = `<script>
	import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';

	let { PageComponent, data } = $props();
</script>

<MicrositeLayout {data}>
	<PageComponent {data} />
</MicrositeLayout>
`;

	const harnessSvelteSource = `<script>
	import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
	import HomePage from '/src/routes/[siteSlug]/+page.svelte';
	import SubPage from '/src/routes/[siteSlug]/[pageSlug]/+page.svelte';
	import UpdatesPage from '/src/routes/[siteSlug]/updates/+page.svelte';
	import GalleryPage from '/src/routes/[siteSlug]/gallery/+page.svelte';
	import AssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
	import JoinPage from '/src/routes/[siteSlug]/join/+page.svelte';

	let { route = 'home', data } = $props();
</script>

<MicrositeLayout {data}>
	{#if route === 'subpage'}
		<SubPage {data} />
	{:else if route === 'updates'}
		<UpdatesPage {data} />
	{:else if route === 'gallery'}
		<GalleryPage {data} />
	{:else if route === 'assets'}
		<AssetsPage {data} />
	{:else if route === 'join'}
		<JoinPage {data} />
	{:else}
		<HomePage {data} />
	{/if}
</MicrositeLayout>
`;

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-scroll-reveal-'));
	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end();
	};
	const server = http.createServer((req, res) => requestListener(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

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
				'src/routes/[siteSlug]/+layout.svelte',
				'src/routes/[siteSlug]/+page.svelte',
				'src/routes/[siteSlug]/[pageSlug]/+page.svelte',
				'src/routes/[siteSlug]/updates/+page.svelte',
				'src/routes/[siteSlug]/gallery/+page.svelte',
				'src/routes/[siteSlug]/assets/+page.svelte',
				'src/routes/[siteSlug]/join/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'scroll-reveal-test-virtual-entries',
				resolveId(id) {
					if (id === VIRTUAL_HARNESS_ID) return VIRTUAL_HARNESS_RESOLVED;
					if (id === VIRTUAL_CLIENT_SHELL_ID) return VIRTUAL_CLIENT_SHELL_RESOLVED;
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id === VIRTUAL_HARNESS_RESOLVED) return harnessSvelteSource;
					if (id === VIRTUAL_CLIENT_SHELL_RESOLVED) return clientShellSvelteSource;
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

	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: HarnessComponent } = await vite.ssrLoadModule(VIRTUAL_HARNESS_ID);
	const ssrCssHrefs = await collectStylesheetHrefs(vite, [
		'/src/routes/[siteSlug]/+layout.svelte',
		'/src/routes/[siteSlug]/+page.svelte',
		'/src/routes/[siteSlug]/updates/+page.svelte',
		'/src/routes/[siteSlug]/gallery/+page.svelte',
		'/src/routes/[siteSlug]/assets/+page.svelte',
		'/src/routes/[siteSlug]/join/+page.svelte'
	]);
	await vite.waitForRequestsIdle?.();

	const fixtures = new Map();
	let nextFixtureId = 1;
	/**
	 * @param {{ route: string, data: Record<string, any> }} payload
	 */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	requestListener = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/microsite-route') {
				const id = url.searchParams.get('id') || '';
				const noJs = url.searchParams.get('nojs') === '1';
				const fixture = fixtures.get(id) || { route: 'home', data: {} };
				/** @type {any} */ (globalThis).__SSR_PATHNAME = fixture.data?.pathname || '/';
				const rendered = noJs
					? render(HarnessComponent, {
							props: {
								route: fixture.route,
								data: fixture.data
							}
						})
					: null;

				const serializedData = JSON.stringify(fixture.data).replace(/</g, '\\u003c');
				const serializedRoute = JSON.stringify(fixture.route);
				const styleLinks = noJs
					? ssrCssHrefs.map((href) => `<link rel="stylesheet" href="${href}" />`).join('\n\t')
					: '';

				const rawHtml = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	${styleLinks}
	${rendered?.head || ''}
</head>
<body style="margin:0">
	<div id="app">${noJs ? rendered?.body || '' : ''}</div>
	${
		noJs
			? ''
			: `<script>window.__FIXTURE_ROUTE = ${serializedRoute}; window.__FIXTURE_DATA = ${serializedData};</script>
	<script type="module" src="/@id/__x00__virtual:scroll-reveal-client"></script>`
	}
</body>
</html>`;

				const html = noJs ? rawHtml : await vite.transformIndexHtml(url.pathname, rawHtml);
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

	/** @type {import('playwright').Browser | null} */
	let sharedBrowser = null;

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		/** @param {any} t */
		async getBrowser(t) {
			if (!sharedBrowser || !sharedBrowser.isConnected()) {
				sharedBrowser = await launchChromiumOrSkip(t);
			}
			return sharedBrowser;
		},
		async close() {
			if (sharedBrowser) {
				await sharedBrowser.close().catch(() => {});
				sharedBrowser = null;
			}
			await vite.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
	};
});

/**
 * Navigates a Playwright page to a harness URL, retrying if Vite pre-bundling reloads a dependency.
 *
 * @param {import('playwright').Page} page
 * @param {string} url
 */
async function gotoReadyPage(page, url) {
	/** @type {string[]} */
	const pageErrors = [];
	let sawOutdatedOptimizeDep = false;
	/** @param {Error} err */
	const onPageError = (err) => pageErrors.push(String(err?.stack || err));
	/** @param {import('playwright').Response} res */
	const onResponse = (res) => {
		if (res.status() === 504) sawOutdatedOptimizeDep = true;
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
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 30_000
			});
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
}

/**
 * Opens a fresh Playwright page, navigates to `url`, runs `fn(page)`, and closes the page.
 *
 * @template T
 * @param {import('playwright').BrowserContext} context
 * @param {string} url
 * @param {(page: import('playwright').Page) => Promise<T>} fn
 * @param {{ width: number, height: number }} [viewport]
 */
async function withReadyPage(context, url, fn, viewport) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const page = await context.newPage();
		try {
			if (viewport) await page.setViewportSize(viewport);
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
	throw new Error(`Failed to open ready page for ${url}`);
}

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('scrollReveal and microsite layout preserve threshold, selector, focus-within, and content-visibility contracts', () => {
	const revealSource = readFileSync(SCROLL_REVEAL_SOURCE_PATH, 'utf8');
	const layoutSource = readFileSync(MICROSITE_LAYOUT_SOURCE_PATH, 'utf8');

	assert.equal(
		revealSource.includes('.microsite-join-page'),
		false,
		'Expected stale .microsite-join-page > section selector to be removed'
	);
	assert.match(revealSource, /rootMargin:\s*'0px'/);
	assert.match(revealSource, /threshold:\s*0\b/);
	assert.match(revealSource, /getBoundingClientRect\(\)/);
	assert.match(revealSource, /addEventListener\('focusin'/);
	assert.match(revealSource, /removeEventListener\('focusin'/);

	assert.match(layoutSource, /<main\b[^>]*use:scrollReveal/);
	assert.match(layoutSource, /content-visibility:\s*auto;/);
	assert.match(
		layoutSource,
		/:global\(\.microsite-shell\s+\.microsite-scroll-reveal:focus-within\)/
	);
	assert.match(layoutSource, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
	const mobileScrollBackgroundBlocks =
		layoutSource.match(/\{[^{}]*background-attachment:\s*scroll;[^{}]*\}/g) || [];
	assert.ok(
		mobileScrollBackgroundBlocks.length >= 2,
		'Expected mobile scroll-attached background rules for tenant and advocacy shells'
	);
	for (const block of mobileScrollBackgroundBlocks) {
		assert.match(
			block,
			/\banimation:\s*none;/,
			'Mobile scroll-attached microsite backgrounds must disable non-composited background-position animations so tall sections reveal without main-thread repaint stalls'
		);
	}
});

test('Playwright verifies tall >6,000px sections reveal across zoomed and mobile viewports', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 640, height: 400 } });

	try {
		const viewports = [
			{ width: 640, height: 400 },
			{ width: 320, height: 256 },
			{ width: 667, height: 375 },
			{ width: 375, height: 560 }
		];

		const updatesId = sharedHarness.registerFixture({
			route: 'updates',
			data: buildPartnerSiteFixture({ postCount: 48 })
		});
		const lawsId = sharedHarness.registerFixture({
			route: 'subpage',
			data: buildAdvocacySiteFixture({ pageSlug: 'laws' })
		});

		for (const vp of viewports) {
			// 1. Tall updates archive section (> 6,000px)
			await withReadyPage(
				context,
				`${sharedHarness.origin}/__test/microsite-route?id=${updatesId}`,
				async (page) => {
					await page.evaluate(async () => {
						const sections = document.querySelectorAll('.microsite-updates-page > section');
						const listSection = sections[1];
						if (!listSection) throw new Error('Missing updates list section');
						listSection.scrollIntoView({ block: 'start' });
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						// Position so only the first 4px of the >6,000px section intersect the viewport.
						const rect = listSection.getBoundingClientRect();
						window.scrollBy(0, rect.top - window.innerHeight + 4);
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						const settledRect = listSection.getBoundingClientRect();
						if (settledRect.top >= window.innerHeight || settledRect.bottom <= 0) {
							window.scrollBy(0, settledRect.top - window.innerHeight + 4);
						}
					});

					await page.waitForFunction(
						() => {
							const listSection = document.querySelectorAll('.microsite-updates-page > section')[1];
							if (!listSection) return false;
							return (
								listSection.getBoundingClientRect().height > 6000 &&
								listSection.classList.contains('is-visible') &&
								getComputedStyle(listSection).opacity === '1'
							);
						},
						null,
						{ timeout: 15_000 }
					);
				},
				vp
			);

			// 2. State Safe-Passing Laws directory (> 6,000px when disclosures expand or on zoomed screens)
			await withReadyPage(
				context,
				`${sharedHarness.origin}/__test/microsite-route?id=${lawsId}`,
				async (page) => {
					await page.evaluate(async () => {
						const lawsSection = document.querySelector('.laws-directory-section');
						if (!lawsSection) throw new Error('Missing .laws-directory-section');
						// Expand state law entries so the section exceeds 6,000px at every viewport width.
						for (const details of lawsSection.querySelectorAll('details.law-entry')) {
							details.setAttribute('open', '');
						}
						// Scroll near the preceding block first so content-visibility settles above lawsSection,
						// then place only the first 4px of lawsSection inside the viewport.
						const prev = lawsSection.previousElementSibling;
						if (prev) prev.scrollIntoView({ block: 'start' });
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						const rect = lawsSection.getBoundingClientRect();
						window.scrollBy(0, rect.top - window.innerHeight + 4);
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						const settledRect = lawsSection.getBoundingClientRect();
						if (settledRect.top >= window.innerHeight || settledRect.bottom <= 0) {
							window.scrollBy(0, settledRect.top - window.innerHeight + 4);
						}
					});

					await page.waitForFunction(
						() => {
							const lawsSection = document.querySelector('.laws-directory-section');
							if (!lawsSection) return false;
							return (
								lawsSection.getBoundingClientRect().height > 6000 &&
								lawsSection.classList.contains('is-visible') &&
								getComputedStyle(lawsSection).opacity === '1'
							);
						},
						null,
						{ timeout: 15_000 }
					);
				},
				vp
			);
		}
	} finally {
		await context.close();
	}
});

test('Playwright verifies initial-viewport immediate reveal, sequential Tab/Shift+Tab focus opacity, and post-blur permanence across templates', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1024, height: 420 } });

	try {
		const partnerData = buildPartnerSiteFixture({ postCount: 10, photoCount: 10, assetCount: 5 });

		// 1. Verify initial-viewport targets reveal synchronously with 0ms delay while offscreen targets wait for scroll/focus
		const galleryId = sharedHarness.registerFixture({
			route: 'gallery',
			data: { ...partnerData, pathname: '/tempe-bicycle-action-group/gallery' }
		});
		const initialMountCheck = await withReadyPage(
			context,
			`${sharedHarness.origin}/__test/microsite-route?id=${galleryId}`,
			(page) =>
				page.evaluate(() => {
					const targets = Array.from(document.querySelectorAll('.microsite-scroll-reveal'));
					const inViewport = targets.filter((el) => {
						const r = el.getBoundingClientRect();
						return r.bottom > 0 && r.top < window.innerHeight;
					});
					const belowFold = targets.filter(
						(el) => el.getBoundingClientRect().top >= window.innerHeight
					);

					return {
						inViewportCount: inViewport.length,
						inViewportAllImmediate: inViewport.every(
							(el) =>
								el.classList.contains('is-visible') &&
								getComputedStyle(el).opacity === '1' &&
								getComputedStyle(el).transform === 'none' &&
								/** @type {HTMLElement} */ (el).style.getPropertyValue(
									'--microsite-reveal-delay'
								) === '0ms'
						),
						belowFoldCount: belowFold.length,
						belowFoldUnrevealed: belowFold.some(
							(el) => !el.classList.contains('is-visible') && getComputedStyle(el).opacity === '0'
						)
					};
				})
		);

		assert.ok(initialMountCheck.inViewportCount >= 1, 'Expected initial-viewport reveal targets');
		assert.equal(
			initialMountCheck.inViewportAllImmediate,
			true,
			'Expected initial-viewport targets to render synchronously at opacity 1 with 0ms delay'
		);
		assert.ok(initialMountCheck.belowFoldCount >= 1, 'Expected below-the-fold reveal targets');
		assert.equal(
			initialMountCheck.belowFoldUnrevealed,
			true,
			'Expected offscreen targets below the fold to remain armed for scroll reveal'
		);

		// 2. Verify sequential Tab and Shift+Tab traversal across all microsite templates
		const templateFixtures = [
			{
				name: 'home',
				id: sharedHarness.registerFixture({
					route: 'home',
					data: buildAdvocacySiteFixture()
				}),
				expectHiddenBeforeTab: true
			},
			{
				name: 'laws',
				id: sharedHarness.registerFixture({
					route: 'subpage',
					data: buildAdvocacySiteFixture({ pageSlug: 'laws' })
				}),
				expectHiddenBeforeTab: true
			},
			{
				name: 'updates',
				id: sharedHarness.registerFixture({
					route: 'updates',
					data: { ...partnerData, pathname: '/tempe-bicycle-action-group/updates' }
				}),
				expectHiddenBeforeTab: true
			},
			{
				name: 'gallery',
				id: galleryId,
				expectHiddenBeforeTab: true
			},
			{
				name: 'assets',
				id: sharedHarness.registerFixture({
					route: 'assets',
					data: { ...partnerData, pathname: '/tempe-bicycle-action-group/assets' }
				}),
				expectHiddenBeforeTab: true
			},
			{
				name: 'join',
				id: sharedHarness.registerFixture({
					route: 'join',
					data: { ...partnerData, pathname: '/tempe-bicycle-action-group/join' }
				}),
				expectHiddenBeforeTab: false
			}
		];

		for (const tmpl of templateFixtures) {
			await withReadyPage(
				context,
				`${sharedHarness.origin}/__test/microsite-route?id=${tmpl.id}`,
				async (page) => {
					const preTabState = await page.evaluate(() => {
						window.scrollTo(0, 0);
						const main = document.getElementById('main-content');
						if (!main) throw new Error('Missing #main-content');
						const hiddenRevealCount = Array.from(
							main.querySelectorAll('.microsite-scroll-reveal')
						).filter((el) => !el.classList.contains('is-visible')).length;
						const joinRevealedCount = main.querySelectorAll(
							'.join-hub .microsite-scroll-reveal'
						).length;
						main.focus();
						return { hiddenRevealCount, joinRevealedCount };
					});

					if (tmpl.expectHiddenBeforeTab) {
						assert.ok(
							preTabState.hiddenRevealCount >= 1,
							`Expected ${tmpl.name} template to start with below-the-fold unrevealed targets`
						);
					}
					if (tmpl.name === 'join') {
						assert.equal(
							preTabState.joinRevealedCount,
							0,
							'Expected .join-hub sections not to match removed .microsite-join-page selector'
						);
					}

					// Forward Tab traversal through <main>
					let forwardStops = 0;
					/** @type {Array<Record<string, any>>} */
					const opacityFailures = [];

					for (let step = 0; step < 120; step++) {
						await page.keyboard.press('Tab');
						const stop = await page.evaluate(() => {
							const main = document.getElementById('main-content');
							const active = document.activeElement;
							if (!main || !active || active === document.body || !main.contains(active)) {
								return { insideMain: false };
							}

							let effectiveOpacity = 1;
							/** @type {Element | null} */
							let cursor = active;
							/** @type {string[]} */
							const nonVisibleAncestors = [];
							while (cursor && cursor !== document.documentElement) {
								const style = getComputedStyle(cursor);
								effectiveOpacity *= parseFloat(style.opacity || '1');
								if (cursor.classList.contains('microsite-scroll-reveal')) {
									if (!cursor.classList.contains('is-visible') || style.transform !== 'none') {
										nonVisibleAncestors.push(cursor.tagName);
									}
								}
								cursor = cursor.parentElement;
							}

							return {
								insideMain: true,
								tag: active.tagName,
								label: (active.textContent || active.getAttribute('aria-label') || '')
									.trim()
									.slice(0, 40),
								effectiveOpacity,
								nonVisibleAncestors
							};
						});

						if (!stop.insideMain) break;
						forwardStops++;
						if (
							(stop.effectiveOpacity ?? 0) < 0.999 ||
							(stop.nonVisibleAncestors?.length ?? 0) > 0
						) {
							opacityFailures.push({ direction: 'Tab', ...stop });
						}
					}

					assert.ok(
						forwardStops >= 3,
						`Expected at least 3 keyboard Tab stops in ${tmpl.name}, got ${forwardStops}`
					);
					assert.deepEqual(
						opacityFailures,
						[],
						`Expected zero Tab stops below opacity 1 in ${tmpl.name}, got ${JSON.stringify(opacityFailures)}`
					);

					// Reverse Shift+Tab traversal back into <main>
					// Focus the last focusable element inside <main>, then Shift+Tab across several stops.
					await page.evaluate(() => {
						const main = document.getElementById('main-content');
						if (!main) return;
						const focusables = Array.from(
							main.querySelectorAll(
								'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
							)
						).filter((el) => /** @type {HTMLElement} */ (el).offsetParent !== null);
						const last = /** @type {HTMLElement | undefined} */ (focusables.at(-1));
						last?.focus();
					});

					for (let backStep = 0; backStep < Math.min(forwardStops - 1, 15); backStep++) {
						await page.keyboard.press('Shift+Tab');
						const backStop = await page.evaluate(() => {
							const main = document.getElementById('main-content');
							const active = document.activeElement;
							if (!main || !active || !main.contains(active)) return { insideMain: false };
							let effectiveOpacity = 1;
							/** @type {Element | null} */
							let cursor = active;
							while (cursor && cursor !== document.documentElement) {
								effectiveOpacity *= parseFloat(getComputedStyle(cursor).opacity || '1');
								cursor = cursor.parentElement;
							}
							return { insideMain: true, tag: active.tagName, effectiveOpacity };
						});
						if (!backStop.insideMain) break;
						assert.equal(
							backStop.effectiveOpacity,
							1,
							`Expected Shift+Tab stop in ${tmpl.name} to have effective opacity 1`
						);
					}
				}
			);
		}

		// 3. Verify keyboard Tab focus entering an unrevealed below-the-fold target inside an unrevealed
		// below-the-fold section immediately exposes both it and its section, and remains visible after blur
		const freshUpdatesId = sharedHarness.registerFixture({
			route: 'updates',
			data: { ...partnerData, pathname: '/tempe-bicycle-action-group/updates' }
		});
		await withReadyPage(
			context,
			`${sharedHarness.origin}/__test/microsite-route?id=${freshUpdatesId}`,
			async (page) => {
				const preKeyboardSectionCheck = await page.evaluate(() => {
					window.scrollTo(0, 0);
					const sections = document.querySelectorAll('.microsite-updates-page > section');
					const listSection = sections[1];
					const firstCard = listSection?.querySelector('article[data-scroll-reveal="stagger"]');
					const searchSubmit = /** @type {HTMLButtonElement | null} */ (
						sections[0]?.querySelector('form button[type="submit"]')
					);
					if (!listSection || !firstCard || !searchSubmit) {
						throw new Error('Missing updates sections, stagger card, or search submit button');
					}
					searchSubmit.focus({ preventScroll: true });
					return {
						sectionTop: listSection.getBoundingClientRect().top,
						viewportHeight: window.innerHeight,
						sectionInitiallyVisible: listSection.classList.contains('is-visible'),
						cardInitiallyVisible: firstCard.classList.contains('is-visible'),
						sectionBeforeOpacity: getComputedStyle(listSection).opacity,
						cardBeforeOpacity: getComputedStyle(firstCard).opacity
					};
				});

				assert.ok(
					preKeyboardSectionCheck.sectionTop >= preKeyboardSectionCheck.viewportHeight,
					`Expected updates list section to start below the fold (${preKeyboardSectionCheck.sectionTop} >= ${preKeyboardSectionCheck.viewportHeight})`
				);
				assert.equal(preKeyboardSectionCheck.sectionInitiallyVisible, false);
				assert.equal(preKeyboardSectionCheck.cardInitiallyVisible, false);
				assert.equal(preKeyboardSectionCheck.sectionBeforeOpacity, '0');
				assert.equal(preKeyboardSectionCheck.cardBeforeOpacity, '0');

				await page.keyboard.press('Tab');

				const onKeyboardFocusCheck = await page.evaluate(() => {
					const sections = document.querySelectorAll('.microsite-updates-page > section');
					const listSection = sections[1];
					const firstCard = listSection?.querySelector('article[data-scroll-reveal="stagger"]');
					const firstBtn = firstCard?.querySelector('button');
					if (!listSection || !firstCard || !firstBtn) {
						throw new Error('Missing updates list section, card, or button');
					}
					const focusedMatchesFirstBtn = document.activeElement === firstBtn;
					const onFocusCardOpacity = getComputedStyle(firstCard).opacity;
					const onFocusCardTransform = getComputedStyle(firstCard).transform;
					const onFocusSectionOpacity = getComputedStyle(listSection).opacity;
					const onFocusSectionTransform = getComputedStyle(listSection).transform;
					const cardInstant = firstCard.classList.contains('is-instant');
					const sectionInstant = listSection.classList.contains('is-instant');
					const cardVisible = firstCard.classList.contains('is-visible');
					const sectionVisible = listSection.classList.contains('is-visible');

					/** @type {HTMLElement} */ (firstBtn).blur();
					const afterBlurCardOpacity = getComputedStyle(firstCard).opacity;
					const afterBlurCardTransform = getComputedStyle(firstCard).transform;
					const afterBlurSectionOpacity = getComputedStyle(listSection).opacity;
					const afterBlurSectionTransform = getComputedStyle(listSection).transform;
					const sectionFocusWithinAfterBlur = listSection.matches(':focus-within');

					return {
						focusedMatchesFirstBtn,
						onFocusCardOpacity,
						onFocusCardTransform,
						onFocusSectionOpacity,
						onFocusSectionTransform,
						cardInstant,
						sectionInstant,
						cardVisible,
						sectionVisible,
						afterBlurCardOpacity,
						afterBlurCardTransform,
						afterBlurSectionOpacity,
						afterBlurSectionTransform,
						sectionFocusWithinAfterBlur
					};
				});

				assert.equal(onKeyboardFocusCheck.focusedMatchesFirstBtn, true);
				assert.equal(onKeyboardFocusCheck.onFocusCardOpacity, '1');
				assert.equal(onKeyboardFocusCheck.onFocusCardTransform, 'none');
				assert.equal(onKeyboardFocusCheck.onFocusSectionOpacity, '1');
				assert.equal(onKeyboardFocusCheck.onFocusSectionTransform, 'none');
				assert.equal(onKeyboardFocusCheck.cardInstant, true);
				assert.equal(onKeyboardFocusCheck.sectionInstant, true);
				assert.equal(onKeyboardFocusCheck.cardVisible, true);
				assert.equal(onKeyboardFocusCheck.sectionVisible, true);
				assert.equal(onKeyboardFocusCheck.sectionFocusWithinAfterBlur, false);
				assert.equal(onKeyboardFocusCheck.afterBlurCardOpacity, '1');
				assert.equal(onKeyboardFocusCheck.afterBlurCardTransform, 'none');
				assert.equal(onKeyboardFocusCheck.afterBlurSectionOpacity, '1');
				assert.equal(onKeyboardFocusCheck.afterBlurSectionTransform, 'none');

				await page.waitForTimeout(600);
				const postDelayUpdatesBlurCheck = await page.evaluate(() => {
					const listSection = document.querySelectorAll('.microsite-updates-page > section')[1];
					const firstCard = listSection?.querySelector('article[data-scroll-reveal="stagger"]');
					if (!listSection || !firstCard) return null;
					return {
						cardOpacity: getComputedStyle(firstCard).opacity,
						cardTransform: getComputedStyle(firstCard).transform,
						sectionOpacity: getComputedStyle(listSection).opacity,
						sectionTransform: getComputedStyle(listSection).transform
					};
				});
				assert.deepEqual(postDelayUpdatesBlurCheck, {
					cardOpacity: '1',
					cardTransform: 'none',
					sectionOpacity: '1',
					sectionTransform: 'none'
				});
			},
			{ width: 1024, height: 220 }
		);

		// 4. Verify blurring a directly focused below-the-fold gallery control also keeps both control and section permanently at opacity 1
		const freshGalleryId = sharedHarness.registerFixture({
			route: 'gallery',
			data: { ...partnerData, pathname: '/tempe-bicycle-action-group/gallery' }
		});
		await withReadyPage(
			context,
			`${sharedHarness.origin}/__test/microsite-route?id=${freshGalleryId}`,
			async (page) => {
				const blurCheck = await page.evaluate(() => {
					window.scrollTo(0, 0);
					const buttons = Array.from(
						document.querySelectorAll('button.gallery-item[data-scroll-reveal="stagger"]')
					);
					const targetBtn = /** @type {HTMLButtonElement | undefined} */ (
						buttons.find((btn) => !btn.classList.contains('is-visible'))
					);
					if (!targetBtn) throw new Error('Expected an unrevealed below-the-fold gallery button');
					const ancestorSection = targetBtn.closest('section.microsite-scroll-reveal');
					if (!ancestorSection)
						throw new Error('Expected ancestor .microsite-scroll-reveal section');

					const beforeFocusOpacity = getComputedStyle(targetBtn).opacity;
					targetBtn.setAttribute('data-blur-target', 'true');
					targetBtn.focus();
					const onFocusBtnOpacity = getComputedStyle(targetBtn).opacity;
					const onFocusSectionOpacity = getComputedStyle(ancestorSection).opacity;

					// Immediately blur in the same synchronous turn to verify no transition snap-back occurs.
					targetBtn.blur();
					const afterSyncBlurBtnOpacity = getComputedStyle(targetBtn).opacity;
					const afterSyncBlurSectionOpacity = getComputedStyle(ancestorSection).opacity;

					return {
						beforeFocusOpacity,
						onFocusBtnOpacity,
						onFocusSectionOpacity,
						afterSyncBlurBtnOpacity,
						afterSyncBlurSectionOpacity,
						btnHasVisible: targetBtn.classList.contains('is-visible'),
						sectionHasVisible: ancestorSection.classList.contains('is-visible')
					};
				});

				assert.equal(blurCheck.beforeFocusOpacity, '0');
				assert.equal(blurCheck.onFocusBtnOpacity, '1');
				assert.equal(blurCheck.onFocusSectionOpacity, '1');
				assert.equal(blurCheck.afterSyncBlurBtnOpacity, '1');
				assert.equal(blurCheck.afterSyncBlurSectionOpacity, '1');
				assert.equal(blurCheck.btnHasVisible, true);
				assert.equal(blurCheck.sectionHasVisible, true);

				// Wait past the 560ms reveal window and confirm blurred target + section stay permanently visible
				await page.waitForTimeout(600);
				await page.waitForFunction(
					() => {
						const blurredBtn = document.querySelector('[data-blur-target="true"]');
						const ancestorSection = blurredBtn?.closest('section.microsite-scroll-reveal');
						if (!blurredBtn || !ancestorSection) return false;
						const buttons = Array.from(
							document.querySelectorAll('button.gallery-item[data-scroll-reveal="stagger"]')
						).filter((btn) => btn.classList.contains('is-visible'));
						return (
							buttons.length >= 1 &&
							getComputedStyle(blurredBtn).opacity === '1' &&
							getComputedStyle(blurredBtn).transform === 'none' &&
							getComputedStyle(ancestorSection).opacity === '1' &&
							getComputedStyle(ancestorSection).transform === 'none' &&
							buttons.every(
								(btn) =>
									getComputedStyle(btn).opacity === '1' &&
									getComputedStyle(btn).transform === 'none'
							)
						);
					},
					null,
					{ timeout: 15_000 }
				);
			},
			{ width: 1024, height: 420 }
		);
	} finally {
		await context.close();
	}
});

test('Playwright verifies prefers-reduced-motion: reduce and JavaScript-disabled rendering keep all sections and staggered cards at opacity 1', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const partnerData = buildPartnerSiteFixture({ postCount: 12, photoCount: 10, assetCount: 6 });
	const assetsId = sharedHarness.registerFixture({
		route: 'assets',
		data: { ...partnerData, pathname: '/tempe-bicycle-action-group/assets' }
	});
	const updatesId = sharedHarness.registerFixture({
		route: 'updates',
		data: { ...partnerData, pathname: '/tempe-bicycle-action-group/updates' }
	});

	// 1. prefers-reduced-motion: reduce
	const reducedContext = await browser.newContext({
		viewport: { width: 1024, height: 400 },
		reducedMotion: 'reduce'
	});
	try {
		const reducedPage = await reducedContext.newPage();

		for (const id of [assetsId, updatesId]) {
			await gotoReadyPage(reducedPage, `${sharedHarness.origin}/__test/microsite-route?id=${id}`);

			const reducedMetrics = await reducedPage.evaluate(() => {
				const targets = Array.from(document.querySelectorAll('.microsite-scroll-reveal'));
				const belowFold = targets.filter(
					(el) => el.getBoundingClientRect().top >= window.innerHeight
				);
				return {
					totalTargets: targets.length,
					belowFoldCount: belowFold.length,
					allVisibleAndStatic: targets.every((el) => {
						const style = getComputedStyle(el);
						return (
							el.classList.contains('is-visible') &&
							style.opacity === '1' &&
							style.transform === 'none'
						);
					})
				};
			});

			assert.ok(reducedMetrics.totalTargets >= 5);
			assert.ok(reducedMetrics.belowFoldCount >= 2);
			assert.equal(
				reducedMetrics.allVisibleAndStatic,
				true,
				'Expected all sections and staggered cards (including offscreen) at opacity 1 and transform none under reduced motion'
			);
		}
	} finally {
		await reducedContext.close();
	}

	// 2. JavaScript disabled (SSR output + real stylesheets)
	const noJsContext = await browser.newContext({
		viewport: { width: 1024, height: 400 },
		javaScriptEnabled: false
	});
	try {
		const noJsPage = await noJsContext.newPage();

		for (const id of [assetsId, updatesId]) {
			await noJsPage.goto(`${sharedHarness.origin}/__test/microsite-route?id=${id}&nojs=1`, {
				waitUntil: 'load',
				timeout: 60_000
			});

			const noJsMetrics = await noJsPage.evaluate(() => {
				const sections = Array.from(
					document.querySelectorAll(
						'.microsite-page > section, .microsite-updates-page > section, [data-scroll-reveal]'
					)
				);
				const hiddenRevealClassCount = document.querySelectorAll('.microsite-scroll-reveal').length;
				return {
					sectionAndCardCount: sections.length,
					hiddenRevealClassCount,
					allOpaqueAndUntransformed: sections.every((el) => {
						const style = getComputedStyle(el);
						return style.opacity === '1' && style.transform === 'none';
					})
				};
			});

			assert.ok(noJsMetrics.sectionAndCardCount >= 5);
			assert.equal(noJsMetrics.hiddenRevealClassCount, 0);
			assert.equal(
				noJsMetrics.allOpaqueAndUntransformed,
				true,
				'Expected all SSR sections and staggered cards at opacity 1 and transform none when JavaScript is disabled'
			);
		}
	} finally {
		await noJsContext.close();
	}
});
