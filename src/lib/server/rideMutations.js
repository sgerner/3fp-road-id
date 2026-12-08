import { json } from '@sveltejs/kit';
import { toEventDateKey } from '#lib/calendar/monthGrid';
import { buildOccurrenceSchedule } from '#lib/server/rideRecurrence.js';
import {
	canManageActivity,
	getActivityClient,
	loadRideBySlug,
	normalizeRidePayload,
	refreshActivityNextOccurrence,
	syncActivityOccurrences,
	toZonedIso,
	upsertActivityRelations
} from '#lib/server/activities';
import { UNAUTHORIZED_HOST_GROUP_MESSAGE } from '#lib/server/apiV1Errors';
import {
	cancelPendingSponsorshipRequestsForEvent,
	createOrUpdateEventSponsorshipRequest,
	resolveUpdatedRideHostUserId,
	shouldAuthorizeRideHostGroupChange
} from '#lib/server/eventSponsorships';
import { getGroupClaimStatus } from '#lib/server/groupClaimStatus';
import { enforceRateLimit } from '#lib/server/security';

/**
 * @typedef {'create' | 'update'} RideMutationMode
 */

const SPONSORSHIP_IP_RATE_LIMIT = {
	name: 'event-sponsorship-ip',
	limit: 20,
	windowMs: 60 * 60 * 1000
};

const SPONSORSHIP_USER_RATE_LIMIT = {
	name: 'event-sponsorship-user',
	limit: 10,
	windowMs: 60 * 60 * 1000
};

const UNCLAIMED_SPONSORSHIP_GROUP_MESSAGE =
	'This organization is unclaimed. Claim it inline to publish under its name, or host independently.';

/**
 * @param {unknown} value
 * @param {string} name
 */
function assertNonEmptyString(value, name) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError(`${name} must be a non-empty string.`);
	}
}

/**
 * @param {unknown} value
 * @param {string} [name]
 * @returns {RideMutationMode}
 */
function assertRideMutationMode(value, name = 'mode') {
	if (value !== 'create' && value !== 'update') {
		throw new TypeError(`${name} must be 'create' or 'update'.`);
	}
	return value;
}

/**
 * Parse a JSON request body, resolving to `null` when malformed or unreadable.
 *
 * @param {{ json?: () => Promise<any> } | null | undefined} request
 * @returns {Promise<any>}
 */
export async function parseRideRequestJson(request) {
	if (typeof request?.json !== 'function') return null;
	return request.json().catch(() => null);
}

/**
 * Format an `{ error: message }` JSON HTTP response.
 *
 * @param {any} message
 * @param {number} [status]
 * @returns {Response}
 */
export function rideErrorResponse(message, status = 400) {
	return json({ error: message }, { status });
}

/**
 * Load a ride `activity_events` row by ID.
 *
 * @internal
 * @param {any} supabase
 * @param {any} rideId
 * @returns {Promise<any>}
 */
export async function loadManagedRide(supabase, rideId) {
	const { data, error } = await supabase
		.from('activity_events')
		.select('*')
		.eq('id', rideId)
		.eq('activity_type', 'ride')
		.maybeSingle();
	if (error) throw error;
	return data;
}

/**
 * Authenticate the current user, load the target ride, and verify management
 * permission for `PUT` and `DELETE` on `/api/rides/[rideId]`.
 *
 * @param {{ cookies?: any, params?: Record<string, any> } | null | undefined} event
 * @param {{
 *   loadErrorLabel: string,
 *   permissionErrorLabel: string,
 *   forbiddenMessage: string
 * }} options
 * @param {{
 *   getActivityClient?: (cookies: any) => Promise<{ supabase: any, user: any }>,
 *   loadManagedRide?: (supabase: any, rideId: any) => Promise<any>,
 *   canManageActivity?: (supabase: any, rideId: any) => Promise<boolean>
 * }} [dependencies]
 * @returns {Promise<
 *   | {
 *       ok: true,
 *       supabase: any,
 *       user: any,
 *       rideId: any,
 *       existing: any,
 *       response: null
 *     }
 *   | {
 *       ok: false,
 *       supabase: null,
 *       user: null,
 *       rideId: null,
 *       existing: null,
 *       response: Response
 *     }
 * >}
 */
