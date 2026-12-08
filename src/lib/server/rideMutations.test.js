import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const privateEnvModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
export const PUBLIC_URL_BASE = "https://3fp.org";
export let SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
export function __setServiceRoleKey(nextValue) {
	SUPABASE_SERVICE_ROLE_KEY = nextValue;
}
`);

const publicEnvModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
export const PUBLIC_URL_BASE = "https://3fp.org";
export const PUBLIC_SUPABASE_URL = "https://example.supabase.co";
export const PUBLIC_SUPABASE_ANON_KEY = "anon-key";
`);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: privateEnvModuleUrl
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: publicEnvModuleUrl
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const basePath = path.resolve('src/lib', specifier.slice(5));
			const resolvedPath = existsSync(`${basePath}.js`) ? `${basePath}.js` : `${basePath}.ts`;
			return nextResolve(pathToFileURL(resolvedPath).href, context);
		}
		return nextResolve(specifier, context);
	}
});

const privateEnv = /** @type {{ __setServiceRoleKey: (value: string) => void }} */ (
	/** @type {unknown} */ (await import('$app/env/private'))
);
const { UNAUTHORIZED_HOST_GROUP_MESSAGE } = await import('./apiV1Errors.js');
const {
	authorizeManagedRide,
	authorizeRideHostGroup,
	buildRideActivityEventFields,
	buildRideRecurrenceRule,
	dispatchRideSponsorship,
	finalizeRideMutation,
	guardRideSponsorship,
	loadManagedRide,
	loadSavedRideResponse,
	parseRideRequestJson,
	persistRideExclusions,
	persistRideRecurrenceAndExclusions,
	persistRideRecurrenceRule,
	prepareRideMutationPayload,
	rideErrorResponse,
	syncRideRelationsAndSchedule
} = await import('./rideMutations.js');

const ridesCollectionRoute = await import('../../routes/api/rides/+server.js');
const rideItemRoute = await import('../../routes/api/rides/[rideId]/+server.js');

/**
 * @param {string} ip
 * @param {Record<string, any>} [overrides]
 */
function createRouteEvent(ip, overrides = {}) {
	return {
		cookies: {
			get(/** @type {string} */ name) {
				return name === 'sb_session' ? JSON.stringify({ access_token: 'valid-jwt' }) : null;
			}
		},
		params: {
			rideId: 'ride-1'
		},
		getClientAddress() {
			return ip;
		},
		fetch: (/** @type {any} */ input, /** @type {any} */ init) => globalThis.fetch(input, init),
		...overrides
	};
}

/**
 * @param {any} body
 * @param {string} [method]
 */
function createJsonRequest(body, method = 'POST') {
	return new Request('https://3fp.org/api/rides', {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

test('helper option validators and JSON/error primitives handle valid and malformed inputs', async () => {
	assert.equal(await parseRideRequestJson(null), null);
	assert.equal(await parseRideRequestJson({}), null);
	assert.equal(
		await parseRideRequestJson(
			new Request('https://3fp.org/api/rides', {
				method: 'POST',
				body: '{not-valid-json'
			})
		),
		null
	);
	assert.deepEqual(await parseRideRequestJson(createJsonRequest({ title: 'Canal Roll' })), {
		title: 'Canal Roll'
	});

	const defaultErr = rideErrorResponse('Bad input.');
	assert.equal(defaultErr.status, 400);
	assert.deepEqual(await defaultErr.json(), { error: 'Bad input.' });

	const customErr = rideErrorResponse('Conflict.', 409);
	assert.equal(customErr.status, 409);
	assert.deepEqual(await customErr.json(), { error: 'Conflict.' });

	await assert.rejects(
		() => authorizeManagedRide({}, /** @type {any} */ (null)),
		/options object is required/
	);
	await assert.rejects(
		() =>
			authorizeManagedRide(
				{},
				{
					loadErrorLabel: '',
					permissionErrorLabel: 'perm',
					forbiddenMessage: 'forbidden'
				}
			),
		/loadErrorLabel/
	);
	await assert.rejects(
		() =>
			authorizeManagedRide(
				{},
				{
					loadErrorLabel: 'load',
					permissionErrorLabel: '   ',
					forbiddenMessage: 'forbidden'
				}
			),
		/permissionErrorLabel/
	);
	await assert.rejects(
		() =>
			authorizeManagedRide(
				{},
				{
					loadErrorLabel: 'load',
					permissionErrorLabel: 'perm',
					forbiddenMessage: ''
				}
			),
		/forbiddenMessage/
	);

	await assert.rejects(
		() => authorizeRideHostGroup({}, 'group-1', { mode: /** @type {any} */ ('upsert') }),
		/mode must be 'create' or 'update'/
	);
	assert.throws(
		() =>
			buildRideActivityEventFields({
				mode: 'update',
				activity: {},
				userId: 'u1',
				slug: 's1',
				nowIso: '2026-12-01T00:00:00.000Z'
			}),
		/existing ride record is required/
	);
	await assert.rejects(
		() =>
			persistRideRecurrenceAndExclusions(
				{},
				{
					mode: 'create',
					order: /** @type {any} */ ('reverse'),
					activityEventId: 'r1',
					userId: 'u1',
					recurrence: null,
					exclusions: [],
					startsAt: '2026-12-01T14:00:00.000Z',
					nowIso: '2026-12-01T00:00:00.000Z'
				}
			),
		/order must be 'create' or 'update'/
	);
});

test('loadManagedRide and authorizeManagedRide enforce 401, 404, 400, and route-specific 403/log messages', async (t) => {
	/** @type {any[][]} */
	const loggedErrors = [];
	t.mock.method(console, 'error', (...args) => {
		loggedErrors.push(args);
	});

	// loadManagedRide queries activity_events with id and activity_type = 'ride'
	{
		/** @type {Array<[string, any]>} */
		const eqCalls = [];
		const mockSupabase = {
			from(/** @type {string} */ table) {
				assert.equal(table, 'activity_events');
				return {
					select(/** @type {string} */ cols) {
						assert.equal(cols, '*');
						return this;
					},
					eq(/** @type {string} */ col, /** @type {any} */ val) {
						eqCalls.push([col, val]);
						return this;
					},
					async maybeSingle() {
						return { data: { id: 'ride-7', title: 'Loop' }, error: null };
					}
				};
			}
		};
		const loaded = await loadManagedRide(mockSupabase, 'ride-7');
		assert.deepEqual(loaded, { id: 'ride-7', title: 'Loop' });
		assert.deepEqual(eqCalls, [
			['id', 'ride-7'],
			['activity_type', 'ride']
		]);
	}

	const updateOptions = {
		loadErrorLabel: 'Unable to load ride for update',
		permissionErrorLabel: 'Unable to verify ride update permissions',
		forbiddenMessage: 'You do not have permission to edit this ride.'
	};
	const deleteOptions = {
		loadErrorLabel: 'Unable to load ride for delete',
		permissionErrorLabel: 'Unable to verify ride delete permissions',
		forbiddenMessage: 'You do not have permission to delete this ride.'
	};

	// 401 unauthenticated short-circuits before loadManagedRide
	{
		let loadCalled = false;
		const res = await authorizeManagedRide(createRouteEvent('10.0.0.1'), updateOptions, {
			async getActivityClient() {
				return { supabase: {}, user: null };
			},
			async loadManagedRide() {
				loadCalled = true;
				return null;
			}
		});
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 401);
		assert.deepEqual(await res.response?.json(), { error: 'Authentication required.' });
		assert.equal(loadCalled, false);
	}

	// 404 when loadManagedRide throws, logging route-specific label
	{
		const dbErr = new Error('connection failed');
		const res = await authorizeManagedRide(createRouteEvent('10.0.0.2'), deleteOptions, {
			async getActivityClient() {
				return { supabase: { kind: 'req' }, user: { id: 'user-1' } };
			},
			async loadManagedRide() {
				throw dbErr;
			}
		});
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 404);
		assert.deepEqual(await res.response?.json(), { error: 'Ride not found or unavailable.' });
		assert.equal(loggedErrors.at(-1)?.[0], 'Unable to load ride for delete');
		assert.equal(loggedErrors.at(-1)?.[1], dbErr);
	}

	// 400 when canManageActivity throws, logging route-specific permissionErrorLabel
	{
		const permErr = new Error('rpc failed');
		const res = await authorizeManagedRide(createRouteEvent('10.0.0.3'), updateOptions, {
			async getActivityClient() {
				return { supabase: { kind: 'req' }, user: { id: 'user-1' } };
			},
			async loadManagedRide() {
				return { id: 'ride-1' };
			},
			async canManageActivity() {
				throw permErr;
			}
		});
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 400);
		assert.deepEqual(await res.response?.json(), { error: 'Unable to verify ride permissions.' });
		assert.equal(loggedErrors.at(-1)?.[0], 'Unable to verify ride update permissions');
		assert.equal(loggedErrors.at(-1)?.[1], permErr);
	}

	// 403 with distinct update vs delete messages when canManageActivity returns false
	for (const [opts, expectedMsg] of /** @type {const} */ ([
		[updateOptions, 'You do not have permission to edit this ride.'],
		[deleteOptions, 'You do not have permission to delete this ride.']
	])) {
		const res = await authorizeManagedRide(createRouteEvent('10.0.0.4'), opts, {
			async getActivityClient() {
				return { supabase: { kind: 'req' }, user: { id: 'user-1' } };
			},
			async loadManagedRide() {
				return { id: 'ride-1' };
			},
			async canManageActivity() {
				return false;
			}
		});
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 403);
		assert.deepEqual(await res.response?.json(), { error: expectedMsg });
	}

	// Authorized pass-through
	{
		const supabase = { kind: 'req' };
		const user = { id: 'user-9' };
		const existing = { id: 'ride-1', slug: 'morning-ride' };
		const res = await authorizeManagedRide(createRouteEvent('10.0.0.5'), updateOptions, {
			async getActivityClient() {
				return { supabase, user };
			},
			async loadManagedRide() {
				return existing;
			},
			async canManageActivity() {
				return true;
			}
		});
		assert.equal(res.ok, true);
		assert.equal(res.supabase, supabase);
		assert.equal(res.user, user);
		assert.equal(res.rideId, 'ride-1');
		assert.equal(res.existing, existing);
		assert.equal(res.response, null);
	}
});

