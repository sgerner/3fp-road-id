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
import { newEmailBlock } from '../groups/emailEditor.js';
import { syncSiteConfigWithCoreGroup } from '../groups/presenceStudio.js';
import { createGroupSiteBlock } from '../microsites/blocks.js';
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';
import { createGroupSitePage, normalizeGroupSitePages } from '../microsites/pages.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const CAPTURE_SCREENSHOTS = process.env.CAPTURE_STUDIO_SCREENSHOTS === '1';

async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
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

function buildPresenceFixture() {
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'tbag',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for protected bike lanes and community rides.',
		description: 'Local cyclists partnering for safer streets across Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		zip_code: '85281',
		logo_url: '',
		cover_photo_url: '',
		website_url: 'https://tbag.example.org',
		public_contact_email: 'hello@tbag.example.org',
		social_links: {}
	};
	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const customPages = normalizeGroupSitePages(
		[
			...defaultSiteConfig.site_pages,
			createGroupSitePage({
				id: 'routes',
				title: 'Routes',
				nav_label: 'Routes',
				slug: 'routes',
				description: 'Weekly group routes.'
			}),
			createGroupSitePage({
				id: 'advocacy',
				title: 'Advocacy',
				nav_label: 'Advocacy',
				slug: 'advocacy',
				description: 'Bike lane initiatives.'
			})
		],
		{ homeBlocks: defaultSiteConfig.page_blocks }
	);
	const siteConfig = syncSiteConfigWithCoreGroup(
		{
			...defaultSiteConfig,
			site_pages: customPages
		},
		group
	);
	return {
		group,
		is_admin: false,
		can_manage_social: false,
		sponsorship_requests: [],
		group_types: [{ id: 1, name: 'Advocacy' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Urban' }],
		skill_levels: [{ id: 1, name: 'Casual' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'owner@tbag.example.org' }],
		donation_account: null,
		membership_billing_guard: { active_tier_count: 0 },
		stripe_status: '',
		stripe_reason: '',
		current_user_id: 'owner-1',
		current_profile: { user_id: 'owner-1', email: 'owner@tbag.example.org', admin: false },
		turnstileEnabled: false,
		customDomainIngressEnabled: false,
		micrositeSlug: 'tbag',
		availableGroups: [
			{
				id: group.id,
				slug: group.slug,
				name: group.name,
				city: group.city,
				state_region: group.state_region
			}
		],
		groupTypeNames: ['Advocacy'],
		recommendedSiteTemplateId: 'community',
		siteConfig,
		defaultSiteConfig,
		previewPath: '/tbag',
		directoryPreviewPath: `/groups/${group.slug}`,
		liveUrl: 'https://3fp.org/tbag',
		directoryUrl: `https://3fp.org/groups/${group.slug}`,
		initialView: 'builder',
		saved: '',
		generated: '',
		reset: ''
	};
}

/** @type {any} */
let harness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups/tempe-bicycle-action-group/manage/presence');
				},
				data: { turnstileEnabled: false }
			};
		`,
		'$app/forms': `export function enhance() { return { destroy() {} }; }`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function refreshAll() {}
			export function replaceState(url) {
				if (typeof history !== 'undefined' && url) history.replaceState(history.state, '', String(url));
			}
			export async function goto(url) {
				if (typeof history !== 'undefined' && url) history.replaceState(history.state, '', String(url));
			}
		`,
		'$app/env': `export const browser = typeof window !== 'undefined'; export const dev = false; export const building = false;`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:SiteEditorHost.svelte': `
			<script>
				import GroupSiteBlockEditor from '/src/lib/components/groups/GroupSiteBlockEditor.svelte';
				let { initialBlocks, config, group, initialPage = null } = $props();
				let blocks = $state(structuredClone(initialBlocks));
				let currentPage = $state(structuredClone(initialPage));
				window.__SET_SITE_EDITOR_PAGE = (nextPage, nextBlocks) => {
					currentPage = structuredClone(nextPage);
					blocks = structuredClone(nextBlocks);
					window.__SITE_BLOCKS = blocks;
				};
			</script>
			<div class="p-4">
				<GroupSiteBlockEditor
					{blocks}
					{config}
					{group}
					page={currentPage}
					onchange={(next) => {
						blocks = next;
						window.__SITE_BLOCKS = next;
					}}
				/>
			</div>
		`,
		'virtual:EmailCanvasHost.svelte': `
			<script>
				import GroupEmailCanvas from '/src/lib/components/groups/GroupEmailCanvas.svelte';
				let { initialBlocks, groupName } = $props();
			</script>
			<div class="p-4">
				<GroupEmailCanvas
					blocks={initialBlocks}
					{groupName}
					onchange={(next) => {
						window.__EMAIL_BLOCKS = next;
					}}
				/>
			</div>
		`,
		'virtual:PresenceHost.svelte': `
			<script>
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';
				import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
				let { data } = $props();
				const assistantStore = setAssistantContext();
				window.__ASSISTANT_CONTEXT = assistantStore;
			</script>
			<PresenceStudioPage {data} form={null} />
		`,
		'virtual:PositionBarHost.svelte': `
			<script>
				import PositionAssignmentBar from '/src/lib/components/ui/PositionAssignmentBar.svelte';
				let { itemLabel, index, count, groups, groupValue } = $props();
			</script>
			<div class="app-shell p-4">
				<PositionAssignmentBar
					{itemLabel}
					{index}
					{count}
					{groups}
					{groupValue}
					focusKey="test-bar"
				/>
			</div>
		`,
		'virtual:studio-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import EmailCanvasHost from 'virtual:EmailCanvasHost.svelte';
			import SiteEditorHost from 'virtual:SiteEditorHost.svelte';
			import PresenceHost from 'virtual:PresenceHost.svelte';
			import PositionBarHost from 'virtual:PositionBarHost.svelte';

			const mode = window.__HARNESS_MODE;
			const target = document.getElementById('app');
			if (mode === 'email') {
				window.__EMAIL_BLOCKS = window.__FIXTURE_DATA.initialBlocks;
				mount(EmailCanvasHost, { target, props: window.__FIXTURE_DATA });
			} else if (mode === 'site') {
				window.__SITE_BLOCKS = window.__FIXTURE_DATA.initialBlocks;
				mount(SiteEditorHost, { target, props: window.__FIXTURE_DATA });
			} else if (mode === 'presence') {
				mount(PresenceHost, { target, props: { data: window.__FIXTURE_DATA } });
			} else if (mode === 'position-bar') {
				mount(PositionBarHost, { target, props: window.__FIXTURE_DATA });
			}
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
	if (!address || typeof address === 'string') throw new Error('Expected TCP server address');

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-studio-position-focus-'));
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: tempCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: { alias: { '#lib': resolve(ROOT_DIR, 'src/lib') } },
		// Pre-bundle every dependency the harness pulls in before the first request. Without entries,
		// Vite discovers them while the page loads, re-optimizes, and force-reloads the page, which can
		// destroy the execution context or reset focus in the middle of a test.
		optimizeDeps: {
			entries: [
				'src/lib/components/groups/GroupEmailCanvas.svelte',
				'src/lib/components/groups/GroupSiteBlockEditor.svelte',
				'src/lib/components/ui/PositionAssignmentBar.svelte',
				'src/routes/groups/[slug]/manage/presence/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'studio-position-focus-virtual-entries',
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
	let nextId = 1;
	const registerFixture = (mode, payload) => {
		const id = String(nextId++);
		fixtures.set(id, { mode, payload });
		return id;
	};

	handleRequest = (req, res) => {
		const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${address.port}`);
		if (reqUrl.pathname === '/fixture') {
			const entry = fixtures.get(reqUrl.searchParams.get('id') || '');
			if (!entry) {
				res.statusCode = 404;
				res.end('Not found');
				return;
			}
			res.setHeader('Content-Type', 'text/html; charset=utf-8');
			res.end(`<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
<body class="bg-surface-950 text-surface-50">
<div id="app"></div>
<script>
window.__HARNESS_MODE = ${JSON.stringify(entry.mode)};
window.__FIXTURE_DATA = ${JSON.stringify(entry.payload)};
</script>
<script type="module" src="/@id/__x00__virtual:studio-harness"></script>
</body>
</html>`);
			return;
		}
		vite.middlewares(req, res, () => {
			res.statusCode = 404;
			res.end('Not found');
		});
	};

	harness = {
		baseUrl: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(tempCacheDir, { recursive: true, force: true });
		},
		vite
	};
});