export async function authorizeManagedRide(event, options, dependencies = {}) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Managed ride authorization options object is required.');
	}

	const { loadErrorLabel, permissionErrorLabel, forbiddenMessage } = options;
	assertNonEmptyString(loadErrorLabel, 'loadErrorLabel');
	assertNonEmptyString(permissionErrorLabel, 'permissionErrorLabel');
	assertNonEmptyString(forbiddenMessage, 'forbiddenMessage');

	const getActivityClientFn = dependencies.getActivityClient ?? getActivityClient;
	const loadManagedRideFn = dependencies.loadManagedRide ?? loadManagedRide;
	const canManageActivityFn = dependencies.canManageActivity ?? canManageActivity;

	const { supabase, user } = await getActivityClientFn(event?.cookies);
	if (!user?.id) {
		return {
			ok: false,
			supabase: null,
			user: null,
			rideId: null,
			existing: null,
			response: rideErrorResponse('Authentication required.', 401)
		};
	}

	const rideId = event?.params?.rideId;
	const existing = await loadManagedRideFn(supabase, rideId).catch((error) => {
		console.error(loadErrorLabel, error);
		return null;
	});
	if (!existing) {
		return {
			ok: false,
			supabase: null,
			user: null,
			rideId: null,
			existing: null,
			response: rideErrorResponse('Ride not found or unavailable.', 404)
		};
	}

	const canManage = await canManageActivityFn(supabase, rideId).catch((error) => {
		console.error(permissionErrorLabel, error);
		return null;
	});
	if (canManage === null) {
		return {
			ok: false,
			supabase: null,
			user: null,
			rideId: null,
			existing: null,
			response: rideErrorResponse('Unable to verify ride permissions.', 400)
		};
	}
	if (!canManage) {
		return {
			ok: false,
			supabase: null,
			user: null,
			rideId: null,
			existing: null,
			response: rideErrorResponse(forbiddenMessage, 403)
		};
	}

	return {
		ok: true,
		supabase,
		user,
		rideId,
		existing,
		response: null
	};
}

/**
 * Enforce sponsorship IP/user rate limits and, when `serviceSupabase` is
 * available, verify that the target organization exists and is claimed.
 *
 * @internal
 * @param {{
 *   event: any,
 *   userId: string,
 *   sponsorshipGroupId: string | null,
 *   serviceSupabase?: any
 * }} options
 * @param {{
 *   enforceRateLimit?: (event: any, options?: any) => Response | null,
 *   getGroupClaimStatus?: (serviceSupabase: any, groupId: string) => Promise<boolean | null>
 * }} [dependencies]
 * @returns {Promise<{ ok: true, response: null } | { ok: false, response: Response }>}
 */
export async function guardRideSponsorship(
	{ event, userId, sponsorshipGroupId, serviceSupabase = null },
	dependencies = {}
) {
	if (!sponsorshipGroupId) {
		return { ok: true, response: null };
	}

	const enforceRateLimitFn = dependencies.enforceRateLimit ?? enforceRateLimit;
	const getGroupClaimStatusFn = dependencies.getGroupClaimStatus ?? getGroupClaimStatus;

	const ipLimited = enforceRateLimitFn(event, SPONSORSHIP_IP_RATE_LIMIT);
	if (ipLimited) {
		return { ok: false, response: ipLimited };
	}

	const userLimited = enforceRateLimitFn(event, {
		...SPONSORSHIP_USER_RATE_LIMIT,
		key: userId
	});
	if (userLimited) {
		return { ok: false, response: userLimited };
	}

	if (serviceSupabase) {
		const { data: targetGroup, error: targetGroupError } = await serviceSupabase
			.from('groups')
			.select('id')
			.eq('id', sponsorshipGroupId)
			.maybeSingle();
		if (targetGroupError || !targetGroup) {
			return {
				ok: false,
				response: rideErrorResponse('Selected organization was not found.', 404)
			};
		}

		const isClaimed = await getGroupClaimStatusFn(serviceSupabase, sponsorshipGroupId);
		if (isClaimed === false) {
			return {
				ok: false,
				response: rideErrorResponse(UNCLAIMED_SPONSORSHIP_GROUP_MESSAGE, 409)
			};
		}
	}

	return { ok: true, response: null };
}

/**
 * Extract sponsorship fields, run sponsorship guards, normalize the ride
 * payload, and apply personal-hosting overrides when a sponsorship is requested.
 *
 * @param {{
 *   event: any,
 *   userId: string,
 *   rawPayload: Record<string, any>,
 *   serviceSupabase?: any
 * }} options
 * @param {{
 *   enforceRateLimit?: (event: any, options?: any) => Response | null,
 *   getGroupClaimStatus?: (serviceSupabase: any, groupId: string) => Promise<boolean | null>,
 *   normalizeRidePayload?: (payload: any) => any
 * }} [dependencies]
 * @returns {Promise<
 *   | {
 *       ok: true,
 *       payload: ReturnType<typeof normalizeRidePayload>,
 *       sponsorshipGroupId: string | null,
 *       sponsorshipMessage: string,
 *       cancelPendingSponsorship: boolean,
 *       response: null
 *     }
 *   | {
 *       ok: false,
 *       payload: null,
 *       sponsorshipGroupId: null,
 *       sponsorshipMessage: string,
 *       cancelPendingSponsorship: boolean,
 *       response: Response
 *     }
 * >}
 */
