import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync
} from 'node:fs';
import http from 'node:http';
import { relative, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { parse } from 'svelte/compiler';
import { createServer as createViteServer } from 'vite';
import { getAssistantTriggerSuffix, getContextualModeDefaults } from '../ai/assistantHelpers.js';
import report from '../content/safetyReport.json' with { type: 'json' };
import { newEmailBlock } from '../groups/emailEditor.js';
import { createGroupSiteBlock } from '../microsites/blocks.js';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const SRC_DIR = resolve(ROOT_DIR, 'src');

const SVG_DATA_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#133b4d"/><circle cx="400" cy="300" r="140" fill="#d7f205"/></svg>'
	);

const UPDATED_SVELTE_FILES = new Set([
	'src/lib/components/ai/CoverMediaField.svelte',
	'src/lib/components/ai/GlobalAssistant.svelte',
	'src/lib/components/ai/LazyGlobalAssistant.svelte',
	'src/lib/components/groups/GroupEmailCanvas.svelte',
	'src/lib/components/groups/GroupSiteBlockEditor.svelte',
	'src/lib/components/groups/GroupSocialManager.svelte',
	'src/lib/components/learn/LearnMediaUploader.svelte',
	'src/lib/components/ride/RideEditor.svelte',
	'src/lib/components/safety-report/DesignGallery.svelte',
	'src/lib/components/ui/PositionAssignmentBar.svelte',
	'src/lib/components/volunteer/manage/ManageActionButton.svelte',
	'src/routes/[siteSlug]/+page.svelte',
	'src/routes/groups/[slug]/manage/accounting/+page.svelte',
	'src/routes/merch/+page.svelte'
]);

const ALLOWED_TOOLBAR_PREFIX_LABELS = new Set([
	'Desktop preview',
	'Tablet preview',
	'Phone preview',
	'Mobile preview',
	'Undo last edit',
	'Redo last edit'
]);

function walkSvelteFiles(dir) {
	const results = [];
	for (const entry of readdirSync(dir)) {
		const fullPath = resolve(dir, entry);
		if (statSync(fullPath).isDirectory()) {
			results.push(...walkSvelteFiles(fullPath));
		} else if (entry.endsWith('.svelte')) {
			results.push(fullPath);
		}
	}
	return results;
}

function normalizeLabelText(value) {
	return String(value ?? '')
		.replace(/[↓↗→←‹›×•·]/g, ' ')
		.replace(/[^\p{L}\p{N}+]+/gu, ' ')
		.trim()
		.toLowerCase();
}

async function launchChromium() {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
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
		if (!executablePath) return null;
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

async function gotoFixturePage(context, url, vite) {
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		const page = await context.newPage();
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			if (sawOutdatedOptimizeDep) {
				await vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30000 });
			return { page, pageErrors };
		} catch (err) {
			lastError = err;
			await vite?.waitForRequestsIdle?.().catch?.(() => {});
			await page.close().catch(() => {});
		}
	}
	throw lastError;
}

/**
 * Queries Chromium's Accessibility Tree alongside rendered visible DOM text
 * and returns WCAG 2.2 SC 2.5.3 analysis for every visible interactive control.
 */
async function collectControlAccessibilitySnapshot(context, page) {
	await page.evaluate(() => {
		let nextId = 1;
		for (const el of document.querySelectorAll(
			'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"]'
		)) {
			el.setAttribute('data-a11y-probe-id', String(nextId++));
		}
	});

	const domControls = await page.evaluate(() => {
		function isElementHidden(el) {
			if (!(el instanceof Element)) return false;
			if (el.closest('[hidden], [inert], [aria-hidden="true"], dialog:not([open])')) return true;
			const openModal = document.querySelector('dialog:modal');
			if (openModal && !openModal.contains(el)) return true;
			const closedDetails = el.closest('details:not([open])');
			if (closedDetails && !el.closest('summary')) return true;
			const style = window.getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden') return true;
			const rect = el.getBoundingClientRect();
			return rect.width === 0 && rect.height === 0;
		}

		function extractVisibleText(root) {
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
				acceptNode(node) {
					const parent = node.parentElement;
					if (!parent) return NodeFilter.FILTER_REJECT;
					if (
						parent.closest(
							'[aria-hidden="true"], .sr-only, svg, style, script, template, dialog:not([open])'
						)
					) {
						return NodeFilter.FILTER_REJECT;
					}
					/** @type {HTMLElement | null} */
					let cursor = parent;
					while (cursor && cursor !== root) {
						const cs = window.getComputedStyle(cursor);
						if (cs.display === 'none' || cs.visibility === 'hidden') {
							return NodeFilter.FILTER_REJECT;
						}
						cursor = cursor.parentElement;
					}
					return NodeFilter.FILTER_ACCEPT;
				}
			});
			const chunks = [];
			let current = walker.nextNode();
			while (current) {
				const text = (current.nodeValue || '').replace(/\s+/g, ' ').trim();
				if (text) chunks.push(text);
				current = walker.nextNode();
			}
			return chunks.join(' ').replace(/\s+/g, ' ').trim();
		}

		const items = [];
		for (const el of document.querySelectorAll('[data-a11y-probe-id]')) {
			if (isElementHidden(el)) continue;
			items.push({
				probeId: el.getAttribute('data-a11y-probe-id') || '',
				tag: el.tagName.toLowerCase(),
				role: el.getAttribute('role') || '',
				ariaLabel: el.getAttribute('aria-label'),
				visibleText: extractVisibleText(el),
				className: typeof el.className === 'string' ? el.className : '',
				inAssistantLane: Boolean(el.closest('.assistant-lane-root'))
			});
		}
		return items;
	});

	const cdp = await context.newCDPSession(page);
	await cdp.send('DOM.enable');
	await cdp.send('Accessibility.enable');
	const [{ root }, { nodes: fullAxNodes }] = await Promise.all([
		cdp.send('DOM.getDocument', { depth: -1 }),
		cdp.send('Accessibility.getFullAXTree')
	]);

	/** @type {Map<string, number>} */
	const probeToBackendId = new Map();
	const walkDom = (domNode) => {
		if (!domNode || typeof domNode !== 'object') return;
		const attrs = domNode.attributes;
		if (Array.isArray(attrs)) {
			for (let i = 0; i < attrs.length; i += 2) {
				if (attrs[i] === 'data-a11y-probe-id' && attrs[i + 1]) {
					probeToBackendId.set(attrs[i + 1], domNode.backendNodeId);
					break;
				}
			}
		}
		if (Array.isArray(domNode.children)) {
			for (const child of domNode.children) walkDom(child);
		}
	};
	walkDom(root);

	/** @type {Map<number, any>} */
	const axByBackendId = new Map();
	for (const axNode of fullAxNodes) {
		const backendId = axNode.backendDOMNodeId;
		if (backendId === undefined) continue;
		const existing = axByBackendId.get(backendId);
		if (!existing || (existing.ignored && !axNode.ignored && axNode.name?.value !== undefined)) {
			axByBackendId.set(backendId, axNode);
		}
	}

	const results = [];

	for (const ctrl of domControls) {
		const backendId = probeToBackendId.get(ctrl.probeId);
		let axNode = backendId !== undefined ? axByBackendId.get(backendId) : undefined;
		if (!axNode) {
			const { nodeId } = await cdp.send('DOM.querySelector', {
				nodeId: root.nodeId,
				selector: `[data-a11y-probe-id="${ctrl.probeId}"]`
			});
			if (!nodeId) continue;
			const { nodes } = await cdp.send('Accessibility.getPartialAXTree', {
				nodeId,
				fetchRelatives: false
			});
			axNode = nodes.find((n) => !n.ignored && n.name?.value !== undefined) || nodes[0];
		}
		const axName = String(axNode?.name?.value ?? '')
			.replace(/\s+/g, ' ')
			.trim();
		const normVisible = normalizeLabelText(ctrl.visibleText);
		const normAxName = normalizeLabelText(axName);
		const strippedSymbolsVisible = normVisible.replace(/^\+$/, '').trim();

		results.push({
			...ctrl,
			axRole: axNode?.role?.value || '',
			axName,
			normVisible: strippedSymbolsVisible,
			normAxName,
			containsVisibleLabel: !strippedSymbolsVisible || normAxName.includes(strippedSymbolsVisible),
			startsWithVisibleLabel:
				!strippedSymbolsVisible || normAxName.startsWith(strippedSymbolsVisible)
		});
	}

	await cdp.detach();
	return results;
}

