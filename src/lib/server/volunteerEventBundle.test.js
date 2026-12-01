import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { reconcileRiderSafetyData } from './roadIdProfile.js';
import { buildVolunteerSignupStats, loadVolunteerEventBundle } from './volunteerEventBundle.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * @typedef {{
 *   session: { accessToken: string | null, user: Record<string, any> | null, verified: boolean, tokenPayload: any },
 *   safetyState: { roadIdProfile: Record<string, any> | null, emergencyContacts: Record<string, any>[], claimedCodes: string[] },
 *   pendingPreview: any,
 *   sponsorshipPreviewData: any,
 *   activeSponsorshipRequest: any,
 *   hostGroupDirectory: { hostGroups: Record<string, any>[], managedGroupIds: string[] }
 * }} RouteTestState
 */

/** @returns {RouteTestState} */
function createDefaultRouteState() {
	return {
		session: {
			accessToken: null,
			user: null,
			verified: false,
			tokenPayload: null
		},
		safetyState: {
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: []
		},
		pendingPreview: null,
		sponsorshipPreviewData: null,
		activeSponsorshipRequest: null,
		hostGroupDirectory: {
			hostGroups: [],
			managedGroupIds: []
		}
	};
}

/** @type {{ state: RouteTestState, reconcileRiderSafetyData: typeof reconcileRiderSafetyData, supabaseFactory: ((token: string | null) => any) | null }} */
const routeMocks = {
	state: createDefaultRouteState(),
	reconcileRiderSafetyData,
	supabaseFactory: null
};

/** @type {Record<string, any>} */ (globalThis).__VOLUNTEER_BUNDLE_TEST_MOCKS__ = routeMocks;

const VIRTUAL_SESSION_URL = 'virtual:volunteer-bundle-test-session';
const VIRTUAL_SPONSORSHIPS_URL = 'virtual:volunteer-bundle-test-sponsorships';
const VIRTUAL_ROAD_ID_URL = 'virtual:volunteer-bundle-test-road-id';
const VIRTUAL_HOST_DIR_URL = 'virtual:volunteer-bundle-test-host-dir';
const VIRTUAL_SUPABASE_URL = 'virtual:volunteer-bundle-test-supabase';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(specifier, context);
		}
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
			};
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return { shortCircuit: true, url: VIRTUAL_SESSION_URL };
		}
		if (
			specifier === '#lib/server/eventSponsorships' ||
			specifier === '#lib/server/eventSponsorships.js'
		) {
			return { shortCircuit: true, url: VIRTUAL_SPONSORSHIPS_URL };
		}
		if (specifier === '#lib/server/roadIdProfile' || specifier === '#lib/server/roadIdProfile.js') {
			return { shortCircuit: true, url: VIRTUAL_ROAD_ID_URL };
		}
		if (
			specifier === '#lib/server/hostGroupDirectory' ||
			specifier === '#lib/server/hostGroupDirectory.js'
		) {
			return { shortCircuit: true, url: VIRTUAL_HOST_DIR_URL };
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return { shortCircuit: true, url: VIRTUAL_SUPABASE_URL };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.join(repoRoot, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === VIRTUAL_SESSION_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export async function resolveVerifiedSession() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.session; }'
			};
		}
		if (url === VIRTUAL_SPONSORSHIPS_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source: [
					'export async function verifyPendingSponsorshipPreview() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.pendingPreview; }',
					'export async function loadVolunteerSponsorshipPreview() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.sponsorshipPreviewData; }',
					'export async function loadActiveEventSponsorshipRequest() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.activeSponsorshipRequest; }'
				].join('\n')
			};
		}
		if (url === VIRTUAL_ROAD_ID_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source: [
					'export async function loadRiderSafetyState() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.safetyState; }',
					'export function reconcileRiderSafetyData(opts) { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.reconcileRiderSafetyData(opts); }'
				].join('\n')
			};
		}
		if (url === VIRTUAL_HOST_DIR_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export async function loadHostGroupDirectory() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.state.hostGroupDirectory; }'
			};
		}
		if (url === VIRTUAL_SUPABASE_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source: [
					'export function createRequestSupabaseClient(token) { const factory = globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.supabaseFactory; return factory ? factory(token) : { kind: "request", token }; }',
					'export function createServiceSupabaseClient() { return { kind: "service" }; }'
				].join('\n')
			};
		}
		return nextLoad(url, context);
	}
});

const { load: loadDetail, _loadVolunteerEvent } =
	await import('../../routes/volunteer/[slug]/+page.server.js');
const { load: loadManage } = await import('../../routes/volunteer/[slug]/manage/+page.server.js');
const { load: loadEdit } = await import('../../routes/volunteer/[slug]/edit/+page.server.js');
const { GET: getApiV1 } = await import('../../routes/api/v1/[...table]/+server.js');

/**
 * @param {(url: string) => { status?: number, ok?: boolean, body?: any } | undefined} responder
 */
