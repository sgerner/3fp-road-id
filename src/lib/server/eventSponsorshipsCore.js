import { getGroupClaimStatus } from '#lib/server/groupClaimStatus.js';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots.js';

const VALID_EVENT_TYPES = new Set(['ride', 'volunteer']);
const MAX_MESSAGE_LENGTH = 1000;
const SPONSORSHIP_SCHEMA_UNAVAILABLE_ERROR =
	'Event sponsorship requests are temporarily unavailable while database updates finish applying.';

/** @param {unknown} value */
function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/** @param {any} error */
export function isMissingSponsorshipSchemaError(error) {
	if (!error) return false;
	const code = safeTrim(error.code).toUpperCase();
	if (code === '42P01' || code === 'PGRST205') return true;
	const combined = `${safeTrim(error.message)} ${safeTrim(error.details)} ${safeTrim(error.hint)}`;
	return (
		/event_sponsorship_requests/i.test(combined) &&
		/(does not exist|schema cache|could not find)/i.test(combined)
	);
}

function sponsorshipSchemaUnavailableResponse() {
	return {
		ok: false,
		status: 503,
		code: 'SPONSORSHIP_SCHEMA_UNAVAILABLE',
		error: SPONSORSHIP_SCHEMA_UNAVAILABLE_ERROR
	};
}

/**
 * Reserve 4xx client status codes for known validation, permission, or conflict
 * errors while preserving retryable 5xx semantics for server and transport failures.
 *
 * @param {any} error
 * @param {{
 *   validationStatus?: number,
 *   conflictStatus?: number,
 *   constraintAsConflict?: boolean,
 *   responseStatus?: number | null
 * }} [options]
 */
function resolveSponsorshipErrorStatus(
	error,
	{
		validationStatus = 400,
		conflictStatus = 409,
		constraintAsConflict = false,
		responseStatus = null
	} = {}
) {
	const code = safeTrim(error?.code).toUpperCase();
	const causeCode = safeTrim(error?.cause?.code).toUpperCase();
	const name = safeTrim(error?.name);
	const rawStatus = error?.status ?? error?.statusCode ?? responseStatus;
	const explicitStatus =
		rawStatus === null || rawStatus === undefined || rawStatus === '' ? NaN : Number(rawStatus);
	const hasHttpStatus =
		Number.isInteger(explicitStatus) && explicitStatus >= 100 && explicitStatus <= 599;

	if (code === '42501' || code === 'PGRST301' || code === 'PGRST302' || code === 'PGRST303') {
		return 403;
	}
	if (code === '23505' || code === '40001' || code === 'PGRST116' || code === '409') {
		return conflictStatus;
	}
	if (code.startsWith('23')) {
		return constraintAsConflict ? conflictStatus : validationStatus;
	}
	if (code.startsWith('22') || /^PGRST1\d\d$/.test(code) || code === '400' || code === '422') {
		return validationStatus;
	}
	if (code === '404') {
		return 404;
	}

	const isPostgrestTransportStatus = responseStatus === 0 || error?.status === 0;
	const isTransientDbCode =
		/^(08|53|57)/.test(code) || code === '55P03' || code === '40P01' || /^PGRST00[0-3]$/.test(code);
	const networkCode = code || causeCode;
	const isTransportCode =
		/^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENET|EHOST|UND_ERR_|ABORT_ERR|ERR_NETWORK)/.test(
			networkCode
		);
	const isTransportErrorType =
		error instanceof TypeError || /^(AbortError|TimeoutError|FetchError|NetworkError)$/i.test(name);
	const combinedSignal = `${name} ${code} ${causeCode} ${safeTrim(error?.message)} ${safeTrim(error?.details)} ${safeTrim(error?.hint)}`;
	const hasTransportSignal =
		/\b(fetch failed|network\s*error|econnreset|econnrefused|econnabort|etimedout|enotfound|eai_again|socket hang up|timed out|timeout|aborted|temporarily unavailable|service unavailable)\b/i.test(
			combinedSignal
		);

	if (
		!code &&
		!isPostgrestTransportStatus &&
		!isTransportCode &&
		!isTransportErrorType &&
		!hasTransportSignal &&
		hasHttpStatus &&
		explicitStatus >= 400 &&
		explicitStatus < 500
	) {
		if (explicitStatus === 401 || explicitStatus === 403 || explicitStatus === 404) {
			return explicitStatus;
		}
		if (explicitStatus === 409) {
			return conflictStatus;
		}
		if (explicitStatus === 400 || explicitStatus === 422) {
			return validationStatus;
		}
	}

	if (
		explicitStatus === 503 ||
		isPostgrestTransportStatus ||
		isTransientDbCode ||
		isTransportCode ||
		isTransportErrorType ||
		hasTransportSignal
	) {
		return 503;
	}
	if (hasHttpStatus && explicitStatus >= 500) {
		return explicitStatus;
	}
	if (/^5\d\d$/.test(code)) {
		return Number.parseInt(code, 10);
	}
	if (/\bbad gateway\b/i.test(combinedSignal)) {
		return 502;
	}
	if (/\bgateway timeout\b/i.test(combinedSignal)) {
		return 504;
	}
	return 500;
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   normalizedType: string,
 *   normalizedEventId: string,
 *   targetEvent: Record<string, any>,
 *   userId: string,
 *   nowIso: string
 * }} options
 */
async function clearEventHostGroupForSponsorship({
	serviceSupabase,
	normalizedType,
	normalizedEventId,
	targetEvent,
	userId,
	nowIso
}) {
	if (targetEvent.host_group_id === null) {
		return { ok: true, status: 200, error: '' };
	}
	const tableName = normalizedType === 'ride' ? 'activity_events' : 'volunteer_events';
	const nextHostUserId = targetEvent.host_user_id || userId;
	try {
		const { error: resetHostGroupError, status: resetStatus } = await serviceSupabase
			.from(tableName)
			.update({
				host_group_id: null,
				host_user_id: nextHostUserId,
				updated_at: nowIso
			})
			.eq('id', normalizedEventId);
		if (resetHostGroupError) {
			console.error(
				'Unable to switch event to personal hosting for sponsorship',
				resetHostGroupError
			);
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(resetHostGroupError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: resetStatus
				}),
				error: 'Unable to update event hosting state.'
			};
		}
		targetEvent.host_group_id = null;
		targetEvent.host_user_id = nextHostUserId;
		return { ok: true, status: 200, error: '' };
	} catch (error) {
		console.error('Unable to switch event to personal hosting for sponsorship', error);
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to update event hosting state.'
		};
	}
}

/**
 * @param {any} serviceSupabase
 * @param {string | null} createdId
 * @param {Record<string, any> | null} supersededPending
 * @param {string} nowIso
 */
async function rollbackSponsorshipRequestMutation(
	serviceSupabase,
	createdId,
	supersededPending,
	nowIso
) {
	if (createdId) {
		try {
			const table = serviceSupabase.from('event_sponsorship_requests');
			if (typeof table.delete === 'function') {
				const { error } = await table.delete().eq('id', createdId);
				if (error) {
					await serviceSupabase
						.from('event_sponsorship_requests')
						.update({ status: 'cancelled', updated_at: nowIso })
						.eq('id', createdId);
				}
			} else {
				await serviceSupabase
					.from('event_sponsorship_requests')
					.update({ status: 'cancelled', updated_at: nowIso })
					.eq('id', createdId);
			}
		} catch (rollbackError) {
			console.error(
				'Unable to roll back sponsorship request after host group update failure',
				rollbackError
			);
		}
	}
	if (supersededPending?.id) {
		try {
			await serviceSupabase
				.from('event_sponsorship_requests')
				.update({
					status: 'pending',
					updated_at: supersededPending.updated_at ?? nowIso
				})
				.eq('id', supersededPending.id);
		} catch (restoreError) {
			console.error('Unable to restore superseded sponsorship request after failure', restoreError);
		}
	}
}

