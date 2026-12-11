import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { reconcileRiderSafetyData } from './roadIdProfile.js';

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

/** @type {{ state: RouteTestState, reconcileRiderSafetyData: typeof reconcileRiderSafetyData, supabaseFactory: ((token: string | null) => any) | null, serviceSupabaseFactory: (() => any) | null, errorPageState: { status: number, error: { message: string } | null } }} */
const routeMocks = {
	state: createDefaultRouteState(),
	reconcileRiderSafetyData,
	supabaseFactory: null,
	serviceSupabaseFactory: null,
	errorPageState: {
		status: 500,
		error: null
	}
};

/** @type {Record<string, any>} */ (globalThis).__VOLUNTEER_BUNDLE_TEST_MOCKS__ = routeMocks;

const VIRTUAL_SESSION_URL = 'virtual:volunteer-bundle-test-session';
const VIRTUAL_SPONSORSHIPS_URL = 'virtual:volunteer-bundle-test-sponsorships';
const VIRTUAL_ROAD_ID_URL = 'virtual:volunteer-bundle-test-road-id';
const VIRTUAL_HOST_DIR_URL = 'virtual:volunteer-bundle-test-host-dir';
const VIRTUAL_SUPABASE_URL = 'virtual:volunteer-bundle-test-supabase';
const VIRTUAL_APP_STATE_URL = 'virtual:volunteer-bundle-test-app-state';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/state') {
			return { shortCircuit: true, url: VIRTUAL_APP_STATE_URL };
		}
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
					'export function createServiceSupabaseClient() { const factory = globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.serviceSupabaseFactory; return factory ? factory() : null; }'
				].join('\n')
			};
		}
		if (url === VIRTUAL_APP_STATE_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const page = { get status() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.errorPageState.status; }, get error() { return globalThis.__VOLUNTEER_BUNDLE_TEST_MOCKS__.errorPageState.error; } };'
			};
		}
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = readFileSync(filename, 'utf8');
			const compiled = compile(source, { filename, generate: 'server' });
			return {
				format: 'module',
				shortCircuit: true,
				source: compiled.js.code
			};
		}
		return nextLoad(url, context);
	}
});

const { buildVolunteerSignupStats, loadVolunteerEventBundle, loadVolunteerShiftSignupCounts } =
	await import('./volunteerEventBundle.js');
const { load: loadDetail, _loadVolunteerEvent } =
	await import('../../routes/volunteer/[slug]/+page.server.js');
const { load: loadManage } = await import('../../routes/volunteer/[slug]/manage/+page.server.js');
const { load: loadEdit } = await import('../../routes/volunteer/[slug]/edit/+page.server.js');
const { GET: getApiV1 } = await import('../../routes/api/v1/[...table]/+server.js');
const { default: ErrorBoundaryPage } = await import('../../routes/+error.svelte');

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
 * @param {() => Promise<any>} fn
 */
async function captureConsoleWarnRejection(fn) {
	/** @type {any[][]} */
	const warnings = [];
	/** @type {any[][]} */
	const errors = [];
	const origWarn = console.warn;
	const origError = console.error;
	console.warn = (...args) => {
		warnings.push(args);
	};
	console.error = (...args) => {
		errors.push(args);
	};
	try {
		await fn();
	} catch (err) {
		return { error: /** @type {any} */ (err), warnings, errors };
	} finally {
		console.warn = origWarn;
		console.error = origError;
	}
	throw new Error('Expected promise to reject, but it resolved');
}

/**
 * Renders SvelteKit's `+error.svelte` boundary for a thrown `HttpError` to verify manager-visible HTML.
 *
 * @param {any} httpError
 * @returns {string}
 */