function createFetchMock(responder) {
	/** @type {string[]} */
	const calls = [];

	/** @type {typeof globalThis.fetch} */
	const fetchImpl = async (input) => {
		const url = String(input);
		calls.push(url);
		const reply = responder(url) ?? {};
		const status = reply.status ?? (reply.ok === false ? 500 : 200);
		const ok = reply.ok ?? (status >= 200 && status < 300);
		const body =
			reply.body !== undefined
				? reply.body
				: ok
					? { data: [], error: null }
					: { error: `HTTP ${status}` };
		const serialized = typeof body === 'string' ? body : JSON.stringify(body);
		return /** @type {Response} */ (
			/** @type {unknown} */ ({
				ok,
				status,
				statusText: ok ? 'OK' : `Error ${status}`,
				async text() {
					return serialized;
				},
				async json() {
					return typeof body === 'string' ? JSON.parse(body) : body;
				}
			})
		);
	};

	return { fetchImpl, calls };
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 */
async function captureConsoleWarn(fn) {
	/** @type {any[][]} */
	const warnings = [];
	const origWarn = console.warn;
	console.warn = (...args) => {
		warnings.push(args);
	};
	try {
		const result = await fn();
		return { result, warnings };
	} finally {
		console.warn = origWarn;
	}
}

/**
 * @param {number} index
 */
function makeUuid(index) {
	return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

test('loadVolunteerEventBundle returns empty arrays without fetching when eventId is empty', async () => {
	const { fetchImpl, calls } = createFetchMock(() => ({ body: { data: [] } }));
	const empty = await loadVolunteerEventBundle(fetchImpl, null);
	assert.equal(calls.length, 0);
	assert.deepEqual(empty, {
		opportunities: [],
		customQuestions: [],
		eventEmails: [],
		signups: [],
		signupShifts: [],
		signupResponses: [],
		profiles: []
	});
});

test('loadVolunteerEventBundle chunks shifts, signup shifts, signup responses, and deduplicated UUID profiles by 20 IDs, normalizes String shift keys, and sorts shifts by starts_at', async () => {
	const opportunities = Array.from({ length: 25 }, (_, i) => ({
		id: i === 0 ? 101 : `opp-${i + 1}`,
		title: `Opportunity ${String(i + 1).padStart(2, '0')}`
	}));

	const uuidA = makeUuid(1);
	const uuidB = makeUuid(2);
	const signups = Array.from({ length: 25 }, (_, i) => ({
		id: `signup-${i + 1}`,
		// Repeat uuidA and uuidB plus 20 more unique UUIDs = 22 unique UUIDs + 1 null guest signup
		volunteer_user_id:
			i === 0 || i === 1 ? uuidA : i === 2 ? null : i === 3 ? uuidB : makeUuid(i + 10)
	}));

	const { fetchImpl, calls } = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: opportunities } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			if (url.includes('101')) {
				return {
					body: {
						data: [
							// Out-of-order timestamps + string opportunity_id matching numeric opportunity.id 101
							{
								id: 'shift-late',
								opportunity_id: '101',
								starts_at: '2026-12-05T18:00:00.000Z'
							},
							{
								id: 'shift-early',
								opportunityId: '101',
								starts_at: '2026-12-05T14:00:00.000Z'
							}
						]
					}
				};
			}
			return {
				body: {
					data: [
						{
							id: 'shift-batch-2',
							volunteer_opportunity_id: 'opp-25',
							starts_at: '2026-12-05T16:00:00.000Z'
						}
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
			return { body: { data: [{ id: 'q-1', position: 0 }] } };
		}
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { body: { data: signups } };
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			return { body: { data: [{ id: 'ss-1', shift_id: 'shift-early', status: 'approved' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-signup-responses?')) {
			return { body: { data: [{ id: 'sr-1', question_id: 'q-1' }] } };
		}
		if (url.startsWith('/api/v1/profiles?')) {
			if (url.includes(uuidA)) {
				return { body: { data: [{ id: 'prof-1', user_id: uuidA }] } };
			}
			return { body: { data: [{ id: 'prof-2', user_id: makeUuid(33) }] } };
		}
		throw new Error(`Unexpected URL: ${url}`);
	});

	const bundle = await loadVolunteerEventBundle(fetchImpl, 'ev-1', {
		includeEmails: false,
		includeSignups: true,
		signupsOrder: 'created_at.asc',
		signupResponsesOrder: 'created_at.asc',
		errorMode: 'sveltekit'
	});

	const shiftCalls = calls.filter((url) => url.startsWith('/api/v1/volunteer-opportunity-shifts?'));
	assert.equal(shiftCalls.length, 2);
	for (const url of shiftCalls) {
		const parsed = new URL(url, 'https://3fp.org');
		assert.deepEqual(parsed.searchParams.getAll('order'), ['starts_at.asc', 'id.asc']);
		assert.equal(parsed.searchParams.get('limit'), '500');
		assert.equal(parsed.searchParams.get('offset'), '0');
	}

	const signupShiftCalls = calls.filter((url) =>
		url.startsWith('/api/v1/volunteer-signup-shifts?')
	);
	assert.equal(signupShiftCalls.length, 2);

	const signupResponseCalls = calls.filter((url) =>
		url.startsWith('/api/v1/volunteer-signup-responses?')
	);
	assert.equal(signupResponseCalls.length, 2);
	assert.ok(signupResponseCalls.every((url) => url.includes('order=created_at.asc')));

	const profileCalls = calls.filter((url) => url.startsWith('/api/v1/profiles?'));
	// 22 unique UUIDs -> 2 chunks of 20 and 2 via user_id=in.(...) (never or= or Number NaN)
	assert.equal(profileCalls.length, 2);
	for (const url of profileCalls) {
		const parsed = new URL(url, 'https://3fp.org');
		assert.equal(parsed.searchParams.get('or'), null);
		const userIdIn = parsed.searchParams.get('user_id') ?? '';
		assert.match(userIdIn, /^in\.\([0-9a-f-]{36}(,[0-9a-f-]{36})*\)$/);
	}

	assert.equal(
		calls.some((url) => url.startsWith('/api/v1/volunteer-event-emails?')),
		false
	);

	// Numeric opportunity.id 101 matched string '101' shifts and sorted by starts_at ascending
	assert.deepEqual(
		bundle.opportunities[0].shifts.map((/** @type {any} */ s) => s.id),
		['shift-early', 'shift-late']
	);
	assert.deepEqual(
		bundle.opportunities[24].shifts.map((/** @type {any} */ s) => s.id),
		['shift-batch-2']
	);
	assert.equal(bundle.signupShifts.length, 2);
	assert.equal(bundle.signupResponses.length, 2);
	assert.equal(bundle.profiles.length, 2);
});

/**
 * Splits a PostgREST boolean expression on top-level commas (ignoring commas inside quotes or nested parens).
 *
 * @param {string} expr
 * @returns {string[]}
 */
function splitPostgrestTerms(expr) {
	/** @type {string[]} */
	const parts = [];
	let current = '';
	let depth = 0;
	let inQuotes = false;

	for (let i = 0; i < expr.length; i += 1) {
		const ch = expr[i];
		if (inQuotes) {
			if (ch === '\\' && i + 1 < expr.length) {
				current += ch + expr[i + 1];
				i += 1;
				continue;
			}
			if (ch === '"') {
				inQuotes = false;
			}
			current += ch;
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
			current += ch;
			continue;
		}
		if (ch === '(') {
			depth += 1;
			current += ch;
			continue;
		}
		if (ch === ')') {
			depth = Math.max(0, depth - 1);
			current += ch;
			continue;
		}
		if (ch === ',' && depth === 0) {
			if (current.trim()) parts.push(current.trim());
			current = '';
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function unquotePostgrestScalar(raw) {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
	}
	return trimmed;
}

/**
 * Compares column values matching PostgreSQL `(timestamptz, uuid/text)` semantics.
 *
 * @param {string} col
 * @param {any} left
 * @param {any} right
 * @returns {number}
 */
function compareColumnValues(col, left, right) {
	if (col.endsWith('_at')) {
		const leftTime = Date.parse(String(left ?? ''));
		const rightTime = Date.parse(String(right ?? ''));
		if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime) && leftTime !== rightTime) {
			return leftTime < rightTime ? -1 : 1;
		}
	}
	const leftStr = String(left ?? '');
	const rightStr = String(right ?? '');
	if (leftStr < rightStr) return -1;
	if (leftStr > rightStr) return 1;
	return 0;
}

/**
 * Evaluates a PostgREST `or(...)` / `and(...)` filter clause against a row.
 *
 * @param {Record<string, any>} row
 * @param {string} expr
 * @param {'or' | 'and'} combinator
 * @returns {boolean}
 */
function evaluatePostgrestCompoundFilter(row, expr, combinator = 'or') {
	const terms = splitPostgrestTerms(expr);
	const evaluateTerm = (/** @type {string} */ term) => {
		if (term.startsWith('and(') && term.endsWith(')')) {
			return evaluatePostgrestCompoundFilter(row, term.slice(4, -1), 'and');
		}
		if (term.startsWith('or(') && term.endsWith(')')) {
			return evaluatePostgrestCompoundFilter(row, term.slice(3, -1), 'or');
		}
		const firstDot = term.indexOf('.');
		const secondDot = firstDot > 0 ? term.indexOf('.', firstDot + 1) : -1;
		if (firstDot <= 0 || secondDot <= firstDot + 1) {
			throw new Error(`Unsupported PostgREST filter term: ${term}`);
		}
		const col = term.slice(0, firstDot);
		const op = term.slice(firstDot + 1, secondDot);
		const target = unquotePostgrestScalar(term.slice(secondDot + 1));
		const cmp = compareColumnValues(col, row[col], target);
		if (op === 'eq') return cmp === 0;
		if (op === 'neq') return cmp !== 0;
		if (op === 'gt') return cmp > 0;
		if (op === 'gte') return cmp >= 0;
		if (op === 'lt') return cmp < 0;
		if (op === 'lte') return cmp <= 0;
		throw new Error(`Unsupported PostgREST operator '${op}' in term: ${term}`);
	};

	return combinator === 'and' ? terms.every(evaluateTerm) : terms.some(evaluateTerm);
}

/**
 * Minimal in-memory Supabase table mock wired into the real `/api/v1/[...table]/+server.js`
 * GET handler so MAX_RESULT_ROWS=500, MAX_OFFSET=10_000 clamping, `query.or(...)`, and
 * `searchParams.getAll('order')` are verified end-to-end.
 *
 * @param {Record<string, Record<string, any>[]>} tables
 * @param {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[] }>} queryLog
 */
function createInMemorySupabase(tables, queryLog) {
	return {
		from(/** @type {string} */ table) {
			/** @type {Array<(row: Record<string, any>) => boolean>} */
			const filters = [];
			/** @type {string[]} */
			const orFilters = [];
			/** @type {Array<[string, boolean]>} */
			const orders = [];
			/** @type {[number, number] | null} */
			let rangeBounds = null;
			let mode = 'many';

			const builder = {
				select() {
					return builder;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((row) => String(row[col]) === String(val));
					return builder;
				},
				in(/** @type {string} */ col, /** @type {any[]} */ vals) {
					const allowed = new Set(vals.map((v) => String(v)));
					filters.push((row) => allowed.has(String(row[col])));
					return builder;
				},
				or(/** @type {string} */ rawClause) {
					orFilters.push(rawClause);
					filters.push((row) => evaluatePostgrestCompoundFilter(row, rawClause, 'or'));
					return builder;
				},
				order(/** @type {string} */ col, /** @type {{ ascending?: boolean }} */ opts = {}) {
					orders.push([col, opts.ascending !== false]);
					return builder;
				},
				range(/** @type {number} */ from, /** @type {number} */ to) {
					rangeBounds = [from, to];
					return builder;
				},
				limit(/** @type {number} */ count) {
					rangeBounds = [0, count - 1];
					return builder;
				},
				single() {
					mode = 'single';
					return builder;
				},
				maybeSingle() {
					mode = 'maybeSingle';
					return builder;
				},
				then(
					/** @type {(value: any) => any} */ onFulfilled,
					/** @type {(reason: any) => any} */ onRejected
				) {
					try {
						queryLog.push({
							table,
							orders: [...orders],
							range: rangeBounds,
							orFilters: [...orFilters]
						});
						const source = tables[table];
						if (!source) {
							return Promise.resolve({
								data: null,
								error: { message: `Missing table ${table}` }
							}).then(onFulfilled, onRejected);
						}
						for (const [col] of orders) {
							if (source.length > 0 && !(col in source[0])) {
								return Promise.resolve({
									data: null,
									error: { message: `Unknown order column ${col}` }
								}).then(onFulfilled, onRejected);
							}
						}

						let rows = source.filter((row) => filters.every((fn) => fn(row)));
						if (orders.length > 0) {
							rows = [...rows].sort((a, b) => {
								for (const [col, asc] of orders) {
									const cmp = compareColumnValues(col, a[col], b[col]);
									if (cmp !== 0) return asc ? cmp : -cmp;
								}
								return 0;
							});
						}
						if (rangeBounds) {
							const [from, to] = rangeBounds;
							rows = to < from ? [] : rows.slice(from, to + 1);
						}
						if (mode === 'single') {
							if (rows.length !== 1) {
								return Promise.resolve({
									data: null,
									error: { code: 'PGRST116', message: 'Not single' }
								}).then(onFulfilled, onRejected);
							}
							return Promise.resolve({ data: rows[0], error: null }).then(onFulfilled, onRejected);
						}
						if (mode === 'maybeSingle') {
							return Promise.resolve({ data: rows[0] ?? null, error: null }).then(
								onFulfilled,
								onRejected
							);
						}
						return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
					} catch (err) {
						return Promise.reject(err).then(onFulfilled, onRejected);
					}
				}
			};

			return builder;
		}
	};
}

test('loadVolunteerEventBundle and detail/manage/edit loaders page batched volunteer-opportunity-shifts with stable starts_at,id ordering when combined rows exceed MAX_RESULT_ROWS=500 (<500 per opportunity)', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = makeUuid(600);
	const hostUserId = makeUuid(601);
	const oppIds = ['opp-alpha', 'opp-beta', 'opp-gamma'];
	const shiftsPerOpportunity = 220; // 220 < 500 per opportunity, 660 > 500 combined

	/** @type {Record<string, any>[]} */
	const opportunities = [
		{ id: oppIds[0], event_id: eventId, title: 'Alpha Station' },
		{ id: oppIds[1], event_id: eventId, title: 'Beta Station' },
		{ id: oppIds[2], event_id: eventId, title: 'Gamma Station' }
	];

	// Build 660 shifts across 3 opportunities, deliberately placing 30 shifts with an identical
	// starts_at timestamp across the 500-row page boundary (indices 485..514) and storing rows in
	// reverse order so missing `id.asc` tie-breaking would drop/duplicate rows across pages.
	const sharedBoundaryIso = new Date(Date.UTC(2027, 5, 1, 8, 0, 0) + 485 * 60_000).toISOString();
	/** @type {Record<string, any>[]} */
	const canonicalShifts = [];
	for (let index = 0; index < oppIds.length * shiftsPerOpportunity; index += 1) {
		const oppId = oppIds[index % oppIds.length];
		const startsAt =
			index >= 485 && index < 515
				? sharedBoundaryIso
				: new Date(Date.UTC(2027, 5, 1, 8, 0, 0) + index * 60_000).toISOString();
		canonicalShifts.push({
			id: makeUuid(10_000 + index),
			opportunity_id: oppId,
			starts_at: startsAt
		});
	}
	const shuffledDbShifts = [...canonicalShifts].reverse();

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[] }>} */
	const queryLog = [];
	/** @type {string[]} */
	const apiCalls = [];

	const tables = {
		volunteer_events: [
			{
				id: eventId,
				slug: 'mega-rodeo',
				title: 'Mega Bike Rodeo',
				status: 'published',
				event_start: '2027-06-01T08:00:00.000Z',
				event_end: '2027-06-02T20:00:00.000Z',
				contact_email: 'rodeo@3fp.org',
				host_user_id: hostUserId,
				created_by_user_id: hostUserId,
				host_group_id: null,
				event_type_slug: null
			}
		],
		volunteer_opportunities: opportunities,
		volunteer_opportunity_shifts: shuffledDbShifts,
		volunteer_custom_questions: [],
		volunteer_event_emails: [],
		volunteer_signups: [],
		volunteer_event_types: [],
		v_volunteer_event_hosts_with_profiles: [],
		profiles: [
			{
				id: 'prof-host',
				user_id: hostUserId,
				full_name: 'Host Rider',
				email: 'rodeo@3fp.org',
				admin: false
			}
		]
	};

	try {
		routeMocks.supabaseFactory = () => createInMemorySupabase(tables, queryLog);

		/** @type {typeof globalThis.fetch} */
		const apiV1Fetch = async (input) => {
			const rawUrl = String(input);
			apiCalls.push(rawUrl);
			const parsedUrl = new URL(rawUrl, 'https://3fp.org');
			const tableParam = parsedUrl.pathname.replace(/^\/api\/v1\//, '');
			return getApiV1({
				params: { table: tableParam },
				url: parsedUrl,
				cookies: { get: () => null }
			});
		};

		const detailData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'mega-rodeo' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/mega-rodeo'),
				setHeaders: () => {}
			})
		);

		const shiftUrls = apiCalls.filter((u) => u.startsWith('/api/v1/volunteer-opportunity-shifts?'));
		assert.equal(shiftUrls.length, 2);

		const page0Params = new URL(shiftUrls[0], 'https://3fp.org').searchParams;
		const page1Params = new URL(shiftUrls[1], 'https://3fp.org').searchParams;
		assert.deepEqual(page0Params.getAll('order'), ['starts_at.asc', 'id.asc']);
		assert.equal(page0Params.get('limit'), '500');
		assert.equal(page0Params.get('offset'), '0');
		assert.equal(page0Params.get('or'), null);
		assert.deepEqual(page1Params.getAll('order'), ['starts_at.asc', 'id.asc']);
		assert.equal(page1Params.get('limit'), '500');
		assert.equal(page1Params.get('offset'), '0');
		assert.equal(
			page1Params.get('or'),
			`(starts_at.gt."${sharedBoundaryIso}",and(starts_at.eq."${sharedBoundaryIso}",id.gt."${canonicalShifts[499].id}"))`
		);

		const shiftDbQueries = queryLog.filter((q) => q.table === 'volunteer_opportunity_shifts');
		assert.equal(shiftDbQueries.length, 2);
		assert.deepEqual(shiftDbQueries[0].orders, [
			['starts_at', true],
			['id', true]
		]);
		assert.deepEqual(shiftDbQueries[0].range, [0, 499]);
		assert.deepEqual(shiftDbQueries[0].orFilters, []);
		assert.deepEqual(shiftDbQueries[1].orders, [
			['starts_at', true],
			['id', true]
		]);
		assert.deepEqual(shiftDbQueries[1].range, [0, 499]);
		assert.equal(shiftDbQueries[1].orFilters.length, 1);

		assert.equal(detailData.opportunities.length, 3);
		for (let oppIdx = 0; oppIdx < oppIds.length; oppIdx += 1) {
			const oppId = oppIds[oppIdx];
			const expectedIds = canonicalShifts
				.filter((s) => s.opportunity_id === oppId)
				.map((s) => s.id);
			const actualIds = detailData.opportunities[oppIdx].shifts.map((/** @type {any} */ s) => s.id);
			assert.equal(actualIds.length, shiftsPerOpportunity);
			assert.deepEqual(actualIds, expectedIds);
		}

		// Verify manage and edit loaders also hydrate all 660 shifts across 3 opportunities
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'rodeo@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		const manageData = await loadManage(
			/** @type {any} */ ({
				params: { slug: 'mega-rodeo' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/mega-rodeo/manage'),
				setHeaders: () => {}
			})
		);
		const editData = await loadEdit(
			/** @type {any} */ ({
				params: { slug: 'mega-rodeo' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/mega-rodeo/edit')
			})
		);
		assert.equal(
			manageData.opportunities.reduce(
				(/** @type {number} */ sum, /** @type {any} */ o) => sum + o.shifts.length,
				0
			),
			660
		);
		assert.equal(
			editData.opportunities.reduce(
				(/** @type {number} */ sum, /** @type {any} */ o) => sum + o.shifts.length,
				0
			),
			660
		);

		// Exact 500-row boundary: 2 opportunities * 250 shifts = 500 rows -> page 0 (500 rows) + page 1 (0 rows)
		apiCalls.length = 0;
		tables.volunteer_opportunities = opportunities.slice(0, 2);
		tables.volunteer_opportunity_shifts = canonicalShifts
			.filter((s) => s.opportunity_id === oppIds[0] || s.opportunity_id === oppIds[1])
			.slice(0, 440)
			.concat(
				Array.from({ length: 60 }, (_, idx) => ({
					id: makeUuid(20_000 + idx),
					opportunity_id: idx % 2 === 0 ? oppIds[0] : oppIds[1],
					starts_at: '2027-06-02T12:00:00.000Z'
				}))
			);
		const exact500Bundle = await loadVolunteerEventBundle(apiV1Fetch, eventId, {
			includeEmails: false,
			includeSignups: false,
			errorMode: 'throw'
		});
		const exact500ShiftUrls = apiCalls.filter((u) =>
			u.startsWith('/api/v1/volunteer-opportunity-shifts?')
		);
		assert.equal(exact500ShiftUrls.length, 2);
		assert.equal(
			exact500Bundle.opportunities[0].shifts.length + exact500Bundle.opportunities[1].shifts.length,
			500
		);
	} finally {
		routeMocks.supabaseFactory = null;
	}
});