async function openFixturePage(browser, url, viewport) {
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const page = await browser.newPage({ viewport });
		let sawOutdatedOptimizeDep = false;
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			if (sawOutdatedOptimizeDep) {
				await harness?.vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30000 });
			return page;
		} catch (err) {
			lastError = err;
			await harness?.vite?.waitForRequestsIdle?.().catch?.(() => {});
			await page.close().catch(() => {});
		}
	}
	throw lastError;
}

after(async () => {
	await harness?.close();
});

test('GroupEmailCanvas supports Insert position, outline PositionAssignmentBar without adding headings, 4px focus ring, and boundary focus retention', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const initialBlocks = [
			{ ...newEmailBlock('heading'), id: 'b-head', text: 'Spring Ride Roundup' },
			{ ...newEmailBlock('text'), id: 'b-text', text: 'Meet at 7:30 AM sharp at Papago Park.' },
			{ ...newEmailBlock('button'), id: 'b-btn', text: 'RSVP now' }
		];
		const id = harness.registerFixture('email', {
			initialBlocks,
			groupName: 'Tempe Bicycle Action Group'
		});
		const page = await openFixturePage(browser, `${harness.baseUrl}/fixture?id=${id}`, {
			width: 1600,
			height: 1000
		});

		// 1. Tab onto unselected [data-email-block-id] button and verify 4px inset focus ring and 2px solid outline
		const secondBlock = page.locator('[data-email-block-id="b-text"]');
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('[data-email-block-id="b-head"]').focus();
		await page.keyboard.press('Tab');
		const activeBlockId = await page.evaluate(
			() => document.activeElement?.getAttribute('data-email-block-id') || ''
		);
		assert.equal(activeBlockId, 'b-text');
		await page.waitForFunction(
			() => {
				const el = document.querySelector('[data-email-block-id="b-text"]');
				if (!el) return false;
				const style = getComputedStyle(el);
				const shadow = style.boxShadow;
				return (
					/inset/i.test(shadow) &&
					/(?:^|\s)4px\b/.test(shadow) &&
					style.outlineStyle === 'solid' &&
					style.outlineWidth === '2px'
				);
			},
			null,
			{ timeout: 2000 }
		);
		const standardFocusMetrics = await secondBlock.evaluate((el) => {
			const style = getComputedStyle(el);
			return {
				boxShadow: style.boxShadow,
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth
			};
		});
		assert.match(
			standardFocusMetrics.boxShadow,
			/inset/i,
			'Expected inset focus ring on unselected email block'
		);
		assert.match(
			standardFocusMetrics.boxShadow,
			/(?:^|\s)4px\b/,
			'Expected 4px inset focus ring on unselected email block'
		);
		assert.equal(
			standardFocusMetrics.outlineStyle,
			'solid',
			'Expected solid focus outline on unselected email block'
		);
		assert.equal(
			standardFocusMetrics.outlineWidth,
			'2px',
			'Expected 2px focus outline on unselected email block'
		);

		await page.emulateMedia({ forcedColors: 'active' });
		await page.locator('[data-email-block-id="b-head"]').focus();
		await page.keyboard.press('Tab');
		const forcedFocusMetrics = await secondBlock.evaluate((el) => {
			const style = getComputedStyle(el);
			return {
				isActive: document.activeElement === el,
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth
			};
		});
		assert.equal(forcedFocusMetrics.isActive, true);
		assert.equal(
			forcedFocusMetrics.outlineStyle,
			'solid',
			'Expected solid focus outline on email block under forced-colors: active'
		);
		assert.equal(
			forcedFocusMetrics.outlineWidth,
			'2px',
			'Expected 2px focus outline on email block under forced-colors: active'
		);
		await page.emulateMedia({ forcedColors: 'none' });

		// 2. Choose slot 0 (At top) in palette Insert position and activate Eyebrow/Label block
		const insertSelect = page.locator('#email-insert-position');
		await insertSelect.selectOption('0');
		await page.getByRole('button', { name: /Label/i }).click();
		const blocksAfterInsert = await page.evaluate(() => /** @type {any} */ (window).__EMAIL_BLOCKS);
		assert.equal(blocksAfterInsert.length, 4);
		assert.equal(blocksAfterInsert[0].type, 'eyebrow');
		assert.equal(blocksAfterInsert[1].id, 'b-head');

		// 3. Activate Reorder message and move bottom block to position 1 without adding headings
		await page.getByRole('button', { name: 'Reorder message' }).click();
		const outline = page.locator('[aria-label="Email structure"]');
		assert.equal(await outline.getByRole('button', { name: /Add or drop at top/i }).count(), 0);
		const outlinePosSelect = outline.locator('[data-focus-key="email-outline-b-btn-pos"]');
		await outlinePosSelect.selectOption('1');
		const blocksAfterOutlineMove = await page.evaluate(
			() => /** @type {any} */ (window).__EMAIL_BLOCKS
		);
		assert.equal(blocksAfterOutlineMove.length, 4, 'Outline reorder must not insert extra blocks');
		assert.equal(blocksAfterOutlineMove[0].id, 'b-btn');

		// 4. Select second block and click inspector Move up to top boundary (index 0) -> focus moves to enabled Move down
		await page.locator('[data-email-block-id="b-head"]').click();
		// Verify mounted inspector <aside> does not set aria-live while <LiveStatusRegion> stays mounted
		const liveRegionCheck = await page.evaluate(() => {
			const aside = document.querySelector(
				'aside[aria-labelledby="email-block-editor-eyebrow email-block-editor-title"]'
			);
			const liveRegions = document.querySelectorAll('[role="status"][aria-live="polite"]');
			return {
				hasAside: aside instanceof HTMLElement,
				asideAriaLive: aside?.getAttribute('aria-live') ?? null,
				statusRegionCount: liveRegions.length
			};
		});
		assert.deepEqual(liveRegionCheck, {
			hasAside: true,
			asideAriaLive: null,
			statusRegionCount: 1
		});
		// Move b-head to position 2 first via inspector Position select, then Move up to position 1
		await page.locator('[data-focus-key="email-inspector-b-head-pos"]').selectOption('2');
		const inspectorUp = page.locator('[data-focus-key="email-inspector-b-head-up"]');
		await inspectorUp.focus();
		await page.keyboard.press('Enter');
		const activeAfterBoundary = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			focusKey: document.activeElement?.getAttribute('data-focus-key') || '',
			disabled: /** @type {any} */ (document.activeElement)?.disabled ?? false
		}));
		assert.notEqual(activeAfterBoundary.tag, 'BODY');
		assert.equal(activeAfterBoundary.focusKey, 'email-inspector-b-head-down');
		assert.equal(activeAfterBoundary.disabled, false);

		if (CAPTURE_SCREENSHOTS) {
			// Focus an unselected canvas block so the screenshot shows the 4px focus ring + outline + inspector
			await page.locator('[data-email-block-id="b-text"]').focus();
			await page.screenshot({ path: '/tmp/email-canvas-verified.png' });
		}
	} finally {
		await browser.close();
	}
});

