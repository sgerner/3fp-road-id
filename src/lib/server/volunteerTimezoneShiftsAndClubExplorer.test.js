import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {any} */
globalThis.__volunteerTzApiHarness = {
	requestSupabase: null,
	sessionUser: { id: '00000000-0000-4000-8000-000000000777' }
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalizedSpecifier = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false; export const building = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = "false"; export const SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";'
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__volunteerTzApiHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__volunteerTzApiHarness.requestSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: "verified-token", user: globalThis.__volunteerTzApiHarness.sessionUser, tokenPayload: { exp: Math.floor(Date.now() / 1000) + 3600 }, verified: Boolean(globalThis.__volunteerTzApiHarness.sessionUser) });'
			};
		}
		if (
			!context.parentURL?.includes('/node_modules/') &&
			specifier.startsWith('#lib/') &&
			!path.extname(specifier)
		) {
			const baseTarget = path.join(ROOT_DIR, 'src/lib', specifier.slice(5));
			const resolvedPath = existsSync(`${baseTarget}.js`)
				? `${baseTarget}.js`
				: existsSync(`${baseTarget}.ts`)
					? `${baseTarget}.ts`
					: `${baseTarget}.js`;
			return nextResolve(pathToFileURL(resolvedPath).href, context);
		}
		return nextResolve(specifier, context);
	}
});

const {
	parseCivilDateTimeParts,
	rebaseVolunteerScheduleByStartDelta,
	toLocalDateTimeValue,
	toZonedIso
} = await import('../calendar/zonedDateTime.js');
const { toLocalDateTimeValue: rideToLocalDateTimeValue } =
	await import('../rides/editorHelpers.js');
const { toZonedIso: ridePayloadToZonedIso } = await import('./ridePayload.js');
const { buildShiftPayload, mapEventRecordToFormDetails, mapOpportunityRecordToFormDetails } =
	await import('../components/volunteer/form-utils.js');
const { mergeVolunteerAiDraft } = await import('../components/volunteer/ai-draft.js');
const { createPersistedSnapshot, reconcileVolunteerEventGraph } =
	await import('../volunteer/reconcile.js');
const { POST: postTableApi, PUT: putTableApi } =
	await import('../../routes/api/v1/[...table]/+server.js');
const { GET: getTimezoneApi } = await import('../../routes/api/timezone/+server.js');
const { HOST_GROUP_STATUS } = await import('../groups/hostGroupDirectory.js');

function createRecorderApi() {
	/** @type {Array<{ op: string, id?: string, body?: any }>} */
	const calls = [];
	let seq = 1;
	return {
		calls,
		api: {
			updateEvent: async (id, body) => {
				calls.push({ op: 'updateEvent', id, body });
				return { data: { id, ...body } };
			},
			createOpportunity: async (body) => {
				const id = `opp-${seq++}`;
				calls.push({ op: 'createOpportunity', id, body });
				return { data: { id, ...body } };
			},
			updateOpportunity: async (id, body) => {
				calls.push({ op: 'updateOpportunity', id, body });
				return { data: { id, ...body } };
			},
			deleteOpportunity: async (id) => {
				calls.push({ op: 'deleteOpportunity', id });
				return { deleted: [{ id }] };
			},
			createShift: async (body) => {
				const id = `shift-${seq++}`;
				calls.push({ op: 'createShift', id, body });
				return { data: { id, ...body } };
			},
			updateShift: async (id, body) => {
				calls.push({ op: 'updateShift', id, body });
				return { data: { id, ...body } };
			},
			deleteShift: async (id) => {
				calls.push({ op: 'deleteShift', id });
				return { deleted: [{ id }] };
			},
			createQuestion: async (body) => ({ data: { id: `q-${seq++}`, ...body } }),
			updateQuestion: async (id, body) => ({ data: { id, ...body } }),
			deleteQuestion: async (id) => ({ deleted: [{ id }] }),
			createEmail: async (body) => ({ data: { id: `email-${seq++}`, ...body } }),
			updateEmail: async (id, body) => ({ data: { id, ...body } }),
			deleteEmail: async (id) => ({ deleted: [{ id }] })
		}
	};
}

/**
 * Minimal in-memory Supabase client supporting select/insert/update for `/api/v1/[...table]` tests.
 * @param {Record<string, Array<Record<string, any>>>} initialTables
 */
function createWriteTestSupabase(initialTables) {
	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = Object.fromEntries(
		Object.entries(initialTables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))])
	);
	/** @type {Array<{ op: string, table: string, payload?: any }>} */
	const log = [];
	let seq = 1;

	return {
		tables,
		log,
		client: {
			from(/** @type {string} */ tableName) {
				/** @type {Array<(row: Record<string, any>) => boolean>} */
				const filters = [];
				let op = 'select';
				/** @type {any} */
				let writePayload = null;
				let singleMode = 'many';

				const builder = {
					select() {
						return builder;
					},
					insert(/** @type {any} */ payload) {
						op = 'insert';
						writePayload = payload;
						return builder;
					},
					update(/** @type {any} */ payload) {
						op = 'update';
						writePayload = payload;
						return builder;
					},
					eq(/** @type {string} */ col, /** @type {any} */ val) {
						filters.push((row) => String(row[col]) === String(val));
						return builder;
					},
					is(/** @type {string} */ col, /** @type {any} */ val) {
						filters.push((row) =>
							val === null ? row[col] === null || row[col] === undefined : row[col] === val
						);
						return builder;
					},
					maybeSingle() {
						singleMode = 'maybeSingle';
						return builder;
					},
					single() {
						singleMode = 'single';
						return builder;
					},
					then(
						/** @type {(value: any) => any} */ onFulfilled,
						/** @type {(reason: any) => any} */ onRejected
					) {
						try {
							const rows = tables[tableName] ?? (tables[tableName] = []);
							log.push({ op, table: tableName, payload: writePayload });
							if (op === 'insert') {
								const items = Array.isArray(writePayload) ? writePayload : [writePayload];
								const inserted = items.map((item) => {
									const nextRow = { id: item.id || `${tableName}-${seq++}`, ...item };
									rows.push(nextRow);
									return { ...nextRow };
								});
								return Promise.resolve({ data: inserted, error: null }).then(
									onFulfilled,
									onRejected
								);
							}
							if (op === 'update') {
								const updated = [];
								for (let idx = 0; idx < rows.length; idx += 1) {
									if (filters.every((fn) => fn(rows[idx]))) {
										rows[idx] = { ...rows[idx], ...writePayload };
										updated.push({ ...rows[idx] });
									}
								}
								return Promise.resolve({ data: updated, error: null }).then(
									onFulfilled,
									onRejected
								);
							}
							const matched = rows.filter((r) => filters.every((fn) => fn(r)));
							if (singleMode === 'maybeSingle') {
								return Promise.resolve({ data: matched[0] ?? null, error: null }).then(
									onFulfilled,
									onRejected
								);
							}
							if (singleMode === 'single') {
								return Promise.resolve(
									matched[0]
										? { data: matched[0], error: null }
										: { data: null, error: { code: 'PGRST116', message: 'Not found' } }
								).then(onFulfilled, onRejected);
							}
							return Promise.resolve({ data: matched, error: null }).then(onFulfilled, onRejected);
						} catch (err) {
							return Promise.reject(err).then(onFulfilled, onRejected);
						}
					}
				};
				return builder;
			}
		}
	};
}