test('loadVolunteerEventBundle and detail/manage/edit loaders paginate >10,500 batched shifts beyond MAX_OFFSET=10_000 and fail explicitly if pagination stalls or caps', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = makeUuid(700);
	const hostUserId = makeUuid(701);
	const oppCount = 20;
	const shiftsPerOpportunity = 560; // 20 * 560 = 11,200 shifts (> 10,500 API offset cap) in a single 20-ID batch
	const totalShifts = oppCount * shiftsPerOpportunity;

	const opportunities = Array.from({ length: oppCount }, (_, idx) => ({
		id: `opp-large-${String(idx + 1).padStart(2, '0')}`,
		event_id: eventId,
		title: `Station ${String(idx + 1).padStart(2, '0')}`
	}));

	// Place tied starts_at timestamps straddling BOTH the 500-row boundary (490..510)
	// AND the 10,500-row MAX_OFFSET boundary (10,480..10,520), stored in reverse order.
	const tie500Iso = new Date(Date.UTC(2027, 7, 1, 8, 0, 0) + 490 * 60_000).toISOString();
	const tie10500Iso = new Date(Date.UTC(2027, 7, 1, 8, 0, 0) + 10_480 * 60_000).toISOString();

	/** @type {Record<string, any>[]} */
	const canonicalShifts = [];
	for (let index = 0; index < totalShifts; index += 1) {
		const oppId = opportunities[index % oppCount].id;
		let startsAt;
		if (index >= 490 && index <= 510) {
			startsAt = tie500Iso;
		} else if (index >= 10_480 && index <= 10_520) {
			startsAt = tie10500Iso;
		} else {
			startsAt = new Date(Date.UTC(2027, 7, 1, 8, 0, 0) + index * 60_000).toISOString();
		}
		canonicalShifts.push({
			id: makeUuid(100_000 + index),
			opportunity_id: oppId,
			starts_at: startsAt
		});
	}
	const reversedDbShifts = [...canonicalShifts].reverse();

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[] }>} */
	const queryLog = [];
	/** @type {string[]} */
	const apiCalls = [];

	const tables = {
		volunteer_events: [
			{
				id: eventId,
				slug: 'statewide-volunteer-summit',
				title: 'Statewide Volunteer Summit',
				status: 'published',
				event_start: '2027-08-01T08:00:00.000Z',
				event_end: '2027-08-15T20:00:00.000Z',
				contact_email: 'summit@3fp.org',
				host_user_id: hostUserId,
				created_by_user_id: hostUserId,
				host_group_id: null,
				event_type_slug: null
			}
		],
		volunteer_opportunities: opportunities,
		volunteer_opportunity_shifts: reversedDbShifts,
		volunteer_custom_questions: [],
		volunteer_event_emails: [],
		volunteer_signups: [],
		volunteer_event_types: [],
		v_volunteer_event_hosts_with_profiles: [],
		profiles: [
			{
				id: 'prof-summit-host',
				user_id: hostUserId,
				full_name: 'Summit Host',
				email: 'summit@3fp.org',
				admin: false
			}
		]
	};

	try {
		routeMocks.supabaseFactory = () => createInMemorySupabase(tables, queryLog);

		/** @type {typeof globalThis.fetch} */
		const apiV1Fetch = async (input) => {
			const rawUrl = String(input);
			apiCalls.push(rawUrl);
			const parsedUrl = new URL(rawUrl, 'https://3fp.org');
			const tableParam = parsedUrl.pathname.replace(/^\/api\/v1\//, '');
			return getApiV1({
				params: { table: tableParam },
				url: parsedUrl,
				cookies: { get: () => null }
			});
		};

		const detailData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'statewide-volunteer-summit' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/statewide-volunteer-summit'),
				setHeaders: () => {}
			})
		);

		// 11,200 rows -> 22 full pages of 500 + 1 final page of 200 = 23 requests, all with offset=0
		const shiftUrls = apiCalls.filter((u) => u.startsWith('/api/v1/volunteer-opportunity-shifts?'));
		assert.equal(shiftUrls.length, 23);
		for (let pageIdx = 0; pageIdx < shiftUrls.length; pageIdx += 1) {
			const params = new URL(shiftUrls[pageIdx], 'https://3fp.org').searchParams;
			assert.equal(params.get('offset'), '0');
			assert.equal(params.get('limit'), '500');
			if (pageIdx === 0) {
				assert.equal(params.get('or'), null);
			} else {
				assert.ok(params.get('or')?.startsWith('(starts_at.gt."'));
			}
		}

		const hydratedDetailTotal = detailData.opportunities.reduce(
			(/** @type {number} */ sum, /** @type {any} */ opp) => sum + opp.shifts.length,
			0
		);
		assert.equal(hydratedDetailTotal, totalShifts);
		for (let oppIdx = 0; oppIdx < oppCount; oppIdx += 1) {
			const oppId = opportunities[oppIdx].id;
			const expectedIds = canonicalShifts
				.filter((s) => s.opportunity_id === oppId)
				.map((s) => s.id);
			const actualIds = detailData.opportunities[oppIdx].shifts.map((/** @type {any} */ s) => s.id);
			assert.equal(actualIds.length, shiftsPerOpportunity);
			assert.deepEqual(actualIds, expectedIds);
		}

		// Verify manage and edit loaders also hydrate all 11,200 shifts without offset clamping
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'summit@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		const manageData = await loadManage(
			/** @type {any} */ ({
				params: { slug: 'statewide-volunteer-summit' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/statewide-volunteer-summit/manage'),
				setHeaders: () => {}
			})
		);
		const editData = await loadEdit(
			/** @type {any} */ ({
				params: { slug: 'statewide-volunteer-summit' },
				fetch: apiV1Fetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/statewide-volunteer-summit/edit')
			})
		);
		assert.equal(
			manageData.opportunities.reduce(
				(/** @type {number} */ sum, /** @type {any} */ opp) => sum + opp.shifts.length,
				0
			),
			totalShifts
		);
		assert.equal(
			editData.opportunities.reduce(
				(/** @type {number} */ sum, /** @type {any} */ opp) => sum + opp.shifts.length,
				0
			),
			totalShifts
		);

		// Explicit cap error when maxShiftPages is reached while full 500-row pages remain
		await assert.rejects(
			() =>
				loadVolunteerEventBundle(apiV1Fetch, eventId, {
					includeEmails: false,
					includeSignups: false,
					errorMode: 'throw',
					maxShiftPages: 5
				}),
			/** @param {any} err */ (err) =>
				err instanceof Error &&
				/** @type {any} */ (err).status === 502 &&
				/** @type {any} */ (err).incomplete === true
		);
		await assert.rejects(
			() =>
				loadVolunteerEventBundle(apiV1Fetch, eventId, {
					includeEmails: false,
					includeSignups: false,
					errorMode: 'sveltekit',
					maxShiftPages: 5
				}),
			/** @param {any} err */ (err) =>
				err?.status === 502 &&
				typeof err?.body?.message === 'string' &&
				err.body.message.includes('incomplete')
		);
		const warnCapped = await captureConsoleWarn(() =>
			loadVolunteerEventBundle(apiV1Fetch, eventId, {
				includeEmails: false,
				includeSignups: false,
				errorMode: 'warn',
				maxShiftPages: 5
			})
		);
		assert.equal(warnCapped.warnings.length, 1);
		assert.equal(warnCapped.warnings[0][0], 'Unable to load volunteer opportunity shifts');
		assert.equal(warnCapped.warnings[0][1]?.incomplete, true);
		assert.ok(
			warnCapped.result.opportunities.every((/** @type {any} */ o) => o.shifts.length === 0)
		);
	} finally {
		routeMocks.supabaseFactory = null;
	}

	// Explicit incomplete error if an upstream endpoint ignores cursors and repeats the same 500-row page
	const repeatedPageRows = Array.from({ length: 500 }, (_, idx) => ({
		id: makeUuid(300_000 + idx),
		opportunity_id: 'opp-repeat',
		starts_at: '2027-08-01T10:00:00.000Z'
	}));
	const repeatingMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-repeat', title: 'Repeating Station' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return { body: { data: repeatedPageRows } };
		}
		return { body: { data: [] } };
	});
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(repeatingMock.fetchImpl, 'ev-repeat', {
				includeSignups: false,
				errorMode: 'throw'
			}),
		/** @param {any} err */ (err) =>
			err instanceof Error &&
			/** @type {any} */ (err).status === 502 &&
			/** @type {any} */ (err).incomplete === true
	);
	const warnRepeated = await captureConsoleWarn(() =>
		loadVolunteerEventBundle(repeatingMock.fetchImpl, 'ev-repeat', {
			includeSignups: false,
			errorMode: 'warn'
		})
	);
	assert.equal(warnRepeated.warnings.length, 1);
	assert.deepEqual(warnRepeated.result.opportunities[0].shifts, []);

	// Explicit incomplete error if mock rows omit cursor fields and exceed MAX_SHIFT_OFFSET=10_000 (>10,500 rows)
	const cursorlessMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-nocursor', title: 'Cursorless Station' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			const offset = Number(new URL(url, 'https://3fp.org').searchParams.get('offset') ?? '0');
			return {
				body: {
					data: Array.from({ length: 500 }, (_, idx) => ({
						id: `row-${offset + idx}`,
						opportunity_id: 'opp-nocursor'
						// starts_at omitted so keyset cursor cannot be constructed
					}))
				}
			};
		}
		return { body: { data: [] } };
	});
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(cursorlessMock.fetchImpl, 'ev-nocursor', {
				includeSignups: false,
				errorMode: 'throw'
			}),
		/** @param {any} err */ (err) =>
			err instanceof Error &&
			/** @type {any} */ (err).status === 502 &&
			/** @type {any} */ (err).incomplete === true &&
			err.message.includes('10000')
	);
	const cursorlessShiftCalls = cursorlessMock.calls.filter((u) =>
		u.startsWith('/api/v1/volunteer-opportunity-shifts?')
	);
	// Offsets 0, 500, ..., 10000 = 21 pages (10,500 rows); stops and errors before issuing clamped offset 10,500
	assert.equal(cursorlessShiftCalls.length, 21);
});

