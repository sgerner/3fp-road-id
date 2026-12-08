import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { createServer as createViteServer } from 'vite';
import { resolveGroupsLayoutContext } from '#lib/groups/groupContext.js';
import { focusScrollTarget } from '#lib/client/focusTarget.js';
import {
	buildGroupNewsArchiveHref,
	estimateReadTime,
	formatDate,
	resolveArchiveReadMinutes
} from '#lib/groups/groupNewsArchiveView.js';
import { isTbagLegacyUrl } from '#lib/microsites/tempeBicycleActionGroup.js';
import { loadGroupNewsArchive, parseGroupNewsArchiveSearchParams } from './groupNewsArchive.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-archive-view-test-'));
	const virtualModules = {
		'$app/navigation': `
			export async function goto() {}
		`,
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/news')
			};
		`,
		'$app/env/private': `
			export const SUPABASE_SERVICE_ROLE_KEY = '';
			export const SUPABASE_URL = '';
		`,
		'$app/env/public': `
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
				name: 'archive-test-virtual-modules',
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
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

async function loadCompiledServerComponent(relativePath) {
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	const code = compiled.js.code.replaceAll(
		"'svelte/internal/server'",
		JSON.stringify(svelteServerUrl)
	);
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	const mod = await import(dataUrl);
	return mod.default;
}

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

function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

/** @param {{ totalCount?: number, openPostRow?: Record<string, any> | null, groupPublished?: boolean }} [options] */
function createArchiveSupabaseStub({
	totalCount = 645,
	openPostRow = null,
	groupPublished = true
} = {}) {
	/** @type {{ table: string, operations: Record<string, any>[] }[]} */
	const queries = [];
	return {
		queries,
		from(table) {
			/** @type {{ table: string, operations: Record<string, any>[] }} */
			const record = { table, operations: [] };
			queries.push(record);
			return {
				select(columns, options) {
					record.operations.push({ method: 'select', columns, ...(options ? { options } : {}) });
					return this;
				},
				eq(column, value) {
					record.operations.push({ method: 'eq', column, value });
					return this;
				},
				not(column, operator, value) {
					record.operations.push({ method: 'not', column, operator, value });
					return this;
				},
				in(column, values) {
					record.operations.push({ method: 'in', column, values });
					return this;
				},
				order(column, options) {
					record.operations.push({ method: 'order', column, options });
					return this;
				},
				range(from, to) {
					record.operations.push({ method: 'range', from, to });
					return this;
				},
				or(filters) {
					record.operations.push({ method: 'or', filters });
					return this;
				},
				maybeSingle() {
					record.operations.push({ method: 'maybeSingle' });
					if (table === 'groups') {
						return Promise.resolve({
							data: groupPublished ? { id: 'group_tbag', is_published: true } : null,
							error: null
						});
					}
					if (table === 'group_news_posts') {
						return Promise.resolve({ data: openPostRow, error: null });
					}
					return Promise.resolve({ data: null, error: null });
				},
				then(resolve, reject) {
					if (table === 'public_profiles') {
						return Promise.resolve({
							data: [{ user_id: 'user_1', full_name: 'Tempe Organizer', avatar_url: null }],
							error: null
						}).then(resolve, reject);
					}
					const rangeOp = record.operations.find((op) => op.method === 'range');
					const start = rangeOp?.from ?? 0;
					const end = Math.min((rangeOp?.to ?? 23) + 1, totalCount);
					const data = [];
					for (let idx = start; idx < end; idx += 1) {
						data.push({
							id: `post_${idx + 1}`,
							group_id: 'group_tbag',
							created_by_user_id: 'user_1',
							updated_by_user_id: 'user_1',
							title: `Archive Update ${idx + 1}`,
							slug: `archive-update-${idx + 1}`,
							summary: idx % 2 === 0 ? `Summary for update ${idx + 1}` : null,
							published_at: '2026-09-01T12:00:00Z',
							created_at: '2026-09-01T12:00:00Z',
							updated_at: '2026-09-01T12:00:00Z',
							source_url: null,
							source_name: null,
							source_published_at: null,
							cover_image_url: null
						});
					}
					return Promise.resolve({ data, count: totalCount, error: null }).then(resolve, reject);
				}
			};
		}
	};
}

test('parseGroupNewsArchiveSearchParams normalizes page, q, and open across URL and URLSearchParams inputs', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const groupNewsModule = await vite.ssrLoadModule('/src/lib/server/groupNews.js');
	assert.equal(
		typeof groupNewsModule.parseGroupNewsArchiveSearchParams,
		'function',
		'expected #lib/server/groupNews to re-export parseGroupNewsArchiveSearchParams'
	);
	assert.equal(
		typeof groupNewsModule.loadGroupNewsArchive,
		'function',
		'expected #lib/server/groupNews to re-export loadGroupNewsArchive'
	);

	assert.deepEqual(parseGroupNewsArchiveSearchParams(undefined), {
		page: 1,
		search: '',
		openSlug: ''
	});

	assert.deepEqual(
		parseGroupNewsArchiveSearchParams(
			new URL('https://3fp.org/groups/tbag/news?page=0&q=bike+valet&open=%20spring-ride%20')
		),
		{
			page: 1,
			search: 'bike valet',
			openSlug: 'spring-ride'
		}
	);

	assert.deepEqual(
		parseGroupNewsArchiveSearchParams(new URLSearchParams('page=-7&q=detour&open=rio-salado')),
		{
			page: 1,
			search: 'detour',
			openSlug: 'rio-salado'
		}
	);

	assert.deepEqual(parseGroupNewsArchiveSearchParams('?page=4&q=&open=%20%20'), {
		page: 4,
		search: '',
		openSlug: ''
	});
});

