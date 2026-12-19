import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { createGroupSiteBlock } from '../microsites/blocks.js';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const VITE_CACHE_DIR = resolve(ROOT_DIR, 'node_modules/.vite-microsite-nav-a11y-test');

const SVG_DATA_COVER =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="#0f3d56"/></svg>'
	);

const SVG_DATA_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="24" fill="#d7f205"/></svg>'
	);

/**
 * @param {{ slug?: string, name?: string, isAdvocacy?: boolean, isTbag?: boolean, pageSlug?: string }} [options]
 */
function buildLayoutFixture({
	slug = 'reston-bike-club',
	name = 'Reston Bike Club',
	isAdvocacy = false,
	isTbag = false,
	pageSlug = ''
} = {}) {
	const group = {
		id: `group-${slug}`,
		slug: isAdvocacy ? '3-feet-please' : slug,
		microsite_slug: slug,
		name: isAdvocacy ? '3 Feet Please' : isTbag ? 'Tempe Bicycle Action Group' : name,
		city: isTbag ? 'Tempe' : 'Reston',
		state_region: isTbag ? 'AZ' : 'VA',
		cover_photo_url: SVG_DATA_COVER,
		logo_url: SVG_DATA_LOGO,
		website_url: 'https://example.org',
		public_contact_email: 'info@example.org',
		social_links: {}
	};

	const baseConfig = isAdvocacy
		? buildThreeFeetPleaseSite({ group })
		: mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
				site_title: group.name,
				site_tagline: 'Friendly rides and safer streets.',
				home_intro: 'Weekly rides for all paces.',
				hero_style: 'immersive',
				site_variant: isTbag ? 'tbag' : 'standard'
			});

	const routesPage = {
		id: 'routes',
		title: 'Routes',
		nav_label: 'Routes',
		slug: 'routes',
		description: 'Weekly routes.',
		seo_description: 'Weekly routes.',
		show_in_nav: true,
		is_home: false,
		blocks: [createGroupSiteBlock('hero', { overrides: { title: 'Routes' } })]
	};

	const aboutPage = {
		id: 'about',
		title: 'About',
		nav_label: 'About',
		slug: 'about',
		description: 'About our club.',
		seo_description: 'About our club.',
		show_in_nav: true,
		is_home: false,
		blocks: [createGroupSiteBlock('hero', { overrides: { title: 'About' } })]
	};

	/** @type {any[]} */
	let sitePages = baseConfig.site_pages || [];
	if (!isAdvocacy) {
		const homePage = {
			...(sitePages[0] || {
				id: 'home',
				title: 'Home',
				slug: '',
				description: baseConfig.site_tagline,
				is_home: true,
				blocks: [createGroupSiteBlock('hero', { overrides: { title: group.name } })]
			}),
			navigation: {
				items: [
					{ id: 'page:home', label: 'Home', placement: 'primary' },
					{ id: 'page:routes', label: 'Routes', placement: 'primary' },
					{ id: 'page:about', label: 'About', placement: 'more' }
				]
			}
		};
		sitePages = [homePage, routesPage, aboutPage];
	}

	const currentPage =
		(pageSlug ? sitePages.find((p) => !p.is_home && p.slug === pageSlug) : null) || sitePages[0];

	return {
		site: {
			group,
			siteConfig: {
				...baseConfig,
				site_variant: isTbag ? 'tbag' : baseConfig.site_variant,
				page_blocks: currentPage?.blocks || [],
				site_pages: sitePages
			},
			basePath: `/${slug}`,
			announcementIsActive: false,
			taxonomy: { audiences: [], disciplines: [], skills: [] },
			rides: [],
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket: null,
			assetBuckets: [],
			contactLinks: [],
			storyParagraphs: ['Weekly rides for everyone.'],
			actions: []
		},
		currentPage
	};
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/**
 * @param {import('node:test').TestContext} t
 */
