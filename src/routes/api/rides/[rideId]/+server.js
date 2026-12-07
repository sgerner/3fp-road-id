import { json } from '@sveltejs/kit';
import {
	ensureUniqueActivitySlug,
	getActivityServiceClient,
	isValidExternalEventUrlInput,
	toZonedIso
} from '#lib/server/activities';
import { UNAUTHORIZED_HOST_GROUP_MESSAGE } from '#lib/server/apiV1Errors';
import {
	authorizeManagedRide,
	authorizeRideHostGroup,
	buildRideActivityEventFields,
	finalizeRideMutation,
	parseRideRequestJson,
	prepareRideMutationPayload,
	rideErrorResponse,
	writeRideDetails
} from '#lib/server/rideMutations';

/**
 * @param {any} event
 */
export async function PUT(event) {
	const authResult = await authorizeManagedRide(event, {
		loadErrorLabel: 'Unable to load ride for update',
		permissionErrorLabel: 'Unable to verify ride update permissions',
		forbiddenMessage: 'You do not have permission to edit this ride.'
	});
	if (!authResult.ok) return authResult.response;
	const { supabase, user, rideId, existing } = authResult;

	const rawPayload = await parseRideRequestJson(event.request);
	if (!rawPayload) return rideErrorResponse('Invalid request body.');
	if (!isValidExternalEventUrlInput(rawPayload.externalEventUrl ?? rawPayload.external_event_url)) {
		return rideErrorResponse('External registration link must be a valid http:// or https:// URL.');
	}

	const serviceSupabase = getActivityServiceClient();
	const prepared = await prepareRideMutationPayload({
		event,
		userId: user.id,
		rawPayload,
		serviceSupabase
	});
	if (!prepared.ok) return prepared.response;
	const { payload, sponsorshipGroupId } = prepared;

	const hostGroupAuth = await authorizeRideHostGroup(supabase, payload.activity.host_group_id, {
		mode: 'update',
		existingHostGroupId: existing.host_group_id
	});
	if (!hostGroupAuth.ok) return hostGroupAuth.response;

	const nowIso = new Date().toISOString();
	const slug = await ensureUniqueActivitySlug(
		supabase,
		payload.activity.slug || payload.activity.title || existing.slug,
		rideId
	);
	const rawCutoffStart = rawPayload?.cutoffStart ?? null;

	const activityPatch = buildRideActivityEventFields({
		mode: 'update',
		activity: payload.activity,
		existing,
		userId: user.id,
		slug,
		nowIso,
		sponsorshipGroupId
	});

	const { data: updatedActivity, error: activityError } = await supabase
		.from('activity_events')
		.update(activityPatch)
		.eq('id', rideId)
		.select('*')
		.single();
	if (activityError) {
		console.error('Unable to update ride', activityError);
		if (String(activityError.code || '') === '42501') {
			return rideErrorResponse(UNAUTHORIZED_HOST_GROUP_MESSAGE, 403);
		}
		return rideErrorResponse(activityError.message, 400);
	}

	const { error: rideError } = await writeRideDetails({
		writeClient: supabase,
		mode: 'update',
		activityEventId: rideId,
		rideFields: payload.ride,
		nowIso
	});
	if (rideError) {
		console.error('Unable to update ride details', rideError);
		return rideErrorResponse(rideError.message, 400);
	}

	const cutoffStart = rawCutoffStart ? toZonedIso(rawCutoffStart, updatedActivity.timezone) : null;
	const explicitHostIds = Array.isArray(rawPayload?.hostUserIds)
		? rawPayload.hostUserIds
		: Array.isArray(rawPayload?.host_user_ids)
			? rawPayload.host_user_ids
			: undefined;

	return finalizeRideMutation({
		mode: 'update',
		order: 'update',
		writeClient: supabase,
		supabase,
		serviceSupabase,
		user,
		activityEventId: rideId,
		slug,
		nowIso,
		prepared,
		scheduleActivity: updatedActivity,
		cutoffStart,
		hostIds: explicitHostIds,
		includeSponsorshipWarning: true,
		allowCancelPending: true,
		status: 200,
		fetchImpl: event.fetch
	});
}

/**
 * @param {any} event
 */
export async function DELETE(event) {
	const authResult = await authorizeManagedRide(event, {
		loadErrorLabel: 'Unable to load ride for delete',
		permissionErrorLabel: 'Unable to verify ride delete permissions',
		forbiddenMessage: 'You do not have permission to delete this ride.'
	});
	if (!authResult.ok) return authResult.response;
	const { rideId } = authResult;

	const writeSupabase = getActivityServiceClient();
	if (!writeSupabase) return rideErrorResponse('Ride deletion is not configured.', 500);

	const { data: emailTemplates, error: emailTemplatesError } = await writeSupabase
		.from('activity_email_templates')
		.select('id')
		.eq('activity_event_id', rideId);
	if (emailTemplatesError) {
		console.error('Unable to load ride email templates for delete', emailTemplatesError);
		return rideErrorResponse(emailTemplatesError.message, 400);
	}

	const templateIds = (emailTemplates ?? []).map((template) => template.id).filter(Boolean);
	if (templateIds.length) {
		const { error: deliveriesError } = await writeSupabase
			.from('activity_email_deliveries')
			.delete()
			.in('template_id', templateIds);
		if (deliveriesError) {
			console.error('Unable to delete ride email deliveries', deliveriesError);
			return rideErrorResponse(deliveriesError.message, 400);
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
			return rideErrorResponse(error.message, 400);
		}
	}

	return json({ data: { deleted: true, rideId } });
}