test('loadGroupNewsArchive caps summaries at 24 without rendering markdown for collapsed cards and clamps out-of-bounds pages', async () => {
	const client = createArchiveSupabaseStub({ totalCount: 645 });
	const pageOne = await loadGroupNewsArchive(client, 'group_tbag', {
		isPublic: true,
		page: 1,
		pageSize: 24
	});

	assert.equal(pageOne.posts.length, 24);
	assert.equal(pageOne.totalCount, 645);
	assert.equal(pageOne.page, 1);
	assert.equal(pageOne.pageSize, 24);
	assert.equal(pageOne.openPost, null);
	for (const summary of pageOne.posts) {
		assert.equal('bodyHtml' in summary, false);
		assert.equal('body_markdown' in summary, false);
		assert.ok(summary.preview_text.length > 0);
	}

	const clamped = await loadGroupNewsArchive(client, 'group_tbag', {
		isPublic: true,
		page: 99,
		pageSize: 24
	});
	assert.equal(clamped.page, 27);
	assert.equal(clamped.posts.length, 21);
	assert.equal(clamped.posts[0].slug, 'archive-update-625');
});

test('loadGroupNewsArchive renders sanitized HTML on demand for off-page openSlug posts', async () => {
	const client = createArchiveSupabaseStub({
		totalCount: 645,
		openPostRow: {
			id: 'post_500',
			group_id: 'group_tbag',
			created_by_user_id: 'user_1',
			updated_by_user_id: 'user_1',
			title: '2019 Rio Salado Path Detour',
			slug: '2019-rio-salado-path-detour',
			summary: 'Bridge work detour details.',
			body_markdown:
				'Detour map for **Rio Salado** riders.<script>alert("xss")</script>\n\nSee [TBAG Bylaws](https://www.biketempe.org/bylaws/).',
			published_at: '2019-04-10T12:00:00Z',
			created_at: '2019-04-10T12:00:00Z',
			updated_at: '2019-04-10T12:00:00Z',
			source_url: 'https://www.biketempe.org/2019/04/rio-salado-detour/',
			source_name: 'Tempe Bicycle Action Group',
			source_published_at: '2019-04-10T12:00:00Z',
			cover_image_url: 'https://www.biketempe.org/wp-content/uploads/legacy.jpg',
			is_private: false
		}
	});

	const archive = await loadGroupNewsArchive(client, 'group_tbag', {
		isPublic: true,
		page: 1,
		pageSize: 24,
		openSlug: '2019-rio-salado-path-detour'
	});

	assert.equal(archive.posts.length, 24);
	assert.ok(archive.openPost);
	assert.equal(archive.openPost.slug, '2019-rio-salado-path-detour');
	assert.equal(archive.openPost.cover_image_url, null);
	assert.equal('body_markdown' in archive.openPost, false);
	assert.match(archive.openPost.bodyHtml, /<strong>Rio Salado<\/strong>/);
	assert.doesNotMatch(archive.openPost.bodyHtml, /<script>/i);
	assert.equal(archive.openPost.authorProfile?.full_name, 'Tempe Organizer');
});

test('loadMicrositeNewsArchive supports unpublished microsites, defaults clampPage to false, and hydrates openSlug once when clampPage is true', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { loadMicrositeNewsArchive } = await vite.ssrLoadModule('/src/lib/server/groupSites.js');
	const openPostRow = {
		id: 'post_12',
		group_id: 'group_unpublished',
		created_by_user_id: 'user_1',
		updated_by_user_id: 'user_1',
		title: 'Unpublished Microsite Preview Update',
		slug: 'unpublished-microsite-preview-update',
		summary: 'Published update on a draft microsite.',
		body_markdown: `${'word '.repeat(210)}**Preview** body.`,
		published_at: '2026-08-20T12:00:00Z',
		created_at: '2026-08-20T12:00:00Z',
		updated_at: '2026-08-20T12:00:00Z',
		source_url: null,
		source_name: null,
		source_published_at: null,
		cover_image_url: null,
		is_private: false
	};

	const directClient = createArchiveSupabaseStub({
		totalCount: 50,
		openPostRow,
		groupPublished: false
	});
	const directArchive = await loadMicrositeNewsArchive('group_unpublished', {
		page: 9,
		pageSize: 24,
		openSlug: 'unpublished-microsite-preview-update',
		supabaseClient: directClient
	});
	assert.equal(directArchive.page, 9);
	assert.equal(directArchive.posts.length, 0);
	assert.equal(directArchive.totalCount, 50);
	assert.equal(directArchive.openPost?.slug, 'unpublished-microsite-preview-update');
	assert.equal(
		directClient.queries.some((q) => q.table === 'groups'),
		false,
		'loadMicrositeNewsArchive must keep isPublic: false so unpublished microsites load updates'
	);

	const clampedClient = createArchiveSupabaseStub({
		totalCount: 50,
		openPostRow,
		groupPublished: false
	});
	const clampedArchive = await loadMicrositeNewsArchive('group_unpublished', {
		clampPage: true,
		page: 9,
		pageSize: 24,
		openSlug: 'unpublished-microsite-preview-update',
		supabaseClient: clampedClient
	});
	assert.equal(clampedArchive.page, 3);
	assert.equal(clampedArchive.posts.length, 2);
	assert.ok(clampedArchive.openPost);
	assert.equal(clampedArchive.openPost.slug, 'unpublished-microsite-preview-update');
	assert.ok(clampedArchive.openPost.body_markdown?.includes('**Preview** body.'));

	const openSlugQueries = clampedClient.queries.filter(
		(q) => q.table === 'group_news_posts' && q.operations.some((op) => op.method === 'maybeSingle')
	);
	const profileQueries = clampedClient.queries.filter((q) => q.table === 'public_profiles');
	assert.equal(
		openSlugQueries.length,
		1,
		'openSlug post should be fetched once even when requestedPage exceeds totalPages'
	);
	assert.equal(
		profileQueries.length,
		1,
		'openSlug profiles should be fetched once even when requestedPage exceeds totalPages'
	);
});

