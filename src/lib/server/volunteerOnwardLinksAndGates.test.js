import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any>, state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/volunteer'),
	data: {},
	state: {}
};

/** @type {Record<string, any[]>} */
let mockDbTables = {};
/** @type {Record<string, any>} */
let mockDbErrors = {};

const MOCK_TABLE_COLUMNS = {
	learn_articles: new Set([
		'id',
		'created_at',
		'updated_at',
		'created_by_user_id',
		'updated_by_user_id',
		'title',
		'slug',
		'summary',
		'body_markdown',
		'editor_mode',
		'category_slug',
		'category_name',
		'cover_image_url',
		'is_published',
		'last_revision_number'
	])
};

/** @type {Record<string, any>} */
globalThis.__VOL_GATES_PAGE__ = mockPageState;
/** @type {() => Record<string, any>} */
globalThis.__VOL_GATES_DB__ = () => createMockDbClient(mockDbTables, mockDbErrors);

function createMockDbClient(tables, tableErrors = {}) {
	return {
		from(tableName) {
			/** @type {Array<[string, string, any]>} */
			const filters = [];
			/** @type {number | null} */
			let rowLimit = null;
			/** @type {string[] | null} */
			let selectedColumns = null;

			const run = () => {
				if (tableErrors[tableName]) {
					return { data: null, error: tableErrors[tableName] };
				}
				const allowedColumns = MOCK_TABLE_COLUMNS[tableName];
				if (allowedColumns && selectedColumns) {
					const unknownColumn = selectedColumns.find((col) => !allowedColumns.has(col));
					if (unknownColumn) {
						return {
							data: null,
							error: {
								code: '42703',
								message: `column ${tableName}.${unknownColumn} does not exist`
							}
						};
					}
				}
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
				if (allowedColumns && selectedColumns) {
					rows = rows.map((row) => {
						/** @type {Record<string, any>} */
						const projected = {};
						for (const col of selectedColumns || []) {
							projected[col] = row?.[col];
						}
						return projected;
					});
				}
				return { data: rows, error: null };
			};

			const builder = {
				select(columns = '*') {
					const raw = String(columns || '*').trim();
					if (raw !== '*') {
						selectedColumns = raw
							.split(',')
							.map((col) => col.trim())
							.filter(Boolean);
					}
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
					return Promise.resolve({ data: res.data?.[0] ?? null, error: res.error ?? null });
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
			return {
				url: 'virtual:vol-gates-app-state',
				shortCircuit: true
			};
		}
		if (specifier === '$app/stores') {
			return {
				url: 'virtual:vol-gates-app-stores',
				shortCircuit: true
			};
		}
		if (specifier === '$app/forms') {
			return {
				url: 'virtual:vol-gates-app-forms',
				shortCircuit: true
			};
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return {
				url: 'virtual:vol-gates-app-env',
				shortCircuit: true
			};
		}
		if (
			specifier === '$app/env/public' ||
			specifier === '$app/env/private' ||
			specifier.startsWith('$env/')
		) {
			return {
				url: 'virtual:vol-gates-app-env-vars',
				shortCircuit: true
			};
		}
		if (specifier === '$app/navigation') {
			return {
				url: 'virtual:vol-gates-app-navigation',
				shortCircuit: true
			};
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return {
				url: 'virtual:vol-gates-supabase-server',
				shortCircuit: true
			};
		}
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return {
				url: 'virtual:vol-gates-supabase-browser',
				shortCircuit: true
			};
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return {
				url: 'virtual:vol-gates-session',
				shortCircuit: true
			};
		}
		if (specifier.startsWith('#lib/')) {
			const relPath = specifier.slice('#lib/'.length);
			if (path.extname(relPath)) {
				const direct = path.join(repoRoot, 'src/lib', relPath);
				if (fs.existsSync(direct)) {
					return {
						url: pathToFileURL(direct).href,
						shortCircuit: true
					};
				}
			} else {
				for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
					const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
					if (fs.existsSync(candidate)) {
						return {
							url: pathToFileURL(candidate).href,
							shortCircuit: true
						};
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
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === 'virtual:vol-gates-app-state') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__VOL_GATES_PAGE__;'
			};
		}
		if (url === 'virtual:vol-gates-app-stores') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const page = { subscribe(fn) { fn(globalThis.__VOL_GATES_PAGE__); return () => {}; } };'
			};
		}
		if (url === 'virtual:vol-gates-app-forms') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const enhance = () => ({ destroy() {} }); export const applyAction = async () => {};'
			};
		}
		if (url === 'virtual:vol-gates-app-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const browser = false; export const dev = false; export const building = false;'
			};
		}
		if (url === 'virtual:vol-gates-app-env-vars') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_MAPTILER_API_KEY = "";'
			};
		}
		if (url === 'virtual:vol-gates-app-navigation') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const goto = async () => {}; export const afterNavigate = () => {}; export const beforeNavigate = () => {}; export const replaceState = () => {}; export const invalidateAll = async () => {};'
			};
		}
		if (url === 'virtual:vol-gates-supabase-server') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const createServiceSupabaseClient = () => globalThis.__VOL_GATES_DB__(); export const createRequestSupabaseClient = () => globalThis.__VOL_GATES_DB__();'
			};
		}
		if (url === 'virtual:vol-gates-supabase-browser') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const supabase = null;'
			};
		}
		if (url === 'virtual:vol-gates-session') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export async function resolveVerifiedSession() { return { user: null, accessToken: null, verified: false }; }'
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

