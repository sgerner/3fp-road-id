import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { normalizeGroupSiteConfig } from '../microsites/config.js';
import {
	buildMicrositeUrl,
	resolveRootLayoutWrapperMode,
	shouldSkipMicrositeRouting
} from '../microsites/host.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = ""; export const SUPABASE_SERVICE_ROLE_KEY = ""; export const TRUST_PROXY = ""; export const TRUST_PROXY_PLATFORM = "";'
			};
		}
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false;'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file:')
		) {
			return nextResolve(`${specifier}.js`, context);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.svelte')) {
			return { format: 'module', shortCircuit: true, source: 'export default {};' };
		}
		return nextLoad(url, context);
	}
});

const {
	buildMicrositeRedirectLocation,
	clearMicrositePageCache,
	getMicrositePageCacheSize,
	loadGroupMicrosite
} = await import('./groupSites.js');
const { load: loadMicrositeLayout } = await import('../../routes/[siteSlug]/+layout.server.js');

/**
 * @param {Record<string, any>[]} groups
 * @param {{
 *   configs?: Record<string, Record<string, any>>;
 *   ownerCounts?: Record<string, number>;
 * }} [options]
 */
function createMicrositeSupabaseStub(groups, { configs = {}, ownerCounts = {} } = {}) {
	/** @type {string[]} */
	const queriedTables = [];

	/**
	 * @param {string} rawFilter
	 */
	const matchesOrClause = (group, rawFilter) => {
		const clauses = String(rawFilter || '')
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean);
		return clauses.some((clause) => {
			if (clause.startsWith('microsite_slug.eq.')) {
				const expected = clause.slice('microsite_slug.eq.'.length).replace(/^"|"$/g, '');
				return String(group?.microsite_slug || '') === expected;
			}
			if (clause.startsWith('slug.eq.')) {
				const expected = clause.slice('slug.eq.'.length).replace(/^"|"$/g, '');
				return String(group?.slug || '') === expected;
			}
			return false;
		});
	};

	const client = {
		queriedTables,
		from(/** @type {string} */ table) {
			/** @type {Record<string, any>} */
			const state = {
				table,
				eqFilters: {},
				orFilter: '',
				limitCount: null,
				head: false
			};

			const execute = async () => {
				queriedTables.push(table);
				if (table === 'groups') {
					const matched = groups.filter((group) => matchesOrClause(group, state.orFilter));
					const limited =
						typeof state.limitCount === 'number' ? matched.slice(0, state.limitCount) : matched;
					return { data: limited, error: null };
				}
				if (table === 'group_site_configs') {
					const groupId = state.eqFilters.group_id;
					return { data: configs[groupId] ?? null, error: null };
				}
				if (table === 'group_members') {
					const groupId = state.eqFilters.group_id;
					return { data: null, count: ownerCounts[groupId] ?? 0, error: null };
				}
				if (table === 'donation_accounts') {
					return { data: null, error: null };
				}
				return { data: state.head ? null : [], count: 0, error: null };
			};

			const builder = {
				select(/** @type {any} */ _columns, /** @type {any} */ options) {
					state.head = Boolean(options?.head);
					return builder;
				},
				or(/** @type {string} */ filter) {
					state.orFilter = filter;
					return builder;
				},
				eq(/** @type {string} */ column, /** @type {any} */ value) {
					state.eqFilters[column] = value;
					return builder;
				},
				in() {
					return builder;
				},
				not() {
					return builder;
				},
				order() {
					return builder;
				},
				limit(/** @type {number} */ count) {
					state.limitCount = count;
					return builder;
				},
				maybeSingle() {
					return execute().then((res) => ({
						data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data,
						error: res.error
					}));
				},
				then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
					return execute().then(onFulfilled, onRejected);
				}
			};

			return builder;
		}
	};

	return client;
}

/**
 * @param {{ membershipBySlug?: Record<string, any> }} [options]
 */