test('groupNewsArchiveView helpers format baseHref query URLs, dates, and read-minute modes', () => {
	assert.equal(
		buildGroupNewsArchiveHref('/groups/tempe-bicycle-action-group/news'),
		'/groups/tempe-bicycle-action-group/news'
	);
	assert.equal(
		buildGroupNewsArchiveHref('/groups/tempe-bicycle-action-group/news', {
			search: 'bike valet',
			page: 1
		}),
		'/groups/tempe-bicycle-action-group/news?q=bike+valet'
	);
	assert.equal(
		buildGroupNewsArchiveHref('/groups/tempe-bicycle-action-group/news', {
			search: 'bike valet',
			page: 3,
			openSlug: 'fall-valet'
		}),
		'/groups/tempe-bicycle-action-group/news?q=bike+valet&page=3&open=fall-valet'
	);
	assert.equal(buildGroupNewsArchiveHref('?'), '?');
	assert.equal(buildGroupNewsArchiveHref('?', { search: 'detour', page: 1 }), '?q=detour');
	assert.equal(
		buildGroupNewsArchiveHref('?', { search: 'detour', page: 2, openSlug: 'canal-bridge' }),
		'?q=detour&page=2&open=canal-bridge'
	);

	assert.equal(formatDate(null), 'Recently');
	assert.equal(formatDate('not-a-date'), 'Recently');
	assert.match(formatDate('2026-09-15T12:00:00Z'), /2026/);

	const twoHundredTenWords = Array.from({ length: 210 }, () => 'pedal').join(' ');
	assert.equal(estimateReadTime(''), 1);
	assert.equal(estimateReadTime(twoHundredTenWords), 2);
	assert.equal(
		resolveArchiveReadMinutes(
			{ estimatedReadMinutes: 5, body_markdown: twoHundredTenWords },
			{ preferServerReadMinutes: true }
		),
		5
	);
	assert.equal(
		resolveArchiveReadMinutes(
			{ estimatedReadMinutes: 5, body_markdown: twoHundredTenWords },
			{ preferServerReadMinutes: false }
		),
		2
	);
	assert.equal(
		resolveArchiveReadMinutes({ title: 'No read aid' }, { preferServerReadMinutes: true }),
		null
	);
});