test('guardRideSponsorship and prepareRideMutationPayload enforce IP/user rate limits, 404/409 group guards, null serviceSupabase skip, and personal-hosting overrides', async () => {
	// IP rate limit (limit: 20) and user rate limit (limit: 10)
	{
		/** @type {any[]} */
		const rateLimitCalls = [];
		const ipBlocked = await guardRideSponsorship(
			{
				event: createRouteEvent('198.51.100.10'),
				userId: 'user-rate-1',
				sponsorshipGroupId: 'group-1',
				serviceSupabase: null
			},
			{
				enforceRateLimit(_event, opts) {
					rateLimitCalls.push(opts);
					return new Response(JSON.stringify({ error: 'IP limited' }), { status: 429 });
				}
			}
		);
		assert.equal(ipBlocked.ok, false);
		assert.equal(ipBlocked.response?.status, 429);
		assert.deepEqual(rateLimitCalls, [
			{ name: 'event-sponsorship-ip', limit: 20, windowMs: 3_600_000 }
		]);

		rateLimitCalls.length = 0;
		const userBlocked = await guardRideSponsorship(
			{
				event: createRouteEvent('198.51.100.11'),
				userId: 'user-rate-2',
				sponsorshipGroupId: 'group-1',
				serviceSupabase: null
			},
			{
				enforceRateLimit(_event, opts) {
					rateLimitCalls.push(opts);
					if (opts.name === 'event-sponsorship-user') {
						return new Response(JSON.stringify({ error: 'User limited' }), { status: 429 });
					}
					return null;
				}
			}
		);
		assert.equal(userBlocked.ok, false);
		assert.equal(userBlocked.response?.status, 429);
		assert.deepEqual(rateLimitCalls, [
			{ name: 'event-sponsorship-ip', limit: 20, windowMs: 3_600_000 },
			{ name: 'event-sponsorship-user', limit: 10, windowMs: 3_600_000, key: 'user-rate-2' }
		]);
	}

	// 404 when group does not exist
	{
		const missingGroupSupabase = {
			from() {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					async maybeSingle() {
						return { data: null, error: null };
					}
				};
			}
		};
		const res = await prepareRideMutationPayload(
			{
				event: createRouteEvent('198.51.100.12'),
				userId: 'user-404',
				rawPayload: { title: 'Test', sponsorshipGroupId: 'missing-group' },
				serviceSupabase: missingGroupSupabase
			},
			{ enforceRateLimit: () => null }
		);
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 404);
		assert.deepEqual(await res.response?.json(), {
			error: 'Selected organization was not found.'
		});
	}

	// 409 when group is unclaimed
	{
		const foundGroupSupabase = {
			from() {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					async maybeSingle() {
						return { data: { id: 'unclaimed-group' }, error: null };
					}
				};
			}
		};
		const res = await prepareRideMutationPayload(
			{
				event: createRouteEvent('198.51.100.13'),
				userId: 'user-409',
				rawPayload: { title: 'Test', sponsorshipGroupId: 'unclaimed-group' },
				serviceSupabase: foundGroupSupabase
			},
			{
				enforceRateLimit: () => null,
				async getGroupClaimStatus() {
					return false;
				}
			}
		);
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 409);
		assert.deepEqual(await res.response?.json(), {
			error:
				'This organization is unclaimed. Claim it inline to publish under its name, or host independently.'
		});
	}

	// Skips group lookup/claim check when serviceSupabase is null (PUT fallback) and applies personal-hosting overrides
	{
		let claimChecked = false;
		const res = await prepareRideMutationPayload(
			{
				event: createRouteEvent('198.51.100.14'),
				userId: 'user-null-svc',
				rawPayload: {
					title: 'Evening Spin',
					hostGroupId: 'group-should-clear',
					isHost: false,
					sponsorshipGroupId: '  group-claimed  ',
					sponsorshipMessage: '  Please sponsor us!  ',
					cancelPendingSponsorship: true
				},
				serviceSupabase: null
			},
			{
				enforceRateLimit: () => null,
				async getGroupClaimStatus() {
					claimChecked = true;
					return false;
				}
			}
		);
		assert.equal(claimChecked, false);
		assert.equal(res.ok, true);
		assert.equal(res.sponsorshipGroupId, 'group-claimed');
		assert.equal(res.sponsorshipMessage, 'Please sponsor us!');
		assert.equal(res.cancelPendingSponsorship, true);
		assert.equal(res.payload?.activity.host_group_id, null);
		assert.equal(res.payload?.activity.is_host, true);
	}
});

test('authorizeRideHostGroup gates create vs update RPC checks and maps errors and 403 responses', async (t) => {
	t.mock.method(console, 'error', () => {});

	/** @type {any[]} */
	const rpcCalls = [];
	const makeSupabase = (/** @type {{ data: any, error: any }} */ rpcResult) => ({
		async rpc(/** @type {string} */ fnName, /** @type {any} */ args) {
			rpcCalls.push([fnName, args]);
			return rpcResult;
		}
	});

	// Create mode skips when hostGroupId is null
	{
		const res = await authorizeRideHostGroup(makeSupabase({ data: false, error: null }), null, {
			mode: 'create'
		});
		assert.equal(res.ok, true);
		assert.equal(rpcCalls.length, 0);
	}

	// Update mode skips when hostGroupId matches existingHostGroupId (invited co-host edit)
	{
		const res = await authorizeRideHostGroup(
			makeSupabase({ data: false, error: null }),
			'group-existing',
			{ mode: 'update', existingHostGroupId: 'group-existing' }
		);
		assert.equal(res.ok, true);
		assert.equal(rpcCalls.length, 0);
	}

	// Update mode checks RPC when hostGroupId changes and returns 403 when unauthorized
	{
		const res = await authorizeRideHostGroup(
			makeSupabase({ data: false, error: null }),
			'group-new',
			{ mode: 'update', existingHostGroupId: 'group-existing' }
		);
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 403);
		assert.deepEqual(await res.response?.json(), { error: UNAUTHORIZED_HOST_GROUP_MESSAGE });
		assert.deepEqual(rpcCalls, [['can_manage_group', { target_group_id: 'group-new' }]]);
	}

	// Create mode returns 400 when can_manage_group RPC fails
	{
		rpcCalls.length = 0;
		const res = await authorizeRideHostGroup(
			makeSupabase({ data: null, error: { message: 'RPC boom' } }),
			'group-create',
			{ mode: 'create' }
		);
		assert.equal(res.ok, false);
		assert.equal(res.response?.status, 400);
		assert.deepEqual(await res.response?.json(), { error: 'RPC boom' });
		assert.deepEqual(rpcCalls, [['can_manage_group', { target_group_id: 'group-create' }]]);
	}
});

test('buildRideActivityEventFields preserves create vs update columns, published_at, and co-host host_user_id', () => {
	const baseActivity = {
		title: 'Sunrise Loop',
		summary: 'Fast group ride',
		description: 'Meet at coffee shop',
		timezone: 'America/Phoenix',
		is_host: false,
		starts_at: '2026-12-05T14:00:00.000Z',
		ends_at: '2026-12-05T16:00:00.000Z',
		status: 'published',
		start_location_name: 'Tempe Beach Park',
		start_location_address: '80 W Rio Salado Pkwy',
		start_latitude: 33.43,
		start_longitude: -111.94,
		contact_email: 'ride@example.com',
		contact_phone: null,
		host_group_id: 'group-1'
	};

	const created = buildRideActivityEventFields({
		mode: 'create',
		activity: baseActivity,
		userId: 'creator-1',
		slug: 'sunrise-loop',
		nowIso: '2026-12-01T12:00:00.000Z'
	});
	assert.equal(created.activity_type, 'ride');
	assert.equal(created.created_by_user_id, 'creator-1');
	assert.equal(created.host_user_id, null);
	assert.equal(created.published_at, '2026-12-01T12:00:00.000Z');

	const updatedByCohost = buildRideActivityEventFields({
		mode: 'update',
		activity: {
			...baseActivity,
			title: '',
			starts_at: null,
			ends_at: null,
			status: '',
			start_location_name: '',
			is_host: false
		},
		existing: {
			id: 'ride-1',
			host_user_id: 'primary-host-1',
			title: 'Original Title',
			starts_at: '2026-12-05T14:00:00.000Z',
			ends_at: '2026-12-05T16:00:00.000Z',
			status: 'published',
			published_at: '2026-11-20T00:00:00.000Z',
			start_location_name: 'Original Park'
		},
		userId: 'cohost-2',
		slug: 'sunrise-loop',
		nowIso: '2026-12-01T12:00:00.000Z'
	});
	assert.equal(Object.hasOwn(updatedByCohost, 'activity_type'), false);
	assert.equal(Object.hasOwn(updatedByCohost, 'created_by_user_id'), false);
	assert.equal(updatedByCohost.host_user_id, 'primary-host-1');
	assert.equal(updatedByCohost.title, 'Original Title');
	assert.equal(updatedByCohost.start_location_name, 'Original Park');
	assert.equal(updatedByCohost.published_at, '2026-11-20T00:00:00.000Z');
});