function createMicrositeFetchStub({ membershipBySlug = {} } = {}) {
	/** @type {string[]} */
	const calls = [];
	/**
	 * @param {any} input
	 */
	const fetchImpl = async (input) => {
		const url = String(input);
		calls.push(url);
		for (const [slug, data] of Object.entries(membershipBySlug)) {
			if (url.startsWith(`/api/groups/${encodeURIComponent(slug)}/membership/program`)) {
				return new Response(JSON.stringify({ data }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
		return new Response(JSON.stringify({ data: [] }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};
	fetchImpl.calls = calls;
	return fetchImpl;
}

const SAMPLE_GROUPS = [
	{
		id: 'group-3fp',
		slug: '3-feet-please',
		microsite_slug: '3feetplease',
		name: '3 Feet Please',
		is_published: false,
		city: 'Tempe',
		state_region: 'AZ'
	},
	{
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		is_published: true,
		city: 'Tempe',
		state_region: 'AZ'
	},
	{
		id: 'group-reston',
		slug: 'reston-bike-club-reston-va',
		microsite_slug: 'restonbikeclubrestonva',
		name: 'Reston Bike Club',
		is_published: true,
		city: 'Reston',
		state_region: 'VA'
	},
	{
		id: 'group-brazosport',
		slug: 'brazosport-bicycle-club-lake-jackson-tx',
		microsite_slug: 'brazosportbicycleclublakejacksontx',
		name: 'Brazosport Bicycle Club',
		is_published: true,
		city: 'Lake Jackson',
		state_region: 'TX'
	},
	{
		id: 'group-bullshifters',
		slug: 'bullshifters',
		microsite_slug: 'bullshifters',
		name: 'Bullshifters',
		is_published: true,
		city: 'Phoenix',
		state_region: 'AZ'
	},
	{
		id: 'group-alias-lower',
		slug: 'oldveloclub',
		microsite_slug: 'newveloclub',
		name: 'Velo Club',
		is_published: true,
		city: 'Mesa',
		state_region: 'AZ'
	}
];

test('microsite link settings reject active and protocol-relative URLs', () => {
	const config = normalizeGroupSiteConfig({
		microsite_notice_href: 'javascript:alert(1)',
		sponsor_items: [
			{ name: 'Active scheme', url: 'javascript:alert(1)' },
			{ name: 'Protocol relative', url: '//attacker.example' },
			{ name: 'Safe link', url: 'https://example.org/sponsors' },
			{ name: 'Safe local', url: '/groups/example' }
		]
	});

	assert.equal(config.microsite_notice_href, '');
	assert.deepEqual(
		config.sponsor_items.map((item) => item.url),
		['', '', 'https://example.org/sponsors', '/groups/example']
	);
});

test('resolveRootLayoutWrapperMode renders a single <main> landmark across microsite error, microsite, embed, and app-shell routes', () => {
	const countRenderedMainLandmarks = ({ isMicrosite, pathname, hasError }) => {
		const wrapperMode = resolveRootLayoutWrapperMode({ isMicrosite, pathname, hasError });
		const rootMainCount = wrapperMode === 'standalone-main' || wrapperMode === 'app-shell' ? 1 : 0;
		const childMicrositeLayoutMainCount = isMicrosite && !hasError ? 1 : 0;
		const childWidgetFrameMainCount =
			!isMicrosite &&
			(pathname === '/ride/widget/frame' || pathname.startsWith('/ride/widget/frame/')) &&
			!hasError
				? 1
				: 0;
		return {
			wrapperMode,
			totalMainCount: rootMainCount + childMicrositeLayoutMainCount + childWidgetFrameMainCount
		};
	};

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: true,
			pathname: '/404-not-found',
			hasError: true
		}),
		{ wrapperMode: 'standalone-main', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: true,
			pathname: '/tempe-bicycle-action-group/missing-page',
			hasError: true
		}),
		{ wrapperMode: 'standalone-main', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: true,
			pathname: '/tempe-bicycle-action-group',
			hasError: false
		}),
		{ wrapperMode: 'microsite', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: false,
			pathname: '/ride/widget/frame',
			hasError: false
		}),
		{ wrapperMode: 'standalone-shell', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: false,
			pathname: '/ride/widget/frame/sub',
			hasError: true
		}),
		{ wrapperMode: 'standalone-main', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: false,
			pathname: '/',
			hasError: false
		}),
		{ wrapperMode: 'app-shell', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: false,
			pathname: '/ride/widget/framework',
			hasError: false
		}),
		{ wrapperMode: 'app-shell', totalMainCount: 1 }
	);

	assert.deepEqual(
		countRenderedMainLandmarks({
			isMicrosite: false,
			pathname: '/unknown/three/segments',
			hasError: true
		}),
		{ wrapperMode: 'app-shell', totalMainCount: 1 }
	);

	const rootErrorSource = readFileSync(
		new URL('../../routes/+error.svelte', import.meta.url),
		'utf8'
	);
	assert.equal(/<main\b/i.test(rootErrorSource), false);

	const rootLayoutSource = readFileSync(
		new URL('../../routes/+layout.svelte', import.meta.url),
		'utf8'
	);
	assert.match(rootLayoutSource, /\{:else if layoutWrapperMode === 'standalone-shell'\}\s*<div\b/);

	const widgetFrameSource = readFileSync(
		new URL('../../routes/ride/widget/frame/+page.svelte', import.meta.url),
		'utf8'
	);
	assert.equal((widgetFrameSource.match(/<main\b/g) ?? []).length, 1);
	assert.match(
		widgetFrameSource,
		/<main\s+id="main-content"\s+tabindex=\{-1\}\s+class="widget-body">/
	);
});