let sharedHarness = null;

before(async () => {
	const virtualModules = {
		'$app/env': `
			export const browser = true;
			export const dev = true;
		`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = true;
			export const building = false;
			export const version = 'test';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
			export const replaceState = () => {};
			export const pushState = () => {};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
			export const applyAction = async () => {};
			export const deserialize = (x) => JSON.parse(x);
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				},
				get params() {
					return globalThis.__PAGE_PARAMS ?? {};
				},
				get data() {
					return globalThis.__FIXTURE_DATA ?? {};
				},
				get route() {
					return { id: globalThis.__ROUTE_ID ?? '/' };
				}
			};
		`,
		'virtual:AssistantHost.svelte': `
			<script>
				import GlobalAssistant from '/src/lib/components/ai/GlobalAssistant.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';

				const assistant = setAssistantContext();
				assistant.setPathname('/learn/safe-passing');
				assistant.register(() => ({
					mode: 'learn-article',
					articleTitle: 'Safe Passing Guide'
				}));
			</script>
			<GlobalAssistant />
		`,
		'virtual:public-home': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import HomePage from '/src/routes/+page.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<div id="route-slot"></div>',
				setup(target) {
					mount(HomePage, {
						target,
						props: { data: window.__FIXTURE_DATA.pageData }
					});
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA.layoutData, children }
			});
			window.__TEST_READY = true;
		`,
		'virtual:public-merch': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchPage from '/src/routes/merch/+page.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<div id="route-slot"></div>',
				setup(target) {
					mount(MerchPage, {
						target,
						props: { data: window.__FIXTURE_DATA.pageData }
					});
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA.layoutData, children }
			});
			window.__TEST_READY = true;
		`,
		'virtual:public-campaign': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import CampaignPage from '/src/routes/learn/safer-cycling-better-messages/+page.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<div id="route-slot"></div>',
				setup(target) {
					mount(CampaignPage, {
						target,
						props: { data: window.__FIXTURE_DATA.pageData }
					});
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA.layoutData, children }
			});
			window.__TEST_READY = true;
		`,
		'virtual:public-tbag': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import SiteLayout from '/src/routes/[siteSlug]/+layout.svelte';
			import SitePage from '/src/routes/[siteSlug]/+page.svelte';

			const children = createRawSnippet(() => ({
				render: () => '<div id="site-slot"></div>',
				setup(target) {
					mount(SitePage, {
						target,
						props: { data: window.__FIXTURE_DATA }
					});
					return () => {};
				}
			}));

			mount(SiteLayout, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA, children }
			});
			window.__TEST_READY = true;
		`,
		'virtual:components-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import IconCheck from '@lucide/svelte/icons/check';
			import IconTrash from '@lucide/svelte/icons/trash';
			import CoverMediaField from '/src/lib/components/ai/CoverMediaField.svelte';
			import LearnMediaUploader from '/src/lib/components/learn/LearnMediaUploader.svelte';
			import PositionAssignmentBar from '/src/lib/components/ui/PositionAssignmentBar.svelte';
			import ManageActionButton from '/src/lib/components/volunteer/manage/ManageActionButton.svelte';
			import AssistantHost from 'virtual:AssistantHost.svelte';

			window.__RELEASE_LEARN_AI_FETCH = null;
			window.fetch = async (input) => {
				const url = typeof input === 'string' ? input : input?.url || '';
				if (url.includes('/api/learn/ai')) {
					await new Promise((resolveAi) => {
						const fallbackTimer = setTimeout(resolveAi, 15_000);
						window.__RELEASE_LEARN_AI_FETCH = () => {
							clearTimeout(fallbackTimer);
							resolveAi(undefined);
						};
					});
					return new Response(
						JSON.stringify({ altText: 'Cyclists riding in a protected bike lane at dusk' }),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (url.includes('/api/learn/assets')) {
					return new Response(JSON.stringify({ assets: [] }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				return new Response(JSON.stringify({}), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			};

			if (!navigator.clipboard) {
				Object.defineProperty(navigator, 'clipboard', {
					value: { writeText: async () => {} },
					configurable: true
				});
			} else {
				navigator.clipboard.writeText = async () => {};
			}

			const fixture = window.__FIXTURE_DATA;
			mount(AssistantHost, {
				target: document.getElementById('mount-assistant'),
				props: {}
			});
			mount(PositionAssignmentBar, {
				target: document.getElementById('mount-position-bar'),
				props: {
					index: 1,
					total: 3,
					itemLabel: 'Hero Banner',
					onmove: () => {}
				}
			});
			mount(ManageActionButton, {
				target: document.getElementById('mount-manage-visible'),
				props: {
					label: 'Approve',
					ariaLabel: 'Approve Jane Rider',
					icon: IconCheck,
					onclick: () => {}
				}
			});
			mount(ManageActionButton, {
				target: document.getElementById('mount-manage-ellipsis'),
				props: {
					label: 'Sending…',
					ariaLabel: 'Sending all queued emails',
					loading: true,
					onclick: () => {}
				}
			});
			mount(ManageActionButton, {
				target: document.getElementById('mount-manage-icon-only'),
				props: {
					label: 'Delete shift',
					ariaLabel: 'Delete morning bike valet shift',
					icon: IconTrash,
					iconOnly: true,
					onclick: () => {}
				}
			});
			mount(CoverMediaField, {
				target: document.getElementById('mount-cover-media'),
				props: {
					label: 'Cover image',
					uploadButtonLabel: 'Upload image',
					value: ''
				}
			});
			mount(LearnMediaUploader, {
				target: document.getElementById('mount-learn-uploader'),
				props: {
					uploaded: fixture.uploaded,
					onInsertSnippet: (snippet) => {
						window.__INSERTED_SNIPPET = snippet;
						return true;
					}
				}
			});
			window.__TEST_READY = true;
		`,
		'virtual:editors-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupEmailCanvas from '/src/lib/components/groups/GroupEmailCanvas.svelte';
			import GroupSiteBlockEditor from '/src/lib/components/groups/GroupSiteBlockEditor.svelte';

			try {
				const fixture = window.__FIXTURE_DATA;
				window.__REORDERED_BLOCKS = null;
				mount(GroupEmailCanvas, {
					target: document.getElementById('mount-email-canvas'),
					props: {
						blocks: fixture.emailBlocks,
						groupName: 'Tempe Bicycle Action Group',
						defaultActionUrl: 'https://3fp.org/tempe-bicycle-action-group'
					}
				});
				mount(GroupSiteBlockEditor, {
					target: document.getElementById('mount-site-editor'),
					props: {
						blocks: fixture.siteBlocks,
						config: fixture.siteConfig,
						group: fixture.group,
						page: fixture.page,
						onchange: (nextBlocks) => {
							window.__REORDERED_BLOCKS = nextBlocks;
						}
					}
				});
				window.__TEST_READY = true;
			} catch (err) {
				window.__BOOT_ERROR = String(err?.stack || err);
				window.__TEST_READY = true;
			}
		`
	};

	const cacheParent = resolve(ROOT_DIR, '.cache');
	mkdirSync(cacheParent, { recursive: true });
	const viteCacheDir = mkdtempSync(resolve(cacheParent, 'vite-a11y-'));

	const fixtures = new Map();
	let nextId = 1;
	const registerFixture = (payload) => {
		const id = String(nextId++);
		fixtures.set(id, payload);
		return id;
	};

	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite not ready');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const fixtureId = url.searchParams.get('fixture') || '';
			if (fixtureId && fixtures.has(fixtureId)) {
				const payload = fixtures.get(fixtureId);
				const serialized = JSON.stringify(payload.data).replace(/</g, '\\u003c');
				const paramsSerialized = JSON.stringify(payload.params || {}).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	${payload.bodyHtml || '<div id="app"></div>'}
	<script>
		window.__FIXTURE_DATA = ${serialized};
		window.__PAGE_PARAMS = ${paramsSerialized};
		window.__ROUTE_ID = ${JSON.stringify(payload.routeId || '/')};
	</script>
	<script type="module" src="/@id/__x00__${payload.entry}"></script>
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
		cacheDir: viteCacheDir,
		publicDir: resolve(ROOT_DIR, 'static'),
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
				'src/routes/+layout.svelte',
				'src/routes/+page.svelte',
				'src/routes/merch/+page.svelte',
				'src/routes/learn/safer-cycling-better-messages/+page.svelte',
				'src/routes/[siteSlug]/+layout.svelte',
				'src/routes/[siteSlug]/+page.svelte',
				'src/lib/components/ai/LazyGlobalAssistant.svelte',
				'src/lib/components/ai/GlobalAssistant.svelte',
				'src/lib/components/ai/CoverMediaField.svelte',
				'src/lib/components/learn/LearnMediaUploader.svelte',
				'src/lib/components/ui/PositionAssignmentBar.svelte',
				'src/lib/components/volunteer/manage/ManageActionButton.svelte',
				'src/lib/components/groups/GroupEmailCanvas.svelte',
				'src/lib/components/groups/GroupSiteBlockEditor.svelte'
			]
		},
		plugins: [
			{
				name: 'a11y-label-in-name-virtual-entries',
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
	let sharedBrowser = null;
	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async getBrowser(t) {
			if (!sharedBrowser) {
				sharedBrowser = await launchChromium();
			}
			if (!sharedBrowser) {
				t.skip('No Chromium or Chrome executable available for Playwright accessibility test');
				return null;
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

test('assistantHelpers provides punctuation-prefixed triggerSuffix values across all assistant modes', () => {
	const modes = [
		{
			mode: 'discover',
			options: { pathname: '/' },
			badge: 'AI',
			suffix: ', open 3FP assistant (General discovery)'
		},
		{
			mode: 'learn-library',
			options: { categoryName: 'Commuting' },
			badge: 'Guide',
			suffix: ', open 3FP assistant (Library guide)'
		},
		{
			mode: 'learn-article',
			options: { articleTitle: 'Safe Passing' },
			badge: 'Article',
			suffix: ', open 3FP assistant (This article)'
		},
		{
			mode: 'safety-report',
			options: { pathname: '/learn/safer-cycling-better-messages' },
			badge: 'Report',
			suffix: ', open 3FP assistant (Safety report)'
		},
		{
			mode: 'learn-write',
			options: { canAskSavedArticle: true },
			badge: 'Write',
			suffix: ', open 3FP assistant (Article studio)'
		},
		{
			mode: 'ride-write',
			options: {},
			badge: 'Ride AI',
			suffix: ', open 3FP assistant (Ride Muse)'
		},
		{
			mode: 'group-site-write',
			options: {},
			badge: 'Site AI',
			suffix: ', open 3FP assistant (Website studio)'
		}
	];

	for (const expected of modes) {
		const meta = getContextualModeDefaults(expected.mode, expected.options);
		assert.equal(meta.buttonBadge, expected.badge);
		assert.equal(meta.triggerSuffix, expected.suffix);
		assert.equal(getAssistantTriggerSuffix(meta), expected.suffix);
		const combined = `${meta.buttonBadge}${getAssistantTriggerSuffix(meta)}`;
		assert.ok(
			normalizeLabelText(combined).startsWith(normalizeLabelText(meta.buttonBadge)),
			`Expected "${combined}" to start with "${meta.buttonBadge}"`
		);
	}
});

test('static Svelte AST check rejects aria-label overrides on controls with visible text across src/', () => {
	const files = walkSvelteFiles(SRC_DIR);
	assert.ok(files.length > 50, 'Expected to scan Svelte templates in src/');

	// Preserve non-goal CalendarDayOverflow.svelte contract explicitly
	const overflowSource = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/calendar/CalendarDayOverflow.svelte'),
		'utf8'
	);
	assert.match(
		overflowSource,
		/aria-label=\{`\+\$\{hiddenCount\} more\. Show all \$\{itemLabel\} for \$\{dateLabel\}`\}/
	);

	// Verify organizer controls in RideEditor, GroupSocialManager, and accounting/+page.svelte
	const rideEditorSource = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	assert.match(rideEditorSource, /Add skip<span\s+class="sr-only"\s*>, date or date range<\/span>/);
	assert.doesNotMatch(rideEditorSource, /aria-label="Add a skipped date or date range"/);
	assert.match(rideEditorSource, />\s*Clear link\s*<\/button>/);
	assert.match(rideEditorSource, />\s*Clear organizer\s*<\/button>/);
	assert.doesNotMatch(rideEditorSource, /Clear<span\s+class="sr-only">/);
	assert.doesNotMatch(
		rideEditorSource,
		/aria-label="Clear external (registration link|organizer name)"/
	);

	const socialSource = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/groups/GroupSocialManager.svelte'),
		'utf8'
	);
	assert.match(socialSource, /Add<span\s+class="sr-only"\s*>\s*,\s*schedule a post/);
	assert.doesNotMatch(socialSource, /aria-label=\{`Schedule a post[\s\S]{0,120}>\s*Add\s*</);

	const accountingSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/manage/accounting/+page.svelte'),
		'utf8'
	);
	assert.match(accountingSource, /View details<span\s+class="sr-only"\s*>/);
	assert.doesNotMatch(accountingSource, /aria-label="View latest \{latestSync\.provider\}/);

	const violations = [];

	for (const filePath of files) {
		const relPath = relative(ROOT_DIR, filePath).replaceAll('\\', '/');
		const source = readFileSync(filePath, 'utf8');
		const ast = parse(source, { modern: true });

		const getAttr = (node, name) =>
			(node.attributes || []).find((attr) => attr.type === 'Attribute' && attr.name === name);

		const isTruthyStaticAttr = (node, name) => {
			const attr = getAttr(node, name);
			if (!attr) return false;
			if (attr.value === true) return true;
			return Array.isArray(attr.value) && attr.value[0]?.type === 'Text'
				? attr.value[0].data === 'true'
				: false;
		};

		const hasSrOnlyClass = (node) => {
			const cls = getAttr(node, 'class');
			if (!cls || !Array.isArray(cls.value)) return false;
			return cls.value.some((chunk) => chunk.type === 'Text' && /\bsr-only\b/.test(chunk.data));
		};

		// Collects static text branches, using '\0' as a placeholder where dynamic ExpressionTags appear
		const collectVisibleTextBranches = (nodes) => {
			let branches = [''];
			for (const child of nodes || []) {
				if (child.type === 'Text') {
					const text = child.data.replace(/\s+/g, ' ').trim();
					if (text) {
						branches = branches.map((b) => (b ? `${b} ${text}` : text));
					}
				} else if (child.type === 'ExpressionTag') {
					branches = branches.map((b) => `${b}\0`);
				} else if (child.type === 'RegularElement') {
					if (
						isTruthyStaticAttr(child, 'aria-hidden') ||
						hasSrOnlyClass(child) ||
						child.name === 'svg' ||
						child.name === 'style' ||
						child.name === 'script'
					) {
						continue;
					}
					const sub = collectVisibleTextBranches(child.fragment?.nodes);
					const combined = [];
					for (const prefix of branches) {
						for (const suffix of sub) {
							combined.push([prefix, suffix].filter(Boolean).join(' '));
						}
					}
					branches = combined;
				} else if (child.type === 'IfBlock') {
					const cons = collectVisibleTextBranches(child.consequent?.nodes);
					const alt = child.alternate ? collectVisibleTextBranches(child.alternate.nodes) : [''];
					const sub = [...cons, ...alt];
					const combined = [];
					for (const prefix of branches) {
						for (const suffix of sub) {
							combined.push([prefix, suffix].filter(Boolean).join(' '));
						}
					}
					branches = combined;
				}
			}
			return branches;
		};

		const visit = (node) => {
			if (!node || typeof node !== 'object') return;
			if (node.type === 'RegularElement' || node.type === 'Component') {
				const roleAttr = getAttr(node, 'role');
				const roleText =
					roleAttr && Array.isArray(roleAttr.value) && roleAttr.value[0]?.type === 'Text'
						? roleAttr.value[0].data
						: '';
				const isInteractiveControl =
					node.name === 'button' ||
					node.name === 'a' ||
					roleText === 'button' ||
					roleText === 'link' ||
					(node.name === 'ManageActionButton' && !isTruthyStaticAttr(node, 'iconOnly'));

				const ariaAttr =
					getAttr(node, 'aria-label') ||
					(node.name === 'ManageActionButton' ? getAttr(node, 'ariaLabel') : null);

				if (isInteractiveControl && ariaAttr) {
					const rawAria = source.slice(ariaAttr.start, ariaAttr.end);
					const line = source.slice(0, node.start).split('\n').length;
					const visibleSegments = collectVisibleTextBranches(node.fragment?.nodes)
						.flatMap((branch) => branch.split('\0'))
						.map((text) => normalizeLabelText(text).replace(/^\+$/, '').trim())
						.filter((text) => /[a-z]{2,}/i.test(text));

					if (UPDATED_SVELTE_FILES.has(relPath) && visibleSegments.length > 0) {
						const staticAriaText =
							Array.isArray(ariaAttr.value) &&
							ariaAttr.value.length === 1 &&
							ariaAttr.value[0].type === 'Text'
								? ariaAttr.value[0].data
								: '';
						if (!ALLOWED_TOOLBAR_PREFIX_LABELS.has(staticAriaText)) {
							violations.push(
								`${relPath}:${line} reintroduced aria-label (${rawAria}) on control with visible text "${visibleSegments.join(' | ')}"`
							);
						}
					}

					const normalizedAriaRaw = normalizeLabelText(rawAria);
					for (const segment of new Set(visibleSegments)) {
						// SignupManagement row disclosure button uses pre-existing @const detailsAriaLabel
						if (
							relPath === 'src/lib/components/volunteer/manage/SignupManagement.svelte' &&
							rawAria === 'aria-label={detailsAriaLabel}'
						) {
							continue;
						}
						if (!normalizedAriaRaw.includes(segment)) {
							violations.push(
								`${relPath}:${line} visible text "${segment}" is missing from ${rawAria}`
							);
						}
					}
				}
			}

			for (const key of Object.keys(node)) {
				const value = node[key];
				if (Array.isArray(value)) value.forEach(visit);
				else if (value && typeof value === 'object') visit(value);
			}
		};

		visit(ast.fragment);
	}

	assert.deepEqual(violations, []);
});

