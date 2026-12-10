import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { groupGroupAssetsByBucket } from '#lib/groups/assets.js';
import {
	applyMicrositeResourceFilterUrlState,
	buildMicrositeChildHref,
	deriveMicrositeCapabilities,
	isSameOriginMicrositeHref,
	parseMicrositeResourceFilterState,
	scopeGroupAssetBuckets,
	scopeMicrositeHref
} from '#lib/microsites/capabilities.js';
import { RESERVED_MICROSITE_SLUGS } from '#lib/microsites/host.js';
import {
	TBAG_COLORS,
	buildTempeBicycleActionGroupSite
} from '#lib/microsites/tempeBicycleActionGroup.js';
import {
	buildGroupNewsView,
	internalizeTbagArchiveHtml,
	loadGroupNewsArchive
} from './groupNewsArchive.js';
import { PUBLIC_GROUP_NEWS_GROUP_COLUMNS, getPublicGroupBySlug } from './groupNewsPublic.js';
import { clearGroupSnapshotCache, loadPublicGroupSnapshot } from './groupSnapshots.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VIRTUAL_ASSETS_SHELL_ID = '/__virtual_microsite_assets_shell.svelte';
const VIRTUAL_ASSETS_SHELL_RESOLVED = path.resolve(
	repoRoot,
	'src/routes/[siteSlug]/__virtual_microsite_assets_shell.svelte'
);

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {http.Server | null} */
let httpServer = null;
/** @type {string} */
let httpOrigin = '';
/** @type {Map<string, Record<string, any>>} */
const browserFixtures = new Map();
/** @type {((component: any, options?: any) => { body: string, head: string }) | null} */
let renderSsr = null;
/** @type {string | null} */
let viteCacheDir = null;

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-microsite-paths-test-'));
	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end();
	};
	httpServer = http.createServer((req, res) => requestListener(req, res));
	await new Promise((resolveListen) =>
		httpServer?.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = httpServer.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP test server address');
	}
	httpOrigin = `http://127.0.0.1:${address.port}`;

	const clientShellSource = `<script>
	import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
	import AssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';

	let { data } = $props();
</script>

<MicrositeLayout {data}>
	<AssetsPage {data} />
</MicrositeLayout>
`;

	const virtualModules = {
		'$app/navigation': `
			export async function goto(url, options = {}) {
				if (typeof window !== 'undefined' && window.history?.replaceState) {
					const target = url instanceof URL ? url.toString() : String(url);
					window.history.replaceState(options.state || {}, '', target);
				}
			}
		`,
		'$app/state': `
			export const page = {
				get url() {
					const href = globalThis.location?.href ?? 'https://3fp.org/biketempe/assets';
					return new URL(href);
				}
			};
		`,
		'virtual:microsite-assets-client': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import Shell from '${VIRTUAL_ASSETS_SHELL_ID}';
			const target = document.getElementById('app');
			target.innerHTML = '';
			mount(Shell, {
				target,
				props: {
					data: window.__FIXTURE_DATA
				}
			});
			window.__TEST_READY = true;
		`,
		'$app/env/private': `
			export const SUPABASE_SERVICE_ROLE_KEY = '';
			export const SUPABASE_URL = '';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		`,
		'$env/dynamic/private': `
			export const env = {};
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
			};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		`
	};

	vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		server: {
			middlewareMode: true,
			hmr: false,
			ws: { server: httpServer },
			watch: null
		},
		optimizeDeps: {
			entries: ['src/routes/[siteSlug]/+layout.svelte', 'src/routes/[siteSlug]/assets/+page.svelte']
		},
		resolve: {
			alias: {
				'#lib': path.join(repoRoot, 'src/lib'),
				$lib: path.join(repoRoot, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'microsite-paths-virtual-modules',
				resolveId(id) {
					if (id === VIRTUAL_ASSETS_SHELL_ID) return VIRTUAL_ASSETS_SHELL_RESOLVED;
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id === VIRTUAL_ASSETS_SHELL_RESOLVED) return clientShellSource;
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		]
	});
	const svelteServerMod = await vite.ssrLoadModule('svelte/server');
	renderSsr = svelteServerMod.render;
	await vite.waitForRequestsIdle?.();

	requestListener = async (req, res) => {
		try {
			const url = new URL(req.url || '/', httpOrigin);
			if (url.pathname === '/biketempe/assets') {
				const baseFixture = browserFixtures.get('tbag-assets') || {};
				const parsed = parseMicrositeResourceFilterState(url.searchParams);
				const pageData = {
					...baseFixture,
					initialPanel: parsed.panel,
					initialQuery: parsed.query
				};
				const serialized = JSON.stringify(pageData).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-color-mode="light">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:microsite-assets-client"></script>
</body>
</html>`;
				if (!vite) {
					throw new Error('Vite server is not initialized');
				}
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			vite?.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(/** @type {any} */ (err)?.stack || err));
		}
	};
});