test('loadVolunteerEventBundle and route loaders distinguish later-page and partial-batch 403/404 failures from empty optional resources', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = makeUuid(800);
	const hostUserId = makeUuid(801);
	const page0Shifts = Array.from({ length: 500 }, (_, idx) => ({
		id: makeUuid(400_000 + idx),
		opportunity_id: 'opp-paged',
		starts_at: new Date(Date.UTC(2027, 9, 1, 8, 0, 0) + idx * 60_000).toISOString()
	}));

	for (const laterStatus of [403, 404]) {
		// 1. Manage `warn` mode: later-page 403/404 logs console.warn and discards partial page-0 shifts
		// instead of treating page-1 403/404 as [] and presenting 500 partial shifts as complete.
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'host@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		let shiftPageCalls = 0;
		const manageLaterFailMock = createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-events?')) {
				return {
					body: {
						data: {
							id: eventId,
							slug: 'paged-auth-loss',
							title: 'Paged Auth Loss',
							status: 'published',
							contact_email: 'host@3fp.org',
							host_user_id: hostUserId,
							host_group_id: null
						}
					}
				};
			}
			if (url.startsWith('/api/v1/profiles?') && url.includes('single=true')) {
				return {
					body: {
						data: {
							user_id: hostUserId,
							full_name: 'Host Rider',
							email: 'host@3fp.org',
							admin: false
						}
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: [{ id: 'opp-paged', title: 'Course Marshal' }] } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				shiftPageCalls += 1;
				if (shiftPageCalls === 1) {
					return { body: { data: page0Shifts } };
				}
				return {
					status: laterStatus,
					body: { error: laterStatus === 403 ? 'Session expired' : 'Not found on page 2' }
				};
			}
			return { body: { data: [] } };
		});

		const warnManageOutcome = await captureConsoleWarn(() =>
			loadManage(
				/** @type {any} */ ({
					params: { slug: 'paged-auth-loss' },
					fetch: manageLaterFailMock.fetchImpl,
					cookies: { get: () => null },
					url: new URL('https://3fp.org/volunteer/paged-auth-loss/manage'),
					setHeaders: () => {}
				})
			)
		);
		assert.equal(shiftPageCalls, 2);
		assert.equal(warnManageOutcome.warnings.length, 1);
		assert.equal(warnManageOutcome.warnings[0][0], 'Unable to load volunteer opportunity shifts');
		assert.equal(warnManageOutcome.warnings[0][1]?.status, laterStatus);
		assert.equal(warnManageOutcome.warnings[0][1]?.isLaterPageFailure, true);
		assert.equal(warnManageOutcome.result.opportunities.length, 1);
		assert.deepEqual(warnManageOutcome.result.opportunities[0].shifts, []);

		// 2. Detail `sveltekit` mode: later-page 403/404 rejects with SvelteKit HttpError(403/404)
		let detailShiftCalls = 0;
		const detailLaterFailMock = createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-events?')) {
				return {
					body: {
						data: {
							id: eventId,
							slug: 'paged-auth-loss',
							title: 'Paged Auth Loss',
							status: 'published',
							contact_email: 'host@3fp.org',
							host_user_id: hostUserId,
							host_group_id: null
						}
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: [{ id: 'opp-paged', title: 'Course Marshal' }] } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				detailShiftCalls += 1;
				if (detailShiftCalls === 1) {
					return { body: { data: page0Shifts } };
				}
				return { status: laterStatus, body: { error: `Page 2 HTTP ${laterStatus}` } };
			}
			return { body: { data: [] } };
		});
		routeMocks.state.session = createDefaultRouteState().session;
		await assert.rejects(
			() =>
				loadDetail(
					/** @type {any} */ ({
						params: { slug: 'paged-auth-loss' },
						fetch: detailLaterFailMock.fetchImpl,
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/paged-auth-loss'),
						setHeaders: () => {}
					})
				),
			/** @param {any} err */ (err) =>
				err?.status === laterStatus && err?.body?.message === `Page 2 HTTP ${laterStatus}`
		);

		// 3. Edit `throw` mode: later-page 403/404 rejects with Error(.status = 403/404)
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'host@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		let editShiftCalls = 0;
		const editLaterFailMock = createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-events?')) {
				return {
					body: {
						data: {
							id: eventId,
							slug: 'paged-auth-loss',
							title: 'Paged Auth Loss',
							host_user_id: hostUserId,
							created_by_user_id: hostUserId,
							host_group_id: null
						}
					}
				};
			}
			if (url.startsWith('/api/v1/profiles?')) {
				return { body: { data: { admin: true } } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: [{ id: 'opp-paged', title: 'Course Marshal' }] } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				editShiftCalls += 1;
				if (editShiftCalls === 1) {
					return { body: { data: page0Shifts } };
				}
				return { status: laterStatus, body: { error: `Edit page 2 HTTP ${laterStatus}` } };
			}
			return { body: { data: [] } };
		});
		await assert.rejects(
			() =>
				loadEdit(
					/** @type {any} */ ({
						params: { slug: 'paged-auth-loss' },
						fetch: editLaterFailMock.fetchImpl,
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/paged-auth-loss/edit')
					})
				),
			/** @param {any} err */ (err) =>
				err instanceof Error && /** @type {any} */ (err).status === laterStatus
		);
	}

	// 4. Multi-batch partial 403 on allowForbiddenEmpty resource (`volunteer-signup-shifts`) surfaces error
	// when batch 0 succeeds and batch 1 fails with 403, while initial all-batches 403 remains silent [].
	const twentyFiveSignups = Array.from({ length: 25 }, (_, idx) => ({
		id: `su-batch-${idx + 1}`,
		volunteer_user_id: null
	}));
	let signupShiftBatchCall = 0;
	const partialBatch403Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { body: { data: twentyFiveSignups } };
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			signupShiftBatchCall += 1;
			if (signupShiftBatchCall === 1) {
				return { body: { data: [{ id: 'ss-b1', shift_id: 'sh-1', status: 'approved' }] } };
			}
			return { status: 403, body: { error: 'Mid-batch 403' } };
		}
		return { body: { data: [] } };
	});
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(partialBatch403Mock.fetchImpl, 'ev-partial-batch', {
				errorMode: 'sveltekit'
			}),
		/** @param {any} err */ (err) => err?.status === 403 && err?.body?.message === 'Mid-batch 403'
	);

	signupShiftBatchCall = 0;
	const warnPartialBatch403 = await captureConsoleWarn(() =>
		loadVolunteerEventBundle(partialBatch403Mock.fetchImpl, 'ev-partial-batch', {
			errorMode: 'warn'
		})
	);
	assert.equal(warnPartialBatch403.warnings.length, 1);
	assert.equal(warnPartialBatch403.warnings[0][0], 'Unable to load volunteer signup shifts');
	assert.deepEqual(warnPartialBatch403.result.signupShifts, []);
});

