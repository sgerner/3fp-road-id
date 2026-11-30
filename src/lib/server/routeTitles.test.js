import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { isRedirect } from '@sveltejs/kit';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { parse } from 'svelte/compiler';
import { createServer as createViteServer } from 'vite';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import { isDedicatedMicrositeHostname, resolveMicrositeBasePath } from '../microsites/host.js';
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
 * @param {any} node
 * @param {(entry: any) => void} visit
 */
function walkAst(node, visit) {
	if (!node || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) walkAst(item, visit);
		} else if (value && typeof value === 'object') {
			walkAst(value, visit);
		}
	}
}

/**
 * Inspects a Svelte component source string to determine if it emits a descriptive
 * `<svelte:head><title>` or `<PageTitle title=...>` (rejecting empty or bare generic titles).
 *
 * @param {string} source
 * @returns {{ hasDescriptiveTitle: boolean, detail: string }}
 */
function inspectSvelteSourceTitleCoverage(source) {
	const ast = parse(source, { modern: true });
	let foundTitle = false;
	let detail = 'missing <svelte:head><title>, <PageTitle>, or <SeoHead>';

	walkAst(ast.fragment, (node) => {
		if (foundTitle) return;

		if (node.type === 'Component' && (node.name === 'PageTitle' || node.name === 'SeoHead')) {
			const titleAttr = (node.attributes || []).find(
				(/** @type {any} */ attr) => attr.type === 'Attribute' && attr.name === 'title'
			);
			if (!titleAttr || titleAttr.value === true) {
				detail = `<${node.name}> missing title prop`;
				return;
			}
			const chunks = Array.isArray(titleAttr.value) ? titleAttr.value : [titleAttr.value];
			const textValue = chunks
				.map((/** @type {any} */ chunk) => {
					if (chunk.type === 'Text') return chunk.data;
					if (chunk.type === 'ExpressionTag') {
						return source.slice(chunk.expression.start, chunk.expression.end);
					}
					return '';
				})
				.join('')
				.trim();
			if (!textValue || textValue === SITE_NAME) {
				detail = `<${node.name}> has generic or empty title (${textValue || 'empty'})`;
				return;
			}
			foundTitle = true;
			detail = `${node.name}(${textValue})`;
			return;
		}

		if (node.type === 'SvelteHead') {
			walkAst(node.fragment, (child) => {
				if (foundTitle) return;
				if (
					child.type === 'TitleElement' ||
					(child.type === 'RegularElement' && child.name === 'title')
				) {
					const rawInner = (child.fragment?.nodes || [])
						.map((/** @type {any} */ n) => {
							if (n.type === 'Text') return n.data;
							if (n.type === 'ExpressionTag') {
								return `{${source.slice(n.expression.start, n.expression.end).trim()}}`;
							}
							return '';
						})
						.join('')
						.trim();
					if (!rawInner || rawInner === SITE_NAME) {
						detail = `<title> is empty or bare generic (${rawInner || 'empty'})`;
						return;
					}
					foundTitle = true;
					detail = `<title>${rawInner}</title>`;
				}
			});
		}
	});

	return { hasDescriptiveTitle: foundTitle, detail };
}

/**
 * Resolves local `.svelte` imports declared in a route component so thin wrapper
 * routes (e.g. `LegalDocumentShell`, `LearnAuthoringForm`, `DonatePage`, `WebsitePage`)
 * can be verified without allowing root/section layout fallbacks to mask missing route titles.
 *
 * @param {string} svelteFilePath
 * @param {string} source
 * @returns {string[]}
 */
function resolveLocalSvelteImports(svelteFilePath, source) {
	const importedPaths = [];
	const importRegex = /import\s+[\w*{}\s,]+\s+from\s+['"]([^'"]+\.svelte)['"]/g;
	for (const match of source.matchAll(importRegex)) {
		const specifier = match[1];
		let candidate = '';
		if (specifier.startsWith('#lib/')) {
			candidate = path.resolve(ROOT_DIR, 'src/lib', specifier.slice(5));
		} else if (specifier.startsWith('.')) {
			candidate = path.resolve(path.dirname(svelteFilePath), specifier);
		}
		if (
			candidate &&
			fs.existsSync(candidate) &&
			!/\/(?:PageTitle|SeoHead)\.svelte$/.test(candidate.replace(/\\/g, '/'))
		) {
			importedPaths.push(candidate);
		}
	}
	return importedPaths;
}

/**
 * Checks whether a `+page.server.js` unconditionally redirects inside `load`.
 *
 * @param {string} pageSveltePath
 * @returns {boolean}
 */