test('GroupSiteBlockEditor supports Insert position with hero lock and boundary-safe PositionAssignmentBar', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const group = {
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and better bicycling.'
		};
		const config = buildDefaultGroupSiteConfig(group);
		const initialBlocks = [
			createGroupSiteBlock('hero'),
			createGroupSiteBlock('events', { id: 'sec-events' }),
			createGroupSiteBlock('story', { id: 'sec-story' })
		];
		const id = harness.registerFixture('site', { initialBlocks, config, group });
		const page = await openFixturePage(browser, `${harness.baseUrl}/fixture?id=${id}`, {
			width: 1600,
			height: 1000
		});

		// 1. Choose position 2 (index 1, right after Hero) in Insert position and add Email signup
		await page.locator('#site-insert-position').selectOption('1');
		await page.getByRole('button', { name: /Email signup/i }).click();
		const blocksAfterInsert = await page.evaluate(() => /** @type {any} */ (window).__SITE_BLOCKS);
		assert.equal(blocksAfterInsert[0].type, 'hero', 'Hero must stay locked at index 0');
		assert.equal(blocksAfterInsert[1].type, 'email_signup', 'New section must insert at index 1');

		// 2. Select Events (now at index 2) and press Move up to hit top movable boundary (index 1)
		await page.locator('[data-editor-block-id="sec-events"] button').click();
		const moveUpBtn = page.locator('[data-focus-key="site-block-sec-events-up"]');
		await moveUpBtn.focus();
		await page.keyboard.press('Enter');

		const blocksAfterMove = await page.evaluate(() => /** @type {any} */ (window).__SITE_BLOCKS);
		assert.equal(blocksAfterMove[0].type, 'hero');
		assert.equal(blocksAfterMove[1].id, 'sec-events');

		const activeAfterBoundary = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			focusKey: document.activeElement?.getAttribute('data-focus-key') || '',
			disabled: /** @type {any} */ (document.activeElement)?.disabled ?? false
		}));
		assert.notEqual(activeAfterBoundary.tag, 'BODY');
		assert.equal(activeAfterBoundary.focusKey, 'site-block-sec-events-down');
		assert.equal(activeAfterBoundary.disabled, false);

		if (CAPTURE_SCREENSHOTS) {
			await page.screenshot({ path: '/tmp/site-block-editor-verified.png' });
		}
	} finally {
		await browser.close();
	}
});

