import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer as createViteServer } from 'vite';
import { groupGroupAssetsByBucket, resolveActiveThumbnailScrollLeft } from '../groups/assets.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;
let mockPageHref = 'https://3fp.org/groups/tempe-bicycle-action-group';

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-group-assets-test-'));
	const virtualModules = {
		'$app/navigation': `
			export async function goto() {}
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__testGroupAssetsHref || 'https://3fp.org/groups/tempe-bicycle-action-group');
				}
			};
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
			ws: false,
			watch: null
		},
		resolve: {
			alias: {
				'#lib': path.join(repoRoot, 'src/lib'),
				$lib: path.join(repoRoot, 'src/lib')
			}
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
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		]
	});
});

after(async () => {
	delete (/** @type {any} */ (globalThis).__testGroupAssetsHref);
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 * @returns {any[]}
 */
function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findElements(child, predicate, acc);
		}
	}
	return acc;
}

/**
 * @param {any} node
 * @returns {string}
 */
function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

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

test('resolveActiveThumbnailScrollLeft centers active thumbnails and skips single-photo or missing strips', () => {
	assert.equal(resolveActiveThumbnailScrollLeft(null, 0, 5), null);
	assert.equal(
		resolveActiveThumbnailScrollLeft({ clientWidth: 320, scrollWidth: 320, children: [{}] }, 0, 1),
		null,
		'single-photo lightboxes must skip scrollLeft updates safely'
	);
	assert.equal(
		resolveActiveThumbnailScrollLeft(
			{ clientWidth: 320, scrollWidth: 800, children: [{}, {}] },
			5,
			2
		),
		null
	);

	/** @type {any} */
	const strip = {
		clientWidth: 340,
		scrollWidth: 1072,
		offsetLeft: 0,
		scrollLeft: 0,
		children: []
	};
	strip.children = Array.from({ length: 15 }, (_, index) => ({
		offsetParent: strip,
		offsetLeft: 4 + index * 72,
		offsetWidth: 64
	}));

	assert.equal(resolveActiveThumbnailScrollLeft(strip, 0, 15), 0);
	assert.equal(resolveActiveThumbnailScrollLeft(strip, 7, 15), 370);
	assert.equal(resolveActiveThumbnailScrollLeft(strip, 14, 15), 732);

	const nonPositionedStrip = {
		clientWidth: 300,
		scrollWidth: 900,
		offsetLeft: 24,
		children: Array.from({ length: 12 }, (_, index) => ({
			offsetParent: {},
			offsetLeft: 24 + index * 72,
			offsetWidth: 64
		}))
	};
	assert.equal(resolveActiveThumbnailScrollLeft(nonPositionedStrip, 6, 12), 314);
});

test('GroupAssetShowcase mounts native <dialog> modals inside .app-shell without portal and enforces 44px controls and 16px search', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const { default: GroupAssetShowcase } = await vite.ssrLoadModule(
		'/src/lib/components/groups/GroupAssetShowcase.svelte'
	);

	const buckets = groupGroupAssetsByBucket([
		{
			id: 'photo_1',
			title: 'Night Ride Start',
			asset_kind: 'file',
			mime_type: 'image/jpeg',
			file_url: 'https://example.org/photo-1.jpg'
		},
		{
			id: 'photo_2',
			title: 'Canal Path Rollout',
			asset_kind: 'file',
			mime_type: 'image/jpeg',
			file_url: 'https://example.org/photo-2.jpg'
		},
		{
			id: 'file_1',
			title: 'Route Waiver PDF',
			asset_kind: 'file',
			mime_type: 'application/pdf',
			file_name: 'waiver.pdf',
			file_url: 'https://example.org/waiver.pdf'
		},
		{
			id: 'link_1',
			title: 'Club Calendar',
			asset_kind: 'link',
			external_url: 'https://example.org/calendar'
		}
	]);

	mockPageHref = 'https://3fp.org/groups/tempe-bicycle-action-group';
	/** @type {any} */ (globalThis).__testGroupAssetsHref = mockPageHref;
	const closedRender = ssrRender(GroupAssetShowcase, {
		props: {
			slug: 'tempe-bicycle-action-group',
			buckets
		}
	});
	const closedDoc = parseDocument(closedRender.body);
	const closedDialogs = findElements(closedDoc, (el) => el.name === 'dialog');
	assert.equal(closedDialogs.length, 2, 'expected both native <dialog> elements to stay mounted');
	for (const dialog of closedDialogs) {
		assert.equal('open' in (dialog.attribs || {}), false, 'closed <dialog> must not render open');
		assert.equal('hidden' in (dialog.attribs || {}), false, '<dialog> must not be hidden');
		assert.doesNotMatch(dialog.attribs?.style || '', /display\s*:\s*none/i);
		assert.match(dialog.attribs?.class || '', /\bm-auto\b/);
		assert.match(dialog.attribs?.class || '', /\bopen:flex\b/);
		assert.match(dialog.attribs?.class || '', /\bborder-t-4\b/);
		assert.match(dialog.attribs?.class || '', /\bborder-primary-500\b/);
		assert.match(dialog.attribs?.class || '', /\bbackdrop:bg-surface-950\/80\b/);
	}

	const searchInputs = findElements(
		closedDoc,
		(el) => el.name === 'input' && el.attribs?.id === 'resource-search'
	);
	assert.equal(searchInputs.length, 1);
	assert.match(searchInputs[0].attribs?.class || '', /\btext-sm\b/);
	assert.match(searchInputs[0].attribs?.class || '', /\bpointer-coarse:text-base\b/);
	assert.doesNotMatch(searchInputs[0].attribs?.class || '', /(?:^|\s)text-base(?:\s|$)/);

	const viewAllControls = findElements(
		closedDoc,
		(el) =>
			(el.name === 'button' || el.name === 'a') &&
			getTextContent(el).replace(/\s+/g, ' ').trim() === 'View all'
	);
	assert.equal(viewAllControls.length, 3);
	for (const ctrl of viewAllControls) {
		assert.match(ctrl.attribs?.class || '', /\bmin-h-11\b/);
	}

	// Render with ?panel=files to verify Open page and Close modal inside the resources <dialog>
	mockPageHref = 'https://3fp.org/groups/tempe-bicycle-action-group?panel=files';
	/** @type {any} */ (globalThis).__testGroupAssetsHref = mockPageHref;
	const panelRender = ssrRender(GroupAssetShowcase, {
		props: {
			slug: 'tempe-bicycle-action-group',
			buckets
		}
	});
	const panelDoc = parseDocument(panelRender.body);
	const openPageLinks = findElements(
		panelDoc,
		(el) => el.name === 'a' && getTextContent(el).replace(/\s+/g, ' ').trim() === 'Open page'
	);
	assert.equal(openPageLinks.length, 1);
	assert.match(openPageLinks[0].attribs?.class || '', /\bmin-h-11\b/);

	const closeModalButtons = findElements(
		panelDoc,
		(el) => el.name === 'button' && el.attribs?.['aria-label'] === 'Close modal'
	);
	assert.equal(closeModalButtons.length, 1);
	assert.match(closeModalButtons[0].attribs?.class || '', /\bmin-h-11\b/);

	const showcaseSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupAssetShowcase.svelte'),
		'utf8'
	);
	assert.doesNotMatch(showcaseSource, /\bfunction\s+portal\b/);
	assert.doesNotMatch(showcaseSource, /\buse:portal\b/);
	assert.doesNotMatch(showcaseSource, /document\.body\.appendChild/);
	assert.match(showcaseSource, /\.showModal\(\)/);
	assert.match(showcaseSource, /\.close\(\)/);
	assert.match(showcaseSource, /style\.overflow\s*=\s*'hidden'/);
	assert.match(showcaseSource, /restorePanelTriggerFocus/);
	assert.match(showcaseSource, /resolveActiveThumbnailScrollLeft/);
	assert.match(showcaseSource, /\.scrollLeft\s*=/);
	assert.match(
		showcaseSource,
		/<button[^>]*class="[^"]*\bmin-h-11\b[^"]*"[^>]*>[\s\S]*?<span>Grid<\/span>/
	);
	assert.match(
		showcaseSource,
		/<button[^>]*class="[^"]*\bmin-h-11\b[^"]*"[^>]*aria-label="Close lightbox"/
	);
});

test('Group profile and shared assets routes enforce 44px touch targets, 16px search input, and lightbox thumbnail scroll sync', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const { default: GroupAssetsPage } = await vite.ssrLoadModule(
		'/src/routes/groups/[slug]/assets/+page.svelte'
	);

	const groupProfileSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/+page.svelte'),
		'utf8'
	);
	const contactAnchorMatches = groupProfileSource.match(
		/<a[\s\S]*?href=\{c\.href\}[\s\S]*?class="([^"]+)"/g
	);
	assert.equal(
		contactAnchorMatches?.length,
		2,
		'expected hero and profile social icon link blocks'
	);
	for (const anchorBlock of contactAnchorMatches ?? []) {
		assert.match(anchorBlock, /\bpointer-coarse:min-h-11\b/);
	}
	assert.match(
		groupProfileSource,
		/<button[\s\S]*?class="[^"]*\bmin-h-11\b[^"]*"[\s\S]*?\{aboutExpanded\s*\?\s*'Show less'\s*:\s*'Read more'\}/
	);
	assert.match(
		groupProfileSource,
		/<a\s+href=\{`\/ride\/\$\{event\.slug\}`\}\s+class="[^"]*\bmin-h-11\b[^"]*"\s*>\s*\{event\.title\}\s*<\/a>/
	);
	assert.match(
		groupProfileSource,
		/<FullBleedShell[\s\S]*?<GroupAssetShowcase[\s\S]*?<\/FullBleedShell>/
	);

	mockPageHref = 'https://3fp.org/groups/tempe-bicycle-action-group/assets?bucket=photos';
	/** @type {any} */ (globalThis).__testGroupAssetsHref = mockPageHref;
	const assetsBuckets = groupGroupAssetsByBucket([
		{
			id: 'photo_1',
			title: 'Tempe Town Lake Rollout',
			asset_kind: 'file',
			mime_type: 'image/jpeg',
			file_url: 'https://example.org/tempe-1.jpg'
		}
	]);
	const assetsRendered = ssrRender(GroupAssetsPage, {
		props: {
			data: {
				group: { name: 'Tempe Bicycle Action Group', slug: 'tempe-bicycle-action-group' },
				buckets: assetsBuckets,
				active_bucket: 'photos',
				can_edit: false
			}
		}
	});
	const assetsDoc = parseDocument(assetsRendered.body);
	const assetsSearchInputs = findElements(
		assetsDoc,
		(el) => el.name === 'input' && el.attribs?.type === 'search'
	);
	assert.equal(assetsSearchInputs.length, 1);
	assert.match(assetsSearchInputs[0].attribs?.class || '', /\bsearch-input\b/);
	assert.match(assetsSearchInputs[0].attribs?.class || '', /\bpointer-coarse:text-base\b/);
	const assetsDialogs = findElements(assetsDoc, (el) => el.name === 'dialog');
	assert.equal(assetsDialogs.length, 1);
	assert.equal('open' in (assetsDialogs[0].attribs || {}), false);

	const assetsPageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/assets/+page.svelte'),
		'utf8'
	);
	assert.match(assetsPageSource, /\.search-input\s*\{[\s\S]*?font-size:\s*0\.9375rem;/);
	assert.match(
		assetsPageSource,
		/@media\s*\(pointer:\s*coarse\)\s*\{\s*\.search-input\s*\{\s*font-size:\s*max\(16px,\s*1rem\);/
	);
	assert.doesNotMatch(assetsPageSource, /width:\s*2\.5rem/);
	assert.doesNotMatch(assetsPageSource, /height:\s*2\.5rem/);
	assert.match(
		assetsPageSource,
		/\.lightbox-close\s*\{[\s\S]*?width:\s*2\.75rem;[\s\S]*?height:\s*2\.75rem;/
	);
	assert.match(
		assetsPageSource,
		/@media\s*\(max-width:\s*640px\)\s*\{\s*\.lightbox-nav\s*\{[\s\S]*?width:\s*2\.75rem;[\s\S]*?height:\s*2\.75rem;/
	);
	assert.match(assetsPageSource, /resolveActiveThumbnailScrollLeft/);
	assert.match(assetsPageSource, /\.scrollLeft\s*=/);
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