test('loadVolunteerEventBundle queries legacy numeric profile IDs via id=in.(...) alongside UUID user_id=in.(...), chunks by 20, deduplicates overlapping rows, and avoids 400s', async () => {
	const uuid1 = makeUuid(1);
	const uuid2 = makeUuid(2);

	// 21 unique legacy numeric IDs (including number 42 and string '0042' deduplicated to '42'),
	// 2 UUIDs (including duplicate uuid1), plus null, 0, -5, and malformed string ignored.
	const signups = [
		{ id: 'su-uuid-1', volunteer_user_id: uuid1 },
		{ id: 'su-uuid-1-dup', volunteerUserId: uuid1 },
		{ id: 'su-uuid-2', user_id: uuid2 },
		{ id: 'su-legacy-num', volunteer_user_id: 42 },
		{ id: 'su-legacy-str-dup', volunteer_user_id: '0042' },
		{ id: 'su-explicit-profile', volunteer_user_id: null, volunteer_profile_id: 77 },
		{ id: 'su-guest', volunteer_user_id: null },
		{ id: 'su-zero', volunteer_user_id: 0 },
		{ id: 'su-neg', volunteer_user_id: '-5' },
		{ id: 'su-malformed', volunteer_user_id: 'not-a-uuid-or-int' },
		...Array.from({ length: 19 }, (_, idx) => ({
			id: `su-legacy-batch-${idx}`,
			volunteer_user_id: String(1000 + idx)
		}))
	];

	const { fetchImpl, calls } = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { body: { data: signups } };
		}
		if (url.startsWith('/api/v1/profiles?')) {
			const parsed = new URL(url, 'https://3fp.org');
			const userIdIn = parsed.searchParams.get('user_id');
			const idIn = parsed.searchParams.get('id');

			// Enforce strict PostgREST column typing: non-UUID in user_id or non-integer in id returns 400
			if (userIdIn) {
				if (!/^in\.\([0-9a-f-]{36}(,[0-9a-f-]{36})*\)$/i.test(userIdIn)) {
					return { status: 400, body: { error: 'invalid input syntax for type uuid' } };
				}
				return {
					body: {
						data: [
							// Row 42 overlaps with legacy id=42 to verify deduplication
							{ id: 42, user_id: uuid1, full_name: 'Bridged Legacy Volunteer' },
							{ id: 88, user_id: uuid2, full_name: 'UUID Volunteer' }
						]
					}
				};
			}

			if (idIn) {
				if (!/^in\.\([1-9]\d*(,[1-9]\d*)*\)$/.test(idIn)) {
					return { status: 400, body: { error: 'invalid input syntax for type bigint' } };
				}
				if (idIn.includes('42')) {
					return {
						body: {
							data: [
								{ id: 42, user_id: uuid1, full_name: 'Bridged Legacy Volunteer' },
								{ id: 77, user_id: null, full_name: 'Legacy Numeric Only' }
							]
						}
					};
				}
				return {
					body: {
						data: [{ id: 1018, user_id: null, full_name: 'Legacy Second Chunk' }]
					}
				};
			}

			return { status: 400, body: { error: 'Expected user_id or id filter' } };
		}
		return { body: { data: [] } };
	});

	const bundle = await loadVolunteerEventBundle(fetchImpl, 'ev-legacy', {
		includeEmails: false,
		includeSignups: true,
		errorMode: 'sveltekit'
	});

	const userProfileCalls = calls.filter(
		(url) => url.startsWith('/api/v1/profiles?') && url.includes('user_id=in.')
	);
	const legacyProfileCalls = calls.filter(
		(url) =>
			url.startsWith('/api/v1/profiles?') && url.includes('id=in.') && !url.includes('user_id=')
	);

	// 2 unique UUIDs -> 1 user_id batch; 21 unique numeric IDs (42, 77, 1000..1018) -> 2 id batches (20 + 1)
	assert.equal(userProfileCalls.length, 1);
	assert.equal(legacyProfileCalls.length, 2);
	assert.ok(legacyProfileCalls[0].includes('id=in.%2842%2C77%2C1000'));
	assert.ok(legacyProfileCalls[1].includes('id=in.%281018%29'));

	// Overlapping row (id: 42, user_id: uuid1) deduplicated cleanly across user_id and id queries
	assert.deepEqual(
		bundle.profiles.map((/** @type {any} */ p) => p.id),
		[42, 88, 77, 1018]
	);

	// If profiles.id is UUID-typed in a newer DB and rejects numeric id=in.(42) with 400,
	// sveltekit mode preserves UUID profiles and returns 200 instead of throwing 400.
	const uuidPkDbMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return {
				body: {
					data: [
						{ id: 'su-uuid', volunteer_user_id: uuid1 },
						{ id: 'su-legacy', volunteer_user_id: 42 }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/profiles?')) {
			if (url.includes('user_id=in.')) {
				return {
					body: { data: [{ id: makeUuid(500), user_id: uuid1, full_name: 'Modern Rider' }] }
				};
			}
			return { status: 400, body: { error: 'invalid input syntax for type uuid: "42"' } };
		}
		return { body: { data: [] } };
	});

	const fallbackBundle = await loadVolunteerEventBundle(uuidPkDbMock.fetchImpl, 'ev-uuid-pk', {
		errorMode: 'sveltekit'
	});
	assert.equal(fallbackBundle.profiles.length, 1);
	assert.equal(fallbackBundle.profiles[0].user_id, uuid1);
});