test('Presence Studio keeps focus on boundary page moves and moves the same menu link twice on consecutive Enter presses', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const fixture = buildPresenceFixture();
		const id = harness.registerFixture('presence', fixture);
		const page = await openFixturePage(browser, `${harness.baseUrl}/fixture?id=${id}`, {
			width: 1440,
			height: 1000
		});

		// 1. Custom page ordering: select Routes and move to position 2 (top movable boundary) via Move up
		await page.getByRole('tab', { name: 'Routes', exact: true }).click();
		const pagePosSelect = page.locator('[data-focus-key="presence-page-routes-pos"]');
		await pagePosSelect.selectOption('3');
		const pageMoveUp = page.locator('[data-focus-key="presence-page-routes-up"]');
		await pageMoveUp.focus();
		await page.keyboard.press('Enter');
		const activeAfterPageBoundary = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			focusKey: document.activeElement?.getAttribute('data-focus-key') || '',
			disabled: /** @type {any} */ (document.activeElement)?.disabled ?? false
		}));
		assert.notEqual(activeAfterPageBoundary.tag, 'BODY');
		assert.equal(activeAfterPageBoundary.focusKey, 'presence-page-routes-down');
		assert.equal(activeAfterPageBoundary.disabled, false);

		// 2. Menu tab: press Enter twice on a menu link's Move down button -> same link moves two slots
		await page.getByRole('tab', { name: /Menu/i }).click();
		const getNavOrder = () =>
			page.evaluate(() =>
				Array.from(
					document.querySelectorAll('[data-focus-key^="presence-nav-"][data-focus-key$="-pos"]')
				).map((el) =>
					el
						.getAttribute('data-focus-key')
						?.replace(/^presence-nav-/, '')
						.replace(/-pos$/, '')
				)
			);
		const beforeNavOrder = await getNavOrder();
		assert.equal(beforeNavOrder[0], 'page:home', 'Home must stay fixed first');
		const targetNavId = beforeNavOrder[1];
		assert.ok(beforeNavOrder.length >= 4, 'Expected at least 4 navigation items');

		const navMoveDown = page.locator(`[data-focus-key="presence-nav-${targetNavId}-down"]`);
		await navMoveDown.focus();
		await page.keyboard.press('Enter');
		await page.keyboard.press('Enter');

		const afterNavOrder = await getNavOrder();
		assert.equal(afterNavOrder[0], 'page:home');
		assert.equal(
			afterNavOrder.indexOf(targetNavId),
			3,
			`Expected ${targetNavId} to move two positions from index 1 to index 3, got ${JSON.stringify(afterNavOrder)}`
		);

		const activeAfterNavMoves = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			focusKey: document.activeElement?.getAttribute('data-focus-key') || '',
			disabled: /** @type {any} */ (document.activeElement)?.disabled ?? false
		}));
		assert.notEqual(activeAfterNavMoves.tag, 'BODY');
		assert.ok(activeAfterNavMoves.focusKey.startsWith(`presence-nav-${targetNavId}-`));
		assert.equal(activeAfterNavMoves.disabled, false);

		if (CAPTURE_SCREENSHOTS) {
			await page.screenshot({ path: '/tmp/presence-menu-verified.png' });
		}
	} finally {
		await browser.close();
	}
});