test('Headless Chromium confirms zero WCAG 2.2 SC 2.5.3 failures across /, /merch, /learn/safer-cycling-better-messages?mode=campaign, and /tempe-bicycle-action-group', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const baseLayoutData = {
			user: null,
			userProfile: null,
			ownedGroups: [],
			claimedCodes: []
		};

		// 1. Public home route (/)
		const homeId = sharedHarness.registerFixture({
			entry: 'virtual:public-home',
			routeId: '/',
			data: {
				layoutData: baseLayoutData,
				pageData: {
					siteOrigin: 'https://3fp.org',
					featuredGroups: [
						{
							id: 'g-1',
							slug: 'tempe-bicycle-action-group',
							name: 'Tempe Bicycle Action Group',
							city: 'Tempe',
							state_region: 'AZ',
							cover_photo_url: SVG_DATA_IMAGE
						}
					],
					localGroups: [],
					localRides: []
				}
			}
		});
		let { page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/?fixture=${homeId}`,
			sharedHarness.vite
		);
		assert.deepEqual(pageErrors, []);

		const homeSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const homeFailures = homeSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(homeFailures, [], 'Expected zero SC 2.5.3 failures on /');
		const homeAssistant = homeSnapshot.find((item) => item.inAssistantLane);
		assert.ok(homeAssistant, 'Expected assistant trigger on /');
		assert.equal(homeAssistant.startsWithVisibleLabel, true);
		assert.match(homeAssistant.axName, /^AI\s*,\s*open 3FP assistant \(General discovery\)$/i);
		await page.close();

		// 2. Public merch storefront (/merch)
		const merchId = sharedHarness.registerFixture({
			entry: 'virtual:public-merch',
			routeId: '/merch',
			data: {
				layoutData: baseLayoutData,
				pageData: {
					isAdmin: false,
					store: {
						id: 'store-3fp',
						name: '3 Feet Please Supply',
						slug: 'main'
					},
					products: [
						{
							id: 'prod-jersey',
							name: 'High-Vis Peloton Jersey',
							description: 'Lightweight breathable jersey with 3FP reflective rear print.',
							featured_image_url: SVG_DATA_IMAGE,
							images: [SVG_DATA_IMAGE, `${SVG_DATA_IMAGE}#back`],
							variants: [
								{
									id: 'var-m',
									name: 'High-Vis Peloton Jersey / M',
									price_cents: 6500,
									is_active: true,
									option_values: { Size: 'M' }
								}
							]
						}
					]
				}
			}
		});
		({ page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/merch?fixture=${merchId}`,
			sharedHarness.vite
		));
		assert.deepEqual(pageErrors, []);

		const merchSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const merchFailures = merchSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(merchFailures, [], 'Expected zero SC 2.5.3 failures on /merch');

		const featuredBtn = merchSnapshot.find((item) => /Featured Drop/i.test(item.visibleText));
		assert.ok(featuredBtn, 'Expected Featured Drop button on /merch');
		assert.equal(
			featuredBtn.startsWithVisibleLabel,
			true,
			`Expected Featured Drop accessible name "${featuredBtn.axName}" to start with "${featuredBtn.visibleText}"`
		);
		assert.match(featuredBtn.axName, /High-Vis Peloton Jersey/i);

		const slideBtns = merchSnapshot.filter((item) => /Tap to expand/i.test(item.visibleText));
		assert.equal(slideBtns.length, 2, 'Expected 2 carousel slide buttons on /merch');
		for (const slideBtn of slideBtns) {
			assert.equal(
				slideBtn.startsWithVisibleLabel,
				true,
				`Expected carousel button "${slideBtn.axName}" to start with "${slideBtn.visibleText}"`
			);
			assert.match(slideBtn.axName, /High-Vis Peloton Jersey/i);
		}
		await page.close();

		// 3. Public campaign kit route (/learn/safer-cycling-better-messages?mode=campaign)
		const campaignId = sharedHarness.registerFixture({
			entry: 'virtual:public-campaign',
			routeId: '/learn/safer-cycling-better-messages',
			data: {
				layoutData: baseLayoutData,
				pageData: { report }
			}
		});
		({ page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/learn/safer-cycling-better-messages?mode=campaign&fixture=${campaignId}`,
			sharedHarness.vite
		));
		assert.deepEqual(pageErrors, []);

		const campaignSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const campaignFailures = campaignSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(
			campaignFailures,
			[],
			'Expected zero SC 2.5.3 failures on /learn/safer-cycling-better-messages?mode=campaign'
		);

		const campaignAssistant = campaignSnapshot.find((item) => item.inAssistantLane);
		assert.ok(campaignAssistant, 'Expected assistant trigger on campaign route');
		assert.equal(campaignAssistant.startsWithVisibleLabel, true);
		assert.match(campaignAssistant.axName, /open 3FP assistant/i);

		const setPreviewButtons = campaignSnapshot.filter((item) =>
			/^\d+-page set$/i.test(item.visibleText)
		);
		assert.ok(setPreviewButtons.length > 0, 'Expected DesignGallery preview buttons');
		for (const previewBtn of setPreviewButtons) {
			assert.equal(previewBtn.startsWithVisibleLabel, true);
			assert.doesNotMatch(previewBtn.axName, /[↓↗→←‹›]/);
		}

		for (const expectedDownloadPrefix of ['PDF', 'PNG', 'PPTX', 'Make a Canva copy']) {
			const matchingLinks = campaignSnapshot.filter((item) =>
				item.visibleText.toLowerCase().startsWith(expectedDownloadPrefix.toLowerCase())
			);
			assert.ok(
				matchingLinks.length > 0,
				`Expected DesignGallery links starting with "${expectedDownloadPrefix}"`
			);
			for (const link of matchingLinks) {
				assert.equal(
					link.startsWithVisibleLabel,
					true,
					`Expected "${link.axName}" to start with "${link.visibleText}"`
				);
				assert.doesNotMatch(link.axName, /[↓↗]/);
			}
		}

		// 4. Partner microsite (/tempe-bicycle-action-group)
		const tbagGroup = {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			microsite_slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			cover_photo_url: SVG_DATA_IMAGE,
			logo_url: SVG_DATA_IMAGE,
			tagline: 'Building a safer, more connected bike city in Tempe.'
		};
		const heroBlock = createGroupSiteBlock('hero', {
			overrides: { eyebrow: 'Advocacy & Rides', title: 'Tempe Bicycle Action Group' }
		});
		const galleryBlock = createGroupSiteBlock('gallery', {
			overrides: { eyebrow: 'Community Photos', title: 'Rides Around Tempe' }
		});
		const tbagBlocks = [heroBlock, galleryBlock];
		const tbagPage = {
			id: 'home',
			title: 'Home',
			slug: '',
			description: tbagGroup.tagline,
			is_home: true,
			blocks: tbagBlocks
		};
		const tbagConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(tbagGroup), {
			site_title: tbagGroup.name,
			site_tagline: tbagGroup.tagline,
			site_variant: 'tbag',
			page_blocks: tbagBlocks,
			site_pages: [tbagPage]
		});
		const tbagId = sharedHarness.registerFixture({
			entry: 'virtual:public-tbag',
			routeId: '/[siteSlug]',
			params: { siteSlug: 'tempe-bicycle-action-group' },
			data: {
				site: {
					group: tbagGroup,
					siteConfig: tbagConfig,
					basePath: '/tempe-bicycle-action-group',
					announcementIsActive: false,
					taxonomy: { audiences: ['All riders'], disciplines: ['Advocacy'], skills: ['All'] },
					rides: [],
					volunteerEvents: [],
					newsPosts: [],
					instagramPosts: [],
					photoBucket: {
						slug: 'tempe-gallery',
						title: 'Tempe Rides',
						image_assets: [
							{
								id: 'img-1',
								url: SVG_DATA_IMAGE,
								href: SVG_DATA_IMAGE,
								title: 'Mill Avenue Bike Valet Crew',
								alt_text: 'Volunteers parked bikes at Mill Avenue valet corral',
								metadata: { source_url: 'https://biketempe.org/photos/mill-ave-valet.jpg' }
							},
							{
								id: 'img-2',
								url: SVG_DATA_IMAGE,
								href: SVG_DATA_IMAGE,
								title: 'Tempe Town Lake Sunset Roll',
								alt_text: 'Cyclists crossing Tempe Town Lake bridge at sunset',
								metadata: { source_url: 'https://biketempe.org/photos/town-lake-sunset.jpg' }
							}
						]
					},
					contactLinks: [],
					storyParagraphs: ['Community bike advocacy in Tempe, Arizona.'],
					actions: [
						{ label: 'Join TBAG', href: '/tempe-bicycle-action-group/join', external: false }
					]
				},
				currentPage: tbagPage
			}
		});
		await page.close();
		({ page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/tempe-bicycle-action-group?fixture=${tbagId}`,
			sharedHarness.vite
		));
		assert.deepEqual(pageErrors, []);

		const tbagSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const tbagFailures = tbagSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(
			tbagFailures,
			[],
			'Expected zero SC 2.5.3 failures on /tempe-bicycle-action-group'
		);

		const galleryLinks = tbagSnapshot.filter((item) => /^View photo$/i.test(item.visibleText));
		assert.equal(galleryLinks.length, 2, 'Expected 2 microsite gallery photo links');
		assert.match(galleryLinks[0].axName, /^View photo\s*,\s*Mill Avenue Bike Valet Crew/i);
		assert.match(galleryLinks[1].axName, /^View photo\s*,\s*Tempe Town Lake Sunset Roll/i);
	} finally {
		await context.close();
	}
});

test('GlobalAssistant, shared primitives, CoverMediaField, and LearnMediaUploader dynamic states preserve prefix accessible names', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const fixtureId = sharedHarness.registerFixture({
			entry: 'virtual:components-harness',
			bodyHtml: `
				<div class="app-shell" style="padding: 1.5rem; display: grid; gap: 1.5rem;">
					<section id="mount-position-bar"></section>
					<section style="display:flex;gap:0.75rem;align-items:center">
						<div id="mount-manage-visible"></div>
						<div id="mount-manage-ellipsis"></div>
						<div id="mount-manage-icon-only"></div>
					</section>
					<section id="mount-cover-media"></section>
					<section id="mount-learn-uploader"></section>
					<section id="mount-assistant"></section>
				</div>
			`,
			data: {
				uploaded: [
					{
						id: 'asset-img-1',
						assetKey: 'asset-img-1',
						url: SVG_DATA_IMAGE,
						fileName: 'protected-lane-dusk.jpg',
						mimeType: 'image/jpeg',
						isImage: true,
						altText: 'Cyclists in protected lane',
						isDecorative: false,
						sizeBytes: 184320
					},
					{
						id: 'asset-doc-1',
						assetKey: 'asset-doc-1',
						url: 'https://3fp.org/files/safety-brief.pdf',
						fileName: 'safety-brief.pdf',
						mimeType: 'application/pdf',
						isImage: false,
						sizeBytes: 512000
					}
				]
			}
		});

		const { page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/__components?fixture=${fixtureId}`,
			sharedHarness.vite
		);
		assert.deepEqual(pageErrors, []);

		const initialSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const initialFailures = initialSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(initialFailures, []);

		// PositionAssignmentBar unbroken "Move up" / "Move down" (CSS uppercase transforms AX text)
		const moveUp = initialSnapshot.find((c) => c.visibleText === 'Move up');
		const moveDown = initialSnapshot.find((c) => c.visibleText === 'Move down');
		assert.ok(moveUp && moveDown, 'Expected Move up and Move down buttons');
		assert.equal(moveUp.startsWithVisibleLabel, true);
		assert.equal(moveDown.startsWithVisibleLabel, true);
		assert.match(moveUp.axName, /^Move up\s*,\s*Hero Banner$/i);
		assert.match(moveDown.axName, /^Move down\s*,\s*Hero Banner$/i);

		// ManageActionButton visible, ellipsis, and icon-only states
		const approveBtn = initialSnapshot.find((c) => c.visibleText === 'Approve');
		assert.ok(approveBtn);
		assert.equal(approveBtn.startsWithVisibleLabel, true);
		assert.match(approveBtn.axName, /^Approve\s*,\s*Jane Rider$/i);

		const sendingBtn = initialSnapshot.find((c) => c.visibleText === 'Sending…');
		assert.ok(sendingBtn);
		assert.equal(sendingBtn.startsWithVisibleLabel, true);
		assert.match(sendingBtn.axName, /^Sending…\s*,\s*all queued emails$/i);

		const deleteIconBtn = initialSnapshot.find((c) =>
			/^Delete morning bike valet shift$/i.test(c.axName)
		);
		assert.ok(deleteIconBtn, 'Expected iconOnly ManageActionButton to preserve aria-label');
		assert.equal(deleteIconBtn.visibleText, '');

		// CoverMediaField empty dropzone
		const dropzone = initialSnapshot.find((c) =>
			c.visibleText.startsWith('Drop a cover image here')
		);
		assert.ok(dropzone, 'Expected CoverMediaField empty dropzone');
		assert.equal(dropzone.startsWithVisibleLabel, true);
		assert.match(dropzone.axName, /Cover image \(Upload image\)$/i);

		// LearnMediaUploader preview buttons & initial action labels
		const previewButtons = initialSnapshot.filter((c) => c.visibleText === 'Preview');
		assert.equal(previewButtons.length, 2, 'Expected Preview buttons for image and document cards');
		for (const previewBtn of previewButtons) {
			assert.equal(previewBtn.startsWithVisibleLabel, true);
		}
		assert.ok(
			previewButtons.some((c) => /^Preview\s*,\s*safety-brief\.pdf$/i.test(c.axName)),
			'Expected document card Preview button with trailing filename context'
		);
		assert.ok(
			previewButtons.some((c) => /^Preview\s*,\s*protected-lane-dusk\.jpg$/i.test(c.axName)),
			'Expected image card Preview button with trailing filename context'
		);

		const draftBtnInitial = initialSnapshot.find((c) => c.visibleText === 'Draft with AI');
		assert.ok(draftBtnInitial);
		assert.equal(draftBtnInitial.startsWithVisibleLabel, true);
		assert.match(
			draftBtnInitial.axName,
			/^Draft with AI\s*,\s*alt text for protected-lane-dusk\.jpg$/i
		);

		// Dynamic state 1: "Drafting…" during AI alt-text generation
		await page.getByRole('button', { name: /^Draft with AI/i }).click();
		await page.waitForFunction(() =>
			Array.from(document.querySelectorAll('button')).some((b) =>
				(b.textContent || '').includes('Drafting…')
			)
		);
		const draftingSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const draftingBtn = draftingSnapshot.find((c) => c.visibleText === 'Drafting…');
		assert.ok(draftingBtn, 'Expected Drafting… button during transition');
		assert.equal(draftingBtn.startsWithVisibleLabel, true);
		assert.match(draftingBtn.axName, /^Drafting…\s*,\s*alt text for protected-lane-dusk\.jpg$/i);
		await page.evaluate(() => {
			/** @type {any} */ (window).__RELEASE_LEARN_AI_FETCH?.();
		});

		// Wait for draft completion
		await page.waitForFunction(() =>
			Array.from(document.querySelectorAll('button')).some((b) =>
				(b.textContent || '').includes('Draft with AI')
			)
		);

		// Dynamic state 2: "Inserted" after clicking Insert
		await page
			.getByRole('button', { name: /^Insert\s*,\s*protected-lane-dusk\.jpg into article$/i })
			.click();
		const insertedSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const insertedBtn = insertedSnapshot.find((c) => c.visibleText === 'Inserted');
		assert.ok(insertedBtn, 'Expected Inserted button state');
		assert.equal(insertedBtn.startsWithVisibleLabel, true);
		assert.match(insertedBtn.axName, /^Inserted\s*,\s*protected-lane-dusk\.jpg into article$/i);

		// Dynamic state 3: "Copy markdown" -> "Copied" inside preview modal & focus restoration on close
		const imagePreviewTrigger = page.getByRole('button', {
			name: /^Preview\s*,\s*protected-lane-dusk\.jpg$/i
		});
		await imagePreviewTrigger.click();
		await page.waitForSelector('dialog[open]');

		const modalSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const modalFailures = modalSnapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(modalFailures, [], 'Expected zero SC 2.5.3 failures inside preview dialog');
		const copyMarkdownBtn = modalSnapshot.find((c) => c.visibleText === 'Copy markdown');
		assert.ok(copyMarkdownBtn, 'Expected Copy markdown button in preview dialog');
		assert.equal(copyMarkdownBtn.startsWithVisibleLabel, true);
		assert.match(copyMarkdownBtn.axName, /^Copy markdown\s*,\s*for protected-lane-dusk\.jpg$/i);

		await page
			.getByRole('button', { name: /^Copy markdown\s*,\s*for protected-lane-dusk\.jpg$/i })
			.click();
		const copiedSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const copiedBtn = copiedSnapshot.find((c) => c.visibleText === 'Copied');
		assert.ok(copiedBtn, 'Expected Copied button state');
		assert.equal(copiedBtn.startsWithVisibleLabel, true);
		assert.match(copiedBtn.axName, /^Copied\s*,\s*markdown for protected-lane-dusk\.jpg$/i);

		await page.getByRole('button', { name: /^Close media preview$/i }).click();
		await page.waitForFunction(() => !document.querySelector('dialog[open]'));
		const restoredFocusLabel = await page.evaluate(
			() => document.activeElement?.textContent?.replace(/\s+/g, ' ').trim() || ''
		);
		assert.match(restoredFocusLabel, /^Preview,\s*protected-lane-dusk\.jpg$/i);

		// GlobalAssistant closed -> open icon-only toggle
		const closedAssistant = initialSnapshot.find((c) => c.inAssistantLane);
		assert.ok(closedAssistant, 'Expected closed GlobalAssistant trigger');
		assert.equal(closedAssistant.startsWithVisibleLabel, true);
		assert.match(closedAssistant.axName, /^Article\s*,\s*open 3FP assistant \(This article\)$/i);

		await page.locator('.assistant-lane-root button').click();
		await page.waitForSelector('.assistant-lane-dialog');
		const openSnapshot = await collectControlAccessibilitySnapshot(context, page);
		const openToggle = openSnapshot.find((c) => /^Close 3FP assistant$/i.test(c.axName));
		assert.ok(openToggle, 'Expected open GlobalAssistant icon-only close trigger');
		assert.equal(openToggle.visibleText, '');
	} finally {
		await context.close();
	}
});