test('GroupNewsArchiveView SSR renders route-equivalent group and microsite variants without overriding aria-labels or rounded group cards', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const { default: GroupNewsArchiveView } = await vite.ssrLoadModule(
		'/src/lib/components/groups/GroupNewsArchiveView.svelte'
	);

	const twoHundredTenWords = Array.from({ length: 210 }, () => 'spoke').join(' ');
	const samplePosts = [
		{
			id: 'post_1',
			slug: 'rio-salado-detour',
			title: 'Rio Salado Path Detour',
			preview_text: 'Detour map posted at https://tempe.example.org/detour.',
			published_at: '2026-09-10T12:00:00Z',
			source_url: 'https://www.biketempe.org/2026/09/rio-salado-detour/'
		},
		{
			id: 'post_2',
			slug: 'mill-avenue-ride',
			title: 'Mill Avenue Social Ride',
			preview_text: 'Meet Friday evening at 6:30 PM.',
			published_at: '2026-09-05T12:00:00Z',
			source_url: 'https://www.tempe.gov/bikeways'
		}
	];
	const openLegacyDetail = {
		...samplePosts[0],
		source_name: 'Tempe Bicycle Action Group',
		source_published_at: '2026-09-09T12:00:00Z',
		estimatedReadMinutes: 4,
		body_markdown: twoHundredTenWords,
		bodyHtml: '<p>Detour details for <strong>Rio Salado</strong> commuters.</p>'
	};

	const groupRendered = ssrRender(GroupNewsArchiveView, {
		props: {
			variant: 'group',
			posts: samplePosts,
			openPost: openLegacyDetail,
			initialOpenSlug: 'rio-salado-detour',
			page: 2,
			pageSize: 2,
			totalCount: 6,
			search: 'detour',
			baseHref: '/groups/tempe-bicycle-action-group/news',
			publisherName: 'Tempe Bicycle Action Group',
			preferServerReadMinutes: true,
			allowSourceLink: (url) => !isTbagLegacyUrl(url),
			showEmptySearchReset: true
		}
	});
	assert.doesNotMatch(groupRendered.body, /\brounded-/);
	assert.match(groupRendered.body, /4 min read/);
	assert.doesNotMatch(groupRendered.body, /View source/);
	assert.match(
		groupRendered.body,
		/href="\/groups\/tempe-bicycle-action-group\/news\?q=detour&amp;page=2"/
	);
	assert.match(
		groupRendered.body,
		/href="\/groups\/tempe-bicycle-action-group\/news\?q=detour&amp;page=3"/
	);

	const groupDoc = parseDocument(groupRendered.body);
	const groupArticles = findElements(groupDoc, (el) => el.name === 'article');
	assert.deepEqual(
		groupArticles.map((el) => el.attribs?.id),
		['post-post_1', 'post-post_2']
	);
	const groupAllIds = findElements(groupDoc, (el) => Boolean(el.attribs?.id)).map(
		(el) => el.attribs.id
	);
	assert.equal(
		new Set(groupAllIds).size,
		groupAllIds.length,
		'expected unique DOM IDs in group SSR'
	);
	assert.ok(groupAllIds.includes('news-post-body-post_1'));
	const groupArticle1Links = findElements(groupArticles[0], (el) => el.name === 'a');
	assert.equal(groupArticle1Links.length, 2);
	for (const link of groupArticle1Links) {
		assert.equal(link.attribs?.['aria-controls'], 'news-post-body-post_1');
		assert.equal(link.attribs?.['data-sveltekit-reset'], 'false');
	}
	const groupArticle2Links = findElements(groupArticles[1], (el) => el.name === 'a');
	assert.equal(groupArticle2Links.length, 2);
	for (const link of groupArticle2Links) {
		assert.equal(link.attribs?.['aria-controls'], undefined);
		assert.equal(link.attribs?.['data-sveltekit-reset'], 'false');
	}
	const groupPaginationNav = findElements(
		groupDoc,
		(el) => el.name === 'nav' && el.attribs?.['aria-label'] === 'Updates archive pages'
	)[0];
	assert.ok(groupPaginationNav);
	const groupPaginationLinks = findElements(groupPaginationNav, (el) => el.name === 'a');
	assert.ok(groupPaginationLinks.length >= 4);
	for (const link of groupPaginationLinks) {
		assert.equal(link.attribs?.['data-sveltekit-reset'], 'false');
	}
	const groupControlsWithAriaLabel = findElements(
		groupDoc,
		(el) => (el.name === 'a' || el.name === 'button') && Boolean(el.attribs?.['aria-label'])
	);
	assert.equal(groupControlsWithAriaLabel.length, 0);

	// External non-TBAG source URL renders View source in group variant
	const groupWithExternalSource = ssrRender(GroupNewsArchiveView, {
		props: {
			variant: 'group',
			posts: samplePosts,
			openPost: {
				...openLegacyDetail,
				id: 'post_2',
				slug: 'mill-avenue-ride',
				source_url: 'https://www.tempe.gov/bikeways'
			},
			initialOpenSlug: 'mill-avenue-ride',
			page: 1,
			pageSize: 24,
			totalCount: 2,
			search: '',
			baseHref: '/groups/tempe-bicycle-action-group/news',
			publisherName: 'Tempe Bicycle Action Group',
			preferServerReadMinutes: true,
			allowSourceLink: (url) => !isTbagLegacyUrl(url),
			showEmptySearchReset: true
		}
	});
	assert.match(groupWithExternalSource.body, /View source/);

	// Empty search reset on group variant
	const groupEmptySearch = ssrRender(GroupNewsArchiveView, {
		props: {
			variant: 'group',
			posts: [],
			openPost: null,
			initialOpenSlug: '',
			page: 1,
			pageSize: 24,
			totalCount: 0,
			search: 'nonexistent',
			baseHref: '/groups/tempe-bicycle-action-group/news',
			publisherName: 'Tempe Bicycle Action Group',
			preferServerReadMinutes: true,
			allowSourceLink: true,
			showEmptySearchReset: true
		}
	});
	assert.match(groupEmptySearch.body, /Clear search/);
	assert.match(groupEmptySearch.body, /href="\/groups\/tempe-bicycle-action-group\/news"/);

	// Microsite variant uses client estimateReadTime, '?' baseHref, section root, and showEmptySearchReset=false
	const micrositeRendered = ssrRender(GroupNewsArchiveView, {
		props: {
			variant: 'microsite',
			posts: samplePosts,
			openPost: {
				...openLegacyDetail,
				source_url: 'https://www.tempe.gov/bikeways'
			},
			initialOpenSlug: 'rio-salado-detour',
			page: 2,
			pageSize: 2,
			totalCount: 6,
			search: 'detour',
			baseHref: '?',
			publisherName: 'Tempe Bicycle Action Group',
			preferServerReadMinutes: false,
			allowSourceLink: true,
			showEmptySearchReset: false
		}
	});
	assert.match(micrositeRendered.body, /<section class="mx-auto max-w-7xl/);
	assert.match(micrositeRendered.body, /rounded-full/);
	assert.match(micrositeRendered.body, /2 min read/);
	assert.match(micrositeRendered.body, /View original/);
	assert.match(micrositeRendered.body, /href="\?q=detour"/);
	assert.match(micrositeRendered.body, /href="\?q=detour&amp;page=3"/);

	const micrositeDoc = parseDocument(micrositeRendered.body);
	const micrositeTopLevelElements = findElements(micrositeDoc, (el) => el.parent === micrositeDoc);
	assert.equal(micrositeTopLevelElements.length, 1);
	assert.equal(micrositeTopLevelElements[0].name, 'section');
	const micrositeArticles = findElements(micrositeDoc, (el) => el.name === 'article');
	assert.deepEqual(
		micrositeArticles.map((el) => el.attribs?.id),
		['post-post_1', 'post-post_2']
	);
	const micrositeAllIds = findElements(micrositeDoc, (el) => Boolean(el.attribs?.id)).map(
		(el) => el.attribs.id
	);
	assert.equal(
		new Set(micrositeAllIds).size,
		micrositeAllIds.length,
		'expected unique DOM IDs in microsite SSR'
	);
	assert.ok(micrositeAllIds.includes('microsite-post-body-post_1'));
	const micrositeToggleButtons = findElements(micrositeDoc, (el) => el.name === 'button');
	assert.equal(micrositeToggleButtons[0]?.attribs?.['aria-controls'], 'microsite-post-body-post_1');
	assert.equal(micrositeToggleButtons[1]?.attribs?.['aria-controls'], undefined);
	for (const btn of micrositeToggleButtons) {
		assert.equal(btn.attribs?.disabled, undefined);
		assert.equal(btn.attribs?.['aria-disabled'], 'false');
	}
	const micrositePaginationNav = findElements(
		micrositeDoc,
		(el) => el.name === 'nav' && el.attribs?.['aria-label'] === 'Updates archive pages'
	)[0];
	assert.ok(micrositePaginationNav);
	const micrositePaginationLinks = findElements(micrositePaginationNav, (el) => el.name === 'a');
	assert.equal(micrositePaginationLinks.length, 2);
	for (const link of micrositePaginationLinks) {
		assert.equal(link.attribs?.['data-sveltekit-reset'], 'false');
	}
	const micrositeControlsWithAriaLabel = findElements(
		micrositeDoc,
		(el) => (el.name === 'a' || el.name === 'button') && Boolean(el.attribs?.['aria-label'])
	);
	assert.equal(micrositeControlsWithAriaLabel.length, 0);

	const micrositeEmptySearch = ssrRender(GroupNewsArchiveView, {
		props: {
			variant: 'microsite',
			posts: [],
			openPost: null,
			initialOpenSlug: '',
			page: 1,
			pageSize: 24,
			totalCount: 0,
			search: 'nonexistent',
			baseHref: '?',
			publisherName: 'Tempe Bicycle Action Group',
			preferServerReadMinutes: false,
			allowSourceLink: false,
			showEmptySearchReset: false
		}
	});
	assert.match(micrositeEmptySearch.body, /No updates yet/);
	assert.doesNotMatch(micrositeEmptySearch.body, /Clear search/);
});