test('PositionAssignmentBar enforces >=44px coarse-pointer touch targets across Position, Section, Move up, and Move down while preserving 36px desktop height', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const id = harness.registerFixture('position-bar', {
			itemLabel: 'Safety Checklist',
			index: 1,
			count: 4,
			groups: [
				{ value: 'general', label: 'General' },
				{ value: 'logistics', label: 'Logistics' }
			],
			groupValue: 'general'
		});

		const measureBar = (page) =>
			page.evaluate(() => {
				const keys = ['test-bar-pos', 'test-bar-group', 'test-bar-up', 'test-bar-down'];
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					controls: keys.map((key) => {
						const el = document.querySelector(`[data-focus-key="${key}"]`);
						if (!el) throw new Error(`Missing [data-focus-key="${key}"]`);
						const rect = el.getBoundingClientRect();
						const style = getComputedStyle(el);
						return {
							key,
							tag: el.tagName,
							height: rect.height,
							width: rect.width,
							fontSize: parseFloat(style.fontSize)
						};
					})
				};
			});

		// 1. Coarse-pointer mobile viewport (390x844): all 4 controls >= 44px tall, step buttons >= 44px wide, selects >= 16px font
		const coarseContext = await browser.newContext({
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true
		});
		const coarsePage = await coarseContext.newPage();
		await coarsePage.goto(`${harness.baseUrl}/fixture?id=${id}`, { waitUntil: 'domcontentloaded' });
		await coarsePage.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30000 });
		const coarseMetrics = await measureBar(coarsePage);
		assert.ok(
			coarseMetrics.docScrollWidth <= coarseMetrics.viewportWidth + 0.5,
			`Expected zero horizontal overflow on coarse-pointer PositionAssignmentBar, got ${coarseMetrics.docScrollWidth}`
		);
		for (const ctrl of coarseMetrics.controls) {
			assert.ok(
				ctrl.height >= 43.5,
				`Expected ${ctrl.key} height >= 44px on coarse pointer, got ${ctrl.height}px`
			);
			assert.ok(
				ctrl.width >= 43.5,
				`Expected ${ctrl.key} width >= 44px on coarse pointer, got ${ctrl.width}px`
			);
			if (ctrl.tag === 'SELECT') {
				assert.ok(
					ctrl.fontSize >= 16,
					`Expected ${ctrl.key} select font-size >= 16px on coarse pointer, got ${ctrl.fontSize}px`
				);
			}
		}
		if (CAPTURE_SCREENSHOTS) {
			await coarsePage.screenshot({ path: '/tmp/position-assignment-bar-mobile-390px.png' });
		}
		await coarseContext.close();

		// 2. Fine-pointer desktop viewport (1280x800): compact 36px height preserved
		const desktopContext = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			hasTouch: false,
			isMobile: false
		});
		const desktopPage = await desktopContext.newPage();
		await desktopPage.goto(`${harness.baseUrl}/fixture?id=${id}`, {
			waitUntil: 'domcontentloaded'
		});
		await desktopPage.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30000 });
		const desktopMetrics = await measureBar(desktopPage);
		for (const ctrl of desktopMetrics.controls) {
			assert.ok(
				ctrl.height >= 35 && ctrl.height <= 38,
				`Expected ${ctrl.key} to retain compact ~36px desktop height on fine pointer, got ${ctrl.height}px`
			);
		}
		await desktopContext.close();
	} finally {
		await browser.close();
	}
});