export async function prepareRideMutationPayload(
	{ event, userId, rawPayload, serviceSupabase = null },
	dependencies = {}
) {
	const sponsorshipGroupId = String(rawPayload?.sponsorshipGroupId ?? '').trim() || null;
	const sponsorshipMessage = String(rawPayload?.sponsorshipMessage ?? '').trim();
	const cancelPendingSponsorship = rawPayload?.cancelPendingSponsorship === true;

	const guardResult = await guardRideSponsorship(
		{
			event,
			userId,
			sponsorshipGroupId,
			serviceSupabase
		},
		dependencies
	);
	if (!guardResult.ok) {
		return {
			ok: false,
			payload: null,
			sponsorshipGroupId: null,
			sponsorshipMessage: '',
			cancelPendingSponsorship: false,
			response: guardResult.response
		};
	}

	const normalizeRidePayloadFn = dependencies.normalizeRidePayload ?? normalizeRidePayload;
	const payload = normalizeRidePayloadFn(rawPayload);
	if (sponsorshipGroupId) {
		payload.activity.host_group_id = null;
		payload.activity.is_host = true;
	}

	return {
		ok: true,
		payload,
		sponsorshipGroupId,
		sponsorshipMessage,
		cancelPendingSponsorship,
		response: null
	};
}

/**
 * Verify `can_manage_group` permissions when assigning or changing `host_group_id`.
 *
 * @param {any} supabase
 * @param {string | null | undefined} hostGroupId
 * @param {{
 *   mode?: RideMutationMode,
 *   existingHostGroupId?: string | null
 * }} [options]
 * @param {{
 *   shouldAuthorizeRideHostGroupChange?: (
 *     existingHostGroupId: string | null | undefined,
 *     nextHostGroupId: string | null | undefined
 *   ) => boolean
 * }} [dependencies]
 * @returns {Promise<{ ok: true, response: null } | { ok: false, response: Response }>}
 */
export async function authorizeRideHostGroup(
	supabase,
	hostGroupId,
	{ mode = 'create', existingHostGroupId = null } = {},
	dependencies = {}
) {
	const validatedMode = assertRideMutationMode(mode);
	const shouldAuthorizeChangeFn =
		dependencies.shouldAuthorizeRideHostGroupChange ?? shouldAuthorizeRideHostGroupChange;

	const shouldCheck =
		validatedMode === 'update'
			? shouldAuthorizeChangeFn(existingHostGroupId, hostGroupId)
			: Boolean(hostGroupId);

	if (!shouldCheck) {
		return { ok: true, response: null };
	}

	const { data: canManageGroup, error: manageGroupError } = await supabase.rpc('can_manage_group', {
		target_group_id: hostGroupId
	});
	if (manageGroupError) {
		console.error('Unable to verify ride host organization permissions', manageGroupError);
		return { ok: false, response: rideErrorResponse(manageGroupError.message, 400) };
	}
	if (!canManageGroup) {
		return { ok: false, response: rideErrorResponse(UNAUTHORIZED_HOST_GROUP_MESSAGE, 403) };
	}

	return { ok: true, response: null };
}

/**
 * Build the `activity_events` insert or update payload for a ride mutation.
 *
 * @param {{
 *   mode: RideMutationMode,
 *   activity: Record<string, any>,
 *   userId: string,
 *   slug: string,
 *   nowIso: string,
 *   existing?: Record<string, any> | null,
 *   sponsorshipGroupId?: string | null
 * }} options
 * @param {{
 *   resolveUpdatedRideHostUserId?: typeof resolveUpdatedRideHostUserId
 * }} [dependencies]
 * @returns {Record<string, any>}
 */
export function buildRideActivityEventFields(
	{ mode, activity, userId, slug, nowIso, existing = null, sponsorshipGroupId = null },
	dependencies = {}
) {
	const validatedMode = assertRideMutationMode(mode);
	if (validatedMode === 'update' && (!existing || typeof existing !== 'object')) {
		throw new TypeError('existing ride record is required in update mode.');
	}

	const resolveUpdatedHostUserIdFn =
		dependencies.resolveUpdatedRideHostUserId ?? resolveUpdatedRideHostUserId;

	const isUpdate = validatedMode === 'update';
	const status = isUpdate ? activity.status || existing?.status : activity.status;
	const hostUserId = isUpdate
		? resolveUpdatedHostUserIdFn({
				existingHostUserId: existing?.host_user_id,
				editorUserId: userId,
				isHost: activity.is_host,
				sponsorshipGroupId
			})
		: activity.is_host
			? userId
			: null;
	const publishedAt =
		status === 'published' ? (isUpdate ? existing?.published_at || nowIso : nowIso) : null;

	const sharedFields = {
		host_user_id: hostUserId,
		host_group_id: activity.host_group_id,
		updated_at: nowIso,
		published_at: publishedAt,
		title: isUpdate ? activity.title || existing?.title : activity.title,
		slug,
		summary: activity.summary,
		description: activity.description,
		timezone: activity.timezone,
		starts_at: isUpdate ? activity.starts_at || existing?.starts_at : activity.starts_at,
		ends_at: isUpdate ? activity.ends_at || existing?.ends_at : activity.ends_at,
		status,
		start_location_name: isUpdate
			? activity.start_location_name || existing?.start_location_name
			: activity.start_location_name,
		start_location_address: activity.start_location_address,
		start_latitude: activity.start_latitude,
		start_longitude: activity.start_longitude,
		contact_email: activity.contact_email,
		contact_phone: activity.contact_phone
	};

	if (isUpdate) {
		return sharedFields;
	}

	return {
		activity_type: 'ride',
		created_by_user_id: userId,
		...sharedFields
	};
}