test('shared zonedDateTime helpers re-export cleanly and preserve America/Phoenix UTC instants across America/New_York, America/Los_Angeles, and October->January DST transitions', () => {
	assert.equal(toLocalDateTimeValue, rideToLocalDateTimeValue);
	assert.equal(toZonedIso, ridePayloadToZonedIso);
	assert.equal(parseCivilDateTimeParts('2026-10-09T23:00:00.000Z'), null);
	assert.deepEqual(parseCivilDateTimeParts('2026-10-09T16:00'), {
		year: 2026,
		month: 10,
		day: 9,
		hour: 16,
		minute: 0,
		second: 0,
		millisecond: 0
	});

	const subScript = `
		import assert from 'node:assert/strict';
		import {
			mapEventRecordToFormDetails,
			mapOpportunityRecordToFormDetails
		} from './src/lib/components/volunteer/form-utils.js';
		import { mergeVolunteerAiDraft } from './src/lib/components/volunteer/ai-draft.js';
		import { createPersistedSnapshot, reconcileVolunteerEventGraph } from './src/lib/volunteer/reconcile.js';

		const phoenixEvent = {
			id: 'evt-phx-1',
			title: 'Tempe Oktoberfest Bike Valet',
			slug: 'tempe-oktoberfest-bike-valet',
			event_type_slug: 'festival',
			status: 'published',
			timezone: 'America/Phoenix',
			event_start: '2026-10-09T23:00:00.000Z',
			event_end: '2026-10-12T05:00:00.000Z'
		};
		const phoenixOpp = {
			id: 'opp-valet-1',
			title: 'Bike Valet Crew',
			opportunity_type: 'coordination',
			shifts: [
				{
					id: 'shift-explicit-tz',
					starts_at: '2026-10-09T20:00:00.000Z',
					ends_at: '2026-10-09T23:00:00.000Z',
					timezone: 'America/Phoenix'
				},
				{
					id: 'shift-fallback-tz',
					starts_at: '2026-10-10T19:00:00.000Z',
					ends_at: '2026-10-11T00:00:00.000Z',
					timezone: null
				}
			]
		};

		const hydratedEvent = mapEventRecordToFormDetails(phoenixEvent);
		const hydratedOpp = mapOpportunityRecordToFormDetails(
			phoenixOpp,
			phoenixOpp.shifts,
			hydratedEvent.timezone
		);

		assert.equal(hydratedEvent.eventStart, '2026-10-09T16:00');
		assert.equal(hydratedEvent.eventEnd, '2026-10-11T22:00');
		assert.equal(hydratedOpp.shifts[0].startsAt, '2026-10-09T13:00');
		assert.equal(hydratedOpp.shifts[0].endsAt, '2026-10-09T16:00');
		assert.equal(hydratedOpp.shifts[1].startsAt, '2026-10-10T12:00');
		assert.equal(hydratedOpp.shifts[1].endsAt, '2026-10-10T17:00');

		let savedEventBody = null;
		const savedShiftBodies = new Map();
		const snapshot = createPersistedSnapshot({
			opportunities: [hydratedOpp],
			customQuestions: [],
			eventEmails: []
		});
		const noopApi = {
			updateEvent: async (id, body) => {
				savedEventBody = body;
				return { data: { id, ...body } };
			},
			updateOpportunity: async (id, body) => ({ data: { id, ...body } }),
			createOpportunity: async (body) => ({ data: { id: 'new-opp', ...body } }),
			deleteOpportunity: async () => ({}),
			updateShift: async (id, body) => {
				savedShiftBodies.set(id, body);
				return { data: { id, ...body } };
			},
			createShift: async (body) => ({ data: { id: 'new-shift', ...body } }),
			deleteShift: async () => ({}),
			createQuestion: async (body) => ({ data: body }),
			updateQuestion: async (id, body) => ({ data: body }),
			deleteQuestion: async () => ({}),
			createEmail: async (body) => ({ data: body }),
			updateEmail: async (id, body) => ({ data: body }),
			deleteEmail: async () => ({})
		};

		await reconcileVolunteerEventGraph({
			eventId: phoenixEvent.id,
			eventDetails: hydratedEvent,
			targetStatus: 'published',
			opportunities: [hydratedOpp],
			persistedSnapshot: snapshot,
			api: noopApi
		});

		assert.equal(savedEventBody.event_start, '2026-10-09T23:00:00.000Z');
		assert.equal(savedEventBody.event_end, '2026-10-12T05:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-explicit-tz').starts_at, '2026-10-09T20:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-explicit-tz').ends_at, '2026-10-09T23:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-fallback-tz').starts_at, '2026-10-10T19:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-fallback-tz').ends_at, '2026-10-11T00:00:00.000Z');

		// Reschedule October -> January in DST browser: America/Phoenix stays UTC-7 with zero drift
		await reconcileVolunteerEventGraph({
			eventId: phoenixEvent.id,
			eventDetails: {
				...hydratedEvent,
				eventStart: '2027-01-09T16:00',
				eventEnd: '2027-01-11T22:00'
			},
			targetStatus: 'published',
			opportunities: [
				{
					...hydratedOpp,
					shifts: [
						{
							...hydratedOpp.shifts[0],
							startsAt: '2027-01-09T13:00',
							endsAt: '2027-01-09T16:00'
						}
					]
				}
			],
			persistedSnapshot: snapshot,
			api: noopApi
		});

		assert.equal(savedEventBody.event_start, '2027-01-09T23:00:00.000Z');
		assert.equal(savedEventBody.event_end, '2027-01-12T05:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-explicit-tz').starts_at, '2027-01-09T20:00:00.000Z');
		assert.equal(savedShiftBodies.get('shift-explicit-tz').ends_at, '2027-01-09T23:00:00.000Z');

		// AI draft merge formats timestamps in event/shift timezone rather than runtime TZ
		const mergedAi = mergeVolunteerAiDraft({
			draft: {
				metadata: {
					title: 'AI Phoenix Ride',
					timezone: 'America/Phoenix',
					event_start: '2026-10-09T23:00:00.000Z',
					event_end: '2026-10-10T02:00:00.000Z'
				},
				opportunities: [
					{
						title: 'Route Sweep',
						opportunity_type: 'marshal',
						shifts: [
							{
								starts_at: '2026-10-09T22:30:00.000Z',
								ends_at: '2026-10-10T02:00:00.000Z'
							}
						]
					}
				]
			},
			mode: 'create',
			eventDetails: hydratedEvent,
			opportunities: [],
			customQuestions: [],
			eventEmails: [],
			eventTypeOptions: [{ value: 'ride', label: 'Ride' }],
			opportunityTypeOptions: [{ value: 'marshal', label: 'Marshal' }]
		});
		assert.equal(mergedAi.eventPatch.eventStart, '2026-10-09T16:00');
		assert.equal(mergedAi.eventPatch.eventEnd, '2026-10-09T19:00');
		assert.equal(mergedAi.opportunities[0].shifts[0].startsAt, '2026-10-09T15:30');
		assert.equal(mergedAi.opportunities[0].shifts[0].endsAt, '2026-10-09T19:00');
	`;

	for (const runtimeTz of ['America/New_York', 'America/Los_Angeles', 'UTC']) {
		execFileSync(process.execPath, ['--input-type=module', '-e', subScript], {
			cwd: ROOT_DIR,
			env: { ...process.env, TZ: runtimeTz },
			stdio: 'pipe'
		});
	}
});