after(async () => {
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (httpServer) {
		httpServer.closeAllConnections?.();
		await new Promise((resolveClose) => httpServer?.close(() => resolveClose(undefined)));
		httpServer = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

test('buildMicrositeChildHref and scopeMicrositeHref prefix microsite paths, preserve host-mounted paths, and skip RESERVED_MICROSITE_SLUGS', () => {
	assert.equal(buildMicrositeChildHref('/biketempe', '/'), '/biketempe');
	assert.equal(buildMicrositeChildHref('/biketempe', '/#contact'), '/biketempe#contact');
	assert.equal(buildMicrositeChildHref('/biketempe', '/bylaws'), '/biketempe/bylaws');
	assert.equal(buildMicrositeChildHref('/biketempe', '/join#donate'), '/biketempe/join#donate');
	assert.equal(
		buildMicrositeChildHref('/biketempe', '/assets?panel=files&q=Bylaws'),
		'/biketempe/assets?panel=files&q=Bylaws'
	);
	assert.equal(buildMicrositeChildHref('/biketempe', '/biketempe/bylaws'), '/biketempe/bylaws');
	assert.equal(
		buildMicrositeChildHref('/biketempe', '/biketempe?preview=1'),
		'/biketempe?preview=1'
	);

	// Custom-domain (isHostMounted === true => basePath === '') stays unprefixed
	assert.equal(buildMicrositeChildHref('', '/bylaws'), '/bylaws');
	assert.equal(buildMicrositeChildHref('', '/join#donate'), '/join#donate');
	assert.equal(scopeMicrositeHref('/take-action', ''), '/take-action');

	// Every top-level platform route in RESERVED_MICROSITE_SLUGS skips microsite prefixing
	for (const slug of RESERVED_MICROSITE_SLUGS) {
		assert.equal(
			scopeMicrositeHref(`/${slug}`, '/biketempe'),
			`/${slug}`,
			`expected /${slug} to skip microsite prefixing`
		);
		assert.equal(
			scopeMicrositeHref(`/${slug}/details?x=1#top`, '/biketempe'),
			`/${slug}/details?x=1#top`,
			`expected /${slug}/details to skip microsite prefixing`
		);
	}

	// External links remain untouched
	assert.equal(scopeMicrositeHref('https://3fp.org', '/biketempe'), 'https://3fp.org');
	assert.equal(
		scopeMicrositeHref('https://3feetplease.org', '/biketempe'),
		'https://3feetplease.org'
	);
});

test('loadGroupMicrosite prefixes path-mounted TBAG link assets and preserves unprefixed paths on custom domains', async () => {
	const groupSitesMod = await vite?.ssrLoadModule('/src/lib/server/groupSites.js');
	const { loadGroupMicrosite } = groupSitesMod ?? {};
	const tbagGroup = {
		id: 'group-tbag-assets',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		is_published: true
	};
	const tbagConfig = buildTempeBicycleActionGroupSite({ group: tbagGroup });
	const rawAssets = [
		{
			id: 'asset-bylaws-link',
			group_id: tbagGroup.id,
			section_id: 'links',
			asset_kind: 'link',
			title: 'Bylaws',
			description: 'Board governance page',
			external_url: '/bylaws',
			metadata: { source_url: 'https://www.biketempe.org/about/bylaws/' },
			sort_order: 1,
			created_at: '2026-01-01T00:00:00Z'
		},
		{
			id: 'asset-donate-link',
			group_id: tbagGroup.id,
			section_id: 'links',
			asset_kind: 'link',
			title: 'Donate to TBAG',
			description: 'Support Tempe cycling advocacy',
			external_url: '/join#donate',
			metadata: { source_url: 'https://www.biketempe.org/donate/' },
			sort_order: 2,
			created_at: '2026-01-01T00:00:00Z'
		},
		{
			id: 'asset-hub-link',
			group_id: tbagGroup.id,
			section_id: 'links',
			asset_kind: 'link',
			title: '3fp.org community hub',
			description: 'Explore the broader community',
			external_url: 'https://3fp.org',
			metadata: {},
			sort_order: 3,
			created_at: '2026-01-01T00:00:00Z'
		},
		{
			id: 'asset-bylaws-pdf',
			group_id: tbagGroup.id,
			section_id: 'files',
			asset_kind: 'file',
			title: 'Bylaws (amended July 25, 2021)',
			file_name: 'tbag-bylaws-2021-07-25.pdf',
			mime_type: 'application/pdf',
			file_url: 'https://storage.example.org/tbag-bylaws-2021-07-25.pdf',
			sort_order: 4,
			created_at: '2026-01-01T00:00:00Z'
		}
	];

	function buildSupabaseStub(groupIdSuffix) {
		const groupRow = { ...tbagGroup, id: `${tbagGroup.id}-${groupIdSuffix}` };
		const rows = rawAssets.map((row) => ({ ...row, group_id: groupRow.id }));
		return {
			from(table) {
				const state = { table };
				const builder = {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return this;
					},
					not() {
						return this;
					},
					or() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return this;
					},
					range() {
						return this;
					},
					maybeSingle() {
						if (state.table === 'groups') {
							return Promise.resolve({ data: groupRow, error: null });
						}
						if (state.table === 'group_site_configs') {
							return Promise.resolve({ data: tbagConfig, error: null });
						}
						if (state.table === 'donation_accounts') {
							return Promise.resolve({
								data: {
									is_connected: true,
									stripe_account_id: 'acct_tbag_test',
									charges_enabled: true
								},
								error: null
							});
						}
						return Promise.resolve({ data: null, error: null });
					},
					then(resolve, reject) {
						if (state.table === 'groups') {
							return Promise.resolve({ data: [groupRow], error: null }).then(resolve, reject);
						}
						if (state.table === 'group_assets') {
							return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
						}
						return Promise.resolve({ data: [], count: 0, error: null }).then(resolve, reject);
					}
				};
				return builder;
			}
		};
	}

	const pathMountedSite = await loadGroupMicrosite({
		siteSlug: 'biketempe',
		url: new URL('https://3fp.org/biketempe/assets'),
		publicPathname: '/biketempe/assets',
		isHostMounted: false,
		fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
		supabaseClient: buildSupabaseStub('path')
	});

	assert.equal(pathMountedSite?.basePath, '/biketempe');
	const pathLinks =
		pathMountedSite?.assetBuckets.find((bucket) => bucket.slug === 'links')?.link_assets ?? [];
	assert.equal(pathLinks.find((item) => item.title === 'Bylaws')?.href, '/biketempe/bylaws');
	assert.equal(
		pathLinks.find((item) => item.title === 'Donate to TBAG')?.href,
		'/biketempe/join#donate'
	);
	assert.equal(
		pathLinks.find((item) => item.title === '3fp.org community hub')?.href,
		'https://3fp.org/'
	);

	const hostMountedSite = await loadGroupMicrosite({
		siteSlug: 'biketempe',
		url: new URL('https://www.biketempe.org/assets'),
		publicPathname: '/assets',
		isHostMounted: true,
		fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
		supabaseClient: buildSupabaseStub('host')
	});

	assert.equal(hostMountedSite?.basePath, '');
	const hostLinks =
		hostMountedSite?.assetBuckets.find((bucket) => bucket.slug === 'links')?.link_assets ?? [];
	assert.equal(hostLinks.find((item) => item.title === 'Bylaws')?.href, '/bylaws');
	assert.equal(hostLinks.find((item) => item.title === 'Donate to TBAG')?.href, '/join#donate');
	assert.equal(
		hostLinks.find((item) => item.title === '3fp.org community hub')?.href,
		'https://3fp.org/'
	);
});

test('loadPublicGroupSnapshot and GroupAssetShowcase scope root-relative link assets with microsite_slug', async () => {
	clearGroupSnapshotCache();

	const groupRow = {
		id: 'group-tbag-snapshot',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		is_published: true,
		preferred_cta_url: '/take-action'
	};
	const assetRows = [
		{
			id: 'asset-calendar',
			group_id: groupRow.id,
			section_id: 'links',
			asset_kind: 'link',
			title: 'Community Ride Calendar',
			external_url: '/calendar',
			metadata: { source_url: 'https://www.biketempe.org/events/' },
			sort_order: 1,
			created_at: '2026-01-01T00:00:00Z'
		},
		{
			id: 'asset-3fp',
			group_id: groupRow.id,
			section_id: 'links',
			asset_kind: 'link',
			title: '3 Feet Please',
			external_url: 'https://3feetplease.org',
			metadata: {},
			sort_order: 2,
			created_at: '2026-01-01T00:00:00Z'
		}
	];

	function createSnapshotClient() {
		return {
			from(table) {
				const builder = {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return this;
					},
					not() {
						return this;
					},
					gte() {
						return this;
					},
					or() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return this;
					},
					maybeSingle() {
						if (table === 'groups') {
							return Promise.resolve({ data: groupRow, error: null });
						}
						return Promise.resolve({ data: null, error: null });
					},
					then(resolve, reject) {
						if (table === 'group_assets') {
							return Promise.resolve({ data: assetRows, error: null }).then(resolve, reject);
						}
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
				};
				return builder;
			}
		};
	}

	const client = createSnapshotClient();
	const snapshot = await loadPublicGroupSnapshot({
		slug: 'tempe-bicycle-action-group',
		publicSupabase: client,
		serviceSupabase: client
	});

	// preferred_cta_url on group row is preserved untouched
	assert.equal(snapshot.group.preferred_cta_url, '/take-action');

	const linkBucket = snapshot.asset_buckets.find((bucket) => bucket.slug === 'links');
	assert.ok(linkBucket);
	assert.equal(linkBucket.link_assets[0].href, '/biketempe/calendar');
	assert.equal(linkBucket.link_assets[1].href, 'https://3feetplease.org/');

	const showcaseMod = await vite?.ssrLoadModule(
		'/src/lib/components/groups/GroupAssetShowcase.svelte'
	);
	const { body } = renderSsr?.(showcaseMod?.default, {
		props: {
			buckets: snapshot.asset_buckets,
			groupSlug: groupRow.slug
		}
	}) ?? { body: '' };
	assert.match(body, /href="\/biketempe\/calendar"/);
	assert.match(body, /href="https:\/\/3feetplease\.org\/?"/);
});

