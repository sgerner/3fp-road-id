import { toLocalDateTimeValue } from '#lib/calendar/zonedDateTime.js';

export { toLocalDateTimeValue };

/**
 * @param {Record<string, any> | null | undefined} occurrence
 * @param {unknown} [timezone]
 */
export function buildOccurrenceDraft(occurrence, timezone = occurrence?.timezone) {
	if (!occurrence) return null;
	return {
		id: occurrence.id,
		titleOverride: occurrence.title_override || '',
		startsAt: toLocalDateTimeValue(occurrence.starts_at, timezone),
		endsAt: toLocalDateTimeValue(occurrence.ends_at, timezone),
		status: occurrence.status,
		startLocationName: occurrence.start_location_name || '',
		startLocationAddress: occurrence.start_location_address || '',
		startLatitude: occurrence.start_latitude ?? null,
		startLongitude: occurrence.start_longitude ?? null,
		endLocationName: occurrence.end_location_name || '',
		endLocationAddress: occurrence.end_location_address || '',
		endLatitude: occurrence.end_latitude ?? null,
		endLongitude: occurrence.end_longitude ?? null
	};
}

/**
 * Partition an occurrence's RSVP list into active (`going`) and `cancelled` entries.
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 */
export function partitionOccurrenceRsvps(rsvps = []) {
	const entries = Array.isArray(rsvps) ? rsvps.filter(Boolean) : [];
	return {
		going: entries.filter((entry) => entry.status === 'going'),
		cancelled: entries.filter((entry) => entry.status === 'cancelled')
	};
}

/**
 * Filter an occurrence's RSVP list by status (`'going'` by default, or `'cancelled'`).
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 * @param {'going' | 'cancelled' | string} [statusFilter]
 */
export function filterOccurrenceRoster(rsvps = [], statusFilter = 'going') {
	const { going, cancelled } = partitionOccurrenceRsvps(rsvps);
	return statusFilter === 'cancelled' ? cancelled : going;
}

/**
 * Count unique active (`going`) participant email addresses, matching `/api/rides/[rideId]/emails`.
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 */
export function countActiveRsvpRecipients(rsvps = []) {
	const { going } = partitionOccurrenceRsvps(rsvps);
	return new Set(
		going
			.map((entry) =>
				entry?.participantEmail == null ? '' : String(entry.participantEmail).trim()
			)
			.filter(Boolean)
	).size;
}

export function buildHostGroupOptions(hostGroups = []) {
	return (hostGroups ?? []).map((group) => ({
		label: group.name || '',
		value: String(group.id),
		slug: group.slug || ''
	}));
}

export function filterHostGroupOptions(options = [], inputValue = '') {
	const query = (inputValue == null ? '' : String(inputValue)).trim().toLowerCase();
	if (!query) {
		return options;
	}
	return options.filter(
		(option) =>
			option.label?.toLowerCase().includes(query) || option.slug?.toLowerCase().includes(query)
	);
}

/**
 * Determine initial hosted vs unhosted community mode for RideEditor.
 *
 * @param {Record<string, any> | null | undefined} initialRide
 * @param {Record<string, any> | null | undefined} [initialSponsorshipRequest]
 * @returns {boolean}
 */
export function resolveInitialRideHostedMode(initialRide, initialSponsorshipRequest = null) {
	if (!initialRide?.activity) return true;
	const activity = initialRide.activity;
	return Boolean(
		activity.host_user_id ||
		activity.host_group_id ||
		initialSponsorshipRequest?.status === 'pending'
	);
}

/**
 * Apply the flat RideEditor hosting toggle, clearing organization and sponsorship
 * fields when switching to unhosted community mode while preserving any persisted
 * active sponsorship request until server-side cancellation succeeds.
 *
 * @param {{
 *   form: Record<string, any>,
 *   sponsorshipGroupId?: string,
 *   sponsorshipMessage?: string,
 *   activeSponsorshipRequest?: Record<string, any> | null,
 *   cancelPendingSponsorship?: boolean,
 *   manageMode?: boolean
 * }} state
 * @param {boolean} hosted
 * @returns {{
 *   isHostedMode: boolean,
 *   form: Record<string, any>,
 *   sponsorshipGroupId: string,
 *   sponsorshipMessage: string,
 *   activeSponsorshipRequest: Record<string, any> | null,
 *   cancelPendingSponsorship: boolean
 * }}
 */