test('rebaseVolunteerScheduleByStartDelta advances staggered multi-shift windows by 52 weeks while preserving durations', () => {
	const initialOpportunities = [
		{
			id: 'opp-setup',
			title: 'Setup Crew',
			shifts: [
				{
					id: 'shift-opening',
					startsAt: '2026-10-09T13:00',
					endsAt: '2026-10-09T16:00',
					timezone: 'America/Phoenix'
				}
			]
		},
		{
			id: 'opp-beer-garden',
			title: 'Check-in & Wristbands',
			shifts: [
				{
					id: 'shift-day2',
					startsAt: '2026-10-10T12:00',
					endsAt: '2026-10-10T17:00',
					timezone: 'America/Phoenix'
				},
				{
					id: 'shift-closing',
					startsAt: '2026-10-11T20:00',
					endsAt: '2026-10-12T00:30',
					timezone: 'America/Phoenix'
				}
			]
		}
	];

	// Simulate intermediate partial-year keystroke first: must not corrupt shifts or anchor
	const partialKeystroke = rebaseVolunteerScheduleByStartDelta({
		prevEventStart: '2026-10-09T16:00',
		prevEventEnd: '2026-10-11T22:00',
		nextEventStart: '0002-10-08T16:00',
		nextEventEnd: '2026-10-11T22:00',
		timezone: 'America/Phoenix',
		opportunities: initialOpportunities
	});
	assert.equal(partialKeystroke.rebased, false);
	assert.equal(partialKeystroke.nextAnchorStart, '2026-10-09T16:00');
	assert.equal(partialKeystroke.opportunities, initialOpportunities);

	// Advance eventStart by exactly 52 weeks (+364 days: 2026-10-09 -> 2027-10-08)
	const rebased = rebaseVolunteerScheduleByStartDelta({
		prevEventStart: partialKeystroke.nextAnchorStart,
		prevEventEnd: '2026-10-11T22:00',
		nextEventStart: '2027-10-08T16:00',
		nextEventEnd: '2026-10-11T22:00',
		explicitEventEndChanged: false,
		timezone: 'America/Phoenix',
		opportunities: initialOpportunities
	});

	assert.equal(rebased.rebased, true);
	assert.equal(rebased.eventEnd, '2027-10-10T22:00');
	assert.equal(rebased.opportunities[0].shifts[0].startsAt, '2027-10-08T13:00');
	assert.equal(rebased.opportunities[0].shifts[0].endsAt, '2027-10-08T16:00');
	assert.equal(rebased.opportunities[1].shifts[0].startsAt, '2027-10-09T12:00');
	assert.equal(rebased.opportunities[1].shifts[0].endsAt, '2027-10-09T17:00');
	assert.equal(rebased.opportunities[1].shifts[1].startsAt, '2027-10-10T20:00');
	assert.equal(rebased.opportunities[1].shifts[1].endsAt, '2027-10-11T00:30');
});