test('selectPrimaryCta scopes root-relative custom CTA paths with microsite_slug and respects host-mounted basePath', async () => {
	const contactLinksMod = await vite?.ssrLoadModule('/src/lib/groups/contactLinks.js');
	const selectPrimaryCta = contactLinksMod?.selectPrimaryCta;
	assert.equal(typeof selectPrimaryCta, 'function');

	const baseGroup = {
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		preferred_cta_kind: 'custom',
		preferred_cta_label: 'Act now',
		preferred_cta_url: '/take-action'
	};

	// Scopes root-relative microsite path using group.microsite_slug
	assert.deepEqual(selectPrimaryCta(baseGroup, []), {
		key: 'custom',
		href: '/biketempe/take-action',
		label: 'Act now'
	});

	// Avoids double-prefixing already-scoped microsite paths
	assert.deepEqual(
		selectPrimaryCta({ ...baseGroup, preferred_cta_url: '/biketempe/take-action' }, []),
		{
			key: 'custom',
			href: '/biketempe/take-action',
			label: 'Act now'
		}
	);

	// Preserves reserved platform paths without microsite prefixing
	assert.deepEqual(
		selectPrimaryCta({ ...baseGroup, preferred_cta_url: '/groups/tempe-bicycle-action-group' }, []),
		{
			key: 'custom',
			href: '/groups/tempe-bicycle-action-group',
			label: 'Act now'
		}
	);
	assert.deepEqual(
		selectPrimaryCta(
			{ ...baseGroup, preferred_cta_url: '/volunteer/groups/tempe-bicycle-action-group' },
			[]
		),
		{
			key: 'custom',
			href: '/volunteer/groups/tempe-bicycle-action-group',
			label: 'Act now'
		}
	);

	// Preserves external URLs unchanged
	assert.deepEqual(
		selectPrimaryCta({ ...baseGroup, preferred_cta_url: 'https://example.org/take-action' }, []),
		{
			key: 'custom',
			href: 'https://example.org/take-action',
			label: 'Act now'
		}
	);

	// Keeps root-relative paths unprefixed for host-mounted custom domains (basePath: '')
	assert.deepEqual(selectPrimaryCta(baseGroup, [], { basePath: '' }), {
		key: 'custom',
		href: '/take-action',
		label: 'Act now'
	});

	// Keeps root-relative paths unchanged when microsite_slug is missing
	assert.deepEqual(selectPrimaryCta({ ...baseGroup, microsite_slug: null }, []), {
		key: 'custom',
		href: '/take-action',
		label: 'Act now'
	});

	// Still rejects unsafe schemes and protocol-relative URLs
	assert.equal(
		selectPrimaryCta({ ...baseGroup, preferred_cta_url: 'javascript:alert(1)' }, []),
		null
	);
	assert.equal(
		selectPrimaryCta({ ...baseGroup, preferred_cta_url: '//evil.example/take-action' }, []),
		null
	);
});