/**
 * Build an `activity_recurrence_rules` payload when recurrence is enabled, or `null` otherwise.
 *
 * @internal
 * @param {{
 *   activityEventId: string,
 *   recurrence: Record<string, any> | null | undefined,
 *   startsAt: string,
 *   cutoffStart?: string | null,
 *   timezone?: string | null,
 *   nowIso: string
 * }} options
 * @returns {Record<string, any> | null}
 */
export function buildRideRecurrenceRule({
	activityEventId,
	recurrence,
	startsAt,
	cutoffStart = null,
	timezone = undefined,
	nowIso
}) {
	if (!recurrence?.enabled) return null;

	const normalizedCutoffStart =
		cutoffStart && timezone ? toZonedIso(cutoffStart, timezone) : cutoffStart;
	const effectiveStartIso = String(normalizedCutoffStart || startsAt);
	const zonedStartsOn = timezone ? toEventDateKey(effectiveStartIso, timezone) : null;

	return {
		activity_event_id: activityEventId,
		updated_at: nowIso,
		frequency: recurrence.frequency,
		interval_count: recurrence.interval_count,
		by_weekdays: recurrence.by_weekdays,
		by_set_positions: recurrence.frequency === 'monthly' ? recurrence.by_set_positions : null,
		starts_on: zonedStartsOn || effectiveStartIso.slice(0, 10),
		until_on: recurrence.until_on
	};
}

/**
 * Insert, upsert, or delete `activity_recurrence_rules` according to mutation mode.
 *
 * @internal
 * @param {any} db
 * @param {{
 *   mode: RideMutationMode,
 *   activityEventId: string,
 *   recurrence: Record<string, any> | null | undefined,
 *   startsAt: string,
 *   cutoffStart?: string | null,
 *   timezone?: string | null,
 *   nowIso: string
 * }} options
 * @returns {Promise<
 *   | { ok: true, recurrenceRule: Record<string, any> | null, response: null }
 *   | { ok: false, recurrenceRule: null, response: Response }
 * >}
 */
export async function persistRideRecurrenceRule(
	db,
	{ mode, activityEventId, recurrence, startsAt, cutoffStart = null, timezone = undefined, nowIso }
) {
	const validatedMode = assertRideMutationMode(mode);
	const recurrenceRule = buildRideRecurrenceRule({
		activityEventId,
		recurrence,
		startsAt,
		cutoffStart,
		timezone,
		nowIso
	});

	if (validatedMode === 'create') {
		if (recurrenceRule) {
			const { error } = await db.from('activity_recurrence_rules').insert(recurrenceRule);
			if (error) {
				console.error('Unable to create recurrence rule', error);
				return { ok: false, recurrenceRule: null, response: rideErrorResponse(error.message, 400) };
			}
		}
		return { ok: true, recurrenceRule, response: null };
	}

	if (recurrenceRule) {
		const { error } = await db
			.from('activity_recurrence_rules')
			.upsert(recurrenceRule, { onConflict: 'activity_event_id' });
		if (error) {
			console.error('Unable to update recurrence rule', error);
			return { ok: false, recurrenceRule: null, response: rideErrorResponse(error.message, 400) };
		}
	} else {
		await db.from('activity_recurrence_rules').delete().eq('activity_event_id', activityEventId);
	}

	return { ok: true, recurrenceRule, response: null };
}

/**
 * Insert or replace `activity_recurrence_exclusions` according to mutation mode.
 *
 * @internal
 * @param {any} db
 * @param {{
 *   mode: RideMutationMode,
 *   activityEventId: string,
 *   userId: string,
 *   exclusions: Array<Record<string, any>>
 * }} options
 * @returns {Promise<{ ok: true, response: null } | { ok: false, response: Response }>}
 */