test('buildShiftPayload and reconcileVolunteerEventGraph reject endsAt <= startsAt instead of clamping to 1 hour', async () => {
	const invertedPayload = buildShiftPayload(
		{
			startsAt: '2026-10-09T16:00',
			endsAt: '2026-10-09T15:00',
			timezone: 'America/Phoenix'
		},
		'opp-1',
		'America/Phoenix'
	);
	assert.equal(invertedPayload.starts_at, '2026-10-09T23:00:00.000Z');
	assert.equal(invertedPayload.ends_at, '2026-10-09T22:00:00.000Z');

	for (const badShift of [
		{ startsAt: '2026-10-09T16:00', endsAt: '2026-10-09T15:00' },
		{ startsAt: '2026-10-09T16:00', endsAt: '2026-10-09T16:00' },
		{ startsAt: '2026-10-09T16:00', endsAt: '' }
	]) {
		const { calls, api } = createRecorderApi();
		await assert.rejects(
			() =>
				reconcileVolunteerEventGraph({
					eventId: 'evt-validate-1',
					eventDetails: {
						title: 'Validation Check Event',
						slug: 'validation-check-event',
						eventTypeSlug: 'ride',
						status: 'draft',
						timezone: 'America/Phoenix',
						eventStart: '2026-10-09T16:00',
						eventEnd: '2026-10-09T20:00'
					},
					targetStatus: 'published',
					opportunities: [
						{
							id: 'opp-local-1',
							title: 'Course Marshal',
							opportunityType: 'marshal',
							shifts: [{ id: 'shift-local-1', ...badShift, timezone: 'America/Phoenix' }]
						}
					],
					persistedSnapshot: createPersistedSnapshot(),
					api
				}),
			/Shift 1 in “Course Marshal” (?:end time must be after its start time|needs an end date and time)\./
		);
		assert.equal(calls.length, 0, 'expected zero partial writes when shift window is invalid');
	}
});

test('/api/v1/[...table] POST and PUT normalize offset-free civil volunteer timestamps with inline or persisted row/event timezone', async () => {
	const harness = createWriteTestSupabase({
		volunteer_events: [
			{
				id: 'evt-existing-phx',
				title: 'Existing Phoenix Event',
				timezone: 'America/Phoenix',
				event_start: '2026-10-09T23:00:00.000Z',
				event_end: '2026-10-10T03:00:00.000Z'
			}
		],
		volunteer_opportunities: [
			{
				id: 'opp-existing-phx',
				event_id: 'evt-existing-phx',
				title: 'Bike Valet'
			}
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-existing-phx',
				opportunity_id: 'opp-existing-phx',
				timezone: null,
				starts_at: '2026-10-09T22:00:00.000Z',
				ends_at: '2026-10-10T01:00:00.000Z'
			}
		]
	});
	globalThis.__volunteerTzApiHarness.requestSupabase = harness.client;

	// 1. POST /api/v1/volunteer-events with offset-free civil timestamps + inline timezone
	const postEventRes = await postTableApi({
		params: { table: 'volunteer-events' },
		request: new Request('https://3fp.org/api/v1/volunteer-events', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				title: 'Created Civil Phoenix Event',
				slug: 'created-civil-phoenix-event',
				timezone: 'America/Phoenix',
				event_start: '2026-10-09T16:00',
				event_end: '2026-10-09T20:00'
			})
		}),
		cookies: {}
	});
	assert.equal(postEventRes.status, 201);
	const postEventBody = await postEventRes.json();
	assert.equal(postEventBody.data.event_start, '2026-10-09T23:00:00.000Z');
	assert.equal(postEventBody.data.event_end, '2026-10-10T03:00:00.000Z');

	// 2. PUT /api/v1/volunteer-events/evt-existing-phx without timezone in body -> uses persisted row timezone
	const putEventRes = await putTableApi({
		params: { table: 'volunteer-events/evt-existing-phx' },
		url: new URL('https://3fp.org/api/v1/volunteer-events/evt-existing-phx'),
		request: new Request('https://3fp.org/api/v1/volunteer-events/evt-existing-phx', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				event_start: '2027-01-09T16:00',
				event_end: '2027-01-09T20:00'
			})
		}),
		cookies: {}
	});
	assert.equal(putEventRes.status, 200);
	const putEventBody = await putEventRes.json();
	assert.equal(putEventBody.data.event_start, '2027-01-09T23:00:00.000Z');
	assert.equal(putEventBody.data.event_end, '2027-01-10T03:00:00.000Z');

	// 3. POST /api/v1/volunteer-opportunity-shifts without inline timezone -> inherits parent event timezone
	const postShiftRes = await postTableApi({
		params: { table: 'volunteer-opportunity-shifts' },
		request: new Request('https://3fp.org/api/v1/volunteer-opportunity-shifts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				opportunity_id: 'opp-existing-phx',
				starts_at: '2026-10-09T13:00',
				ends_at: '2026-10-09T16:00'
			})
		}),
		cookies: {}
	});
	assert.equal(postShiftRes.status, 201);
	const postShiftBody = await postShiftRes.json();
	assert.equal(postShiftBody.data.starts_at, '2026-10-09T20:00:00.000Z');
	assert.equal(postShiftBody.data.ends_at, '2026-10-09T23:00:00.000Z');

	// 4. PUT /api/v1/volunteer-opportunity-shifts/shift-existing-phx without inline timezone -> inherits parent event timezone
	const putShiftRes = await putTableApi({
		params: { table: 'volunteer-opportunity-shifts/shift-existing-phx' },
		url: new URL('https://3fp.org/api/v1/volunteer-opportunity-shifts/shift-existing-phx'),
		request: new Request('https://3fp.org/api/v1/volunteer-opportunity-shifts/shift-existing-phx', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				starts_at: '2027-01-09T14:00',
				ends_at: '2027-01-09T17:30'
			})
		}),
		cookies: {}
	});
	assert.equal(putShiftRes.status, 200);
	const putShiftBody = await putShiftRes.json();
	assert.equal(putShiftBody.data.starts_at, '2027-01-09T21:00:00.000Z');
	assert.equal(putShiftBody.data.ends_at, '2027-01-10T00:30:00.000Z');

	// 5. Explicit offset ISO timestamps pass through unchanged with zero extra lookups
	const logCountBeforeIso = harness.log.length;
	const putOffsetRes = await putTableApi({
		params: { table: 'volunteer-events/evt-existing-phx' },
		url: new URL('https://3fp.org/api/v1/volunteer-events/evt-existing-phx'),
		request: new Request('https://3fp.org/api/v1/volunteer-events/evt-existing-phx', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				event_start: '2027-02-01T15:00:00-07:00',
				event_end: '2027-02-01T23:00:00.000Z'
			})
		}),
		cookies: {}
	});
	assert.equal(putOffsetRes.status, 200);
	assert.equal(harness.log.length - logCountBeforeIso, 1);
	const putOffsetBody = await putOffsetRes.json();
	assert.equal(putOffsetBody.data.event_start, '2027-02-01T15:00:00-07:00');
	assert.equal(putOffsetBody.data.event_end, '2027-02-01T23:00:00.000Z');
});

