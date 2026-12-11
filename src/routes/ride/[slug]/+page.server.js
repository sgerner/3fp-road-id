import { error } from '@sveltejs/kit';
import {
	getActivityClient,
	getActivityServiceClient,
	loadRideById,
	loadRideBySlug
} from '#lib/server/activities';
import {
	sanitizeRideSponsorshipPreview,
	verifyPendingSponsorshipPreview
} from '#lib/server/eventSponsorships';

export const load = async ({ params, cookies, setHeaders, url }) => {
	let cacheControlApplied = false;
	const markPrivateNoStore = () => {
		if (!cacheControlApplied) {
			setHeaders?.({ 'cache-control': 'private, no-store' });
			cacheControlApplied = true;
		}
	};
	const markErrorNoStore = () => {
		if (!cacheControlApplied) {
			setHeaders?.({ 'cache-control': 'no-store' });
			cacheControlApplied = true;
		}
	};

	const rawOccurrenceId = url?.searchParams?.get('occurrenceId');
	const initialOccurrenceId = rawOccurrenceId ? rawOccurrenceId.trim() || null : null;

	const { supabase, user } = await getActivityClient(cookies);
	if (user?.id) markPrivateNoStore();

	let ride = null;
	try {
		ride = await loadRideBySlug(supabase, params.slug, {
			rsvpViewerId: user?.id ?? null
		});
	} catch (err) {
		console.error('Unable to load ride page', err);
		markErrorNoStore();
		throw error(503, 'This ride is temporarily unavailable. Please try again in a moment.');
	}

	if (!ride && user?.id) {
		const serviceSupabase = getActivityServiceClient();
		const previewAuth = await verifyPendingSponsorshipPreview({
			supabase,
			serviceSupabase,
			userId: user.id,
			eventType: 'ride',
			slug: params.slug
		});
		if (previewAuth?.event?.id && serviceSupabase) {
			let rawPreviewRide = null;
			try {
				rawPreviewRide = await loadRideById(serviceSupabase, previewAuth.event.id, {
					includeTemplates: false,
					includePrivateProfiles: false,
					includePrivateRsvps: false,
					includeSeriesSiblings: false,
					rsvpViewerId: undefined
				});
			} catch (err) {
				console.error('Unable to load sponsorship preview ride', err);
				markErrorNoStore();
				throw error(503, 'This ride is temporarily unavailable. Please try again in a moment.');
			}
			const previewRide = sanitizeRideSponsorshipPreview(rawPreviewRide);
			if (previewRide) {
				markPrivateNoStore();
				return {
					ride: previewRide,
					initialOccurrenceId,
					currentUser: user ?? null,
					canManage: false,
					isSponsorshipPreview: true,
					draftForbidden: false,
					sponsorshipPreviewRequest: previewAuth.request ?? null
				};
			}
		}
	}

	if (!ride) throw error(404, 'Ride not found');
	if (ride.activity?.status === 'draft') {
		markPrivateNoStore();
	}

	return {
		ride,
		initialOccurrenceId,
		currentUser: user ?? null,
		canManage: ride.canManageRsvps,
		isSponsorshipPreview: false,
		draftForbidden: false,
		sponsorshipPreviewRequest: null
	};
};