test('buildMicrositeRedirectLocation normalizes canonical slugs while preserving subroutes and query strings', () => {
	assert.equal(buildMicrositeRedirectLocation('3feetplease', '/3-feet-please', ''), '/3feetplease');
	assert.equal(
		buildMicrositeRedirectLocation('3feetplease', '/3-feet-please/safety-tips', ''),
		'/3feetplease/safety-tips'
	);
	assert.equal(
		buildMicrositeRedirectLocation(
			'biketempe',
			'/tempe-bicycle-action-group/updates',
			'?q=bylaw&page=2'
		),
		'/biketempe/updates?q=bylaw&page=2'
	);
	assert.equal(
		buildMicrositeRedirectLocation('biketempe', '/tempe-bicycle-action-group//join/', 'tier=free'),
		'/biketempe/join?tier=free'
	);
	assert.equal(buildMicrositeRedirectLocation('---', '/---', '?a=1'), '');
});

test('microsite layout redirects unpublished active 3 Feet Please and subroutes via HTTP 308 without running sub-queries or caching redirects', async () => {
	clearMicrositePageCache();
	const supabaseClient = createMicrositeSupabaseStub(SAMPLE_GROUPS, {
		configs: {
			'group-3fp': buildThreeFeetPleaseSite({ group: SAMPLE_GROUPS[0] })
		}
	});
	const fetchStub = createMicrositeFetchStub();
	/** @type {Record<string, string>[]} */
	const headerCalls = [];

	for (const [siteSlug, requestUrl, expectedLocation] of [
		['3-feet-please', 'https://3fp.org/3-feet-please', '/3feetplease'],
		['3-feet-please', 'https://3fp.org/3-feet-please/safety-tips', '/3feetplease/safety-tips'],
		['3-Feet-Please', 'https://3fp.org/3-Feet-Please/laws?state=az', '/3feetplease/laws?state=az']
	]) {
		/** @type {any} */
		let thrown = null;
		try {
			await loadMicrositeLayout(
				/** @type {any} */ ({
					params: { siteSlug },
					fetch: fetchStub,
					url: new URL(requestUrl),
					locals: {},
					setHeaders: (/** @type {Record<string, string>} */ headers) => headerCalls.push(headers),
					supabaseClient
				})
			);
		} catch (err) {
			thrown = err;
		}

		assert.equal(isRedirect(thrown), true);
		assert.equal(thrown.status, 308);
		assert.equal(thrown.location, expectedLocation);
	}

	assert.deepEqual(supabaseClient.queriedTables, ['groups', 'groups', 'groups']);
	assert.equal(fetchStub.calls.length, 0);
	assert.equal(headerCalls.length, 0);
	assert.equal(getMicrositePageCacheSize(), 0);
});