async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-dev-shm-usage',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND, MAP i.pravatar.cc ~NOTFOUND'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/** @type {any} */
let sharedViteHarness = null;

before(async () => {
	const virtualModules = {
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = true;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'http://127.0.0.1';
			export const PUBLIC_MAPTILER_API_KEY = '';
		`,
		'$app/navigation': `
			export const goto = async (href) => {
				if (typeof window !== 'undefined') {
					window.__LAST_GOTO = href;
				}
			};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
			export const refreshAll = async () => {};
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/volunteer/groups/tempe-bicycle-action-group');
				},
				state: {}
			};
		`,
		'virtual:volunteer-new-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
			mount(VolunteerNewPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:volunteer-edit-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerEditPage from '/src/routes/volunteer/[slug]/edit/+page.svelte';
			mount(VolunteerEditPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:volunteer-group-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerGroupPage from '/src/routes/volunteer/groups/[slug]/+page.svelte';
			mount(VolunteerGroupPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-volunteer-tz-test-'));
	const fixtures = new Map();
	let nextFixtureId = 1;
	const registerFixture = (/** @type {any} */ payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	/** @type {Array<{ method: string, url: string, body?: any }>} */
	const apiCalls = [];
	/** @type {Record<string, any> | null} */
	let activeCloneBundle = null;

	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;

	const virtualPlugin = {
		name: 'volunteer-tz-virtual-entries',
		resolveId(/** @type {string} */ id) {
			if (id in virtualModules) return `\0${id}`;
			return null;
		},
		load(/** @type {string} */ id) {
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in virtualModules) return virtualModules[key];
			}
			return null;
		}
	};

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite initializing');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname === '/api/timezone') {
				apiCalls.push({ method: req.method || 'GET', url: url.pathname + url.search });
				const apiRes = await getTimezoneApi(/** @type {any} */ ({ url }));
				res.statusCode = apiRes.status;
				res.setHeader('content-type', 'application/json');
				res.end(await apiRes.text());
				return;
			}

			if (url.pathname.startsWith('/api/v1/')) {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const rawBody = Buffer.concat(chunks).toString('utf8');
				const parsedBody = rawBody ? JSON.parse(rawBody) : null;
				apiCalls.push({
					method: req.method || 'GET',
					url: url.pathname + url.search,
					body: parsedBody
				});

				res.setHeader('content-type', 'application/json');
				if (req.method === 'GET') {
					if (
						url.pathname === '/api/v1/volunteer-events' &&
						url.searchParams.get('slug')?.startsWith('eq.oktoberfest-2026') &&
						activeCloneBundle
					) {
						res.statusCode = 200;
						res.end(JSON.stringify({ data: activeCloneBundle.event }));
						return;
					}
					if (url.pathname === '/api/v1/volunteer-opportunities' && activeCloneBundle) {
						res.statusCode = 200;
						res.end(JSON.stringify({ data: activeCloneBundle.opportunities }));
						return;
					}
					if (url.pathname === '/api/v1/volunteer-opportunity-shifts' && activeCloneBundle) {
						res.statusCode = 200;
						res.end(JSON.stringify({ data: activeCloneBundle.shifts }));
						return;
					}
					if (url.pathname === '/api/v1/volunteer-custom-questions' && activeCloneBundle) {
						res.statusCode = 200;
						res.end(JSON.stringify({ data: activeCloneBundle.customQuestions ?? [] }));
						return;
					}
					if (url.pathname === '/api/v1/volunteer-event-emails' && activeCloneBundle) {
						res.statusCode = 200;
						res.end(JSON.stringify({ data: activeCloneBundle.eventEmails ?? [] }));
						return;
					}
					res.statusCode = 200;
					res.end(JSON.stringify({ data: [] }));
					return;
				}

				res.statusCode = req.method === 'POST' ? 201 : 200;
				const entityId =
					parsedBody?.id || url.pathname.split('/')[4] || `generated-${apiCalls.length}`;
				res.end(JSON.stringify({ data: { id: entityId, ...(parsedBody ?? {}) } }));
				return;
			}

			if (url.pathname.startsWith('/__test/')) {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				/** @type {Record<string, string>} */
				const entryMap = {
					'/__test/volunteer-new': 'virtual:volunteer-new-entry',
					'/__test/volunteer-edit': 'virtual:volunteer-edit-entry',
					'/__test/volunteer-group': 'virtual:volunteer-group-entry'
				};
				const entry = entryMap[url.pathname];
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body class="bg-surface-950 text-surface-50" style="margin:0">
	<main class="p-4"><div id="app"></div></main>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__${entry}"></script>
</body>
</html>`;
				const transformed = await vite.transformIndexHtml(url.pathname + url.search, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(transformed);
				return;
			}

			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err));
		}
	});

	await /** @type {Promise<void>} */ (
		new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
	);
	const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

	vite = await createViteServer({
		root: ROOT_DIR,
		configFile: false,
		appType: 'custom',
		cacheDir: viteCacheDir,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/volunteer/new/+page.svelte',
				'src/routes/volunteer/[slug]/edit/+page.svelte',
				'src/routes/volunteer/groups/[slug]/+page.svelte'
			],
			include: ['leaflet', 'leaflet.markercluster', 'marked', 'sanitize-html']
		},
		plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	sharedViteHarness = {
		vite,
		origin: `http://127.0.0.1:${addr.port}`,
		registerFixture,
		apiCalls,
		setCloneBundle(/** @type {any} */ bundle) {
			activeCloneBundle = bundle;
		},
		async close() {
			await vite?.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedViteHarness) {
		await sharedViteHarness.close();
		sharedViteHarness = null;
	}
});

