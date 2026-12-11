import { error, redirect } from '@sveltejs/kit';
import {
	canManageActivity,
	getActivityClient,
	loadRideBySlug,
	loadRideLookups
} from '#lib/server/activities';
import { loadActiveEventSponsorshipRequest } from '#lib/server/eventSponsorships';
import { loadHostGroupDirectory } from '#lib/server/hostGroupDirectory';

export const load = async ({ params, cookies, url, setHeaders }) => {
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) {
		throw redirect(
			303,
			`/ride/${params.slug}?auth=required&returnTo=${encodeURIComponent(url.pathname + url.search)}`
		);
	}

	let ride = null;
	try {
		ride = await loadRideBySlug(supabase, params.slug, {
			includeTemplates: true,
			includePrivateProfiles: true,
			includePrivateRsvps: true,
			rsvpViewerId: user.id
		});
	} catch (err) {
		console.error('Unable to load manage ride page', err);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(503, 'This ride is temporarily unavailable. Please try again in a moment.');
	}
	if (!ride) throw error(404, 'Ride not found');

	let canManageResult = false;
	try {
		canManageResult = await canManageActivity(supabase, ride.activity.id);
	} catch (err) {
		console.error('Unable to verify manage ride permissions', err);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(503, 'This ride is temporarily unavailable. Please try again in a moment.');
	}
	if (!canManageResult) throw redirect(303, `/ride/${params.slug}?auth=forbidden`);

	const [lookups, directory, activeSponsorshipRequest] = await Promise.all([
		loadRideLookups(supabase),
		loadHostGroupDirectory({
			supabase,
			userId: user.id,
			allowSiteAdmin: false
		}),
		loadActiveEventSponsorshipRequest({ activityEventId: ride.activity.id }).catch(() => null)
	]);

	return {
		ride,
		currentUser: user,
		hostGroups: directory.hostGroups,
		activeSponsorshipRequest,
		...lookups
	};
};