const { loadGroupUpcomingVolunteerStatus } = await import('#lib/server/sectionNavigation.js');
const { load: loadGroupsLayoutServer } = await import('../../routes/groups/+layout.server.js');
const { GET: getSitemap } = await import('../../routes/sitemap.xml/+server.js');
const { default: VolunteerEventsExplorer } =
	await import('#lib/components/volunteer/VolunteerEventsExplorer.svelte');
const { default: VolunteerGroupPage } =
	await import('../../routes/volunteer/groups/[slug]/+page.svelte');
const { default: VolunteerGroupsDirectoryPage } =
	await import('../../routes/volunteer/groups/+page.svelte');
const { default: VolunteerEventDetailPage } =
	await import('../../routes/volunteer/[slug]/+page.svelte');

/**
 * @param {string} html
 */
function parseAnchors(html) {
	return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]+)"/)?.[1] ?? '',
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim()
	}));
}

test('loadGroupUpcomingVolunteerStatus and groups/+layout.server.js gate group volunteer status on upcoming or ongoing events', async () => {
	const fixedNow = new Date('2026-12-05T18:00:00.000Z');

	const emptySlugStatus = await loadGroupUpcomingVolunteerStatus(
		async () => new Response('{}', { status: 200 }),
		'   ',
		{ now: fixedNow }
	);
	assert.deepEqual(emptySlugStatus, {
		groupId: null,
		groupSlug: null,
		hasUpcomingVolunteerEvents: false
	});

	const endedOnlyFetch = async (input) => {
		const url = String(input);
		if (url.startsWith('/api/v1/groups?')) {
			return new Response(
				JSON.stringify({
					data: { id: 'grp-tbag', slug: 'tempe-bicycle-action-group' }
				}),
				{ status: 200 }
			);
		}
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'ev-past',
							host_group_id: 'grp-tbag',
							event_start: '2026-12-01T15:00:00.000Z',
							event_end: '2026-12-01T18:00:00.000Z'
						}
					]
				}),
				{ status: 200 }
			);
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	const endedStatus = await loadGroupUpcomingVolunteerStatus(
		endedOnlyFetch,
		'tempe-bicycle-action-group',
		{ now: fixedNow }
	);
	assert.deepEqual(endedStatus, {
		groupId: 'grp-tbag',
		groupSlug: 'tempe-bicycle-action-group',
		hasUpcomingVolunteerEvents: false
	});

	const futureStart = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 51 * 60 * 60 * 1000).toISOString();
	const upcomingFetch = async (input) => {
		const url = String(input);
		if (url.startsWith('/api/v1/groups?')) {
			return new Response(
				JSON.stringify({
					data: { id: 'grp-active', slug: 'phx-spokes' }
				}),
				{ status: 200 }
			);
		}
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'ev-upcoming',
							host_group_id: 'grp-active',
							event_start: futureStart,
							event_end: futureEnd
						}
					]
				}),
				{ status: 200 }
			);
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	const layoutLoaded = await loadGroupsLayoutServer(
		/** @type {any} */ ({
			fetch: upcomingFetch,
			cookies: {},
			parent: async () => ({}),
			params: { slug: 'phx-spokes' }
		})
	);
	assert.equal(layoutLoaded.groupsNavVolunteerGroupId, 'grp-active');
	assert.equal(layoutLoaded.groupsNavVolunteerSlug, 'phx-spokes');
	assert.equal(layoutLoaded.groupsNavHasUpcomingVolunteerEvents, true);
});