test('GroupEmailCanvas and GroupSiteBlockEditor expose block headings and copy alongside edit controls and preserve keyboard/drag interactions', async (t) => {
	const browser = await sharedHarness.getBrowser(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1400, height: 960 } });
	try {
		const headingEmailBlock = {
			...newEmailBlock('heading'),
			text: 'Spring Bike Valet Schedule'
		};
		const textEmailBlock = {
			...newEmailBlock('text'),
			text: 'Volunteers helped park 420 bikes at Tempe Town Lake.'
		};
		const dividerEmailBlock = newEmailBlock('divider');

		const group = {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and welcoming rides across Tempe.',
			cover_photo_url: SVG_DATA_IMAGE
		};
		const heroSiteBlock = createGroupSiteBlock('hero', {
			overrides: { eyebrow: 'Welcome Riders', title: 'Tempe Bicycle Action Group' }
		});
		const storySiteBlock = createGroupSiteBlock('story', {
			overrides: {
				eyebrow: 'Our Mission',
				title: 'Neighborhood Streets Built for Everyone',
				body: 'We organize social rides and advocate for protected bike lanes.'
			}
		});
		const gallerySiteBlock = createGroupSiteBlock('gallery', {
			overrides: {
				eyebrow: 'Community Photos',
				title: 'Frequently Asked Rider Questions'
			}
		});
		const siteBlocks = [heroSiteBlock, storySiteBlock, gallerySiteBlock];
		const sitePage = {
			id: 'home',
			title: 'Home',
			slug: '',
			description: group.tagline,
			is_home: true,
			blocks: siteBlocks
		};
		const siteConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
			site_title: group.name,
			site_tagline: group.tagline,
			home_intro: 'We organize social rides and advocate for protected bike lanes.',
			page_blocks: siteBlocks,
			site_pages: [sitePage]
		});

		const fixtureId = sharedHarness.registerFixture({
			entry: 'virtual:editors-harness',
			bodyHtml: `
				<div class="app-shell" style="padding: 1.5rem; display: grid; gap: 2rem;">
					<section id="mount-email-canvas"></section>
					<section id="mount-site-editor"></section>
				</div>
			`,
			data: {
				emailBlocks: [headingEmailBlock, textEmailBlock, dividerEmailBlock],
				siteBlocks,
				siteConfig,
				group,
				page: sitePage
			}
		});

		const { page, pageErrors } = await gotoFixturePage(
			context,
			`${sharedHarness.origin}/__editors?fixture=${fixtureId}`,
			sharedHarness.vite
		);
		const bootError = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return win.__BOOT_ERROR || null;
		});
		assert.equal(bootError, null);
		assert.deepEqual(pageErrors, []);

		const snapshot = await collectControlAccessibilitySnapshot(context, page);
		const failures = snapshot.filter((item) => !item.containsVisibleLabel);
		assert.deepEqual(failures, [], 'Expected zero SC 2.5.3 failures across both block editors');

		// GroupEmailCanvas: copy blocks expose visible copy BEFORE edit context; divider block has descriptive name
		const emailHeadingBtn = snapshot.find((item) =>
			item.visibleText.includes('Spring Bike Valet Schedule')
		);
		assert.ok(emailHeadingBtn, 'Expected GroupEmailCanvas heading block button');
		assert.equal(emailHeadingBtn.startsWithVisibleLabel, true);
		assert.match(emailHeadingBtn.axName, /,\s*edit Headline block 1$/i);

		const emailTextBtn = snapshot.find((item) =>
			item.visibleText.includes('Volunteers helped park 420 bikes')
		);
		assert.ok(emailTextBtn, 'Expected GroupEmailCanvas text block button');
		assert.equal(emailTextBtn.startsWithVisibleLabel, true);
		assert.match(emailTextBtn.axName, /,\s*edit Text block 2$/i);

		const emailDividerBtn = snapshot.find((item) => /^Edit Divider block 3$/i.test(item.axName));
		assert.ok(emailDividerBtn, 'Expected textless divider block to expose "Edit Divider block 3"');
		assert.equal(emailDividerBtn.visibleText, '');

		// GroupSiteBlockEditor: Full AXTree exposes section headings & copy alongside sibling edit buttons
		const cdp = await context.newCDPSession(page);
		await cdp.send('Accessibility.enable');
		const { nodes: fullAxNodes } = await cdp.send('Accessibility.getFullAXTree');
		await cdp.detach();

		const axHeadings = fullAxNodes
			.filter((n) => !n.ignored && n.role?.value === 'heading')
			.map((n) => n.name?.value || '');
		assert.ok(
			axHeadings.some((h) => h.includes('Tempe Bicycle Action Group')),
			`Expected Hero heading in Accessibility Tree, got: ${JSON.stringify(axHeadings)}`
		);
		assert.ok(
			axHeadings.some((h) => h.includes('Neighborhood Streets Built for Everyone')),
			`Expected Story heading in Accessibility Tree, got: ${JSON.stringify(axHeadings)}`
		);
		assert.ok(
			axHeadings.some((h) => h.includes('Frequently Asked Rider Questions')),
			`Expected FAQ heading in Accessibility Tree, got: ${JSON.stringify(axHeadings)}`
		);

		const axStaticTexts = fullAxNodes
			.filter((n) => !n.ignored && n.role?.value === 'StaticText')
			.map((n) => n.name?.value || '');
		assert.ok(
			axStaticTexts.some((txt) =>
				txt.includes('We organize social rides and advocate for protected bike lanes.')
			),
			'Expected Story section paragraph copy in Accessibility Tree'
		);

		const siteEditButtons = snapshot.filter((item) => /^Edit .+, section \d+:/i.test(item.axName));
		assert.equal(siteEditButtons.length, 3, 'Expected 3 sibling section edit buttons');

		// Verify keyboard focus & Enter activation on section 3 button
		const faqEditBtn = page.getByRole('button', {
			name: /Edit .*, section 3: Frequently Asked Rider Questions/i
		});
		await faqEditBtn.focus();
		await page.keyboard.press('Enter');
		assert.equal(await faqEditBtn.getAttribute('aria-pressed'), 'true');

		// Verify HTML5 drag-and-drop section reordering moves section 3 before section 2
		const dragResult = await page.evaluate(() => {
			const buttons = Array.from(
				document.querySelectorAll('[data-editor-block-id] > button[draggable="true"]')
			);
			const faqButton = buttons[1]; // section 3 (index 2; hero at index 0 is not draggable)
			const dropZoneBeforeStory = document.querySelector('[data-site-drop-index="1"]');
			if (!faqButton || !dropZoneBeforeStory) return null;

			const dataTransfer = new DataTransfer();
			faqButton.dispatchEvent(
				new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer })
			);
			dropZoneBeforeStory.dispatchEvent(
				new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer })
			);
			dropZoneBeforeStory.dispatchEvent(
				new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer })
			);
			faqButton.dispatchEvent(
				new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer })
			);
			const win = /** @type {any} */ (window);
			return (win.__REORDERED_BLOCKS || []).map((/** @type {{ type: string }} */ b) => b.type);
		});
		assert.deepEqual(dragResult, ['hero', 'gallery', 'story']);
	} finally {
		await context.close();
	}
});