export function applyRideHostingMode(state, hosted) {
	const persistedRequest = state.activeSponsorshipRequest ?? null;
	if (hosted) {
		return {
			isHostedMode: true,
			form: {
				...state.form,
				isHost: true
			},
			sponsorshipGroupId: state.sponsorshipGroupId || '',
			sponsorshipMessage: state.sponsorshipMessage || '',
			activeSponsorshipRequest: persistedRequest,
			cancelPendingSponsorship: false
		};
	}

	const hadPendingSponsorship = Boolean(
		persistedRequest?.status === 'pending' || state.cancelPendingSponsorship
	);
	return {
		isHostedMode: false,
		form: {
			...state.form,
			isHost: false,
			hostGroupId: ''
		},
		sponsorshipGroupId: '',
		sponsorshipMessage: '',
		activeSponsorshipRequest: persistedRequest,
		cancelPendingSponsorship: hadPendingSponsorship
	};
}

/**
 * Build the ride API payload directly from RideEditor state without overriding form.isHost.
 *
 * @param {Record<string, any>} form
 * @param {{
 *   sponsorshipGroupId?: string,
 *   sponsorshipMessage?: string,
 *   cancelPendingSponsorship?: boolean
 * }} [sponsorship]
 * @returns {Record<string, any>}
 */
export function buildRideSavePayload(
	form,
	{ sponsorshipGroupId = '', sponsorshipMessage = '', cancelPendingSponsorship = false } = {}
) {
	const normalizedSponsorshipGroupId = String(sponsorshipGroupId || '').trim();
	return {
		title: form.title,
		slug: form.slug,
		summary: form.summary,
		description: form.description,
		status: form.status,
		timezone: form.timezone,
		isHost: normalizedSponsorshipGroupId ? true : Boolean(form.isHost),
		startsAt: form.startsAt,
		endsAt: form.endsAt,
		startLocationName: form.startLocationName,
		startLocationAddress: form.startLocationAddress,
		startLatitude: form.startLatitude,
		startLongitude: form.startLongitude,
		endLocationName: form.endLocationName,
		endLocationAddress: form.endLocationAddress,
		endLatitude: form.endLatitude,
		endLongitude: form.endLongitude,
		contactEmail: form.contactEmail,
		contactPhone: form.contactPhone,
		hostGroupId: normalizedSponsorshipGroupId ? null : form.hostGroupId || null,
		sponsorshipGroupId: normalizedSponsorshipGroupId || null,
		sponsorshipMessage: normalizedSponsorshipGroupId ? sponsorshipMessage : '',
		...(cancelPendingSponsorship ? { cancelPendingSponsorship: true } : {}),
		externalEventUrl: form.externalEventUrl ?? '',
		externalOrganizerName: form.externalOrganizerName ?? '',
		imageUrls: form.imageUrls,
		participantVisibility: form.participantVisibility,
		estimatedDistanceMiles: form.estimatedDistanceMiles,
		estimatedDurationMinutes: form.estimatedDurationMinutes,
		elevationGainFeet: form.elevationGainFeet,
		paceNotes: form.paceNotes,
		isNoDrop: form.isNoDrop,
		surfaceTypes: form.surfaceTypes,
		bikeSuitability: form.bikeSuitability,
		accessibilityNotes: form.accessibilityNotes,
		waiverRequired: form.waiverRequired,
		difficultyLevelIds: form.difficultyLevelIds,
		ridingDisciplineIds: form.ridingDisciplineIds,
		recurrenceEnabled: form.recurrenceEnabled,
		recurrenceFrequency: form.recurrenceFrequency,
		recurrenceInterval: form.recurrenceInterval,
		recurrenceWeekdays: form.recurrenceWeekdays,
		recurrenceMonthPositions: form.recurrenceMonthPositions,
		recurrenceUntilOn: form.recurrenceUntilOn || null,
		exclusions: form.exclusions,
		emailTemplates: form.emailTemplates
	};
}