async function launchChromiumOrSkip(t) {
	if (sharedBrowser?.isConnected()) {
		return sharedBrowser;
	}
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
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

/** @type {{ origin: string, registerRoute: (pathname: string, payload: Record<string, any>) => void, close: () => Promise<void> } | null} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			import { SvelteURL } from 'svelte/reactivity';
			const reactiveUrl = new SvelteURL(globalThis.location?.href ?? 'http://127.0.0.1/');
			export const page = {
				get url() {
					return reactiveUrl;
				},
				get data() {
					return {};
				},
				params: {}
			};
			globalThis.__SET_TEST_PATHNAME = (nextPathname) => {
				reactiveUrl.pathname = nextPathname;
				reactiveUrl.hash = '';
				reactiveUrl.search = '';
				window.history.replaceState(null, '', nextPathname);
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
		`,
		'virtual:microsite-nav-harness': `
			import { createRawSnippet, mount, unmount } from 'svelte';
			import '/src/app.css';
			import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
			const fixture = window.__FIXTURE_DATA;
			const children = createRawSnippet(() => ({
				render: () => '<section style="padding: 36rem 2rem 2rem"><h1 tabindex="0">Microsite Test Page</h1><button type="button" id="outside-control">Outside action</button></section>'
			}));
			const shellInstance = mount(MicrositeLayout, {
				target: document.getElementById('app'),
				props: { data: fixture, children }
			});
			window.__UNMOUNT_MICROSITE_SHELL = () => unmount(shellInstance);
			window.__TEST_READY = true;
		`
	};

	/** @type {Map<string, Record<string, any>>} */
	const routes = new Map();
	/**
	 * @param {string} pathname
	 * @param {Record<string, any>} payload
	 */
	const registerRoute = (pathname, payload) => {
		const normalized = pathname === '/' ? '/' : pathname.replace(/\/+$/, '');
		routes.set(normalized, payload);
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
			if (routes.has(normalizedPath)) {
				const fixtureData = routes.get(normalizedPath) || {};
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
	<script type="module" src="/@id/__x00__virtual:microsite-nav-harness"></script>
</body>
</html>`;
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
		cacheDir: VITE_CACHE_DIR,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/routes/[siteSlug]/+layout.svelte']
		},
		plugins: [
			{
				name: 'microsite-nav-a11y-virtual-entries',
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
		origin: `http://127.0.0.1:${address.port}`,
		registerRoute,
		async close() {
			await vite.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(resolveClose));
		}
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

/**
 * @param {import('playwright').Page} page
 * @param {string} url
 */
async function openRoute(page, url) {
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
}

test('microsite navigation sets aria-current="page" on active desktop, More popover, and mobile links', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	const advocacyHome = buildLayoutFixture({ slug: '3feetplease', isAdvocacy: true });
	const advocacyLaws = buildLayoutFixture({
		slug: '3feetplease',
		isAdvocacy: true,
		pageSlug: 'laws'
	});
	const advocacyAbout = buildLayoutFixture({
		slug: '3feetplease',
		isAdvocacy: true,
		pageSlug: 'about'
	});
	sharedHarness.registerRoute('/3feetplease', advocacyHome);
	sharedHarness.registerRoute('/3feetplease/laws', advocacyLaws);
	sharedHarness.registerRoute('/3feetplease/about', advocacyAbout);

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();

	try {
		await openRoute(page, `${sharedHarness.origin}/3feetplease/laws`);
		const lawsDesktopState = await page.evaluate(() => {
			const primaryLinks = Array.from(
				document.querySelectorAll('nav[aria-label="Primary"] > a.microsite-nav-link')
			).map((el) => ({
				href: el.getAttribute('href'),
				activeClass: el.classList.contains('is-active'),
				ariaCurrent: el.getAttribute('aria-current')
			}));
			const moreLinks = Array.from(document.querySelectorAll('.microsite-more-popover a')).map(
				(el) => ({
					href: el.getAttribute('href'),
					activeClass: el.classList.contains('is-active'),
					ariaCurrent: el.getAttribute('aria-current')
				})
			);
			return { primaryLinks, moreLinks };
		});

		const activePrimary = lawsDesktopState.primaryLinks.filter((l) => l.activeClass);
		assert.equal(activePrimary.length, 1, 'Expected exactly one active primary desktop link');
		assert.equal(activePrimary[0].href, '/3feetplease/laws');
		assert.equal(activePrimary[0].ariaCurrent, 'page');
		for (const link of lawsDesktopState.primaryLinks.filter((l) => !l.activeClass)) {
			assert.equal(link.ariaCurrent, null, `Inactive link ${link.href} must not set aria-current`);
		}
		for (const link of lawsDesktopState.moreLinks) {
			assert.equal(link.ariaCurrent, null);
		}

		// Verify a page living inside the More popover sets aria-current="page" on desktop and mobile
		await openRoute(page, `${sharedHarness.origin}/3feetplease/about`);
		const aboutMoreState = await page.evaluate(() =>
			Array.from(document.querySelectorAll('.microsite-more-popover a')).map((el) => ({
				href: el.getAttribute('href'),
				activeClass: el.classList.contains('is-active'),
				ariaCurrent: el.getAttribute('aria-current')
			}))
		);
		const activeMore = aboutMoreState.filter((l) => l.activeClass);
		assert.equal(activeMore.length, 1, 'Expected active More popover link on /3feetplease/about');
		assert.equal(activeMore[0].href, '/3feetplease/about');
		assert.equal(activeMore[0].ariaCurrent, 'page');

		// Switch to mobile viewport and check mobile drawer link aria-current
		await page.setViewportSize({ width: 375, height: 812 });
		await page.click('.microsite-menu-btn');
		const mobileLinks = await page.evaluate(() =>
			Array.from(document.querySelectorAll('#microsite-mobile-menu a')).map((el) => ({
				href: el.getAttribute('href'),
				activeClass: el.classList.contains('is-active'),
				ariaCurrent: el.getAttribute('aria-current')
			}))
		);
		const activeMobile = mobileLinks.filter((l) => l.activeClass);
		assert.equal(
			activeMobile.length,
			1,
			'Expected active mobile drawer link on /3feetplease/about'
		);
		assert.equal(activeMobile[0].href, '/3feetplease/about');
		assert.equal(activeMobile[0].ariaCurrent, 'page');
		for (const link of mobileLinks.filter((l) => !l.activeClass)) {
			assert.equal(link.ariaCurrent, null);
		}
	} finally {
		await context.close();
	}
});

test('desktop More popover and mobile drawer wire aria-controls and dismiss on Escape, outside click, community link click, and route change', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	const advocacyHome = buildLayoutFixture({ slug: '3feetplease', isAdvocacy: true });
	sharedHarness.registerRoute('/3feetplease', advocacyHome);

	// 1. Desktop More popover interactions
	const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const desktopPage = await desktopContext.newPage();

	try {
		await openRoute(desktopPage, `${sharedHarness.origin}/3feetplease`);

		const summary = desktopPage.locator('details.microsite-more-menu > summary');
		await summary.click();
		assert.equal(
			await desktopPage.evaluate(() =>
				Boolean(document.querySelector('details.microsite-more-menu')?.hasAttribute('open'))
			),
			true,
			'More popover should open when summary is clicked'
		);

		// Focus a link inside More popover and press Escape -> closes and restores focus to <summary>
		await desktopPage.locator('.microsite-more-popover a').first().focus();
		await desktopPage.keyboard.press('Escape');

		const afterMoreEscape = await desktopPage.evaluate(() => ({
			isOpen: Boolean(document.querySelector('details.microsite-more-menu')?.hasAttribute('open')),
			activeTag: document.activeElement?.tagName,
			isSummaryFocused:
				document.activeElement === document.querySelector('details.microsite-more-menu > summary')
		}));
		assert.equal(afterMoreEscape.isOpen, false, 'Escape should close More popover');
		assert.equal(
			afterMoreEscape.isSummaryFocused,
			true,
			'Escape should restore focus to More <summary>'
		);

		// Re-open More popover and click outside focusable button -> closes without stealing focus
		await summary.click();
		assert.equal(
			await desktopPage.evaluate(() =>
				Boolean(document.querySelector('details.microsite-more-menu')?.hasAttribute('open'))
			),
			true
		);
		await desktopPage.locator('#outside-control').click();
		const afterMoreOutsideClick = await desktopPage.evaluate(() => ({
			isOpen: Boolean(document.querySelector('details.microsite-more-menu')?.hasAttribute('open')),
			activeId: document.activeElement?.id
		}));
		assert.equal(afterMoreOutsideClick.isOpen, false, 'Outside click should close More popover');
		assert.equal(
			afterMoreOutsideClick.activeId,
			'outside-control',
			'Outside click must not steal focus from the clicked control'
		);

		// Re-open More popover and change route -> closes automatically
		await summary.click();
		assert.equal(
			await desktopPage.evaluate(() =>
				Boolean(document.querySelector('details.microsite-more-menu')?.hasAttribute('open'))
			),
			true
		);
		await desktopPage.evaluate(() => {
			/** @type {any} */ (window).__SET_TEST_PATHNAME('/3feetplease/laws');
		});
		await desktopPage.waitForFunction(
			() => !document.querySelector('details.microsite-more-menu')?.hasAttribute('open')
		);
	} finally {
		await desktopContext.close();
	}

	// 2. Mobile drawer interactions
	const mobileContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
	const mobilePage = await mobileContext.newPage();

	try {
		await openRoute(mobilePage, `${sharedHarness.origin}/3feetplease`);

		const menuBtn = mobilePage.locator('.microsite-menu-btn');
		assert.equal(await menuBtn.getAttribute('aria-controls'), null);
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'false');

		// Open mobile drawer
		await menuBtn.click();
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await menuBtn.getAttribute('aria-controls'), 'microsite-mobile-menu');
		assert.equal(
			await mobilePage.getByRole('navigation', { name: 'Primary', exact: true }).getAttribute('id'),
			'microsite-mobile-menu'
		);

		// Focus a link inside drawer and press Escape -> closes and returns focus to .microsite-menu-btn
		await mobilePage.locator('#microsite-mobile-menu a').first().focus();
		await mobilePage.keyboard.press('Escape');

		const afterMobileEscape = await mobilePage.evaluate(() => ({
			expanded: document.querySelector('.microsite-menu-btn')?.getAttribute('aria-expanded'),
			drawerExists: Boolean(document.getElementById('microsite-mobile-menu')),
			isToggleFocused: document.activeElement === document.querySelector('.microsite-menu-btn')
		}));
		assert.equal(afterMobileEscape.expanded, 'false');
		assert.equal(afterMobileEscape.drawerExists, false);
		assert.equal(await menuBtn.getAttribute('aria-controls'), null);
		assert.equal(
			afterMobileEscape.isToggleFocused,
			true,
			'Escape should return focus to .microsite-menu-btn'
		);

		// Re-open mobile drawer and click outside control -> closes without stealing focus
		await menuBtn.click();
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'true');
		await mobilePage.locator('#outside-control').click();

		const afterMobileOutsideClick = await mobilePage.evaluate(() => ({
			expanded: document.querySelector('.microsite-menu-btn')?.getAttribute('aria-expanded'),
			drawerExists: Boolean(document.getElementById('microsite-mobile-menu')),
			activeId: document.activeElement?.id
		}));
		assert.equal(afterMobileOutsideClick.expanded, 'false');
		assert.equal(afterMobileOutsideClick.drawerExists, false);
		assert.equal(
			afterMobileOutsideClick.activeId,
			'outside-control',
			'Outside click must not steal focus from the clicked control'
		);

		// Re-open mobile drawer and click .microsite-mobile-community-link -> closes drawer
		await menuBtn.click();
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'true');
		await mobilePage.evaluate(() => {
			const link = document.querySelector('.microsite-mobile-community-link');
			link?.addEventListener('click', (event) => event.preventDefault(), { once: true });
		});
		await mobilePage.locator('.microsite-mobile-community-link').click();
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await mobilePage.locator('#microsite-mobile-menu').count(), 0);

		// Re-open mobile drawer and change route -> closes drawer
		await menuBtn.click();
		assert.equal(await menuBtn.getAttribute('aria-expanded'), 'true');
		await mobilePage.evaluate(() => {
			/** @type {any} */ (window).__SET_TEST_PATHNAME('/3feetplease/laws');
		});
		await mobilePage.waitForFunction(
			() => document.querySelector('.microsite-menu-btn')?.getAttribute('aria-expanded') === 'false'
		);
		assert.equal(await mobilePage.locator('#microsite-mobile-menu').count(), 0);
	} finally {
		await mobileContext.close();
	}
});