/**
 * @param {{ error: any, responseStatus: number | null }} lookupResult
 * @param {{
 *   logLabel: string,
 *   notFoundError: string,
 *   forbiddenError: string,
 *   serverError: string
 * }} messages
 */
function mapLookupFailureResponse(
	lookupResult,
	{ logLabel, notFoundError, forbiddenError, serverError }
) {
	const { error, responseStatus } = lookupResult;
	if (isMissingSponsorshipSchemaError(error)) {
		console.error(logLabel, error);
		return sponsorshipSchemaUnavailableResponse();
	}
	const status = resolveSponsorshipErrorStatus(error, {
		validationStatus: 404,
		conflictStatus: 409,
		responseStatus
	});
	if (status >= 500) {
		console.error(logLabel, error);
		return {
			ok: false,
			status,
			error: serverError
		};
	}
	if (status === 403) {
		return {
			ok: false,
			status: 403,
			error: forbiddenError
		};
	}
	return {
		ok: false,
		status,
		error: notFoundError
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   eventType: string,
 *   eventId: string,
 *   groupId: string,
 *   nowIso: string
 * }} options
 */
async function attachApprovedHostGroupToEvent({
	serviceSupabase,
	eventType,
	eventId,
	groupId,
	nowIso
}) {
	const tableName = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
	try {
		const eqQuery = serviceSupabase
			.from(tableName)
			.update({
				host_group_id: groupId,
				updated_at: nowIso
			})
			.eq('id', eventId);

		if (typeof eqQuery?.select === 'function') {
			const selectedQuery = eqQuery.select('id');
			if (typeof selectedQuery?.maybeSingle === 'function') {
				const {
					data: linkedRow,
					error: linkError,
					status: linkStatus
				} = await selectedQuery.maybeSingle();
				if (linkError) {
					console.error('Unable to attach approved host organization to event', linkError);
					if (isMissingSponsorshipSchemaError(linkError)) {
						return sponsorshipSchemaUnavailableResponse();
					}
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(linkError, {
							validationStatus: 400,
							conflictStatus: 409,
							responseStatus: linkStatus
						}),
						error: 'Unable to attach organization to event. Please try again.'
					};
				}
				if (!linkedRow) {
					return {
						ok: false,
						status: 404,
						error: 'The requested event is no longer available.'
					};
				}
				return { ok: true, status: 200, error: '' };
			}
		}

		const { error: linkError, status: linkStatus } = await eqQuery;
		if (linkError) {
			console.error('Unable to attach approved host organization to event', linkError);
			if (isMissingSponsorshipSchemaError(linkError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(linkError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: linkStatus
				}),
				error: 'Unable to attach organization to event. Please try again.'
			};
		}
		return { ok: true, status: 200, error: '' };
	} catch (error) {
		console.error('Unable to attach approved host organization to event', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to attach organization to event. Please try again.'
		};
	}
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   eventType: string,
 *   eventId: string,
 *   groupId: string,
 *   previousHostGroupId: string | null,
 *   nowIso: string
 * }} options
 */
async function rollbackApprovedEventHostGroup({
	serviceSupabase,
	eventType,
	eventId,
	groupId,
	previousHostGroupId,
	nowIso
}) {
	const tableName = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
	try {
		let rollbackQuery = serviceSupabase
			.from(tableName)
			.update({
				host_group_id: previousHostGroupId,
				updated_at: nowIso
			})
			.eq('id', eventId);
		if (typeof rollbackQuery?.eq === 'function') {
			rollbackQuery = rollbackQuery.eq('host_group_id', groupId);
		}
		const { error: rollbackError } = await rollbackQuery;
		if (rollbackError) {
			console.error(
				'Unable to roll back event host organization after sponsorship review failure',
				rollbackError
			);
		}
	} catch (rollbackError) {
		console.error(
			'Unable to roll back event host organization after sponsorship review failure',
			rollbackError
		);
	}
}

/**
 * @param {any} serviceSupabase
 * @param {string} selectCols
 * @param {string} filterCol
 * @param {string} filterVal
 */
async function loadGroupByFilter(serviceSupabase, selectCols, filterCol, filterVal) {
	try {
		const { data, error, status } = await serviceSupabase
			.from('groups')
			.select(selectCols)
			.eq(filterCol, filterVal)
			.maybeSingle();
		if (error) {
			return { group: null, error, responseStatus: status ?? null };
		}
		return { group: data ?? null, error: null, responseStatus: status ?? 200 };
	} catch (error) {
		return { group: null, error, responseStatus: null };
	}
}