test('SecondarySectionNav renders active group links with 44px minimum target sizing', async () => {
	const SecondarySectionNav = await loadCompiledServerComponent(
		'src/lib/components/ui/SecondarySectionNav.svelte'
	);

	const { body } = render(SecondarySectionNav, {
		props: {
			title: 'Groups',
			ariaLabel: 'Groups secondary navigation',
			pathname: '/groups/tempe-bicycle-action-group/news',
			sections: [
				{
					label: '',
					items: [
						{ label: 'Browse Groups', href: '/groups' },
						{ label: 'Add Group', href: '/groups/new', tone: 'secondary' },
						{
							label: 'Tempe Bicycle Action Group',
							href: '/groups/tempe-bicycle-action-group'
						},
						{
							label: 'Updates',
							href: '/groups/tempe-bicycle-action-group/news',
							match: 'prefix'
						},
						{
							label: 'Volunteer Opportunities',
							href: '/volunteer/groups/tempe-bicycle-action-group',
							tone: 'tertiary'
						},
						{
							label: 'Manage Group',
							href: '/groups/tempe-bicycle-action-group/manage',
							tone: 'secondary',
							match: 'prefix'
						}
					]
				}
			]
		}
	});

	const doc = parseDocument(body);
	const links = findElements(doc, (el) => el.name === 'a');
	assert.equal(links.length, 6);
	for (const link of links) {
		assert.match(link.attribs.class, /\bmin-h-11\b/);
		assert.match(link.attribs.class, /\bmin-w-11\b/);
	}
	const activeLinks = links.filter((link) => link.attribs['aria-current'] === 'page');
	assert.equal(activeLinks.length, 1);
	assert.equal(activeLinks[0].attribs.href, '/groups/tempe-bicycle-action-group/news');
	assert.equal(getTextContent(activeLinks[0]).trim(), 'Updates');
});