test('standard group microsites render 2px solid 3px-offset :focus-visible outlines across light, dark, and forcedColors modes while themed microsites keep brand colors', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser || !sharedHarness) return;

	const standardFixture = buildLayoutFixture({
		slug: 'reston-bike-club',
		name: 'Reston Bike Club'
	});
	const advocacyFixture = buildLayoutFixture({
		slug: '3feetplease',
		isAdvocacy: true,
		pageSlug: 'laws'
	});
	const tbagFixture = buildLayoutFixture({
		slug: 'tempe-bicycle-action-group',
		isTbag: true
	});

	sharedHarness.registerRoute('/reston-bike-club', standardFixture);
	sharedHarness.registerRoute('/3feetplease/laws', advocacyFixture);
	sharedHarness.registerRoute('/tempe-bicycle-action-group', tbagFixture);

	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();

	/**
	 * Tabs until the requested selector matches document.activeElement and returns its outline style.
	 * @param {string} selector
	 */
	async function tabToSelectorAndReadOutline(selector) {
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
			document.body.focus();
		});
		for (let i = 0; i < 15; i += 1) {
			await page.keyboard.press('Tab');
			const match = await page.evaluate((sel) => {
				const el = document.querySelector(sel);
				if (!el || document.activeElement !== el) return null;
				const styles = getComputedStyle(el);
				return {
					outlineStyle: styles.outlineStyle,
					outlineWidth: styles.outlineWidth,
					outlineOffset: styles.outlineOffset,
					outlineColor: styles.outlineColor,
					matchesFocusVisible: el.matches(':focus-visible')
				};
			}, selector);
			if (match) return match;
		}
		throw new Error(`Could not reach ${selector} via keyboard Tab`);
	}

	try {
		await openRoute(page, `${sharedHarness.origin}/reston-bike-club`);

		// Light mode
		const lightMark = await tabToSelectorAndReadOutline('.microsite-mark');
		assert.equal(lightMark.matchesFocusVisible, true);
		assert.equal(lightMark.outlineStyle, 'solid');
		assert.equal(lightMark.outlineWidth, '2px');
		assert.equal(lightMark.outlineOffset, '3px');

		const lightThemeBtn = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(lightThemeBtn.matchesFocusVisible, true);
		assert.equal(lightThemeBtn.outlineStyle, 'solid');
		assert.equal(lightThemeBtn.outlineWidth, '2px');
		assert.equal(lightThemeBtn.outlineOffset, '3px');

		// Dark mode
		await page.click('.microsite-theme-btn');
		assert.equal(await page.locator('.microsite-shell').getAttribute('data-color-mode'), 'dark');
		const darkThemeBtn = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(darkThemeBtn.matchesFocusVisible, true);
		assert.equal(darkThemeBtn.outlineStyle, 'solid');
		assert.equal(darkThemeBtn.outlineWidth, '2px');
		assert.equal(darkThemeBtn.outlineOffset, '3px');
		assert.notEqual(
			darkThemeBtn.outlineColor,
			lightThemeBtn.outlineColor,
			'Dark mode outline color should adapt via --ms-mark'
		);

		// Forced colors active
		await page.emulateMedia({ forcedColors: 'active' });
		const forcedThemeBtn = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(forcedThemeBtn.matchesFocusVisible, true);
		assert.equal(forcedThemeBtn.outlineStyle, 'solid');
		assert.equal(forcedThemeBtn.outlineWidth, '2px');
		assert.equal(forcedThemeBtn.outlineOffset, '3px');
		await page.emulateMedia({ forcedColors: 'none' });

		// Verify themed microsites keep their brand focus-visible outline colors
		await openRoute(page, `${sharedHarness.origin}/3feetplease/laws`);
		await page.evaluate(() => window.localStorage.removeItem('3fp-microsite-color-mode'));
		await openRoute(page, `${sharedHarness.origin}/3feetplease/laws`);
		const advocacyLight = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(advocacyLight.outlineStyle, 'solid');
		assert.equal(advocacyLight.outlineWidth, '2px');
		assert.equal(advocacyLight.outlineOffset, '3px');
		assert.equal(advocacyLight.outlineColor, 'rgb(29, 83, 107)'); // #1d536b

		await page.click('.microsite-theme-btn');
		const advocacyDark = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(advocacyDark.outlineStyle, 'solid');
		assert.equal(advocacyDark.outlineWidth, '2px');
		assert.equal(advocacyDark.outlineOffset, '3px');
		assert.equal(advocacyDark.outlineColor, 'rgb(203, 215, 125)'); // #cbd77d

		await page.evaluate(() => window.localStorage.removeItem('3fp-microsite-color-mode'));
		await openRoute(page, `${sharedHarness.origin}/tempe-bicycle-action-group`);
		const tbagLight = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(tbagLight.outlineStyle, 'solid');
		assert.equal(tbagLight.outlineWidth, '2px');
		assert.equal(tbagLight.outlineOffset, '3px');
		assert.equal(tbagLight.outlineColor, 'rgb(47, 122, 120)'); // #2f7a78

		await page.click('.microsite-theme-btn');
		const tbagDark = await tabToSelectorAndReadOutline('.microsite-theme-btn');
		assert.equal(tbagDark.outlineStyle, 'solid');
		assert.equal(tbagDark.outlineWidth, '2px');
		assert.equal(tbagDark.outlineOffset, '3px');
		assert.equal(tbagDark.outlineColor, 'rgb(139, 201, 207)'); // #8bc9cf
	} finally {
		await context.close();
	}
});
