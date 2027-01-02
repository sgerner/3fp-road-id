import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import {
	buildGroupAssetSearchHref,
	buildLegacyGroupAssetPanelRedirect,
	cleanGroupAssetBucket,
	cleanGroupAssetCategory,
	cleanGroupAssetSearchQuery,
	filterGroupAssetsByQuery,
	groupGroupAssetsByBucket,
	parseGroupAssetSearchParams,
	resolveActiveThumbnailScrollLeft
} from '../groups/assets.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const VITE_CACHE_DIR = resolve(ROOT_DIR, 'node_modules/.vite-group-assets-test');

const SAMPLE_SVG_BODY =
	'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#182230"/><circle cx="320" cy="200" r="96" fill="#d7f205"/></svg>';
const SAMPLE_SVG_PHOTO = '/__test/sample-photo.svg';

function buildSampleBuckets({ emptyLinks = false } = {}) {
	/** @type {any[]} */
	const rawAssets = [
		{
			id: 'photo-1',
			asset_kind: 'file',
			title: 'Bylaws Signing Ride Photo',
			description: 'Board members riding to Tempe City Hall',
			file_name: 'bylaws-ride.jpg',
			file_url: SAMPLE_SVG_PHOTO,
			mime_type: 'image/jpeg',
			size_bytes: 204800,
			sort_order: 0,
			created_at: '2026-06-01T12:00:00Z'
		},
		{
			id: 'photo-2',
			asset_kind: 'file',
			title: 'Tempe Sunset Social',
			description: 'Evening community ride',
			file_name: 'sunset-social.jpg',
			file_url: SAMPLE_SVG_PHOTO,
			mime_type: 'image/jpeg',
			size_bytes: 184320,
			sort_order: 1,
			created_at: '2026-06-02T12:00:00Z'
		},
		{
			id: 'file-1',
			asset_kind: 'file',
			title: 'Club Bylaws 2026',
			description: 'Adopted governance bylaws PDF',
			file_name: 'tbag-bylaws-2026.pdf',
			file_url: 'https://example.org/files/tbag-bylaws-2026.pdf',
			mime_type: 'application/pdf',
			size_bytes: 409600,
			sort_order: 0,
			created_at: '2026-05-15T12:00:00Z'
		},
		{
			id: 'file-2',
			asset_kind: 'file',
			title: 'Ride Waiver Form',
			description: 'Annual participant liability waiver',
			file_name: 'ride-waiver.pdf',
			file_url: 'https://example.org/files/ride-waiver.pdf',
			mime_type: 'application/pdf',
			size_bytes: 102400,
			sort_order: 1,
			created_at: '2026-05-10T12:00:00Z'
		}
	];

	if (!emptyLinks) {
		rawAssets.push(
			{
				id: 'link-1',
				asset_kind: 'link',
				title: 'Bylaws Reference Archive',
				description: 'Historical governance amendments',
				external_url: 'https://example.org/bylaws-archive',
				sort_order: 0,
				created_at: '2026-05-20T12:00:00Z'
			},
			{
				id: 'link-2',
				asset_kind: 'link',
				title: 'City Bike Map',
				description: 'Interactive Tempe bikeways map',
				external_url: 'https://example.org/bike-map',
				sort_order: 1,
				created_at: '2026-05-18T12:00:00Z'
			}
		);
	}

	return groupGroupAssetsByBucket(rawAssets, { includeEmpty: true });
}

