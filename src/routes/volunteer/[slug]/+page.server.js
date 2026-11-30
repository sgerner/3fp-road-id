import { error } from '@sveltejs/kit';
import {
	loadVolunteerSponsorshipPreview,
	verifyPendingSponsorshipPreview
} from '#lib/server/eventSponsorships';
import { loadRiderSafetyState, reconcileRiderSafetyData } from '#lib/server/roadIdProfile';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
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

function unique(array) {
	return Array.from(new Set(array.filter(Boolean)));
}

function chunk(array, size) {
	if (!Array.isArray(array) || size <= 0) return [array];
	const result = [];
	for (let i = 0; i < array.length; i += size) {
		result.push(array.slice(i, i + size));
	}
	return result;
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

export const load = async ({ params, fetch, cookies, url, setHeaders }) => {
	const slug = params.slug?.trim();
	if (!slug) throw error(404, 'Volunteer event not found');

	let privateNoStoreApplied = false;
	const markPrivateNoStore = () => {
		if (!privateNoStoreApplied) {
			setHeaders({ 'cache-control': 'private, no-store' });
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
			select: '*,host_group_id(*)'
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

	const event = {
		...eventResponse,
		host_group_details: eventResponse?.host_group_id ?? null,
		host_group_id: eventResponse?.host_group_id?.id ?? null
	};

	if (!event) throw error(404, 'Volunteer event not found');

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
			if (err?.status === 403) return null;
			throw err;
		});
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

	const [opportunityRecords, customQuestions] = await Promise.all([
		fetchList(fetch, 'volunteer-opportunities', {
			event_id: `eq.${event.id}`,
			order: 'title.asc'
		}),
		fetchList(fetch, 'volunteer-custom-questions', {
			event_id: `eq.${event.id}`,
			order: 'position.asc'
		})
	]);

	const opportunities = await Promise.all(
		opportunityRecords.map(async (opportunity) => {
			const shifts = await fetchList(fetch, 'volunteer-opportunity-shifts', {
				opportunity_id: `eq.${opportunity.id}`,
				order: 'starts_at.asc'
			});
			return { ...opportunity, shifts };
		})
	);

	let signups = [];
	try {
		signups = await fetchList(fetch, 'volunteer-signups', {
			event_id: `eq.${event.id}`
		});
	} catch (err) {
		if (err?.status !== 403) throw err;
		signups = [];
	}

	let signupIds = unique(signups.map((s) => s.id));
	let signupShifts = [];
	let signupResponses = [];
	if (signupIds.length) {
		try {
			const batches = chunk(signupIds, 20);
			const responses = await Promise.all(
				batches.map((batch) =>
					fetchList(fetch, 'volunteer-signup-shifts', {
						signup_id: `in.(${batch.join(',')})`
					})
				)
			);
			signupShifts = responses.flat();
			const responseBatches = await Promise.all(
				batches.map((batch) =>
					fetchList(fetch, 'volunteer-signup-responses', {
						signup_id: `in.(${batch.join(',')})`
					})
				)
			);
			signupResponses = responseBatches.flat();
		} catch (err) {
			if (err?.status !== 403) throw err;
			signupShifts = [];
			signupResponses = [];
		}
	}

	let profiles = [];
	const volunteerUserIds = unique(
		signups.map(
			(signup) =>
				signup?.volunteer_user_id ??
				signup?.volunteerUserId ??
				signup?.user_id ??
				signup?.userId ??
				null
		)
	);
	if (volunteerUserIds.length) {
		try {
			const batches = chunk(volunteerUserIds, 20);
			const responses = await Promise.all(
				batches.map((batch) =>
					fetchList(fetch, 'profiles', {
						user_id: `in.(${batch.join(',')})`,
						select:
							'id,user_id,full_name,email,phone,emergency_contact_name,emergency_contact_phone'
					})
				)
			);
			profiles = responses.flat();
		} catch (err) {
			if (err?.status !== 403) throw err;
			profiles = [];
		}
	}

	const shiftSignupCounts = signupShifts.reduce((acc, row) => {
		const shiftId = row?.shift_id ?? row?.volunteer_shift_id ?? row?.shiftId;
		if (!shiftId) return acc;
		if (!acc[shiftId]) {
			acc[shiftId] = { approved: 0, waitlisted: 0 };
		}

		if (row.status === 'approved') {
			acc[shiftId].approved += 1;
		} else if (row.status === 'waitlisted') {
			acc[shiftId].waitlisted += 1;
		}
		return acc;
	}, {});

	const approvalCounts = signupShifts.reduce(
		(acc, shift) => {
			if (shift?.status === 'approved' || shift?.status === 'confirmed') acc.confirmed += 1;
			if (shift?.status === 'pending') acc.pending += 1;
			return acc;
		},
		{ confirmed: 0, pending: 0 }
	);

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

	const userEmail = user?.email ?? profile?.email ?? null;
	const userSignups =
		user && !isSponsorshipPreview
			? signups.filter((signup) => {
					if (!signup) return false;
					if (signup.volunteer_user_id && signup.volunteer_user_id === user.id) return true;
					return userEmail && signup.volunteer_email && signup.volunteer_email === userEmail;
				})
			: [];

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
		shiftSignupCounts: isSponsorshipPreview ? {} : shiftSignupCounts,
		approvalCounts: isSponsorshipPreview ? { confirmed: 0, pending: 0 } : approvalCounts,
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
};
