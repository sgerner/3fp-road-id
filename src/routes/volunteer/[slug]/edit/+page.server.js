import { loadActiveEventSponsorshipRequest } from '#lib/server/eventSponsorships';
import { loadHostGroupDirectory } from '#lib/server/hostGroupDirectory';
import { fetchSingle, fetchList } from '#lib/server/internalApi';
import { redirect, error } from '@sveltejs/kit';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { loadVolunteerEventBundle } from '#lib/server/volunteerEventBundle.js';
import { listVolunteerEvents } from '#lib/services/volunteers';

export const load = async ({ params, cookies, fetch, url }) => {
	const slug = params.slug?.trim();
	if (!slug) throw error(404, 'Volunteer event not found');

	const { accessToken, user: currentUser } = await resolveVerifiedSession(cookies);
	const userId = currentUser?.id ?? null;
	if (!userId) {
		throw redirect(
			303,
			`/volunteer/${slug}?auth=required&returnTo=${encodeURIComponent(url.pathname + url.search)}`
		);
	}

	const eventResponse = await listVolunteerEvents({
		fetch,
		query: {
			slug: `eq.${slug}`,
			single: 'true'
		}
	});
	const eventRecord = eventResponse?.data ?? eventResponse ?? null;
	if (!eventRecord?.id) throw error(404, 'Volunteer event not found');

	const eventId = eventRecord.id;

	let isAdmin = false;
	try {
		const profileRow = await fetchSingle(fetch, 'profiles', {
			user_id: `eq.${userId}`,
			select: 'admin',
			single: 'true'
		});
		isAdmin = !!profileRow?.admin;
	} catch (err) {
		console.warn('Failed to load profile for volunteer edit permissions', err);
		isAdmin = false;
	}

	const hostUserId = eventRecord.host_user_id ?? eventRecord.hostUserId ?? null;
	const creatorId = eventRecord.created_by_user_id ?? eventRecord.createdByUserId ?? null;
	const hostGroupId = eventRecord.host_group_id ?? eventRecord.hostGroupId ?? null;

	const isHostUser = hostUserId && hostUserId === userId;
	const isCreator = creatorId && creatorId === userId;

	let canManage = isAdmin || isHostUser || isCreator;

	if (!canManage && eventId) {
		try {
			const eventHostRows = await fetchList(fetch, 'v-volunteer-event-hosts-with-profiles', {
				event_id: `eq.${eventId}`,
				user_id: `eq.${userId}`
			});
			if (eventHostRows.some((row) => row?.user_id === userId)) {
				canManage = true;
			}
		} catch (err) {
			console.warn('Failed to check volunteer event host permissions', err);
		}
	}

	if (!canManage && hostGroupId) {
		try {
			const membershipRows = await fetchList(fetch, 'group-members', {
				group_id: `eq.${hostGroupId}`,
				user_id: `eq.${userId}`,
				role: 'in.(owner,admin)'
			});
			if (membershipRows.some((row) => row?.user_id === userId)) {
				canManage = true;
			}
		} catch (err) {
			console.warn('Failed to check group ownership permissions', err);
		}
	}

	if (!canManage) {
		throw redirect(303, `/volunteer/${slug}?auth=forbidden`);
	}

	const { opportunities, customQuestions, eventEmails } = await loadVolunteerEventBundle(
		fetch,
		eventId,
		{
			includeEmails: true,
			emailOrder: 'send_offset_minutes.asc',
			includeSignups: false,
			errorMode: 'throw'
		}
	);

	const supabaseReq = createRequestSupabaseClient(accessToken);
	const [directory, eventTypes, activeSponsorshipRequest] = await Promise.all([
		loadHostGroupDirectory({
			supabase: supabaseReq,
			userId,
			isAdmin,
			allowSiteAdmin: true
		}),
		fetchList(fetch, 'volunteer-event-types', {
			select: 'slug,event_type,description',
			order: 'event_type.asc'
		}).catch((err) => {
			console.warn('Failed to load volunteer event types for edit page', err);
			return [];
		}),
		loadActiveEventSponsorshipRequest({ volunteerEventId: eventId }).catch(() => null)
	]);

	return {
		event: eventRecord,
		opportunities,
		customQuestions,
		eventEmails,
		hostGroups: directory.hostGroups,
		eventTypes: eventTypes ?? [],
		ownerGroupIds: directory.managedGroupIds,
		activeSponsorshipRequest,
		currentUser,
		isAdmin,
		returnTo: url.pathname + url.search
	};
};