test('GET /sitemap.xml omits /volunteer/groups/[slug] for zero-event and ended-only groups while emitting upcoming groups and keeping newsLastmod checks intact', async () => {
	const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 75 * 60 * 60 * 1000).toISOString();
	const pastStart = '2025-10-01T15:00:00.000Z';
	const pastEnd = '2025-10-01T19:00:00.000Z';

	mockDbErrors = {};
	mockDbTables = {
		groups: [
			{
				id: 'group-zero',
				slug: 'zero-events-club',
				updated_at: '2026-11-01T00:00:00.000Z',
				is_published: true
			},
			{
				id: 'group-past',
				slug: 'past-events-club',
				updated_at: '2026-11-02T00:00:00.000Z',
				is_published: true
			},
			{
				id: 'group-upcoming',
				slug: 'upcoming-events-club',
				updated_at: '2026-11-03T00:00:00.000Z',
				is_published: true
			}
		],
		group_site_configs: [],
		activity_events: [],
		learn_articles: [
			{
				slug: 'lane-positioning-basics',
				title: 'Lane Positioning Basics',
				updated_at: '2026-11-15T14:30:00.000Z',
				created_at: '2026-10-01T08:00:00.000Z',
				category_slug: 'road-skills',
				category_name: 'Road Skills',
				is_published: true
			},
			{
				slug: 'night-visibility-checklist',
				title: 'Night Visibility Checklist',
				updated_at: null,
				created_at: '2026-11-10T09:15:00.000Z',
				category_slug: 'road-skills',
				category_name: 'Road Skills',
				is_published: true
			},
			{
				slug: 'to-do',
				title: 'To Do',
				updated_at: '2026-11-20T00:00:00.000Z',
				created_at: '2026-11-20T00:00:00.000Z',
				category_slug: 'placeholder-only',
				category_name: 'Placeholder Only',
				is_published: true
			},
			{
				slug: 'draft-helmet-guide',
				title: 'Draft Helmet Guide',
				updated_at: '2026-11-21T00:00:00.000Z',
				created_at: '2026-11-21T00:00:00.000Z',
				category_slug: 'road-skills',
				category_name: 'Road Skills',
				is_published: true
			},
			{
				slug: 'winter-commuting-notes',
				title: 'TBD',
				updated_at: '2026-11-22T00:00:00.000Z',
				created_at: '2026-11-22T00:00:00.000Z',
				category_slug: 'road-skills',
				category_name: 'Road Skills',
				is_published: true
			},
			{
				slug: 'unpublished-safety-guide',
				title: 'Unpublished Safety Guide',
				updated_at: '2026-11-23T00:00:00.000Z',
				created_at: '2026-11-23T00:00:00.000Z',
				category_slug: 'unpublished-cat',
				category_name: 'Unpublished Cat',
				is_published: false
			}
		],
		volunteer_events: [
			{
				slug: 'finished-valet-2025',
				host_group_id: 'group-past',
				status: 'published',
				updated_at: '2025-10-02T00:00:00.000Z',
				published_at: '2025-09-15T00:00:00.000Z',
				created_at: '2025-09-10T00:00:00.000Z',
				event_start: pastStart,
				event_end: pastEnd
			},
			{
				slug: 'upcoming-bike-rodeo',
				host_group_id: 'group-upcoming',
				status: 'published',
				updated_at: '2026-12-01T12:00:00.000Z',
				published_at: '2026-12-01T12:00:00.000Z',
				created_at: '2026-12-01T00:00:00.000Z',
				event_start: futureStart,
				event_end: futureEnd
			}
		],
		group_news_posts: [
			{
				group_id: 'group-zero',
				slug: 'winter-update',
				is_private: false,
				published_at: '2026-11-20T10:00:00.000Z',
				updated_at: '2026-11-20T10:00:00.000Z',
				created_at: '2026-11-20T09:00:00.000Z'
			}
		]
	};

	const response = await getSitemap(
		/** @type {any} */ ({
			fetch: async () => new Response('[]', { status: 200 }),
			url: new URL('https://3fp.org/sitemap.xml')
		})
	);
	assert.equal(response.status, 200);
	const xml = await response.text();

	// All 3 public group profile pages remain in sitemap
	assert.match(xml, /<loc>https:\/\/3fp\.org\/groups\/zero-events-club<\/loc>/);
	assert.match(xml, /<loc>https:\/\/3fp\.org\/groups\/past-events-club<\/loc>/);
	assert.match(xml, /<loc>https:\/\/3fp\.org\/groups\/upcoming-events-club<\/loc>/);

	// Zero-event and past-only groups omit /volunteer/groups/[slug]
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/volunteer\/groups\/zero-events-club<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/volunteer\/groups\/past-events-club<\/loc>/);

	// Group with upcoming volunteer event emits /volunteer/groups/[slug]
	assert.match(xml, /<loc>https:\/\/3fp\.org\/volunteer\/groups\/upcoming-events-club<\/loc>/);

	// newsLastmod check stays intact: emitted only for group-zero
	assert.match(xml, /<loc>https:\/\/3fp\.org\/groups\/zero-events-club\/news<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/groups\/past-events-club\/news<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/groups\/upcoming-events-club\/news<\/loc>/);

	// Published non-placeholder Learn guides and their category pages are emitted with ISO lastmod
	assert.match(
		xml,
		/<loc>https:\/\/3fp\.org\/learn\/lane-positioning-basics<\/loc>\s*<lastmod>2026-11-15T14:30:00\.000Z<\/lastmod>/
	);
	assert.match(
		xml,
		/<loc>https:\/\/3fp\.org\/learn\/night-visibility-checklist<\/loc>\s*<lastmod>2026-11-10T09:15:00\.000Z<\/lastmod>/
	);
	assert.match(
		xml,
		/<loc>https:\/\/3fp\.org\/learn\/category\/road-skills<\/loc>\s*<lastmod>2026-11-15T14:30:00\.000Z<\/lastmod>/
	);

	// Placeholder and unpublished Learn guides and placeholder-only categories are excluded
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/to-do<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/draft-helmet-guide<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/winter-commuting-notes<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/unpublished-safety-guide<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/category\/placeholder-only<\/loc>/);
	assert.doesNotMatch(xml, /<loc>https:\/\/3fp\.org\/learn\/category\/unpublished-cat<\/loc>/);
});