/** @param {unknown} value */
function escapeHtml(value) {
	return safeTrim(value)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

/**
 * @param {string | null | undefined} isoValue
 * @param {string} [timezone]
 */
function formatEventDateLabel(isoValue, timezone = 'UTC') {
	if (!isoValue) return 'Date TBD';
	const parsed = new Date(isoValue);
	if (Number.isNaN(parsed.getTime())) return 'Date TBD';
	try {
		return new Intl.DateTimeFormat('en-US', {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
			timeZone: timezone || 'UTC'
		}).format(parsed);
	} catch {
		return parsed.toISOString();
	}
}

/**
 * Determine whether a ride update needs to authorize a new host_group_id.
 * Preserves unchanged host_group_id when invited co-hosts edit other ride details.
 *
 * @param {string | null | undefined} existingHostGroupId
 * @param {string | null | undefined} nextHostGroupId
 */
export function shouldAuthorizeRideHostGroupChange(existingHostGroupId, nextHostGroupId) {
	const next = safeTrim(nextHostGroupId);
	if (!next) return false;
	return next !== safeTrim(existingHostGroupId);
}

/**
 * Resolve the updated host_user_id on ride edits without clobbering the primary
 * host when an invited co-host saves changes.
 *
 * @param {{
 *   existingHostUserId?: string | null,
 *   editorUserId?: string | null,
 *   isHost?: boolean,
 *   sponsorshipGroupId?: string | null
 * }} [options]
 */
export function resolveUpdatedRideHostUserId({
	existingHostUserId = null,
	editorUserId = null,
	isHost = false,
	sponsorshipGroupId = null
} = {}) {
	const existing = safeTrim(existingHostUserId) || null;
	const editor = safeTrim(editorUserId) || null;
	if (safeTrim(sponsorshipGroupId)) {
		return existing || editor;
	}
	if (isHost) {
		return existing || editor;
	}
	if (existing && existing !== editor) {
		return existing;
	}
	return null;
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {string | null | undefined} groupId
 */
async function resolveGroupManagementAccess(supabase, serviceSupabase, userId, groupId) {
	if (!userId || !groupId) {
		return { allowed: false, error: null, responseStatus: null };
	}
	const db = serviceSupabase || supabase;
	if (!db) {
		return { allowed: false, error: null, responseStatus: null };
	}

	try {
		const [memberRes, profileRes] = await Promise.all([
			db
				.from('group_members')
				.select('role')
				.eq('group_id', groupId)
				.eq('user_id', userId)
				.in('role', ['owner', 'admin']),
			db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
		]);

		if (profileRes?.data?.admin === true) {
			return { allowed: true, error: null, responseStatus: null };
		}
		if (Array.isArray(memberRes?.data) && memberRes.data.length > 0) {
			return { allowed: true, error: null, responseStatus: null };
		}

		const queryError = memberRes?.error || profileRes?.error || null;
		const queryStatus = memberRes?.error ? memberRes?.status : profileRes?.status;
		if (queryError) {
			return { allowed: false, error: queryError, responseStatus: queryStatus ?? null };
		}

		return { allowed: false, error: null, responseStatus: null };
	} catch (error) {
		return { allowed: false, error, responseStatus: null };
	}
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {string | null | undefined} groupId
 */
export async function canUserManageGroupCore(supabase, serviceSupabase, userId, groupId) {
	const result = await resolveGroupManagementAccess(supabase, serviceSupabase, userId, groupId);
	return result.allowed;
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {Record<string, any> | null | undefined} eventRecord
 */
export async function canUserManageVolunteerEventCore(
	supabase,
	serviceSupabase,
	userId,
	eventRecord
) {
	if (!userId || !eventRecord?.id) return false;
	if (
		String(eventRecord.host_user_id || '') === String(userId) ||
		String(eventRecord.created_by_user_id || '') === String(userId)
	) {
		return true;
	}

	if (supabase?.rpc) {
		const { data, error } = await supabase.rpc('can_manage_volunteer_event', {
			target_event_id: eventRecord.id
		});
		if (!error && typeof data === 'boolean') {
			return data;
		}
	}

	const db = serviceSupabase || supabase;
	if (!db) return false;

	const [{ data: cohostRow }, canManageHostGroup, { data: profile }] = await Promise.all([
		db
			.from('volunteer_event_hosts')
			.select('user_id')
			.eq('event_id', eventRecord.id)
			.eq('user_id', userId)
			.maybeSingle(),
		eventRecord.host_group_id
			? canUserManageGroupCore(supabase, serviceSupabase, userId, eventRecord.host_group_id)
			: Promise.resolve(false),
		db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
	]);

	return Boolean(cohostRow?.user_id || canManageHostGroup || profile?.admin === true);
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {Record<string, any> | null | undefined} eventRecord
 */
async function defaultCanManageRide(supabase, serviceSupabase, userId, eventRecord) {
	if (!userId || !eventRecord?.id) return false;
	if (
		String(eventRecord.host_user_id || '') === String(userId) ||
		String(eventRecord.created_by_user_id || '') === String(userId)
	) {
		return true;
	}
	if (supabase?.rpc) {
		const { data, error } = await supabase.rpc('can_manage_activity', {
			target_activity_event_id: eventRecord.id
		});
		if (!error && typeof data === 'boolean') return data;
	}
	const db = serviceSupabase || supabase;
	if (!db) return false;
	const { data: hostRow } = await db
		.from('activity_hosts')
		.select('user_id')
		.eq('activity_event_id', eventRecord.id)
		.eq('user_id', userId)
		.maybeSingle();
	if (hostRow?.user_id) return true;
	if (eventRecord.host_group_id) {
		return canUserManageGroupCore(supabase, serviceSupabase, userId, eventRecord.host_group_id);
	}
	return false;
}

/**
 * @param {any} serviceSupabase
 * @param {string} eventType
 * @param {string} eventId
 */
async function loadTargetEventResult(serviceSupabase, eventType, eventId) {
	try {
		if (eventType === 'ride') {
			const { data, error, status } = await serviceSupabase
				.from('activity_events')
				.select(
					'id, activity_type, title, slug, status, starts_at, ends_at, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				)
				.eq('id', eventId)
				.eq('activity_type', 'ride')
				.maybeSingle();
			if (error) {
				return { event: null, error, responseStatus: status ?? null };
			}
			return {
				event: data
					? {
							...data,
							eventType: 'ride',
							startsAt: data.starts_at,
							endsAt: data.ends_at,
							publicPath: data.slug ? `/ride/${encodeURIComponent(data.slug)}` : '/ride'
						}
					: null,
				error: null,
				responseStatus: status ?? 200
			};
		}

		const { data, error, status } = await serviceSupabase
			.from('volunteer_events')
			.select(
				'id, title, slug, status, event_start, event_end, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
			)
			.eq('id', eventId)
			.maybeSingle();
		if (error) {
			return { event: null, error, responseStatus: status ?? null };
		}
		return {
			event: data
				? {
						...data,
						eventType: 'volunteer',
						startsAt: data.event_start,
						endsAt: data.event_end,
						publicPath: data.slug ? `/volunteer/${encodeURIComponent(data.slug)}` : '/volunteer'
					}
				: null,
			error: null,
			responseStatus: status ?? 200
		};
	} catch (error) {
		return { event: null, error, responseStatus: null };
	}
}

/**
 * @param {any} serviceSupabase
 * @param {Record<string, any> | null | undefined} group
 */
async function resolveGroupManagerEmails(serviceSupabase, group) {
	const emails = new Set();
	const { data: members } = await serviceSupabase
		.from('group_members')
		.select('user_id')
		.eq('group_id', group?.id)
		.eq('role', 'owner');

	const userIds = Array.from(
		new Set((members ?? []).map((/** @type {any} */ row) => row?.user_id).filter(Boolean))
	);

	if (userIds.length > 0) {
		const { data: profiles } = await serviceSupabase
			.from('profiles')
			.select('email')
			.in('user_id', userIds);
		for (const profile of profiles ?? []) {
			const email = safeTrim(profile?.email).toLowerCase();
			if (email && email.includes('@')) {
				emails.add(email);
			}
		}
	}

	if (emails.size === 0) {
		const fallbackEmail = safeTrim(group?.public_contact_email).toLowerCase();
		if (fallbackEmail && fallbackEmail.includes('@')) {
			emails.add(fallbackEmail);
		}
	}

	return Array.from(emails);
}

/**
 * @param {Record<string, any> | null | undefined} row
 * @param {{ group?: Record<string, any> | null, event?: Record<string, any> | null, requesterName?: string }} [context]
 */
function hydrateRequestSummary(row, { group = null, event = null, requesterName = '' } = {}) {
	if (!row) return null;
	const eventType = row.activity_event_id ? 'ride' : 'volunteer';
	return {
		id: row.id,
		groupId: row.group_id,
		groupName: group?.name ?? '',
		groupSlug: group?.slug ?? '',
		requesterUserId: row.requester_user_id,
		requesterName: requesterName || 'Community organizer',
		eventType,
		eventId: row.activity_event_id || row.volunteer_event_id,
		activityEventId: row.activity_event_id ?? null,
		volunteerEventId: row.volunteer_event_id ?? null,
		eventTitle: event?.title ?? 'Untitled event',
		eventSlug: event?.slug ?? '',
		eventStatus: event?.status ?? 'draft',
		eventStartsAt: event?.startsAt ?? event?.starts_at ?? event?.event_start ?? null,
		eventTimezone: event?.timezone ?? 'UTC',
		eventPublicPath:
			event?.publicPath ??
			(event?.slug
				? eventType === 'ride'
					? `/ride/${encodeURIComponent(event.slug)}`
					: `/volunteer/${encodeURIComponent(event.slug)}`
				: ''),
		message: row.message ?? '',
		status: row.status,
		decisionNote: row.decision_note ?? '',
		reviewedAt: row.reviewed_at ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   activityEventId?: string | null,
 *   volunteerEventId?: string | null
 * }} [options]
 */
export async function loadActiveEventSponsorshipRequestCore({
	serviceSupabase = null,
	activityEventId = null,
	volunteerEventId = null
} = {}) {
	if (!serviceSupabase || (!activityEventId && !volunteerEventId)) return null;

	let rows = null;
	try {
		let query = serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.in('status', ['pending', 'declined'])
			.order('created_at', { ascending: false })
			.limit(1);

		if (activityEventId) {
			query = query.eq('activity_event_id', activityEventId);
		} else {
			query = query.eq('volunteer_event_id', volunteerEventId);
		}

		const { data, error } = await query;
		if (error) {
			console.warn('Unable to load active sponsorship request', error);
			return null;
		}
		rows = data;
	} catch (error) {
		console.warn('Unable to load active sponsorship request', error);
		return null;
	}
	const row = rows?.[0];
	if (!row) return null;

	const { data: group } = await serviceSupabase
		.from('groups')
		.select('id, name, slug, city, state_region')
		.eq('id', row.group_id)
		.maybeSingle();

	return hydrateRequestSummary(row, { group });
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   activityEventId?: string | null,
 *   volunteerEventId?: string | null
 * }} [options]
 */
export async function cancelPendingSponsorshipRequestsForEventCore({
	serviceSupabase = null,
	activityEventId = null,
	volunteerEventId = null
} = {}) {
	if (!serviceSupabase || (!activityEventId && !volunteerEventId)) return;
	const nowIso = new Date().toISOString();
	try {
		let query = serviceSupabase
			.from('event_sponsorship_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('status', 'pending');

		if (activityEventId) {
			query = query.eq('activity_event_id', activityEventId);
		} else {
			query = query.eq('volunteer_event_id', volunteerEventId);
		}
		const { error } = await query;
		if (error) {
			console.warn('Unable to cancel superseded sponsorship requests', error);
		}
	} catch (error) {
		console.warn('Unable to cancel superseded sponsorship requests', error);
	}
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   eventType?: string,
 *   eventId?: string,
 *   groupId?: string,
 *   message?: string | null,
 *   fetchImpl?: any,
 *   canManageRideFn?: ((supabase: any, activityEventId: string) => Promise<boolean> | boolean) | null,
 *   sendEmailFn?: ((payload: any, opts?: any) => Promise<any>) | null,
 *   publicOrigin?: string
 * }} [options]
 */
export async function createOrUpdateEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	eventType = '',
	eventId = '',
	groupId = '',
	message = '',
	fetchImpl = undefined,
	canManageRideFn = null,
	sendEmailFn = null,
	publicOrigin = 'https://3fp.org'
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship requests are temporarily unavailable.' };
	}

	const normalizedType = safeTrim(eventType).toLowerCase();
	const normalizedEventId = safeTrim(eventId);
	const normalizedGroupId = safeTrim(groupId);
	const normalizedMessage = safeTrim(message).slice(0, MAX_MESSAGE_LENGTH) || null;

	if (!VALID_EVENT_TYPES.has(normalizedType) || !normalizedEventId || !normalizedGroupId) {
		return {
			ok: false,
			status: 400,
			error: 'Event type, event ID, and target organization are required.'
		};
	}

	const [targetEventLookup, groupLookup] = await Promise.all([
		loadTargetEventResult(serviceSupabase, normalizedType, normalizedEventId),
		loadGroupByFilter(
			serviceSupabase,
			'id, name, slug, city, state_region, public_contact_email',
			'id',
			normalizedGroupId
		)
	]);

	if (targetEventLookup.error) {
		return mapLookupFailureResponse(targetEventLookup, {
			logLabel: 'Unable to load event for sponsorship request',
			notFoundError: 'Event not found.',
			forbiddenError: 'You do not have permission to request sponsorship for this event.',
			serverError: 'Unable to create sponsorship request.'
		});
	}
	const targetEvent = targetEventLookup.event;
	if (!targetEvent) {
		return { ok: false, status: 404, error: 'Event not found.' };
	}

	if (groupLookup.error) {
		return mapLookupFailureResponse(groupLookup, {
			logLabel: 'Unable to load organization for sponsorship request',
			notFoundError: 'Organization not found.',
			forbiddenError: 'You do not have permission to request sponsorship for this event.',
			serverError: 'Unable to create sponsorship request.'
		});
	}
	const group = groupLookup.group;
	if (!group) {
		return { ok: false, status: 404, error: 'Organization not found.' };
	}

	let canManageEvent = false;
	try {
		canManageEvent =
			normalizedType === 'ride'
				? canManageRideFn
					? Boolean(await canManageRideFn(supabase, normalizedEventId))
					: await defaultCanManageRide(supabase, serviceSupabase, user.id, targetEvent)
				: await canUserManageVolunteerEventCore(supabase, serviceSupabase, user.id, targetEvent);
	} catch (error) {
		if (isMissingSponsorshipSchemaError(error)) {
			console.error('Unable to verify event management permission for sponsorship request', error);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(error, {
			validationStatus: 403,
			conflictStatus: 409
		});
		if (status >= 500) {
			console.error('Unable to verify event management permission for sponsorship request', error);
			return {
				ok: false,
				status,
				error: 'Unable to create sponsorship request.'
			};
		}
		canManageEvent = false;
	}

	if (!canManageEvent) {
		return {
			ok: false,
			status: 403,
			error: 'You do not have permission to request sponsorship for this event.'
		};
	}

	/** @type {boolean | null} */
	let isClaimed = null;
	try {
		isClaimed = await getGroupClaimStatus(serviceSupabase, group.id);
	} catch (error) {
		console.error('Unable to verify organization claim status for sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to create sponsorship request.'
		};
	}
	if (isClaimed === false) {
		return {
			ok: false,
			status: 409,
			code: 'GROUP_UNCLAIMED',
			error:
				'This organization is unclaimed. Claim it inline to publish under its name, or continue with personal hosting.'
		};
	}

	const groupAccess = await resolveGroupManagementAccess(
		supabase,
		serviceSupabase,
		user.id,
		group.id
	);
	if (groupAccess.error) {
		if (isMissingSponsorshipSchemaError(groupAccess.error)) {
			console.error(
				'Unable to check group management status for sponsorship request',
				groupAccess.error
			);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(groupAccess.error, {
			validationStatus: 400,
			conflictStatus: 409,
			responseStatus: groupAccess.responseStatus
		});
		if (status >= 500) {
			console.error(
				'Unable to check group management status for sponsorship request',
				groupAccess.error
			);
			return {
				ok: false,
				status,
				error: 'Unable to create sponsorship request.'
			};
		}
	}
	if (groupAccess.allowed) {
		return {
			ok: false,
			status: 409,
			code: 'GROUP_ALREADY_MANAGED',
			error: 'You already manage this organization and can attach it directly.'
		};
	}

	const nowIso = new Date().toISOString();
	const eventColumn = normalizedType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
	/** @type {Record<string, any> | null} */
	let existingPending = null;
	try {
		const {
			data: pendingRow,
			error: pendingError,
			status: pendingStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq(eventColumn, normalizedEventId)
			.eq('status', 'pending')
			.maybeSingle();
		if (pendingError) {
			console.error('Unable to query pending sponsorship request', pendingError);
			if (isMissingSponsorshipSchemaError(pendingError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(pendingError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: pendingStatus
				}),
				error: 'Unable to create sponsorship request.'
			};
		}
		existingPending = pendingRow;
	} catch (error) {
		console.error('Unable to query pending sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to create sponsorship request.'
		};
	}

	if (existingPending && String(existingPending.group_id) === String(group.id)) {
		/** @type {Record<string, any> | null} */
		let updatedRow = null;
		try {
			const {
				data: savedRow,
				error: updateError,
				status: updateStatus
			} = await serviceSupabase
				.from('event_sponsorship_requests')
				.update({
					message: normalizedMessage,
					updated_at: nowIso
				})
				.eq('id', existingPending.id)
				.select('*')
				.single();

			if (updateError) {
				console.error('Unable to update existing sponsorship request', updateError);
				if (isMissingSponsorshipSchemaError(updateError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(updateError, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: updateStatus
					}),
					error: 'Unable to update sponsorship request.'
				};
			}
			updatedRow = savedRow;
		} catch (error) {
			console.error('Unable to update existing sponsorship request', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409
				}),
				error: 'Unable to update sponsorship request.'
			};
		}

		const resetResult = await clearEventHostGroupForSponsorship({
			serviceSupabase,
			normalizedType,
			normalizedEventId,
			targetEvent,
			userId: user.id,
			nowIso
		});
		if (!resetResult.ok) {
			try {
				await serviceSupabase
					.from('event_sponsorship_requests')
					.update({
						message: existingPending.message ?? null,
						updated_at: existingPending.updated_at ?? nowIso
					})
					.eq('id', existingPending.id);
			} catch (restoreError) {
				console.error(
					'Unable to restore sponsorship request message after host group update failure',
					restoreError
				);
			}
			return {
				ok: false,
				status: resetResult.status,
				error: resetResult.error
			};
		}

		return {
			ok: true,
			status: 200,
			notified: false,
			data: hydrateRequestSummary(updatedRow, { group, event: targetEvent })
		};
	}

	if (existingPending) {
		try {
			const { error: cancelSupersededError, status: cancelSupersededStatus } = await serviceSupabase
				.from('event_sponsorship_requests')
				.update({ status: 'cancelled', updated_at: nowIso })
				.eq('id', existingPending.id);
			if (cancelSupersededError) {
				console.error('Unable to cancel superseded sponsorship request', cancelSupersededError);
				if (isMissingSponsorshipSchemaError(cancelSupersededError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(cancelSupersededError, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: cancelSupersededStatus
					}),
					error: 'Unable to create sponsorship request.'
				};
			}
		} catch (error) {
			console.error('Unable to cancel superseded sponsorship request', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409
				}),
				error: 'Unable to create sponsorship request.'
			};
		}
	}

	const insertPayload = {
		group_id: group.id,
		requester_user_id: user.id,
		activity_event_id: normalizedType === 'ride' ? normalizedEventId : null,
		volunteer_event_id: normalizedType === 'volunteer' ? normalizedEventId : null,
		message: normalizedMessage,
		status: 'pending',
		created_at: nowIso,
		updated_at: nowIso
	};

	/** @type {Record<string, any> | null} */
	let createdRow = null;
	try {
		const {
			data: insertedRow,
			error: insertError,
			status: insertStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.insert(insertPayload)
			.select('*')
			.single();

		if (insertError) {
			console.error('Unable to create sponsorship request', insertError);
			if (existingPending) {
				await rollbackSponsorshipRequestMutation(serviceSupabase, null, existingPending, nowIso);
			}
			if (isMissingSponsorshipSchemaError(insertError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(insertError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: insertStatus
				}),
				error: 'Unable to create sponsorship request.'
			};
		}
		createdRow = insertedRow;
	} catch (error) {
		console.error('Unable to create sponsorship request', error);
		if (existingPending) {
			await rollbackSponsorshipRequestMutation(serviceSupabase, null, existingPending, nowIso);
		}
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to create sponsorship request.'
		};
	}

	const resetResult = await clearEventHostGroupForSponsorship({
		serviceSupabase,
		normalizedType,
		normalizedEventId,
		targetEvent,
		userId: user.id,
		nowIso
	});
	if (!resetResult.ok) {
		await rollbackSponsorshipRequestMutation(
			serviceSupabase,
			createdRow?.id ?? null,
			existingPending,
			nowIso
		);
		return {
			ok: false,
			status: resetResult.status,
			error: resetResult.error
		};
	}

	/** @type {Record<string, any> | null} */
	let requesterProfile = null;
	try {
		const { data } = await serviceSupabase
			.from('profiles')
			.select('full_name, email')
			.eq('user_id', user.id)
			.maybeSingle();
		requesterProfile = data ?? null;
	} catch (profileError) {
		console.warn('Unable to load requester profile after saving sponsorship request', profileError);
	}

	const requesterName =
		safeTrim(requesterProfile?.full_name) ||
		safeTrim(requesterProfile?.email) ||
		safeTrim(user.email) ||
		'A local organizer';

	let notified = false;
	try {
		const recipients = await resolveGroupManagerEmails(serviceSupabase, group);
		if (recipients.length > 0 && typeof sendEmailFn === 'function') {
			const baseOrigin = safeTrim(publicOrigin).replace(/\/$/, '');
			const manageUrl = baseOrigin
				? `${baseOrigin}/groups/${encodeURIComponent(group.slug)}/manage#sponsorship-requests`
				: `/groups/${encodeURIComponent(group.slug)}/manage#sponsorship-requests`;
			const eventLabel = normalizedType === 'ride' ? 'ride' : 'volunteer event';
			const whenLabel = formatEventDateLabel(targetEvent.startsAt, targetEvent.timezone);

			const textLines = [
				`${requesterName} requested ${group.name} sponsorship for a ${eventLabel}: "${targetEvent.title}".`,
				`When: ${whenLabel}`,
				normalizedMessage ? `Note from organizer: ${normalizedMessage}` : null,
				'',
				'Review and approve or decline this request in your group dashboard:',
				manageUrl
			].filter((line) => line !== null);

			const html = `
				<p><strong>${escapeHtml(requesterName)}</strong> requested <strong>${escapeHtml(group.name)}</strong> sponsorship for a ${escapeHtml(eventLabel)}.</p>
				<ul>
					<li><strong>Event:</strong> ${escapeHtml(targetEvent.title)}</li>
					<li><strong>When:</strong> ${escapeHtml(whenLabel)}</li>
					${normalizedMessage ? `<li><strong>Organizer note:</strong> ${escapeHtml(normalizedMessage)}</li>` : ''}
				</ul>
				<p><a href="${escapeHtml(manageUrl)}">Review request in your group dashboard</a></p>
			`.trim();

			await sendEmailFn(
				{
					to: recipients,
					subject: `Sponsorship request for ${group.name}: ${targetEvent.title}`,
					text: textLines.join('\n'),
					html,
					replyTo: safeTrim(targetEvent.contact_email || requesterProfile?.email) || undefined,
					tags: [
						{ Name: 'context', Value: 'event-sponsorship-request' },
						{ Name: 'event_type', Value: normalizedType }
					]
				},
				{ fetch: fetchImpl }
			);
			notified = true;
		}
	} catch (emailError) {
		console.warn('Sponsorship request saved, but notification email failed', emailError);
	}

	return {
		ok: true,
		status: 201,
		notified,
		data: hydrateRequestSummary(createdRow, {
			group,
			event: targetEvent,
			requesterName
		})
	};
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   requestId?: string,
 *   eventType?: string,
 *   eventId?: string,
 *   canManageRideFn?: ((supabase: any, activityEventId: string) => Promise<boolean> | boolean) | null
 * }} [options]
 */
export async function cancelEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	requestId = '',
	eventType = '',
	eventId = '',
	canManageRideFn = null
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship requests are temporarily unavailable.' };
	}

	let query = serviceSupabase
		.from('event_sponsorship_requests')
		.select('*')
		.eq('status', 'pending');

	if (safeTrim(requestId)) {
		query = query.eq('id', safeTrim(requestId));
	} else if (VALID_EVENT_TYPES.has(safeTrim(eventType).toLowerCase()) && safeTrim(eventId)) {
		const col =
			safeTrim(eventType).toLowerCase() === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
		query = query.eq(col, safeTrim(eventId));
	} else {
		return { ok: false, status: 400, error: 'Request ID or event target is required.' };
	}

	/** @type {Record<string, any> | null} */
	let row = null;
	try {
		const { data: fetchedRow, error, status: lookupStatus } = await query.maybeSingle();
		if (error) {
			console.error('Unable to look up sponsorship request to cancel', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: lookupStatus
				}),
				error: 'Unable to cancel sponsorship request.'
			};
		}
		row = fetchedRow;
	} catch (error) {
		console.error('Unable to look up sponsorship request to cancel', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to cancel sponsorship request.'
		};
	}
	if (!row) {
		return { ok: true, status: 200, data: { cancelled: false } };
	}

	let authorized = String(row.requester_user_id) === String(user.id);
	if (!authorized) {
		const rowEventType = row.activity_event_id ? 'ride' : 'volunteer';
		const rowEventId = row.activity_event_id || row.volunteer_event_id;
		const targetEventLookup = await loadTargetEventResult(
			serviceSupabase,
			rowEventType,
			rowEventId
		);
		if (targetEventLookup.error) {
			if (isMissingSponsorshipSchemaError(targetEventLookup.error)) {
				console.error(
					'Unable to load event while authorizing sponsorship cancellation',
					targetEventLookup.error
				);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(targetEventLookup.error, {
				validationStatus: 404,
				conflictStatus: 409,
				responseStatus: targetEventLookup.responseStatus
			});
			if (status >= 500) {
				console.error(
					'Unable to load event while authorizing sponsorship cancellation',
					targetEventLookup.error
				);
				return {
					ok: false,
					status,
					error: 'Unable to cancel sponsorship request.'
				};
			}
		}
		const targetEvent = targetEventLookup.event;
		if (targetEvent) {
			try {
				authorized =
					rowEventType === 'ride'
						? canManageRideFn
							? Boolean(await canManageRideFn(supabase, rowEventId))
							: await defaultCanManageRide(supabase, serviceSupabase, user.id, targetEvent)
						: await canUserManageVolunteerEventCore(
								supabase,
								serviceSupabase,
								user.id,
								targetEvent
							);
			} catch (error) {
				if (isMissingSponsorshipSchemaError(error)) {
					console.error('Unable to verify permission to cancel sponsorship request', error);
					return sponsorshipSchemaUnavailableResponse();
				}
				const status = resolveSponsorshipErrorStatus(error, {
					validationStatus: 403,
					conflictStatus: 409
				});
				if (status >= 500) {
					console.error('Unable to verify permission to cancel sponsorship request', error);
					return {
						ok: false,
						status,
						error: 'Unable to cancel sponsorship request.'
					};
				}
				authorized = false;
			}
		}
	}

	if (!authorized) {
		return { ok: false, status: 403, error: 'You do not have permission to cancel this request.' };
	}

	const nowIso = new Date().toISOString();
	try {
		const { error: cancelError, status: cancelStatus } = await serviceSupabase
			.from('event_sponsorship_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('id', row.id);

		if (cancelError) {
			console.error('Unable to cancel sponsorship request', cancelError);
			if (isMissingSponsorshipSchemaError(cancelError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(cancelError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: cancelStatus
				}),
				error: 'Unable to cancel sponsorship request.'
			};
		}
	} catch (error) {
		console.error('Unable to cancel sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to cancel sponsorship request.'
		};
	}

	return { ok: true, status: 200, data: { cancelled: true, id: row.id } };
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   groupId?: string | null,
 *   group?: Record<string, any> | null,
 *   limit?: number
 * }} [options]
 */