test('persistence, schedule sync, and sponsorship helpers preserve create vs update write order, hostIds, cutoffStart, warnings, and pending cancellation', async (t) => {
	/** @type {any[][]} */
	const warnings = [];
	t.mock.method(console, 'warn', (...args) => {
		warnings.push(args);
	});
	t.mock.method(console, 'error', () => {});

	/**
	 * @param {{ ruleError?: any, exclusionError?: any }} [errors]
	 */
	function createRecorderDb({ ruleError = null, exclusionError = null } = {}) {
		/** @type {string[]} */
		const ops = [];
		/** @type {any[]} */
		const payloads = [];
		const db = {
			ops,
			payloads,
			from(/** @type {string} */ table) {
				return {
					insert(/** @type {any} */ data) {
						ops.push(`${table}.insert`);
						payloads.push(data);
						return Promise.resolve({
							error: table === 'activity_recurrence_rules' ? ruleError : exclusionError
						});
					},
					upsert(/** @type {any} */ data, /** @type {any} */ opts) {
						ops.push(`${table}.upsert:${opts?.onConflict}`);
						payloads.push(data);
						return Promise.resolve({ error: ruleError });
					},
					delete() {
						return {
							eq(/** @type {string} */ col, /** @type {any} */ val) {
								ops.push(`${table}.delete:${col}=${val}`);
								return Promise.resolve({ error: null });
							}
						};
					}
				};
			}
		};
		return db;
	}

	// Create order: recurrence rule inserted BEFORE exclusions; weekly omits by_set_positions
	{
		const createDb = createRecorderDb();
		const res = await persistRideRecurrenceAndExclusions(createDb, {
			mode: 'create',
			order: 'create',
			activityEventId: 'ride-create-1',
			userId: 'user-1',
			recurrence: {
				enabled: true,
				frequency: 'weekly',
				interval_count: 1,
				by_weekdays: [2, 4],
				by_set_positions: [1],
				until_on: '2027-03-01'
			},
			exclusions: [{ starts_on: '2026-12-24', ends_on: '2026-12-25', note: 'Holiday' }],
			startsAt: '2026-12-05T14:00:00.000Z',
			nowIso: '2026-12-01T00:00:00.000Z'
		});
		assert.equal(res.ok, true);
		assert.deepEqual(createDb.ops, [
			'activity_recurrence_rules.insert',
			'activity_recurrence_exclusions.insert'
		]);
		assert.equal(res.recurrenceRule?.by_set_positions, null);
		assert.equal(res.recurrenceRule?.starts_on, '2026-12-05');
	}

	// Update order: exclusions deleted + inserted BEFORE recurrence rule upserted; monthly keeps by_set_positions and uses cutoffStart
	{
		const updateDb = createRecorderDb();
		const res = await persistRideRecurrenceAndExclusions(updateDb, {
			mode: 'update',
			order: 'update',
			activityEventId: 'ride-update-1',
			userId: 'user-1',
			recurrence: {
				enabled: true,
				frequency: 'monthly',
				interval_count: 1,
				by_weekdays: [6],
				by_set_positions: [1, 3],
				until_on: null
			},
			exclusions: [{ starts_on: '2027-01-01', ends_on: '2027-01-01', note: 'New Year' }],
			startsAt: '2026-12-05T14:00:00.000Z',
			cutoffStart: '2027-02-06T14:00:00.000Z',
			nowIso: '2026-12-01T00:00:00.000Z'
		});
		assert.equal(res.ok, true);
		assert.deepEqual(updateDb.ops, [
			'activity_recurrence_exclusions.delete:activity_event_id=ride-update-1',
			'activity_recurrence_exclusions.insert',
			'activity_recurrence_rules.upsert:activity_event_id'
		]);
		assert.deepEqual(res.recurrenceRule?.by_set_positions, [1, 3]);
		assert.equal(res.recurrenceRule?.starts_on, '2027-02-06');
	}

	// Update with recurrence disabled deletes recurrence rule after clearing exclusions
	{
		const disableDb = createRecorderDb();
		const res = await persistRideRecurrenceAndExclusions(disableDb, {
			mode: 'update',
			activityEventId: 'ride-update-2',
			userId: 'user-1',
			recurrence: { enabled: false },
			exclusions: [],
			startsAt: '2026-12-05T14:00:00.000Z',
			nowIso: '2026-12-01T00:00:00.000Z'
		});
		assert.equal(res.ok, true);
		assert.equal(res.recurrenceRule, null);
		assert.deepEqual(disableDb.ops, [
			'activity_recurrence_exclusions.delete:activity_event_id=ride-update-2',
			'activity_recurrence_rules.delete:activity_event_id=ride-update-2'
		]);
	}

	// syncRideRelationsAndSchedule omits hostIds & cutoffStart in create, forwards both in update, and refreshes next occurrence
	{
		/** @type {any[]} */
		const steps = [];
		const basePayload = {
			difficultyLevelIds: [1],
			ridingDisciplineIds: [2],
			emailTemplates: [],
			exclusions: []
		};
		const scheduleActivity = {
			starts_at: '2026-12-05T14:00:00.000Z',
			ends_at: '2026-12-05T16:00:00.000Z'
		};

		await syncRideRelationsAndSchedule(
			{ db: 'write' },
			{
				activityEventId: 'ride-c',
				payload: basePayload,
				scheduleActivity,
				recurrenceRule: null
			},
			{
				async upsertActivityRelations(_db, _id, relOpts = {}) {
					steps.push(['relations', Object.hasOwn(relOpts, 'hostIds'), relOpts]);
				},
				buildOccurrenceSchedule() {
					steps.push(['buildSchedule']);
					return [{ starts_at: scheduleActivity.starts_at, ends_at: scheduleActivity.ends_at }];
				},
				async syncActivityOccurrences(...args) {
					steps.push(['syncOccurrences', args.length, args[3]]);
				},
				async refreshActivityNextOccurrence(_db, id) {
					steps.push(['refreshNext', id]);
				}
			}
		);

		assert.equal(steps[0][0], 'relations');
		assert.equal(steps[0][1], false);
		assert.deepEqual(steps[2], ['syncOccurrences', 3, undefined]);
		assert.deepEqual(steps[3], ['refreshNext', 'ride-c']);

		steps.length = 0;
		await syncRideRelationsAndSchedule(
			{ db: 'req' },
			{
				activityEventId: 'ride-u',
				payload: basePayload,
				scheduleActivity,
				recurrenceRule: null,
				hostIds: ['host-a', 'host-b'],
				cutoffStart: '2026-12-12T14:00:00.000Z'
			},
			{
				async upsertActivityRelations(_db, _id, relOpts = {}) {
					steps.push(['relations', Object.hasOwn(relOpts, 'hostIds'), relOpts.hostIds]);
				},
				buildOccurrenceSchedule() {
					return [];
				},
				async syncActivityOccurrences(...args) {
					steps.push(['syncOccurrences', args.length, args[3]]);
				},
				async refreshActivityNextOccurrence(_db, id) {
					steps.push(['refreshNext', id]);
				}
			}
		);
		assert.deepEqual(steps[0], ['relations', true, ['host-a', 'host-b']]);
		assert.deepEqual(steps[1], ['syncOccurrences', 4, { cutoffStart: '2026-12-12T14:00:00.000Z' }]);
		assert.deepEqual(steps[2], ['refreshNext', 'ride-u']);
	}

	// dispatchRideSponsorship + loadSavedRideResponse: create omits sponsorshipWarning (201) vs update includes sponsorshipWarning (200) and cancels pending sponsorships
	{
		const createDispatch = await dispatchRideSponsorship(
			{
				supabase: {},
				serviceSupabase: { svc: true },
				user: { id: 'u1' },
				activityEventId: 'ride-1',
				sponsorshipGroupId: 'group-1',
				sponsorshipMessage: 'Hi',
				includeSponsorshipWarning: false,
				allowCancelPending: false,
				warningLabel: 'Ride created, but sponsorship request returned error:'
			},
			{
				async createOrUpdateEventSponsorshipRequest() {
					return /** @type {any} */ ({ ok: false, error: 'Temporarily unavailable' });
				}
			}
		);
		assert.equal(createDispatch.sponsorshipRequest, null);
		assert.equal(createDispatch.sponsorshipWarning, '');
		assert.equal(warnings.at(-1)?.[0], 'Ride created, but sponsorship request returned error:');

		/** @type {any[]} */
		const loadCalls = [];
		const createRes = await loadSavedRideResponse(
			{
				supabase: {},
				slug: 'my-ride',
				rsvpViewerId: 'u1',
				sponsorshipRequest: createDispatch.sponsorshipRequest,
				sponsorshipWarning: 'Should not appear',
				includeSponsorshipWarning: false,
				status: 201
			},
			{
				async loadRideBySlug(_supabase, slugArg, optsArg) {
					loadCalls.push([slugArg, optsArg]);
					return /** @type {any} */ ({ activity: { slug: 'my-ride' } });
				}
			}
		);
		assert.equal(createRes.status, 201);
		assert.deepEqual(loadCalls, [
			[
				'my-ride',
				{
					includeTemplates: true,
					includePrivateRsvps: true,
					rsvpViewerId: 'u1'
				}
			]
		]);
		const createJson = await createRes.json();
		assert.deepEqual(createJson, {
			data: { activity: { slug: 'my-ride' } },
			sponsorshipRequest: null
		});
		assert.equal(Object.hasOwn(createJson, 'sponsorshipWarning'), false);

		const updateDispatch = await dispatchRideSponsorship(
			{
				supabase: {},
				serviceSupabase: { svc: true },
				user: { id: 'u1' },
				activityEventId: 'ride-1',
				sponsorshipGroupId: 'group-1',
				sponsorshipMessage: 'Hi',
				includeSponsorshipWarning: true,
				allowCancelPending: true,
				warningLabel: 'Ride updated, but sponsorship request returned error:'
			},
			{
				async createOrUpdateEventSponsorshipRequest() {
					return /** @type {any} */ ({ ok: false, error: 'Sponsorship queue busy' });
				}
			}
		);
		assert.equal(updateDispatch.sponsorshipWarning, 'Sponsorship queue busy');

		const updateRes = await loadSavedRideResponse(
			{
				supabase: {},
				slug: 'my-ride',
				sponsorshipRequest: null,
				sponsorshipWarning: updateDispatch.sponsorshipWarning,
				includeSponsorshipWarning: true,
				status: 200
			},
			{
				async loadRideBySlug() {
					return /** @type {any} */ ({ activity: { slug: 'my-ride' } });
				}
			}
		);
		assert.equal(updateRes.status, 200);
		assert.deepEqual(await updateRes.json(), {
			data: { activity: { slug: 'my-ride' } },
			sponsorshipRequest: null,
			sponsorshipWarning: 'Sponsorship queue busy'
		});

		/** @type {any[]} */
		const cancelledCalls = [];
		await dispatchRideSponsorship(
			{
				supabase: {},
				serviceSupabase: { svc: true },
				user: { id: 'u1' },
				activityEventId: 'ride-99',
				hostGroupId: null,
				cancelPendingSponsorship: true,
				allowCancelPending: true,
				includeSponsorshipWarning: true
			},
			{
				async cancelPendingSponsorshipRequestsForEvent(opts) {
					cancelledCalls.push(opts);
				}
			}
		);
		assert.equal(cancelledCalls.length, 1);
		assert.equal(cancelledCalls[0].activityEventId, 'ride-99');
	}

	// buildRideRecurrenceRule & error branches in persistRideRecurrenceRule / persistRideExclusions
	{
		assert.equal(
			buildRideRecurrenceRule({
				activityEventId: 'r1',
				recurrence: { enabled: false },
				startsAt: '2026-12-05T14:00:00.000Z',
				nowIso: '2026-12-01T00:00:00.000Z'
			}),
			null
		);

		const ruleFailDb = createRecorderDb({ ruleError: { message: 'bad rule' } });
		const ruleErrRes = await persistRideRecurrenceRule(ruleFailDb, {
			mode: 'create',
			activityEventId: 'r1',
			recurrence: {
				enabled: true,
				frequency: 'weekly',
				interval_count: 1,
				by_weekdays: [1],
				by_set_positions: [],
				until_on: null
			},
			startsAt: '2026-12-05T14:00:00.000Z',
			nowIso: '2026-12-01T00:00:00.000Z'
		});
		assert.equal(ruleErrRes.ok, false);
		assert.equal(ruleErrRes.response?.status, 400);
		assert.deepEqual(await ruleErrRes.response?.json(), { error: 'bad rule' });

		const exclFailDb = createRecorderDb({ exclusionError: { message: 'bad exclusion' } });
		const exclErrRes = await persistRideExclusions(exclFailDb, {
			mode: 'update',
			activityEventId: 'r1',
			userId: 'u1',
			exclusions: [{ starts_on: '2026-12-10', ends_on: '2026-12-10', note: null }]
		});
		assert.equal(exclErrRes.ok, false);
		assert.equal(exclErrRes.response?.status, 400);
		assert.deepEqual(await exclErrRes.response?.json(), { error: 'bad exclusion' });
	}
});

