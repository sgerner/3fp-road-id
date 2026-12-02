import { canManageActivity } from '#lib/server/activities.js';
import { sendServerEmail } from '#lib/server/email.js';
import {
	canUserManageGroupCore,
	canUserManageVolunteerEventCore,
	cancelEventSponsorshipRequestCore,
	cancelPendingSponsorshipRequestsForEventCore,
	createOrUpdateEventSponsorshipRequestCore,
	listGroupSponsorshipRequestsCore,
	loadActiveEventSponsorshipRequestCore,
	loadVolunteerSponsorshipPreviewCore,
	resolveUpdatedRideHostUserId,
	reviewEventSponsorshipRequestCore,
	sanitizeRideSponsorshipPreview,
	shouldAuthorizeRideHostGroupChange,
	verifyPendingSponsorshipPreviewCore
} from '#lib/server/eventSponsorshipsCore.js';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin.js';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient.js';

export {
	canUserManageGroupCore as canUserManageGroup,
	canUserManageVolunteerEventCore as canUserManageVolunteerEvent,
	resolveUpdatedRideHostUserId,
	sanitizeRideSponsorshipPreview,
	shouldAuthorizeRideHostGroupChange
};

/** @param {Parameters<typeof verifyPendingSponsorshipPreviewCore>[0]} [options] */
export function verifyPendingSponsorshipPreview(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return verifyPendingSponsorshipPreviewCore({ ...rest, serviceSupabase });
}

/** @param {Parameters<typeof loadVolunteerSponsorshipPreviewCore>[0]} [options] */
export function loadVolunteerSponsorshipPreview(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return loadVolunteerSponsorshipPreviewCore({ ...rest, serviceSupabase });
}

/** @param {Parameters<typeof loadActiveEventSponsorshipRequestCore>[0]} [options] */
export function loadActiveEventSponsorshipRequest(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return loadActiveEventSponsorshipRequestCore({ ...rest, serviceSupabase });
}

/** @param {Parameters<typeof cancelPendingSponsorshipRequestsForEventCore>[0]} [options] */
export function cancelPendingSponsorshipRequestsForEvent(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return cancelPendingSponsorshipRequestsForEventCore({ ...rest, serviceSupabase });
}

/** @param {Parameters<typeof createOrUpdateEventSponsorshipRequestCore>[0]} [options] */
export function createOrUpdateEventSponsorshipRequest(options = {}) {
	const {
		serviceSupabase = createServiceSupabaseClient(),
		canManageRideFn = options.supabase ? canManageActivity : null,
		sendEmailFn = sendServerEmail,
		publicOrigin = getConfiguredPublicOrigin(),
		...rest
	} = options;
	return createOrUpdateEventSponsorshipRequestCore({
		...rest,
		serviceSupabase,
		canManageRideFn,
		sendEmailFn,
		publicOrigin
	});
}

/** @param {Parameters<typeof cancelEventSponsorshipRequestCore>[0]} [options] */
export function cancelEventSponsorshipRequest(options = {}) {
	const {
		serviceSupabase = createServiceSupabaseClient(),
		canManageRideFn = options.supabase ? canManageActivity : null,
		...rest
	} = options;
	return cancelEventSponsorshipRequestCore({
		...rest,
		serviceSupabase,
		canManageRideFn
	});
}

/** @param {Parameters<typeof listGroupSponsorshipRequestsCore>[0]} [options] */
export function listGroupSponsorshipRequests(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return listGroupSponsorshipRequestsCore({ ...rest, serviceSupabase });
}

/** @param {Parameters<typeof reviewEventSponsorshipRequestCore>[0]} [options] */
export function reviewEventSponsorshipRequest(options = {}) {
	const {
		serviceSupabase = createServiceSupabaseClient(),
		sendEmailFn = sendServerEmail,
		publicOrigin = getConfiguredPublicOrigin(),
		...rest
	} = options;
	return reviewEventSponsorshipRequestCore({
		...rest,
		serviceSupabase,
		sendEmailFn,
		publicOrigin
	});
}
