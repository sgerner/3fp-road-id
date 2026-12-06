import { json } from '@sveltejs/kit';
import { DEFAULT_RIDE_EMAIL_TEMPLATES } from '#lib/rides/constants';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import {
	getActivityClient,
	loadRideBySlug,
	normalizeExternalEventUrl
} from '#lib/server/activities';

function invalid(message, status = 400) {
	return json({ error: message }, { status });
}

export async function POST({ params, cookies }) {
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) return invalid('Authentication required.', 401);

	const ride = await loadRideBySlug(supabase, params.slug, { includeTemplates: false }).catch(
		(error) => {
			console.error('Unable to load ride for claim', error);
			return null;
		}
	);
	if (!ride?.activity?.id) return invalid('Ride not found.', 404);

	if (ride.activity.host_user_id || ride.activity.host_group_id) {
		return invalid('Ride already has a host.', 409);
	}

	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		return invalid('Ride claiming is not configured.', 500);
	}

	const nowIso = new Date().toISOString();
	const { data: updatedRide, error } = await serviceSupabase
		.from('activity_events')
		.update({
			host_user_id: user.id,
			updated_at: nowIso
		})
		.eq('id', ride.activity.id)
		.is('host_user_id', null)
		.is('host_group_id', null)
		.select('id,slug')
		.maybeSingle();

	if (error) {
		console.error('Unable to claim ride', error);
		return invalid(error.message, 400);
	}
	if (!updatedRide?.id) {
		return invalid('Ride was already claimed.', 409);
	}

	const existingEventUrl = normalizeExternalEventUrl(
		ride.rideDetails?.external_event_url ?? ride.external_event_url
	);
	const existingGroupUrl = normalizeExternalEventUrl(ride.rideDetails?.external_group_url);
	const { error: rideDetailsError } = await serviceSupabase
		.from('ride_details')
		.update({
			external_event_url: null,
			...(existingEventUrl && !existingGroupUrl ? { external_group_url: existingEventUrl } : {}),
			updated_at: nowIso
		})
		.eq('activity_event_id', updatedRide.id);
	if (rideDetailsError) {
		console.error('Unable to update ride details on claim', rideDetailsError);
		return invalid(rideDetailsError.message, 400);
	}

	const { data: existingTemplates, error: templatesError } = await serviceSupabase
		.from('activity_email_templates')
		.select('id')
		.eq('activity_event_id', updatedRide.id);
	if (templatesError) {
		console.error('Unable to check ride email templates on claim', templatesError);
		return invalid(templatesError.message, 400);
	}
	if (!(existingTemplates ?? []).length && DEFAULT_RIDE_EMAIL_TEMPLATES.length) {
		const { error: seedTemplatesError } = await serviceSupabase
			.from('activity_email_templates')
			.insert(
				DEFAULT_RIDE_EMAIL_TEMPLATES.map((template) => ({
					activity_event_id: updatedRide.id,
					template_type: template.templateType,
					name: template.name,
					send_offset_minutes: template.sendOffsetMinutes,
					subject: template.subject,
					body: template.body,
					is_active: true
				}))
			);
		if (seedTemplatesError) {
			console.error('Unable to seed default ride email templates on claim', seedTemplatesError);
			return invalid(seedTemplatesError.message, 400);
		}
	}

	return json({ ok: true, slug: updatedRide.slug });
}
