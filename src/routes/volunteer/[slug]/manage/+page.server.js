import { fetchList, fetchSingle } from '#lib/server/internalApi';
import {
	buildVolunteerSignupStats,
	loadVolunteerEventBundle
} from '#lib/server/volunteerEventBundle.js';
import { error, redirect } from '@sveltejs/kit';
import { _loadVolunteerEvent } from '../+page.server.js';

/**
 * @param {any} [pathname]
 * @param {any} [search]
 */
function encodeReturnTo(pathname = '', search = '') {
	const value = `${pathname}${search}`;
	return encodeURIComponent(value);
}

export const load = async (event) => {
	const baseData = await _loadVolunteerEvent(/** @type {any} */ (event), {
		hydrateBundle: false
	});
	const slug = event.params.slug ?? '';
	const returnTo = `${event.url.pathname}${event.url.search}`;

	if (!baseData?.user?.id) {
		throw redirect(
			303,
			`/volunteer/${slug}?auth=required&returnTo=${encodeReturnTo(event.url.pathname, event.url.search)}`
		);
	}

	if (!baseData?.canManageEvent) {
		throw redirect(303, `/volunteer/${slug}?auth=forbidden`);
	}

	const eventId = baseData?.event?.id;
	let eventDetails = baseData?.event ?? null;
	/** @type {any} */
	let eventHosts = [];
	/** @type {any} */
	let groupOwners = [];
	/** @type {any} */
	let primaryHost = null;

	if (eventDetails?.host_user_id) {
		primaryHost = await fetchSingle(event.fetch, 'profiles', {
			user_id: `eq.${eventDetails.host_user_id}`,
			select: 'user_id,email,full_name',
			single: 'true'
		});
	}

	if (eventDetails?.host_group_id) {
		groupOwners = await fetchList(event.fetch, 'group-members', {
			group_id: `eq.${eventDetails.host_group_id}`,
			role: 'eq.owner',
			select: 'user_id,profile:profiles(email)'
		});
	}
	if (eventDetails?.id) {
		eventHosts = await fetchList(event.fetch, 'v-volunteer-event-hosts-with-profiles', {
			event_id: `eq.${eventDetails.id}`
		});
	}
	if (!primaryHost && eventDetails?.host_user_id) {
		primaryHost = { user_id: eventDetails.host_user_id };
	}

	if (!eventDetails && slug) {
		eventDetails = await fetchSingle(event.fetch, 'volunteer-events', {
			slug: `eq.${slug}`,
			single: 'true'
		});
	}

	let bundle;
	try {
		bundle = await loadVolunteerEventBundle(event.fetch, eventId ?? eventDetails?.id, {
			includeEmails: true,
			emailOrder: 'created_at.desc',
			includeSignups: true,
			signupsOrder: 'created_at.asc',
			signupResponsesOrder: 'created_at.asc',
			errorMode: 'warn'
		});
	} catch (err) {
		const rawStatus = Number(/** @type {any} */ (err)?.status);
		const status =
			Number.isInteger(rawStatus) && rawStatus >= 500 && rawStatus <= 599 ? rawStatus : 502;
		const detail =
			(typeof (/** @type {any} */ (err)?.body?.message) === 'string' &&
				/** @type {any} */ (err).body.message) ||
			(err instanceof Error && err.message) ||
			'';
		console.error('Unable to load complete volunteer roster', {
			slug,
			eventId: eventId ?? eventDetails?.id ?? null,
			status,
			detail: detail || undefined,
			err
		});
		throw error(status, {
			message:
				'Unable to load the complete volunteer roster right now. Please try again in a moment.',
			isPublic: true
		});
	}

	const {
		opportunities,
		customQuestions,
		eventEmails,
		signups,
		signupShifts,
		signupResponses,
		profiles: volunteerProfiles
	} = bundle;

	const { shiftSignupCounts, approvalCounts, userSignups } = buildVolunteerSignupStats({
		signups,
		signupShifts,
		user: baseData?.user ?? null,
		profile: baseData?.profile ?? null
	});

	return {
		...baseData,
		event: eventDetails ?? baseData?.event ?? null,
		opportunities,
		customQuestions,
		signups,
		signupShifts,
		signupResponses,
		profiles: volunteerProfiles,
		shiftSignupCounts,
		approvalCounts,
		userSignups,
		eventEmails,
		eventHosts,
		groupOwners,
		primaryHost,
		returnTo
	};
};