test('GET /sitemap.xml logs learn_articles query errors and still returns HTTP 200 with remaining sections', async () => {
	mockDbTables = {
		groups: [],
		group_site_configs: [],
		activity_events: [],
		learn_articles: [],
		volunteer_events: [],
		group_news_posts: []
	};
	const simulatedError = {
		code: '42703',
		message: 'column learn_articles.published_at does not exist'
	};
	mockDbErrors = {
		learn_articles: simulatedError
	};

	/** @type {any[][]} */
	const loggedErrors = [];
	const originalConsoleError = console.error;
	console.error = (...args) => {
		loggedErrors.push(args);
	};

	try {
		const response = await getSitemap(
			/** @type {any} */ ({
				fetch: async () => new Response('[]', { status: 200 }),
				url: new URL('https://3fp.org/sitemap.xml')
			})
		);
		assert.equal(response.status, 200);
		const xml = await response.text();
		assert.match(xml, /<loc>https:\/\/3fp\.org\/learn<\/loc>/);
		assert.ok(
			loggedErrors.some((args) => args.includes(simulatedError)),
			'expected console.error to log the learn_articles query error'
		);
	} finally {
		console.error = originalConsoleError;
		mockDbErrors = {};
	}
});

test('VolunteerEventsExplorer separates unfiltered zero-event states from filtered misses and links empty /volunteer and /volunteer/groups/[slug] to /get-involved', () => {
	// 1. Unfiltered /volunteer with zero upcoming events
	mockPageState.url = new URL('https://3fp.org/volunteer');
	const hubEmpty = render(VolunteerEventsExplorer, {
		props: {
			eventsData: [],
			hostGroupsData: [],
			eventTypesData: [{ slug: 'valet', event_type: 'Bike Valet' }],
			opportunitiesData: [],
			title: 'Volunteer',
			showCreateButton: true,
			createButtonHref: '/volunteer/new'
		}
	});
	assert.doesNotMatch(hubEmpty.body, /aria-label="Filter volunteer opportunities"/);
	assert.match(hubEmpty.body, /No upcoming shifts scheduled/);
	assert.doesNotMatch(hubEmpty.body, /clear some filters/i);
	assert.doesNotMatch(hubEmpty.body, /Clear filters/);
	const hubAnchors = parseAnchors(hubEmpty.body);
	assert.ok(
		hubAnchors.some((a) => a.href === '/get-involved' && /Explore open roles/i.test(a.text))
	);
	assert.ok(hubAnchors.some((a) => a.href === '/volunteer/new' && /Create an event/i.test(a.text)));

	// 2. Unfiltered /volunteer/groups/[slug] with zero upcoming events
	mockPageState.url = new URL('https://3fp.org/volunteer/groups/tempe-bicycle-action-group');
	const groupEmpty = render(VolunteerGroupPage, {
		props: {
			data: {
				group: {
					id: 'grp-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state_region: 'AZ',
					country: 'US'
				},
				events: [],
				hostGroups: [],
				eventTypes: [],
				volunteer_opportunities: []
			}
		}
	});
	assert.doesNotMatch(groupEmpty.body, /aria-label="Filter volunteer opportunities"/);
	assert.match(groupEmpty.body, /No upcoming shifts scheduled/);
	assert.doesNotMatch(groupEmpty.body, /clear some filters/i);
	const groupAnchors = parseAnchors(groupEmpty.body);
	assert.ok(
		groupAnchors.some((a) => a.href === '/get-involved' && /Explore open roles/i.test(a.text))
	);
	assert.ok(
		groupAnchors.some(
			(a) =>
				a.href === '/groups/tempe-bicycle-action-group' && /Back to group profile/i.test(a.text)
		)
	);

	// 3. Non-matching search when upcoming events exist
	const futureStart = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 52 * 60 * 60 * 1000).toISOString();
	mockPageState.url = new URL('https://3fp.org/volunteer?q=nonexistent-keyword');
	const filteredMiss = render(VolunteerEventsExplorer, {
		props: {
			eventsData: [
				{
					id: 'ev-future-1',
					slug: 'tempe-bike-count',
					title: 'Tempe Bike Count',
					summary: 'Morning corridor count',
					event_start: futureStart,
					event_end: futureEnd,
					timezone: 'America/Phoenix',
					status: 'published'
				}
			],
			hostGroupsData: [],
			eventTypesData: [],
			opportunitiesData: [],
			title: 'Volunteer',
			showCreateButton: true
		}
	});
	assert.match(filteredMiss.body, /aria-label="Filter volunteer opportunities"/);
	assert.match(filteredMiss.body, /No matching volunteer events/);
	assert.match(filteredMiss.body, /Clear filters/);
});