test('SecondarySectionNav renders disabled items with role="link", aria-disabled="true", and dashed border-surface-500 styling', async () => {
	const SecondarySectionNav = await loadCompiledServerComponent(
		'src/lib/components/ui/SecondarySectionNav.svelte'
	);

	const { body } = render(SecondarySectionNav, {
		props: {
			title: 'Merch Stand',
			ariaLabel: 'Merch secondary navigation',
			pathname: '/merch/checkout',
			sections: [
				{
					label: '',
					items: [
						{ label: 'Store', href: '/merch', disabled: false },
						{
							label: 'Checkout',
							href: '/merch/checkout',
							disabled: true,
							disabledTitle: 'Add an item to your cart to check out'
						},
						{ label: 'Order History', href: '/merch/orders', disabled: false }
					]
				}
			]
		}
	});

	const doc = parseDocument(body);
	const links = findElements(doc, (el) => el.name === 'a');
	assert.equal(links.length, 2);
	assert.deepEqual(
		links.map((link) => link.attribs.href),
		['/merch', '/merch/orders']
	);

	const disabledItems = findElements(doc, (el) => el.name === 'span' && el.attribs.role === 'link');
	assert.equal(disabledItems.length, 1);
	assert.equal(disabledItems[0].attribs['aria-disabled'], 'true');
	assert.equal(disabledItems[0].attribs['aria-current'], undefined);
	assert.equal(disabledItems[0].attribs.title, 'Add an item to your cart to check out');
	assert.match(disabledItems[0].attribs.class, /\bborder-surface-500\b/);
	assert.match(disabledItems[0].attribs.class, /\bborder-dashed\b/);
	assert.match(disabledItems[0].attribs.class, /\bmin-h-11\b/);
	assert.match(disabledItems[0].attribs.class, /\bmin-w-11\b/);
	assert.equal(getTextContent(disabledItems[0]).trim(), 'Checkout');
});