test('SSR /volunteer/groups/[slug] outputs exactly one h1, omits the host-group select, and renders /volunteer and /volunteer/new links when empty', async () => {
	const { render } = await sharedViteHarness.vite.ssrLoadModule('svelte/server');
	const { default: VolunteerGroupPage } = await sharedViteHarness.vite.ssrLoadModule(
		'/src/routes/volunteer/groups/[slug]/+page.svelte'
	);
	const { default: GlobalVolunteerPage } = await sharedViteHarness.vite.ssrLoadModule(
		'/src/routes/volunteer/+page.svelte'
	);

	const clubGroup = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Everyday riders building safer streets in Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		is_claimed: true
	};

	const upcomingStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const upcomingEnd = new Date(
		Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();
	const upcomingEvent = {
		id: 'evt-club-1',
		slug: 'tempe-bike-valet',
		title: 'Tempe Bike Valet',
		event_start: upcomingStart,
		event_end: upcomingEnd,
		timezone: 'America/Phoenix',
		host_group_id: clubGroup.id,
		event_type_slug: 'ride',
		status: 'published'
	};

	const emptyClubRendered = render(VolunteerGroupPage, {
		props: {
			data: {
				group: clubGroup,
				events: [],
				hostGroups: [clubGroup],
				eventTypes: [
					{ slug: 'ride', event_type: 'Community Ride' },
					{ slug: 'festival', event_type: 'Festival' }
				],
				hostOrgs: [],
				opportunities: [],
				user: null
			}
		}
	});

	const h1Matches = emptyClubRendered.body.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? [];
	assert.equal(h1Matches.length, 1, 'expected exactly one <h1> on /volunteer/groups/[slug]');
	assert.match(h1Matches[0], /Tempe Bicycle Action Group/);
	assert.doesNotMatch(
		emptyClubRendered.body,
		/aria-label="Filter by host group"/,
		'expected single-host group filter <select> to be omitted on /volunteer/groups/[slug]'
	);
	assert.doesNotMatch(
		emptyClubRendered.body,
		/aria-label="Filter volunteer opportunities"/,
		'expected filter toolbar to be omitted when unfiltered empty'
	);
	assert.match(emptyClubRendered.body, /href="\/volunteer"/);
	assert.match(emptyClubRendered.body, /href="\/volunteer\/new"/);

	// Populated club page keeps event-type filter while omitting single-host group filter
	const populatedClubRendered = render(VolunteerGroupPage, {
		props: {
			data: {
				group: clubGroup,
				events: [upcomingEvent],
				hostGroups: [clubGroup],
				eventTypes: [
					{ slug: 'ride', event_type: 'Community Ride' },
					{ slug: 'festival', event_type: 'Festival' }
				],
				hostOrgs: [],
				opportunities: [],
				user: null
			}
		}
	});
	assert.doesNotMatch(populatedClubRendered.body, /aria-label="Filter by host group"/);
	assert.match(populatedClubRendered.body, /aria-label="Filter by event type"/);

	// Verify global /volunteer page still renders its hero h1 and host-group filter when populated
	const globalRendered = render(GlobalVolunteerPage, {
		props: {
			data: {
				events: [upcomingEvent],
				hostGroups: [clubGroup],
				eventTypes: [{ slug: 'ride', event_type: 'Community Ride' }],
				hostOrgs: [],
				opportunities: [],
				user: null
			}
		}
	});
	const globalH1Matches = globalRendered.body.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? [];
	assert.equal(globalH1Matches.length, 1);
	assert.match(globalRendered.body, /aria-label="Filter by host group"/);
});