test('loadVolunteerEventBundle supports opposite email sort orders, includeSignups: false, and falls back to [] when volunteer-event-emails fails', async () => {
	const manageEmailsMock = createFetchMock(() => ({
		body: { data: [{ id: 'em-1' }] }
	}));
	const manageBundle = await loadVolunteerEventBundle(manageEmailsMock.fetchImpl, 'ev-2', {
		includeEmails: true,
		emailOrder: 'created_at.desc',
		includeSignups: false,
		errorMode: 'warn'
	});
	assert.equal(manageBundle.eventEmails.length, 1);
	assert.ok(
		manageEmailsMock.calls.includes(
			'/api/v1/volunteer-event-emails?event_id=eq.ev-2&order=created_at.desc'
		)
	);
	assert.equal(
		manageEmailsMock.calls.some((url) => url.startsWith('/api/v1/volunteer-signups')),
		false
	);

	const editEmailsFailMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-event-emails?')) {
			return { status: 500, body: { error: 'emails unavailable' } };
		}
		return { body: { data: [] } };
	});
	const editBundle = await loadVolunteerEventBundle(editEmailsFailMock.fetchImpl, 'ev-2', {
		includeEmails: true,
		emailOrder: 'send_offset_minutes.asc',
		includeSignups: false,
		errorMode: 'throw'
	});
	assert.ok(
		editEmailsFailMock.calls.includes(
			'/api/v1/volunteer-event-emails?event_id=eq.ev-2&order=send_offset_minutes.asc'
		)
	);
	assert.deepEqual(editBundle.eventEmails, []);
});

test('loadVolunteerEventBundle preserves sveltekit, warn, and throw errorModes across 403, 404, and 500 responses', async () => {
	// 1. sveltekit mode: 403 on signups/profiles -> [], 500 on signups -> throws SvelteKit HttpError
	const public403Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { status: 403, body: { error: 'Forbidden' } };
		}
		return { body: { data: [] } };
	});
	const public403Bundle = await loadVolunteerEventBundle(public403Mock.fetchImpl, 'ev-pub', {
		errorMode: 'sveltekit'
	});
	assert.deepEqual(public403Bundle.signups, []);
	assert.deepEqual(public403Bundle.profiles, []);

	const profile403Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { body: { data: [{ id: 's-1', volunteer_user_id: makeUuid(99) }] } };
		}
		if (
			url.startsWith('/api/v1/profiles?') ||
			url.startsWith('/api/v1/volunteer-signup-shifts?') ||
			url.startsWith('/api/v1/volunteer-signup-responses?')
		) {
			return { status: 403, body: { error: 'Forbidden' } };
		}
		return { body: { data: [] } };
	});
	const profile403Bundle = await loadVolunteerEventBundle(profile403Mock.fetchImpl, 'ev-pub', {
		errorMode: 'sveltekit'
	});
	assert.equal(profile403Bundle.signups.length, 1);
	assert.deepEqual(profile403Bundle.signupShifts, []);
	assert.deepEqual(profile403Bundle.signupResponses, []);
	assert.deepEqual(profile403Bundle.profiles, []);

	const sveltekit500Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { status: 500, body: { error: 'Database offline' } };
		}
		return { body: { data: [] } };
	});
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(sveltekit500Mock.fetchImpl, 'ev-pub', { errorMode: 'sveltekit' }),
		/** @param {any} err */ (err) =>
			err?.status === 500 && err?.body?.message === 'Database offline'
	);

	// 2. warn mode: 403/404 -> silent [], 500 -> console.warn + []
	const warn404Mock = createFetchMock(() => ({ status: 404, body: { error: 'Not found' } }));
	const warn404Result = await captureConsoleWarn(() =>
		loadVolunteerEventBundle(warn404Mock.fetchImpl, 'ev-warn', {
			includeEmails: true,
			errorMode: 'warn'
		})
	);
	assert.equal(warn404Result.warnings.length, 0);
	assert.deepEqual(warn404Result.result.opportunities, []);

	const warn500Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { status: 500, body: { error: 'Upstream failure' } };
		}
		return { body: { data: [] } };
	});
	const warn500Result = await captureConsoleWarn(() =>
		loadVolunteerEventBundle(warn500Mock.fetchImpl, 'ev-warn', {
			includeEmails: true,
			errorMode: 'warn'
		})
	);
	assert.equal(warn500Result.warnings.length, 1);
	assert.equal(warn500Result.warnings[0][0], 'Unable to load volunteer opportunities');
	assert.deepEqual(warn500Result.result.opportunities, []);

	// 3. throw mode: throws Error with .status on non-email failures
	const throwMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
			return { status: 502, body: { error: 'Bad gateway' } };
		}
		return { body: { data: [] } };
	});
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(throwMock.fetchImpl, 'ev-edit', {
				includeEmails: true,
				includeSignups: false,
				errorMode: 'throw'
			}),
		/** @param {any} err */ (err) => err instanceof Error && /** @type {any} */ (err).status === 502
	);
});

test('buildVolunteerSignupStats computes shiftSignupCounts, approvalCounts, userSignups, and masks sponsorship previews', () => {
	const signups = [
		{ id: 'su-1', volunteer_user_id: 'user-1', volunteer_email: 'other@example.org' },
		{ id: 'su-2', volunteer_user_id: null, volunteer_email: 'rider@example.org' },
		{ id: 'su-3', volunteer_user_id: 'user-9', volunteer_email: 'someone@example.org' },
		{ id: 'su-legacy', volunteer_user_id: 42, volunteer_email: 'legacy@example.org' }
	];
	const signupShifts = [
		{ shift_id: 'sh-1', status: 'approved' },
		{ shift_id: 'sh-1', status: 'waitlisted' },
		{ volunteer_shift_id: 'sh-1', status: 'approved' },
		{ shiftId: 'sh-2', status: 'confirmed' },
		{ shift_id: 'sh-2', status: 'pending' }
	];

	const stats = buildVolunteerSignupStats({
		signups,
		signupShifts,
		user: { id: 'user-1', email: null },
		profile: { id: 42, email: 'rider@example.org' },
		isSponsorshipPreview: false
	});

	assert.deepEqual(stats.shiftSignupCounts, {
		'sh-1': { approved: 2, waitlisted: 1 },
		'sh-2': { approved: 0, waitlisted: 0 }
	});
	assert.deepEqual(stats.approvalCounts, {
		confirmed: 3,
		pending: 1
	});
	assert.deepEqual(
		stats.userSignups.map((s) => s.id),
		['su-1', 'su-2', 'su-legacy']
	);

	const previewMasked = buildVolunteerSignupStats({
		signups,
		signupShifts,
		user: { id: 'user-1', email: 'rider@example.org' },
		profile: { email: 'rider@example.org' },
		isSponsorshipPreview: true
	});
	assert.deepEqual(previewMasked, {
		shiftSignupCounts: {},
		approvalCounts: { confirmed: 0, pending: 0 },
		userSignups: []
	});
});