export async function persistRideExclusions(db, { mode, activityEventId, userId, exclusions }) {
	const validatedMode = assertRideMutationMode(mode);

	if (validatedMode === 'update') {
		await db
			.from('activity_recurrence_exclusions')
			.delete()
			.eq('activity_event_id', activityEventId);
	}

	if (exclusions.length) {
		const { error } = await db.from('activity_recurrence_exclusions').insert(
			exclusions.map((exclusion) => ({
				activity_event_id: activityEventId,
				created_by_user_id: userId,
				starts_on: exclusion.starts_on,
				ends_on: exclusion.ends_on,
				note: exclusion.note
			}))
		);
		if (error) {
			console.error(
				validatedMode === 'update'
					? 'Unable to update ride exclusions'
					: 'Unable to create ride exclusions',
				error
			);
			return { ok: false, response: rideErrorResponse(error.message, 400) };
		}
	}

	return { ok: true, response: null };
}

/**
 * Persist recurrence rules and exclusions in route-specific side-effect order:
 * - `'create'`: insert recurrence rule before inserting exclusions.
 * - `'update'`: replace exclusions before upserting/deleting recurrence rule.
 *
 * @internal
 * @param {any} db
 * @param {{
 *   mode: RideMutationMode,
 *   order?: RideMutationMode,
 *   activityEventId: string,
 *   userId: string,
 *   recurrence: Record<string, any> | null | undefined,
 *   exclusions: Array<Record<string, any>>,
 *   startsAt: string,
 *   cutoffStart?: string | null,
 *   timezone?: string | null,
 *   nowIso: string
 * }} options
 * @returns {Promise<
 *   | { ok: true, recurrenceRule: Record<string, any> | null, response: null }
 *   | { ok: false, recurrenceRule: null, response: Response }
 * >}
 */
export async function persistRideRecurrenceAndExclusions(
	db,
	{
		mode,
		order = mode,
		activityEventId,
		userId,
		recurrence,
		exclusions,
		startsAt,
		cutoffStart = null,
		timezone = undefined,
		nowIso
	}
) {
	const validatedMode = assertRideMutationMode(mode);
	const validatedOrder = assertRideMutationMode(order, 'order');

	if (validatedOrder === 'create') {
		const ruleResult = await persistRideRecurrenceRule(db, {
			mode: validatedMode,
			activityEventId,
			recurrence,
			startsAt,
			cutoffStart,
			timezone,
			nowIso
		});
		if (!ruleResult.ok) return ruleResult;

		const exclusionResult = await persistRideExclusions(db, {
			mode: validatedMode,
			activityEventId,
			userId,
			exclusions
		});
		if (!exclusionResult.ok) {
			return { ok: false, recurrenceRule: null, response: exclusionResult.response };
		}

		return ruleResult;
	}

	const exclusionResult = await persistRideExclusions(db, {
		mode: validatedMode,
		activityEventId,
		userId,
		exclusions
	});
	if (!exclusionResult.ok) {
		return { ok: false, recurrenceRule: null, response: exclusionResult.response };
	}

	return persistRideRecurrenceRule(db, {
		mode: validatedMode,
		activityEventId,
		recurrence,
		startsAt,
		cutoffStart,
		timezone,
		nowIso
	});
}

/**
 * Upsert ride relations, build the occurrence schedule, sync occurrences, and
 * refresh `next_occurrence_start` / `next_occurrence_end`.
 *
 * @internal
 * @param {any} db
 * @param {{
 *   activityEventId: string,
 *   payload: Record<string, any>,
 *   scheduleActivity: Record<string, any>,
 *   recurrenceRule: Record<string, any> | null,
 *   hostIds?: any[],
 *   cutoffStart?: string | null,
 *   timezone?: string | null
 * }} options
 * @param {{
 *   upsertActivityRelations?: typeof upsertActivityRelations,
 *   buildOccurrenceSchedule?: typeof buildOccurrenceSchedule,
 *   syncActivityOccurrences?: (
 *     supabase: any,
 *     activityEventId: any,
 *     schedule: any,
 *     options?: { cutoffStart?: string | null, timezone?: string | null }
 *   ) => Promise<any>,
 *   refreshActivityNextOccurrence?: typeof refreshActivityNextOccurrence
 * }} [dependencies]
 * @returns {Promise<void>}
 */