test('Presence Studio isolates block editor undo history across page switches, template apply, AI undo, and page removal', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const fixture = buildPresenceFixture();
		const id = harness.registerFixture('presence', fixture);
		const page = await openFixturePage(browser, `${harness.baseUrl}/fixture?id=${id}`, {
			width: 1600,
			height: 1000
		});

		const undoBtn = page.getByRole('button', { name: 'Undo layout change' });
		const redoBtn = page.getByRole('button', { name: 'Redo layout change' });
		const getBlockIds = () =>
			page.evaluate(() =>
				Array.from(document.querySelectorAll('[data-editor-block-id]')).map((el) =>
					el.getAttribute('data-editor-block-id')
				)
			);

		// 1. Edit Home page and verify Undo becomes enabled, then switch to Routes
		assert.equal(await undoBtn.isDisabled(), true, 'Undo should start disabled on Home');
		const initialHomeBlocks = await getBlockIds();
		await page.getByRole('button', { name: /^Text\b/i }).click();
		const editedHomeBlocks = await getBlockIds();
		assert.equal(editedHomeBlocks.length, initialHomeBlocks.length + 1);
		const addedHomeBlockId = editedHomeBlocks.find(
			(blockId) => !initialHomeBlocks.includes(blockId)
		);
		assert.ok(addedHomeBlockId, 'Expected a newly added block ID on Home');
		assert.equal(await undoBtn.isDisabled(), false, 'Undo should enable after adding a section');

		await page.getByRole('tab', { name: 'Routes', exact: true }).click();
		const routesBlocks = await getBlockIds();
		assert.equal(
			await undoBtn.isDisabled(),
			true,
			'Undo must be disabled after switching to Routes so Home history cannot overwrite Routes'
		);
		assert.equal(await redoBtn.isDisabled(), true, 'Redo must be disabled after switching pages');
		assert.ok(
			!routesBlocks.includes(addedHomeBlockId),
			'Routes must retain its own blocks and not contain the Home-only section'
		);

		// Switch back to Home and confirm Home kept its edit while starting with a fresh history
		await page.getByRole('tab', { name: /Home/i }).click();
		assert.deepEqual(await getBlockIds(), editedHomeBlocks);
		assert.equal(await undoBtn.isDisabled(), true);

		// 2. Template application on Home (same activeSitePageId === 'home') clears editor history
		await page.getByRole('button', { name: /^Text\b/i }).click();
		assert.equal(await undoBtn.isDisabled(), false);
		await page.getByRole('button', { name: 'Use this template' }).first().click();
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Apply template' }).click();
		await page.locator('dialog.confirm-dialog[open]').waitFor({ state: 'hidden' });
		await page.waitForFunction(
			() =>
				/** @type {HTMLButtonElement | null} */ (
					document.querySelector('button[aria-label="Undo layout change"]')
				)?.disabled === true
		);
		assert.equal(
			await undoBtn.isDisabled(),
			true,
			'Applying a template must reset editor undo history even when staying on Home'
		);

		// 3. AI draft apply and AI undo restoration on Home remount the editor and clear history
		await page.getByRole('button', { name: /^Text\b/i }).click();
		assert.equal(await undoBtn.isDisabled(), false);
		const preAiBlocks = await getBlockIds();

		const aiApplyResult = await page.evaluate(() => {
			const ctx = /** @type {any} */ (window).__ASSISTANT_CONTEXT?.pageConfig;
			const current = ctx.getContext().currentConfig;
			const nextPages = structuredClone(current.site_pages);
			nextPages[0].blocks = [
				nextPages[0].blocks[0],
				{
					id: 'ai-draft-text-block',
					type: 'text',
					eyebrow: 'AI Draft',
					title: 'AI Suggested Section',
					body: 'Generated draft content.'
				}
			];
			return ctx.applyDraft({
				source: 'ai',
				config: {
					...current,
					site_pages: nextPages,
					page_blocks: nextPages[0].blocks
				}
			});
		});
		assert.equal(aiApplyResult.ok, true);
		await page.waitForSelector('[data-editor-block-id="ai-draft-text-block"]');
		assert.equal(await undoBtn.isDisabled(), true, 'Applying an AI draft must reset undo history');

		await page.evaluate(() => {
			const root = document.querySelector('.site-preview-root');
			if (root) /** @type {any} */ (root).__beforeAiUndo = true;
		});

		const aiUndoResult = await page.evaluate(() =>
			/** @type {any} */ (window).__ASSISTANT_CONTEXT?.pageConfig?.undoDraft()
		);
		assert.equal(aiUndoResult.ok, true);
		await page.waitForFunction(
			() => !document.querySelector('[data-editor-block-id="ai-draft-text-block"]')
		);
		assert.deepEqual(await getBlockIds(), preAiBlocks);
		assert.equal(await undoBtn.isDisabled(), true, 'AI undo must keep block editor undo disabled');
		const wasRemountedOnAiUndo = await page.evaluate(() => {
			const root = document.querySelector('.site-preview-root');
			return Boolean(root) && /** @type {any} */ (root).__beforeAiUndo !== true;
		});
		assert.equal(
			wasRemountedOnAiUndo,
			true,
			'Restoring AI undo state must remount GroupSiteBlockEditor via editorResetVersion'
		);

		// 4. Page removal resets editor history when falling back to Home
		await page.getByRole('button', { name: /Add page/i }).click();
		const addedPageTab = page.locator('[role="tab"][id^="presence-site-page-tab-"]').last();
		const addedPageTabId = await addedPageTab.getAttribute('id');
		assert.ok(addedPageTabId, 'Expected newly added page tab');
		await page.getByRole('button', { name: /^Text\b/i }).click();
		assert.equal(await undoBtn.isDisabled(), false);
		await page.getByRole('button', { name: /Remove page/i }).click();
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove page' }).click();
		await page.locator('dialog.confirm-dialog[open]').waitFor({ state: 'hidden' });
		await page.waitForFunction((removedId) => !document.getElementById(removedId), addedPageTabId);
		assert.equal(
			await undoBtn.isDisabled(),
			true,
			'Removing a page must clear editor undo history'
		);
		assert.equal(await redoBtn.isDisabled(), true);

		if (CAPTURE_SCREENSHOTS) {
			await page.screenshot({ path: '/tmp/presence-block-editor-isolated.png' });
		}
	} finally {
		await browser.close();
	}
});