test('Group layout, profile sticky bar, and news archive templates enforce mobile navigation and touch target guardrails', () => {
	const groupsLayoutSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/+layout.svelte'),
		'utf8'
	);
	assert.match(groupsLayoutSource, /resolveGroupsLayoutContext\(/);
	assert.match(groupsLayoutSource, /pageData:\s*page\.data/);
	assert.match(groupsLayoutSource, /groupContext\.groupNewsHref/);
	assert.match(groupsLayoutSource, /groupContext\.volunteerGroupHref/);
	assert.match(groupsLayoutSource, /groupContext\.manageGroupHref/);

	const zeroEventsGroupNavContext = resolveGroupsLayoutContext({
		layoutData: { groupsNavOwnedGroups: [], groupsNavHasUpcomingVolunteerEvents: false },
		pageData: {
			group: {
				id: 'group_tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			can_edit: true
		},
		pathname: '/groups/tempe-bicycle-action-group/news'
	});
	assert.equal(zeroEventsGroupNavContext.volunteerGroupHref, '');
	assert.equal(zeroEventsGroupNavContext.hasUpcomingVolunteerEvents, false);

	const derivedGroupNavContext = resolveGroupsLayoutContext({
		layoutData: {
			groupsNavOwnedGroups: [],
			groupsNavVolunteerSlug: 'tempe-bicycle-action-group',
			groupsNavHasUpcomingVolunteerEvents: true
		},
		pageData: {
			group: {
				id: 'group_tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			can_edit: true
		},
		pathname: '/groups/tempe-bicycle-action-group/news'
	});
	assert.equal(derivedGroupNavContext.groupProfileHref, '/groups/tempe-bicycle-action-group');
	assert.equal(derivedGroupNavContext.groupNewsHref, '/groups/tempe-bicycle-action-group/news');
	assert.equal(
		derivedGroupNavContext.volunteerGroupHref,
		'/volunteer/groups/tempe-bicycle-action-group'
	);
	assert.equal(derivedGroupNavContext.manageGroupHref, '/groups/tempe-bicycle-action-group/manage');
	assert.equal(derivedGroupNavContext.currentGroupCanEdit, true);

	const groupsLayoutServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/+layout.server.js'),
		'utf8'
	);
	assert.match(groupsLayoutServerSource, /resolveVerifiedSession\(cookies\)/);
	assert.match(groupsLayoutServerSource, /loadOwnedGroups\(fetch,\s*userId\)/);

	const groupProfileSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(groupProfileSource, /<FullBleedShell class="text-surface-50">/);
	assert.doesNotMatch(
		groupProfileSource,
		/class="text-surface-50 -m-4 flex flex-col overflow-hidden"/
	);
	assert.match(groupProfileSource, /sticky top-\[var\(--app-header-height\)\] z-40/);

	const groupNewsSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/news/+page.svelte'),
		'utf8'
	);
	const archiveViewSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupNewsArchiveView.svelte'),
		'utf8'
	);
	assert.match(groupNewsSource, /buildCanonicalUrl\(page\.url,\s*\['open',\s*'q'\]\)/);
	assert.match(groupNewsSource, /<GroupNewsArchiveView[\s\S]*?variant="group"/);
	assert.doesNotMatch(groupNewsSource, /opacity:\s*0/);
	assert.doesNotMatch(groupNewsSource, /rounded-full/);

	const groupVariantMarkup = archiveViewSource.slice(
		archiveViewSource.indexOf('{:else if visiblePosts.length}'),
		archiveViewSource.indexOf('<style>')
	);
	assert.match(
		archiveViewSource,
		/<AutoLinkText[\s\S]*?text=\{post\.preview_text\}[\s\S]*?plainText/
	);
	assert.match(archiveViewSource, /aria-expanded=\{open\}/);
	assert.match(
		archiveViewSource,
		/import\s*\{\s*focusScrollTarget\s*\}\s*from\s*'#lib\/client\/focusTarget\.js'/
	);
	assert.match(
		archiveViewSource,
		/\$effect\(\(\)\s*=>[\s\S]*?tick\(\)\.then\([\s\S]*?focusScrollTarget\(/
	);
	assert.match(archiveViewSource, /microsite-post-body-\$\{post\.id\}/);
	assert.match(archiveViewSource, /data-sveltekit-reset="false"/);
	assert.doesNotMatch(archiveViewSource, /data-sveltekit-keepfocus/);
	assert.doesNotMatch(archiveViewSource, /data-sveltekit-noscroll/);
	assert.doesNotMatch(archiveViewSource, /replaceState:\s*true/);
	assert.doesNotMatch(archiveViewSource, /opacity:\s*0/);
	assert.doesNotMatch(groupVariantMarkup, /rounded-full/);
	assert.match(archiveViewSource, /prefers-reduced-motion:\s*reduce/);
});

test('focusScrollTarget scrolls and focuses #post-${post.id} clear of .app-header and .microsite-nav-shell and skips missing openPost targets', () => {
	for (const [barClass, barHeight] of /** @type {const} */ ([
		['app-header', 72],
		['microsite-nav-shell', 64]
	])) {
		/** @type {Record<string, string>} */
		const attrs = { id: 'post-post_42' };
		/** @type {any[]} */
		const focusCalls = [];
		/** @type {any[]} */
		const scrollCalls = [];

		const stickyBar = {
			tagName: 'HEADER',
			className: barClass,
			contains: () => false,
			compareDocumentPosition: () => 4,
			getBoundingClientRect: () => ({ top: 0, height: barHeight })
		};
		const articleTarget = {
			tagName: 'ARTICLE',
			id: 'post-post_42',
			style: { scrollMarginTop: '' },
			hasAttribute: (/** @type {string} */ name) => name in attrs,
			getAttribute: (/** @type {string} */ name) => attrs[name] ?? null,
			setAttribute: (/** @type {string} */ name, /** @type {string} */ value) => {
				attrs[name] = value;
			},
			focus: (/** @type {any} */ opts) => {
				focusCalls.push(opts);
			},
			scrollIntoView: (/** @type {any} */ opts) => {
				scrollCalls.push(opts);
			}
		};
		const doc = {
			getElementById: (/** @type {string} */ id) => (id === 'post-post_42' ? articleTarget : null),
			querySelectorAll: () => [stickyBar]
		};
		const win = {
			innerHeight: 667,
			matchMedia: () => ({ matches: true }),
			getComputedStyle: (/** @type {any} */ el) =>
				el === stickyBar
					? { display: 'block', visibility: 'visible', position: 'sticky', top: '0px' }
					: { scrollMarginTop: el?.style?.scrollMarginTop || '0px' }
		};

		const focused = focusScrollTarget('#post-post_42', { doc, win });
		assert.equal(focused, articleTarget);
		assert.equal(attrs.tabindex, '-1');
		assert.deepEqual(focusCalls, [{ preventScroll: true }]);
		assert.equal(articleTarget.style.scrollMarginTop, `${barHeight + 12}px`);
		assert.deepEqual(scrollCalls, [{ behavior: 'instant', block: 'start' }]);
		assert.equal(focusScrollTarget('#post-missing', { doc, win }), null);
	}
});

test('loadGroupNewsArchive strips retired *.supabase.co cover_image_url while preserving valid supabase.3fp.org and third-party URLs', async () => {
	const retiredCover = 'https://oldproj.supabase.co/storage/v1/object/public/group-media/post.jpg';
	const valid3fpCover = 'https://supabase.3fp.org/storage/v1/object/public/group-media/post.jpg';
	const thirdPartyCover = 'https://cdn.example.org/news/post.jpg';

	for (const [inputUrl, expectedUrl] of [
		[retiredCover, null],
		[valid3fpCover, valid3fpCover],
		[thirdPartyCover, thirdPartyCover]
	]) {
		const client = createArchiveSupabaseStub({
			totalCount: 1,
			openPostRow: {
				id: 'post_cover_check',
				group_id: 'group_tbag',
				created_by_user_id: 'user_1',
				updated_by_user_id: 'user_1',
				title: 'Cover Check Update',
				slug: 'cover-check-update',
				summary: 'Checking cover sanitization.',
				body_markdown: 'Body copy.',
				published_at: '2026-09-10T12:00:00Z',
				created_at: '2026-09-10T12:00:00Z',
				updated_at: '2026-09-10T12:00:00Z',
				source_url: null,
				source_name: null,
				source_published_at: null,
				cover_image_url: inputUrl,
				is_private: false
			}
		});
		const archive = await loadGroupNewsArchive(client, 'group_tbag', {
			isPublic: false,
			page: 1,
			pageSize: 24,
			openSlug: 'cover-check-update'
		});
		assert.ok(archive.openPost);
		assert.equal(archive.openPost.cover_image_url, expectedUrl);
	}
});

test('GroupNewsArchiveView and groups/[slug]/news/+page.svelte omit retired covers and fall back seoImage to logo_url', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const { default: GroupNewsArchiveView } = await vite.ssrLoadModule(
		'/src/lib/components/groups/GroupNewsArchiveView.svelte'
	);
	const { default: GroupNewsPage } = await vite.ssrLoadModule(
		'/src/routes/groups/[slug]/news/+page.svelte'
	);

	const retiredCover = 'https://oldproj.supabase.co/storage/v1/object/public/group-media/cover.jpg';
	const validLogo = 'https://cdn.example.org/tbag-logo.png';
	const valid3fpCover = 'https://supabase.3fp.org/storage/v1/object/public/group-media/banner.jpg';
	const basePost = {
		id: 'post_1',
		slug: 'mill-avenue-update',
		title: 'Mill Avenue Update',
		preview_text: 'Latest route update.',
		published_at: '2026-09-10T12:00:00Z',
		bodyHtml: '<p>Update body</p>'
	};

	// GroupNewsArchiveView omits cover <img> for retired *.supabase.co URLs in both variants
	for (const variant of /** @type {const} */ (['group', 'microsite'])) {
		const retiredRendered = ssrRender(GroupNewsArchiveView, {
			props: {
				variant,
				posts: [basePost],
				openPost: { ...basePost, cover_image_url: retiredCover },
				initialOpenSlug: 'mill-avenue-update',
				page: 1,
				pageSize: 24,
				totalCount: 1,
				search: '',
				baseHref: variant === 'microsite' ? '?' : '/groups/tempe-bicycle-action-group/news',
				publisherName: 'Tempe Bicycle Action Group'
			}
		});
		const retiredDoc = parseDocument(retiredRendered.body);
		assert.equal(
			findElements(retiredDoc, (el) => el.name === 'img').length,
			0,
			`expected no <img> for retired cover in ${variant} variant`
		);

		const validRendered = ssrRender(GroupNewsArchiveView, {
			props: {
				variant,
				posts: [basePost],
				openPost: { ...basePost, cover_image_url: valid3fpCover },
				initialOpenSlug: 'mill-avenue-update',
				page: 1,
				pageSize: 24,
				totalCount: 1,
				search: '',
				baseHref: variant === 'microsite' ? '?' : '/groups/tempe-bicycle-action-group/news',
				publisherName: 'Tempe Bicycle Action Group'
			}
		});
		const validDoc = parseDocument(validRendered.body);
		const validImgs = findElements(validDoc, (el) => el.name === 'img');
		assert.equal(validImgs.length, 1);
		assert.equal(validImgs[0].attribs?.src, valid3fpCover);
	}

	// Group news page falls back seoImage from retired cover_photo_url to logo_url and omits .news-hero-cover
	const retiredHeroRendered = ssrRender(GroupNewsPage, {
		props: {
			data: {
				group: {
					id: 'group_tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					cover_photo_url: retiredCover,
					logo_url: validLogo
				},
				posts: [basePost],
				openPost: { ...basePost, cover_image_url: retiredCover },
				initialOpenSlug: 'mill-avenue-update',
				page: 1,
				pageSize: 24,
				totalCount: 1,
				search: ''
			}
		}
	});
	const retiredHeroHeadDoc = parseDocument(retiredHeroRendered.head);
	const ogImageMeta = findElements(
		retiredHeroHeadDoc,
		(el) => el.name === 'meta' && el.attribs?.property === 'og:image'
	)[0];
	assert.ok(ogImageMeta, 'expected og:image meta tag');
	assert.equal(ogImageMeta.attribs?.content, validLogo);
	const retiredHeroBodyDoc = parseDocument(retiredHeroRendered.body);
	assert.equal(
		findElements(retiredHeroBodyDoc, (el) => el.name === 'img').length,
		0,
		'expected no hero or detail <img> when cover URLs are retired'
	);
	assert.doesNotMatch(retiredHeroRendered.body, /news-hero-cover/);

	// Group news page renders optimized distinct hero cover when cover_photo_url is valid and distinct from logo_url
	const validHeroRendered = ssrRender(GroupNewsPage, {
		props: {
			data: {
				group: {
					id: 'group_tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					cover_photo_url: valid3fpCover,
					logo_url: validLogo
				},
				posts: [basePost],
				openPost: null,
				initialOpenSlug: '',
				page: 1,
				pageSize: 24,
				totalCount: 1,
				search: ''
			}
		}
	});
	const validHeroBodyDoc = parseDocument(validHeroRendered.body);
	const heroImgs = findElements(validHeroBodyDoc, (el) => el.name === 'img');
	assert.equal(heroImgs.length, 1);
	assert.match(heroImgs[0].attribs?.src || '', /^\/api\/media\/image\?/);
	assert.equal(heroImgs[0].attribs?.alt, 'Tempe Bicycle Action Group cover');
});
