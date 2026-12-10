import { error } from '@sveltejs/kit';
import {
	loadVolunteerSponsorshipPreview,
	verifyPendingSponsorshipPreview
} from '#lib/server/eventSponsorships';
import { loadRiderSafetyState, reconcileRiderSafetyData } from '#lib/server/roadIdProfile';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import {
	buildVolunteerSignupStats,
	loadVolunteerEventBundle,
	loadVolunteerShiftSignupCounts
} from '#lib/server/volunteerEventBundle.js';
import { resolveFlagshipPublicHostGroup } from '#lib/microsites/threeFeetPlease.js';
function buildQuery(params) {
	const search = new URLSearchParams();
	if (params && typeof params === 'object') {
		for (const [key, value] of Object.entries(params)) {
			if (value === null || value === undefined) continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item === null || item === undefined) continue;
					search.append(key, String(item));
				}
				continue;
			}
			search.set(key, String(value));
		}
	}
	const qs = search.toString();
	return qs ? `?${qs}` : '';
}

async function callApi(fetchFn, resource, params) {
	const qs = buildQuery(params);
	const res = await fetchFn(`/api/v1/${resource}${qs}`);
	let payload = null;
	try {
		payload = await res.json();
	} catch {
		payload = null;
	}
	if (!res.ok) {
		const message = payload?.error || `Failed to load ${resource}`;
		throw error(res.status || 500, message);
	}
	return payload ?? {};
}

async function fetchSingle(fetchFn, resource, params) {
	const response = await callApi(fetchFn, resource, params);
	return response?.data ?? null;
}

async function fetchList(fetchFn, resource, params) {
	const response = await callApi(fetchFn, resource, params);
	const data = response?.data;
	if (Array.isArray(data)) return data;
	if (data === null || data === undefined) return [];
	return [data];
}

function computeEventFinished(event, now = new Date()) {
	const eventStartDate = event?.event_start ? new Date(event.event_start) : null;
	const eventEndDate = event?.event_end ? new Date(event.event_end) : null;
	return Boolean(
		(eventEndDate && !Number.isNaN(eventEndDate.getTime()) && eventEndDate < now) ||
		(!eventEndDate &&
			eventStartDate &&
			!Number.isNaN(eventStartDate.getTime()) &&
			eventStartDate < now)
	);
}

/**
 * @param {any} eventContext
 * @param {{ hydrateBundle?: boolean }} [options]
 */