function renderErrorBoundaryHtml(httpError) {
	routeMocks.errorPageState = {
		status: Number(httpError?.status) || 500,
		error:
			httpError?.body && typeof httpError.body === 'object'
				? httpError.body
				: { message: String(httpError?.message ?? '') }
	};
	return render(ErrorBoundaryPage).body;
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
		assert.deepEqual(parsed.searchParams.getAll('order'), ['id.asc']);
		assert.equal(parsed.searchParams.get('limit'), '500');
		assert.equal(parsed.searchParams.get('offset'), '0');
		assert.equal(parsed.searchParams.get('count'), 'exact');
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
	const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const leftStr = String(left ?? '');
	const rightStr = String(right ?? '');
	const bothUuids = col === 'id' && uuidRe.test(leftStr) && uuidRe.test(rightStr);
	const normLeft = bothUuids ? leftStr.toLowerCase() : leftStr;
	const normRight = bothUuids ? rightStr.toLowerCase() : rightStr;
	if (normLeft < normRight) return -1;
	if (normLeft > normRight) return 1;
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
 * GET handler so MAX_RESULT_ROWS=500, MAX_OFFSET=10_000 clamping, `query.gt(...)`, `count=exact`,
 * `query.or(...)`, and `searchParams.getAll('order')` are verified end-to-end.
 *
 * @param {Record<string, Record<string, any>[]>} tables
 * @param {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} queryLog
 */
function createInMemorySupabase(tables, queryLog) {
	return {
		from(/** @type {string} */ table) {
			/** @type {Array<(row: Record<string, any>) => boolean>} */
			const filters = [];
			/** @type {string[]} */
			const orFilters = [];
			/** @type {Array<[string, string]>} */
			const gtFilters = [];
			/** @type {Array<[string, boolean]>} */
			const orders = [];
			/** @type {[number, number] | null} */
			let rangeBounds = null;
			/** @type {string | null} */
			let countMode = null;
			let mode = 'many';

			const builder = {
				select(/** @type {string} */ _cols, /** @type {{ count?: string } | undefined} */ opts) {
					countMode = opts?.count ?? null;
					return builder;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((row) => String(row[col]) === String(val));
					return builder;
				},
				gt(/** @type {string} */ col, /** @type {any} */ val) {
					gtFilters.push([col, String(val)]);
					filters.push((row) => compareColumnValues(col, row[col], val) > 0);
					return builder;
				},
				gte(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((row) => compareColumnValues(col, row[col], val) >= 0);
					return builder;
				},
				lt(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((row) => compareColumnValues(col, row[col], val) < 0);
					return builder;
				},
				lte(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((row) => compareColumnValues(col, row[col], val) <= 0);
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
							orFilters: [...orFilters],
							gtFilters: [...gtFilters],
							countMode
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
						const exactCount = countMode ? rows.length : null;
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
									count: null,
									error: { code: 'PGRST116', message: 'Not single' }
								}).then(onFulfilled, onRejected);
							}
							return Promise.resolve({ data: rows[0], count: exactCount, error: null }).then(
								onFulfilled,
								onRejected
							);
						}
						if (mode === 'maybeSingle') {
							return Promise.resolve({
								data: rows[0] ?? null,
								count: exactCount,
								error: null
							}).then(onFulfilled, onRejected);
						}
						return Promise.resolve({ data: rows, count: exactCount, error: null }).then(
							onFulfilled,
							onRejected
						);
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

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} */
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
		assert.equal(shiftUrls.length, 3);

		const page0Params = new URL(shiftUrls[0], 'https://3fp.org').searchParams;
		const page1Params = new URL(shiftUrls[1], 'https://3fp.org').searchParams;
		assert.deepEqual(page0Params.getAll('order'), ['id.asc']);
		assert.equal(page0Params.get('limit'), '500');
		assert.equal(page0Params.get('offset'), '0');
		assert.equal(page0Params.get('count'), 'exact');
		assert.equal(page0Params.get('id'), null);
		assert.deepEqual(page1Params.getAll('order'), ['id.asc']);
		assert.equal(page1Params.get('limit'), '500');
		assert.equal(page1Params.get('offset'), '0');
		assert.equal(page1Params.get('count'), 'exact');
		assert.equal(page1Params.get('id'), `gt.${canonicalShifts[499].id}`);
		const countParams = new URL(shiftUrls[2], 'https://3fp.org').searchParams;
		assert.equal(countParams.get('id'), null);
		assert.equal(countParams.get('select'), 'id');
		assert.equal(countParams.get('limit'), '1');
		assert.equal(countParams.get('count'), 'exact');

		const shiftDbQueries = queryLog.filter((q) => q.table === 'volunteer_opportunity_shifts');
		assert.equal(shiftDbQueries.length, 3);
		assert.deepEqual(shiftDbQueries[0].orders, [['id', true]]);
		assert.deepEqual(shiftDbQueries[0].range, [0, 499]);
		assert.deepEqual(shiftDbQueries[0].gtFilters, []);
		assert.equal(shiftDbQueries[0].countMode, 'exact');
		assert.deepEqual(shiftDbQueries[1].orders, [['id', true]]);
		assert.deepEqual(shiftDbQueries[1].range, [0, 499]);
		assert.deepEqual(shiftDbQueries[1].gtFilters, [['id', canonicalShifts[499].id]]);
		assert.equal(shiftDbQueries[1].countMode, 'exact');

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

		// Exact 500-row boundary: one full page, one empty page, and a final count.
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
		assert.equal(exact500ShiftUrls.length, 3);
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

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} */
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

		// 11,200 rows -> 22 full pages, one short page, and one final count.
		const shiftUrls = apiCalls.filter((u) => u.startsWith('/api/v1/volunteer-opportunity-shifts?'));
		assert.equal(shiftUrls.length, 24);
		for (let pageIdx = 0; pageIdx < shiftUrls.length - 1; pageIdx += 1) {
			const params = new URL(shiftUrls[pageIdx], 'https://3fp.org').searchParams;
			assert.equal(params.get('offset'), '0');
			assert.equal(params.get('limit'), '500');
			assert.equal(params.get('count'), 'exact');
			assert.deepEqual(params.getAll('order'), ['id.asc']);
			if (pageIdx === 0) {
				assert.equal(params.get('id'), null);
			} else {
				assert.ok(params.get('id')?.startsWith('gt.00000000-'));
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
		const warnCapped = await captureConsoleWarnRejection(() =>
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
		assert.equal(warnCapped.error?.status, 502);
		assert.equal(warnCapped.error?.incomplete, true);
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
	const warnRepeated = await captureConsoleWarnRejection(() =>
		loadVolunteerEventBundle(repeatingMock.fetchImpl, 'ev-repeat', {
			includeSignups: false,
			errorMode: 'warn'
		})
	);
	assert.equal(warnRepeated.warnings.length, 1);
	assert.equal(warnRepeated.error?.status, 502);
	assert.equal(warnRepeated.error?.incomplete, true);

	// Explicit incomplete error if mock rows omit id cursor fields and exceed MAX_SHIFT_OFFSET=10_000 (>10,500 rows)
	const cursorlessMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-nocursor', title: 'Cursorless Station' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			const offset = Number(new URL(url, 'https://3fp.org').searchParams.get('offset') ?? '0');
			return {
				body: {
					data: Array.from({ length: 500 }, (_, idx) => ({
						opportunity_id: 'opp-nocursor',
						starts_at: new Date(
							Date.UTC(2027, 8, 1, 8, 0, 0) + (offset + idx) * 60_000
						).toISOString()
						// id omitted so primary-key keyset cursor cannot be constructed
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
		// 1. Manage `warn` mode: later-page 403/404 logs console.warn AND surfaces a manager-visible
		// SvelteKit HttpError(502) instead of returning empty shifts and an incomplete roster.
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'host@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		let shiftPageCalls = 0;
		const expectedDetailMsg = laterStatus === 403 ? 'Session expired' : 'Not found on page 2';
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
					body: { error: expectedDetailMsg }
				};
			}
			return { body: { data: [] } };
		});

		const warnManageOutcome = await captureConsoleWarnRejection(() =>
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
		assert.equal(warnManageOutcome.error?.status, 502);
		assert.equal(warnManageOutcome.error?.body?.isPublic, true);
		assert.equal(
			warnManageOutcome.error?.body?.message,
			'Unable to load the complete volunteer roster right now. Please try again in a moment.'
		);
		assert.equal(warnManageOutcome.errors.length, 1);
		assert.equal(warnManageOutcome.errors[0][0], 'Unable to load complete volunteer roster');
		assert.equal(warnManageOutcome.errors[0][1]?.detail, expectedDetailMsg);
		const manageErrorHtml = renderErrorBoundaryHtml(warnManageOutcome.error);
		assert.match(manageErrorHtml, /Something went\s*<span[^>]*>wrong<\/span>/);
		assert.match(manageErrorHtml, /Try Again/);
		assert.ok(
			manageErrorHtml.includes(
				'Error details: Unable to load the complete volunteer roster right now. Please try again in a moment.'
			)
		);
		assert.ok(!manageErrorHtml.includes(expectedDetailMsg));
		assert.doesNotMatch(manageErrorHtml, /Page Not\s*<span[^>]*>Found<\/span>/);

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
	const warnPartialBatch403 = await captureConsoleWarnRejection(() =>
		loadVolunteerEventBundle(partialBatch403Mock.fetchImpl, 'ev-partial-batch', {
			errorMode: 'warn'
		})
	);
	assert.equal(warnPartialBatch403.warnings.length, 1);
	assert.equal(warnPartialBatch403.warnings[0][0], 'Unable to load volunteer signup shifts');
	assert.equal(warnPartialBatch403.error?.status, 403);
	assert.equal(warnPartialBatch403.error?.isLaterPageFailure, true);
});

test('runBatchedQueries preserves substantive incomplete or 500 errors when an earlier chunk rejects with an optional 403', async () => {
	const twentyFiveSignups = Array.from({ length: 25 }, (_, idx) => ({
		id: `su-all-fail-${idx + 1}`,
		volunteer_user_id: makeUuid(9_000 + idx)
	}));

	// 1. Optional allowForbiddenEmpty resource (`volunteer-signup-shifts`):
	// Chunk 0 rejects with initial 403, Chunk 1 rejects with 500 -> 500 must NOT be masked as []
	let signupShiftChunkIndex = 0;
	const initial403Then500Mock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return { body: { data: twentyFiveSignups } };
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			signupShiftChunkIndex += 1;
			if (signupShiftChunkIndex === 1) {
				return { status: 403, body: { error: 'Forbidden chunk 1' } };
			}
			return { status: 500, body: { error: 'Database timeout on chunk 2' } };
		}
		return { body: { data: [] } };
	});

	await assert.rejects(
		() =>
			loadVolunteerEventBundle(initial403Then500Mock.fetchImpl, 'ev-403-500', {
				errorMode: 'sveltekit'
			}),
		/** @param {any} err */ (err) =>
			err?.status === 500 && err?.body?.message === 'Database timeout on chunk 2'
	);

	signupShiftChunkIndex = 0;
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(initial403Then500Mock.fetchImpl, 'ev-403-500', {
				errorMode: 'throw'
			}),
		/** @param {any} err */ (err) =>
			err instanceof Error &&
			/** @type {any} */ (err).status === 500 &&
			err.message === 'Database timeout on chunk 2'
	);

	signupShiftChunkIndex = 0;
	const warn403Then500SignupShifts = await captureConsoleWarn(() =>
		loadVolunteerEventBundle(initial403Then500Mock.fetchImpl, 'ev-403-500', {
			errorMode: 'warn'
		})
	);
	assert.equal(warn403Then500SignupShifts.warnings.length, 1);
	assert.equal(warn403Then500SignupShifts.warnings[0][0], 'Unable to load volunteer signup shifts');
	assert.equal(warn403Then500SignupShifts.warnings[0][1]?.status, 500);
	assert.equal(warn403Then500SignupShifts.warnings[0][1]?.message, 'Database timeout on chunk 2');

	// 2. Multi-chunk `volunteer-opportunity-shifts`:
	// Chunk 0 rejects immediately with 403 on page 0, while Chunk 1 succeeds on page 0 (500 rows)
	// and fails on page 1 with an incomplete-pagination error (both later-page 403 and cap 502).
	const twentyFiveOpportunities = Array.from({ length: 25 }, (_, idx) => ({
		id: `opp-chunk-${idx + 1}`,
		title: `Chunked Opportunity ${String(idx + 1).padStart(2, '0')}`
	}));
	const chunk1Page0Shifts = Array.from({ length: 500 }, (_, idx) => ({
		id: makeUuid(500_000 + idx),
		opportunity_id: 'opp-chunk-21',
		starts_at: new Date(Date.UTC(2027, 10, 1, 8, 0, 0) + idx * 60_000).toISOString()
	}));

	const makeChunk0ForbiddenChunk1IncompleteMock = (/** @type {'cap' | 'later403'} */ mode) => {
		let chunk1Calls = 0;
		return createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: twentyFiveOpportunities } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				if (url.includes('opp-chunk-1%2C')) {
					return { status: 403, body: { error: 'Initial chunk 0 forbidden' } };
				}
				chunk1Calls += 1;
				if (chunk1Calls === 1) {
					return { body: { data: chunk1Page0Shifts, count: 650 } };
				}
				if (mode === 'later403') {
					return { status: 403, body: { error: 'Chunk 1 page 2 expired session' } };
				}
				return { body: { data: chunk1Page0Shifts, count: 650 } };
			}
			return { body: { data: [] } };
		});
	};

	const capMock = makeChunk0ForbiddenChunk1IncompleteMock('cap');
	await assert.rejects(
		() =>
			loadVolunteerEventBundle(capMock.fetchImpl, 'ev-403-incomplete', {
				includeSignups: false,
				errorMode: 'sveltekit',
				maxShiftPages: 1
			}),
		/** @param {any} err */ (err) =>
			err?.status === 502 &&
			err?.incomplete === true &&
			typeof err?.body?.message === 'string' &&
			err.body.message.includes('1-page safety cap')
	);

	const warnCapMock = makeChunk0ForbiddenChunk1IncompleteMock('cap');
	const warnCapOutcome = await captureConsoleWarnRejection(() =>
		loadVolunteerEventBundle(warnCapMock.fetchImpl, 'ev-403-incomplete', {
			includeSignups: false,
			errorMode: 'warn',
			maxShiftPages: 1
		})
	);
	assert.equal(warnCapOutcome.error?.status, 502);
	assert.equal(warnCapOutcome.error?.incomplete, true);

	const later403Mock = makeChunk0ForbiddenChunk1IncompleteMock('later403');
	const warnLater403Outcome = await captureConsoleWarnRejection(() =>
		loadVolunteerEventBundle(later403Mock.fetchImpl, 'ev-403-later403', {
			includeSignups: false,
			errorMode: 'warn'
		})
	);
	assert.equal(warnLater403Outcome.error?.status, 403);
	assert.equal(warnLater403Outcome.error?.isLaterPageFailure, true);
	assert.equal(warnLater403Outcome.error?.message, 'Chunk 1 page 2 expired session');
});

