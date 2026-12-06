import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRawSnippet } from 'svelte';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any>, state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/groups'),
	data: {},
	state: {}
};

/** @type {Record<string, any[]>} */
let mockDbTables = {};

/** @type {{ user: any, accessToken: string | null, verified: boolean }} */
let mockSession = {
	user: null,
	accessToken: null,
	verified: false
};

/** @type {Record<string, any>} */
globalThis.__HUB_NAV_PAGE__ = mockPageState;
/** @type {() => Record<string, any>} */
globalThis.__HUB_NAV_DB__ = () => createMockDbClient(mockDbTables);
/** @type {() => Promise<{ user: any, accessToken: string | null, verified: boolean }>} */
globalThis.__HUB_NAV_SESSION__ = async () => mockSession;

function createMockDbClient(tables) {
	return {
		from(tableName) {
			/** @type {Array<[string, string, any]>} */
			const filters = [];
			/** @type {number | null} */
			let rowLimit = null;

			const run = () => {
				const sourceRows = Array.isArray(tables[tableName]) ? tables[tableName] : [];
				let rows = sourceRows.filter((row) =>
					filters.every(([op, col, val]) => {
						if (op === 'eq') return row?.[col] === val;
						if (op === 'not_null') return row?.[col] !== null && row?.[col] !== undefined;
						if (op === 'in') return Array.isArray(val) && val.includes(row?.[col]);
						return true;
					})
				);
				if (rowLimit !== null) rows = rows.slice(0, rowLimit);
				return { data: rows, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				eq(col, val) {
					filters.push(['eq', col, val]);
					return builder;
				},
				not(col, op, val) {
					if (op === 'is' && val === null) filters.push(['not_null', col, val]);
					return builder;
				},
				in(col, vals) {
					filters.push(['in', col, vals]);
					return builder;
				},
				order() {
					return builder;
				},
				limit(n) {
					rowLimit = n;
					return builder;
				},
				maybeSingle() {
					const res = run();
					return Promise.resolve({ data: res.data[0] ?? null, error: null });
				},
				then(onFulfilled, onRejected) {
					return Promise.resolve(run()).then(onFulfilled, onRejected);
				}
			};

			return builder;
		}
	};
}

registerHooks({
	resolve(rawSpecifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(rawSpecifier, context);
		}
		const specifier = rawSpecifier.startsWith('$lib/')
			? `#lib/${rawSpecifier.slice('$lib/'.length)}`
			: rawSpecifier;
		if (specifier === '$app/state') {
			return { url: 'virtual:hub-nav-app-state', shortCircuit: true };
		}
		if (specifier === '$app/stores') {
			return { url: 'virtual:hub-nav-app-stores', shortCircuit: true };
		}
		if (specifier === '$app/forms') {
			return { url: 'virtual:hub-nav-app-forms', shortCircuit: true };
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return { url: 'virtual:hub-nav-app-env', shortCircuit: true };
		}
		if (
			specifier === '$app/env/public' ||
			specifier === '$app/env/private' ||
			specifier.startsWith('$env/')
		) {
			return { url: 'virtual:hub-nav-app-env-vars', shortCircuit: true };
		}
		if (specifier === '$app/navigation') {
			return { url: 'virtual:hub-nav-app-navigation', shortCircuit: true };
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return { url: 'virtual:hub-nav-supabase-server', shortCircuit: true };
		}
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return { url: 'virtual:hub-nav-supabase-browser', shortCircuit: true };
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return { url: 'virtual:hub-nav-session', shortCircuit: true };
		}
		if (specifier.startsWith('#lib/')) {
			const relPath = specifier.slice('#lib/'.length);
			if (path.extname(relPath)) {
				const direct = path.join(repoRoot, 'src/lib', relPath);
				if (fs.existsSync(direct)) {
					return { url: pathToFileURL(direct).href, shortCircuit: true };
				}
			} else {
				for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
					const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
					if (fs.existsSync(candidate)) {
						return { url: pathToFileURL(candidate).href, shortCircuit: true };
					}
				}
			}
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file://')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.resolve(parentDir, `${specifier}${ext}`);
				if (fs.existsSync(candidate)) {
					return { url: pathToFileURL(candidate).href, shortCircuit: true };
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === 'virtual:hub-nav-app-state') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__HUB_NAV_PAGE__;'
			};
		}
		if (url === 'virtual:hub-nav-app-stores') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const page = { subscribe(fn) { fn(globalThis.__HUB_NAV_PAGE__); return () => {}; } };'
			};
		}
		if (url === 'virtual:hub-nav-app-forms') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const enhance = () => ({ destroy() {} }); export const applyAction = async () => {};'
			};
		}
		if (url === 'virtual:hub-nav-app-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const browser = false; export const dev = false; export const building = false;'
			};
		}
		if (url === 'virtual:hub-nav-app-env-vars') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_MAPTILER_API_KEY = "";'
			};
		}
		if (url === 'virtual:hub-nav-app-navigation') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const goto = async () => {}; export const afterNavigate = () => {}; export const beforeNavigate = () => {}; export const pushState = () => {}; export const replaceState = () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {};'
			};
		}
		if (url === 'virtual:hub-nav-supabase-server') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const createServiceSupabaseClient = () => globalThis.__HUB_NAV_DB__(); export const createRequestSupabaseClient = () => globalThis.__HUB_NAV_DB__();'
			};
		}
		if (url === 'virtual:hub-nav-supabase-browser') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const supabase = null;'
			};
		}
		if (url === 'virtual:hub-nav-session') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const resolveVerifiedSession = () => globalThis.__HUB_NAV_SESSION__();'
			};
		}
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { loadGroupPublishedNewsStatus } = await import('#lib/server/sectionNavigation.js');
const { resolveGroupsLayoutContext } = await import('#lib/groups/groupContext.js');
const { buildContactLinks, buildContactAriaLabel } = await import('#lib/groups/contactLinks.js');
const { load: loadGroupsLayoutServer } = await import('../../routes/groups/+layout.server.js');
const { default: GroupsLayout } = await import('../../routes/groups/+layout.svelte');
const { default: GroupProfilePage } = await import('../../routes/groups/[slug]/+page.svelte');
const { default: GroupNewsPage } = await import('../../routes/groups/[slug]/news/+page.svelte');
const { default: GroupMembershipPage } =
	await import('../../routes/groups/[slug]/membership/+page.svelte');