function isUnconditionalRedirectRoute(pageSveltePath) {
	const serverPath = pageSveltePath.replace(/\+page(?:@[^.]*)?\.svelte$/, '+page.server.js');
	if (!fs.existsSync(serverPath)) return false;
	const serverSource = fs.readFileSync(serverPath, 'utf8');
	const loadSection = serverSource.split(/export\s+const\s+actions\b/)[0] || '';
	const hasLoad = /export\s+const\s+load\s*=/.test(loadSection);
	const throwsRedirect = /\bredirect\s*\(/.test(loadSection);
	const returnsPayload = /\breturn\s+\{/.test(loadSection);
	return hasLoad && throwsRedirect && !returnsPayload;
}

/**
 * @param {string} head
 * @returns {string}
 */
function extractHeadTitle(head) {
	const matches = [...head.matchAll(/<title>([\s\S]*?)<\/title>/g)];
	const lastMatch = matches[matches.length - 1];
	assert.ok(lastMatch, `Expected at least one <title> in head, got: ${head}`);
	return lastMatch[1].replace(/<!--[\s\S]*?-->/g, '').trim();
}

/** @type {{ vite: import('vite').ViteDevServer, server: import('node:http').Server, baseUrl: string, cacheDir: string } | null} */
let harness = null;

function requireHarness() {
	if (!harness) {
		throw new Error('Expected Vite test harness to be initialized');
	}
	return harness;
}

async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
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
			export const SUPABASE_SERVICE_ROLE_KEY = 'service-role';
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

				const { group, children } = $props();
				const micrositeBasePath = $derived(
					resolveMicrositeBasePath({
						pathname: page.url.pathname,
						hostname: '3fp.org',
						siteSlug: page.params?.siteSlug || '',
						group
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
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/lib/components/ui/PageTitle.svelte']
		},
		ssr: {
			resolve: {
				conditions: ['svelte']
			}
		},
		plugins: [
			{
				name: 'virtual-title-nav-modules',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (!id.startsWith('\0')) return null;
					const key = id.slice(1);
					return virtualModules[key] ?? null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: { middlewareMode: true, hmr: false, ws: false }
	});

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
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
	<script type="module" src="/@id/__x00__virtual:title-nav-entry"></script>
</body>
</html>`;
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(rawHtml);
				return;
			}
			vite.middlewares(req, res);
		} catch (err) {
			res.writeHead(500);
			res.end(String(err?.stack || err));
		}
	});

	await new Promise((resolvePromise) =>
		server.listen(0, '127.0.0.1', () => resolvePromise(undefined))
	);
	const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
	harness = { vite, server, baseUrl: `http://127.0.0.1:${addr.port}`, cacheDir };
});

after(async () => {
	const activeHarness = harness;
	if (!activeHarness) return;
	await new Promise((resolvePromise) =>
		activeHarness.server.close(() => resolvePromise(undefined))
	);
	await activeHarness.vite.close();
	fs.rmSync(activeHarness.cacheDir, { recursive: true, force: true });
	harness = null;
});

test('automated route title guard verifies all 70 rendered page routes supply descriptive titles and preserves 307 redirects', async () => {
	const pageFiles = listFilesRecursive(ROUTES_DIR)
		.filter((filePath) => /\+page(?:@[^.]*)?\.svelte$/.test(filePath))
		.sort();

	const redirectRoutes = [];
	const renderedRoutes = [];
	const untitledRoutes = [];

	for (const pageFile of pageFiles) {
		const relPath = path.relative(ROOT_DIR, pageFile).replace(/\\/g, '/');
		if (isUnconditionalRedirectRoute(pageFile)) {
			redirectRoutes.push(relPath);
			continue;
		}

		renderedRoutes.push(relPath);
		const source = fs.readFileSync(pageFile, 'utf8');
		const directCheck = inspectSvelteSourceTitleCoverage(source);
		if (directCheck.hasDescriptiveTitle) continue;

		const importedSvelteFiles = resolveLocalSvelteImports(pageFile, source);
		const delegatedCheck = importedSvelteFiles
			.map((importedPath) =>
				inspectSvelteSourceTitleCoverage(fs.readFileSync(importedPath, 'utf8'))
			)
			.find((result) => result.hasDescriptiveTitle);

		if (!delegatedCheck) {
			untitledRoutes.push(`${relPath} (${directCheck.detail})`);
		}
	}

	assert.deepEqual(
		redirectRoutes,
		[
			'src/routes/groups/[slug]/manage/edit/+page.svelte',
			'src/routes/groups/[slug]/manage/site/+page.svelte'
		],
		'expected only manage/edit and manage/site to be pure server redirect page routes'
	);
	assert.equal(renderedRoutes.length, 70, 'expected all 70 non-redirect page routes');
	assert.deepEqual(
		untitledRoutes,
		[],
		`Every rendered non-redirect route must define a descriptive title:\n${untitledRoutes.join('\n')}`
	);

	// Verify the guard catches missing or generic titles if a regression is introduced.
	assert.equal(
		inspectSvelteSourceTitleCoverage('<h1>Untitled Page</h1>').hasDescriptiveTitle,
		false
	);
	assert.equal(
		inspectSvelteSourceTitleCoverage('<svelte:head><title>3 Feet Please</title></svelte:head>')
			.hasDescriptiveTitle,
		false
	);
	assert.equal(
		inspectSvelteSourceTitleCoverage('<svelte:head><title></title></svelte:head>')
			.hasDescriptiveTitle,
		false
	);
	assert.equal(
		inspectSvelteSourceTitleCoverage('<PageTitle title="" />').hasDescriptiveTitle,
		false
	);
	assert.equal(inspectSvelteSourceTitleCoverage('<SeoHead title="" />').hasDescriptiveTitle, false);
	assert.equal(
		inspectSvelteSourceTitleCoverage('<PageTitle title="Groups" />').hasDescriptiveTitle,
		true
	);
	assert.equal(
		inspectSvelteSourceTitleCoverage('<SeoHead title={`${seoTitle} | 3 Feet Please`} />')
			.hasDescriptiveTitle,
		true
	);

	// Verify HTTP 307 redirects in manage/edit and manage/site remain unchanged.
	const activeHarness = requireHarness();
	const manageEditServer = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/edit/+page.server.js'
	);
	const manageSiteServer = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/site/+page.server.js'
	);

	let editRedirect = null;
	try {
		await manageEditServer.load({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/edit')
		});
	} catch (err) {
		editRedirect = err;
	}
	assert.equal(isRedirect(editRedirect), true);
	assert.equal(editRedirect.status, 307);
	assert.equal(editRedirect.location, '/groups/tempe-bicycle-action-group/manage/presence');

	let siteRedirect = null;
	try {
		await manageSiteServer.load({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/site')
		});
	} catch (err) {
		siteRedirect = err;
	}
	assert.equal(isRedirect(siteRedirect), true);
	assert.equal(siteRedirect.status, 307);
	assert.equal(
		siteRedirect.location,
		'/groups/tempe-bicycle-action-group/manage/presence?view=builder'
	);
});