test('GroupSiteBlockEditor restores body overflow on mobile sheet unmount and defensively resets on standalone page change', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		// 1. Mobile sheet open in Presence Studio -> remount on page switch restores document.documentElement.style.overflow
		const fixture = buildPresenceFixture();
		const presenceId = harness.registerFixture('presence', fixture);
		const mobilePage = await openFixturePage(
			browser,
			`${harness.baseUrl}/fixture?id=${presenceId}`,
			{
				width: 390,
				height: 844
			}
		);

		assert.equal(
			await mobilePage.evaluate(() => document.documentElement.style.overflow),
			'',
			'Document overflow should start unset'
		);
		await mobilePage
			.getByRole('button', { name: /Add section/i })
			.first()
			.click();
		await mobilePage.waitForFunction(() => document.documentElement.style.overflow === 'hidden');
		assert.equal(
			await mobilePage.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Opening mobile palette dialog should lock document scroll'
		);

		// Trigger a page switch while the mobile dialog is open (remounts editor and runs onDestroy cleanup)
		await mobilePage.getByRole('tab', { name: 'Routes', exact: true }).evaluate((el) => {
			/** @type {HTMLElement} */ (el).click();
		});
		await mobilePage.waitForFunction(() => document.documentElement.style.overflow !== 'hidden');
		assert.equal(
			await mobilePage.evaluate(() => document.documentElement.style.overflow),
			'',
			'Unmounting editor on page switch must restore document.documentElement.style.overflow'
		);

		// 2. Standalone GroupSiteBlockEditor (no {#key} wrapper) resets undo history when page.id changes
		const group = {
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and better bicycling.'
		};
		const config = buildDefaultGroupSiteConfig(group);
		const homeBlocks = [
			createGroupSiteBlock('hero'),
			createGroupSiteBlock('events', { id: 'sec-events' })
		];
		const routesBlocks = [createGroupSiteBlock('hero', { id: 'routes-hero' })];
		const siteId = harness.registerFixture('site', {
			initialBlocks: homeBlocks,
			config,
			group,
			initialPage: { id: 'home', is_home: true, title: 'Home' }
		});
		const standalonePage = await openFixturePage(
			browser,
			`${harness.baseUrl}/fixture?id=${siteId}`,
			{
				width: 1440,
				height: 900
			}
		);

		const standaloneUndo = standalonePage.getByRole('button', { name: 'Undo layout change' });
		const standaloneRedo = standalonePage.getByRole('button', { name: 'Redo layout change' });
		assert.equal(await standaloneUndo.isDisabled(), true);
		await standalonePage.getByRole('button', { name: /^Text\b/i }).click();
		assert.equal(await standaloneUndo.isDisabled(), false);

		await standalonePage.evaluate(
			({ nextPage, nextBlocks }) => {
				/** @type {any} */ (window).__SET_SITE_EDITOR_PAGE(nextPage, nextBlocks);
			},
			{
				nextPage: { id: 'routes', is_home: false, title: 'Routes' },
				nextBlocks: routesBlocks
			}
		);
		await standalonePage.waitForFunction(
			() =>
				/** @type {HTMLButtonElement | null} */ (
					document.querySelector('button[aria-label="Undo layout change"]')
				)?.disabled === true
		);
		assert.equal(
			await standaloneUndo.isDisabled(),
			true,
			'Standalone GroupSiteBlockEditor must defensively clear undoStack when page.id changes'
		);
		assert.equal(await standaloneRedo.isDisabled(), true);
	} finally {
		await browser.close();
	}
});