export async function _loadVolunteerEvent(
	{ params, fetch, cookies, url, setHeaders },
	{ hydrateBundle = true } = {}
) {
	const slug = params.slug?.trim();
	if (!slug) throw error(404, 'Volunteer event not found');

	let privateNoStoreApplied = false;
	const markPrivateNoStore = () => {
		if (!privateNoStoreApplied) {
			if (typeof setHeaders === 'function') {
				setHeaders({ 'cache-control': 'private, no-store' });
			}
			privateNoStoreApplied = true;
		}
	};

	const { accessToken, user: sessionUser } = await resolveVerifiedSession(cookies);
	if (sessionUser?.id) {
		markPrivateNoStore();
	}

	let eventResponse = null;
	try {
		eventResponse = await fetchSingle(fetch, 'volunteer-events', {
			slug: `eq.${slug}`,
			single: 'true',
			select: '*,host_group:host_group_id(*)'
		});
	} catch (err) {
		if (err?.status === 404 && sessionUser?.id) {
			const userSupabase = accessToken ? createRequestSupabaseClient(accessToken) : null;
			const previewAuth = await verifyPendingSponsorshipPreview({
				supabase: userSupabase,
				userId: sessionUser.id,
				eventType: 'volunteer',
				slug
			});
			if (previewAuth?.event?.id) {
				const previewData = await loadVolunteerSponsorshipPreview({
					eventId: previewAuth.event.id
				});
				if (previewData) {
					markPrivateNoStore();
					return {
						...previewData,
						user: { ...sessionUser },
						profile: null,
						returnTo: url.pathname + url.search,
						eventFinished: computeEventFinished(previewData.event),
						sponsorshipPreviewRequest: previewAuth.request ?? null
					};
				}
			}
		}
		throw err;
	}

	if (!eventResponse) throw error(404, 'Volunteer event not found');

	const rawHostGroupId =
		typeof eventResponse?.host_group_id === 'string' ||
		typeof eventResponse?.host_group_id === 'number'
			? eventResponse.host_group_id
			: (eventResponse?.host_group_id?.id ?? eventResponse?.host_group?.id ?? null);
	const hostGroupDetails =
		eventResponse?.host_group ??
		(eventResponse?.host_group_id && typeof eventResponse.host_group_id === 'object'
			? eventResponse.host_group_id
			: null);
	const event = {
		...eventResponse,
		host_group_details: hostGroupDetails,
		host_group_id: rawHostGroupId
	};

	const eventFinished = computeEventFinished(event);

	const eventContactEmail =
		event?.contact_email?.trim?.() ||
		event?.contactEmail?.trim?.() ||
		event?.contactEmailAddress?.trim?.() ||
		'';

	let organizerEmail = eventContactEmail || '';

	if (!organizerEmail && event?.host_user_id) {
		try {
			const hostProfile = await fetchSingle(fetch, 'profiles', {
				user_id: `eq.${event.host_user_id}`,
				select: 'email',
				single: 'true'
			});
			organizerEmail = hostProfile?.email?.trim?.() || '';
		} catch (err) {
			if (err?.status !== 404 && err?.status !== 403) {
				throw err;
			}
			organizerEmail = '';
		}
	}

	const eventStatus = event.status ?? event.volunteer_event_status ?? null;
	const isDraft = !eventStatus || eventStatus === 'draft';
	if (isDraft) {
		markPrivateNoStore();
	}
	let authRequired = false;
	let draftForbidden = false;
	let canManageEvent = false;
	let isSponsorshipPreview = false;
	let sponsorshipPreviewRequest = null;

	let hostGroup = null;

	if (event.host_group_id) {
		hostGroup = await fetchSingle(fetch, 'groups', {
			id: `eq.${event.host_group_id}`,
			single: 'true'
		}).catch((err) => {
			if (err?.status === 403 || err?.status === 404) return null;
			throw err;
		});
		if (!hostGroup) {
			hostGroup = resolveFlagshipPublicHostGroup(event.host_group_id);
		}
	}

	let eventType = null;
	if (event.event_type_slug) {
		try {
			eventType = await fetchSingle(fetch, 'volunteer-event-types', {
				slug: `eq.${event.event_type_slug}`,
				single: 'true'
			});
		} catch (err) {
			if (err?.status !== 403 && err?.status !== 404) throw err;
			eventType = null;
		}
	}

	/** @type {any[]} */
	let opportunities = [];
	/** @type {any[]} */
	let customQuestions = [];
	/** @type {any[]} */
	let signups = [];
	/** @type {any[]} */
	let signupShifts = [];
	/** @type {any[]} */
	let signupResponses = [];
	/** @type {any[]} */
	let profiles = [];

	if (hydrateBundle) {
		const bundle = await loadVolunteerEventBundle(fetch, event.id, {
			includeEmails: false,
			includeSignups: true,
			errorMode: 'sveltekit'
		});
		opportunities = bundle.opportunities;
		customQuestions = bundle.customQuestions;
		signups = bundle.signups;
		signupShifts = bundle.signupShifts;
		signupResponses = bundle.signupResponses;
		profiles = bundle.profiles;
	}

	const user = sessionUser && sessionUser.id ? { ...sessionUser } : null;
	let profile = null;
	if (user?.id) {
		const userSupabase = accessToken ? createRequestSupabaseClient(accessToken) : null;
		const [loadedProfile, safetyState] = await Promise.all([
			fetchSingle(fetch, 'profiles', {
				user_id: `eq.${user.id}`,
				select:
					'user_id,full_name,email,phone,emergency_contact_name,emergency_contact_phone,admin',
				single: 'true'
			}).catch((err) => {
				console.warn('Failed to load session profile for volunteer event', err);
				return null;
			}),
			userSupabase
				? loadRiderSafetyState(userSupabase, user.id).catch((err) => {
						console.warn('Failed to load safety state for volunteer event', err);
						return { roadIdProfile: null, emergencyContacts: [], claimedCodes: [] };
					})
				: Promise.resolve({ roadIdProfile: null, emergencyContacts: [], claimedCodes: [] })
		]);

		const reconciled = reconcileRiderSafetyData({
			profileRow: loadedProfile,
			roadIdRow: safetyState.roadIdProfile,
			emergencyContacts: safetyState.emergencyContacts
		});

		profile =
			loadedProfile || safetyState.roadIdProfile || reconciled.primary_emergency_contact
				? {
						...(loadedProfile ?? { user_id: user.id }),
						full_name: reconciled.full_name || loadedProfile?.full_name || null,
						phone: reconciled.phone || loadedProfile?.phone || null,
						emergency_contact_name:
							reconciled.primary_emergency_contact?.contact_name ||
							loadedProfile?.emergency_contact_name ||
							null,
						emergency_contact_phone:
							reconciled.primary_emergency_contact?.contact_phone ||
							loadedProfile?.emergency_contact_phone ||
							null
					}
				: null;

		if (user && profile?.email && !user.email) {
			user.email = profile.email;
		}
	}
	if (user && profile?.email && !user.email) {
		user.email = profile.email;
	}

	if (user?.id) {
		if (event.host_user_id && user.id === event.host_user_id) {
			canManageEvent = true;
		}
		if (!canManageEvent && event.host_group_id) {
			try {
				const ownerRows = await fetchList(fetch, 'group-members', {
					group_id: `eq.${event.host_group_id}`,
					role: 'eq.owner',
					user_id: `eq.${user.id}`
				});
				if (Array.isArray(ownerRows) && ownerRows.some((row) => row?.user_id === user.id)) {
					canManageEvent = true;
				}
			} catch (err) {
				console.warn('Error checking group owner permissions', err);
			}
		}
		if (!canManageEvent && event.id) {
			try {
				const hostRows = await fetchList(fetch, 'v-volunteer-event-hosts-with-profiles', {
					event_id: `eq.${event.id}`,
					user_id: `eq.${user.id}`
				});
				if (hostRows.some((row) => row?.user_id === user.id)) {
					canManageEvent = true;
				}
			} catch (err) {
				console.warn('Error checking volunteer event host permissions', err);
			}
		}
		if (!canManageEvent && profile?.admin) {
			canManageEvent = true;
		}
	}

	if (isDraft) {
		if (!user?.id) {
			authRequired = true;
		} else if (!canManageEvent) {
			const userSupabase = accessToken ? createRequestSupabaseClient(accessToken) : null;
			const previewAuth = await verifyPendingSponsorshipPreview({
				supabase: userSupabase,
				userId: user.id,
				eventType: 'volunteer',
				eventId: event.id,
				slug
			});
			if (previewAuth) {
				isSponsorshipPreview = true;
				sponsorshipPreviewRequest = previewAuth.request ?? null;
				draftForbidden = false;
				event.contact_email = null;
				event.contact_phone = null;
				organizerEmail = '';
				signups = [];
				signupShifts = [];
				signupResponses = [];
				profiles = [];
			} else {
				draftForbidden = true;
			}
		}
	}

	const {
		shiftSignupCounts: scopedShiftSignupCounts,
		approvalCounts,
		userSignups
	} = buildVolunteerSignupStats({
		signups,
		signupShifts,
		user,
		profile,
		isSponsorshipPreview
	});

	let shiftSignupCounts = scopedShiftSignupCounts;
	const isPublished =
		String(eventStatus ?? '')
			.trim()
			.toLowerCase() === 'published';
	if (
		hydrateBundle &&
		isPublished &&
		!isDraft &&
		!isSponsorshipPreview &&
		!draftForbidden &&
		!authRequired
	) {
		const eventShiftIds = opportunities.flatMap((opportunity) =>
			Array.isArray(opportunity?.shifts)
				? opportunity.shifts
						.map((shift) => shift?.id)
						.filter((id) => id !== null && id !== undefined)
				: []
		);
		if (eventShiftIds.length > 0) {
			const aggregatedCounts = await loadVolunteerShiftSignupCounts(eventShiftIds);
			if (aggregatedCounts) {
				shiftSignupCounts = aggregatedCounts;
			}
		}
	}

	return {
		event,
		hostGroup,
		eventType,
		opportunities,
		customQuestions,
		signups,
		signupShifts,
		signupResponses,
		profiles,
		shiftSignupCounts,
		approvalCounts,
		user,
		profile: isSponsorshipPreview ? null : profile,
		userSignups,
		returnTo: url.pathname + url.search,
		authRequired,
		draftForbidden,
		canManage: canManageEvent,
		canManageEvent,
		isSponsorshipPreview,
		sponsorshipPreviewRequest,
		organizerEmail,
		eventFinished
	};
}

export const load = (event) => _loadVolunteerEvent(event);
