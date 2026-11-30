import { json } from '@sveltejs/kit';
import {
	buildOccurrencePatch,
	canManageActivity,
	getActivityClient,
	refreshActivityNextOccurrence
} from '#lib/server/activities';

function invalid(message, status = 400) {
	return json({ error: message }, { status });
}

export async function PUT({ params, request, cookies }) {
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) return invalid('Authentication required.', 401);
	const canManage = await canManageActivity(supabase, params.rideId).catch((error) => {
		console.error('Unable to verify ride occurrence permissions', error);
		return null;
	});
	if (canManage === null) return invalid('Unable to verify ride permissions.', 400);
	if (!canManage) return invalid('You do not have permission to edit this ride.', 403);

	const payload = await request.json().catch(() => null);
	if (!payload) return invalid('Invalid request body.');

	const [{ data: activity, error: activityError }, { data: occurrence, error: occurrenceError }] =
		await Promise.all([
			supabase
				.from('activity_events')
				.select('id,timezone')
				.eq('id', params.rideId)
				.eq('activity_type', 'ride')
				.maybeSingle(),
			supabase
				.from('activity_occurrences')
				.select('*')
				.eq('id', params.occurrenceId)
				.eq('activity_event_id', params.rideId)
				.maybeSingle()
		]);
	if (activityError) {
		console.error('Unable to load ride activity for occurrence update', activityError);
		return invalid(activityError.message, 400);
	}
	if (occurrenceError) {
		console.error('Unable to load ride occurrence', occurrenceError);
		return invalid(occurrenceError.message, 400);
	}
	if (!occurrence) return invalid('Ride occurrence not found.', 404);

	const { patch, error: patchError } = buildOccurrencePatch(
		occurrence,
		payload,
		activity?.timezone
	);
	if (patchError || !patch) {
		return invalid(patchError || 'Invalid occurrence update.', 400);
	}

	const { data, error } = await supabase
		.from('activity_occurrences')
		.update(patch)
		.eq('id', params.occurrenceId)
		.select('*')
		.single();
	if (error) {
		console.error('Unable to update ride occurrence', error);
		return invalid(error.message, 400);
	}

	await refreshActivityNextOccurrence(supabase, params.rideId);
	return json({ data });
}