test('Empty /volunteer/groups page links to /get-involved instead of looping back to /volunteer', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer/groups');
	const emptyGroupsDir = render(VolunteerGroupsDirectoryPage, {
		props: {
			data: /** @type {any} */ ({
				groups: []
			})
		}
	});
	assert.doesNotMatch(emptyGroupsDir.body, /id="search-groups"/);
	const anchors = parseAnchors(emptyGroupsDir.body);
	assert.equal(
		anchors.some((a) => a.href === '/volunteer'),
		false,
		'empty /volunteer/groups must not loop back to /volunteer'
	);
	assert.ok(anchors.some((a) => a.href === '/get-involved' && /Explore open roles/i.test(a.text)));
	assert.ok(anchors.some((a) => a.href === '/groups' && /Browse groups/i.test(a.text)));
});

test('Finished /volunteer/[slug] page links to /get-involved and /volunteer and hides past shift calendar buttons while upcoming shifts keep calendar links', () => {
	const pastShiftStart = '2025-11-10T16:00:00.000Z';
	const pastShiftEnd = '2025-11-10T19:00:00.000Z';
	const futureShiftStart = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
	const futureShiftEnd = new Date(Date.now() + 51 * 60 * 60 * 1000).toISOString();

	mockPageState.url = new URL('https://3fp.org/volunteer/bike-valet-at-tempe-jam-music-festival');
	const finishedRender = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-finished',
					slug: 'bike-valet-at-tempe-jam-music-festival',
					title: 'Bike Valet at Tempe Jam Music Festival',
					summary: 'Park bikes safely at Tempe Beach Park.',
					description: 'Park bikes safely at Tempe Beach Park.',
					status: 'published',
					event_start: pastShiftStart,
					event_end: pastShiftEnd,
					timezone: 'America/Phoenix'
				},
				eventFinished: true,
				opportunities: [
					{
						id: 'opp-valet',
						event_id: 'ev-finished',
						title: 'Bike Valet Attendant',
						opportunity_type: 'hospitality',
						shifts: [
							{
								id: 'shift-past-1',
								opportunity_id: 'opp-valet',
								starts_at: pastShiftStart,
								ends_at: pastShiftEnd,
								timezone: 'America/Phoenix',
								capacity: 6
							}
						]
					}
				],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {},
				user: null
			})
		}
	});

	assert.match(finishedRender.body, /This event has finished/);
	assert.doesNotMatch(finishedRender.body, /Add to Google Calendar/);
	assert.doesNotMatch(finishedRender.body, /Download \.ics/);

	const bannerMatch = finishedRender.body.match(
		/<section[^>]*aria-labelledby="event-finished-heading"[^>]*>([\s\S]*?)<\/section>/
	);
	assert.ok(bannerMatch, 'expected finished event banner section');
	const bannerAnchors = parseAnchors(bannerMatch[1]);
	assert.ok(
		bannerAnchors.some((a) => a.href === '/get-involved' && /Explore open roles/i.test(a.text))
	);
	assert.ok(bannerAnchors.some((a) => a.href === '/volunteer' && /Upcoming events/i.test(a.text)));

	// Ongoing multi-day event: past shift hides calendar exports, future shift keeps them
	mockPageState.url = new URL('https://3fp.org/volunteer/weekend-festival');
	const ongoingRender = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-ongoing',
					slug: 'weekend-festival',
					title: 'Weekend Open Streets Festival',
					summary: 'Two-day street festival.',
					status: 'published',
					event_start: pastShiftStart,
					event_end: futureShiftEnd,
					timezone: 'America/Phoenix'
				},
				eventFinished: false,
				opportunities: [
					{
						id: 'opp-weekend',
						event_id: 'ev-ongoing',
						title: 'Intersection Marshal',
						opportunity_type: 'safety',
						shifts: [
							{
								id: 'shift-past-day1',
								opportunity_id: 'opp-weekend',
								starts_at: pastShiftStart,
								ends_at: pastShiftEnd,
								timezone: 'America/Phoenix',
								capacity: 4
							},
							{
								id: 'shift-future-day2',
								opportunity_id: 'opp-weekend',
								starts_at: futureShiftStart,
								ends_at: futureShiftEnd,
								timezone: 'America/Phoenix',
								capacity: 4
							}
						]
					}
				],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {},
				user: null
			})
		}
	});

	assert.doesNotMatch(ongoingRender.body, /shiftId=shift-past-day1/);
	assert.match(ongoingRender.body, /shiftId=shift-future-day2/);
	assert.equal((ongoingRender.body.match(/Add to Google Calendar/g) ?? []).length, 1);
	assert.equal((ongoingRender.body.match(/Download \.ics/g) ?? []).length, 1);
});