test('POST /api/rides, PUT /api/rides/[rideId], and DELETE /api/rides/[rideId] preserve end-to-end runtime behavior, write order, client separation, and error codes', async (t) => {
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'warn', () => {});
	t.after(() => {
		privateEnv.__setServiceRoleKey('service-role-key');
	});

	/**
	 * Build an in-memory PostgREST + Auth fetch harness recording chronological operations.
	 */
	function createPostgrestHarness() {
		/** @type {Array<{ client: string, method: string, path: string, body: any, search: string }>} */
		const log = [];
		const state = {
			authenticatedUser: /** @type {any} */ ({ id: 'organizer-1', email: 'org@3fp.org' }),
			canManageActivityResult: /** @type {{ data: any, error: any }} */ ({
				data: true,
				error: null
			}),
			canManageGroupResult: /** @type {{ data: any, error: any }} */ ({
				data: true,
				error: null
			}),
			updateActivityError: /** @type {any} */ (null),
			deleteTableError: /** @type {string | null} */ (null),
			sponsorshipTableError: /** @type {any} */ (null),
			groups: new Map([
				[
					'group-claimed',
					{
						id: 'group-claimed',
						name: 'Desert Wheelmen',
						slug: 'desert-wheelmen',
						claimed: true
					}
				],
				[
					'group-unclaimed',
					{
						id: 'group-unclaimed',
						name: 'Unclaimed Club',
						slug: 'unclaimed-club',
						claimed: false
					}
				],
				[
					'group-managed',
					{
						id: 'group-managed',
						name: 'Managed Club',
						slug: 'managed-club',
						claimed: true
					}
				]
			]),
			activities: new Map([
				[
					'ride-existing',
					{
						id: 'ride-existing',
						activity_type: 'ride',
						host_user_id: 'organizer-1',
						host_group_id: 'group-existing',
						created_by_user_id: 'organizer-1',
						title: 'Existing Morning Loop',
						slug: 'existing-morning-loop',
						summary: 'Summary',
						description: 'Desc',
						timezone: 'America/Phoenix',
						starts_at: '2026-12-05T14:00:00.000Z',
						ends_at: '2026-12-05T16:00:00.000Z',
						status: 'published',
						published_at: '2026-11-01T00:00:00.000Z',
						start_location_name: 'Civic Space Park',
						start_location_address: null,
						start_latitude: 33.45,
						start_longitude: -112.07,
						contact_email: 'org@3fp.org',
						contact_phone: null
					}
				]
			]),
			hostsByRide: /** @type {Map<string, any[]>} */ (new Map()),
			emailTemplates: [
				{ id: 'tmpl-1', activity_event_id: 'ride-existing' },
				{ id: 'tmpl-2', activity_event_id: 'ride-existing' }
			],
			sponsorshipRequests: [
				{
					id: 'spons-pending-1',
					event_type: 'ride',
					activity_event_id: 'ride-existing',
					status: 'pending'
				}
			]
		};

		function jsonResponse(/** @type {any} */ payload, status = 200, extraHeaders = {}) {
			return new Response(JSON.stringify(payload), {
				status,
				headers: {
					'content-type': 'application/json',
					...extraHeaders
				}
			});
		}

		function maybeObjectResponse(/** @type {any} */ row, /** @type {boolean} */ singleObject) {
			if (singleObject) {
				if (!row) {
					return jsonResponse(
						{
							code: 'PGRST116',
							details: '0 rows',
							hint: null,
							message: 'JSON object requested, multiple (or no) rows returned'
						},
						406
					);
				}
				return jsonResponse(row);
			}
			return jsonResponse(row ? [row] : []);
		}

		/**
		 * @param {string | URL | Request} input
		 * @param {RequestInit} [init]
		 */
		async function fetchHandler(input, init = {}) {
			const rawHref =
				typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			const reqUrl = new URL(rawHref, 'https://3fp.org');
			const method = (
				init.method ||
				(typeof input === 'object' && 'method' in input && input.method) ||
				'GET'
			).toUpperCase();
			const headers = new Headers(
				init.headers ||
					(typeof input === 'object' && 'headers' in input ? input.headers : undefined)
			);
			const apiKey = headers.get('apikey') || '';
			const clientKind = apiKey === 'service-role-key' ? 'service' : 'request';
			const expectsSingleObject = (headers.get('accept') || '').includes(
				'application/vnd.pgrst.object+json'
			);
			const rawBody =
				typeof init.body === 'string' && init.body.length ? JSON.parse(init.body) : null;

			log.push({
				client: clientKind,
				method,
				path: reqUrl.pathname,
				body: rawBody,
				search: reqUrl.search
			});

			if (reqUrl.pathname === '/api/v1/email') {
				return jsonResponse({ message: 'Sent', messageId: 'msg-1' });
			}

			if (reqUrl.pathname === '/auth/v1/user') {
				if (!state.authenticatedUser) {
					return jsonResponse({ message: 'Invalid token' }, 401);
				}
				return jsonResponse(state.authenticatedUser);
			}

			if (reqUrl.pathname === '/rest/v1/rpc/can_manage_activity') {
				if (state.canManageActivityResult.error) {
					return jsonResponse(state.canManageActivityResult.error, 400);
				}
				return jsonResponse(state.canManageActivityResult.data);
			}

			if (reqUrl.pathname === '/rest/v1/rpc/can_manage_group') {
				if (state.canManageGroupResult.error) {
					return jsonResponse(state.canManageGroupResult.error, 400);
				}
				return jsonResponse(state.canManageGroupResult.data);
			}

			const table = reqUrl.pathname.replace(/^\/rest\/v1\//, '');

			if (method === 'DELETE' && state.deleteTableError === table) {
				return jsonResponse({ message: `Delete failed on ${table}` }, 400);
			}

			if (table === 'groups') {
				const idFilter = reqUrl.searchParams.get('id');
				const groupId = idFilter?.startsWith('eq.') ? idFilter.slice(3) : '';
				const group = state.groups.get(groupId) || null;
				return maybeObjectResponse(group, expectsSingleObject);
			}

			if (table === 'group_members') {
				const groupFilter = reqUrl.searchParams.get('group_id') || '';
				const groupId = groupFilter.startsWith('eq.') ? groupFilter.slice(3) : '';
				const userFilter = reqUrl.searchParams.get('user_id') || '';
				const filterUserId = userFilter.startsWith('eq.') ? userFilter.slice(3) : '';
				const group = state.groups.get(groupId);
				const owners = group?.claimed ? [{ user_id: 'owner-1', role: 'owner' }] : [];
				const matched = filterUserId
					? owners.filter((member) => member.user_id === filterUserId)
					: owners;
				if (method === 'HEAD') {
					const count = matched.length;
					return new Response(null, {
						status: 200,
						headers: { 'content-range': count ? `0-0/${count}` : '*/0' }
					});
				}
				return jsonResponse(matched);
			}

			if (table === 'activity_events') {
				if (method === 'HEAD') {
					return new Response(null, {
						status: 200,
						headers: { 'content-range': '*/0' }
					});
				}
				if (method === 'GET') {
					const idFilter = reqUrl.searchParams.get('id');
					const slugFilter = reqUrl.searchParams.get('slug');
					if (idFilter?.startsWith('eq.')) {
						return maybeObjectResponse(
							state.activities.get(idFilter.slice(3)) ?? null,
							expectsSingleObject
						);
					}
					if (slugFilter?.startsWith('eq.')) {
						const slug = slugFilter.slice(3);
						const match =
							Array.from(state.activities.values()).find((row) => row.slug === slug) ?? null;
						return maybeObjectResponse(match, expectsSingleObject);
					}
					return jsonResponse(Array.from(state.activities.values()));
				}
				if (method === 'POST') {
					const created = {
						id: 'ride-created-1',
						...rawBody
					};
					state.activities.set(created.id, created);
					return jsonResponse(expectsSingleObject ? created : [created], 201);
				}
				if (method === 'PATCH') {
					if (state.updateActivityError) {
						return jsonResponse(state.updateActivityError, 400);
					}
					const idFilter = reqUrl.searchParams.get('id');
					const targetId = idFilter?.startsWith('eq.') ? idFilter.slice(3) : 'ride-existing';
					const current = state.activities.get(targetId) || {};
					const updated = { ...current, ...rawBody };
					state.activities.set(targetId, updated);
					return maybeObjectResponse(updated, expectsSingleObject);
				}
				if (method === 'DELETE') {
					return new Response(null, { status: 204 });
				}
			}

			if (table === 'activity_hosts') {
				const eventFilter = reqUrl.searchParams.get('activity_event_id') || '';
				const eventId = eventFilter.startsWith('eq.') ? eventFilter.slice(3) : '';
				if (method === 'POST') {
					const rows = Array.isArray(rawBody) ? rawBody : [rawBody];
					state.hostsByRide.set(eventId || rows[0]?.activity_event_id, rows);
					return jsonResponse(rows, 201);
				}
				if (method === 'DELETE') {
					state.hostsByRide.set(eventId, []);
					return new Response(null, { status: 204 });
				}
				return jsonResponse(state.hostsByRide.get(eventId) ?? []);
			}

			if (table === 'activity_email_templates' && method === 'GET') {
				return jsonResponse(state.emailTemplates);
			}

			if (table === 'event_sponsorship_requests') {
				if (state.sponsorshipTableError) {
					return jsonResponse(state.sponsorshipTableError, 400);
				}
				if (method === 'GET') {
					return maybeObjectResponse(null, expectsSingleObject);
				}
				if (method === 'POST') {
					const createdReq = {
						id: 'spons-created-1',
						status: 'pending',
						...rawBody
					};
					state.sponsorshipRequests.push(createdReq);
					return maybeObjectResponse(createdReq, expectsSingleObject);
				}
				if (method === 'PATCH') {
					for (const item of state.sponsorshipRequests) {
						Object.assign(item, rawBody);
					}
					return jsonResponse(state.sponsorshipRequests);
				}
			}

			if (table === 'profiles' || table === 'public_profiles') {
				const singleProfile = {
					user_id: 'owner-1',
					full_name: 'Owner One',
					email: 'owner@3fp.org',
					admin: false
				};
				return maybeObjectResponse(singleProfile, expectsSingleObject);
			}

			if (method === 'GET') {
				return maybeObjectResponse(null, expectsSingleObject);
			}
			if (method === 'POST' || method === 'PATCH') {
				return jsonResponse(expectsSingleObject ? rawBody || {} : [rawBody || {}]);
			}
			if (method === 'DELETE') {
				return new Response(null, { status: 204 });
			}

			return jsonResponse([]);
		}

		return { state, log, fetchHandler };
	}

	const harness = createPostgrestHarness();
	t.mock.method(globalThis, 'fetch', harness.fetchHandler);

	// 1. Unauthenticated 401 across POST, PUT, DELETE
	{
		const unauthCookies = { get: () => null };
		const post401 = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.1', {
				cookies: unauthCookies,
				request: createJsonRequest({ title: 'Test' })
			})
		);
		assert.equal(post401.status, 401);

		const put401 = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.1', {
				cookies: unauthCookies,
				request: createJsonRequest({ title: 'Test' }, 'PUT')
			})
		);
		assert.equal(put401.status, 401);

		const del401 = await rideItemRoute.DELETE(
			createRouteEvent('192.0.2.1', { cookies: unauthCookies })
		);
		assert.equal(del401.status, 401);
	}

	// 2. Service role missing: POST -> 500, DELETE -> 500, PUT -> skips group claim check and succeeds with request client!
	{
		privateEnv.__setServiceRoleKey('');

		const post500 = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.2', {
				request: createJsonRequest({ title: 'Test' })
			})
		);
		assert.equal(post500.status, 500);
		assert.deepEqual(await post500.json(), { error: 'Ride creation is not configured.' });

		const del500 = await rideItemRoute.DELETE(
			createRouteEvent('192.0.2.2', { params: { rideId: 'ride-existing' } })
		);
		assert.equal(del500.status, 500);
		assert.deepEqual(await del500.json(), { error: 'Ride deletion is not configured.' });

		// PUT with unclaimed sponsorship group succeeds when serviceSupabase is null because claim check is skipped
		harness.log.length = 0;
		const putNoService = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.3', {
				params: { rideId: 'ride-existing' },
				request: createJsonRequest(
					{
						title: 'Updated Without Service Client',
						sponsorshipGroupId: 'group-unclaimed'
					},
					'PUT'
				)
			})
		);
		assert.equal(putNoService.status, 200);
		assert.equal(
			harness.log.some((entry) => entry.client === 'service'),
			false
		);

		privateEnv.__setServiceRoleKey('service-role-key');
	}

	// 3. POST required field guards, 404/409 sponsorship guards, 403 host_group_id guard, and create write order + 201 with sponsorshipWarning parity
	{
		const missingTitle = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.4', {
				request: createJsonRequest({ title: '   ' })
			})
		);
		assert.equal(missingTitle.status, 400);
		assert.deepEqual(await missingTitle.json(), { error: 'Ride title is required.' });

		const missingTimes = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.4', {
				request: createJsonRequest({ title: 'No Times' })
			})
		);
		assert.equal(missingTimes.status, 400);
		assert.deepEqual(await missingTimes.json(), {
			error: 'Ride start and end time are required.'
		});

		const missingLocation = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.4', {
				request: createJsonRequest({
					title: 'No Location',
					startsAt: '2026-12-06T15:00:00.000Z',
					endsAt: '2026-12-06T17:00:00.000Z'
				})
			})
		);
		assert.equal(missingLocation.status, 400);
		assert.deepEqual(await missingLocation.json(), { error: 'Start location is required.' });

		const post404Group = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.5', {
				request: createJsonRequest({
					title: 'Sponsored Ride',
					startsAt: '2026-12-06T15:00:00.000Z',
					endsAt: '2026-12-06T17:00:00.000Z',
					startLocationName: 'Park',
					sponsorshipGroupId: 'nonexistent-group'
				})
			})
		);
		assert.equal(post404Group.status, 404);

		const post409Group = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.6', {
				request: createJsonRequest({
					title: 'Sponsored Ride',
					startsAt: '2026-12-06T15:00:00.000Z',
					endsAt: '2026-12-06T17:00:00.000Z',
					startLocationName: 'Park',
					sponsorshipGroupId: 'group-unclaimed'
				})
			})
		);
		assert.equal(post409Group.status, 409);

		harness.state.canManageGroupResult = { data: false, error: null };
		const post403HostGroup = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.7', {
				request: createJsonRequest({
					title: 'Unauthorized Org Ride',
					startsAt: '2026-12-06T15:00:00.000Z',
					endsAt: '2026-12-06T17:00:00.000Z',
					startLocationName: 'Park',
					hostGroupId: 'group-managed'
				})
			})
		);
		assert.equal(post403HostGroup.status, 403);
		assert.deepEqual(await post403HostGroup.json(), { error: UNAUTHORIZED_HOST_GROUP_MESSAGE });
		harness.state.canManageGroupResult = { data: true, error: null };

		// Full POST with recurrence + exclusions + failing sponsorship table -> 201 with sponsorshipWarning, rule before exclusions, writeSupabase used for writes
		harness.log.length = 0;
		harness.state.sponsorshipTableError = {
			code: '42P01',
			message: 'relation "event_sponsorship_requests" does not exist'
		};
		const createdRes = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.8', {
				request: createJsonRequest({
					title: 'Tuesday Loops',
					startsAt: '2026-12-08T14:00:00.000Z',
					endsAt: '2026-12-08T16:00:00.000Z',
					startLocationName: 'Papago Park',
					recurrenceEnabled: true,
					recurrenceFrequency: 'weekly',
					recurrenceWeekdays: [2],
					recurrenceUntilOn: '2026-12-29',
					exclusions: [{ startsOn: '2026-12-22', endsOn: '2026-12-22', note: 'Break' }],
					hostUserIds: ['should-be-ignored-in-post'],
					sponsorshipGroupId: 'group-claimed',
					sponsorshipMessage: 'Please co-host'
				})
			})
		);
		assert.equal(createdRes.status, 201);
		const createdBody = await createdRes.json();
		assert.equal(createdBody.data.activity.slug, 'tuesday-loops');
		assert.equal(createdBody.sponsorshipRequest, null);
		assert.equal(typeof createdBody.sponsorshipWarning, 'string');
		assert.ok(createdBody.sponsorshipWarning.length > 0);

		const ruleIdx = harness.log.findIndex(
			(entry) => entry.method === 'POST' && entry.path === '/rest/v1/activity_recurrence_rules'
		);
		const exclIdx = harness.log.findIndex(
			(entry) => entry.method === 'POST' && entry.path === '/rest/v1/activity_recurrence_exclusions'
		);
		assert.ok(
			ruleIdx > 0 && exclIdx > ruleIdx,
			'POST must insert recurrence rule before exclusions'
		);
		assert.equal(harness.log[ruleIdx].client, 'service');
		assert.equal(harness.log[exclIdx].client, 'service');
		assert.equal(
			harness.log.some(
				(entry) => entry.method === 'POST' && entry.path === '/rest/v1/activity_hosts'
			),
			false,
			'POST must omit hostIds when upserting relations'
		);
		harness.state.sponsorshipTableError = null;
	}

	// 4. PUT 42501 RLS mapping, exclusion-before-rule write order, hostUserIds forwarding, cutoffStart, sponsorshipWarning output, and pending cancellation
	{
		// Reset existing ride host_group_id
		const existingRide = harness.state.activities.get('ride-existing');
		assert.ok(existingRide);
		existingRide.host_group_id = 'group-existing';

		// 42501 RLS error maps to 403 UNAUTHORIZED_HOST_GROUP_MESSAGE
		harness.state.updateActivityError = { code: '42501', message: 'new row violates rls' };
		const rls403 = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.9', {
				params: { rideId: 'ride-existing' },
				request: createJsonRequest({ hostGroupId: 'group-existing' }, 'PUT')
			})
		);
		assert.equal(rls403.status, 403);
		assert.deepEqual(await rls403.json(), { error: UNAUTHORIZED_HOST_GROUP_MESSAGE });
		harness.state.updateActivityError = null;

		// Full PUT with sponsorshipWarning when sponsorship fails, exclusion-before-rule order, hostUserIds, and cutoffStart
		harness.log.length = 0;
		harness.state.sponsorshipTableError = {
			code: '42P01',
			message: 'relation "event_sponsorship_requests" does not exist'
		};
		const updatedRes = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.10', {
				params: { rideId: 'ride-existing' },
				request: createJsonRequest(
					{
						title: 'Updated Loop',
						startsAt: '2026-12-05T14:00:00.000Z',
						endsAt: '2026-12-05T16:00:00.000Z',
						startLocationName: 'Civic Space Park',
						cutoffStart: '2026-12-19T14:00:00.000Z',
						recurrenceEnabled: true,
						recurrenceFrequency: 'weekly',
						recurrenceWeekdays: [6],
						recurrenceUntilOn: '2026-12-26',
						exclusions: [{ startsOn: '2026-12-26', endsOn: '2026-12-26', note: 'Boxing Day' }],
						hostUserIds: ['cohost-1', 'cohost-2'],
						sponsorshipGroupId: 'group-claimed',
						sponsorshipMessage: 'Sponsor update'
					},
					'PUT'
				)
			})
		);
		assert.equal(updatedRes.status, 200);
		const updatedBody = await updatedRes.json();
		assert.equal(typeof updatedBody.sponsorshipWarning, 'string');
		assert.ok(updatedBody.sponsorshipWarning.length > 0);

		const exclDeleteIdx = harness.log.findIndex(
			(entry) =>
				entry.method === 'DELETE' && entry.path === '/rest/v1/activity_recurrence_exclusions'
		);
		const exclInsertIdx = harness.log.findIndex(
			(entry) => entry.method === 'POST' && entry.path === '/rest/v1/activity_recurrence_exclusions'
		);
		const ruleUpsertIdx = harness.log.findIndex(
			(entry) => entry.method === 'POST' && entry.path === '/rest/v1/activity_recurrence_rules'
		);
		assert.ok(
			exclDeleteIdx > 0 && exclInsertIdx > exclDeleteIdx && ruleUpsertIdx > exclInsertIdx,
			'PUT must delete and insert exclusions before upserting recurrence rule'
		);
		assert.equal(harness.log[exclDeleteIdx].client, 'request');
		assert.equal(harness.log[ruleUpsertIdx].client, 'request');
		assert.equal(harness.log[ruleUpsertIdx].body.starts_on, '2026-12-19');
		assert.deepEqual(harness.state.hostsByRide.get('ride-existing'), [
			{ activity_event_id: 'ride-existing', user_id: 'cohost-1' },
			{ activity_event_id: 'ride-existing', user_id: 'cohost-2' }
		]);
		harness.state.sponsorshipTableError = null;

		// PUT with cancelPendingSponsorship surfaces sponsorshipWarning when cancellation fails, then cancels cleanly once available
		harness.state.sponsorshipTableError = { message: 'Sponsorship cancellation failed' };
		harness.log.length = 0;
		const cancelFailedRes = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.11', {
				params: { rideId: 'ride-existing' },
				request: createJsonRequest(
					{
						title: 'Cancel Pending Sponsorship Retry Needed',
						isHost: false,
						hostGroupId: null,
						cancelPendingSponsorship: true
					},
					'PUT'
				)
			})
		);
		assert.equal(cancelFailedRes.status, 200);
		const cancelFailedBody = await cancelFailedRes.json();
		assert.equal(
			cancelFailedBody.sponsorshipWarning,
			'Unable to cancel pending sponsorship request right now.'
		);
		assert.equal(harness.state.sponsorshipRequests[0].status, 'pending');
		harness.state.sponsorshipTableError = null;

		// PUT with cancelPendingSponsorship cancels pending sponsorship requests via serviceSupabase
		harness.log.length = 0;
		const cancelPendingRes = await rideItemRoute.PUT(
			createRouteEvent('192.0.2.11', {
				params: { rideId: 'ride-existing' },
				request: createJsonRequest(
					{
						title: 'Cancel Pending Sponsorship',
						cancelPendingSponsorship: true
					},
					'PUT'
				)
			})
		);
		assert.equal(cancelPendingRes.status, 200);
		const cancelBody = await cancelPendingRes.json();
		assert.equal(Object.hasOwn(cancelBody, 'sponsorshipWarning'), false);
		const patchSponsorship = harness.log.find(
			(entry) => entry.method === 'PATCH' && entry.path === '/rest/v1/event_sponsorship_requests'
		);
		assert.ok(patchSponsorship, 'Expected pending sponsorship cancellation PATCH');
		assert.equal(patchSponsorship.client, 'service');
		assert.equal(patchSponsorship.body.status, 'cancelled');
	}

	// 5. DELETE permissions (403) and cascade delete order + error handling
	{
		harness.state.canManageActivityResult = { data: false, error: null };
		const del403 = await rideItemRoute.DELETE(
			createRouteEvent('192.0.2.12', { params: { rideId: 'ride-existing' } })
		);
		assert.equal(del403.status, 403);
		assert.deepEqual(await del403.json(), {
			error: 'You do not have permission to delete this ride.'
		});
		harness.state.canManageActivityResult = { data: true, error: null };

		// Mid-cascade failure returns 400
		harness.state.deleteTableError = 'ride_details';
		const del400 = await rideItemRoute.DELETE(
			createRouteEvent('192.0.2.13', { params: { rideId: 'ride-existing' } })
		);
		assert.equal(del400.status, 400);
		assert.deepEqual(await del400.json(), { error: 'Delete failed on ride_details' });
		harness.state.deleteTableError = null;

		// Full DELETE cascade succeeds and deletes deliveries + all 10 tables in order using service client
		harness.log.length = 0;
		const delOk = await rideItemRoute.DELETE(
			createRouteEvent('192.0.2.14', { params: { rideId: 'ride-existing' } })
		);
		assert.equal(delOk.status, 200);
		assert.deepEqual(await delOk.json(), {
			data: { deleted: true, rideId: 'ride-existing' }
		});

		const deletedTables = harness.log
			.filter((entry) => entry.method === 'DELETE')
			.map((entry) => {
				assert.equal(entry.client, 'service');
				return entry.path.replace('/rest/v1/', '');
			});
		assert.deepEqual(deletedTables, [
			'activity_email_deliveries',
			'activity_email_templates',
			'activity_rsvps',
			'activity_occurrences',
			'activity_recurrence_exclusions',
			'activity_recurrence_rules',
			'activity_hosts',
			'activity_x_ride_difficulty_levels',
			'activity_x_riding_disciplines',
			'ride_details',
			'activity_events'
		]);
	}

	// 6. GET /api/rides, successful POST sponsorship request, and live 429 user rate-limit enforcement
	{
		const getRes = await ridesCollectionRoute.GET(
			/** @type {any} */ ({
				url: new URL('https://3fp.org/api/rides'),
				cookies: { get: () => null }
			})
		);
		assert.equal(getRes.status, 200);

		const sponsoredCreateRes = await ridesCollectionRoute.POST(
			createRouteEvent('192.0.2.20', {
				request: createJsonRequest({
					title: 'Sponsored Sunset Ride',
					startsAt: '2026-12-10T01:00:00.000Z',
					endsAt: '2026-12-10T03:00:00.000Z',
					startLocationName: 'Tempe Town Lake',
					sponsorshipGroupId: 'group-claimed',
					sponsorshipMessage: 'Would love club sponsorship'
				})
			})
		);
		assert.equal(sponsoredCreateRes.status, 201);
		const sponsoredBody = await sponsoredCreateRes.json();
		assert.ok(sponsoredBody.sponsorshipRequest);

		// Exhaust 10/hr user sponsorship bucket for a dedicated test user and verify 11th returns 429
		harness.state.authenticatedUser = { id: 'rate-limited-user', email: 'rl@3fp.org' };
		let hit429 = false;
		for (let i = 0; i < 12; i += 1) {
			const res = await ridesCollectionRoute.POST(
				createRouteEvent(`198.51.100.${100 + i}`, {
					request: createJsonRequest({
						title: 'Rate Limit Check',
						sponsorshipGroupId: 'nonexistent-for-fast-404'
					})
				})
			);
			if (res.status === 429) {
				hit429 = true;
				break;
			}
			assert.equal(res.status, 404);
		}
		assert.equal(hit429, true, 'Expected 11th sponsorship attempt for user to return 429');
	}
});