test('microsite layout preserves subroutes and query parameters on HTTP 308 redirects including mixed-case and lowercase alias slugs', async () => {
	clearMicrositePageCache();
	const supabaseClient = createMicrositeSupabaseStub(SAMPLE_GROUPS);
	const fetchStub = createMicrositeFetchStub();

	const redirectCases = [
		{
			siteSlug: 'tempe-bicycle-action-group',
			requestUrl: 'https://3fp.org/tempe-bicycle-action-group/updates?q=bylaw&page=2',
			expectedLocation: '/biketempe/updates?q=bylaw&page=2'
		},
		{
			siteSlug: 'tempe-bicycle-action-group',
			requestUrl: 'https://3fp.org/tempe-bicycle-action-group/join',
			expectedLocation: '/biketempe/join'
		},
		{
			siteSlug: 'tempe-bicycle-action-group',
			requestUrl: 'https://3fp.org/tempe-bicycle-action-group/assets?bucket=docs',
			expectedLocation: '/biketempe/assets?bucket=docs'
		},
		{
			siteSlug: 'tempe-bicycle-action-group',
			requestUrl: 'https://3fp.org/tempe-bicycle-action-group/gallery',
			expectedLocation: '/biketempe/gallery'
		},
		{
			siteSlug: 'BikeTempe',
			requestUrl: 'https://3fp.org/BikeTempe/updates?q=bylaw',
			expectedLocation: '/biketempe/updates?q=bylaw'
		},
		{
			siteSlug: 'Tempe-Bicycle-Action-Group',
			requestUrl: 'https://3fp.org/Tempe-Bicycle-Action-Group',
			expectedLocation: '/biketempe'
		},
		{
			siteSlug: 'brazosport-bicycle-club-lake-jackson-tx',
			requestUrl: 'https://3fp.org/brazosport-bicycle-club-lake-jackson-tx',
			expectedLocation: '/brazosportbicycleclublakejacksontx'
		},
		{
			siteSlug: 'oldveloclub',
			requestUrl: 'https://3fp.org/oldveloclub/updates?q=route',
			expectedLocation: '/newveloclub/updates?q=route'
		}
	];

	for (const { siteSlug, requestUrl, expectedLocation } of redirectCases) {
		/** @type {any} */
		let thrown = null;
		try {
			await loadMicrositeLayout(
				/** @type {any} */ ({
					params: { siteSlug },
					fetch: fetchStub,
					url: new URL(requestUrl),
					locals: {},
					setHeaders: () => {},
					supabaseClient
				})
			);
		} catch (err) {
			thrown = err;
		}

		assert.equal(isRedirect(thrown), true, `expected redirect for ${requestUrl}`);
		assert.equal(thrown.status, 308);
		assert.equal(thrown.location, expectedLocation);
	}

	assert.equal(getMicrositePageCacheSize(), 0);
});

test('club microsite redirects from hyphenated slug to canonical path where Follow links target /<microsite_slug>/join', async () => {
	clearMicrositePageCache();
	const supabaseClient = createMicrositeSupabaseStub(SAMPLE_GROUPS, {
		ownerCounts: { 'group-reston': 1 }
	});
	const fetchStub = createMicrositeFetchStub({
		membershipBySlug: {
			'reston-bike-club-reston-va': {
				program: { id: 'prog-reston', enabled: true, cta_label: 'Follow' },
				tiers: [{ id: 'tier-free', name: 'Community Follower', price_cents: 0 }],
				form_fields: []
			}
		}
	});

	await assert.rejects(
		async () => {
			await loadMicrositeLayout(
				/** @type {any} */ ({
					params: { siteSlug: 'reston-bike-club-reston-va' },
					fetch: fetchStub,
					url: new URL('https://3fp.org/reston-bike-club-reston-va'),
					locals: {},
					setHeaders: () => {},
					supabaseClient
				})
			);
		},
		(/** @type {any} */ thrown) => {
			assert.equal(isRedirect(thrown), true);
			assert.equal(thrown.status, 308);
			assert.equal(thrown.location, '/restonbikeclubrestonva');
			return true;
		}
	);

	/** @type {Record<string, string>} */
	const recordedHeaders = {};
	const canonicalResult = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: 'restonbikeclubrestonva' },
			fetch: fetchStub,
			url: new URL('https://3fp.org/restonbikeclubrestonva'),
			locals: {},
			setHeaders: (/** @type {Record<string, string>} */ headers) => {
				Object.assign(recordedHeaders, headers);
			},
			supabaseClient
		})
	);

	assert.equal(canonicalResult.isMicrosite, true);
	assert.equal(canonicalResult.site.basePath, '/restonbikeclubrestonva');
	assert.ok(recordedHeaders['cache-control']?.includes('public'));
	const followAction = canonicalResult.site.actions.find(
		(/** @type {any} */ action) => action.label === 'Follow'
	);
	assert.ok(followAction, 'expected Follow action on canonical microsite');
	assert.equal(followAction.href, '/restonbikeclubrestonva/join');
});