test('detail +page.server.js batches multi-opportunity shifts, reconciles Road ID profile, and masks draft sponsorship previews', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = '8d740d62-36d8-4559-aaba-dd340d6aadda';
	const hostUserId = makeUuid(50);

	// 1. Public load on 3-opportunity event (Rob Dollar Bike Rodeo shape) with 403 on signups
	const publicMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'rob-dollar-bike-rodeo',
						title: 'Rob Dollar Bike Rodeo',
						status: 'published',
						event_start: '2027-04-01T15:00:00.000Z',
						event_end: '2027-04-01T19:00:00.000Z',
						contact_email: 'rodeo@3fp.org',
						host_user_id: hostUserId,
						host_group_id: { id: 'grp-1', name: 'TBAG' },
						event_type_slug: 'clinic'
					}
				}
			};
		}
		if (url.startsWith('/api/v1/groups?')) {
			return { body: { data: { id: 'grp-1', name: 'TBAG' } } };
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return { body: { data: { slug: 'clinic', event_type: 'Skills Clinic' } } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return {
				body: {
					data: [
						{ id: 'opp-coach', title: 'Cycling Skills Coach' },
						{ id: 'opp-mech', title: 'Bike Mechanic' },
						{ id: 'opp-greet', title: 'Welcome Station Greeter' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return {
				body: {
					data: [
						{ id: 'sh-1', opportunity_id: 'opp-coach', starts_at: '2027-04-01T15:00:00.000Z' },
						{ id: 'sh-2', opportunity_id: 'opp-mech', starts_at: '2027-04-01T15:30:00.000Z' },
						{ id: 'sh-3', opportunity_id: 'opp-greet', starts_at: '2027-04-01T14:30:00.000Z' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
			return { body: { data: [{ id: 'cq-1', label: 'T-shirt size' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { status: 403, body: { error: 'Forbidden' } };
		}
		throw new Error(`Unexpected public detail URL: ${url}`);
	});

	/** @type {Record<string, string>} */
	const headers = {};
	const publicData = await loadDetail(
		/** @type {any} */ ({
			params: { slug: 'rob-dollar-bike-rodeo' },
			fetch: publicMock.fetchImpl,
			cookies: { get: () => null },
			url: new URL('https://3fp.org/volunteer/rob-dollar-bike-rodeo'),
			setHeaders: (/** @type {Record<string, string>} */ h) => Object.assign(headers, h)
		})
	);

	// 3 opportunities hydrated in a SINGLE batched shift call instead of 3 eq. calls
	const shiftCalls = publicMock.calls.filter((url) =>
		url.startsWith('/api/v1/volunteer-opportunity-shifts?')
	);
	assert.equal(shiftCalls.length, 1);
	assert.ok(shiftCalls[0].includes('opportunity_id=in.%28opp-coach%2Copp-mech%2Copp-greet%29'));
	assert.equal(publicData.opportunities.length, 3);
	assert.equal(publicData.opportunities[0].shifts[0].id, 'sh-1');
	assert.equal(publicData.opportunities[1].shifts[0].id, 'sh-2');
	assert.equal(publicData.opportunities[2].shifts[0].id, 'sh-3');
	assert.deepEqual(publicData.signups, []);
	assert.deepEqual(publicData.profiles, []);
	assert.deepEqual(publicData.shiftSignupCounts, {});
	assert.deepEqual(publicData.approvalCounts, { confirmed: 0, pending: 0 });
	assert.equal(headers['cache-control'], undefined);

	// 2. Non-host reviewer draft sponsorship preview clears contact fields, signups, profiles, and signup counts
	const reviewerId = makeUuid(77);
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: reviewerId, email: 'reviewer@example.org' },
		verified: true,
		tokenPayload: null
	};
	routeMocks.state.safetyState = {
		roadIdProfile: { full_name: 'Road ID Reviewer', phone: '+16025550100' },
		emergencyContacts: [{ id: 1, contact_name: 'Pat', contact_phone: '+16025550199' }],
		claimedCodes: []
	};
	routeMocks.state.pendingPreview = {
		request: { id: 'req-1', status: 'pending' }
	};

	const draftPreviewMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'draft-rodeo',
						title: 'Draft Rodeo',
						status: 'draft',
						contact_email: 'private@3fp.org',
						contact_phone: '602-555-0123',
						host_user_id: hostUserId,
						host_group_id: null
					}
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return {
				body: {
					data: [
						{
							id: 'su-secret',
							volunteer_user_id: reviewerId,
							volunteer_email: 'reviewer@example.org'
						}
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			return { body: { data: [{ id: 'ss-secret', shift_id: 'sh-1', status: 'approved' }] } };
		}
		if (url.startsWith('/api/v1/profiles?')) {
			if (url.includes('single=true')) {
				return {
					body: {
						data: {
							user_id: reviewerId,
							full_name: 'Reviewer Profile',
							email: 'reviewer@example.org',
							admin: false
						}
					}
				};
			}
			return { body: { data: [{ id: 'p-1', user_id: reviewerId }] } };
		}
		return { body: { data: [] } };
	});

	/** @type {Record<string, string>} */
	const draftHeaders = {};
	const draftPreviewData = await loadDetail(
		/** @type {any} */ ({
			params: { slug: 'draft-rodeo' },
			fetch: draftPreviewMock.fetchImpl,
			cookies: { get: () => null },
			url: new URL('https://3fp.org/volunteer/draft-rodeo'),
			setHeaders: (/** @type {Record<string, string>} */ h) => Object.assign(draftHeaders, h)
		})
	);

	assert.equal(draftHeaders['cache-control'], 'private, no-store');
	assert.equal(draftPreviewData.isSponsorshipPreview, true);
	assert.equal(draftPreviewData.draftForbidden, false);
	assert.equal(draftPreviewData.event.contact_email, null);
	assert.equal(draftPreviewData.event.contact_phone, null);
	assert.equal(draftPreviewData.organizerEmail, '');
	assert.deepEqual(draftPreviewData.signups, []);
	assert.deepEqual(draftPreviewData.signupShifts, []);
	assert.deepEqual(draftPreviewData.signupResponses, []);
	assert.deepEqual(draftPreviewData.profiles, []);
	assert.deepEqual(draftPreviewData.shiftSignupCounts, {});
	assert.deepEqual(draftPreviewData.approvalCounts, { confirmed: 0, pending: 0 });
	assert.deepEqual(draftPreviewData.userSignups, []);
	assert.equal(draftPreviewData.profile, null);

	// 3. _loadVolunteerEvent with hydrateBundle: false skips child bundle tables while reconciling Road ID profile
	routeMocks.state.pendingPreview = null;
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: hostUserId, email: 'host@3fp.org' },
		verified: true,
		tokenPayload: null
	};
	const unhydratedCallsMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'rob-dollar-bike-rodeo',
						status: 'published',
						contact_email: 'host@3fp.org',
						host_user_id: hostUserId,
						host_group_id: null
					}
				}
			};
		}
		if (url.startsWith('/api/v1/profiles?')) {
			return {
				body: {
					data: {
						user_id: hostUserId,
						full_name: '',
						email: 'host@3fp.org',
						phone: '',
						admin: false
					}
				}
			};
		}
		throw new Error(`Unexpected child query when hydrateBundle is false: ${url}`);
	});

	const baseOnly = await _loadVolunteerEvent(
		/** @type {any} */ ({
			params: { slug: 'rob-dollar-bike-rodeo' },
			fetch: unhydratedCallsMock.fetchImpl,
			cookies: { get: () => null },
			url: new URL('https://3fp.org/volunteer/rob-dollar-bike-rodeo'),
			setHeaders: () => {}
		}),
		{ hydrateBundle: false }
	);
	assert.equal(baseOnly.canManageEvent, true);
	assert.equal(baseOnly.profile?.full_name, 'Road ID Reviewer');
	assert.equal(baseOnly.profile?.emergency_contact_name, 'Pat');
	assert.deepEqual(baseOnly.opportunities, []);
	assert.deepEqual(baseOnly.signups, []);
});

