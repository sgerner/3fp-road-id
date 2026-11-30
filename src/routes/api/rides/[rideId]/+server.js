import { json } from '@sveltejs/kit';
import { toEventDateKey } from '#lib/calendar/monthGrid';
import {
	buildOccurrenceSchedule,
	canManageActivity,
	ensureUniqueActivitySlug,
	getActivityClient,
	getActivityServiceClient,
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
 * @param {any} message
 * @param {any} [status]
 */
function invalid(message, status = 400) {
	return json({ error: message }, { status });
}

/**
 * @param {any} supabase
 * @param {any} rideId
 */
async function loadManagedRide(supabase, rideId) {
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
 * @param {any} event
 */
export async function PUT(event) {
	const { params, request, cookies } = event;
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) return invalid('Authentication required.', 401);

	const rideId = params.rideId;
	const existing = await loadManagedRide(supabase, rideId).catch((error) => {
		console.error('Unable to load ride for update', error);
		return null;
	});
	if (!existing) return invalid('Ride not found or unavailable.', 404);
	const canManage = await canManageActivity(supabase, rideId).catch((error) => {
		console.error('Unable to verify ride update permissions', error);
		return null;
	});
	if (canManage === null) return invalid('Unable to verify ride permissions.', 400);
	if (!canManage) return invalid('You do not have permission to edit this ride.', 403);

	const rawPayload = await request.json().catch(() => null);
	if (!rawPayload) return invalid('Invalid request body.');

	const sponsorshipGroupId = String(rawPayload?.sponsorshipGroupId ?? '').trim() || null;
	const sponsorshipMessage = String(rawPayload?.sponsorshipMessage ?? '').trim();
	const cancelPendingSponsorship = rawPayload?.cancelPendingSponsorship === true;
	const serviceSupabase = getActivityServiceClient();

	if (sponsorshipGroupId) {
		const ipLimited = enforceRateLimit(event, {
			name: 'event-sponsorship-ip',
			limit: 20,
			windowMs: 60 * 60 * 1000
		});
		if (ipLimited) return ipLimited;
		const userLimited = enforceRateLimit(event, {
			name: 'event-sponsorship-user',
			limit: 10,
			windowMs: 60 * 60 * 1000,
			key: user.id
		});
		if (userLimited) return userLimited;

		if (serviceSupabase) {
			const { data: targetGroup, error: targetGroupError } = await serviceSupabase
				.from('groups')
				.select('id')
				.eq('id', sponsorshipGroupId)
				.maybeSingle();
			if (targetGroupError || !targetGroup) {
				return invalid('Selected organization was not found.', 404);
			}
			const isClaimed = await getGroupClaimStatus(serviceSupabase, sponsorshipGroupId);
			if (isClaimed === false) {
				return invalid(
					'This organization is unclaimed. Claim it inline to publish under its name, or host independently.',
					409
				);
			}
		}
	}

	const payload = normalizeRidePayload(rawPayload);
	if (sponsorshipGroupId) {
		payload.activity.host_group_id = null;
		payload.activity.is_host = true;
	}

	if (shouldAuthorizeRideHostGroupChange(existing.host_group_id, payload.activity.host_group_id)) {
		const { data: canManageGroup, error: manageGroupError } = await supabase.rpc(
			'can_manage_group',
			{
				target_group_id: payload.activity.host_group_id
			}
		);
		if (manageGroupError) {
			console.error('Unable to verify ride host organization permissions', manageGroupError);
			return invalid(manageGroupError.message, 400);
		}
		if (!canManageGroup) {
			return invalid(UNAUTHORIZED_HOST_GROUP_MESSAGE, 403);
		}
	}

	const nowIso = new Date().toISOString();
	const slug = await ensureUniqueActivitySlug(
		supabase,
		payload.activity.slug || payload.activity.title || existing.slug,
		rideId
	);
	const rawCutoffStart = rawPayload?.cutoffStart ?? null;
	const nextHostUserId = resolveUpdatedRideHostUserId({
		existingHostUserId: existing.host_user_id,
		editorUserId: user.id,
		isHost: payload.activity.is_host,
		sponsorshipGroupId
	});

	/** @type {any} */
	const activityPatch = {
		host_user_id: nextHostUserId,
		title: payload.activity.title || existing.title,
		slug,
		summary: payload.activity.summary,
		description: payload.activity.description,
		timezone: payload.activity.timezone,
		starts_at: payload.activity.starts_at || existing.starts_at,
		ends_at: payload.activity.ends_at || existing.ends_at,
		status: payload.activity.status || existing.status,
		start_location_name: payload.activity.start_location_name || existing.start_location_name,
		start_location_address: payload.activity.start_location_address,
		start_latitude: payload.activity.start_latitude,
		start_longitude: payload.activity.start_longitude,
		contact_email: payload.activity.contact_email,
		contact_phone: payload.activity.contact_phone,
		host_group_id: payload.activity.host_group_id,
		published_at:
			(payload.activity.status || existing.status) === 'published'
				? existing.published_at || nowIso
				: null,
		updated_at: nowIso
	};

	const { data: updatedActivity, error: activityError } = await supabase
		.from('activity_events')
		.update(activityPatch)
		.eq('id', rideId)
		.select('*')
		.single();
	if (activityError) {
		console.error('Unable to update ride', activityError);
		if (String(activityError.code || '') === '42501') {
			return invalid(UNAUTHORIZED_HOST_GROUP_MESSAGE, 403);
		}
		return invalid(activityError.message, 400);
	}

	const { error: rideError } = await supabase
		.from('ride_details')
		.update({
			...payload.ride,
			updated_at: nowIso
		})
		.eq('activity_event_id', rideId);
	if (rideError) {
		console.error('Unable to update ride details', rideError);
		return invalid(rideError.message, 400);
	}

	await supabase.from('activity_recurrence_exclusions').delete().eq('activity_event_id', rideId);
	if (payload.exclusions.length) {
		const { error } = await supabase.from('activity_recurrence_exclusions').insert(
			payload.exclusions.map((exclusion) => ({
				activity_event_id: rideId,
				created_by_user_id: user.id,
				starts_on: exclusion.starts_on,
				ends_on: exclusion.ends_on,
				note: exclusion.note
			}))
		);
		if (error) {
			console.error('Unable to update ride exclusions', error);
			return invalid(error.message, 400);
		}
	}

	const cutoffStart = rawCutoffStart ? toZonedIso(rawCutoffStart, updatedActivity.timezone) : null;

	/** @type {any} */
	let recurrenceRule = null;
	if (payload.recurrence.enabled) {
		const effectiveStartIso = cutoffStart || updatedActivity.starts_at;
		recurrenceRule = {
			activity_event_id: rideId,
			updated_at: nowIso,
			frequency: payload.recurrence.frequency,
			interval_count: payload.recurrence.interval_count,
			by_weekdays: payload.recurrence.by_weekdays,
			by_set_positions:
				payload.recurrence.frequency === 'monthly' ? payload.recurrence.by_set_positions : null,
			starts_on:
				toEventDateKey(effectiveStartIso, updatedActivity.timezone) ||
				effectiveStartIso.slice(0, 10),
			until_on: payload.recurrence.until_on
		};
		const { error } = await supabase
			.from('activity_recurrence_rules')
			.upsert(recurrenceRule, { onConflict: 'activity_event_id' });
		if (error) {
			console.error('Unable to update recurrence rule', error);
			return invalid(error.message, 400);
		}
	} else {
		await supabase.from('activity_recurrence_rules').delete().eq('activity_event_id', rideId);
	}

	const explicitHostIds = Array.isArray(rawPayload?.hostUserIds)
		? rawPayload.hostUserIds
		: Array.isArray(rawPayload?.host_user_ids)
			? rawPayload.host_user_ids
			: undefined;

	await upsertActivityRelations(supabase, rideId, {
		difficultyLevelIds: payload.difficultyLevelIds,
		ridingDisciplineIds: payload.ridingDisciplineIds,
		emailTemplates: payload.emailTemplates,
		hostIds: explicitHostIds
	});

	const schedule = buildOccurrenceSchedule(updatedActivity, recurrenceRule, payload.exclusions);
	await syncActivityOccurrences(supabase, rideId, schedule, {
		cutoffStart,
		timezone: updatedActivity.timezone
	});
	await refreshActivityNextOccurrence(supabase, rideId);

	let sponsorshipRequest = null;
	let sponsorshipWarning = '';
	if (sponsorshipGroupId && serviceSupabase) {
		const sponsorshipResult = await createOrUpdateEventSponsorshipRequest({
			supabase,
			serviceSupabase,
			user,
			eventType: 'ride',
			eventId: rideId,
			groupId: sponsorshipGroupId,
			message: sponsorshipMessage,
			fetchImpl: event.fetch
		});
		if (sponsorshipResult.ok) {
			sponsorshipRequest = sponsorshipResult.data;
		} else {
			console.warn('Ride updated, but sponsorship request returned error:', sponsorshipResult);
			sponsorshipWarning = sponsorshipResult.error || '';
		}
	} else if ((payload.activity.host_group_id || cancelPendingSponsorship) && serviceSupabase) {
		await cancelPendingSponsorshipRequestsForEvent({
			serviceSupabase,
			activityEventId: rideId
		});
	}

	const ride = await loadRideBySlug(supabase, slug, {
		includeTemplates: true,
		includePrivateRsvps: true,
		rsvpViewerId: user.id
	});
	return json({
		data: ride,
		sponsorshipRequest,
		...(sponsorshipWarning ? { sponsorshipWarning } : {})
	});
}

/**
 * @param {any} param0
 */
export async function DELETE({ params, cookies }) {
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) return invalid('Authentication required.', 401);

	const rideId = params.rideId;
	const existing = await loadManagedRide(supabase, rideId).catch((error) => {
		console.error('Unable to load ride for delete', error);
		return null;
	});
	if (!existing) return invalid('Ride not found or unavailable.', 404);

	const canManage = await canManageActivity(supabase, rideId).catch((error) => {
		console.error('Unable to verify ride delete permissions', error);
		return null;
	});
	if (canManage === null) return invalid('Unable to verify ride permissions.', 400);
	if (!canManage) return invalid('You do not have permission to delete this ride.', 403);

	const writeSupabase = getActivityServiceClient();
	if (!writeSupabase) return invalid('Ride deletion is not configured.', 500);

	const { data: emailTemplates, error: emailTemplatesError } = await writeSupabase
		.from('activity_email_templates')
		.select('id')
		.eq('activity_event_id', rideId);
	if (emailTemplatesError) {
		console.error('Unable to load ride email templates for delete', emailTemplatesError);
		return invalid(emailTemplatesError.message, 400);
	}

	const templateIds = (emailTemplates ?? []).map((template) => template.id).filter(Boolean);
	if (templateIds.length) {
		const { error: deliveriesError } = await writeSupabase
			.from('activity_email_deliveries')
			.delete()
			.in('template_id', templateIds);
		if (deliveriesError) {
			console.error('Unable to delete ride email deliveries', deliveriesError);
			return invalid(deliveriesError.message, 400);
		}
	}

	/** @type {any} */
	const deletions = [
		['activity_email_templates', 'activity_event_id'],
		['activity_rsvps', 'activity_event_id'],
		['activity_occurrences', 'activity_event_id'],
		['activity_recurrence_exclusions', 'activity_event_id'],
		['activity_recurrence_rules', 'activity_event_id'],
		['activity_hosts', 'activity_event_id'],
		['activity_x_ride_difficulty_levels', 'activity_event_id'],
		['activity_x_riding_disciplines', 'activity_event_id'],
		['ride_details', 'activity_event_id'],
		['activity_events', 'id']
	];

	for (const [table, column] of deletions) {
		const { error } = await writeSupabase.from(table).delete().eq(column, rideId);
		if (error) {
			console.error(`Unable to delete ride rows from ${table}`, error);
			return invalid(error.message, 400);
		}
	}

	return json({ data: { deleted: true, rideId } });
}