test('writeRideDetails persists image_alt_by_url and retries once only on 42703/PGRST204 referencing image_alt_by_url', async () => {
	const { isMissingImageAltByUrlColumnError, writeRideDetails } =
		await import('#lib/server/rideMutations.js');
	const { normalizeRidePayload } = await import('#lib/server/ridePayload.js');

	assert.equal(
		isMissingImageAltByUrlColumnError({
			code: '42703',
			message: 'column ride_details.image_alt_by_url does not exist'
		}),
		true
	);
	assert.equal(
		isMissingImageAltByUrlColumnError({
			code: 'PGRST204',
			message: "Could not find the 'image_alt_by_url' column of 'ride_details' in the schema cache"
		}),
		true
	);
	assert.equal(
		isMissingImageAltByUrlColumnError({
			code: '42703',
			message: 'column ride_details.other_column does not exist'
		}),
		false
	);
	assert.equal(
		isMissingImageAltByUrlColumnError({
			code: '23505',
			message: 'duplicate key image_alt_by_url'
		}),
		false
	);

	// normalizeRidePayload sanitizes, truncates to 150 chars, drops filename-only values and inactive URLs
	const longAlt = 'Cyclists climbing through desert canyon at sunrise '.repeat(5);
	const normalized = normalizeRidePayload({
		title: 'Desert Sunrise',
		startsAt: '2026-12-12T07:00',
		endsAt: '2026-12-12T09:00',
		startLocationName: 'Tempe Beach Park',
		imageUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'],
		imageAltByUrl: {
			'https://cdn.example.com/a.jpg': `Photo of ${longAlt}`,
			'https://cdn.example.com/b.jpg': 'IMG_1234.jpg',
			'https://cdn.example.com/removed.jpg': 'Stale image alt'
		}
	});
	assert.deepEqual(Object.keys(normalized.ride.image_alt_by_url), [
		'https://cdn.example.com/a.jpg'
	]);
	assert.ok(normalized.ride.image_alt_by_url['https://cdn.example.com/a.jpg'].length <= 150);
	assert.ok(
		!normalized.ride.image_alt_by_url['https://cdn.example.com/a.jpg'].startsWith('Photo of')
	);

	// Create mode retries once on PGRST204 for image_alt_by_url
	/** @type {Array<Record<string, any>>} */
	const insertPayloads = [];
	const createClient = {
		from(table) {
			assert.equal(table, 'ride_details');
			return {
				async insert(row) {
					insertPayloads.push(row);
					if (insertPayloads.length === 1) {
						return {
							error: {
								code: 'PGRST204',
								message:
									"Could not find the 'image_alt_by_url' column of 'ride_details' in the schema cache"
							}
						};
					}
					return { error: null };
				}
			};
		}
	};
	const createRes = await writeRideDetails({
		writeClient: createClient,
		mode: 'create',
		activityEventId: 'ride-1',
		rideFields: {
			image_urls: ['https://cdn.example.com/a.jpg'],
			image_alt_by_url: { 'https://cdn.example.com/a.jpg': 'Riders at dawn' }
		},
		nowIso: '2026-12-07T20:00:00.000Z'
	});
	assert.equal(createRes.error, null);
	assert.equal(createRes.retriedWithoutImageAlt, true);
	assert.equal(insertPayloads.length, 2);
	assert.ok('image_alt_by_url' in insertPayloads[0]);
	assert.ok(!('image_alt_by_url' in insertPayloads[1]));

	// Update mode retries once on 42703 for image_alt_by_url
	/** @type {Array<Record<string, any>>} */
	const updatePayloads = [];
	const updateClient = {
		from(table) {
			assert.equal(table, 'ride_details');
			return {
				update(patch) {
					updatePayloads.push(patch);
					return {
						async eq(col, val) {
							assert.equal(col, 'activity_event_id');
							assert.equal(val, 'ride-1');
							if (updatePayloads.length === 1) {
								return {
									error: {
										code: '42703',
										message: 'column ride_details.image_alt_by_url does not exist'
									}
								};
							}
							return { error: null };
						}
					};
				}
			};
		}
	};
	const updateRes = await writeRideDetails({
		writeClient: updateClient,
		mode: 'update',
		activityEventId: 'ride-1',
		rideFields: {
			image_urls: ['https://cdn.example.com/a.jpg'],
			image_alt_by_url: { 'https://cdn.example.com/a.jpg': 'Riders at dawn' }
		},
		nowIso: '2026-12-07T20:00:00.000Z'
	});
	assert.equal(updateRes.error, null);
	assert.equal(updateRes.retriedWithoutImageAlt, true);
	assert.equal(updatePayloads.length, 2);
	assert.ok('image_alt_by_url' in updatePayloads[0]);
	assert.ok(!('image_alt_by_url' in updatePayloads[1]));

	// Unrelated 42703 column error must NOT retry
	let unrelatedAttempts = 0;
	const unrelatedClient = {
		from() {
			return {
				async insert() {
					unrelatedAttempts += 1;
					return {
						error: {
							code: '42703',
							message: 'column ride_details.unrelated_col does not exist'
						}
					};
				}
			};
		}
	};
	const unrelatedRes = await writeRideDetails({
		writeClient: unrelatedClient,
		mode: 'create',
		activityEventId: 'ride-2',
		rideFields: {
			image_alt_by_url: { 'https://cdn.example.com/a.jpg': 'Riders at dawn' }
		},
		nowIso: '2026-12-07T20:00:00.000Z'
	});
	assert.equal(unrelatedAttempts, 1);
	assert.equal(unrelatedRes.retriedWithoutImageAlt, false);
	assert.equal(unrelatedRes.error?.code, '42703');
});