test('active photo thumbnails stay in view and asset navigation aligns its selected tab', () => {
	assert.equal(resolveActiveThumbnailScrollLeft(null, 0, 5), null);
	assert.equal(
		resolveActiveThumbnailScrollLeft({ clientWidth: 320, scrollWidth: 320, children: [{}] }, 0, 1),
		null
	);

	/** @type {any} */
	const strip = {
		clientWidth: 320,
		scrollWidth: 900,
		children: Array.from({ length: 10 }, (_, index) => ({
			offsetParent: null,
			offsetLeft: index * 80,
			offsetWidth: 64
		}))
	};
	assert.equal(resolveActiveThumbnailScrollLeft(strip, 0, 10), 0);
	assert.equal(resolveActiveThumbnailScrollLeft(strip, 3, 10), 112);
	assert.equal(resolveActiveThumbnailScrollLeft(strip, 9, 10), 580);

	const manager = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/groups/GroupAssetManager.svelte'),
		'utf8'
	);
	const showcase = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/groups/GroupAssetShowcase.svelte'),
		'utf8'
	);
	const assetsPage = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/assets/+page.svelte'),
		'utf8'
	);
	assert.match(manager, /initialTab = 'photos'/);
	assert.match(manager, /use:horizontalScrollAlign=\{activeTab\}/);
	assert.match(manager, /data-scroll-active=\{isActive \? 'true' : undefined\}/);
	assert.match(assetsPage, /use:horizontalScrollAlign=\{activeCategory\}/);
	assert.match(assetsPage, /resolveActiveThumbnailScrollLeft/);
	assert.match(assetsPage, /\{#snippet photoBucketGrid\(/);
	assert.match(assetsPage, /\{#snippet assetMetadataRow\(/);
	assert.match(assetsPage, /\{#snippet assetResourceList\(/);
	assert.equal((assetsPage.match(/class="photo-grid"/g) || []).length, 1);
	assert.equal((assetsPage.match(/aria-disabled="true"/g) || []).length, 1);
	assert.equal((assetsPage.match(/tracking-wide uppercase/g) || []).length, 1);

	assert.match(manager, /\{#snippet deleteAssetForm\(/);
	assert.match(manager, /\{#snippet saveAssetButton\(/);
	assert.match(manager, /\{#snippet updateAssetForm\(/);
	assert.equal((manager.match(/action="\?\/updateAsset"/g) || []).length, 1);
	const managerWithoutDialog = manager.replace(/<dialog\b[\s\S]*?<\/dialog>/g, '');
	assert.equal((managerWithoutDialog.match(/action="\?\/deleteAsset"/g) || []).length, 1);

	assert.match(showcase, /resolveActiveThumbnailScrollLeft/);
	assert.match(showcase, /bind:this=\{photoLightboxThumbnailsEl\}/);
	assert.match(showcase, /aria-current=\{photoLightboxIndex === index \? 'true' : undefined\}/);
});

/**
 * @param {{ existingAsset?: any, lookupError?: any, updateError?: any }} [options]
 */
function createUpdateMockSupabase({
	existingAsset = null,
	lookupError = null,
	updateError = null
} = {}) {
	/** @type {any[]} */
	const updates = [];
	const serviceSupabase = {
		from(table) {
			assert.equal(table, 'group_assets');
			/** @type {Record<string, any>} */
			const state = {
				op: 'select',
				payload: null,
				filters: []
			};
			const builder = {
				select() {
					state.op = 'select';
					return builder;
				},
				update(payload) {
					state.op = 'update';
					state.payload = payload;
					return builder;
				},
				eq(column, value) {
					state.filters.push([column, value]);
					return builder;
				},
				async maybeSingle() {
					if (lookupError) return { data: null, error: lookupError };
					return { data: existingAsset, error: null };
				},
				then(onFulfilled, onRejected) {
					if (state.op === 'update') {
						updates.push({
							payload: state.payload,
							filters: [...state.filters]
						});
						return Promise.resolve({ data: null, error: updateError }).then(
							onFulfilled,
							onRejected
						);
					}
					return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
	return { serviceSupabase, updates };
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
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
				return await chromium.launch({
					headless: true,
					executablePath,
					args: launchArgs
				});
			}
		}
		const message = error instanceof Error ? error.message : String(error ?? '');
		if (process.env.CI || !message.includes("Executable doesn't exist")) {
			throw error;
		}
		t.skip('Playwright Chromium binary is unavailable.');
		return null;
	}
}

let currentSsrUrl = new URL('http://127.0.0.1/');
/** @type {any} */
let sharedHarness = null;

before(async () => {
	const virtualModules = {
		'$app/env/private': `
			export const SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const SUPABASE_SERVICE_ROLE_KEY = 'ci-placeholder-service-key';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
		`,
		'$env/dynamic/private': `export const env = {};`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key'
			};
		`,
		'$env/static/private': `export default {};`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
		`,
		'$app/state': `
			export const page = {
				get url() {
					if (typeof window !== 'undefined' && window.location) {
						return new URL(window.location.href);
					}
					return globalThis.__GROUP_ASSET_TEST_SSR_URL || new URL('http://127.0.0.1/');
				}
			};
		`,
		'$app/navigation': `
			export const goto = async (href) => {
				if (typeof window !== 'undefined') {
					window.__LAST_GOTO = href;
				}
			};
			export const refreshAll = async () => {};
			export const invalidateAll = async () => {};
		`,
		'$app/forms': `
			export function enhance(formElement, submitFn) {
				if (typeof window === 'undefined') return {};
				const handler = async (event) => {
					event.preventDefault();
					const formData = new FormData(formElement);
					const entries = Object.fromEntries(formData.entries());
					window.__SUBMITTED_FORMS = window.__SUBMITTED_FORMS || [];
					window.__SUBMITTED_FORMS.push({
						action: formElement.getAttribute('action'),
						method: formElement.getAttribute('method'),
						entries
					});
					const callback = typeof submitFn === 'function' ? submitFn({
						formElement,
						formData,
						action: new URL(formElement.action, window.location.href),
						cancel: () => {},
						submitter: event.submitter
					}) : null;
					if (typeof callback === 'function') {
						await callback({
							result: { type: 'success', status: 200, data: { updated: true, success: 'Saved asset changes.' } },
							update: async () => {}
						});
					}
				};
				formElement.addEventListener('submit', handler);
				return {
					destroy() {
						formElement.removeEventListener('submit', handler);
					}
				};
			}
		`,
		'virtual:manager-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupAssetManager from '/src/lib/components/groups/GroupAssetManager.svelte';
			mount(GroupAssetManager, {
				target: document.getElementById('app'),
				props: window.__FIXTURE_DATA
			});
			window.__TEST_READY = true;
		`,
		'virtual:showcase-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupAssetShowcase from '/src/lib/components/groups/GroupAssetShowcase.svelte';
			mount(GroupAssetShowcase, {
				target: document.getElementById('app'),
				props: window.__FIXTURE_DATA
			});
			window.__TEST_READY = true;
		`,
		'virtual:group-assets-page-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';
			mount(GroupAssetsPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:microsite-assets-page-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MicrositeAssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
			mount(MicrositeAssetsPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const ssrVite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: `${VITE_CACHE_DIR}-ssr`,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			noDiscovery: true
		},
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		ssr: {
			resolve: {
				conditions: ['svelte']
			}
		},
		plugins: [
			{
				name: 'group-assets-ssr-virtual-modules',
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
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	/** @type {(req: any, res: any) => void} */
	let handleRequest = (_req, res) => {
		res.writeHead(503);
		res.end('Starting');
	};
	const server = http.createServer((req, res) => handleRequest(req, res));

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
			noDiscovery: true,
			include: []
		},
		plugins: [
			{
				name: 'group-assets-virtual-modules',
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
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	const fixtures = new Map();
	let nextId = 1;
	const registerFixture = (payload) => {
		const id = String(nextId++);
		fixtures.set(id, payload);
		return id;
	};

	const entryMap = {
		'/__test/manager': 'virtual:manager-harness',
		'/__test/showcase': 'virtual:showcase-harness',
		'/__test/group-assets': 'virtual:group-assets-page-harness',
		'/__test/microsite-assets': 'virtual:microsite-assets-page-harness'
	};

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/sample-photo.svg') {
				res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
				res.end(SAMPLE_SVG_BODY);
				return;
			}
			if (url.pathname in entryMap) {
				const id = url.searchParams.get('id') || '';
				const fixture = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixture).replace(/</g, '\\u003c');
				const entry = entryMap[url.pathname];
				const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body data-theme="3fp" data-color-mode="dark" class="bg-surface-950 text-surface-50">
	<main id="app"></main>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__${entry}"></script>
</body>
</html>`;
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}
			vite.middlewares(req, res, () => {
				res.writeHead(404);
				res.end('Not found');
			});
		} catch (err) {
			res.writeHead(500);
			res.end(err instanceof Error ? err.stack : String(err));
		}
	};

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		ssrVite,
		vite,
		server,
		baseUrl: `http://127.0.0.1:${port}`,
		registerFixture
	};
});

after(async () => {
	if (sharedHarness?.server) {
		await new Promise((resolveClose) => sharedHarness.server.close(resolveClose));
	}
	if (sharedHarness?.vite) {
		await sharedHarness.vite.close();
	}
	if (sharedHarness?.ssrVite) {
		await sharedHarness.ssrVite.close();
	}
});

test('group assets honor an explicit display order before recency', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{
			title: 'Third',
			asset_kind: 'link',
			external_url: 'https://example.org/third',
			sort_order: 1,
			updated_at: '2026-08-30T13:00:00Z'
		},
		{
			title: 'Second',
			asset_kind: 'link',
			external_url: 'https://example.org/second',
			sort_order: 0,
			updated_at: '2026-08-30T11:00:00Z'
		},
		{
			title: 'First',
			asset_kind: 'link',
			external_url: 'https://example.org/first',
			sort_order: 0,
			updated_at: '2026-08-30T12:00:00Z'
		}
	]);

	assert.deepEqual(
		buckets.find((bucket) => bucket.slug === 'links').assets.map((asset) => asset.title),
		['First', 'Second', 'Third']
	);
});

test('public asset buckets exclude unsafe legacy URLs', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{ id: 'unsafe', asset_kind: 'link', external_url: 'javascript:alert(1)' },
		{ id: 'safe', asset_kind: 'link', external_url: 'https://example.org/resource' }
	]);

	assert.deepEqual(
		buckets.find((bucket) => bucket.slug === 'links').assets.map((asset) => asset.href),
		['https://example.org/resource']
	);
});

test('shared query helpers normalize q, bucket, panel, hrefs, and legacy redirects', () => {
	assert.equal(cleanGroupAssetBucket('PHOTOS'), 'photos');
	assert.equal(cleanGroupAssetBucket('all'), 'files');
	assert.equal(cleanGroupAssetCategory('ALL'), 'all');
	assert.equal(cleanGroupAssetCategory('LINKS'), 'links');
	assert.equal(cleanGroupAssetCategory('unknown', 'files'), 'files');
	assert.equal(cleanGroupAssetCategory('photos', 'all', ['all', 'files', 'links']), 'all');
	assert.equal(cleanGroupAssetSearchQuery('  Bylaws  '), 'Bylaws');

	const fromPanel = parseGroupAssetSearchParams(new URLSearchParams('panel=files&q=+Bylaws+'));
	assert.deepEqual(fromPanel, {
		category: 'files',
		q: 'Bylaws',
		hasExplicitCategory: true
	});

	const bucketPrecedence = parseGroupAssetSearchParams(
		new URLSearchParams('bucket=links&panel=files&q=Waiver')
	);
	assert.deepEqual(bucketPrecedence, {
		category: 'links',
		q: 'Waiver',
		hasExplicitCategory: true
	});

	const micrositeDisallowedPhotos = parseGroupAssetSearchParams(
		new URLSearchParams('panel=photos&q=Ride'),
		{
			defaultCategory: 'all',
			allowedCategories: ['all', 'files', 'links']
		}
	);
	assert.deepEqual(micrositeDisallowedPhotos, {
		category: 'all',
		q: 'Ride',
		hasExplicitCategory: false
	});

	assert.equal(
		buildGroupAssetSearchHref('/groups/tempe-bicycle-action-group/assets', {
			category: 'files',
			q: 'Bylaws'
		}),
		'/groups/tempe-bicycle-action-group/assets?bucket=files&q=Bylaws'
	);
	assert.equal(
		buildGroupAssetSearchHref('/biketempe/assets', {
			category: 'all',
			q: 'Bylaws',
			omitAllCategory: true
		}),
		'/biketempe/assets?q=Bylaws'
	);

	assert.equal(
		buildLegacyGroupAssetPanelRedirect(
			'tempe-bicycle-action-group',
			new URL('https://3fp.org/groups/tempe-bicycle-action-group?panel=all&q=Bylaws')
		),
		'/groups/tempe-bicycle-action-group/assets?bucket=all&q=Bylaws'
	);
	assert.equal(
		buildLegacyGroupAssetPanelRedirect(
			'tempe-bicycle-action-group',
			new URL('https://3fp.org/groups/tempe-bicycle-action-group?q=Bylaws')
		),
		''
	);

	const buckets = buildSampleBuckets();
	const files = buckets.find((bucket) => bucket.slug === 'files')?.assets ?? [];
	assert.deepEqual(
		filterGroupAssetsByQuery(files, 'bylaws').map((asset) => asset.id),
		['file-1']
	);
});

test('updateManagedGroupAsset and manage actions update file and link metadata, preserve updateLink compatibility, and invalidate group snapshots', async () => {
	const { updateManagedGroupAsset } = await sharedHarness.ssrVite.ssrLoadModule(
		'/src/lib/server/groupAssets.js'
	);
	const { clearGroupSnapshotCache, getGroupSnapshotCacheSize, loadPublicGroupSnapshot } =
		await sharedHarness.ssrVite.ssrLoadModule('/src/lib/server/groupSnapshots.js');
	const manageServerMod = await sharedHarness.ssrVite.ssrLoadModule(
		'/src/routes/groups/[slug]/manage/assets/+page.server.js'
	);
	const { _handleAssetMetadataUpdate: handleAssetMetadataUpdate, actions } = manageServerMod;
	assert.equal(typeof actions.updateAsset, 'function');
	assert.equal(typeof actions.updateLink, 'function');

	// Seed a public group snapshot in cache so we can verify invalidation
	clearGroupSnapshotCache();
	const mockSnapshotClient = {
		from(table) {
			const builder = {
				select() {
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
				or() {
					return builder;
				},
				gte() {
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				async maybeSingle() {
					if (table === 'groups') {
						return {
							data: {
								id: 'group-tbag',
								slug: 'tempe-bicycle-action-group',
								name: 'Tempe Bicycle Action Group',
								is_published: true
							},
							error: null
						};
					}
					return { data: null, error: null };
				},
				then(resolvePromise) {
					return Promise.resolve({ data: [], count: 0, error: null }).then(resolvePromise);
				}
			};
			return builder;
		}
	};
	await loadPublicGroupSnapshot({
		slug: 'tempe-bicycle-action-group',
		publicSupabase: mockSnapshotClient,
		serviceSupabase: mockSnapshotClient
	});
	assert.ok(getGroupSnapshotCacheSize() > 0, 'Expected seeded snapshot cache entry');

	// 1. Updating a link via handleAssetMetadataUpdate updates title, description, external_url and invalidates caches
	const linkMock = createUpdateMockSupabase({
		existingAsset: {
			id: 'link-1',
			group_id: 'group-tbag',
			asset_kind: 'link',
			object_path: null,
			mime_type: null
		}
	});
	let micrositeInvalidatedGroupId = null;
	const linkForm = new FormData();
	linkForm.set('asset_id', 'link-1');
	linkForm.set('title', 'Updated Bylaws Link');
	linkForm.set('external_url', 'https://example.org/updated-bylaws');
	linkForm.set('description', 'Updated governance link description');

	const linkResponse = await handleAssetMetadataUpdate(
		{
			cookies: {},
			params: { slug: 'tempe-bicycle-action-group' },
			request: { formData: async () => linkForm }
		},
		{
			requireManager: async () => ({
				ok: true,
				userId: 'user-1',
				group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
				serviceSupabase: linkMock.serviceSupabase
			}),
			invalidateMicrosite: (groupId) => {
				micrositeInvalidatedGroupId = groupId;
			}
		}
	);
	assert.deepEqual(linkResponse, {
		updated: true,
		success: 'Link updated successfully.'
	});
	assert.equal(linkMock.updates.length, 1);
	assert.deepEqual(linkMock.updates[0].payload, {
		title: 'Updated Bylaws Link',
		description: 'Updated governance link description',
		external_url: 'https://example.org/updated-bylaws'
	});
	assert.equal(getGroupSnapshotCacheSize(), 0, 'Expected group snapshot cache to be invalidated');
	assert.equal(micrositeInvalidatedGroupId, 'group-tbag');

	// 2. Updating a file/photo via updateManagedGroupAsset updates title + description without touching external_url
	const fileMock = createUpdateMockSupabase({
		existingAsset: {
			id: 'file-1',
			group_id: 'group-tbag',
			asset_kind: 'file',
			object_path: 'groups/group-tbag/files/bylaws.pdf',
			mime_type: 'application/pdf'
		}
	});
	const fileForm = new FormData();
	fileForm.set('asset_id', 'file-1');
	fileForm.set('title', '2026 Amended Bylaws');
	fileForm.set('description', 'Signed copy from annual meeting');
	fileForm.set('external_url', 'https://should-be-ignored.example.org');

	const fileResult = await updateManagedGroupAsset(
		{
			group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
			serviceSupabase: fileMock.serviceSupabase
		},
		fileForm
	);
	assert.deepEqual(fileResult, {
		ok: true,
		data: {
			updated: true,
			success: 'File updated successfully.'
		}
	});
	assert.equal(fileMock.updates.length, 1);
	assert.deepEqual(fileMock.updates[0].payload, {
		title: '2026 Amended Bylaws',
		description: 'Signed copy from annual meeting'
	});
	assert.equal('external_url' in fileMock.updates[0].payload, false);

	// 3. Legacy updateLink rejects file assets with 404 while returning success for links
	const wrongKindFailure = await handleAssetMetadataUpdate(
		{
			cookies: {},
			params: { slug: 'tempe-bicycle-action-group' },
			request: { formData: async () => fileForm }
		},
		{
			requireLinkOnly: true,
			requireManager: async () => ({
				ok: true,
				userId: 'user-1',
				group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
				serviceSupabase: fileMock.serviceSupabase
			})
		}
	);
	assert.equal(wrongKindFailure.status, 404);
	assert.equal(wrongKindFailure.data.error, 'Link asset not found.');
});

test('/groups/[slug] redirects legacy ?panel= URLs to /groups/[slug]/assets with bucket and q', async () => {
	const groupPageServer = await sharedHarness.ssrVite.ssrLoadModule(
		'/src/routes/groups/[slug]/+page.server.js'
	);

	await assert.rejects(
		async () => {
			await groupPageServer.load({
				params: { slug: 'tempe-bicycle-action-group' },
				cookies: {},
				url: new URL('https://3fp.org/groups/tempe-bicycle-action-group?panel=all&q=Bylaws'),
				parent: async () => ({}),
				setHeaders: () => {}
			});
		},
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 308);
			assert.equal(
				thrown?.location,
				'/groups/tempe-bicycle-action-group/assets?bucket=all&q=Bylaws'
			);
			return true;
		}
	);
});

test('SSR renders filtered microsite and group assets routes with search values and q-preserving tabs', async () => {
	const { render } = await sharedHarness.ssrVite.ssrLoadModule('svelte/server');
	const micrositeAssetsServer = await sharedHarness.ssrVite.ssrLoadModule(
		'/src/routes/[siteSlug]/assets/+page.server.js'
	);
	const MicrositeAssetsPage = (
		await sharedHarness.ssrVite.ssrLoadModule('/src/routes/[siteSlug]/assets/+page.svelte')
	).default;
	const GroupAssetsPage = (
		await sharedHarness.ssrVite.ssrLoadModule('/src/routes/groups/[slug]/assets/+page.svelte')
	).default;

	const buckets = buildSampleBuckets();

	// Criterion 4: Visiting /biketempe/assets?panel=files&q=Bylaws renders value="Bylaws", hides Links card, and lists only matching files
	const micrositeUrl = new URL('https://3fp.org/biketempe/assets?panel=files&q=Bylaws');
	globalThis.__GROUP_ASSET_TEST_SSR_URL = micrositeUrl;
	const micrositeData = await micrositeAssetsServer.load({
		url: micrositeUrl,
		parent: async () => ({
			site: {
				basePath: '/biketempe',
				group: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					logo_url: ''
				},
				siteConfig: {
					site_title: 'Bike Tempe',
					hero_style: 'immersive',
					panel_style: 'glass',
					panel_tone: 'surface'
				},
				assetBuckets: buckets
			}
		})
	});
	assert.equal(micrositeData.category, 'files');
	assert.equal(micrositeData.q, 'Bylaws');
	assert.equal(micrositeData.initialPanel, 'files');
	assert.equal(micrositeData.initialQuery, 'Bylaws');

	const micrositeSsr = render(MicrositeAssetsPage, { props: { data: micrositeData } });
	assert.match(micrositeSsr.body, /id="assets-search"[^>]*value="Bylaws"/);
	assert.doesNotMatch(micrositeSsr.body, /<h2 class="section-title[^"]*">Links<\/h2>/);
	assert.match(micrositeSsr.body, /Club Bylaws 2026/);
	assert.doesNotMatch(micrositeSsr.body, /Ride Waiver Form/);
	assert.match(micrositeSsr.body, /aria-pressed="true"[^>]*>\s*Files \(2\)/);
	assert.match(micrositeSsr.body, /href="\/biketempe\/assets\?panel=links&amp;q=Bylaws"/);
	assert.match(micrositeSsr.body, /class="clear-search-btn[^"]*"[^>]*>\s*Clear/);

	// Criterion 5: Visiting /groups/tempe-bicycle-action-group/assets?bucket=files&q=Bylaws filters initial render and preserves q=Bylaws on category tabs
	currentSsrUrl = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=files&q=Bylaws'
	);
	globalThis.__GROUP_ASSET_TEST_SSR_URL = currentSsrUrl;
	const groupFilesSsr = render(GroupAssetsPage, {
		props: {
			data: {
				group: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					logo_url: ''
				},
				buckets,
				active_bucket: 'files',
				q: 'Bylaws',
				can_edit: false
			}
		}
	});
	assert.match(groupFilesSsr.body, /id="group-asset-search"[^>]*value="Bylaws"/);
	assert.match(groupFilesSsr.body, /<h2[^>]*>\s*Club Bylaws 2026(?:<!---->)*\s*<\/h2>/);
	assert.doesNotMatch(groupFilesSsr.body, /Ride Waiver Form/);
	assert.match(
		groupFilesSsr.body,
		/href="\/groups\/tempe-bicycle-action-group\/assets\?bucket=all&amp;q=Bylaws"/
	);
	assert.match(
		groupFilesSsr.body,
		/href="\/groups\/tempe-bicycle-action-group\/assets\?bucket=photos&amp;q=Bylaws"/
	);
	assert.match(
		groupFilesSsr.body,
		/href="\/groups\/tempe-bicycle-action-group\/assets\?bucket=links&amp;q=Bylaws"/
	);

	// Criterion 6: bucket=all&q=Bylaws renders matching results across Photo, File, and Link buckets
	globalThis.__GROUP_ASSET_TEST_SSR_URL = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=all&q=Bylaws'
	);
	const groupAllSsr = render(GroupAssetsPage, {
		props: {
			data: {
				group: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					logo_url: ''
				},
				buckets,
				active_bucket: 'all',
				q: 'Bylaws',
				can_edit: false
			}
		}
	});
	assert.match(groupAllSsr.body, /Bylaws Signing Ride Photo/);
	assert.match(groupAllSsr.body, /<h3[^>]*>\s*Club Bylaws 2026(?:<!---->)*\s*<\/h3>/);
	assert.match(groupAllSsr.body, /<h3[^>]*>\s*Bylaws Reference Archive(?:<!---->)*\s*<\/h3>/);
	assert.doesNotMatch(groupAllSsr.body, /Tempe Sunset Social/);
	assert.doesNotMatch(groupAllSsr.body, /Ride Waiver Form/);
	assert.doesNotMatch(groupAllSsr.body, /City Bike Map/);

	const bucketsWithUnavailable = groupGroupAssetsByBucket([
		{
			id: 'unrecoverable-pdf',
			title: 'Legacy Bylaws Archive',
			description: 'Archived governance scan',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'legacy-bylaws.pdf',
			size_bytes: 51200,
			file_url:
				'https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/tbag/files/legacy.pdf',
			metadata: { bucket: 'files' }
		}
	]);
	globalThis.__GROUP_ASSET_TEST_SSR_URL = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=all'
	);
	const unavailableAllSsr = render(GroupAssetsPage, {
		props: {
			data: {
				group: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					logo_url: ''
				},
				buckets: bucketsWithUnavailable,
				active_bucket: 'all',
				q: '',
				can_edit: false
			}
		}
	});
	assert.match(unavailableAllSsr.body, /aria-disabled="true"/);
	assert.match(unavailableAllSsr.body, /<h3[^>]*>\s*Legacy Bylaws Archive(?:<!---->)*\s*<\/h3>/);
	assert.match(unavailableAllSsr.body, /Unavailable/);
	assert.match(unavailableAllSsr.body, /legacy-bylaws\.pdf/);

	globalThis.__GROUP_ASSET_TEST_SSR_URL = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=files'
	);
	const unavailableFilesSsr = render(GroupAssetsPage, {
		props: {
			data: {
				group: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					logo_url: ''
				},
				buckets: bucketsWithUnavailable,
				active_bucket: 'files',
				q: '',
				can_edit: false
			}
		}
	});
	assert.match(unavailableFilesSsr.body, /aria-disabled="true"/);
	assert.match(unavailableFilesSsr.body, /<h2[^>]*>\s*Legacy Bylaws Archive(?:<!---->)*\s*<\/h2>/);

	// Zero-result searches across all tabs render inline Clear search links preserving active bucket
	for (const bucketSlug of ['all', 'photos', 'files', 'links']) {
		globalThis.__GROUP_ASSET_TEST_SSR_URL = new URL(
			`https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=${bucketSlug}&q=zzzz-no-match`
		);
		const emptySearchSsr = render(GroupAssetsPage, {
			props: {
				data: {
					group: {
						id: 'group-tbag',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						logo_url: ''
					},
					buckets,
					active_bucket: bucketSlug,
					q: 'zzzz-no-match',
					can_edit: false
				}
			}
		});
		const expectedHref = `/groups/tempe-bicycle-action-group/assets?bucket=${bucketSlug}`;
		assert.match(
			emptySearchSsr.body,
			new RegExp(
				`<a[^>]*href="${expectedHref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*data-sveltekit-reset="false"[^>]*>\\s*Clear\\s*</a>`
			)
		);
		assert.match(
			emptySearchSsr.body,
			new RegExp(
				`<a[^>]*href="${expectedHref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*data-sveltekit-reset="false"[^>]*min-h-11[^>]*>\\s*Clear search\\s*</a>`
			)
		);
	}

	// Empty bucket with no active query (or whitespace-only query) must not render Clear search
	for (const inactiveQuery of ['', '   ']) {
		globalThis.__GROUP_ASSET_TEST_SSR_URL = new URL(
			'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=links'
		);
		const emptyBucketSsr = render(GroupAssetsPage, {
			props: {
				data: {
					group: {
						id: 'group-tbag',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						logo_url: ''
					},
					buckets: buildSampleBuckets({ emptyLinks: true }),
					active_bucket: 'links',
					q: inactiveQuery,
					can_edit: false
				}
			}
		});
		assert.doesNotMatch(emptyBucketSsr.body, />\s*Clear search\s*</);
		assert.doesNotMatch(emptyBucketSsr.body, />\s*Clear\s*</);
		assert.match(emptyBucketSsr.body, /Links will appear here when added\./);
	}
});