export async function listGroupSponsorshipRequestsCore({
	serviceSupabase = null,
	groupId = null,
	group = null,
	limit = 50
} = {}) {
	if (!serviceSupabase || !groupId) return [];

	let rows = null;
	try {
		const { data, error } = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq('group_id', groupId)
			.in('status', ['pending', 'approved', 'declined'])
			.order('created_at', { ascending: false })
			.limit(Math.max(1, Math.min(200, Number(limit) || 50)));

		if (error || !Array.isArray(data) || data.length === 0) {
			if (error) {
				console.warn('Unable to list group sponsorship requests', error);
			}
			return [];
		}
		rows = data;
	} catch (error) {
		console.warn('Unable to list group sponsorship requests', error);
		return [];
	}

	const activityIds = Array.from(new Set(rows.map((r) => r.activity_event_id).filter(Boolean)));
	const volunteerIds = Array.from(new Set(rows.map((r) => r.volunteer_event_id).filter(Boolean)));
	const requesterIds = Array.from(new Set(rows.map((r) => r.requester_user_id).filter(Boolean)));

	const [activityRes, volunteerRes, profilesRes] = await Promise.all([
		activityIds.length
			? serviceSupabase
					.from('activity_events')
					.select('id, title, slug, status, starts_at, timezone')
					.in('id', activityIds)
			: Promise.resolve({ data: [] }),
		volunteerIds.length
			? serviceSupabase
					.from('volunteer_events')
					.select('id, title, slug, status, event_start, timezone')
					.in('id', volunteerIds)
			: Promise.resolve({ data: [] }),
		requesterIds.length
			? serviceSupabase
					.from('profiles')
					.select('user_id, full_name, email')
					.in('user_id', requesterIds)
			: Promise.resolve({ data: [] })
	]);

	const activitiesById = new Map(
		(activityRes.data ?? []).map((/** @type {any} */ item) => [
			String(item.id),
			{
				...item,
				startsAt: item.starts_at,
				publicPath: item.slug ? `/ride/${encodeURIComponent(item.slug)}` : '/ride'
			}
		])
	);
	const volunteersById = new Map(
		(volunteerRes.data ?? []).map((/** @type {any} */ item) => [
			String(item.id),
			{
				...item,
				startsAt: item.event_start,
				publicPath: item.slug ? `/volunteer/${encodeURIComponent(item.slug)}` : '/volunteer'
			}
		])
	);
	const requesterNamesById = new Map(
		(profilesRes.data ?? []).map((/** @type {any} */ profile) => [
			String(profile.user_id),
			safeTrim(profile.full_name) || safeTrim(profile.email) || 'Community organizer'
		])
	);

	return rows.map((row) => {
		const event = row.activity_event_id
			? activitiesById.get(String(row.activity_event_id))
			: volunteersById.get(String(row.volunteer_event_id));
		const requesterName =
			requesterNamesById.get(String(row.requester_user_id)) || 'Community organizer';
		return hydrateRequestSummary(row, { group, event, requesterName });
	});
}