test('scoped ride modules report zero TS6133 unused-local diagnostics', () => {
	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
	const scopedModules = [
		'src/lib/rides/editorHelpers.js',
		'src/lib/url/directoryUrlState.js',
		'src/lib/groups/sponsorshipHandoff.js',
		'src/routes/ride/widget/frame/+page.server.js',
		'src/routes/ride/widget/+page.server.js',
		'src/lib/server/meetup-topic-imports.js',
		'src/lib/rides/widgetConfig.js',
		'src/lib/server/rideReadProjection.js',
		'src/lib/server/rideMutations.js',
		'src/lib/server/rideWidgetServer.js'
	];

	const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
	assert.equal(configFile.error, undefined, 'Expected tsconfig.json to parse without errors');

	const rawConfig = existsSync(path.join(repoRoot, '.svelte-kit/tsconfig.json'))
		? configFile.config
		: { ...configFile.config, extends: undefined };
	const parsedConfig = ts.parseJsonConfigFileContent(
		rawConfig,
		ts.sys,
		repoRoot,
		{
			allowJs: true,
			checkJs: true,
			noUnusedLocals: true,
			noEmit: true
		},
		tsconfigPath
	);

	const resolvedModules = scopedModules.map((relativePath) => path.join(repoRoot, relativePath));
	const virtualProbePath = path.join(repoRoot, 'src/lib/server/__ts6133_unused_local_probe__.js');
	const virtualProbeSource =
		'function unusedLocalProbe() {\n\treturn 1;\n}\nexport const ok = 1;\n';

	const baseHost = ts.createCompilerHost(parsedConfig.options, true);
	/** @type {ts.CompilerHost} */
	const host = {
		...baseHost,
		fileExists(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return true;
			return baseHost.fileExists(fileName);
		},
		readFile(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return virtualProbeSource;
			return baseHost.readFile(fileName);
		},
		getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
			if (path.resolve(fileName) === virtualProbePath) {
				return ts.createSourceFile(
					fileName,
					virtualProbeSource,
					languageVersion,
					true,
					ts.ScriptKind.JS
				);
			}
			return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
		}
	};

	const program = ts.createProgram({
		rootNames: [...resolvedModules, virtualProbePath],
		options: parsedConfig.options,
		host
	});

	const probeFile = program.getSourceFile(virtualProbePath);
	assert.ok(probeFile, 'Expected virtual probe source file in TypeScript program');
	const probeTs6133 = program
		.getSemanticDiagnostics(probeFile)
		.filter((diagnostic) => diagnostic.code === 6133);
	assert.equal(probeTs6133.length, 1, 'Expected TS6133 harness to detect unused local function');

	/** @type {string[]} */
	const unusedLocalDiagnostics = [];
	for (const relativePath of scopedModules) {
		const absolutePath = path.join(repoRoot, relativePath);
		const sourceFile = program.getSourceFile(absolutePath);
		assert.ok(sourceFile, `Expected ${relativePath} to be loaded by TypeScript`);

		for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
			if (diagnostic.code !== 6133) continue;
			const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
			const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
			unusedLocalDiagnostics.push(
				`${relativePath}:${position.line + 1}:${position.character + 1} TS6133: ${message}`
			);
		}
	}

	assert.deepEqual(unusedLocalDiagnostics, []);
});