const { default: GroupReportPage } =
	await import('../../routes/groups/[slug]/reports/[reportSlug]/+page.svelte');

/**
 * @param {string} html
 */
function parseAnchors(html) {
	return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]+)"/)?.[1] ?? '',
		ariaLabel: attrs.match(/\baria-label="([^"]*)"/)?.[1] ?? null,
		title: attrs.match(/\btitle="([^"]*)"/)?.[1] ?? null,
		className: attrs.match(/\bclass="([^"]*)"/)?.[1] ?? '',
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim()
	}));
}

/**
 * @param {Record<string, any>} layoutData
 * @param {string} routeBody
 */
function renderInsideGroupsLayout(layoutData, routeBody) {
	return render(GroupsLayout, {
		props: {
			data: /** @type {any} */ (layoutData),
			children: createRawSnippet(() => ({
				render: () => routeBody
			}))
		}
	});
}

const sampleGroup = {
	id: 'grp-tbag',
	slug: 'tempe-bicycle-action-group',
	name: 'Tempe Bicycle Action Group',
	tagline: 'Advocating for everyday riders in Tempe.',
	city: 'Tempe',
	state_region: 'AZ',
	country: 'USA',
	is_published: true,
	website_url: 'https://biketempe.org',
	public_contact_email: 'info@biketempe.org',
	public_phone_number: '480-555-0199',
	social_links: {
		instagram: 'https://instagram.com/biketempe',
		facebook: 'https://facebook.com/biketempe',
		x: 'https://x.com/biketempe'
	}
};