test('GroupHeroCard renders same-tab internal primary CTAs, new-tab external CTAs, and _self email/phone CTAs', async () => {
	const contactLinksMod = await vite?.ssrLoadModule('/src/lib/groups/contactLinks.js');
	const heroCardMod = await vite?.ssrLoadModule('/src/lib/components/groups/GroupHeroCard.svelte');
	const selectPrimaryCta = contactLinksMod?.selectPrimaryCta;
	const group = {
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		preferred_cta_kind: 'custom',
		preferred_cta_label: 'Act now',
		preferred_cta_url: '/take-action'
	};

	const internalCta = selectPrimaryCta(group, []);
	const internalHtml =
		renderSsr?.(heroCardMod?.default, {
			props: {
				group,
				canEdit: false,
				contactLinks: [],
				primaryCta: internalCta,
				profileHref: ''
			}
		}).body ?? '';
	const internalAnchor = internalHtml.match(/<a[^>]*href="\/biketempe\/take-action"[^>]*>/)?.[0];
	assert.ok(internalAnchor, 'expected scoped internal CTA anchor');
	assert.doesNotMatch(internalAnchor, /\btarget=/);
	assert.doesNotMatch(internalAnchor, /\brel=/);

	const externalCta = selectPrimaryCta(
		{ ...group, preferred_cta_url: 'https://example.org/take-action' },
		[]
	);
	const externalHtml =
		renderSsr?.(heroCardMod?.default, {
			props: {
				group,
				canEdit: false,
				contactLinks: [],
				primaryCta: externalCta,
				profileHref: ''
			}
		}).body ?? '';
	const externalAnchor = externalHtml.match(
		/<a[^>]*href="https:\/\/example\.org\/take-action"[^>]*>/
	)?.[0];
	assert.ok(externalAnchor, 'expected external CTA anchor');
	assert.match(externalAnchor, /\btarget="_blank"/);
	assert.match(externalAnchor, /\brel="noopener noreferrer"/);

	const emailHtml =
		renderSsr?.(heroCardMod?.default, {
			props: {
				group,
				canEdit: false,
				contactLinks: [],
				primaryCta: { key: 'email', href: 'mailto:info@biketempe.org', label: 'Email' },
				profileHref: ''
			}
		}).body ?? '';
	const emailAnchor = emailHtml.match(/<a[^>]*href="mailto:info@biketempe\.org"[^>]*>/)?.[0];
	assert.ok(emailAnchor, 'expected email CTA anchor');
	assert.match(emailAnchor, /\btarget="_self"/);
	assert.doesNotMatch(emailAnchor, /\brel=/);
});

test('volunteer group page server loader selects microsite_slug for group CTA scoping', async () => {
	const loaderMod = await vite?.ssrLoadModule(
		'/src/routes/volunteer/groups/[slug]/+page.server.js'
	);
	assert.ok(loaderMod);
	/** @type {string[]} */
	const requestedUrls = [];
	const mockFetch = async (url) => {
		const urlText = String(url);
		requestedUrls.push(urlText);
		if (urlText.startsWith('/api/v1/groups?')) {
			return {
				ok: true,
				json: async () => ({
					data: {
						id: 'group-tbag',
						slug: 'tempe-bicycle-action-group',
						microsite_slug: 'biketempe',
						is_published: true,
						name: 'Tempe Bicycle Action Group',
						preferred_cta_kind: 'custom',
						preferred_cta_label: 'Act now',
						preferred_cta_url: '/take-action'
					},
					error: null
				})
			};
		}
		return {
			ok: true,
			json: async () => ({ data: [], error: null })
		};
	};

	const result = await loaderMod.load({
		params: { slug: 'tempe-bicycle-action-group' },
		fetch: mockFetch
	});

	const groupQuery = requestedUrls.find((url) => url.startsWith('/api/v1/groups?')) || '';
	assert.match(groupQuery, /select=[^&]*microsite_slug/);
	assert.equal(result.group.microsite_slug, 'biketempe');
});