test('finalizeRideMutation ignores cutoffStart for single-occurrence reschedules and recurrence removals while keeping cutoffStart for recurring rides', async () => {
	/** @returns {{ db: any, ops: string[] }} */
	function createMockWriteDb() {
		/** @type {string[]} */
		const ops = [];
		const db = {
			from(/** @type {string} */ table) {
				return {
					delete() {
						return {
							eq(/** @type {string} */ col, /** @type {any} */ val) {
								ops.push(`${table}.delete:${col}=${val}`);
								return Promise.resolve({ error: null });
							}
						};
					},
					insert() {
						ops.push(`${table}.insert`);
						return Promise.resolve({ error: null });
					},
					upsert() {
						ops.push(`${table}.upsert`);
						return Promise.resolve({ error: null });
					}
				};
			}
		};
		return { db, ops };
	}

	const basePrepared = {
		sponsorshipGroupId: null,
		sponsorshipMessage: '',
		cancelPendingSponsorship: false
	};

	// 1. Single-occurrence ride moved earlier still syncs with cutoffStart: null
	{
		const { db, ops } = createMockWriteDb();
		/** @type {Array<{ schedule: any[], options: any }>} */
		const syncCalls = [];
		const response = await finalizeRideMutation(
			{
				mode: 'update',
				order: 'update',
				writeClient: db,
				supabase: db,
				serviceSupabase: null,
				user: { id: 'organizer-1' },
				activityEventId: 'ride-single-1',
				slug: 'single-ride',
				nowIso: '2026-12-01T00:00:00.000Z',
				prepared: {
					...basePrepared,
					payload: {
						activity: {
							timezone: 'America/Phoenix',
							host_group_id: null
						},
						recurrence: { enabled: false },
						exclusions: [],
						difficultyLevelIds: [],
						ridingDisciplineIds: [],
						emailTemplates: []
					}
				},
				scheduleActivity: {
					id: 'ride-single-1',
					timezone: 'America/Phoenix',
					starts_at: '2026-12-10T15:00:00.000Z',
					ends_at: '2026-12-10T17:00:00.000Z'
				},
				cutoffStart: '2026-12-12T15:00:00.000Z',
				status: 200
			},
			{
				async upsertActivityRelations() {},
				async syncActivityOccurrences(_db, _id, schedule, options) {
					syncCalls.push({ schedule, options });
				},
				async refreshActivityNextOccurrence() {},
				async loadRideBySlug() {
					return /** @type {any} */ ({ activity: { id: 'ride-single-1', slug: 'single-ride' } });
				}
			}
		);

		assert.equal(response.status, 200);
		assert.deepEqual(ops, [
			'activity_recurrence_exclusions.delete:activity_event_id=ride-single-1',
			'activity_recurrence_rules.delete:activity_event_id=ride-single-1'
		]);
		assert.equal(syncCalls.length, 1);
		assert.equal(syncCalls[0].options?.cutoffStart, null);
		assert.equal(syncCalls[0].options?.timezone, 'America/Phoenix');
		assert.equal(syncCalls[0].schedule.length, 1);
		assert.equal(syncCalls[0].schedule[0]?.starts_at, '2026-12-10T15:00:00.000Z');
	}

	// 2. Converting a recurring ride to a single ride while moving its start earlier clears recurrence and ignores cutoffStart
	{
		const { db, ops } = createMockWriteDb();
		/** @type {Array<{ schedule: any[], options: any }>} */
		const syncCalls = [];
		const response = await finalizeRideMutation(
			{
				mode: 'update',
				order: 'update',
				writeClient: db,
				supabase: db,
				serviceSupabase: null,
				user: { id: 'organizer-1' },
				activityEventId: 'ride-unrecur-1',
				slug: 'former-weekly-ride',
				nowIso: '2026-12-01T00:00:00.000Z',
				prepared: {
					...basePrepared,
					payload: {
						activity: {
							timezone: 'America/Phoenix',
							host_group_id: null
						},
						recurrence: {
							enabled: false,
							frequency: 'weekly',
							interval_count: 1,
							by_weekdays: [6],
							by_set_positions: null,
							until_on: '2026-12-26'
						},
						exclusions: [],
						difficultyLevelIds: [],
						ridingDisciplineIds: [],
						emailTemplates: []
					}
				},
				scheduleActivity: {
					id: 'ride-unrecur-1',
					timezone: 'America/Phoenix',
					starts_at: '2026-12-08T14:00:00.000Z',
					ends_at: '2026-12-08T16:00:00.000Z'
				},
				cutoffStart: '2026-12-12T15:00:00.000Z',
				status: 200
			},
			{
				async upsertActivityRelations() {},
				async syncActivityOccurrences(_db, _id, schedule, options) {
					syncCalls.push({ schedule, options });
				},
				async refreshActivityNextOccurrence() {},
				async loadRideBySlug() {
					return /** @type {any} */ ({
						activity: { id: 'ride-unrecur-1', slug: 'former-weekly-ride' }
					});
				}
			}
		);

		assert.equal(response.status, 200);
		assert.deepEqual(ops, [
			'activity_recurrence_exclusions.delete:activity_event_id=ride-unrecur-1',
			'activity_recurrence_rules.delete:activity_event_id=ride-unrecur-1'
		]);
		assert.equal(syncCalls.length, 1);
		assert.equal(syncCalls[0].options?.cutoffStart, null);
		assert.equal(syncCalls[0].schedule.length, 1);
		assert.equal(syncCalls[0].schedule[0]?.starts_at, '2026-12-08T14:00:00.000Z');
	}

	// 3. Recurring ride updates continue forwarding resolvedCutoffStart
	{
		const { db } = createMockWriteDb();
		/** @type {Array<{ schedule: any[], options: any }>} */
		const syncCalls = [];
		const response = await finalizeRideMutation(
			{
				mode: 'update',
				order: 'update',
				writeClient: db,
				supabase: db,
				serviceSupabase: null,
				user: { id: 'organizer-1' },
				activityEventId: 'ride-recur-1',
				slug: 'weekly-ride',
				nowIso: '2026-12-01T00:00:00.000Z',
				prepared: {
					...basePrepared,
					payload: {
						activity: {
							timezone: 'America/Phoenix',
							host_group_id: null
						},
						recurrence: {
							enabled: true,
							frequency: 'weekly',
							interval_count: 1,
							by_weekdays: [6],
							by_set_positions: null,
							until_on: '2026-12-26'
						},
						exclusions: [],
						difficultyLevelIds: [],
						ridingDisciplineIds: [],
						emailTemplates: []
					}
				},
				scheduleActivity: {
					id: 'ride-recur-1',
					timezone: 'America/Phoenix',
					starts_at: '2026-12-12T13:30:00.000Z',
					ends_at: '2026-12-12T15:30:00.000Z'
				},
				cutoffStart: '2026-12-12T08:00',
				status: 200
			},
			{
				async upsertActivityRelations() {},
				async syncActivityOccurrences(_db, _id, schedule, options) {
					syncCalls.push({ schedule, options });
				},
				async refreshActivityNextOccurrence() {},
				async loadRideBySlug() {
					return /** @type {any} */ ({ activity: { id: 'ride-recur-1', slug: 'weekly-ride' } });
				}
			}
		);

		assert.equal(response.status, 200);
		assert.equal(syncCalls.length, 1);
		assert.equal(syncCalls[0].options?.cutoffStart, '2026-12-12T15:00:00.000Z');
		assert.equal(syncCalls[0].options?.timezone, 'America/Phoenix');
	}
});
