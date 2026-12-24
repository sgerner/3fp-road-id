import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	applyGroupSearchFilter,
	buildCoordinateBounds,
	buildSearchQueryText,
	expandStateCandidates,
	isPostalCodeQuery,
	resolvePostalGeocodeBounds,
	resolveStandaloneStateCandidates
} from './groupSearch.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VIRTUAL_GROUP_SEARCH_SUPABASE = 'virtual:group-search-test-supabase';
const VIRTUAL_GROUP_SEARCH_GEOCODING = 'virtual:group-search-test-geocoding';

/** @type {{ supabase: any, searchGeocode: any }} */
const loaderTestRuntime = {
	supabase: null,
	searchGeocode: async () => []
};
/** @type {any} */ (globalThis).__GROUP_SEARCH_LOADER_TEST_RUNTIME__ = loaderTestRuntime;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return { url: VIRTUAL_GROUP_SEARCH_SUPABASE, shortCircuit: true };
		}
		if (specifier === '#lib/server/geocoding' || specifier === '#lib/server/geocoding.js') {
			return { url: VIRTUAL_GROUP_SEARCH_GEOCODING, shortCircuit: true };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return { url: pathToFileURL(candidate).href, shortCircuit: true };
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === VIRTUAL_GROUP_SEARCH_SUPABASE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const supabase = new Proxy({}, {
						get(_target, prop) {
							const active = globalThis.__GROUP_SEARCH_LOADER_TEST_RUNTIME__?.supabase;
							const value = active?.[prop];
							return typeof value === 'function' ? value.bind(active) : value;
						}
					});
				`
			};
		}
		if (url === VIRTUAL_GROUP_SEARCH_GEOCODING) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export async function searchGeocode(...args) {
						return globalThis.__GROUP_SEARCH_LOADER_TEST_RUNTIME__.searchGeocode(...args);
					}
				`
			};
		}
		return nextLoad(url, context);
	}
});

function createMockQueryBuilder() {
	const calls = [];
	const builder = {
		calls,
		textSearch(column, query, options) {
			calls.push({ op: 'textSearch', column, query, options });
			return builder;
		},
		or(filters) {
			calls.push({ op: 'or', filters });
			return builder;
		},
		not(column, operator, value) {
			calls.push({ op: 'not', column, operator, value });
			return builder;
		},
		gte(column, value) {
			calls.push({ op: 'gte', column, value });
			return builder;
		},
		lte(column, value) {
			calls.push({ op: 'lte', column, value });
			return builder;
		}
	};
	return builder;
}

test('preserves unstemmed city queries and applies simple tsquery configuration', () => {
	assert.equal(buildSearchQueryText('Los Angeles'), 'los & angeles');
	assert.equal(buildSearchQueryText('Montréal'), 'montreal');
	assert.equal(buildSearchQueryText('St. Louis'), '(st | saint) & louis');

	const query = createMockQueryBuilder();
	applyGroupSearchFilter(query, { q: 'Los Angeles' });
	assert.deepEqual(query.calls, [
		{
			op: 'textSearch',
			column: 'search_document',
			query: 'los & angeles',
			options: { config: 'simple' }
		}
	]);
});