test('PUBLIC_GROUP_NEWS_GROUP_COLUMNS includes microsite_slug and archive HTML scopes both legacy biketempe.org and seeded root-relative paths', async () => {
	assert.equal(PUBLIC_GROUP_NEWS_GROUP_COLUMNS.split(',').includes('microsite_slug'), true);

	const publicGroupSupabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				maybeSingle() {
					return Promise.resolve({
						data: {
							id: 'group-tbag',
							slug: 'tempe-bicycle-action-group',
							microsite_slug: 'biketempe',
							name: 'Tempe Bicycle Action Group',
							is_published: true
						},
						error: null
					});
				}
			};
		}
	};

	const projectedGroup = await getPublicGroupBySlug(
		publicGroupSupabase,
		'tempe-bicycle-action-group'
	);
	assert.equal(projectedGroup?.microsite_slug, 'biketempe');

	const seededPost = {
		id: 'post-seeded',
		group_id: 'group-tbag',
		title: 'Annual Meeting and Bylaws Review',
		slug: 'annual-meeting-and-bylaws-review',
		published_at: '2025-11-10T00:00:00Z',
		is_private: false,
		source_name: 'Tempe Bicycle Action Group Archive',
		source_url: 'https://www.biketempe.org/2025/11/annual-meeting/',
		body_markdown: [
			'Read [past updates](/updates), check [shared files](/assets),',
			'view the [calendar](/calendar), [join TBAG](/join), review [bylaws](/bylaws),',
			'see [legacy advocacy](https://www.biketempe.org/advocacy-resources/),',
			'visit [group profile](/groups/tempe-bicycle-action-group),',
			'and support [3 Feet Please](https://3feetplease.org).'
		].join(' ')
	};

	const pathScopedView = await buildGroupNewsView(seededPost, { basePath: '/biketempe' });
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/updates"/);
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/assets"/);
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/calendar"/);
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/join"/);
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/bylaws"/);
	assert.match(pathScopedView.bodyHtml, /href="\/biketempe\/advocacy-resources"/);
	assert.match(pathScopedView.bodyHtml, /href="\/groups\/tempe-bicycle-action-group"/);
	assert.match(pathScopedView.bodyHtml, /href="https:\/\/3feetplease\.org"/);

	const hostMountedView = await buildGroupNewsView(seededPost, { basePath: '' });
	assert.match(hostMountedView.bodyHtml, /href="\/updates"/);
	assert.match(hostMountedView.bodyHtml, /href="\/assets"/);
	assert.match(hostMountedView.bodyHtml, /href="\/bylaws"/);
	assert.match(hostMountedView.bodyHtml, /href="\/advocacy-resources"/);
	assert.doesNotMatch(hostMountedView.bodyHtml, /href="\/biketempe\//);

	// Verify loadGroupNewsArchive and loadMicrositeNewsArchive propagate basePath to openPost.bodyHtml
	const archiveClient = {
		from(table) {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				not() {
					return this;
				},
				in() {
					return Promise.resolve({ data: [], error: null });
				},
				order() {
					return this;
				},
				range() {
					return Promise.resolve({ data: [seededPost], count: 1, error: null });
				},
				maybeSingle() {
					if (table === 'groups') {
						return Promise.resolve({
							data: { id: 'group-tbag', is_published: true },
							error: null
						});
					}
					if (table === 'group_news_posts') {
						return Promise.resolve({ data: seededPost, error: null });
					}
					return Promise.resolve({ data: null, error: null });
				}
			};
		}
	};

	const directoryArchive = await loadGroupNewsArchive(archiveClient, 'group-tbag', {
		isPublic: true,
		openSlug: seededPost.slug,
		basePath: '/biketempe'
	});
	assert.match(directoryArchive.openPost?.bodyHtml || '', /href="\/biketempe\/bylaws"/);

	const groupSitesMod = await vite?.ssrLoadModule('/src/lib/server/groupSites.js');
	const micrositeArchive = await groupSitesMod?.loadMicrositeNewsArchive('group-tbag', {
		openSlug: seededPost.slug,
		basePath: '/biketempe',
		supabaseClient: archiveClient
	});
	assert.match(micrositeArchive.openPost?.bodyHtml || '', /href="\/biketempe\/updates"/);
	assert.equal(
		internalizeTbagArchiveHtml('<a href="/calendar">Calendar</a>', '/biketempe'),
		'<a href="/biketempe/calendar">Calendar</a>'
	);
});

test('AutoLinkText and MicrositeFooter scope root-relative markdown links with basePath in exact parity with scopeMicrositeHref', async () => {
	const autoLinkMod = await vite?.ssrLoadModule('/src/lib/components/ui/AutoLinkText.svelte');
	const footerMod = await vite?.ssrLoadModule(
		'/src/lib/components/microsites/MicrositeFooter.svelte'
	);

	const samplePaths = [
		'/',
		'/#contact',
		'/bylaws',
		'/join#donate',
		'/assets?panel=files&q=Bylaws',
		'/biketempe/bylaws',
		...Array.from(RESERVED_MICROSITE_SLUGS, (slug) => `/${slug}/item`),
		'https://3feetplease.org'
	];

	for (const sampleHref of samplePaths) {
		for (const basePath of ['/biketempe', '']) {
			const expectedHref = scopeMicrositeHref(sampleHref, basePath);
			const { body } = renderSsr?.(autoLinkMod?.default, {
				props: {
					text: `[Check link](${sampleHref})`,
					basePath
				}
			}) ?? { body: '' };
			const escapedExpected = expectedHref.replace(/&/g, '&amp;');
			assert.equal(
				body.includes(`href="${escapedExpected}"`),
				true,
				`expected AutoLinkText href for ${sampleHref} (basePath="${basePath}") to equal ${expectedHref}, got: ${body}`
			);
		}
	}

	const pathFooter = renderSsr?.(footerMod?.default, {
		props: {
			site: {
				basePath: '/biketempe',
				group: { slug: 'tempe-bicycle-action-group', name: 'Tempe Bicycle Action Group' },
				siteConfig: {
					site_variant: 'tbag',
					site_title: 'Tempe Bicycle Action Group',
					footer_blurb: 'Read our [Bylaws](/bylaws) or [Join TBAG](/join#donate).'
				}
			}
		}
	}) ?? { body: '' };
	assert.match(pathFooter.body, /href="\/biketempe\/bylaws"/);
	assert.match(pathFooter.body, /href="\/biketempe\/join#donate"/);

	const hostFooter = renderSsr?.(footerMod?.default, {
		props: {
			site: {
				basePath: '',
				group: { slug: 'tempe-bicycle-action-group', name: 'Tempe Bicycle Action Group' },
				siteConfig: {
					site_variant: 'tbag',
					site_title: 'Tempe Bicycle Action Group',
					footer_blurb: 'Read our [Bylaws](/bylaws).'
				}
			}
		}
	}) ?? { body: '' };
	assert.match(hostFooter.body, /href="\/bylaws"/);
	assert.doesNotMatch(hostFooter.body, /href="\/biketempe\/bylaws"/);
});