test('manage/+page.server.js enforces 303 redirects before child queries and runs single-pass bundle hydration with PageData parity', async () => {
	const eventId = makeUuid(100);
	const hostUserId = makeUuid(101);
	const volunteerUuid = makeUuid(202);

	const baseEventResponder = (/** @type {string} */ url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'spring-cleanup',
						title: 'Spring Cleanup',
						status: 'published',
						contact_email: 'cleanup@3fp.org',
						host_user_id: hostUserId,
						host_group_id: { id: 'grp-10', name: 'Cleanup Crew' }
					}
				}
			};
		}
		if (url.startsWith('/api/v1/groups?')) {
			return { body: { data: { id: 'grp-10', name: 'Cleanup Crew' } } };
		}
		if (url.startsWith('/api/v1/profiles?') && url.includes('single=true')) {
			return {
				body: {
					data: {
						user_id: routeMocks.state.session.user?.id ?? hostUserId,
						full_name: 'Host Rider',
						email: 'host@3fp.org',
						admin: false
					}
				}
			};
		}
		if (url.startsWith('/api/v1/group-members?')) {
			return { body: { data: [{ user_id: hostUserId, profile: { email: 'host@3fp.org' } }] } };
		}
		if (url.startsWith('/api/v1/v-volunteer-event-hosts-with-profiles?')) {
			return { body: { data: [] } };
		}
		return undefined;
	};

	// 1. Unauthenticated -> 303 redirect to ?auth=required&returnTo=... with ZERO child bundle queries
	routeMocks.state = createDefaultRouteState();
	const unauthMock = createFetchMock((url) => {
		const baseReply = baseEventResponder(url);
		if (baseReply) return baseReply;
		throw new Error(`Child query ran before unauthenticated redirect: ${url}`);
	});

	await assert.rejects(
		() =>
			loadManage(
				/** @type {any} */ ({
					params: { slug: 'spring-cleanup' },
					fetch: unauthMock.fetchImpl,
					cookies: { get: () => null },
					url: new URL('https://3fp.org/volunteer/spring-cleanup/manage?tab=roster'),
					setHeaders: () => {}
				})
			),
		/** @param {any} err */ (err) =>
			err?.status === 303 &&
			err?.location ===
				'/volunteer/spring-cleanup?auth=required&returnTo=%2Fvolunteer%2Fspring-cleanup%2Fmanage%3Ftab%3Droster'
	);

	// 2. Authenticated non-manager -> 303 redirect to ?auth=forbidden with ZERO child bundle queries
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: makeUuid(999), email: 'visitor@3fp.org' },
		verified: true,
		tokenPayload: null
	};
	const forbiddenMock = createFetchMock((url) => {
		const baseReply = baseEventResponder(url);
		if (baseReply) return baseReply;
		throw new Error(`Child query ran before forbidden redirect: ${url}`);
	});

	await assert.rejects(
		() =>
			loadManage(
				/** @type {any} */ ({
					params: { slug: 'spring-cleanup' },
					fetch: forbiddenMock.fetchImpl,
					cookies: { get: () => null },
					url: new URL('https://3fp.org/volunteer/spring-cleanup/manage'),
					setHeaders: () => {}
				})
			),
		/** @param {any} err */ (err) =>
			err?.status === 303 && err?.location === '/volunteer/spring-cleanup?auth=forbidden'
	);

	// 3. Authorized host -> single-pass child queries + full PageData parity
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: hostUserId, email: 'host@3fp.org' },
		verified: true,
		tokenPayload: null
	};
	const manageMock = createFetchMock((url) => {
		const baseReply = baseEventResponder(url);
		if (baseReply) return baseReply;
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return {
				body: {
					data: [
						{ id: 'opp-1', title: 'Check-In' },
						{ id: 'opp-2', title: 'Course Sweep' },
						{ id: 'opp-3', title: 'Hydration' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return {
				body: {
					data: [{ id: 'sh-1', opportunity_id: 'opp-1', starts_at: '2027-05-01T15:00:00.000Z' }]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
			return { body: { data: [{ id: 'q-1', position: 0 }] } };
		}
		if (url.startsWith('/api/v1/volunteer-event-emails?')) {
			return { body: { data: [{ id: 'em-1', subject: 'Welcome' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return {
				body: {
					data: [
						{
							id: 'su-1',
							volunteer_user_id: volunteerUuid,
							volunteer_email: 'vol@3fp.org'
						},
						{
							id: 'su-host',
							volunteer_user_id: hostUserId,
							volunteer_email: 'host@3fp.org'
						},
						{
							id: 'su-legacy',
							volunteer_user_id: 501,
							volunteer_email: 'legacy@3fp.org'
						}
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			return {
				body: {
					data: [
						{ id: 'ss-1', signup_id: 'su-1', shift_id: 'sh-1', status: 'approved' },
						{ id: 'ss-2', signup_id: 'su-host', shift_id: 'sh-1', status: 'pending' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-signup-responses?')) {
			return { body: { data: [{ id: 'sr-1', signup_id: 'su-1', question_id: 'q-1' }] } };
		}
		if (url.startsWith('/api/v1/profiles?') && url.includes('user_id=in.')) {
			return {
				body: {
					data: [
						{ id: 'p-vol', user_id: volunteerUuid, full_name: 'Volunteer One' },
						{ id: 'p-host', user_id: hostUserId, full_name: 'Host Rider' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/profiles?') && url.includes('id=in.')) {
			return {
				body: {
					data: [
						{
							id: 501,
							user_id: null,
							full_name: 'Legacy Roster Volunteer',
							emergency_contact_name: 'Taylor',
							emergency_contact_phone: '602-555-0144'
						}
					]
				}
			};
		}
		throw new Error(`Unexpected manage URL: ${url}`);
	});

	const manageData = await loadManage(
		/** @type {any} */ ({
			params: { slug: 'spring-cleanup' },
			fetch: manageMock.fetchImpl,
			cookies: { get: () => null },
			url: new URL('https://3fp.org/volunteer/spring-cleanup/manage'),
			setHeaders: () => {}
		})
	);

	// Verify single-pass query counts for all child tables
	for (const prefix of [
		'/api/v1/volunteer-opportunities?',
		'/api/v1/volunteer-opportunity-shifts?',
		'/api/v1/volunteer-custom-questions?',
		'/api/v1/volunteer-event-emails?',
		'/api/v1/volunteer-signups?',
		'/api/v1/volunteer-signup-shifts?',
		'/api/v1/volunteer-signup-responses?'
	]) {
		assert.equal(
			manageMock.calls.filter((url) => url.startsWith(prefix)).length,
			1,
			`expected exactly 1 request for ${prefix}`
		);
	}
	assert.equal(
		manageMock.calls.filter(
			(url) => url.startsWith('/api/v1/profiles?') && url.includes('user_id=in.')
		).length,
		1
	);
	assert.equal(
		manageMock.calls.filter(
			(url) =>
				url.startsWith('/api/v1/profiles?') &&
				url.includes('id=in.%28501%29') &&
				!url.includes('user_id=')
		).length,
		1
	);
	assert.ok(
		manageMock.calls.includes(
			`/api/v1/volunteer-event-emails?event_id=eq.${eventId}&order=created_at.desc`
		)
	);
	assert.ok(
		manageMock.calls.includes(
			`/api/v1/volunteer-signups?event_id=eq.${eventId}&order=created_at.asc`
		)
	);

	// Verify PageData parity including computed signup stats and legacy numeric profile hydration
	assert.equal(manageData.event.id, eventId);
	assert.equal(manageData.opportunities.length, 3);
	assert.equal(manageData.opportunities[0].shifts.length, 1);
	assert.equal(manageData.customQuestions.length, 1);
	assert.equal(manageData.eventEmails.length, 1);
	assert.equal(manageData.signups.length, 3);
	assert.equal(manageData.signupShifts.length, 2);
	assert.equal(manageData.signupResponses.length, 1);
	assert.equal(manageData.profiles.length, 3);
	assert.equal(
		manageData.profiles.find((/** @type {any} */ p) => String(p.id) === '501')?.full_name,
		'Legacy Roster Volunteer'
	);
	assert.deepEqual(manageData.shiftSignupCounts, { 'sh-1': { approved: 1, waitlisted: 0 } });
	assert.deepEqual(manageData.approvalCounts, { confirmed: 1, pending: 1 });
	assert.deepEqual(
		manageData.userSignups.map((/** @type {any} */ s) => s.id),
		['su-host']
	);
	assert.equal(manageData.primaryHost.user_id, hostUserId);
	assert.equal(manageData.groupOwners.length, 1);
	assert.equal(manageData.returnTo, '/volunteer/spring-cleanup/manage');
});

test('edit/+page.server.js enforces 303 redirects and hydrates bundle with send_offset_minutes.asc, String shift keys, and no signup queries', async () => {
	const eventId = makeUuid(300);
	const hostUserId = makeUuid(301);

	// 1. Unauthenticated -> 303 redirect with zero API calls
	routeMocks.state = createDefaultRouteState();
	const unauthEditMock = createFetchMock((url) => {
		throw new Error(`Unexpected API call before unauthenticated edit redirect: ${url}`);
	});
	await assert.rejects(
		() =>
			loadEdit(
				/** @type {any} */ ({
					params: { slug: 'fall-clinic' },
					cookies: { get: () => null },
					fetch: unauthEditMock.fetchImpl,
					url: new URL('https://3fp.org/volunteer/fall-clinic/edit')
				})
			),
		/** @param {any} err */ (err) =>
			err?.status === 303 &&
			err?.location ===
				'/volunteer/fall-clinic?auth=required&returnTo=%2Fvolunteer%2Ffall-clinic%2Fedit'
	);

	// 2. Non-manager -> 303 redirect before child bundle queries
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: makeUuid(888), email: 'other@3fp.org' },
		verified: true,
		tokenPayload: null
	};
	const forbiddenEditMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'fall-clinic',
						host_user_id: hostUserId,
						created_by_user_id: hostUserId,
						host_group_id: null
					}
				}
			};
		}
		if (url.startsWith('/api/v1/profiles?')) {
			return { body: { data: { admin: false } } };
		}
		if (url.startsWith('/api/v1/v-volunteer-event-hosts-with-profiles?')) {
			return { body: { data: [] } };
		}
		throw new Error(`Unexpected child query before forbidden edit redirect: ${url}`);
	});
	await assert.rejects(
		() =>
			loadEdit(
				/** @type {any} */ ({
					params: { slug: 'fall-clinic' },
					cookies: { get: () => null },
					fetch: forbiddenEditMock.fetchImpl,
					url: new URL('https://3fp.org/volunteer/fall-clinic/edit')
				})
			),
		/** @param {any} err */ (err) =>
			err?.status === 303 && err?.location === '/volunteer/fall-clinic?auth=forbidden'
	);

	// 3. Authorized edit load -> hydrates bundle with send_offset_minutes.asc, skips signups, normalizes String shift keys
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: hostUserId, email: 'host@3fp.org' },
		verified: true,
		tokenPayload: null
	};
	routeMocks.state.hostGroupDirectory = {
		hostGroups: [{ id: 'grp-edit', name: 'Edit Group' }],
		managedGroupIds: ['grp-edit']
	};
	routeMocks.state.activeSponsorshipRequest = { id: 'sp-1', status: 'pending' };

	const editMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'fall-clinic',
						title: 'Fall Clinic',
						host_user_id: hostUserId,
						created_by_user_id: hostUserId,
						host_group_id: 'grp-edit'
					}
				}
			};
		}
		if (url.startsWith('/api/v1/profiles?')) {
			return { body: { data: { admin: true } } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 77, title: 'Helmet Fitter' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return {
				body: {
					data: [{ id: 'sh-77', opportunity_id: '77', starts_at: '2027-10-01T16:00:00.000Z' }]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
			return { body: { data: [{ id: 'q-edit', label: 'Certifications' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-event-emails?')) {
			return { body: { data: [{ id: 'em-edit', send_offset_minutes: -1440 }] } };
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return { body: { data: [{ slug: 'clinic', event_type: 'Clinic', description: 'Clinic' }] } };
		}
		throw new Error(`Unexpected edit URL: ${url}`);
	});

	const editData = await loadEdit(
		/** @type {any} */ ({
			params: { slug: 'fall-clinic' },
			cookies: { get: () => null },
			fetch: editMock.fetchImpl,
			url: new URL('https://3fp.org/volunteer/fall-clinic/edit')
		})
	);

	assert.ok(
		editMock.calls.includes(
			`/api/v1/volunteer-event-emails?event_id=eq.${eventId}&order=send_offset_minutes.asc`
		)
	);
	assert.equal(
		editMock.calls.some((url) => url.startsWith('/api/v1/volunteer-signups')),
		false
	);
	assert.equal(editData.event.id, eventId);
	assert.equal(editData.opportunities.length, 1);
	assert.equal(editData.opportunities[0].shifts.length, 1);
	assert.equal(editData.opportunities[0].shifts[0].id, 'sh-77');
	assert.equal(editData.customQuestions.length, 1);
	assert.equal(editData.eventEmails.length, 1);
	assert.deepEqual(editData.hostGroups, [{ id: 'grp-edit', name: 'Edit Group' }]);
	assert.deepEqual(editData.ownerGroupIds, ['grp-edit']);
	assert.deepEqual(editData.activeSponsorshipRequest, { id: 'sp-1', status: 'pending' });
	assert.equal(editData.isAdmin, true);
	assert.equal(editData.returnTo, '/volunteer/fall-clinic/edit');
});
