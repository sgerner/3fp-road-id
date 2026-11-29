import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { resolveGroupsLayoutContext } from '#lib/groups/groupContext.js';
import { loadGroupNewsArchive } from './groupNewsArchive.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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

/** @param {{ totalCount?: number, openPostRow?: Record<string, any> | null }} [options] */
function createArchiveSupabaseStub({ totalCount = 645, openPostRow = null } = {}) {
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
							data: { id: 'group_tbag', is_published: true },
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
	assert.match(archive.openPost.bodyHtml, /<strong>Rio Salado<\/strong>/);
	assert.doesNotMatch(archive.openPost.bodyHtml, /<script>/i);
	assert.equal(archive.openPost.authorProfile?.full_name, 'Tempe Organizer');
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

	const derivedGroupNavContext = resolveGroupsLayoutContext({
		layoutData: { groupsNavOwnedGroups: [] },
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
	assert.match(groupProfileSource, /class="text-surface-50 -m-4 flex flex-col overflow-x-clip"/);
	assert.doesNotMatch(
		groupProfileSource,
		/class="text-surface-50 -m-4 flex flex-col overflow-hidden"/
	);
	assert.match(groupProfileSource, /sticky top-\[var\(--app-header-height\)\] z-40/);

	const groupNewsSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/news/+page.svelte'),
		'utf8'
	);
	assert.match(groupNewsSource, /buildCanonicalUrl\(page\.url,\s*\['open',\s*'q'\]\)/);
	assert.match(
		groupNewsSource,
		/<AutoLinkText[\s\S]*?text=\{post\.preview_text\}[\s\S]*?plainText/
	);
	assert.match(groupNewsSource, /aria-expanded=\{open\}/);
	assert.doesNotMatch(groupNewsSource, /opacity:\s*0/);
	assert.doesNotMatch(groupNewsSource, /rounded-full/);
	assert.match(groupNewsSource, /prefers-reduced-motion:\s*reduce/);
});