test('Microsite /assets hydrates q and panel URL filters, renders 44px filter pills, and opens same-origin microsite links in current tab', async () => {
	assert.deepEqual(parseMicrositeResourceFilterState('?panel=files&q=Bylaws'), {
		panel: 'files',
		query: 'Bylaws'
	});
	assert.deepEqual(parseMicrositeResourceFilterState('?panel=invalid&q='), {
		panel: 'all',
		query: ''
	});
	assert.equal(
		applyMicrositeResourceFilterUrlState('https://3fp.org/biketempe/assets', {
			panel: 'files',
			query: 'Bylaws'
		}).toString(),
		'https://3fp.org/biketempe/assets?panel=files&q=Bylaws'
	);
	assert.equal(
		applyMicrositeResourceFilterUrlState('https://3fp.org/biketempe/assets?panel=files&q=Bylaws', {
			panel: 'all',
			query: ''
		}).toString(),
		'https://3fp.org/biketempe/assets'
	);

	// Same-origin vs external target helper
	assert.equal(
		isSameOriginMicrositeHref('/biketempe/bylaws', {
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}),
		true
	);
	assert.equal(
		isSameOriginMicrositeHref('/bylaws', {
			basePath: '',
			origin: 'https://www.biketempe.org'
		}),
		true
	);
	assert.equal(
		isSameOriginMicrositeHref('https://3fp.org', {
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}),
		false
	);
	assert.equal(
		isSameOriginMicrositeHref('https://3feetplease.org', {
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}),
		false
	);

	const rawBuckets = groupGroupAssetsByBucket(
		[
			{
				id: 'link-bylaws',
				section_id: 'links',
				asset_kind: 'link',
				title: 'Bylaws',
				description: 'Governance page on Bike Tempe',
				external_url: '/bylaws'
			},
			{
				id: 'link-hub',
				section_id: 'links',
				asset_kind: 'link',
				title: '3fp.org community hub',
				description: 'Community hub',
				external_url: 'https://3fp.org'
			},
			{
				id: 'file-bylaws',
				section_id: 'files',
				asset_kind: 'file',
				title: 'Bylaws (amended July 25, 2021)',
				file_name: 'tbag-bylaws-2021-07-25.pdf',
				mime_type: 'application/pdf',
				size_bytes: 188416,
				file_url: 'https://storage.example.org/tbag-bylaws-2021-07-25.pdf'
			},
			{
				id: 'file-plan',
				section_id: 'files',
				asset_kind: 'file',
				title: 'Tempe Transportation Plan Notes',
				file_name: 'tempe-plan.pdf',
				mime_type: 'application/pdf',
				size_bytes: 98304,
				file_url: 'https://storage.example.org/tempe-plan.pdf'
			}
		],
		{ includeEmpty: false }
	);
	const scopedBuckets = scopeGroupAssetBuckets(rawBuckets, {
		basePath: '/biketempe',
		internalizeTbag: true
	});

	const assetsServerMod = await vite?.ssrLoadModule(
		'/src/routes/[siteSlug]/assets/+page.server.js'
	);
	const assetsPageMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/assets/+page.svelte');

	const mockSite = {
		basePath: '/biketempe',
		siteUrl: 'https://3fp.org/biketempe',
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			logo_url: ''
		},
		siteConfig: {
			site_title: 'Tempe Bicycle Action Group',
			hero_style: 'classic',
			panel_style: 'glass',
			panel_tone: 'surface'
		},
		assetBuckets: scopedBuckets
	};

	const filteredData = await assetsServerMod?.load({
		parent: async () => ({ site: mockSite }),
		url: new URL('https://3fp.org/biketempe/assets?panel=files&q=Bylaws')
	});
	assert.equal(filteredData.initialPanel, 'files');
	assert.equal(filteredData.initialQuery, 'Bylaws');

	const filteredRender = renderSsr?.(assetsPageMod?.default, {
		props: { data: filteredData }
	}) ?? { body: '' };
	assert.match(filteredRender.body, /All \(4\)/);
	assert.match(filteredRender.body, /Files \(2\)/);
	assert.match(filteredRender.body, /Links \(2\)/);
	assert.match(filteredRender.body, /min-h-11[^>]*>\s*Files \(2\)/);
	assert.match(filteredRender.body, /aria-pressed="true"[^>]*>\s*Files \(2\)/);
	assert.match(filteredRender.body, /1 of 2/);
	assert.match(filteredRender.body, /Bylaws \(amended July 25, 2021\)/);
	assert.doesNotMatch(filteredRender.body, /Tempe Transportation Plan Notes/);
	assert.doesNotMatch(filteredRender.body, /<h2[^>]*>Links<\/h2>/);
	assert.match(filteredRender.body, /Show 1 matching page link in Links \(Bylaws\)/);

	// Render with All panel to verify same-origin vs external target attributes
	const allData = await assetsServerMod?.load({
		parent: async () => ({ site: mockSite }),
		url: new URL('https://3fp.org/biketempe/assets')
	});
	const allRender = renderSsr?.(assetsPageMod?.default, {
		props: { data: allData }
	}) ?? { body: '' };
	assert.match(
		allRender.body,
		/<a(?=[^>]*href="\/biketempe\/bylaws")(?![^>]*target="_blank")[^>]*>/
	);
	assert.match(
		allRender.body,
		/<a(?=[^>]*href="https:\/\/3fp\.org\/?")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>/
	);
});