test('canonical microsite slugs, matching-slug groups, and host-mounted custom domains return HTTP 200 without unwanted redirects', async () => {
	clearMicrositePageCache();
	const supabaseClient = createMicrositeSupabaseStub(SAMPLE_GROUPS, {
		ownerCounts: { 'group-tbag': 1, 'group-bullshifters': 1 }
	});
	const fetchStub = createMicrositeFetchStub({
		membershipBySlug: {
			'tempe-bicycle-action-group': {
				program: { id: 'prog-tbag', enabled: true, cta_label: 'Follow' },
				tiers: [{ id: 'tier-tbag', name: 'Member', price_cents: 0 }],
				form_fields: []
			}
		}
	});

	const canonicalTbag = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: 'biketempe' },
			fetch: fetchStub,
			url: new URL('https://3fp.org/biketempe'),
			locals: {},
			setHeaders: () => {},
			supabaseClient
		})
	);
	assert.equal(canonicalTbag.site.basePath, '/biketempe');

	const matchingBullshifters = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: 'bullshifters' },
			fetch: fetchStub,
			url: new URL('https://3fp.org/bullshifters'),
			locals: {},
			setHeaders: () => {},
			supabaseClient
		})
	);
	assert.equal(matchingBullshifters.site.basePath, '/bullshifters');

	const customDomainHome = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: 'biketempe' },
			fetch: fetchStub,
			url: new URL('https://biketempe.org/'),
			locals: {
				micrositeSlug: 'biketempe',
				micrositePublicPathname: '/'
			},
			setHeaders: () => {},
			supabaseClient
		})
	);
	assert.equal(customDomainHome.isHostMounted, true);
	assert.equal(customDomainHome.resolvedMicrositeSlug, 'biketempe');
	assert.equal(customDomainHome.site.isHostMounted, true);
	assert.equal(customDomainHome.site.basePath, '');
	const hostFollowAction = customDomainHome.site.actions.find(
		(/** @type {any} */ action) => action.label === 'Follow'
	);
	assert.equal(hostFollowAction?.href, '/join');

	const unregisteredIpv6Preview = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: 'biketempe' },
			fetch: fetchStub,
			url: new URL('http://[::1]:5173/biketempe/assets'),
			locals: {},
			setHeaders: () => {},
			supabaseClient
		})
	);
	assert.equal(unregisteredIpv6Preview.isHostMounted, false);
	assert.equal(unregisteredIpv6Preview.resolvedMicrositeSlug, null);
	assert.equal(unregisteredIpv6Preview.site.isHostMounted, false);
	assert.equal(unregisteredIpv6Preview.site.basePath, '/biketempe');
	const previewFollowAction = unregisteredIpv6Preview.site.actions.find(
		(/** @type {any} */ action) => action.label === 'Follow'
	);
	assert.equal(previewFollowAction?.href, '/biketempe/join');

	// Verify micrositePageCacheKey isolates isHostMounted on identical origin + pathname
	const hostMountedSameOrigin = await loadGroupMicrosite({
		siteSlug: 'biketempe',
		fetch: fetchStub,
		url: new URL('https://3fp.org/biketempe'),
		publicPathname: '/biketempe',
		isHostMounted: true,
		supabaseClient
	});
	assert.equal(hostMountedSameOrigin.basePath, '');
	assert.equal(canonicalTbag.site.basePath, '/biketempe');
});