test('Playwright verifies unified asset manager forms, empty state copy, direct showcase search, and native dialog focus restoration', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(err.stack || err.message));

		// 1. GroupAssetManager empty links state copy + labeled addLink inputs
		const emptyLinksFixtureId = sharedHarness.registerFixture({
			slug: 'tempe-bicycle-action-group',
			buckets: buildSampleBuckets({ emptyLinks: true }),
			form: null
		});
		await page.goto(`${sharedHarness.baseUrl}/__test/manager?id=${emptyLinksFixtureId}`);
		await page.waitForFunction(() => window.__TEST_READY === true);

		await page.getByRole('button', { name: /Links/i }).click();
		const emptyLinksText = await page.locator('.bucket-content').innerText();
		assert.match(emptyLinksText, /Enter a title and URL above, then click Add to share a link\./);
		assert.doesNotMatch(emptyLinksText, /Add New Link/i);
		await assert.doesNotReject(() => page.getByLabel('Title').waitFor({ state: 'visible' }));
		await assert.doesNotReject(() => page.getByLabel('URL').waitFor({ state: 'visible' }));
		await assert.doesNotReject(() =>
			page.getByLabel('Description (optional)').waitFor({ state: 'visible' })
		);

		// 2. GroupAssetManager populated buckets: unified ?/updateAsset forms for links, photos, files + Remove {asset.title} + native <dialog> focus restore
		const populatedFixtureId = sharedHarness.registerFixture({
			slug: 'tempe-bicycle-action-group',
			buckets: buildSampleBuckets(),
			form: null
		});
		await page.goto(`${sharedHarness.baseUrl}/__test/manager?id=${populatedFixtureId}`);
		await page.waitForFunction(() => window.__TEST_READY === true);

		// Photos tab: labeled Title + Description + Save button + Remove {asset.title} + native <dialog> lightbox focus restoration
		const photoTrigger = page.getByRole('button', { name: 'Preview Bylaws Signing Ride Photo' });
		await photoTrigger.focus();
		await photoTrigger.click();

		const managerDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog');
			return {
				tagName: dialog?.tagName,
				open: dialog?.open === true
			};
		});
		assert.deepEqual(managerDialogState, { tagName: 'DIALOG', open: true });

		await page.keyboard.press('Escape');
		const focusedAfterManagerEscape = await page.evaluate(
			() => document.activeElement?.getAttribute('aria-label') || ''
		);
		assert.equal(focusedAfterManagerEscape, 'Preview Bylaws Signing Ride Photo');

		// Verify photo card metadata form submits ?/updateAsset with title & description
		await page.locator('#photo-title-photo-1').fill('Updated Ride Photo Title');
		await page.locator('#photo-description-photo-1').fill('Updated photo caption');
		await page.getByRole('button', { name: /Save Bylaws Signing Ride Photo/i }).click();

		const photoSubmit = await page.evaluate(() =>
			/** @type {any} */ (window).__SUBMITTED_FORMS?.at(-1)
		);
		assert.equal(photoSubmit.action, '?/updateAsset');
		assert.equal(photoSubmit.entries.asset_id, 'photo-1');
		assert.equal(photoSubmit.entries.title, 'Updated Ride Photo Title');
		assert.equal(photoSubmit.entries.description, 'Updated photo caption');

		// Files tab: labeled Title + Description + Save + Remove {asset.title}
		await page.getByRole('button', { name: /Files/i }).click();
		await assert.doesNotReject(() =>
			page.getByRole('button', { name: 'Remove Club Bylaws 2026' }).waitFor({ state: 'visible' })
		);
		await page.locator('#file-title-file-1').fill('Amended Club Bylaws 2026');
		await page.locator('#file-description-file-1').fill('Updated PDF description');
		await page.getByRole('button', { name: /Save Club Bylaws 2026/i }).click();

		const fileSubmit = await page.evaluate(() =>
			/** @type {any} */ (window).__SUBMITTED_FORMS?.at(-1)
		);
		assert.equal(fileSubmit.action, '?/updateAsset');
		assert.equal(fileSubmit.entries.asset_id, 'file-1');
		assert.equal(fileSubmit.entries.title, 'Amended Club Bylaws 2026');
		assert.equal(fileSubmit.entries.description, 'Updated PDF description');

		// Links tab: single unified ?/updateAsset form per row with Title, URL, Description, and Save
		await page.getByRole('button', { name: /Links/i }).click();
		const updateFormsCount = await page.locator('form[action="?/updateAsset"]').count();
		const legacyLinkFormsCount = await page.locator('form[action="?/updateLink"]').count();
		assert.equal(updateFormsCount, 2);
		assert.equal(legacyLinkFormsCount, 0);
		await assert.doesNotReject(() =>
			page
				.getByRole('button', { name: 'Remove Bylaws Reference Archive' })
				.waitFor({ state: 'visible' })
		);

		await page.locator('#link-title-link-1').fill('Updated Bylaws Archive');
		await page.locator('#link-url-link-1').fill('https://example.org/bylaws-2026');
		await page.locator('#link-description-link-1').fill('Complete bylaws archive');
		await page.getByRole('button', { name: /Save Bylaws Reference Archive/i }).click();

		const linkSubmit = await page.evaluate(() =>
			/** @type {any} */ (window).__SUBMITTED_FORMS?.at(-1)
		);
		assert.equal(linkSubmit.action, '?/updateAsset');
		assert.deepEqual(linkSubmit.entries, {
			asset_id: 'link-1',
			title: 'Updated Bylaws Archive',
			external_url: 'https://example.org/bylaws-2026',
			description: 'Complete bylaws archive'
		});

		// 3. GroupAssetShowcase: no ?panel= portal modal, direct /groups/{slug}/assets search & View all links preserving q, native <dialog> focus restoration
		const showcaseFixtureId = sharedHarness.registerFixture({
			slug: 'tempe-bicycle-action-group',
			buckets: buildSampleBuckets()
		});
		await page.goto(`${sharedHarness.baseUrl}/__test/showcase?id=${showcaseFixtureId}`);
		await page.waitForFunction(() => window.__TEST_READY === true);

		const panelLinksCount = await page.locator('a[href*="panel="]').count();
		assert.equal(panelLinksCount, 0);

		const showcaseTrigger = page.getByRole('button', { name: 'Preview Bylaws Signing Ride Photo' });
		await showcaseTrigger.focus();
		await showcaseTrigger.click();
		const showcaseDialogOpen = await page.evaluate(
			() => document.querySelector('dialog')?.open === true
		);
		assert.equal(showcaseDialogOpen, true);

		const showcaseModeToggle = page.locator('dialog[open] button', { hasText: /Grid|Large/i });
		await showcaseModeToggle.waitFor({ state: 'visible' });
		// The label names the action, so a pressed state would contradict it.
		assert.equal(await showcaseModeToggle.getAttribute('aria-pressed'), null);
		assert.equal((await showcaseModeToggle.textContent())?.trim(), 'Grid');

		await showcaseModeToggle.click();
		assert.equal(await showcaseModeToggle.getAttribute('aria-label'), null);
		assert.equal((await showcaseModeToggle.textContent())?.trim(), 'Large');

		await page.locator('dialog[open] button[aria-label="Select Tempe Sunset Social"]').click();
		assert.equal((await showcaseModeToggle.textContent())?.trim(), 'Grid');

		await showcaseModeToggle.click();
		assert.equal((await showcaseModeToggle.textContent())?.trim(), 'Large');

		await showcaseModeToggle.click();
		assert.equal((await showcaseModeToggle.textContent())?.trim(), 'Grid');

		await page.getByRole('button', { name: 'Close lightbox' }).click();
		const focusedAfterShowcaseClose = await page.evaluate(
			() => document.activeElement?.getAttribute('aria-label') || ''
		);
		assert.equal(focusedAfterShowcaseClose, 'Preview Bylaws Signing Ride Photo');

		await page.getByLabel('Search resources').fill('Bylaws');
		const viewAllFilesHref = await page
			.getByRole('link', { name: /View all files/i })
			.getAttribute('href');
		assert.equal(
			viewAllFilesHref,
			'/groups/tempe-bicycle-action-group/assets?bucket=files&q=Bylaws'
		);

		await page.getByRole('button', { name: 'Search' }).click();
		const lastGoto = await page.evaluate(() => /** @type {any} */ (window).__LAST_GOTO);
		assert.equal(lastGoto, '/groups/tempe-bicycle-action-group/assets?bucket=all&q=Bylaws');

		// 4. /groups/[slug]/assets/+page.svelte native <dialog> lightbox restores focus on close
		const groupAssetsFixtureId = sharedHarness.registerFixture({
			group: {
				id: 'group-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				logo_url: ''
			},
			buckets: buildSampleBuckets(),
			active_bucket: 'photos',
			q: '',
			can_edit: true
		});
		await page.goto(
			`${sharedHarness.baseUrl}/__test/group-assets?id=${groupAssetsFixtureId}&bucket=photos`
		);
		await page.waitForFunction(() => window.__TEST_READY === true);

		const publicPhotoTrigger = page.getByRole('button', {
			name: 'Preview Bylaws Signing Ride Photo'
		});
		await publicPhotoTrigger.focus();
		await publicPhotoTrigger.click();
		assert.equal(await page.evaluate(() => document.querySelector('dialog')?.open === true), true);
		await page.keyboard.press('Escape');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || ''),
			'Preview Bylaws Signing Ride Photo'
		);

		assert.deepEqual(pageErrors, []);
		await context.close();
	} finally {
		await browser.close();
	}
});

