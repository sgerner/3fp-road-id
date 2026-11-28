export function toLocalDateTimeValue(value) {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	const pad = (part) => String(part).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function buildOccurrenceDraft(occurrence) {
	if (!occurrence) return null;
	return {
		id: occurrence.id,
		titleOverride: occurrence.title_override || '',
		startsAt: toLocalDateTimeValue(occurrence.starts_at),
		endsAt: toLocalDateTimeValue(occurrence.ends_at),
		status: occurrence.status,
		startLocationName: occurrence.start_location_name || '',
		startLocationAddress: occurrence.start_location_address || '',
		endLocationName: occurrence.end_location_name || '',
		endLocationAddress: occurrence.end_location_address || ''
	};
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
 * fields when switching to unhosted community mode.
 *
 * @param {{
 *   form: Record<string, any>,
 *   sponsorshipGroupId?: string,
 *   sponsorshipMessage?: string,
 *   activeSponsorshipRequest?: Record<string, any> | null,
 *   manageMode?: boolean
 * }} state
 * @param {boolean} hosted
 * @returns {{
 *   isHostedMode: boolean,
 *   form: Record<string, any>,
 *   sponsorshipGroupId: string,
 *   sponsorshipMessage: string,
 *   cancelPendingSponsorship: boolean
 * }}
 */
export function applyRideHostingMode(state, hosted) {
	if (hosted) {
		return {
			isHostedMode: true,
			form: {
				...state.form,
				isHost: true
			},
			sponsorshipGroupId: state.sponsorshipGroupId || '',
			sponsorshipMessage: state.sponsorshipMessage || '',
			cancelPendingSponsorship: false
		};
	}

	const hadPendingSponsorship = Boolean(
		state.manageMode && state.activeSponsorshipRequest?.status === 'pending'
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
		isHost: Boolean(form.isHost),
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