export async function syncRideRelationsAndSchedule(
	db,
	{ activityEventId, payload, scheduleActivity, recurrenceRule, hostIds, cutoffStart, timezone },
	dependencies = {}
) {
	const upsertActivityRelationsFn = dependencies.upsertActivityRelations ?? upsertActivityRelations;
	const buildOccurrenceScheduleFn = dependencies.buildOccurrenceSchedule ?? buildOccurrenceSchedule;
	const syncActivityOccurrencesFn =
		dependencies.syncActivityOccurrences ??
		/** @type {(supabase: any, activityEventId: any, schedule: any, options?: { cutoffStart?: string | null, timezone?: string | null }) => Promise<any>} */ (
			syncActivityOccurrences
		);
	const refreshActivityNextOccurrenceFn =
		dependencies.refreshActivityNextOccurrence ?? refreshActivityNextOccurrence;

	await upsertActivityRelationsFn(db, activityEventId, {
		difficultyLevelIds: payload.difficultyLevelIds,
		ridingDisciplineIds: payload.ridingDisciplineIds,
		emailTemplates: payload.emailTemplates,
		...(hostIds !== undefined ? { hostIds } : {})
	});

	const schedule = buildOccurrenceScheduleFn(scheduleActivity, recurrenceRule, payload.exclusions);
	const resolvedTimezone = timezone ?? scheduleActivity?.timezone ?? payload?.activity?.timezone;
	if (cutoffStart !== undefined || resolvedTimezone !== undefined) {
		await syncActivityOccurrencesFn(db, activityEventId, schedule, {
			...(cutoffStart !== undefined ? { cutoffStart } : {}),
			...(resolvedTimezone !== undefined ? { timezone: resolvedTimezone } : {})
		});
	} else {
		await syncActivityOccurrencesFn(db, activityEventId, schedule);
	}
	await refreshActivityNextOccurrenceFn(db, activityEventId);
}

/**
 * Create/update a sponsorship request for a saved ride or cancel pending
 * sponsorship requests when switching to an organization or cancelling inline.
 *
 * @internal
 * @param {{
 *   supabase: any,
 *   serviceSupabase?: any,
 *   user: any,
 *   activityEventId: string,
 *   sponsorshipGroupId?: string | null,
 *   sponsorshipMessage?: string,
 *   hostGroupId?: string | null,
 *   cancelPendingSponsorship?: boolean,
 *   isUnhosted?: boolean,
 *   allowCancelPending?: boolean,
 *   includeSponsorshipWarning?: boolean,
 *   warningLabel?: string,
 *   fetchImpl?: any
 * }} options
 * @param {{
 *   createOrUpdateEventSponsorshipRequest?: typeof createOrUpdateEventSponsorshipRequest,
 *   cancelPendingSponsorshipRequestsForEvent?: (
 *     options?: {
 *       serviceSupabase?: any,
 *       activityEventId?: string | null,
 *       volunteerEventId?: string | null
 *     }
 *   ) => Promise<{ ok?: boolean, error?: string } | void>
 * }} [dependencies]
 * @returns {Promise<{ sponsorshipRequest: any, sponsorshipWarning: string }>}
 */
export async function dispatchRideSponsorship(
	{
		supabase,
		serviceSupabase = null,
		user,
		activityEventId,
		sponsorshipGroupId = null,
		sponsorshipMessage = '',
		hostGroupId = null,
		cancelPendingSponsorship = false,
		isUnhosted = false,
		allowCancelPending = false,
		includeSponsorshipWarning = false,
		warningLabel = 'Ride saved, but sponsorship request returned error:',
		fetchImpl
	},
	dependencies = {}
) {
	const createOrUpdateSponsorshipFn =
		dependencies.createOrUpdateEventSponsorshipRequest ?? createOrUpdateEventSponsorshipRequest;
	const cancelPendingSponsorshipsFn =
		dependencies.cancelPendingSponsorshipRequestsForEvent ??
		cancelPendingSponsorshipRequestsForEvent;

	let sponsorshipRequest = null;
	let sponsorshipWarning = '';

	if (sponsorshipGroupId) {
		if (!serviceSupabase) {
			if (includeSponsorshipWarning) {
				sponsorshipWarning = 'Sponsorship requests are temporarily unavailable.';
			}
		} else {
			const sponsorshipResult = await createOrUpdateSponsorshipFn({
				supabase,
				serviceSupabase,
				user,
				eventType: 'ride',
				eventId: activityEventId,
				groupId: sponsorshipGroupId,
				message: sponsorshipMessage,
				fetchImpl
			});
			if (sponsorshipResult.ok) {
				sponsorshipRequest = sponsorshipResult.data;
			} else {
				console.warn(warningLabel, sponsorshipResult);
				if (includeSponsorshipWarning) {
					sponsorshipWarning =
						sponsorshipResult.error || 'Unable to send sponsorship request right now.';
				}
			}
		}
	} else if (allowCancelPending && (hostGroupId || cancelPendingSponsorship || isUnhosted)) {
		if (!serviceSupabase) {
			if (cancelPendingSponsorship && includeSponsorshipWarning) {
				sponsorshipWarning = 'Sponsorship cancellation is temporarily unavailable.';
			}
		} else {
			const cancelResult = await cancelPendingSponsorshipsFn({
				serviceSupabase,
				activityEventId
			});
			if (
				(cancelPendingSponsorship || isUnhosted) &&
				cancelResult?.ok === false &&
				includeSponsorshipWarning
			) {
				sponsorshipWarning =
					cancelResult.error || 'Unable to cancel pending sponsorship request right now.';
			}
		}
	}

	return {
		sponsorshipRequest,
		sponsorshipWarning
	};
}