test('Playwright verifies public group assets empty-state Clear search and focus restoration across all tabs', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(err.stack || err.message));

		const group = {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			logo_url: ''
		};

		/**
		 * @param {string} bucket
		 * @param {{ q?: string; emptyLinks?: boolean }} [options]
		 */
		async function openGroupAssets(bucket, { q = '', emptyLinks = false } = {}) {
			const fixtureId = sharedHarness.registerFixture({
				group,
				buckets: buildSampleBuckets({ emptyLinks }),
				active_bucket: bucket,
				q,
				can_edit: false
			});
			const search = new URLSearchParams({ id: fixtureId, bucket });
			if (q) search.set('q', q);
			await page.goto(`${sharedHarness.baseUrl}/__test/group-assets?${search.toString()}`);
			await page.waitForFunction(() => window.__TEST_READY === true);
			await page.evaluate(() => {
				document.addEventListener('click', (event) => {
					const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
					if (anchor) {
						event.preventDefault();
						/** @type {any} */ (window).__LAST_LINK_CLICK = {
							href: anchor.getAttribute('href'),
							reset: anchor.getAttribute('data-sveltekit-reset')
						};
					}
				});
			});
		}

		// 1. Toolbar Clear link clears search and restores focus to #group-asset-search
		await openGroupAssets('all');
		const searchInput = page.locator('#group-asset-search');
		await searchInput.fill('Bylaws');
		const toolbarClearLink = page.getByRole('link', { name: 'Clear', exact: true });
		assert.equal(
			await toolbarClearLink.getAttribute('href'),
			'/groups/tempe-bicycle-action-group/assets?bucket=all'
		);
		assert.equal(await toolbarClearLink.getAttribute('data-sveltekit-reset'), 'false');
		await toolbarClearLink.focus();
		await toolbarClearLink.click();

		assert.equal(await searchInput.inputValue(), '');
		assert.equal(await toolbarClearLink.count(), 0);
		assert.deepEqual(
			await page.evaluate(() => ({
				id: document.activeElement?.id || null,
				isBody: document.activeElement === document.body
			})),
			{ id: 'group-asset-search', isBody: false }
		);

		// 2. Empty-state Clear search across All, Photos, Files, and Links tabs
		for (const bucket of ['all', 'photos', 'files', 'links']) {
			await openGroupAssets(bucket);
			await searchInput.fill('zzzz-no-such-asset');

			const emptyClearLink = page.getByRole('link', { name: 'Clear search', exact: true });
			await emptyClearLink.waitFor({ state: 'visible' });
			assert.equal(
				await emptyClearLink.getAttribute('href'),
				`/groups/tempe-bicycle-action-group/assets?bucket=${bucket}`
			);
			assert.equal(await emptyClearLink.getAttribute('data-sveltekit-reset'), 'false');

			await emptyClearLink.focus();
			await emptyClearLink.click();

			assert.equal(await searchInput.inputValue(), '');
			assert.equal(await emptyClearLink.count(), 0);
			assert.deepEqual(
				await page.evaluate(() => ({
					id: document.activeElement?.id || null,
					isBody: document.activeElement === document.body
				})),
				{ id: 'group-asset-search', isBody: false }
			);
		}

		// 3. Server-populated zero-result query clears input, restores assets, and focuses #group-asset-search
		await openGroupAssets('files', { q: 'zzzz-server-query' });
		const serverEmptyClearLink = page.getByRole('link', { name: 'Clear search', exact: true });
		await serverEmptyClearLink.waitFor({ state: 'visible' });
		assert.equal(
			await serverEmptyClearLink.getAttribute('href'),
			'/groups/tempe-bicycle-action-group/assets?bucket=files'
		);
		await serverEmptyClearLink.focus();
		await serverEmptyClearLink.click();

		assert.equal(await searchInput.inputValue(), '');
		assert.equal(await serverEmptyClearLink.count(), 0);
		await page.getByRole('heading', { name: 'Club Bylaws 2026' }).waitFor({ state: 'visible' });
		assert.deepEqual(
			await page.evaluate(() => ({
				id: document.activeElement?.id || null,
				isBody: document.activeElement === document.body
			})),
			{ id: 'group-asset-search', isBody: false }
		);

		// 4. Empty bucket with no query or whitespace-only query does not render Clear or Clear search
		await openGroupAssets('links', { emptyLinks: true });
		assert.equal(await page.getByRole('link', { name: 'Clear search', exact: true }).count(), 0);
		assert.equal(await page.getByRole('link', { name: 'Clear', exact: true }).count(), 0);
		await searchInput.fill('   ');
		assert.equal(await page.getByRole('link', { name: 'Clear search', exact: true }).count(), 0);
		assert.equal(await page.getByRole('link', { name: 'Clear', exact: true }).count(), 0);

		assert.deepEqual(pageErrors, []);
		await context.close();
	} finally {
		await browser.close();
	}
});