test('Browser E2E in America/New_York verifies coordinate timezone lookup, 52-week multi-shift clone rebasing, edit rescheduling, shift validation, and club explorer empty state', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const screenshotDir = process.env.SAVE_VOLUNTEER_FIX_SCREENSHOTS || '';
	if (screenshotDir) {
		mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const context = await browser.newContext({
			viewport: { width: 1280, height: 900 },
			timezoneId: 'America/New_York'
		});
		const page = await context.newPage();

		const baseNewFixture = {
			hostGroups: [
				{
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state_region: 'AZ',
					selection_status: HOST_GROUP_STATUS.MANAGED
				}
			],
			eventTypes: [
				{ slug: 'ride', event_type: 'Community Ride', description: 'Group ride support' },
				{ slug: 'festival', event_type: 'Festival', description: 'Community festival staffing' }
			],
			ownerGroupIds: ['group-tbag'],
			currentUser: {
				id: 'user-organizer-1',
				email: 'organizer@3fp.org'
			},
			isAdmin: false
		};

		// ── A. Coordinate pinning resolves /api/timezone unless organizer manually chose a timezone ──
		sharedViteHarness.apiCalls.length = 0;
		const freshNewId = sharedViteHarness.registerFixture(baseNewFixture);
		await page.goto(`${sharedViteHarness.origin}/__test/volunteer-new?id=${freshNewId}`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => window.__TEST_READY === true);
		await page.waitForSelector('#event-timezone');
		assert.equal(await page.locator('#event-timezone').inputValue(), 'America/New_York');

		await page.locator('#volunteer-location-latitude').fill('33.4255');
		await page.locator('#volunteer-location-longitude').fill('-111.9400');
		await page.waitForFunction(
			() =>
				/** @type {HTMLSelectElement | null} */ (document.querySelector('#event-timezone'))
					?.value === 'America/Phoenix'
		);
		assert.ok(
			sharedViteHarness.apiCalls.some((c) => c.url.startsWith('/api/timezone?latitude=33.4255')),
			'expected /api/timezone lookup when coordinates are pinned'
		);

		// Manually choose America/Chicago, then move coordinates to Denver -> timezone stays America/Chicago
		await page.locator('#event-timezone').selectOption('America/Chicago');
		await page.locator('#volunteer-location-latitude').fill('39.7392');
		await page.locator('#volunteer-location-longitude').fill('-104.9903');
		await page.waitForTimeout(250);
		assert.equal(await page.locator('#event-timezone').inputValue(), 'America/Chicago');

		// ── B. Cloning multi-shift event + advancing eventStart by 52 weeks + shift validation + UTC save ──
		sharedViteHarness.setCloneBundle({
			event: {
				id: 'evt-oktoberfest-2026',
				slug: 'oktoberfest-2026',
				title: 'Four Peaks Oktoberfest Bike Valet',
				summary: 'Multi-day bike valet at Tempe Beach Park.',
				description: 'Help park bikes across opening, Saturday, and teardown shifts.',
				event_type_slug: 'festival',
				host_group_id: 'group-tbag',
				status: 'published',
				timezone: 'America/Phoenix',
				event_start: '2026-10-09T23:00:00.000Z',
				event_end: '2026-10-12T05:00:00.000Z',
				location_name: 'Tempe Beach Park',
				location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
			},
			opportunities: [
				{
					id: 'opp-orig-1',
					event_id: 'evt-oktoberfest-2026',
					title: 'Bike Valet Setup & Teardown',
					opportunity_type: 'coordination'
				}
			],
			shifts: [
				{
					id: 'shift-orig-1',
					opportunity_id: 'opp-orig-1',
					starts_at: '2026-10-09T20:00:00.000Z',
					ends_at: '2026-10-09T23:00:00.000Z',
					timezone: 'America/Phoenix',
					capacity: 6
				},
				{
					id: 'shift-orig-2',
					opportunity_id: 'opp-orig-1',
					starts_at: '2026-10-10T19:00:00.000Z',
					ends_at: '2026-10-11T00:00:00.000Z',
					timezone: null,
					capacity: 10
				},
				{
					id: 'shift-orig-3',
					opportunity_id: 'opp-orig-1',
					starts_at: '2026-10-12T03:00:00.000Z',
					ends_at: '2026-10-12T07:30:00.000Z',
					timezone: 'America/Phoenix',
					capacity: 8
				}
			],
			customQuestions: [],
			eventEmails: []
		});

		sharedViteHarness.apiCalls.length = 0;
		const cloneNewId = sharedViteHarness.registerFixture(baseNewFixture);
		await page.goto(
			`${sharedViteHarness.origin}/__test/volunteer-new?id=${cloneNewId}&clone=oktoberfest-2026`,
			{ waitUntil: 'networkidle' }
		);
		await page.waitForFunction(
			() =>
				/** @type {HTMLInputElement | null} */ (document.querySelector('#event-start'))?.value ===
				'2026-10-09T16:00'
		);
		assert.equal(await page.locator('#event-timezone').inputValue(), 'America/Phoenix');
		assert.equal(await page.locator('#event-end').inputValue(), '2026-10-11T22:00');

		// Advance eventStart by 52 weeks (+364 days -> 2027-10-08T16:00)
		await page.locator('#event-start').fill('2027-10-08T16:00');
		assert.equal(await page.locator('#event-end').inputValue(), '2027-10-10T22:00');

		const rolesDetails = page.locator('#section-roles-shifts');
		if (!(await rolesDetails.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
			await rolesDetails.locator('summary').click();
		}
		const shiftInputs = page.locator('#section-roles-shifts input[type="datetime-local"]');
		const shiftValues = await shiftInputs.evaluateAll((els) =>
			els.map((el) => /** @type {HTMLInputElement} */ (el).value)
		);
		assert.deepEqual(shiftValues, [
			'2027-10-08T13:00',
			'2027-10-08T16:00',
			'2027-10-09T12:00',
			'2027-10-09T17:00',
			'2027-10-10T20:00',
			'2027-10-11T00:30'
		]);

		if (screenshotDir) {
			await rolesDetails.screenshot({
				path: join(screenshotDir, 'volunteer-cloned-52-week-shifts.png')
			});
		}

		// Set Shift 1 end <= start -> submitting surfaces validation error without creating event
		await shiftInputs.nth(1).fill('2027-10-08T12:30');
		sharedViteHarness.apiCalls.length = 0;
		await page.getByRole('button', { name: /save draft/i }).click();
		await page.waitForSelector('[role="alert"]');
		assert.match(
			(await page.locator('[role="alert"]').textContent()) ?? '',
			/Shift 1 in “Bike Valet Setup & Teardown” end time must be after its start time\./
		);
		assert.equal(
			sharedViteHarness.apiCalls.filter((c) => c.method === 'POST').length,
			0,
			'expected zero POST calls when shift end <= shift start'
		);

		// Restore Shift 1 end and save draft -> verify exact America/Phoenix UTC instants in America/New_York browser
		await shiftInputs.nth(1).fill('2027-10-08T16:00');
		await page.getByRole('button', { name: /save draft/i }).click();
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__LAST_GOTO));

		const createdEventCall = sharedViteHarness.apiCalls.find(
			(c) => c.method === 'POST' && c.url === '/api/v1/volunteer-events'
		);
		assert.ok(createdEventCall);
		assert.equal(createdEventCall.body.event_start, '2027-10-08T23:00:00.000Z');
		assert.equal(createdEventCall.body.event_end, '2027-10-11T05:00:00.000Z');

		const createdShiftCalls = sharedViteHarness.apiCalls.filter(
			(c) => c.method === 'POST' && c.url === '/api/v1/volunteer-opportunity-shifts'
		);
		assert.equal(createdShiftCalls.length, 3);
		assert.deepEqual(
			createdShiftCalls.map((c) => [c.body.starts_at, c.body.ends_at]),
			[
				['2027-10-08T20:00:00.000Z', '2027-10-08T23:00:00.000Z'],
				['2027-10-09T19:00:00.000Z', '2027-10-10T00:00:00.000Z'],
				['2027-10-11T03:00:00.000Z', '2027-10-11T07:30:00.000Z']
			]
		);

		// ── C. Edit page hydration + October -> January rescheduling in America/New_York browser ──
		const editFixtureId = sharedViteHarness.registerFixture({
			...baseNewFixture,
			event: {
				id: 'evt-edit-phx',
				slug: 'tempe-fall-ride',
				title: 'Tempe Fall Marshal Crew',
				summary: 'Marshal support in Tempe.',
				description: 'Staff key intersections.',
				event_type_slug: 'ride',
				host_group_id: 'group-tbag',
				status: 'published',
				timezone: 'America/Phoenix',
				event_start: '2026-10-09T23:00:00.000Z',
				event_end: '2026-10-10T02:00:00.000Z'
			},
			opportunities: [
				{
					id: 'opp-edit-1',
					event_id: 'evt-edit-phx',
					title: 'Corner Marshal',
					opportunity_type: 'marshal',
					shifts: [
						{
							id: 'shift-edit-1',
							opportunity_id: 'opp-edit-1',
							starts_at: '2026-10-09T22:00:00.000Z',
							ends_at: '2026-10-10T02:00:00.000Z',
							timezone: null,
							capacity: 5
						}
					]
				}
			],
			customQuestions: [],
			eventEmails: []
		});

		sharedViteHarness.apiCalls.length = 0;
		await page.goto(`${sharedViteHarness.origin}/__test/volunteer-edit?id=${editFixtureId}`, {
			waitUntil: 'networkidle'
		});
		await page.waitForSelector('#event-start');
		assert.equal(await page.locator('#event-start').inputValue(), '2026-10-09T16:00');
		assert.equal(await page.locator('#event-end').inputValue(), '2026-10-09T19:00');

		const editRolesDetails = page.locator('#section-roles-shifts');
		if (!(await editRolesDetails.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
			await editRolesDetails.locator('summary').click();
		}
		const editShiftInputs = page.locator('#section-roles-shifts input[type="datetime-local"]');
		assert.equal(await editShiftInputs.nth(0).inputValue(), '2026-10-09T15:00');
		assert.equal(await editShiftInputs.nth(1).inputValue(), '2026-10-09T19:00');

		// Reschedule October 9, 2026 -> January 8, 2027 (+91 days) in America/New_York DST browser
		await page.locator('#event-start').fill('2027-01-08T16:00');
		assert.equal(await page.locator('#event-end').inputValue(), '2027-01-08T19:00');
		assert.equal(await editShiftInputs.nth(0).inputValue(), '2027-01-08T15:00');
		assert.equal(await editShiftInputs.nth(1).inputValue(), '2027-01-08T19:00');

		await page.getByRole('button', { name: /save changes/i }).click();
		await page.waitForFunction(
			() => document.body.textContent?.includes('Event changes saved.') ?? false
		);

		const updatedEventCall = sharedViteHarness.apiCalls.find(
			(c) => c.method === 'PUT' && c.url.startsWith('/api/v1/volunteer-events/evt-edit-phx')
		);
		const updatedShiftCall = sharedViteHarness.apiCalls.find(
			(c) =>
				c.method === 'PUT' && c.url.startsWith('/api/v1/volunteer-opportunity-shifts/shift-edit-1')
		);
		assert.equal(updatedEventCall?.body.event_start, '2027-01-08T23:00:00.000Z');
		assert.equal(updatedEventCall?.body.event_end, '2027-01-09T02:00:00.000Z');
		assert.equal(updatedShiftCall?.body.starts_at, '2027-01-08T22:00:00.000Z');
		assert.equal(updatedShiftCall?.body.ends_at, '2027-01-09T02:00:00.000Z');

		// ── D. Scoped club volunteer explorer page (desktop & mobile) ──
		const clubFixtureId = sharedViteHarness.registerFixture({
			group: {
				id: 'group-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline:
					'Everyday riders building safer streets, bike lanes, and community events in Tempe.',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US',
				website_url: 'https://biketempe.org',
				is_claimed: true
			},
			events: [],
			hostGroups: [
				{
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state_region: 'AZ',
					country: 'US'
				}
			],
			eventTypes: [
				{ slug: 'ride', event_type: 'Community Ride' },
				{ slug: 'festival', event_type: 'Festival' }
			],
			hostOrgs: [],
			opportunities: [],
			user: null
		});

		await page.goto(`${sharedViteHarness.origin}/__test/volunteer-group?id=${clubFixtureId}`, {
			waitUntil: 'networkidle'
		});
		await page.waitForSelector('#volunteer-directory');
		assert.equal(await page.locator('h1').count(), 1);
		assert.equal(await page.locator('select[aria-label="Filter by host group"]').count(), 0);

		const browseLink = page.locator('#volunteer-directory a[href="/volunteer"]');
		const createLink = page.locator('#volunteer-directory a[href="/volunteer/new"]');
		assert.equal(await browseLink.isVisible(), true);
		assert.equal(await createLink.isVisible(), true);
		const browseBox = await browseLink.boundingBox();
		const createBox = await createLink.boundingBox();
		assert.ok((browseBox?.height ?? 0) >= 44, 'expected >= 44px touch target on /volunteer CTA');
		assert.ok(
			(createBox?.height ?? 0) >= 44,
			'expected >= 44px touch target on /volunteer/new CTA'
		);

		if (screenshotDir) {
			await page.screenshot({
				path: join(screenshotDir, 'club-volunteer-explorer-desktop.png'),
				fullPage: true
			});
			await page.setViewportSize({ width: 375, height: 812 });
			await page.waitForTimeout(150);
			const overflowPx = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth
			);
			assert.ok(overflowPx <= 0, `expected zero mobile horizontal overflow, got ${overflowPx}px`);
			await page.screenshot({
				path: join(screenshotDir, 'club-volunteer-explorer-mobile.png'),
				fullPage: true
			});
		}

		await context.close();
	} finally {
		await browser.close();
	}
});