/**
 * Verify with serviceSupabase that an authenticated user manages group_id on a
 * pending event_sponsorship_requests row for the target ride or volunteer event.
 *
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   userId?: string | null,
 *   eventType?: string,
 *   eventId?: string | null,
 *   slug?: string | null
 * }} [options]
 */
export async function verifyPendingSponsorshipPreviewCore({
	supabase = null,
	serviceSupabase = null,
	userId = null,
	eventType = '',
	eventId = null,
	slug = null
} = {}) {
	const normalizedUserId = safeTrim(userId);
	const normalizedType = safeTrim(eventType).toLowerCase();
	const normalizedEventId = safeTrim(eventId);
	const normalizedSlug = safeTrim(slug);

	if (!serviceSupabase || !normalizedUserId || !VALID_EVENT_TYPES.has(normalizedType)) {
		return null;
	}
	if (!normalizedEventId && !normalizedSlug) {
		return null;
	}

	let targetEvent = null;
	try {
		if (normalizedType === 'ride') {
			let query = serviceSupabase
				.from('activity_events')
				.select(
					'id, activity_type, title, slug, status, starts_at, ends_at, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				)
				.eq('activity_type', 'ride');
			query = normalizedEventId
				? query.eq('id', normalizedEventId)
				: query.eq('slug', normalizedSlug);
			const { data, error } = await query.maybeSingle();
			if (error || !data) return null;
			targetEvent = {
				...data,
				eventType: 'ride',
				startsAt: data.starts_at,
				endsAt: data.ends_at,
				publicPath: data.slug ? `/ride/${encodeURIComponent(data.slug)}` : '/ride'
			};
		} else {
			let query = serviceSupabase
				.from('volunteer_events')
				.select(
					'id, title, slug, status, event_start, event_end, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				);
			query = normalizedEventId
				? query.eq('id', normalizedEventId)
				: query.eq('slug', normalizedSlug);
			const { data, error } = await query.maybeSingle();
			if (error || !data) return null;
			targetEvent = {
				...data,
				eventType: 'volunteer',
				startsAt: data.event_start,
				endsAt: data.event_end,
				publicPath: data.slug ? `/volunteer/${encodeURIComponent(data.slug)}` : '/volunteer'
			};
		}
	} catch {
		return null;
	}

	const eventColumn = normalizedType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
	let pendingRows = null;
	try {
		const { data, error } = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq(eventColumn, targetEvent.id)
			.eq('status', 'pending')
			.order('created_at', { ascending: false })
			.limit(5);

		if (error) {
			console.warn('Unable to verify pending sponsorship preview', error);
			return null;
		}
		pendingRows = Array.isArray(data) ? data : [];
	} catch (error) {
		console.warn('Unable to verify pending sponsorship preview', error);
		return null;
	}

	for (const row of pendingRows) {
		if (!row?.group_id) continue;
		const canManageGroup = await canUserManageGroupCore(
			supabase,
			serviceSupabase,
			normalizedUserId,
			row.group_id
		);
		if (!canManageGroup) continue;

		const { data: group } = await serviceSupabase
			.from('groups')
			.select('id, name, slug, city, state_region')
			.eq('id', row.group_id)
			.maybeSingle();

		return {
			event: targetEvent,
			group: group ?? null,
			request: hydrateRequestSummary(row, { group, event: targetEvent })
		};
	}

	return null;
}

/**
 * Sanitize a ride record for read-only sponsorship preview by an unapproved club manager.
 *
 * @param {Record<string, any> | null | undefined} ride
 */
export function sanitizeRideSponsorshipPreview(ride) {
	if (!ride || typeof ride !== 'object') return null;
	const activity = ride.activity
		? {
				...ride.activity,
				contact_email: null,
				contact_phone: null
			}
		: null;
	const occurrences = Array.isArray(ride.occurrences)
		? ride.occurrences.map((occ) => ({
				...occ,
				rsvps: []
			}))
		: [];
	const hosts = Array.isArray(ride.hosts)
		? ride.hosts.map((host) => ({
				userId: host?.userId ?? null,
				profile: host?.profile
					? {
							userId: host.profile.userId ?? null,
							fullName: host.profile.fullName ?? null,
							email: null
						}
					: null
			}))
		: [];
	const groupManagers = Array.isArray(ride.groupManagers)
		? ride.groupManagers.map((manager) => ({
				userId: manager?.userId ?? null,
				role: manager?.role ?? null,
				profile: manager?.profile
					? {
							userId: manager.profile.userId ?? null,
							fullName: manager.profile.fullName ?? null,
							email: null
						}
					: null
			}))
		: [];
	return {
		...ride,
		activity,
		canManageRsvps: false,
		rideDetails: ride.rideDetails ?? null,
		occurrences,
		recurrenceRule: ride.recurrenceRule ?? null,
		exclusions: Array.isArray(ride.exclusions) ? ride.exclusions : [],
		difficultyLevels: Array.isArray(ride.difficultyLevels) ? ride.difficultyLevels : [],
		ridingDisciplines: Array.isArray(ride.ridingDisciplines) ? ride.ridingDisciplines : [],
		hosts,
		groupManagers,
		emailTemplates: []
	};
}

/**
 * Load sanitized read-only volunteer event preview data using serviceSupabase
 * after verifyPendingSponsorshipPreviewCore has authorized the viewer.
 *
 * @param {{
 *   serviceSupabase?: any,
 *   eventId?: string | null
 * }} [options]
 */
export async function loadVolunteerSponsorshipPreviewCore({
	serviceSupabase = null,
	eventId = null
} = {}) {
	const normalizedEventId = safeTrim(eventId);
	if (!serviceSupabase || !normalizedEventId) return null;

	const { data: rawEvent, error: eventError } = await serviceSupabase
		.from('volunteer_events')
		.select('*')
		.eq('id', normalizedEventId)
		.maybeSingle();
	if (eventError || !rawEvent) return null;

	const event = {
		...rawEvent,
		host_group_details: null,
		host_group_id: rawEvent.host_group_id ?? null,
		contact_email: null,
		contact_phone: null
	};

	const [hostGroupRes, eventTypeRes, opportunitiesRes, questionsRes] = await Promise.all([
		event.host_group_id
			? serviceSupabase.from('groups').select('*').eq('id', event.host_group_id).maybeSingle()
			: Promise.resolve({ data: null }),
		event.event_type_slug
			? serviceSupabase
					.from('volunteer_event_types')
					.select('*')
					.eq('slug', event.event_type_slug)
					.maybeSingle()
			: Promise.resolve({ data: null }),
		serviceSupabase
			.from('volunteer_opportunities')
			.select('*')
			.eq('event_id', event.id)
			.order('title', { ascending: true }),
		serviceSupabase
			.from('volunteer_custom_questions')
			.select('*')
			.eq('event_id', event.id)
			.order('position', { ascending: true })
	]);

	const opportunityRows = Array.isArray(opportunitiesRes?.data) ? opportunitiesRes.data : [];
	const opportunityIds = opportunityRows.map((opp) => opp?.id).filter(Boolean);
	/** @type {any[]} */
	let shiftRows = [];
	if (opportunityIds.length > 0) {
		const { data: shiftsData } = await serviceSupabase
			.from('volunteer_opportunity_shifts')
			.select('*')
			.in('opportunity_id', opportunityIds)
			.order('starts_at', { ascending: true });
		shiftRows = Array.isArray(shiftsData) ? shiftsData : [];
	}

	const shiftsByOppId = new Map();
	for (const shift of shiftRows) {
		const oppId = String(shift?.opportunity_id ?? '');
		if (!oppId) continue;
		if (!shiftsByOppId.has(oppId)) shiftsByOppId.set(oppId, []);
		shiftsByOppId.get(oppId)?.push(shift);
	}

	const opportunities = opportunityRows.map((opp) => ({
		...opp,
		shifts: shiftsByOppId.get(String(opp.id)) ?? []
	}));

	return {
		event,
		hostGroup: hostGroupRes?.data ?? null,
		eventType: eventTypeRes?.data ?? null,
		opportunities,
		customQuestions: Array.isArray(questionsRes?.data) ? questionsRes.data : [],
		signups: [],
		signupShifts: [],
		signupResponses: [],
		profiles: [],
		shiftSignupCounts: {},
		approvalCounts: { confirmed: 0, pending: 0 },
		userSignups: [],
		organizerEmail: '',
		isSponsorshipPreview: true,
		canManage: false,
		canManageEvent: false,
		draftForbidden: false,
		authRequired: false
	};
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   groupSlug?: string,
 *   requestId?: string,
 *   decision?: string,
 *   decisionNote?: string | null,
 *   fetchImpl?: any,
 *   sendEmailFn?: ((payload: any, opts?: any) => Promise<any>) | null,
 *   invalidateGroupCacheFn?: ((target: any, maybeSlug?: any) => any) | null,
 *   publicOrigin?: string
 * }} [options]
 */
export async function reviewEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	groupSlug = '',
	requestId = '',
	decision = '',
	decisionNote = '',
	fetchImpl = undefined,
	sendEmailFn = null,
	invalidateGroupCacheFn = invalidateGroupSnapshotCache,
	publicOrigin = 'https://3fp.org'
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship review is temporarily unavailable.' };
	}

	const normalizedDecision = safeTrim(decision).toLowerCase();
	if (normalizedDecision !== 'approve' && normalizedDecision !== 'decline') {
		return { ok: false, status: 400, error: 'Decision must be "approve" or "decline".' };
	}

	const groupLookup = await loadGroupByFilter(
		serviceSupabase,
		'id, name, slug',
		'slug',
		safeTrim(groupSlug)
	);
	if (groupLookup.error) {
		return mapLookupFailureResponse(groupLookup, {
			logLabel: 'Unable to query organization for sponsorship review',
			notFoundError: 'Organization not found.',
			forbiddenError:
				'You do not have permission to review sponsorship requests for this organization.',
			serverError: 'Unable to review sponsorship request. Please try again.'
		});
	}
	const group = groupLookup.group;
	if (!group) {
		return { ok: false, status: 404, error: 'Organization not found.' };
	}

	const groupAccess = await resolveGroupManagementAccess(
		supabase,
		serviceSupabase,
		user.id,
		group.id
	);
	if (groupAccess.error) {
		if (isMissingSponsorshipSchemaError(groupAccess.error)) {
			console.error(
				'Unable to verify organization management for sponsorship review',
				groupAccess.error
			);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(groupAccess.error, {
			validationStatus: 403,
			conflictStatus: 409,
			responseStatus: groupAccess.responseStatus
		});
		if (status >= 500) {
			console.error(
				'Unable to verify organization management for sponsorship review',
				groupAccess.error
			);
			return {
				ok: false,
				status,
				error: 'Unable to review sponsorship request. Please try again.'
			};
		}
	}
	if (!groupAccess.allowed) {
		return {
			ok: false,
			status: 403,
			error: 'You do not have permission to review sponsorship requests for this organization.'
		};
	}

	/** @type {Record<string, any> | null} */
	let existing = null;
	try {
		const {
			data: existingRow,
			error: existingError,
			status: existingStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq('id', safeTrim(requestId))
			.eq('group_id', group.id)
			.maybeSingle();

		if (existingError) {
			if (isMissingSponsorshipSchemaError(existingError)) {
				console.error('Unable to query sponsorship request for review', existingError);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(existingError, {
				validationStatus: 404,
				conflictStatus: 409,
				responseStatus: existingStatus
			});
			if (status >= 500) {
				console.error('Unable to query sponsorship request for review', existingError);
				return {
					ok: false,
					status,
					error: 'Unable to review sponsorship request. Please try again.'
				};
			}
			return {
				ok: false,
				status,
				error:
					status === 403
						? 'You do not have permission to review sponsorship requests for this organization.'
						: 'Sponsorship request not found.'
			};
		}
		existing = existingRow;
	} catch (error) {
		if (isMissingSponsorshipSchemaError(error)) {
			console.error('Unable to query sponsorship request for review', error);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(error, {
			validationStatus: 404,
			conflictStatus: 409
		});
		if (status >= 500) {
			console.error('Unable to query sponsorship request for review', error);
			return {
				ok: false,
				status,
				error: 'Unable to review sponsorship request. Please try again.'
			};
		}
		return {
			ok: false,
			status,
			error:
				status === 403
					? 'You do not have permission to review sponsorship requests for this organization.'
					: 'Sponsorship request not found.'
		};
	}

	if (!existing) {
		return { ok: false, status: 404, error: 'Sponsorship request not found.' };
	}
	if (existing.status !== 'pending') {
		return {
			ok: false,
			status: 409,
			error: `This sponsorship request was already ${existing.status}.`
		};
	}

	const eventType = existing.activity_event_id ? 'ride' : 'volunteer';
	const eventId = existing.activity_event_id || existing.volunteer_event_id;
	const targetEventLookup = await loadTargetEventResult(serviceSupabase, eventType, eventId);
	if (targetEventLookup.error) {
		return mapLookupFailureResponse(targetEventLookup, {
			logLabel: 'Unable to load target event for sponsorship review',
			notFoundError: 'The requested event is no longer available.',
			forbiddenError:
				'You do not have permission to review sponsorship requests for this organization.',
			serverError: 'Unable to review sponsorship request. Please try again.'
		});
	}
	const targetEvent = targetEventLookup.event;
	if (!targetEvent) {
		return { ok: false, status: 404, error: 'The requested event is no longer available.' };
	}

	const nowIso = new Date().toISOString();
	const nextStatus = normalizedDecision === 'approve' ? 'approved' : 'declined';
	const cleanNote = safeTrim(decisionNote).slice(0, MAX_MESSAGE_LENGTH) || null;
	const previousHostGroupId = targetEvent.host_group_id ?? null;

	if (normalizedDecision === 'approve') {
		const linkResult = await attachApprovedHostGroupToEvent({
			serviceSupabase,
			eventType,
			eventId,
			groupId: group.id,
			nowIso
		});
		if (!linkResult.ok) {
			return linkResult;
		}
	}

	/** @type {Record<string, any> | null} */
	let updatedRequest = null;
	try {
		const {
			data: updatedRow,
			error: updateError,
			status: updateStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.update({
				status: nextStatus,
				reviewed_by_user_id: user.id,
				reviewed_at: nowIso,
				decision_note: cleanNote,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.eq('status', 'pending')
			.select('*')
			.maybeSingle();

		if (updateError) {
			if (normalizedDecision === 'approve') {
				await rollbackApprovedEventHostGroup({
					serviceSupabase,
					eventType,
					eventId,
					groupId: group.id,
					previousHostGroupId,
					nowIso
				});
			}
			if (isMissingSponsorshipSchemaError(updateError)) {
				console.error('Unable to update sponsorship request during review', updateError);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(updateError, {
				validationStatus: 400,
				conflictStatus: 409,
				constraintAsConflict: true,
				responseStatus: updateStatus
			});
			if (status >= 500) {
				console.error('Unable to update sponsorship request during review', updateError);
			}
			return {
				ok: false,
				status,
				error: 'Unable to update sponsorship request. Refresh and try again.'
			};
		}
		updatedRequest = updatedRow;
	} catch (error) {
		if (normalizedDecision === 'approve') {
			await rollbackApprovedEventHostGroup({
				serviceSupabase,
				eventType,
				eventId,
				groupId: group.id,
				previousHostGroupId,
				nowIso
			});
		}
		if (isMissingSponsorshipSchemaError(error)) {
			console.error('Unable to update sponsorship request during review', error);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(error, {
			validationStatus: 400,
			conflictStatus: 409,
			constraintAsConflict: true
		});
		if (status >= 500) {
			console.error('Unable to update sponsorship request during review', error);
		}
		return {
			ok: false,
			status,
			error: 'Unable to update sponsorship request. Refresh and try again.'
		};
	}

	if (!updatedRequest) {
		if (normalizedDecision === 'approve') {
			await rollbackApprovedEventHostGroup({
				serviceSupabase,
				eventType,
				eventId,
				groupId: group.id,
				previousHostGroupId,
				nowIso
			});
		}
		return {
			ok: false,
			status: 409,
			error: 'Unable to update sponsorship request. Refresh and try again.'
		};
	}

	if (normalizedDecision === 'approve') {
		targetEvent.host_group_id = group.id;
		if (typeof invalidateGroupCacheFn === 'function') {
			invalidateGroupCacheFn({ groupId: group.id, slug: group.slug });
		}
	}

	try {
		const { data: requesterProfile } = await serviceSupabase
			.from('profiles')
			.select('email, full_name')
			.eq('user_id', existing.requester_user_id)
			.maybeSingle();
		const requesterEmail = safeTrim(requesterProfile?.email);
		if (requesterEmail && requesterEmail.includes('@') && typeof sendEmailFn === 'function') {
			const baseOrigin = safeTrim(publicOrigin).replace(/\/$/, '');
			const eventUrl = baseOrigin
				? `${baseOrigin}${targetEvent.publicPath}`
				: targetEvent.publicPath;
			const actionWord = normalizedDecision === 'approve' ? 'approved' : 'declined';
			const textLines = [
				`${group.name} ${actionWord} your sponsorship request for "${targetEvent.title}".`,
				normalizedDecision === 'approve'
					? `${group.name} is now listed as the host organization on your event page.`
					: 'Your event remains under your personal hosting.',
				cleanNote ? `Note from ${group.name}: ${cleanNote}` : null,
				eventUrl ? `View event: ${eventUrl}` : null
			].filter(Boolean);

			await sendEmailFn(
				{
					to: [requesterEmail],
					subject: `Sponsorship ${actionWord}: ${targetEvent.title} (${group.name})`,
					text: textLines.join('\n'),
					html: `<p><strong>${escapeHtml(group.name)}</strong> ${escapeHtml(actionWord)} your sponsorship request for <strong>${escapeHtml(targetEvent.title)}</strong>.</p>${cleanNote ? `<p><strong>Note:</strong> ${escapeHtml(cleanNote)}</p>` : ''}${eventUrl ? `<p><a href="${escapeHtml(eventUrl)}">View event</a></p>` : ''}`,
					tags: [
						{ Name: 'context', Value: 'event-sponsorship-decision' },
						{ Name: 'decision', Value: nextStatus }
					]
				},
				{ fetch: fetchImpl }
			);
		}
	} catch (emailError) {
		console.warn('Sponsorship decision saved, but requester notification failed', emailError);
	}

	return {
		ok: true,
		status: 200,
		data: hydrateRequestSummary(updatedRequest, { group, event: targetEvent })
	};
}