test('legacy group-assets rows fall back to metadata.source_url and mark unrecoverable files unavailable', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{
			id: 'tbag-pdf-legacy',
			title: 'Tempe Bike Map',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'Tempe-Bike-Map.pdf',
			file_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/groups/tbag/files/map.pdf',
			metadata: {
				bucket: 'files',
				source_url: 'https://www.biketempe.org/wp-content/uploads/2023/12/Tempe-Bike-Map.pdf'
			}
		},
		{
			id: 'tbag-pdf-farin-empty',
			title: 'Club Bylaws',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'Bylaws.pdf',
			file_url:
				'https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/tbag/files/bylaws.pdf',
			metadata: {
				bucket: 'files',
				source_url: 'https://www.biketempe.org/wp-content/uploads/2020/01/Bylaws.pdf'
			}
		},
		{
			id: 'unrecoverable-pdf',
			title: 'Legacy Waiver Without Source',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'waiver.pdf',
			file_url:
				'https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/other/files/waiver.pdf',
			metadata: { bucket: 'files' }
		},
		{
			id: 'unrecoverable-photo',
			title: 'Dead Storage Photo',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'image/jpeg',
			file_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/groups/other/photos/dead.jpg',
			metadata: { bucket: 'photos' }
		}
	]);

	const filesBucket = buckets.find((bucket) => bucket.slug === 'files');
	assert.ok(filesBucket);
	assert.deepEqual(
		filesBucket.document_assets.map((asset) => ({
			id: asset.id,
			href: asset.href,
			isUnavailable: asset.isUnavailable
		})),
		[
			{
				id: 'tbag-pdf-legacy',
				href: 'https://www.biketempe.org/wp-content/uploads/2023/12/Tempe-Bike-Map.pdf',
				isUnavailable: false
			},
			{
				id: 'tbag-pdf-farin-empty',
				href: 'https://www.biketempe.org/wp-content/uploads/2020/01/Bylaws.pdf',
				isUnavailable: false
			},
			{
				id: 'unrecoverable-pdf',
				href: '',
				isUnavailable: true
			}
		]
	);

	const photosBucket = buckets.find((bucket) => bucket.slug === 'photos');
	assert.equal(photosBucket, undefined);
});