/**
 * Reload the saved ride by slug (including templates and private RSVPs) and
 * format the JSON HTTP response.
 *
 * @internal
 * @param {{
 *   supabase: any,
 *   slug: string,
 *   rsvpViewerId?: string | null,
 *   sponsorshipRequest?: any,
 *   sponsorshipWarning?: string,
 *   includeSponsorshipWarning?: boolean,
 *   status?: number
 * }} options
 * @param {{
 *   loadRideBySlug?: typeof loadRideBySlug
 * }} [dependencies]
 * @returns {Promise<Response>}
 */
export async function loadSavedRideResponse(
	{
		supabase,
		slug,
		rsvpViewerId = undefined,
		sponsorshipRequest = null,
		sponsorshipWarning = '',
		includeSponsorshipWarning = false,
		status = 200
	},
	dependencies = {}
) {
	const loadRideBySlugFn = dependencies.loadRideBySlug ?? loadRideBySlug;
	const ride = await loadRideBySlugFn(supabase, slug, {
		includeTemplates: true,
		includePrivateRsvps: true,
		...(rsvpViewerId !== undefined ? { rsvpViewerId } : {})
	});

	return json(
		{
			data: ride,
			sponsorshipRequest,
			...(includeSponsorshipWarning && sponsorshipWarning ? { sponsorshipWarning } : {})
		},
		{ status }
	);
}

/**
 * Execute the shared post-`ride_details` persistence, schedule sync, sponsorship
 * dispatch, and `loadRideBySlug` response stages for `POST` and `PUT`.
 *
 * @param {{
 *   mode: RideMutationMode,
 *   order?: RideMutationMode,
 *   writeClient: any,
 *   supabase: any,
 *   serviceSupabase?: any,
 *   user: any,
 *   activityEventId: string,
 *   slug: string,
 *   nowIso: string,
 *   prepared: {
 *     payload: Record<string, any>,
 *     sponsorshipGroupId: string | null,
 *     sponsorshipMessage: string,
 *     cancelPendingSponsorship: boolean
 *   },
 *   scheduleActivity: Record<string, any>,
 *   cutoffStart?: string | null,
 *   hostIds?: any[],
 *   includeSponsorshipWarning?: boolean,
 *   allowCancelPending?: boolean,
 *   warningLabel?: string,
 *   status?: number,
 *   fetchImpl?: any
 * }} options
 * @param {{
 *   upsertActivityRelations?: typeof upsertActivityRelations,
 *   buildOccurrenceSchedule?: typeof buildOccurrenceSchedule,
 *   syncActivityOccurrences?: (
 *     supabase: any,
 *     activityEventId: any,
 *     schedule: any,
 *     options?: { cutoffStart?: string | null, timezone?: string | null }
 *   ) => Promise<any>,
 *   refreshActivityNextOccurrence?: typeof refreshActivityNextOccurrence,
 *   createOrUpdateEventSponsorshipRequest?: typeof createOrUpdateEventSponsorshipRequest,
 *   cancelPendingSponsorshipRequestsForEvent?: (
 *     options?: {
 *       serviceSupabase?: any,
 *       activityEventId?: string | null,
 *       volunteerEventId?: string | null
 *     }
 *   ) => Promise<{ ok?: boolean, error?: string } | void>,
 *   loadRideBySlug?: typeof loadRideBySlug
 * }} [dependencies]
 * @returns {Promise<Response>}
 */
