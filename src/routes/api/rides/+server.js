import { json } from '@sveltejs/kit';
import {
	ensureUniqueActivitySlug,
	getActivityClient,
	getActivityServiceClient,
	insertRideDetailsCompat,
	isValidExternalEventUrlInput
} from '#lib/server/activities';
import { queryPublishedUpcomingRides } from '#lib/server/rideDirectory';
import {
	authorizeRideHostGroup,
	buildRideActivityEventFields,
	finalizeRideMutation,
	parseRideRequestJson,
	prepareRideMutationPayload,
	rideErrorResponse
} from '#lib/server/rideMutations';

/**
 * @param {any} param0
 */
export async function GET({ url, cookies }) {
	const { supabase } = await getActivityClient(cookies);

	try {
		const result = await queryPublishedUpcomingRides(supabase, url.searchParams);
		return json(result);
	} catch (error) {
		console.error('Unable to load rides', error);
		return rideErrorResponse(error?.message || 'Unable to load rides.', 500);
	}
}

/**
 * @param {any} event
 */
export async function POST(event) {
	const { request, cookies } = event;
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) {
		return rideErrorResponse('Authentication required.', 401);
	}
	const writeSupabase = getActivityServiceClient();
	if (!writeSupabase) {
		return rideErrorResponse('Ride creation is not configured.', 500);
	}

	const rawPayload = await parseRideRequestJson(request);
	if (!rawPayload) return rideErrorResponse('Invalid request body.');
	if (!isValidExternalEventUrlInput(rawPayload.externalEventUrl ?? rawPayload.external_event_url)) {
		return rideErrorResponse('External registration link must be a valid http:// or https:// URL.');
	}

	const prepared = await prepareRideMutationPayload({
		event,
		userId: user.id,
		rawPayload,
		serviceSupabase: writeSupabase
	});
	if (!prepared.ok) return prepared.response;
	const { payload } = prepared;

	if (!payload.activity.title) return rideErrorResponse('Ride title is required.');
	if (!payload.activity.starts_at || !payload.activity.ends_at) {
		return rideErrorResponse('Ride start and end time are required.');
	}
	if (!payload.activity.start_location_name) {
		return rideErrorResponse('Start location is required.');
	}

	const hostGroupAuth = await authorizeRideHostGroup(supabase, payload.activity.host_group_id, {
		mode: 'create'
	});
	if (!hostGroupAuth.ok) return hostGroupAuth.response;

	const nowIso = new Date().toISOString();
	const slug = await ensureUniqueActivitySlug(
		writeSupabase,
		payload.activity.slug || payload.activity.title
	);

	const activityInsert = buildRideActivityEventFields({
		mode: 'create',
		activity: payload.activity,
		userId: user.id,
		slug,
		nowIso
	});

	const { data: activity, error: activityError } = await writeSupabase
		.from('activity_events')
		.insert(activityInsert)
		.select('*')
		.single();
	if (activityError) {
		console.error('Unable to create ride', activityError);
		return rideErrorResponse(activityError.message, 400);
	}

	const { error: rideError } = await insertRideDetailsCompat(writeSupabase, {
		activity_event_id: activity.id,
		updated_at: nowIso,
		...payload.ride
	});
	if (rideError) {
		console.error('Unable to create ride details', rideError);
		return rideErrorResponse(rideError.message, 400);
	}

	return finalizeRideMutation({
		mode: 'create',
		order: 'create',
		writeClient: writeSupabase,
		supabase,
		serviceSupabase: writeSupabase,
		user,
		activityEventId: activity.id,
		slug,
		nowIso,
		prepared,
		scheduleActivity: activityInsert,
		includeSponsorshipWarning: false,
		allowCancelPending: false,
		status: 201,
		fetchImpl: event.fetch
	});
}