test('loadGroupPublishedNewsStatus and groups/+layout.server.js gate Updates on published public or member-visible private updates', async () => {
	const groupApiFetch = async (input) => {
		const url = String(input);
		if (url.startsWith('/api/v1/groups?')) {
			return new Response(
				JSON.stringify({
					data: { id: sampleGroup.id, slug: sampleGroup.slug }
				}),
				{ status: 200 }
			);
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	// 1. Blank slug returns false without errors
	const blankStatus = await loadGroupPublishedNewsStatus(groupApiFetch, '   ');
	assert.deepEqual(blankStatus, {
		groupId: null,
		groupSlug: null,
		hasPublishedNews: false
	});

	// 2. Zero posts -> false
	mockSession = { user: null, accessToken: null, verified: false };
	mockDbTables = {
		groups: [sampleGroup],
		group_news_posts: []
	};
	const zeroLayout = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: groupApiFetch,
			cookies: {},
			parent: async () => ({}),
			params: { slug: sampleGroup.slug }
		})
	);
	assert.equal(zeroLayout.groupsNavNewsGroupId, sampleGroup.id);
	assert.equal(zeroLayout.groupsNavNewsSlug, sampleGroup.slug);
	assert.equal(zeroLayout.groupsNavHasPublishedNews, false);

	const zeroCtx = resolveGroupsLayoutContext({
		layoutData: zeroLayout,
		pageData: { group: sampleGroup },
		pathname: `/groups/${sampleGroup.slug}`
	});
	assert.equal(zeroCtx.groupNewsHref, '');

	// Direct /news visit keeps active Updates tab even when zero posts exist
	const directNewsCtx = resolveGroupsLayoutContext({
		layoutData: zeroLayout,
		pageData: { group: sampleGroup, posts: [], totalCount: 0 },
		pathname: `/groups/${sampleGroup.slug}/news`
	});
	assert.equal(directNewsCtx.groupNewsHref, `/groups/${sampleGroup.slug}/news`);

	// 3. Draft-only and private-only updates stay hidden for anonymous and non-member viewers
	mockDbTables = {
		groups: [sampleGroup],
		profiles: [{ user_id: 'outsider-1', admin: false }],
		group_members: [],
		group_memberships: [],
		group_news_posts: [
			{
				id: 'post-draft',
				group_id: sampleGroup.id,
				published_at: null,
				is_private: false
			},
			{
				id: 'post-private',
				group_id: sampleGroup.id,
				published_at: '2026-11-10T12:00:00.000Z',
				is_private: true
			}
		]
	};

	const anonPrivateOnlyLayout = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: groupApiFetch,
			cookies: {},
			parent: async () => ({}),
			params: { slug: sampleGroup.slug }
		})
	);
	assert.equal(anonPrivateOnlyLayout.groupsNavHasPublishedNews, false);

	mockSession = {
		user: { id: 'outsider-1' },
		accessToken: 'tok-outsider',
		verified: true
	};
	const outsiderPrivateOnlyLayout = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: groupApiFetch,
			cookies: {},
			parent: async () => ({ user: { id: 'outsider-1' } }),
			params: { slug: sampleGroup.slug }
		})
	);
	assert.equal(outsiderPrivateOnlyLayout.groupsNavHasPublishedNews, false);

	// 4. Active club member sees Updates link in SecondarySectionNav when private published updates exist
	mockDbTables = {
		...mockDbTables,
		profiles: [{ user_id: 'member-1', admin: false }],
		group_memberships: [
			{
				id: 'mem-1',
				group_id: sampleGroup.id,
				user_id: 'member-1',
				status: 'active',
				ends_at: null
			}
		]
	};
	mockSession = {
		user: { id: 'member-1' },
		accessToken: 'tok-member',
		verified: true
	};
	const memberPrivateLayout = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: groupApiFetch,
			cookies: {},
			parent: async () => ({ user: { id: 'member-1' } }),
			params: { slug: sampleGroup.slug }
		})
	);
	assert.equal(memberPrivateLayout.groupsNavHasPublishedNews, true);

	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}`);
	mockPageState.data = { group: sampleGroup, group_news_posts: [] };
	const memberNavRender = renderInsideGroupsLayout(memberPrivateLayout, '<div>Profile</div>');
	const memberNavAnchors = parseAnchors(memberNavRender.body);
	assert.equal(
		memberNavAnchors.some(
			(a) => a.href === `/groups/${sampleGroup.slug}/news` && a.text === 'Updates'
		),
		true,
		'expected active club member with private updates to see Updates link even when public group_news_posts is empty'
	);

	// 5. Public published post exposes Updates to anonymous visitors
	mockSession = { user: null, accessToken: null, verified: false };
	mockDbTables = {
		groups: [sampleGroup],
		group_news_posts: [
			{
				id: 'post-public',
				group_id: sampleGroup.id,
				published_at: '2026-11-15T12:00:00.000Z',
				is_private: false
			}
		]
	};
	const publicNewsLayout = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: groupApiFetch,
			cookies: {},
			parent: async () => ({}),
			params: { slug: sampleGroup.slug }
		})
	);
	assert.equal(publicNewsLayout.groupsNavHasPublishedNews, true);
});

test('empty /groups/[slug]/news hides search form, removes BreadcrumbNav and Back to group, and leaves one /groups/[slug] link in SecondarySectionNav', () => {
	const layoutData = {
		groupsNavUser: null,
		groupsNavOwnedGroups: [],
		groupsNavVolunteerGroupId: sampleGroup.id,
		groupsNavVolunteerSlug: sampleGroup.slug,
		groupsNavHasUpcomingVolunteerEvents: false,
		groupsNavNewsGroupId: sampleGroup.id,
		groupsNavNewsSlug: sampleGroup.slug,
		groupsNavHasPublishedNews: false
	};

	// Empty archive with no search query -> hides search form, renders GroupNewsArchiveView empty state
	const emptyPageData = {
		group: sampleGroup,
		posts: [],
		openPost: null,
		initialOpenSlug: '',
		page: 1,
		pageSize: 24,
		totalCount: 0,
		search: '',
		can_edit: false
	};
	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}/news`);
	mockPageState.data = emptyPageData;

	const emptyNewsPage = render(GroupNewsPage, {
		props: { data: /** @type {any} */ (emptyPageData) }
	});
	assert.doesNotMatch(emptyNewsPage.body, /Search updates archive/);
	assert.doesNotMatch(emptyNewsPage.body, /group-news-search-input/);
	assert.doesNotMatch(emptyNewsPage.body, /Back to group/i);
	assert.doesNotMatch(emptyNewsPage.body, /aria-label="Breadcrumb"/);
	assert.match(emptyNewsPage.body, /No updates yet/);

	const fullEmptyNews = renderInsideGroupsLayout(layoutData, emptyNewsPage.body);
	const emptyNewsGroupLinks = parseAnchors(fullEmptyNews.body).filter(
		(a) => a.href === `/groups/${sampleGroup.slug}`
	);
	assert.equal(
		emptyNewsGroupLinks.length,
		1,
		'expected exactly one /groups/[slug] link (in SecondarySectionNav) on /news'
	);

	// Zero-hit search query -> keeps search toolbar visible so user can edit or clear query
	const zeroHitSearchData = {
		...emptyPageData,
		search: 'nonexistent'
	};
	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}/news?q=nonexistent`);
	mockPageState.data = zeroHitSearchData;
	const searchEmptyPage = render(GroupNewsPage, {
		props: { data: /** @type {any} */ (zeroHitSearchData) }
	});
	assert.match(searchEmptyPage.body, /Search updates archive/);
	assert.match(searchEmptyPage.body, /group-news-search-input/);
	assert.match(searchEmptyPage.body, /No matching updates/);

	// Populated archive with no search query -> shows search toolbar and omits duplicate back links
	const populatedData = {
		...emptyPageData,
		posts: [
			{
				id: 'p1',
				slug: 'autumn-ride',
				title: 'Autumn Ride',
				preview_text: 'Rolling from Daley Park.',
				published_at: '2026-10-20T12:00:00.000Z'
			}
		],
		totalCount: 1
	};
	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}/news`);
	mockPageState.data = populatedData;
	const populatedPage = render(GroupNewsPage, {
		props: { data: /** @type {any} */ (populatedData) }
	});
	assert.match(populatedPage.body, /Search updates archive/);
	assert.doesNotMatch(populatedPage.body, /Back to group/i);
	const fullPopulatedNews = renderInsideGroupsLayout(
		{ ...layoutData, groupsNavHasPublishedNews: true },
		populatedPage.body
	);
	const populatedGroupLinks = parseAnchors(fullPopulatedNews.body).filter(
		(a) => a.href === `/groups/${sampleGroup.slug}`
	);
	assert.equal(populatedGroupLinks.length, 1);
});