test('Playwright verifies /biketempe/assets?panel=files&q=Bylaws hydration, >=44px filter pills, URL sync, and link targets', async (t) => {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	let browser = null;
	try {
		browser = await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const chromePath = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((candidate) =>
			fs.existsSync(candidate)
		);
		if (!chromePath) {
			t.skip('No Chromium/Chrome binary available');
			return;
		}
		browser = await chromium.launch({
			headless: true,
			executablePath: chromePath,
			args: launchArgs
		});
	}

	try {
		const logoSvg =
			'data:image/svg+xml;utf8,' +
			encodeURIComponent(
				'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b1718"/><circle cx="20" cy="44" r="7" fill="none" stroke="#fff" stroke-width="3.5"/><circle cx="44" cy="44" r="7" fill="none" stroke="#fff" stroke-width="3.5"/><path d="M27 44v-9l-6-7 9-7 5 7h6" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="38" cy="15" r="3" fill="#fff"/></svg>'
			);
		const tbagGroup = {
			id: 'group-tbag-browser',
			slug: 'tempe-bicycle-action-group',
			microsite_slug: 'biketempe',
			name: 'Tempe Bicycle Action Group',
			logo_url: logoSvg,
			is_published: true
		};
		const themeMod = await vite?.ssrLoadModule('/src/lib/microsites/theme.js');
		const siteConfig = buildTempeBicycleActionGroupSite({ group: tbagGroup });
		const palette = themeMod?.normalizePalette(TBAG_COLORS);
		const themeStyle = themeMod?.buildMicrositeThemeStyle({
			palette,
			fontPairing: siteConfig.font_pairing
		});

		const linkDefs = [
			[
				'Bylaws',
				'Board structure, officer responsibilities, and membership voting rules.',
				'/bylaws'
			],
			[
				'Advocacy resources',
				'Local transportation plans, Tempe council guides, and street standards.',
				'/advocacy-resources'
			],
			[
				'Community ride calendar',
				'Monthly social rides, council meetings, and volunteer counts.',
				'/calendar'
			],
			[
				'Donate to TBAG',
				'Support safer streets, bike valet, and youth helmet programs in Tempe.',
				'/join#donate'
			],
			[
				'Join Tempe Bicycle Action Group',
				'Sign up for action alerts and membership updates.',
				'/join'
			],
			[
				'2025 Tempe Bike Count',
				'Volunteer crossing counts and year-over-year ridership trends.',
				'/bike-count-2025'
			],
			[
				'Historical Bike Count Data',
				'Multi-year Tempe intersection count spreadsheets and summaries.',
				'/bike-count-data'
			],
			[
				'Bike Valet Program',
				'Event bike parking service across Tempe festivals and concerts.',
				'/bike-valet'
			],
			[
				'Bike Friendly Businesses',
				'Tempe restaurants, shops, and employers welcoming people on bikes.',
				'/bike-friendly-businesses'
			],
			['Custom Bike Racks', 'Neighborhood and business rack installation program.', '/bike-racks'],
			['Current Board', 'Meet the volunteer board members leading TBAG.', '/board'],
			[
				'Cyclists Feat Artwork',
				'Public bike art along the Farmer Avenue corridor.',
				'/cyclists-feat'
			],
			[
				'General Information',
				'Background on Tempe Bicycle Action Group history and mission.',
				'/general'
			],
			[
				'Social Contract to Volunteers',
				'Commitments to volunteers at rides, counts, and valet events.',
				'/social-contract-to-volunteers'
			],
			['About TBAG', 'Mission, accomplishments, and local partnerships.', '/about'],
			[
				'3fp.org community hub',
				'Connect with Arizona cycling groups, rides, and advocacy tools on 3fp.org.',
				'https://3fp.org'
			]
		];

		const fileDefs = [
			['Bylaws (amended July 25, 2021)', 'tbag-bylaws-2021-07-25.pdf', 188416, 'Governance PDF'],
			['2024 Annual Tempe Bike Count Summary', 'tempe-bike-count-2024.pdf', 412672, 'Count Report'],
			['2023 Annual Tempe Bike Count Summary', 'tempe-bike-count-2023.pdf', 389120, 'Count Report'],
			[
				'Tempe General Plan 2050 Cycling Comments',
				'tbag-gp2050-comments.pdf',
				264192,
				'Advocacy Letter'
			],
			[
				'Country Club Way Protected Bikeway Letter',
				'country-club-way-letter.pdf',
				215040,
				'Advocacy Letter'
			],
			[
				'Scottsdale Road Complete Streets Testimony',
				'scottsdale-rd-comments.pdf',
				196608,
				'Advocacy Letter'
			],
			[
				'Baseline Road Safety Corridor Brief',
				'baseline-safety-brief.pdf',
				301056,
				'Corridor Study'
			],
			['University Drive Bike Lane Audit', 'university-dr-audit.pdf', 348160, 'Corridor Study'],
			[
				'Tempe Vision Zero Coalition Recommendations',
				'tempe-vision-zero-tbag.pdf',
				278528,
				'Policy Brief'
			],
			['Bike Valet Event Organizer Guide', 'tbag-bike-valet-guide.pdf', 159744, 'Operations PDF'],
			[
				'Volunteer Intersection Count Tally Sheet',
				'tbag-count-tally-sheet.pdf',
				122880,
				'Volunteer Form'
			]
		];

		const rawRows = [
			...linkDefs.map(([title, description, external_url], index) => ({
				id: `tbag-link-${index + 1}`,
				section_id: 'links',
				asset_kind: 'link',
				title,
				description,
				external_url,
				sort_order: index + 1
			})),
			...fileDefs.map(([title, file_name, size_bytes, bucketLabel], index) => ({
				id: `tbag-file-${index + 1}`,
				section_id: 'files',
				asset_kind: 'file',
				title,
				file_name,
				mime_type: 'application/pdf',
				size_bytes,
				file_url: `https://storage.example.org/${file_name}`,
				metadata: { category: bucketLabel },
				sort_order: index + 1
			}))
		];

		const scopedBuckets = scopeGroupAssetBuckets(
			groupGroupAssetsByBucket(rawRows, { includeEmpty: false }),
			{ basePath: '/biketempe', internalizeTbag: true }
		).map((bucket) => (bucket.slug === 'files' ? { ...bucket, name: 'Governance PDF' } : bucket));

		const capabilities = deriveMicrositeCapabilities({
			group: tbagGroup,
			siteConfig,
			contactLinks: [{ key: 'email', label: 'Email', href: 'mailto:info@biketempe.org' }],
			trust: { isClaimed: true, ownerCount: 4 },
			donationEnabled: true
		});

		browserFixtures.set('tbag-assets', {
			isMicrosite: true,
			pathname: '/biketempe/assets',
			basePath: '/biketempe',
			site: {
				group: tbagGroup,
				micrositeSlug: 'biketempe',
				isHostMounted: false,
				siteConfig,
				capabilities,
				theme: {
					dataTheme: '3fp',
					style: themeStyle,
					palette
				},
				siteUrl: `${httpOrigin}/biketempe`,
				previewPath: '/biketempe',
				basePath: '/biketempe',
				contactLinks: [{ key: 'email', label: 'Email', href: 'mailto:info@biketempe.org' }],
				actions: [{ label: 'Take action', href: '/biketempe/take-action', external: false }],
				announcementIsActive: false,
				storyParagraphs: ['Advocating for safer streets in Tempe.'],
				assetBuckets: scopedBuckets,
				photoBucket: null,
				newsPosts: [],
				rides: [],
				widgetRides: [],
				volunteerEvents: [],
				membershipProgram: null,
				membershipTiers: [],
				donationEnabled: true
			}
		});

		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		let sawOutdatedOptimizeDep = false;
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});
		const gotoAssetsReady = async (targetUrl) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				sawOutdatedOptimizeDep = false;
				await page.goto(targetUrl, {
					waitUntil: 'load',
					timeout: 60_000
				});
				if (sawOutdatedOptimizeDep) {
					await vite?.waitForRequestsIdle?.();
					continue;
				}
				await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
					timeout: 30_000
				});
				return;
			}
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
				timeout: 30_000
			});
		};

		await gotoAssetsReady(`${httpOrigin}/biketempe/assets?panel=files&q=Bylaws`);

		// Verify hydrated search input, active Files pill, >=44px pill height, and zero overflow
		const metrics = await page.evaluate(() => {
			const input = /** @type {HTMLInputElement | null} */ (
				document.getElementById('assets-search')
			);
			const pills = Array.from(
				document.querySelectorAll('[aria-label="Filter resources by type"] button')
			).map((button) => ({
				text: button.textContent?.trim() || '',
				pressed: button.getAttribute('aria-pressed'),
				height: button.getBoundingClientRect().height
			}));
			const clearBtn = document.querySelector('button.clear-search-btn');
			const sectionHeadings = Array.from(document.querySelectorAll('h2.section-title')).map((el) =>
				el.textContent?.trim()
			);
			const helperLink = document.querySelector('a.cross-panel-link');
			return {
				queryValue: input?.value || '',
				pills,
				clearHeight: clearBtn?.getBoundingClientRect().height || 0,
				sectionHeadings,
				helperText: helperLink?.textContent?.trim() || '',
				helperHref: helperLink?.getAttribute('href') || '',
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth
			};
		});

		assert.equal(metrics.queryValue, 'Bylaws');
		assert.deepEqual(
			metrics.pills.map((p) => [p.text, p.pressed]),
			[
				['All (27)', 'false'],
				['Files (11)', 'true'],
				['Links (16)', 'false']
			]
		);
		for (const pill of metrics.pills) {
			assert.ok(
				pill.height >= 44,
				`Expected filter pill "${pill.text}" height >= 44px, got ${pill.height}px`
			);
		}
		assert.ok(
			metrics.clearHeight >= 44,
			`Expected Clear button >= 44px, got ${metrics.clearHeight}px`
		);
		assert.deepEqual(metrics.sectionHeadings, ['Files']);
		assert.equal(metrics.helperText, 'Show 1 matching page link in Links (Bylaws)');
		assert.equal(metrics.helperHref, '/biketempe/assets?panel=links&q=Bylaws');
		assert.ok(metrics.scrollWidth <= metrics.clientWidth);

		if (process.env.CAPTURE_ASSETS_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/tbag-assets-bylaws-filter.png',
				fullPage: false,
				animations: 'disabled'
			});
		}

		// Click secondary cross-panel helper link -> switches to Links panel and syncs URL
		await page.click('a.cross-panel-link');
		const afterLinksSwitch = await page.evaluate(() => {
			const bylawsAnchor = document.querySelector('a.link-row');
			return {
				search: window.location.search,
				href: bylawsAnchor?.getAttribute('href'),
				target: bylawsAnchor?.getAttribute('target')
			};
		});
		assert.equal(afterLinksSwitch.search, '?panel=links&q=Bylaws');
		assert.equal(afterLinksSwitch.href, '/biketempe/bylaws');
		assert.equal(afterLinksSwitch.target, null);

		// Clear search and switch to All -> verify URL clears and external vs internal link targets
		await page.click('button.clear-search-btn');
		assert.equal(await page.evaluate(() => window.location.search), '?panel=links');

		await page.click('[aria-label="Filter resources by type"] button:first-child');
		const allState = await page.evaluate(() => {
			const pills = Array.from(
				document.querySelectorAll('[aria-label="Filter resources by type"] button')
			).map((button) => ({
				text: button.textContent?.trim() || '',
				pressed: button.getAttribute('aria-pressed'),
				className: button.className
			}));
			const anchors = Array.from(document.querySelectorAll('a.link-row')).map((el) => ({
				href: el.getAttribute('href') || '',
				target: el.getAttribute('target')
			}));
			return {
				search: window.location.search,
				pills,
				anchors
			};
		});
		assert.equal(allState.search, '');
		assert.deepEqual(
			allState.pills.map((p) => [p.text, p.pressed]),
			[
				['All (27)', 'true'],
				['Files (11)', 'false'],
				['Links (16)', 'false']
			]
		);
		const bylawsLink = allState.anchors.find((a) => a.href === '/biketempe/bylaws');
		const hubLink = allState.anchors.find((a) => a.href === 'https://3fp.org/');
		assert.ok(bylawsLink);
		assert.equal(bylawsLink.target, null);
		assert.ok(hubLink);
		assert.equal(hubLink.target, '_blank');

		if (process.env.CAPTURE_ASSETS_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/tbag-assets-all.png',
				fullPage: false,
				animations: 'disabled'
			});
		}

		// Verify mobile 390x844 layout with filtered view
		await page.setViewportSize({ width: 390, height: 844 });
		await gotoAssetsReady(`${httpOrigin}/biketempe/assets?panel=files&q=Bylaws`);
		const mobileOverflow = await page.evaluate(
			() => document.documentElement.scrollWidth <= document.documentElement.clientWidth
		);
		assert.equal(mobileOverflow, true);
		if (process.env.CAPTURE_ASSETS_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/tbag-assets-mobile.png',
				fullPage: false,
				animations: 'disabled'
			});
		}

		await context.close();
	} finally {
		await browser.close();
	}
});