test('manage/+page.server.js surfaces explicit manager-visible HttpError instead of an incomplete roster when shift hydration is capped or fails', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = makeUuid(850);
	const hostUserId = makeUuid(851);
	const volunteerUuid = makeUuid(852);
	routeMocks.state.session = {
		accessToken: 'test-token',
		user: { id: hostUserId, email: 'host@3fp.org' },
		verified: true,
		tokenPayload: null
	};

	// 1. Repeated/stalled pagination on `/manage` surfaces 502 HttpError + visible `+error.svelte` details
	const stalledPageRows = Array.from({ length: 500 }, (_, idx) => ({
		id: makeUuid(600_000 + idx),
		opportunity_id: 'opp-roster',
		starts_at: new Date(Date.UTC(2027, 11, 1, 8, 0, 0) + idx * 60_000).toISOString()
	}));
	const stalledManageMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'incomplete-roster-event',
						title: 'Incomplete Roster Event',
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
					data: { user_id: hostUserId, full_name: 'Host', email: 'host@3fp.org', admin: false }
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-roster', title: 'Registration Desk' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return { body: { data: stalledPageRows } };
		}
		if (url.startsWith('/api/v1/volunteer-signups?')) {
			return {
				body: {
					data: [
						{ id: 'su-roster-1', volunteer_user_id: volunteerUuid, volunteer_email: 'v@3fp.org' }
					]
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
			return {
				body: {
					data: [
						{
							id: 'ss-roster-1',
							signup_id: 'su-roster-1',
							shift_id: stalledPageRows[0].id,
							status: 'approved'
						}
					]
				}
			};
		}
		return { body: { data: [] } };
	});

	const stalledManageOutcome = await captureConsoleWarnRejection(() =>
		loadManage(
			/** @type {any} */ ({
				params: { slug: 'incomplete-roster-event' },
				fetch: stalledManageMock.fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/incomplete-roster-event/manage'),
				setHeaders: () => {}
			})
		)
	);
	assert.equal(stalledManageOutcome.error?.status, 502);
	assert.equal(stalledManageOutcome.error?.body?.isPublic, true);
	assert.equal(
		stalledManageOutcome.error?.body?.message,
		'Unable to load the complete volunteer roster right now. Please try again in a moment.'
	);
	assert.equal(stalledManageOutcome.errors.length, 1);
	assert.match(String(stalledManageOutcome.errors[0][1]?.detail ?? ''), /incomplete/i);
	const stalledHtml = renderErrorBoundaryHtml(stalledManageOutcome.error);
	assert.ok(
		stalledHtml.includes(
			'Error details: Unable to load the complete volunteer roster right now. Please try again in a moment.'
		)
	);
	assert.ok(!stalledHtml.includes('results are incomplete'));

	// 2. Page-0 500 on `volunteer-opportunity-shifts` when opportunities exist also surfaces 500 HttpError
	const shift500ManageMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: {
						id: eventId,
						slug: 'shift-500-event',
						title: 'Shift 500 Event',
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
					data: { user_id: hostUserId, full_name: 'Host', email: 'host@3fp.org', admin: false }
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-roster', title: 'Registration Desk' }] } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
			return {
				status: 500,
				body: {
					error:
						'Shift table read failed: permission denied for relation volunteer_opportunity_shifts (PGRST503)'
				}
			};
		}
		return { body: { data: [] } };
	});

	const shift500Outcome = await captureConsoleWarnRejection(() =>
		loadManage(
			/** @type {any} */ ({
				params: { slug: 'shift-500-event' },
				fetch: shift500ManageMock.fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/shift-500-event/manage'),
				setHeaders: () => {}
			})
		)
	);
	assert.equal(shift500Outcome.error?.status, 500);
	assert.equal(shift500Outcome.error?.body?.isPublic, true);
	assert.equal(
		shift500Outcome.error?.body?.message,
		'Unable to load the complete volunteer roster right now. Please try again in a moment.'
	);
	assert.equal(shift500Outcome.errors.length, 1);
	assert.equal(shift500Outcome.errors[0][0], 'Unable to load complete volunteer roster');
	assert.equal(
		shift500Outcome.errors[0][1]?.detail,
		'Shift table read failed: permission denied for relation volunteer_opportunity_shifts (PGRST503)'
	);
	const shift500Html = renderErrorBoundaryHtml(shift500Outcome.error);
	assert.match(shift500Html, /Try Again/);
	assert.ok(
		shift500Html.includes(
			'Error details: Unable to load the complete volunteer roster right now. Please try again in a moment.'
		)
	);
	assert.doesNotMatch(
		shift500Html,
		/Shift table read failed|permission denied|volunteer_opportunity_shifts|PGRST503/i
	);
});