test('/groups/[slug]/membership removes hero Back to group link for joinable clubs while preserving View Group Profile for non-joinable clubs', () => {
	const layoutData = {
		groupsNavUser: null,
		groupsNavOwnedGroups: [],
		groupsNavVolunteerGroupId: sampleGroup.id,
		groupsNavVolunteerSlug: sampleGroup.slug,
		groupsNavHasUpcomingVolunteerEvents: false,
		groupsNavNewsGroupId: sampleGroup.id,
		groupsNavNewsSlug: sampleGroup.slug,
		groupsNavHasPublishedNews: false
	};

	// Joinable club -> single /groups/[slug] link in SecondarySectionNav
	const joinableData = {
		group: sampleGroup,
		is_claimed: true,
		program_data: {
			program: {
				id: 'prog-1',
				enabled: true,
				access_mode: 'open',
				contribution_mode: 'paid',
				default_tier_id: 'tier-1'
			},
			tiers: [
				{
					id: 'tier-1',
					name: 'Annual Supporter',
					billing_type: 'recurring',
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					is_active: true
				}
			],
			form_fields: []
		},
		my_memberships: [],
		my_applications: [],
		my_tier_change_requests: []
	};
	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}/membership`);
	mockPageState.data = joinableData;

	const joinablePage = render(GroupMembershipPage, {
		props: { data: /** @type {any} */ (joinableData) }
	});
	assert.doesNotMatch(joinablePage.body, /Back to group/i);
	assert.equal(
		parseAnchors(joinablePage.body).filter((a) => a.href === `/groups/${sampleGroup.slug}`).length,
		0
	);

	const fullJoinable = renderInsideGroupsLayout(layoutData, joinablePage.body);
	const joinableGroupLinks = parseAnchors(fullJoinable.body).filter(
		(a) => a.href === `/groups/${sampleGroup.slug}`
	);
	assert.equal(
		joinableGroupLinks.length,
		1,
		'expected joinable /membership page to expose exactly one /groups/[slug] link in SecondarySectionNav'
	);

	// Non-joinable / unclaimed club -> keeps View Group Profile CTA in handoff panel
	const nonJoinableData = {
		...joinableData,
		is_claimed: false,
		program_data: {
			program: null,
			tiers: [],
			form_fields: []
		}
	};
	mockPageState.data = nonJoinableData;
	const nonJoinablePage = render(GroupMembershipPage, {
		props: { data: /** @type {any} */ (nonJoinableData) }
	});
	assert.doesNotMatch(nonJoinablePage.body, /Back to group/i);
	const viewProfileLinks = parseAnchors(nonJoinablePage.body).filter(
		(a) => a.href === `/groups/${sampleGroup.slug}` && a.text === 'View Group Profile'
	);
	assert.equal(viewProfileLinks.length, 1, 'expected View Group Profile CTA preserved on handoff');
});

test('/groups/[slug]/reports/[reportSlug] guards back link on data.group?.is_published !== false', () => {
	const reportRecord = {
		slug: '2026-q3',
		title: '2026 Q3 Snapshot',
		report_period_start: '2026-07-01',
		report_period_end: '2026-09-30',
		visibility: { cash: true, activity: true, position: true, notes: false },
		snapshot: {
			currency: 'usd',
			report: {
				totals: { assets_cents: 50000, liabilities_cents: 0, equity_cents: 50000 }
			}
		}
	};

	// Published group -> renders back link
	const publishedData = { group: sampleGroup, report: reportRecord };
	mockPageState.url = new URL(
		`https://3fp.org/groups/${sampleGroup.slug}/reports/${reportRecord.slug}`
	);
	mockPageState.data = publishedData;
	const publishedReportPage = render(GroupReportPage, {
		props: { data: /** @type {any} */ (publishedData) }
	});
	assert.equal(
		parseAnchors(publishedReportPage.body).some((a) => a.href === `/groups/${sampleGroup.slug}`),
		true
	);

	// Unpublished group -> omits /groups/[slug] links in both page and layout
	const unpublishedGroup = {
		...sampleGroup,
		slug: 'unpublished-club',
		name: 'Unpublished Club',
		is_published: false
	};
	const unpublishedData = { group: unpublishedGroup, report: reportRecord };
	mockPageState.url = new URL(
		`https://3fp.org/groups/${unpublishedGroup.slug}/reports/${reportRecord.slug}`
	);
	mockPageState.data = unpublishedData;
	const unpublishedReportPage = render(GroupReportPage, {
		props: { data: /** @type {any} */ (unpublishedData) }
	});
	const fullUnpublishedReport = renderInsideGroupsLayout(
		{ groupsNavUser: null, groupsNavOwnedGroups: [] },
		unpublishedReportPage.body
	);
	assert.equal(
		parseAnchors(fullUnpublishedReport.body).some(
			(a) => a.href === `/groups/${unpublishedGroup.slug}`
		),
		false,
		'expected unpublished report page to omit broken /groups/[slug] links'
	);
});