test('centralized SEO title and microsite basePath helpers format topics first and preserve custom domains', () => {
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

	const tbagGroup = {
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group'
	};

	assert.equal(isDedicatedMicrositeHostname('3fp.org'), false);
	assert.equal(isDedicatedMicrositeHostname('localhost'), false);
	assert.equal(isDedicatedMicrositeHostname('biketempe.3fp.bike'), true);
	assert.equal(isDedicatedMicrositeHostname('biketempe.localhost'), true);
	assert.equal(isDedicatedMicrositeHostname('biketempe.org'), true);
	assert.equal(isDedicatedMicrositeHostname('www.biketempe.org'), true);

	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/biketempe/assets',
			hostname: '3fp.org',
			siteSlug: 'biketempe',
			group: tbagGroup
		}),
		'/biketempe'
	);
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/tempe-bicycle-action-group/assets',
			hostname: '3fp.org',
			siteSlug: 'tempe-bicycle-action-group',
			group: tbagGroup
		}),
		'/tempe-bicycle-action-group'
	);
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/assets',
			hostname: 'biketempe.3fp.bike',
			siteSlug: 'biketempe',
			group: tbagGroup
		}),
		''
	);
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/assets',
			hostname: 'biketempe.localhost',
			siteSlug: 'biketempe',
			group: tbagGroup
		}),
		''
	);
	assert.equal(
		resolveMicrositeBasePath({
			pathname: '/assets',
			hostname: 'biketempe.org',
			siteSlug: 'biketempe',
			group: tbagGroup
		}),
		''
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
	const { default: GroupSocialPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/groups/[slug]/social/+page.svelte'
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

	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US'
	};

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
		slug: group.slug
	});
	const groupMembershipRender = render(GroupMembershipPage, {
		props: {
			data: {
				group,
				program_data: { group, program: { enabled: false }, tiers: [], form_fields: [] },
				current_membership: null,
				current_user_profile: null
			}
		}
	});
	assert.equal(
		extractHeadTitle(groupMembershipRender.head),
		'Membership · Tempe Bicycle Action Group | 3 Feet Please'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/assets', { slug: group.slug });
	const groupAssetsRender = render(GroupAssetsPage, {
		props: {
			data: {
				group,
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

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/social', { slug: group.slug });
	const groupSocialRender = render(GroupSocialPage, {
		props: {
			data: {
				group,
				can_manage_social: false,
				is_claimed: true,
				session_user_id: null
			}
		}
	});
	assert.equal(
		extractHeadTitle(groupSocialRender.head),
		'Social Media Manager · Tempe Bicycle Action Group | 3 Feet Please'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage', { slug: group.slug });
	const manageOverviewRender = render(ManageOverviewPage, {
		props: { data: { group, sponsorship_requests: [], can_manage_social: true } }
	});
	assert.equal(
		extractHeadTitle(manageOverviewRender.head),
		'Overview | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership', {
		slug: group.slug
	});
	const manageMembershipDefaultRender = render(ManageMembershipPage, {
		props: {
			data: {
				slug: group.slug,
				group,
				initial_view: 'members',
				program_data: { group, program: { enabled: true }, tiers: [{ id: 't1', is_active: true }] },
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
		slug: group.slug
	});
	const manageMembershipProgramRender = render(ManageMembershipPage, {
		props: {
			data: {
				slug: group.slug,
				group,
				initial_view: 'program',
				program_data: { group, program: { enabled: true }, tiers: [] },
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
		slug: group.slug
	});
	const manageNewsRender = render(ManageNewsPage, {
		props: {
			data: { group, posts: [], initialValues: {}, selectedSlug: '', selectedPost: null },
			form: null
		}
	});
	assert.equal(
		extractHeadTitle(manageNewsRender.head),
		'Updates Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/assets', {
		slug: group.slug
	});
	const manageAssetsRender = render(ManageAssetsPage, {
		props: { data: { group, buckets: [] }, form: null }
	});
	assert.equal(
		extractHeadTitle(manageAssetsRender.head),
		'Assets Studio | Tempe Bicycle Action Group'
	);

	setMockPage('https://3fp.org/groups/tempe-bicycle-action-group/manage/social', {
		slug: group.slug
	});
	const manageSocialRender = render(ManageSocialPage, {
		props: {
			data: { group, can_manage_social: true, is_claimed: true, session_user_id: 'u1' }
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

	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US'
	};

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
		slug: group.slug
	});
	const manageFallbackOnly = render(ManageLayout, {
		props: {
			data: { group, sponsorship_requests: [], can_manage_social: true },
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
		slug: group.slug
	});
	const siteConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {});
	const presenceRender = render(ManagePresencePage, {
		props: {
			data: {
				group,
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
		slug: group.slug
	});
	const emailRender = render(ManageEmailPage, {
		props: {
			data: {
				group,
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
		slug: group.slug
	});
	const accountingData = {
		group,
		accounts: [],
		entries: [],
		budgets: [],
		reports: [],
		bankConnections: [],
		bankTransactions: [],
		stripeConnection: null,
		fiscalYearStartMonth: 1,
		selectedBudgetYear: 2026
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
			manageData: { group, sponsorship_requests: [], can_manage_social: true },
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

test('microsite /assets emits Resources in <title>, og:title, twitter:title, and WebPage.name on both /${micrositeSlug}/assets and /${group.slug}/assets while preserving subdomains and custom domains', async () => {
	const activeHarness = requireHarness();
	const { render } = await activeHarness.vite.ssrLoadModule('svelte/server');
	const { createRawSnippet } = await activeHarness.vite.ssrLoadModule('svelte');
	const { default: MicrositeLayout } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/+layout.svelte'
	);
	const { default: MicrositeAssetsPage } = await activeHarness.vite.ssrLoadModule(
		'/src/routes/[siteSlug]/assets/+page.svelte'
	);

	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	};
	const siteConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
		site_title: 'Tempe Bicycle Action Group'
	});
	const assetBuckets = [
		{
			slug: 'documents',
			name: 'Documents',
			asset_count: 1,
			link_assets: [{ id: 'l1', title: 'Bike Map', href: 'https://example.org/map' }],
			file_assets: [],
			image_assets: []
		}
	];

	function buildSiteFixture(basePath) {
		return {
			group,
			micrositeSlug: 'biketempe',
			siteConfig,
			basePath,
			previewPath: '/biketempe',
			assetBuckets,
			photoBucket: null,
			newsPosts: [],
			rides: [],
			volunteerEvents: [],
			contactLinks: [],
			taxonomy: { audiences: [], disciplines: [], skills: [] }
		};
	}

	setMockPage('https://3fp.org/biketempe/assets', { siteSlug: 'biketempe' });
	const assetsPageRender = render(MicrositeAssetsPage, {
		props: { data: { site: buildSiteFixture('/biketempe'), basePath: '/biketempe' } }
	});
	assert.equal(extractHeadTitle(assetsPageRender.head), 'Resources — Tempe Bicycle Action Group');

	const dummyChild = createRawSnippet(() => ({
		render: () => '<div>Resources child</div>'
	}));

	// 1. Short microsite slug path on core host: /biketempe/assets
	setMockPage('https://3fp.org/biketempe/assets', { siteSlug: 'biketempe' });
	const shortSlugLayout = render(MicrositeLayout, {
		props: {
			data: { isMicrosite: true, site: buildSiteFixture('/biketempe') },
			children: dummyChild
		}
	});
	assert.equal(extractHeadTitle(shortSlugLayout.head), 'Resources — Tempe Bicycle Action Group');
	assert.match(
		shortSlugLayout.head,
		/<meta\s+property="og:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
	);
	assert.match(
		shortSlugLayout.head,
		/<meta\s+name="twitter:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
	);
	assert.match(
		shortSlugLayout.head,
		/<link\s+rel="canonical"\s+href="https:\/\/3fp\.org\/biketempe\/assets"\s*\/?>/
	);
	const shortJsonLd = JSON.parse(
		shortSlugLayout.head.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ||
			'{}'
	);
	assert.equal(shortJsonLd['@type'], 'WebPage');
	assert.equal(shortJsonLd.name, 'Resources — Tempe Bicycle Action Group');
	assert.match(shortSlugLayout.body, /href="\/biketempe\/assets"/);

	// 2. Full group.slug path on core host: /tempe-bicycle-action-group/assets
	setMockPage('https://3fp.org/tempe-bicycle-action-group/assets', {
		siteSlug: 'tempe-bicycle-action-group'
	});
	const fullSlugLayout = render(MicrositeLayout, {
		props: {
			data: { isMicrosite: true, site: buildSiteFixture('') },
			children: dummyChild
		}
	});
	assert.equal(extractHeadTitle(fullSlugLayout.head), 'Resources — Tempe Bicycle Action Group');
	assert.match(
		fullSlugLayout.head,
		/<meta\s+property="og:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
	);
	assert.match(
		fullSlugLayout.head,
		/<meta\s+name="twitter:title"\s+content="Resources — Tempe Bicycle Action Group"\s*\/?>/
	);
	assert.match(
		fullSlugLayout.head,
		/<link\s+rel="canonical"\s+href="https:\/\/3fp\.org\/tempe-bicycle-action-group\/assets"\s*\/?>/
	);
	const fullJsonLd = JSON.parse(
		fullSlugLayout.head.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ||
			'{}'
	);
	assert.equal(fullJsonLd['@type'], 'WebPage');
	assert.equal(fullJsonLd.name, 'Resources — Tempe Bicycle Action Group');
	assert.match(fullSlugLayout.body, /href="\/tempe-bicycle-action-group\/assets"/);

	// 3. Subdomain and custom domain requests retain root-relative navigation and canonical URLs
	for (const origin of ['https://biketempe.3fp.bike', 'https://biketempe.org']) {
		setMockPage(`${origin}/assets`, { siteSlug: 'biketempe' });
		const domainLayout = render(MicrositeLayout, {
			props: {
				data: { isMicrosite: true, site: buildSiteFixture('') },
				children: dummyChild
			}
		});
		assert.equal(extractHeadTitle(domainLayout.head), 'Resources — Tempe Bicycle Action Group');
		assert.match(
			domainLayout.head,
			new RegExp(
				`<link\\s+rel="canonical"\\s+href="${origin.replace(/\./g, '\\.')}/assets"\\s*\\/?>`
			)
		);
		assert.match(domainLayout.body, /href="\/"/);
		assert.match(domainLayout.body, /href="\/assets"/);
		assert.doesNotMatch(domainLayout.body, /href="\/biketempe\/assets"/);
	}
});

test('client-side navigation updates document.title and #svelte-announcer across .app-shell, studio tabs, and microsite routes without stale titles', async (t) => {
	const activeHarness = requireHarness();
	globalScope.__ROUTE_TITLE_TEST_PAGE__ = undefined;
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const page = await browser.newPage();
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
		await browser.close();
		globalScope.__ROUTE_TITLE_TEST_PAGE__ = mockPageState;
	}
});