test('expands unstemmed category and discipline synonyms with conjunctive precedence', () => {
	const advocacyQuery = buildSearchQueryText('advocacy');
	assert.match(advocacyQuery, /^\(advocacy \| /);
	assert.match(advocacyQuery, /\badvocate\b/);
	assert.match(advocacyQuery, /\badvocates\b/);
	assert.match(advocacyQuery, /\bactivism\b/);
	assert.match(advocacyQuery, /\bcampaign\b/);
	assert.match(advocacyQuery, /\bnonprofit\b/);

	const commuterQuery = buildSearchQueryText('commuter');
	assert.match(commuterQuery, /\bcommute\b/);
	assert.match(commuterQuery, /\bcommuter\b/);
	assert.match(commuterQuery, /\bcommuters\b/);
	assert.match(commuterQuery, /\bcommuting\b/);

	const mtbQuery = buildSearchQueryText('mtb');
	assert.match(mtbQuery, /\bmountain\b/);
	assert.match(mtbQuery, /\btrail\b/);
	assert.match(mtbQuery, /\btrails\b/);

	const multiwordQuery = buildSearchQueryText('Tempe Bicycle Action Group');
	assert.equal(
		multiwordQuery,
		'tempe & (bicycle | bike | bikes | bicycles | biking | bicycling | cycling | cyclist | cyclists) & action & (group | club | clubs | groups | community | communities | team | teams | coalition | coalitions | alliance | alliances)'
	);

	const query = createMockQueryBuilder();
	applyGroupSearchFilter(query, { q: 'advocacy' });
	assert.equal(query.calls.length, 1);
	assert.equal(query.calls[0].op, 'textSearch');
	assert.deepEqual(query.calls[0].options, { config: 'simple' });
});

test('expands plural directory synonyms, bidirectional pairs, and regular English plurals without mangling place names', () => {
	const coalitionsQuery = buildSearchQueryText('coalitions');
	assert.match(coalitionsQuery, /^\(coalitions \| coalition \| /);
	assert.match(coalitionsQuery, /\bclub\b/);
	assert.match(coalitionsQuery, /\balliance\b/);
	assert.match(coalitionsQuery, /\balliances\b/);
	assert.match(coalitionsQuery, /\badvocacy\b/);
	assert.match(coalitionsQuery, /\bnonprofit\b/);
	assert.match(coalitionsQuery, /\bnonprofits\b/);

	const coalitionQuery = buildSearchQueryText('coalition');
	assert.match(coalitionQuery, /\bcoalitions\b/);
	assert.match(coalitionQuery, /\balliances\b/);
	assert.match(coalitionQuery, /\bnonprofits\b/);

	const alliancesQuery = buildSearchQueryText('alliances');
	assert.match(alliancesQuery, /^\(alliances \| alliance \| /);
	assert.match(alliancesQuery, /\bclub\b/);
	assert.match(alliancesQuery, /\bcoalition\b/);
	assert.match(alliancesQuery, /\bcoalitions\b/);

	const nonprofitsQuery = buildSearchQueryText('nonprofits');
	assert.match(nonprofitsQuery, /^\(nonprofits \| nonprofit \| /);
	assert.match(nonprofitsQuery, /\badvocacy\b/);
	assert.match(nonprofitsQuery, /\bcoalition\b/);
	assert.match(nonprofitsQuery, /\bcoalitions\b/);

	for (const term of ['coops', 'cooperatives', 'collectives', 'workshops']) {
		const query = buildSearchQueryText(term);
		assert.match(query, /\bcoop\b/);
		assert.match(query, /\bcoops\b/);
		assert.match(query, /\bcooperative\b/);
		assert.match(query, /\bcooperatives\b/);
		assert.match(query, /\bcollective\b/);
		assert.match(query, /\bcollectives\b/);
		assert.match(query, /\bworkshop\b/);
		assert.match(query, /\bworkshops\b/);
	}

	assert.equal(buildSearchQueryText('league'), '(league | leagues)');
	assert.equal(buildSearchQueryText('leagues'), '(leagues | league)');
	assert.equal(buildSearchQueryText('association'), '(association | associations)');
	assert.equal(buildSearchQueryText('associations'), '(associations | association)');
	assert.equal(buildSearchQueryText('chapter'), '(chapter | chapters)');
	assert.equal(buildSearchQueryText('chapters'), '(chapters | chapter)');
	assert.equal(buildSearchQueryText('organization'), '(organization | organizations)');
	assert.equal(buildSearchQueryText('organizations'), '(organizations | organization)');

	// Regular morphological singularization for unlisted plurals
	assert.equal(buildSearchQueryText('rallies'), '(rallies | rally)');
	assert.equal(buildSearchQueryText('coaches'), '(coaches | coach)');
	assert.equal(buildSearchQueryText('crashes'), '(crashes | crash)');
	assert.equal(buildSearchQueryText('boxes'), '(boxes | box)');
	assert.equal(buildSearchQueryText('waltzes'), '(waltzes | waltz)');
	assert.equal(buildSearchQueryText('classes'), '(classes | class)');
	assert.equal(buildSearchQueryText('velodromes'), '(velodromes | velodrome)');

	// Protected place names, excluded endings, digits, and short tokens remain unstemmed
	assert.equal(buildSearchQueryText('Los Angeles'), 'los & angeles');
	assert.equal(buildSearchQueryText('St. Louis'), '(st | saint) & louis');
	assert.equal(buildSearchQueryText('Indianapolis'), 'indianapolis');
	assert.equal(buildSearchQueryText('Texas'), '(texas | tx)');
	assert.equal(buildSearchQueryText('Kansas'), '(kansas | ks)');
	assert.equal(buildSearchQueryText('Massachusetts'), '(massachusetts | ma)');
	assert.equal(buildSearchQueryText('mechanics'), 'mechanics');
	assert.equal(buildSearchQueryText('cross'), 'cross');
	assert.equal(buildSearchQueryText('campus'), 'campus');
	assert.equal(buildSearchQueryText('carlos'), 'carlos');
	assert.equal(buildSearchQueryText('3fp2s'), '3fp2s');
});

test('sanitizes punctuation, quotes, operators, and edge hyphens before to_tsquery', () => {
	assert.equal(buildSearchQueryText('"Tempe" (Action) & !--- -foo- :*<>'), 'tempe & action & foo');
	assert.equal(buildSearchQueryText('--- !!! ???'), '');
	assert.equal(buildSearchQueryText('a'), 'a');
});

test('expands Delaware, DE, and multi-word state names while matching standalone codes against state_region', () => {
	assert.equal(buildSearchQueryText('Delaware'), '(delaware | de)');
	assert.equal(buildSearchQueryText('DE'), '(de | delaware)');
	assert.equal(buildSearchQueryText('New York'), '(new <-> york | ny)');
	assert.equal(
		buildSearchQueryText('clubs in North Carolina'),
		'(clubs | club | group | groups | community | communities | team | teams | coalition | coalitions | alliance | alliances) & (north <-> carolina | nc)'
	);

	assert.deepEqual(resolveStandaloneStateCandidates('', 'DE'), ['DE', 'Delaware']);
	assert.deepEqual(expandStateCandidates('US', 'Delaware'), ['Delaware', 'DELAWARE', 'DE']);
	assert.deepEqual(resolveStandaloneStateCandidates('AU', 'WA'), ['WA', 'Western Australia']);
	assert.deepEqual(resolveStandaloneStateCandidates('US', 'WA'), ['WA', 'Washington']);

	const stateNameQuery = createMockQueryBuilder();
	applyGroupSearchFilter(stateNameQuery, { q: 'Delaware' });
	assert.deepEqual(stateNameQuery.calls, [
		{
			op: 'textSearch',
			column: 'search_document',
			query: '(delaware | de)',
			options: { config: 'simple' }
		}
	]);

	const stateCodeQuery = createMockQueryBuilder();
	applyGroupSearchFilter(stateCodeQuery, { q: 'DE' });
	assert.deepEqual(stateCodeQuery.calls, [
		{
			op: 'or',
			filters: 'state_region.ilike.DE,state_region.ilike.Delaware'
		}
	]);
});

test('preserves standalone and uppercase IN, OR, and ON as plain tsquery lexemes', () => {
	assert.equal(buildSearchQueryText('IN'), '(in | indiana)');
	assert.equal(buildSearchQueryText('OR'), '(or | oregon)');
	assert.equal(buildSearchQueryText('ON'), '(on | ontario)');
	assert.equal(buildSearchQueryText('Portland, OR'), 'portland & (or | oregon)');
	assert.equal(buildSearchQueryText('Indianapolis, IN'), 'indianapolis & (in | indiana)');
	assert.equal(buildSearchQueryText('Toronto, ON'), 'toronto & (on | ontario)');

	const indianaQuery = createMockQueryBuilder();
	applyGroupSearchFilter(indianaQuery, { q: 'IN' });
	assert.deepEqual(indianaQuery.calls, [
		{
			op: 'or',
			filters: 'state_region.ilike.IN,state_region.ilike.Indiana'
		}
	]);

	const oregonQuery = createMockQueryBuilder();
	applyGroupSearchFilter(oregonQuery, { q: 'OR' });
	assert.deepEqual(oregonQuery.calls, [
		{
			op: 'or',
			filters: 'state_region.ilike.OR,state_region.ilike.Oregon'
		}
	]);
});

test('strips lowercase stop words including in, or, and on inside multi-word phrases', () => {
	const seattleClubs = buildSearchQueryText('clubs in seattle');
	assert.ok(!/\bindiana\b/.test(seattleClubs));
	assert.ok(!/\bin\b/.test(seattleClubs));
	assert.match(seattleClubs, /\bseattle$/);

	const roadOrGravel = buildSearchQueryText('road or gravel');
	assert.ok(!/\boregon\b/.test(roadOrGravel));
	assert.ok(!/\bor\b/.test(roadOrGravel));
});

test('handles postal queries, geocoding fallback bounds, USA retry, and short timeouts', async () => {
	assert.equal(isPostalCodeQuery('85281'), true);
	assert.equal(isPostalCodeQuery('85281-1234', 'US'), true);
	assert.equal(isPostalCodeQuery('M5V 3L9', 'CA'), true);
	assert.equal(isPostalCodeQuery('SW1A 1AA', 'GB'), true);
	assert.equal(isPostalCodeQuery('Los Angeles'), false);

	assert.equal(buildSearchQueryText('85281'), '85281');
	assert.equal(buildSearchQueryText('85281-1234'), '(85281-1234 | 85281)');
	assert.equal(buildSearchQueryText('M5V 3L9'), '(m5v <-> 3l9 | m5v3l9)');

	const seenQueries = [];
	const bounds = await resolvePostalGeocodeBounds('85281-1234', {
		country: 'US',
		radiusMiles: 25,
		geocode: async (q, opts) => {
			seenQueries.push({ q, countryCodes: opts.countryCodes });
			if (q === '85281-1234') return [];
			return [{ label: 'Tempe, AZ 85281, USA', latitude: 33.4255, longitude: -111.94 }];
		}
	});
	assert.deepEqual(seenQueries, [
		{ q: '85281-1234', countryCodes: 'us' },
		{ q: '85281, USA', countryCodes: 'us' }
	]);
	assert.ok(bounds);
	assert.equal(bounds.latitude, 33.4255);
	assert.equal(bounds.longitude, -111.94);
	assert.ok(bounds.minLat < 33.4255 && bounds.maxLat > 33.4255);
	assert.ok(bounds.minLng < -111.94 && bounds.maxLng > -111.94);

	const fallbackQuery = createMockQueryBuilder();
	applyGroupSearchFilter(fallbackQuery, {
		q: '85281',
		postalBounds: buildCoordinateBounds(33.4255, -111.94, 25)
	});
	assert.deepEqual(
		fallbackQuery.calls.map((entry) => entry.op),
		['not', 'not', 'gte', 'lte', 'gte', 'lte']
	);

	let signalAborted = false;
	const start = Date.now();
	const timedOut = await resolvePostalGeocodeBounds('85281', {
		timeoutMs: 40,
		fetchImpl: (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => {
					signalAborted = true;
					reject(new Error('Aborted'));
				});
			}),
		geocode: (_q, { fetchImpl }) => fetchImpl('https://nominatim.openstreetmap.org/search')
	});
	const elapsed = Date.now() - start;
	assert.equal(timedOut, null);
	assert.equal(signalAborted, true);
	assert.ok(elapsed < 500, `Expected fast timeout, took ${elapsed}ms`);
});

test('groups loader clamps PGRST103 pages, proximity pages, and normalizes directory region counts', async () => {
	const { load } = await import('../../routes/groups/+page.server.js');

	const sampleGroups = [
		{ id: 'g1', slug: 'alpha', name: 'Alpha', country: 'US', state_region: 'Arizona' },
		{ id: 'g2', slug: 'beta', name: 'Beta', country: 'US', state_region: 'AZ' },
		{ id: 'g3', slug: 'gamma', name: 'Gamma', country: 'US', state_region: 'California' }
	];

	/**
	 * @param {{
	 *   listRows?: any[],
	 *   statsRows?: any[] | null,
	 *   statsError?: any,
	 *   nearbyRows?: any[] | null,
	 *   postalRows?: any[] | null,
	 *   filterJunctionRows?: any[] | null
	 * }} [options]
	 */
	function createMockSupabase({
		listRows = sampleGroups,
		statsRows = null,
		statsError = null,
		nearbyRows = null,
		postalRows = null,
		filterJunctionRows = null
	} = {}) {
		/** @type {any[]} */
		const recordedQueries = [];
		const client = {
			recordedQueries,
			rpc(fnName, params) {
				recordedQueries.push({ op: 'rpc', fnName, params });
				return Promise.resolve({
					data: nearbyRows || [],
					error: null
				});
			},
			from(table) {
				/** @type {any} */
				const state = {
					table,
					columns: '',
					selectOptions: undefined,
					range: null,
					textSearch: null,
					inFilter: null,
					bounds: false
				};
				const builder = {
					select(columns, options) {
						state.columns = columns;
						state.selectOptions = options;
						return builder;
					},
					order() {
						return builder;
					},
					neq() {
						return builder;
					},
					eq() {
						return builder;
					},
					or() {
						return builder;
					},
					in(column, values) {
						state.inFilter = { column, values };
						return builder;
					},
					not() {
						state.bounds = true;
						return builder;
					},
					gte() {
						state.bounds = true;
						return builder;
					},
					lte() {
						state.bounds = true;
						return builder;
					},
					textSearch(column, query, options) {
						state.textSearch = { column, query, options };
						return builder;
					},
					range(from, to) {
						state.range = [from, to];
						return builder;
					},
					limit() {
						return builder;
					},
					then(resolve, reject) {
						recordedQueries.push({ ...state });
						const execute = () => {
							if (
								table === 'skill_levels' ||
								table === 'group_types' ||
								table === 'audience_focuses' ||
								table === 'riding_disciplines'
							) {
								return { data: [], error: null };
							}
							if (table === 'group_x_group_types') {
								if (filterJunctionRows !== null && state.inFilter?.column === 'group_type_id') {
									return { data: filterJunctionRows, error: null };
								}
								return { data: [], error: null };
							}
							if (table === 'groups') {
								if (state.columns.includes('zip_code')) {
									if (statsError) {
										return { data: null, error: statsError, count: null };
									}
									const rows = statsRows || [];
									return { data: rows, error: null, count: rows.length };
								}
								const activeRows = state.bounds && postalRows ? postalRows : listRows;
								if (state.selectOptions?.head === true) {
									return { data: null, error: null, count: activeRows.length };
								}
								if (state.columns === 'id, name') {
									const [from, to] = state.range || [0, activeRows.length - 1];
									return {
										data: activeRows.slice(from, to + 1).map((r) => ({ id: r.id, name: r.name })),
										error: null,
										count: activeRows.length
									};
								}
								if (state.inFilter?.column === 'id') {
									const idSet = new Set(state.inFilter.values);
									return {
										data: activeRows.filter((r) => idSet.has(r.id)),
										error: null
									};
								}
								const [from, to] = state.range || [0, 23];
								if (from >= activeRows.length && (activeRows.length > 0 || from > 0)) {
									return {
										data: null,
										count: null,
										status: 416,
										error: { code: 'PGRST103', message: 'Requested range not satisfiable' }
									};
								}
								return {
									data: activeRows.slice(from, to + 1),
									count: activeRows.length,
									status: 200,
									error: null
								};
							}
							return { data: [], error: null };
						};
						return Promise.resolve(execute()).then(resolve, reject);
					}
				};
				return builder;
			}
		};
		return client;
	}

	/**
	 * @param {string} href
	 * @param {Record<string, any>} [locals]
	 */
	function runLoad(href, locals = {}) {
		return load(
			/** @type {any} */ ({
				url: new URL(href),
				fetch: globalThis.fetch,
				locals,
				setHeaders: () => {}
			})
		);
	}

	// 1. Fallback region count normalizes 'Arizona' and 'AZ' when stats fetch errors (cache resets)
	loaderTestRuntime.supabase = createMockSupabase({
		listRows: sampleGroups.slice(0, 2),
		statsError: new Error('stats unavailable')
	});
	const fallbackRes = await runLoad('https://3fp.org/groups?sort=name');
	assert.equal(fallbackRes.regionCount, 1);

	// 2. Directory stats selects 'country, state_region' and merges 'Arizona' + 'AZ'
	const statsClient = createMockSupabase({
		listRows: sampleGroups,
		statsRows: [
			{ country: 'US', state_region: 'Arizona' },
			{ country: 'US', state_region: 'AZ' },
			{ country: 'US', state_region: 'California' },
			{ country: 'US', state_region: 'CA' },
			{ country: 'CA', state_region: 'Ontario' },
			{ country: 'CA', state_region: 'ON' }
		]
	});
	loaderTestRuntime.supabase = statsClient;
	const statsRes = await runLoad('https://3fp.org/groups?page=45&limit=2&sort=name');
	assert.equal(statsRes.error, null);
	assert.equal(statsRes.totalGroups, 3);
	assert.equal(statsRes.filters.page, 2);
	assert.deepEqual(
		statsRes.groups.map((g) => g.slug),
		['gamma']
	);
	assert.equal(statsRes.regionCount, 3);
	assert.ok(
		statsClient.recordedQueries.some(
			(q) =>
				q.table === 'groups' &&
				q.columns.includes('zip_code') &&
				q.columns.includes('country') &&
				q.columns.includes('state_region')
		)
	);
	assert.ok(
		statsClient.recordedQueries.some((q) => q.table === 'groups' && q.selectOptions?.head === true)
	);

	// Expired stats are served immediately and replaced for the next request.
	const realNow = Date.now.bind(Date);
	const clock = mock.method(Date, 'now', () => realNow() + 6 * 60_000);
	try {
		loaderTestRuntime.supabase = createMockSupabase({
			listRows: [{ ...sampleGroups[0], latitude: 33.4, longitude: -111.9, description: 'Long' }],
			statsRows: [{ country: 'US', state_region: 'AZ' }]
		});
		const staleRes = await runLoad('https://3fp.org/groups?view=map&sort=name');
		assert.equal(staleRes.regionCount, 3);
		assert.equal(staleRes.mapPoints[0].name, 'Alpha');
		assert.ok(!('description' in staleRes.mapPoints[0]));
		await new Promise((resolve) => setImmediate(resolve));
		const freshRes = await runLoad('https://3fp.org/groups?sort=name');
		assert.equal(freshRes.regionCount, 1);
	} finally {
		clock.mock.restore();
	}

	// 3. PGRST103 with 0 matches clamps to page 1 without error and allows postal geocode fallback
	loaderTestRuntime.searchGeocode = async () => [
		{ label: 'Tempe, AZ 85281, USA', latitude: 33.4255, longitude: -111.94 }
	];
	loaderTestRuntime.supabase = createMockSupabase({
		listRows: [],
		postalRows: [sampleGroups[0]]
	});
	const postalLatePageRes = await runLoad(
		'https://3fp.org/groups?q=85281&page=5&limit=2&sort=name'
	);
	assert.equal(postalLatePageRes.error, null);
	assert.equal(postalLatePageRes.totalGroups, 1);
	assert.equal(postalLatePageRes.filters.page, 1);
	assert.deepEqual(
		postalLatePageRes.groups.map((g) => g.slug),
		['alpha']
	);

	// 4. Zero-match non-postal late page returns empty page 1 without error
	loaderTestRuntime.supabase = createMockSupabase({ listRows: [] });
	const zeroLatePageRes = await runLoad(
		'https://3fp.org/groups?q=nonexistent&page=9&limit=2&sort=name'
	);
	assert.equal(zeroLatePageRes.error, null);
	assert.equal(zeroLatePageRes.totalGroups, 0);
	assert.equal(zeroLatePageRes.filters.page, 1);
	assert.deepEqual(zeroLatePageRes.groups, []);

	// 5. Proximity-ordered page clamps orderedIds slicing and filters.page
	loaderTestRuntime.supabase = createMockSupabase({
		listRows: sampleGroups,
		nearbyRows: [sampleGroups[2], sampleGroups[0]]
	});
	const proximityRes = await runLoad('https://3fp.org/groups?page=10&limit=2&sort=proximity', {
		visitorLocation: {
			hasLocalScope: true,
			latitude: 33.4255,
			longitude: -111.94,
			city: 'Tempe',
			region: 'AZ',
			country: 'US',
			label: 'Tempe, AZ',
			source: 'approximate'
		}
	});
	assert.equal(proximityRes.proximityActive, true);
	assert.equal(proximityRes.error, null);
	assert.equal(proximityRes.totalGroups, 3);
	assert.equal(proximityRes.filters.page, 2);
	assert.deepEqual(
		proximityRes.groups.map((g) => g.slug),
		['beta']
	);

	// 6. Early empty filterIds return clamps filters.page to 1
	loaderTestRuntime.supabase = createMockSupabase({
		listRows: sampleGroups,
		filterJunctionRows: []
	});
	const emptyFilterRes = await runLoad(
		'https://3fp.org/groups?group_type_ids=999&page=8&sort=name'
	);
	assert.equal(emptyFilterRes.error, null);
	assert.equal(emptyFilterRes.totalGroups, 0);
	assert.equal(emptyFilterRes.filters.page, 1);
});

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;
test(
	'search_document migration indexes zip_code and specific_meeting_point_address with simple config',
	{ skip: !databaseUrl },
	() => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `group_search_test_${process.pid}`;
		const run = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			});
		run(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		run(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		try {
			run(
				url.toString(),
				`
				create table public.groups (
					id uuid primary key,
					slug text unique not null,
					name text not null,
					tagline text,
					description text,
					membership_info text,
					service_area_description text,
					city text,
					state_region text not null,
					country text not null,
					zip_code text,
					specific_meeting_point_address text,
					is_published boolean not null default true,
					search_document tsvector
				);

				create or replace function public.groups_build_search_document(
					group_name text,
					group_tagline text,
					group_description text,
					group_membership_info text,
					group_service_area_description text,
					group_city text,
					group_state_region text,
					group_country text
				)
				returns tsvector
				language sql
				stable
				set search_path to 'public'
				as $function$
					select
						setweight(to_tsvector('simple', coalesce(group_name, '')), 'A') ||
						setweight(to_tsvector('simple', coalesce(group_tagline, '')), 'A') ||
						setweight(to_tsvector('simple', coalesce(group_description, '')), 'B') ||
						setweight(to_tsvector('simple', coalesce(group_membership_info, '')), 'B') ||
						setweight(to_tsvector('simple', coalesce(group_service_area_description, '')), 'B') ||
						setweight(to_tsvector('simple', coalesce(group_city, '')), 'C') ||
						setweight(to_tsvector('simple', coalesce(group_state_region, '')), 'C') ||
						setweight(to_tsvector('simple', coalesce(group_country, '')), 'C');
				$function$;

				insert into public.groups (
					id, slug, name, description, city, state_region, country, zip_code, specific_meeting_point_address
				) values
					('00000000-0000-0000-0000-000000000001', 'la-wheelmen', 'LA Wheelmen', 'Weekly rides across Southern California.', 'Los Angeles', 'CA', 'US', '90012', '200 N Spring St'),
					('00000000-0000-0000-0000-000000000002', 'tbag', 'Tempe Bicycle Action Group', 'Local bicycle advocacy and safer streets.', 'Tempe', 'AZ', 'US', '85281', '425 S Mill Ave'),
					('00000000-0000-0000-0000-000000000003', 'first-state-velo', 'First State Velo', 'Group rides on quiet roads.', 'Wilmington', 'DE', 'US', '19801', null),
					('00000000-0000-0000-0000-000000000004', 'rose-city-riders', 'Rose City Riders', 'Casual rides in the Pacific Northwest.', 'Portland', 'OR', 'US', '97204', null);

				${fs.readFileSync('supabase/migrations/20261121193000_index_group_postal_and_meeting_address.sql', 'utf8')}
				`
			);

			const overloads = run(
				url.toString(),
				`select pronargs || ':' || coalesce(array_to_string(proconfig, ','), '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'groups_build_search_document';`
			).trim();
			assert.equal(overloads, '10:search_path=public');

			const matchSlugs = (queryText) =>
				run(
					url.toString(),
					`select coalesce(string_agg(slug, ',' order by slug), '') from public.groups where search_document @@ to_tsquery('simple', '${queryText.replace(/'/g, "''")}');`
				).trim();

			assert.equal(matchSlugs(buildSearchQueryText('Los Angeles')), 'la-wheelmen');
			assert.equal(matchSlugs(buildSearchQueryText('advocacy')), 'tbag');
			assert.equal(matchSlugs(buildSearchQueryText('Delaware')), 'first-state-velo');
			assert.equal(matchSlugs(buildSearchQueryText('Portland, OR')), 'rose-city-riders');
			assert.equal(matchSlugs(buildSearchQueryText('85281')), 'tbag');
			assert.equal(matchSlugs(buildSearchQueryText('85281-1234')), 'tbag');
			assert.equal(matchSlugs(buildSearchQueryText('Mill Ave')), 'tbag');
			assert.equal(matchSlugs(buildSearchQueryText('Tempe Bicycle Action Group')), 'tbag');
			assert.equal(
				matchSlugs(buildSearchQueryText('"Tempe" (Bicycle) !Action | Group ---')),
				'tbag'
			);
		} finally {
			run(databaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);