test('buildContactLinks and /groups/[slug]/+page.svelte render one Connect strip with unique group-scoped aria-labels, 0px corners, and 44px coarse targets', () => {
	const links = buildContactLinks(sampleGroup);
	assert.deepEqual(
		links.map((item) => ({ key: item.key, ariaLabel: item.ariaLabel })),
		[
			{ key: 'website', ariaLabel: 'Tempe Bicycle Action Group Website' },
			{ key: 'instagram', ariaLabel: 'Tempe Bicycle Action Group Instagram' },
			{ key: 'facebook', ariaLabel: 'Tempe Bicycle Action Group Facebook' },
			{ key: 'x', ariaLabel: 'Tempe Bicycle Action Group X' },
			{ key: 'email', ariaLabel: 'Tempe Bicycle Action Group Email' },
			{ key: 'phone', ariaLabel: 'Tempe Bicycle Action Group Phone' }
		]
	);
	assert.equal(buildContactAriaLabel('', 'website'), 'Website');

	const profileData = {
		group: {
			...sampleGroup,
			description: 'Community bicycle advocacy and social rides across Tempe.'
		},
		is_claimed: true,
		group_types: [],
		audience_focuses: [],
		riding_disciplines: [],
		skill_levels: [],
		selected: {},
		rides: [],
		volunteer_events: [],
		group_news_posts: [],
		accounting_public_reports: [],
		asset_buckets: []
	};
	mockPageState.url = new URL(`https://3fp.org/groups/${sampleGroup.slug}`);
	mockPageState.data = profileData;

	const profileRender = render(GroupProfilePage, {
		props: { data: /** @type {any} */ (profileData) }
	});
	const anchors = parseAnchors(profileRender.body);
	const iconOnlyContactAnchors = anchors.filter((a) => a.text === '' && Boolean(a.ariaLabel));

	assert.equal(
		iconOnlyContactAnchors.length,
		6,
		'expected exactly one Connect strip (6 icon anchors, zero duplicates above About)'
	);
	const ariaLabels = iconOnlyContactAnchors.map((a) => a.ariaLabel);
	assert.equal(
		new Set(ariaLabels).size,
		ariaLabels.length,
		'expected every icon anchor to have a distinct aria-label'
	);
	assert.deepEqual(ariaLabels, [
		'Tempe Bicycle Action Group Website',
		'Tempe Bicycle Action Group Instagram',
		'Tempe Bicycle Action Group Facebook',
		'Tempe Bicycle Action Group X',
		'Tempe Bicycle Action Group Email',
		'Tempe Bicycle Action Group Phone'
	]);
	for (const anchor of iconOnlyContactAnchors) {
		assert.equal(anchor.title, anchor.ariaLabel);
		assert.doesNotMatch(anchor.className, /\brounded-/);
		assert.match(anchor.className, /\bpointer-coarse:min-h-11\b/);
		assert.match(anchor.className, /\bpointer-coarse:min-w-11\b/);
	}
});