export async function finalizeRideMutation(
	{
		mode,
		order = mode,
		writeClient,
		supabase,
		serviceSupabase = null,
		user,
		activityEventId,
		slug,
		nowIso,
		prepared,
		scheduleActivity,
		cutoffStart,
		hostIds,
		includeSponsorshipWarning,
		allowCancelPending,
		warningLabel,
		status,
		fetchImpl
	},
	dependencies = {}
) {
	const validatedMode = assertRideMutationMode(mode);
	const isUpdate = validatedMode === 'update';
	const { payload, sponsorshipGroupId, sponsorshipMessage, cancelPendingSponsorship } = prepared;
	const timezone = scheduleActivity?.timezone ?? payload?.activity?.timezone;
	const resolvedCutoffStart =
		cutoffStart === undefined
			? undefined
			: cutoffStart
				? timezone
					? toZonedIso(cutoffStart, timezone)
					: cutoffStart
				: null;

	const resolvedIncludeWarning = includeSponsorshipWarning ?? true;
	const resolvedAllowCancelPending = allowCancelPending ?? isUpdate;
	const resolvedStatus = status ?? (isUpdate ? 200 : 201);
	const resolvedWarningLabel =
		warningLabel ??
		(isUpdate
			? 'Ride updated, but sponsorship request returned error:'
			: 'Ride created, but sponsorship request returned error:');

	const persistenceResult = await persistRideRecurrenceAndExclusions(writeClient, {
		mode: validatedMode,
		order,
		activityEventId,
		userId: user.id,
		recurrence: payload.recurrence,
		exclusions: payload.exclusions,
		startsAt: scheduleActivity.starts_at,
		cutoffStart: resolvedCutoffStart ?? null,
		timezone,
		nowIso
	});
	if (!persistenceResult.ok) {
		return persistenceResult.response;
	}

	await syncRideRelationsAndSchedule(
		writeClient,
		{
			activityEventId,
			payload,
			scheduleActivity,
			recurrenceRule: persistenceResult.recurrenceRule,
			hostIds,
			cutoffStart: persistenceResult.recurrenceRule ? resolvedCutoffStart : null,
			timezone
		},
		dependencies
	);

	const isSavedUnhosted =
		isUpdate &&
		!sponsorshipGroupId &&
		!payload.activity.host_group_id &&
		scheduleActivity?.host_user_id === null;

	const { sponsorshipRequest, sponsorshipWarning } = await dispatchRideSponsorship(
		{
			supabase,
			serviceSupabase,
			user,
			activityEventId,
			sponsorshipGroupId,
			sponsorshipMessage,
			hostGroupId: payload.activity.host_group_id,
			cancelPendingSponsorship,
			isUnhosted: isSavedUnhosted,
			allowCancelPending: resolvedAllowCancelPending,
			includeSponsorshipWarning: resolvedIncludeWarning,
			warningLabel: resolvedWarningLabel,
			fetchImpl
		},
		dependencies
	);

	return loadSavedRideResponse(
		{
			supabase,
			slug,
			rsvpViewerId: user?.id,
			sponsorshipRequest,
			sponsorshipWarning,
			includeSponsorshipWarning: resolvedIncludeWarning,
			status: resolvedStatus
		},
		dependencies
	);
}

/**
 * Determine whether a database/PostgREST error indicates the additive
 * `ride_details.image_alt_by_url` column has not yet been applied in production.
 *
 * Strictly scoped to `42703` (PostgreSQL undefined_column) and `PGRST204`
 * (PostgREST schema cache missing column) referencing `image_alt_by_url`.
 *
 * @param {any} error
 * @returns {boolean}
 */
export function isMissingImageAltByUrlColumnError(error) {
	if (!error) return false;
	const code = String(error?.code || '')
		.trim()
		.toUpperCase();
	if (code !== '42703' && code !== 'PGRST204') return false;
	const text = [error?.message, error?.details, error?.hint]
		.filter((part) => typeof part === 'string' && part.trim())
		.join(' ')
		.toLowerCase();
	return text.includes('image_alt_by_url');
}

/**
 * Insert or update a `ride_details` row with a single deploy-skew fallback retry
 * stripping `image_alt_by_url` if the additive migration has not yet been pushed.
 *
 * @param {{
 *   writeClient: any,
 *   mode: RideMutationMode,
 *   activityEventId: string,
 *   rideFields: Record<string, any>,
 *   nowIso: string
 * }} options
 * @returns {Promise<{ error: any, retriedWithoutImageAlt: boolean }>}
 */
export async function writeRideDetails({ writeClient, mode, activityEventId, rideFields, nowIso }) {
	const validatedMode = assertRideMutationMode(mode);
	assertNonEmptyString(String(activityEventId ?? ''), 'activityEventId');
	const fields = rideFields && typeof rideFields === 'object' ? rideFields : {};

	/**
	 * @param {Record<string, any>} payloadFields
	 */
	const executeWrite = async (payloadFields) => {
		if (validatedMode === 'create') {
			return writeClient.from('ride_details').insert({
				activity_event_id: activityEventId,
				updated_at: nowIso,
				...payloadFields
			});
		}
		return writeClient
			.from('ride_details')
			.update({
				...payloadFields,
				updated_at: nowIso
			})
			.eq('activity_event_id', activityEventId);
	};

	const { error } = await executeWrite(fields);
	if (error && 'image_alt_by_url' in fields && isMissingImageAltByUrlColumnError(error)) {
		const { image_alt_by_url: _omittedAltMap, ...fallbackFields } = fields;
		void _omittedAltMap;
		const { error: retryError } = await executeWrite(fallbackFields);
		return { error: retryError ?? null, retriedWithoutImageAlt: true };
	}

	return { error: error ?? null, retriedWithoutImageAlt: false };
}