test('fetchOpportunityShiftBatch never silently omits a shift rescheduled or moved behind the cursor between pages', async () => {
	routeMocks.state = createDefaultRouteState();
	const eventId = makeUuid(880);
	const hostUserId = makeUuid(881);
	const oppIds = ['opp-move-a', 'opp-move-b', 'opp-move-c'];
	const shiftsPerOpp = 220; // 660 shifts across 2 pages (500 + 160)
	const totalShifts = oppIds.length * shiftsPerOpp;

	const opportunities = oppIds.map((id, idx) => ({
		id,
		event_id: eventId,
		title: `Station ${idx + 1}`
	}));

	const buildInitialShifts = () =>
		Array.from({ length: totalShifts }, (_, index) => ({
			id: makeUuid(700_000 + index),
			opportunity_id: oppIds[index % oppIds.length],
			starts_at: new Date(Date.UTC(2027, 6, 10, 9, 0, 0) + index * 60_000).toISOString()
		}));

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} */
	const queryLog = [];
	const tables = {
		volunteer_events: [
			{
				id: eventId,
				slug: 'live-reschedule-rodeo',
				title: 'Live Reschedule Rodeo',
				status: 'published',
				event_start: '2027-07-10T06:00:00.000Z',
				event_end: '2027-07-12T20:00:00.000Z',
				contact_email: 'rodeo@3fp.org',
				host_user_id: hostUserId,
				created_by_user_id: hostUserId,
				host_group_id: null,
				event_type_slug: null
			}
		],
		volunteer_opportunities: opportunities,
		volunteer_opportunity_shifts: buildInitialShifts(),
		volunteer_custom_questions: [],
		volunteer_event_emails: [],
		volunteer_signups: [],
		volunteer_event_types: [],
		v_volunteer_event_hosts_with_profiles: [],
		profiles: [
			{
				id: 'prof-move-host',
				user_id: hostUserId,
				full_name: 'Move Host',
				email: 'rodeo@3fp.org',
				admin: false
			}
		]
	};

	try {
		routeMocks.supabaseFactory = () => createInMemorySupabase(tables, queryLog);
		routeMocks.state.session = {
			accessToken: 'test-token',
			user: { id: hostUserId, email: 'rodeo@3fp.org' },
			verified: true,
			tokenPayload: null
		};

		// 1. Rescheduling `starts_at` of an unfetched Page-1 shift (`index = 550`) earlier than all
		// Page-0 shifts between Page 0 and Page 1: primary-key `id.asc` keyset paging keeps the read
		// stable, returning all 660 shifts with the rescheduled shift sorted first!
		const earlyRescheduledIso = '2027-07-10T06:00:00.000Z';
		for (const runRouteLoad of [
			() =>
				loadDetail(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: rescheduleFetch,
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo'),
						setHeaders: () => {}
					})
				),
			() =>
				loadManage(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: rescheduleFetch,
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo/manage'),
						setHeaders: () => {}
					})
				),
			() =>
				loadEdit(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: rescheduleFetch,
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo/edit')
					})
				)
		]) {
			tables.volunteer_opportunity_shifts = buildInitialShifts();
			const targetShift = tables.volunteer_opportunity_shifts[550];
			const targetShiftId = targetShift.id;
			const targetOppIndex = 550 % oppIds.length;
			let shiftPageFetches = 0;

			/** @type {typeof globalThis.fetch} */
			var rescheduleFetch = async (input) => {
				const rawUrl = String(input);
				const parsedUrl = new URL(rawUrl, 'https://3fp.org');
				const tableParam = parsedUrl.pathname.replace(/^\/api\/v1\//, '');
				const response = await getApiV1({
					params: { table: tableParam },
					url: parsedUrl,
					cookies: { get: () => null }
				});
				if (tableParam === 'volunteer-opportunity-shifts') {
					shiftPageFetches += 1;
					if (shiftPageFetches === 1) {
						// Move unfetched second-page shift earlier than every shift on page 0
						targetShift.starts_at = earlyRescheduledIso;
					}
				}
				return response;
			};

			const loaded = await runRouteLoad();
			assert.equal(shiftPageFetches, 3);
			const loadedTotal = loaded.opportunities.reduce(
				(/** @type {number} */ sum, /** @type {any} */ opp) => sum + opp.shifts.length,
				0
			);
			assert.equal(loadedTotal, totalShifts);
			assert.equal(loaded.opportunities[targetOppIndex].shifts[0].id, targetShiftId);
			assert.equal(loaded.opportunities[targetOppIndex].shifts[0].starts_at, earlyRescheduledIso);
		}

		// 2. Moving an unfetched Page-1 shift behind the active `id` cursor (`id < page0CursorId`)
		// between Page 0 and Page 1: `count=exact` detects concurrent movement and reports incomplete
		// results (502) across bundle, detail, manage (with visible +error.svelte UI), and edit!
		const createBehindIdCursorFetch = (insert = false) => {
			tables.volunteer_opportunity_shifts = buildInitialShifts();
			let shiftPageFetches = 0;
			/** @type {typeof globalThis.fetch} */
			const fetchWithIdMove = async (input) => {
				const rawUrl = String(input);
				const parsedUrl = new URL(rawUrl, 'https://3fp.org');
				const tableParam = parsedUrl.pathname.replace(/^\/api\/v1\//, '');
				const response = await getApiV1({
					params: { table: tableParam },
					url: parsedUrl,
					cookies: { get: () => null }
				});
				if (tableParam === 'volunteer-opportunity-shifts') {
					shiftPageFetches += 1;
					if (shiftPageFetches === 1) {
						const shift = {
							...tables.volunteer_opportunity_shifts[550],
							id: makeUuid(1),
							starts_at: earlyRescheduledIso
						};
						if (insert) tables.volunteer_opportunity_shifts.push(shift);
						else tables.volunteer_opportunity_shifts[550] = shift;
					}
				}
				return response;
			};
			return fetchWithIdMove;
		};

		await assert.rejects(
			() =>
				loadDetail(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: createBehindIdCursorFetch(),
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo'),
						setHeaders: () => {}
					})
				),
			/** @param {any} err */ (err) =>
				err?.status === 502 &&
				err?.incomplete === true &&
				typeof err?.body?.message === 'string' &&
				err.body.message.includes('concurrent shift movement')
		);

		const manageMovedOutcome = await captureConsoleWarnRejection(() =>
			loadManage(
				/** @type {any} */ ({
					params: { slug: 'live-reschedule-rodeo' },
					fetch: createBehindIdCursorFetch(),
					cookies: { get: () => null },
					url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo/manage'),
					setHeaders: () => {}
				})
			)
		);
		assert.equal(manageMovedOutcome.error?.status, 502);
		assert.equal(manageMovedOutcome.error?.body?.isPublic, true);
		assert.equal(
			manageMovedOutcome.error?.body?.message,
			'Unable to load the complete volunteer roster right now. Please try again in a moment.'
		);
		assert.equal(manageMovedOutcome.errors.length, 1);
		assert.match(
			String(manageMovedOutcome.errors[0][1]?.detail ?? ''),
			/concurrent shift movement/
		);
		const movedErrorHtml = renderErrorBoundaryHtml(manageMovedOutcome.error);
		assert.ok(
			movedErrorHtml.includes(
				'Error details: Unable to load the complete volunteer roster right now. Please try again in a moment.'
			)
		);
		assert.ok(!movedErrorHtml.includes('concurrent shift movement'));

		await assert.rejects(
			() =>
				loadEdit(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: createBehindIdCursorFetch(true),
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo/edit')
					})
				),
			/** @param {any} err */ (err) => err?.status === 502 && err?.incomplete === true
		);

		await assert.rejects(
			() =>
				loadEdit(
					/** @type {any} */ ({
						params: { slug: 'live-reschedule-rodeo' },
						fetch: createBehindIdCursorFetch(),
						cookies: { get: () => null },
						url: new URL('https://3fp.org/volunteer/live-reschedule-rodeo/edit')
					})
				),
			/** @param {any} err */ (err) =>
				err instanceof Error &&
				/** @type {any} */ (err).status === 502 &&
				/** @type {any} */ (err).incomplete === true
		);
	} finally {
		routeMocks.supabaseFactory = null;
	}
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
		{ id: 'su-3', volunteer_user_id: 'user-9', volunteer_email: 'someone@example.org' }
	];
	const signupShifts = [
		{ shift_id: 'sh-1', status: 'approved', cancelled_at: null },
		{ shift_id: 'sh-1', status: 'waitlisted', cancelled_at: null },
		{ volunteer_shift_id: 'sh-1', status: 'approved', cancelled_at: null },
		{ shift_id: 'sh-1', status: 'approved', cancelled_at: '2026-12-08T12:00:00.000Z' },
		{ shift_id: 'sh-1', status: 'waitlisted', cancelled_at: '2026-12-08T12:05:00.000Z' },
		{ shiftId: 'sh-2', status: 'confirmed', cancelled_at: null },
		{ shift_id: 'sh-2', status: 'checked_in', cancelled_at: null },
		{ shift_id: 'sh-2', status: 'checked_in', cancelled_at: '2026-12-08T12:10:00.000Z' },
		{ shift_id: 'sh-2', status: 'pending', cancelled_at: null },
		{ shift_id: 'sh-2', status: 'pending', cancelled_at: '2026-12-08T12:15:00.000Z' }
	];

	const stats = buildVolunteerSignupStats({
		signups,
		signupShifts,
		user: { id: 'user-1', email: null },
		profile: { email: 'rider@example.org' },
		isSponsorshipPreview: false
	});

	assert.deepEqual(stats.shiftSignupCounts, {
		'sh-1': { approved: 2, waitlisted: 1 },
		'sh-2': { approved: 2, waitlisted: 0 }
	});
	assert.deepEqual(stats.approvalCounts, {
		confirmed: 4,
		pending: 1
	});
	assert.deepEqual(
		stats.userSignups.map((s) => s.id),
		['su-1', 'su-2']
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

test('detail +page.server.js batches multi-opportunity shifts, reconciles Ride Tag profile, and masks draft sponsorship previews', async () => {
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
		roadIdProfile: { full_name: 'Ride Tag Reviewer', phone: '+16025550100' },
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

	// 3. _loadVolunteerEvent with hydrateBundle: false skips child bundle tables while reconciling Ride Tag profile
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
	assert.equal(baseOnly.profile?.full_name, 'Ride Tag Reviewer');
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

	// Verify PageData parity including computed signup stats
	assert.equal(manageData.event.id, eventId);
	assert.equal(manageData.opportunities.length, 3);
	assert.equal(manageData.opportunities[0].shifts.length, 1);
	assert.equal(manageData.customQuestions.length, 1);
	assert.equal(manageData.eventEmails.length, 1);
	assert.equal(manageData.signups.length, 2);
	assert.equal(manageData.signupShifts.length, 2);
	assert.equal(manageData.signupResponses.length, 1);
	assert.equal(manageData.profiles.length, 2);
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

test('loadVolunteerShiftSignupCounts paginates and batches service-role queries, excludes cancelled rows, and degrades safely when service key is absent or query fails', async () => {
	// 1. Empty shift IDs returns {} without calling service client or warning
	let serviceCalled = 0;
	routeMocks.serviceSupabaseFactory = () => {
		serviceCalled += 1;
		return null;
	};
	const emptyOutcome = await captureConsoleWarn(() => loadVolunteerShiftSignupCounts([]));
	assert.deepEqual(emptyOutcome.result, {});
	assert.equal(emptyOutcome.warnings.length, 0);
	assert.equal(serviceCalled, 0);

	// 2. Missing service-role key returns null and logs a warning
	routeMocks.serviceSupabaseFactory = () => null;
	const missingKeyOutcome = await captureConsoleWarn(() =>
		loadVolunteerShiftSignupCounts(['sh-1'])
	);
	assert.equal(missingKeyOutcome.result, null);
	assert.equal(missingKeyOutcome.warnings.length, 1);
	assert.match(String(missingKeyOutcome.warnings[0][0]), /SUPABASE_SERVICE_ROLE_KEY/);

	// 3. Large event (>1,000 rows) + >20 shift IDs paginates across multiple pages without truncation
	const shiftIds = Array.from({ length: 22 }, (_, i) => `sh-${i + 1}`);
	/** @type {Record<string, any>[]} */
	const signupShiftRows = [];
	for (let i = 0; i < 1050; i += 1) {
		const status =
			i % 5 === 0
				? 'approved'
				: i % 5 === 1
					? 'confirmed'
					: i % 5 === 2
						? 'checked_in'
						: i % 5 === 3
							? 'waitlisted'
							: 'pending';
		signupShiftRows.push({
			id: makeUuid(20_000 + i),
			shift_id: 'sh-1',
			status,
			cancelled_at: null
		});
	}
	// Add cancelled rows that must be excluded, plus a row on batch 2 (sh-22)
	signupShiftRows.push(
		{
			id: makeUuid(30_001),
			shift_id: 'sh-1',
			status: 'approved',
			cancelled_at: '2026-12-09T00:00:00.000Z'
		},
		{
			id: makeUuid(30_002),
			shift_id: 'sh-1',
			status: 'confirmed',
			cancelled_at: '2026-12-09T00:00:00.000Z'
		},
		{
			id: makeUuid(30_003),
			shift_id: 'sh-1',
			status: 'checked_in',
			cancelled_at: '2026-12-09T00:00:00.000Z'
		},
		{
			id: makeUuid(30_004),
			shift_id: 'sh-1',
			status: 'waitlisted',
			cancelled_at: '2026-12-09T00:00:00.000Z'
		},
		{
			id: makeUuid(30_005),
			shift_id: 'sh-22',
			status: 'checked_in',
			cancelled_at: null
		}
	);

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} */
	const queryLog = [];
	const serviceDb = createInMemorySupabase({ volunteer_signup_shifts: signupShiftRows }, queryLog);
	routeMocks.serviceSupabaseFactory = () => serviceDb;

	const paginatedOutcome = await captureConsoleWarn(() => loadVolunteerShiftSignupCounts(shiftIds));
	assert.equal(paginatedOutcome.warnings.length, 0);
	// 1050 / 5 = 210 per bucket -> approved(210) + confirmed(210) + checked_in(210) = 630 occupied, 210 waitlisted
	assert.deepEqual(paginatedOutcome.result, {
		'sh-1': { approved: 630, waitlisted: 210 },
		'sh-22': { approved: 1, waitlisted: 0 }
	});
	// Batch 1 (20 shifts, 1054 rows -> 2 pages: 0..999 and 1000..1999) + Batch 2 (2 shifts, 1 row -> 1 page: 0..999) = 3 queries
	assert.equal(queryLog.length, 3);
	assert.deepEqual(queryLog[0].range, [0, 999]);
	assert.deepEqual(queryLog[1].range, [1000, 1999]);
	assert.deepEqual(queryLog[2].range, [0, 999]);

	// 4. Query error degrades safely to null with warning
	const failingClient = {
		from() {
			return {
				select() {
					return this;
				},
				in() {
					return this;
				},
				order() {
					return this;
				},
				range() {
					return Promise.resolve({ data: null, error: { message: 'connection lost' } });
				}
			};
		}
	};
	const errorOutcome = await captureConsoleWarn(() =>
		loadVolunteerShiftSignupCounts(['sh-1'], { serviceSupabase: failingClient })
	);
	assert.equal(errorOutcome.result, null);
	assert.equal(errorOutcome.warnings.length, 1);

	routeMocks.serviceSupabaseFactory = null;
});

test('detail +page.server.js aggregates public shiftSignupCounts via service role without leaking other volunteer rows and skips service role for drafts and sponsorship previews', async () => {
	const eventId = makeUuid(900);
	const hostUserId = makeUuid(901);
	const volunteerUserId = makeUuid(902);
	const otherVolunteerUserId = makeUuid(903);

	/** @type {Array<{ table: string, orders: Array<[string, boolean]>, range: [number, number] | null, orFilters: string[], gtFilters?: Array<[string, string]>, countMode?: string | null }>} */
	const serviceQueryLog = [];
	const serviceDb = createInMemorySupabase(
		{
			volunteer_signup_shifts: [
				{ id: makeUuid(910), shift_id: 'sh-full', status: 'approved', cancelled_at: null },
				{ id: makeUuid(911), shift_id: 'sh-full', status: 'confirmed', cancelled_at: null },
				{ id: makeUuid(912), shift_id: 'sh-full', status: 'checked_in', cancelled_at: null },
				{ id: makeUuid(913), shift_id: 'sh-full', status: 'waitlisted', cancelled_at: null },
				{
					id: makeUuid(914),
					shift_id: 'sh-full',
					status: 'approved',
					cancelled_at: '2026-12-09T01:00:00.000Z'
				},
				{ id: makeUuid(915), shift_id: 'sh-open', status: 'pending', cancelled_at: null }
			]
		},
		serviceQueryLog
	);

	try {
		// 1. Anonymous visitor on published event -> sees accurate counts, zero volunteer rows
		routeMocks.state = createDefaultRouteState();
		routeMocks.serviceSupabaseFactory = () => serviceDb;

		const anonMock = createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-events?')) {
				return {
					body: {
						data: {
							id: eventId,
							slug: 'community-cleanup',
							title: 'Community Cleanup',
							status: 'published',
							event_start: '2027-06-01T15:00:00.000Z',
							event_end: '2027-06-01T19:00:00.000Z',
							contact_email: 'host@3fp.org',
							host_user_id: hostUserId,
							host_group_id: null,
							waitlist_enabled: false
						}
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: [{ id: 'opp-1', title: 'Course Marshal' }] } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				return {
					body: {
						data: [
							{
								id: 'sh-full',
								opportunity_id: 'opp-1',
								capacity: 3,
								starts_at: '2027-06-01T15:00:00.000Z'
							},
							{
								id: 'sh-open',
								opportunity_id: 'opp-1',
								capacity: 5,
								starts_at: '2027-06-01T17:00:00.000Z'
							}
						]
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
				return { body: { data: [] } };
			}
			if (url.startsWith('/api/v1/volunteer-signups?')) {
				return { status: 403, body: { error: 'Forbidden' } };
			}
			throw new Error(`Unexpected anon URL: ${url}`);
		});

		const anonData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'community-cleanup' },
				fetch: anonMock.fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/community-cleanup'),
				setHeaders: () => {}
			})
		);

		assert.deepEqual(anonData.shiftSignupCounts, {
			'sh-full': { approved: 3, waitlisted: 1 },
			'sh-open': { approved: 0, waitlisted: 0 }
		});
		assert.deepEqual(anonData.signups, []);
		assert.deepEqual(anonData.signupShifts, []);
		assert.deepEqual(anonData.signupResponses, []);
		assert.deepEqual(anonData.profiles, []);
		assert.equal(serviceQueryLog.length, 1);

		// 2. Non-host logged-in volunteer -> sees accurate aggregate counts while payload only has own rows
		routeMocks.state = createDefaultRouteState();
		routeMocks.state.session = {
			accessToken: 'vol-token',
			user: { id: volunteerUserId, email: 'vol@3fp.org' },
			verified: true,
			tokenPayload: null
		};
		const volMock = createFetchMock((url) => {
			if (url.startsWith('/api/v1/volunteer-events?')) {
				return {
					body: {
						data: {
							id: eventId,
							slug: 'community-cleanup',
							title: 'Community Cleanup',
							status: 'published',
							event_start: '2027-06-01T15:00:00.000Z',
							event_end: '2027-06-01T19:00:00.000Z',
							contact_email: 'host@3fp.org',
							host_user_id: hostUserId,
							host_group_id: null
						}
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-opportunities?')) {
				return { body: { data: [{ id: 'opp-1', title: 'Course Marshal' }] } };
			}
			if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
				return {
					body: {
						data: [
							{
								id: 'sh-full',
								opportunity_id: 'opp-1',
								capacity: 3,
								starts_at: '2027-06-01T15:00:00.000Z'
							}
						]
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-custom-questions?')) {
				return { body: { data: [] } };
			}
			if (url.startsWith('/api/v1/volunteer-signups?')) {
				// RLS returns only this volunteer's own signup row
				return {
					body: {
						data: [
							{
								id: 'su-self',
								volunteer_user_id: volunteerUserId,
								volunteer_email: 'vol@3fp.org'
							}
						]
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-signup-shifts?')) {
				return {
					body: {
						data: [{ id: 'ss-self', signup_id: 'su-self', shift_id: 'sh-full', status: 'approved' }]
					}
				};
			}
			if (url.startsWith('/api/v1/volunteer-signup-responses?')) {
				return { body: { data: [{ id: 'sr-self', signup_id: 'su-self', question_id: 'q-1' }] } };
			}
			if (url.startsWith('/api/v1/profiles?')) {
				if (url.includes('single=true')) {
					return {
						body: {
							data: {
								user_id: volunteerUserId,
								full_name: 'Self Volunteer',
								email: 'vol@3fp.org',
								admin: false
							}
						}
					};
				}
				return {
					body: { data: [{ id: 'p-self', user_id: volunteerUserId, full_name: 'Self Volunteer' }] }
				};
			}
			if (url.startsWith('/api/v1/v-volunteer-event-hosts-with-profiles?')) {
				return { body: { data: [] } };
			}
			throw new Error(`Unexpected non-host URL: ${url}`);
		});

		const volData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'community-cleanup' },
				fetch: volMock.fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/community-cleanup'),
				setHeaders: () => {}
			})
		);

		assert.deepEqual(volData.shiftSignupCounts, {
			'sh-full': { approved: 3, waitlisted: 1 }
		});
		assert.deepEqual(
			volData.signups.map((/** @type {any} */ s) => s.id),
			['su-self']
		);
		assert.deepEqual(
			volData.signupShifts.map((/** @type {any} */ s) => s.id),
			['ss-self']
		);
		assert.deepEqual(
			volData.signupResponses.map((/** @type {any} */ r) => r.id),
			['sr-self']
		);
		assert.deepEqual(
			volData.profiles.map((/** @type {any} */ p) => p.user_id),
			[volunteerUserId]
		);
		assert.equal(
			volData.profiles.some((/** @type {any} */ p) => p.user_id === otherVolunteerUserId),
			false
		);

		// 3. Missing SUPABASE_SERVICE_ROLE_KEY degrades safely to caller-scoped counts and warns
		routeMocks.serviceSupabaseFactory = () => null;
		const fallbackOutcome = await captureConsoleWarn(() =>
			loadDetail(
				/** @type {any} */ ({
					params: { slug: 'community-cleanup' },
					fetch: volMock.fetchImpl,
					cookies: { get: () => null },
					url: new URL('https://3fp.org/volunteer/community-cleanup'),
					setHeaders: () => {}
				})
			)
		);
		assert.deepEqual(fallbackOutcome.result.shiftSignupCounts, {
			'sh-full': { approved: 1, waitlisted: 0 }
		});
		assert.equal(fallbackOutcome.warnings.length, 1);

		// 4. Draft events (unauthorized non-host & sponsorship preview) NEVER invoke service-role client
		let draftServiceCalls = 0;
		routeMocks.serviceSupabaseFactory = () => {
			draftServiceCalls += 1;
			return serviceDb;
		};

		const makeDraftMock = () =>
			createFetchMock((url) => {
				if (url.startsWith('/api/v1/volunteer-events?')) {
					return {
						body: {
							data: {
								id: eventId,
								slug: 'draft-cleanup',
								title: 'Draft Cleanup',
								status: 'draft',
								contact_email: 'private@3fp.org',
								host_user_id: hostUserId,
								host_group_id: null
							}
						}
					};
				}
				if (url.startsWith('/api/v1/volunteer-opportunities?')) {
					return { body: { data: [{ id: 'opp-1', title: 'Course Marshal' }] } };
				}
				if (url.startsWith('/api/v1/volunteer-opportunity-shifts?')) {
					return {
						body: {
							data: [
								{ id: 'sh-full', opportunity_id: 'opp-1', starts_at: '2027-06-01T15:00:00.000Z' }
							]
						}
					};
				}
				if (url.startsWith('/api/v1/profiles?') && url.includes('single=true')) {
					return {
						body: {
							data: {
								user_id: volunteerUserId,
								full_name: 'Reviewer',
								email: 'vol@3fp.org',
								admin: false
							}
						}
					};
				}
				return { body: { data: [] } };
			});

		// 4a. Unauthorized non-host on draft -> draftForbidden = true, zero service calls
		routeMocks.state.pendingPreview = null;
		const forbiddenDraftData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'draft-cleanup' },
				fetch: makeDraftMock().fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/draft-cleanup'),
				setHeaders: () => {}
			})
		);
		assert.equal(forbiddenDraftData.draftForbidden, true);
		assert.equal(draftServiceCalls, 0);

		// 4b. Sponsorship preview on draft -> isSponsorshipPreview = true, shiftSignupCounts = {}, zero service calls
		routeMocks.state.pendingPreview = { request: { id: 'req-draft', status: 'pending' } };
		const previewDraftData = await loadDetail(
			/** @type {any} */ ({
				params: { slug: 'draft-cleanup' },
				fetch: makeDraftMock().fetchImpl,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/draft-cleanup'),
				setHeaders: () => {}
			})
		);
		assert.equal(previewDraftData.isSponsorshipPreview, true);
		assert.deepEqual(previewDraftData.shiftSignupCounts, {});
		assert.equal(draftServiceCalls, 0);
	} finally {
		routeMocks.serviceSupabaseFactory = null;
		routeMocks.state = createDefaultRouteState();
	}
});