test('unmatched microsite slugs throw HTTP 404 without caching misses', async () => {
	clearMicrositePageCache();
	const supabaseClient = createMicrositeSupabaseStub(SAMPLE_GROUPS);
	const fetchStub = createMicrositeFetchStub();

	for (const missingSlug of ['missing-cycling-club', '---']) {
		/** @type {any} */
		let thrown = null;
		try {
			await loadMicrositeLayout(
				/** @type {any} */ ({
					params: { siteSlug: missingSlug },
					fetch: fetchStub,
					url: new URL(`https://3fp.org/${missingSlug}`),
					locals: {},
					setHeaders: () => {},
					supabaseClient
				})
			);
		} catch (err) {
			thrown = err;
		}

		assert.equal(isHttpError(thrown), true);
		assert.equal(thrown.status, 404);
		assert.equal(thrown.body?.message, 'Microsite not found.');
	}

	assert.equal(getMicrositePageCacheSize(), 0);
});

test('buildMicrositeUrl resolves included microsite addresses to https://3fp.org/<slug> instead of dead 3fp.bike hosts', () => {
	assert.equal(buildMicrositeUrl('metro-cycling'), 'https://3fp.org/metrocycling');
	assert.equal(
		buildMicrositeUrl('metro-cycling', 'https://3fp.org/groups/metro-cycling/manage/presence'),
		'https://3fp.org/metrocycling'
	);
	assert.equal(
		buildMicrositeUrl('metro-cycling', 'https://metrocycling.3fp.bike/rides'),
		'https://3fp.org/metrocycling'
	);
	assert.equal(
		buildMicrositeUrl('metro-cycling', 'http://localhost:5173/groups/metro-cycling'),
		'http://localhost:5173/metrocycling'
	);
	assert.equal(
		buildMicrositeUrl('metro-cycling', 'http://metrocycling.localhost:5173/'),
		'http://localhost:5173/metrocycling'
	);
	assert.equal(
		buildMicrositeUrl('metro-cycling', 'https://metro-cycling.org'),
		'https://3fp.org/metrocycling'
	);
});

test('host-mounted microsites skip reserved platform paths in reroute and server handle so /donate, /ride/widget/frame, /ride/*, and /groups/[slug]/* return HTTP 200', async () => {
	const { reroute } = await import('../../hooks.js');
	const { handle } = await import('../../hooks.server.js');

	const reservedPaths = [
		'/donate',
		'/ride/widget/frame',
		'/ride/saturday-social',
		'/groups/metro-cycling/membership',
		'/groups/metro-cycling/news',
		'/volunteer/groups/metro-cycling',
		'/learn',
		'/merch',
		'/profile',
		'/roadid/ABC12345',
		'/auth/login',
		'/admin'
	];

	for (const host of ['https://metro-cycling.3fp.bike', 'https://metrocycling.org']) {
		for (const reservedPath of reservedPaths) {
			assert.equal(shouldSkipMicrositeRouting(reservedPath), true, reservedPath);

			let resolveFetchCalled = false;
			const rerouted = await reroute({
				url: new URL(reservedPath, host),
				fetch: async () => {
					resolveFetchCalled = true;
					return new Response(JSON.stringify({ slug: 'metro-cycling' }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
			});
			assert.equal(rerouted, undefined, `${host}${reservedPath} must bypass microsite reroute`);
			assert.equal(resolveFetchCalled, false);

			/** @type {Record<string, any>} */
			const locals = {};
			const requestUrl = new URL(reservedPath, host);
			const response = await handle(
				/** @type {any} */ ({
					event: {
						url: requestUrl,
						request: new Request(requestUrl.toString(), {
							headers: { host: requestUrl.host }
						}),
						locals,
						route: { id: reservedPath }
					},
					resolve: async () => new Response('ok', { status: 200 })
				})
			);
			assert.equal(response.status, 200);
			assert.equal(locals.micrositeSlug, undefined);
		}
	}

	assert.equal(shouldSkipMicrositeRouting('/'), false);
	assert.equal(shouldSkipMicrositeRouting('/join'), false);
	assert.equal(shouldSkipMicrositeRouting('/about-club'), false);
});
