import { normalizeConfirmationEmailBody, numberOrNull, toLocalDatetime } from './form-utils.js';

function slugifyValue(text) {
	return String(text || '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, '')
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-');
}

function readValue(source, keys = []) {
	if (!source || typeof source !== 'object') return undefined;
	for (const key of keys) {
		if (key in source && source[key] !== undefined) {
			return source[key];
		}
	}
	return undefined;
}

export function sanitizeVolunteerEventTypeSlug(value, eventTypeOptions = []) {
	if (!eventTypeOptions.length) return value || '';
	if (value && eventTypeOptions.some((option) => option.value === value)) {
		return value;
	}
	if (value) {
		const normalized = slugifyValue(value);
		const directMatch = eventTypeOptions.find((option) => option.value === normalized);
		if (directMatch) return directMatch.value;
		const labelMatch = eventTypeOptions.find((option) => slugifyValue(option.label) === normalized);
		if (labelMatch) return labelMatch.value;
	}
	return eventTypeOptions[0]?.value ?? value ?? '';
}

export function sanitizeVolunteerOpportunityType(value, opportunityTypeOptions = []) {
	if (!opportunityTypeOptions.length) return value || 'other';
	if (value && opportunityTypeOptions.some((option) => option.value === value)) {
		return value;
	}
	if (value) {
		const normalized = slugifyValue(value);
		const directMatch = opportunityTypeOptions.find((option) => option.value === normalized);
		if (directMatch) return directMatch.value;
		const labelMatch = opportunityTypeOptions.find(
			(option) => slugifyValue(option.label) === normalized
		);
		if (labelMatch) return labelMatch.value;
	}
	return 'other';
}

export function createDraftShift(eventDetails = {}, partial = {}) {
	return {
		id: crypto.randomUUID(),
		startsAt: eventDetails.eventStart || '',
		endsAt: eventDetails.eventEnd || '',
		timezone: eventDetails.timezone || '',
		capacity: '',
		locationName: eventDetails.locationName || '',
		locationAddress: eventDetails.locationAddress || '',
		notes: '',
		...partial
	};
}

export function createDraftOpportunity(
	eventDetails = {},
	opportunityTypeOptions = [],
	partial = {}
) {
	const defaultType = opportunityTypeOptions[0]?.value ?? 'coordination';
	const base = {
		id: crypto.randomUUID(),
		title: '',
		description: '',
		opportunityType: sanitizeVolunteerOpportunityType(defaultType, opportunityTypeOptions),
		requiresApproval: false,
		autoConfirmAttendance: true,
		minVolunteers: '0',
		maxVolunteers: '',
		waitlistLimit: '',
		locationName: eventDetails.locationName || '',
		locationNotes: eventDetails.locationAddress || '',
		tags: [],
		shifts: [createDraftShift(eventDetails)]
	};
	const result = { ...base, ...partial };
	result.opportunityType = sanitizeVolunteerOpportunityType(
		result.opportunityType,
		opportunityTypeOptions
	);
	return result;
}

export function createDraftQuestion(partial = {}) {
	return {
		id: crypto.randomUUID(),
		fieldKey: '',
		label: '',
		helpText: '',
		fieldType: 'text',
		isRequired: false,
		optionsRaw: '',
		optionDraft: '',
		opportunityId: '',
		position: 0,
		...partial
	};
}

function normalizeEmailType(rawType) {
	const cleaned = String(rawType || 'reminder')
		.trim()
		.toLowerCase()
		.replace(/-/g, '_');
	if (cleaned === 'thankyou' || cleaned === 'thank_you') return 'thank_you';
	if (cleaned === 'followup' || cleaned === 'follow_up') return 'follow_up';
	if (cleaned === 'reminder' || cleaned === 'custom' || cleaned === 'immediate') return cleaned;
	return 'reminder';
}

export function createDraftEmailTemplate(partial = {}) {
	const type = normalizeEmailType(partial.emailType ?? 'reminder');
	const defaultOffset = partial.sendOffsetMinutes ?? (type === 'thank_you' ? -720 : 2160);
	const requireConfirmation = Boolean(partial.requireConfirmation);
	const body = normalizeConfirmationEmailBody(partial.body ?? '', type, requireConfirmation);
	return {
		id: crypto.randomUUID(),
		subject: '',
		surveyUrl: '',
		lastSentAt: partial.lastSentAt ?? null,
		aiPrompt: '',
		aiError: '',
		aiLoading: false,
		aiComposerOpen: false,
		...partial,
		emailType: type,
		isActive: partial.isActive ?? true,
		requireConfirmation,
		body,
		sendOffsetMinutes: partial.sendOffsetMinutes ?? defaultOffset
	};
}

/**
 * Merges a structured AI draft from volunteer-event-writer into builder state while preserving
 * existing status/slug in edit mode, matching opportunities by title when unique to keep UUIDs,
 * and preserving sent/immediate email history.
 *
 * @param {{
 *   draft: Record<string, any>,
 *   mode?: 'create' | 'edit',
 *   eventDetails: Record<string, any>,
 *   opportunities: any[],
 *   customQuestions: any[],
 *   eventEmails: any[],
 *   eventTypeOptions?: any[],
 *   opportunityTypeOptions?: any[]
 * }} params
 */
export function mergeVolunteerAiDraft({
	draft,
	mode = 'create',
	eventDetails,
	opportunities = [],
	customQuestions = [],
	eventEmails = [],
	eventTypeOptions = [],
	opportunityTypeOptions = []
}) {
	if (!draft || typeof draft !== 'object') {
		return {
			eventPatch: null,
			slugSource: null,
			opportunities,
			customQuestions,
			eventEmails,
			openSections: {}
		};
	}

	/** @type {Record<string, any> | null} */
	let eventPatch = null;
	/** @type {Record<string, any> | null} */
	let slugSource = null;
	/** @type {Record<string, boolean>} */
	const openSections = {};

	let workingDetails = { ...eventDetails };

	if (draft.metadata && typeof draft.metadata === 'object') {
		const meta = draft.metadata;
		const metaEventType =
			readValue(meta, ['event_type_slug', 'eventTypeSlug', 'event_type']) ??
			eventDetails.eventTypeSlug;
		const metaEventStart = readValue(meta, ['event_start', 'eventStart']);
		const metaEventEnd = readValue(meta, ['event_end', 'eventEnd']);
		const metaMaxVolunteers = readValue(meta, ['max_volunteers', 'maxVolunteers']);
		const metaSignupApproval = readValue(meta, [
			'require_signup_approval',
			'requireSignupApproval'
		]);
		const metaWaitlistEnabled = readValue(meta, ['waitlist_enabled', 'waitlistEnabled']);
		const metaLatitude = readValue(meta, ['latitude', 'lat']);
		const metaLongitude = readValue(meta, ['longitude', 'lng', 'long']);
		const metaContactEmail = readValue(meta, ['contact_email', 'contactEmail']);
		const metaContactPhone = readValue(meta, ['contact_phone', 'contactPhone']);
		const metaLocationName = readValue(meta, [
			'location_name',
			'locationName',
			'location_address',
			'locationAddress'
		]);
		const metaLocationNotes = readValue(meta, ['location_notes', 'locationNotes']);
		const rawLocationAddress = readValue(meta, ['location_address', 'locationAddress']);
		const locationNameChanged =
			metaLocationName != null && metaLocationName !== eventDetails.locationName;

		const resolvedTimezone =
			readValue(meta, ['timezone', 'time_zone', 'timeZone']) || eventDetails.timezone || 'UTC';

		eventPatch = {
			title: meta.title ?? eventDetails.title,
			summary: meta.summary ?? eventDetails.summary,
			description: meta.description ?? eventDetails.description,
			eventTypeSlug: sanitizeVolunteerEventTypeSlug(metaEventType, eventTypeOptions),
			eventStart: metaEventStart
				? toLocalDatetime(metaEventStart, resolvedTimezone)
				: eventDetails.eventStart,
			eventEnd: metaEventEnd
				? toLocalDatetime(metaEventEnd, resolvedTimezone)
				: eventDetails.eventEnd,
			timezone: resolvedTimezone,
			locationName: metaLocationName ?? eventDetails.locationName,
			locationAddress:
				metaLocationNotes != null
					? metaLocationNotes
					: rawLocationAddress &&
						  rawLocationAddress !== (metaLocationName ?? eventDetails.locationName)
						? rawLocationAddress
						: eventDetails.locationAddress,
			latitude:
				metaLatitude != null ? `${metaLatitude}` : locationNameChanged ? '' : eventDetails.latitude,
			longitude:
				metaLongitude != null
					? `${metaLongitude}`
					: locationNameChanged
						? ''
						: eventDetails.longitude,
			// Never let AI proposals implicitly unpublish or publish an event
			status: eventDetails.status,
			contactEmail: metaContactEmail ?? eventDetails.contactEmail,
			contactPhone: metaContactPhone ?? eventDetails.contactPhone,
			maxVolunteers:
				metaMaxVolunteers != null ? `${metaMaxVolunteers}` : eventDetails.maxVolunteers,
			requireSignupApproval: metaSignupApproval ?? eventDetails.requireSignupApproval,
			waitlistEnabled: metaWaitlistEnabled ?? eventDetails.waitlistEnabled,
			hostGroupId: eventDetails.hostGroupId
		};

		workingDetails = { ...workingDetails, ...eventPatch };

		if (mode === 'create' || !eventDetails.slug) {
			slugSource = {
				preferred: meta.slug,
				fallback: meta.title ?? eventPatch.title
			};
		}

		if (metaMaxVolunteers != null || metaSignupApproval != null || metaWaitlistEnabled === false) {
			openSections.capacityOpen = true;
		}
	}

	let nextOpportunities = opportunities;
	if (Array.isArray(draft.opportunities) && draft.opportunities.length) {
		openSections.rolesOpen = true;
		const usedExistingOppIds = new Set();

		nextOpportunities = draft.opportunities.map((opp) => {
			const incomingTitle = String(opp?.title ?? '').trim();
			const matchedExisting = incomingTitle
				? opportunities.find(
						(existing) =>
							existing?.id &&
							!usedExistingOppIds.has(String(existing.id)) &&
							String(existing.title ?? '')
								.trim()
								.toLowerCase() === incomingTitle.toLowerCase()
					)
				: null;
			if (matchedExisting?.id) {
				usedExistingOppIds.add(String(matchedExisting.id));
			}

			const opportunityTypeValue = sanitizeVolunteerOpportunityType(
				readValue(opp, ['opportunity_type', 'opportunityType']) ?? 'other',
				opportunityTypeOptions
			);
			const opportunityLocationNotes = readValue(opp, ['location_notes', 'locationNotes']);
			const minVols = numberOrNull(readValue(opp, ['min_volunteers', 'minVolunteers'])) ?? 0;
			const maxCandidate = readValue(opp, ['max_volunteers', 'maxVolunteers']);
			const waitlistCandidate = readValue(opp, ['waitlist_limit', 'waitlistLimit']);

			const next = createDraftOpportunity(workingDetails, opportunityTypeOptions, {
				...(matchedExisting?.id ? { id: matchedExisting.id } : {}),
				title: opp?.title ?? '',
				description: opp?.description ?? '',
				opportunityType: opportunityTypeValue,
				requiresApproval: opp?.requires_approval ?? opp?.requiresApproval ?? false,
				autoConfirmAttendance: opp?.auto_confirm_attendance ?? opp?.autoConfirmAttendance ?? true,
				minVolunteers: `${minVols}`,
				maxVolunteers: maxCandidate != null ? `${maxCandidate}` : '',
				waitlistLimit: waitlistCandidate != null ? `${waitlistCandidate}` : '',
				locationName: opp?.location_name ?? opp?.locationName ?? workingDetails.locationName ?? '',
				...(opportunityLocationNotes != null ? { locationNotes: opportunityLocationNotes } : {}),
				tags: Array.isArray(opp?.tags) ? opp.tags.filter(Boolean) : []
			});

			const existingShifts = Array.isArray(matchedExisting?.shifts) ? matchedExisting.shifts : [];
			next.shifts =
				Array.isArray(opp?.shifts) && opp.shifts.length
					? opp.shifts.map((shift, shiftIdx) => {
							const startsAt = readValue(shift, ['starts_at', 'startsAt']);
							const endsAt = readValue(shift, ['ends_at', 'endsAt']);
							const capacity = readValue(shift, ['capacity']);
							const preservedShift = existingShifts[shiftIdx];
							const shiftTimezone = shift?.timezone || workingDetails.timezone || 'UTC';
							return createDraftShift(workingDetails, {
								...(preservedShift?.id ? { id: preservedShift.id } : {}),
								startsAt: startsAt ? toLocalDatetime(startsAt, shiftTimezone) : '',
								endsAt: endsAt ? toLocalDatetime(endsAt, shiftTimezone) : '',
								timezone: shift?.timezone || workingDetails.timezone || '',
								capacity: capacity != null ? `${capacity}` : '',
								locationName:
									shift?.location_name ?? shift?.locationName ?? workingDetails.locationName ?? '',
								locationAddress:
									shift?.location_address ??
									shift?.locationAddress ??
									workingDetails.locationAddress ??
									'',
								notes: shift?.notes ?? ''
							});
						})
					: [createDraftShift(workingDetails)];
			return next;
		});
	}

	let nextQuestions = customQuestions;
	if (Array.isArray(draft.custom_questions)) {
		if (draft.custom_questions.length) {
			openSections.questionsOpen = true;
		}
		const usedQuestionIds = new Set();
		nextQuestions = draft.custom_questions.map((q, idx) => {
			const incomingLabel = String(q?.label ?? q?.question ?? '').trim();
			const matchedQ = incomingLabel
				? customQuestions.find(
						(existing) =>
							existing?.id &&
							!usedQuestionIds.has(String(existing.id)) &&
							String(existing.label ?? '')
								.trim()
								.toLowerCase() === incomingLabel.toLowerCase()
					)
				: null;
			if (matchedQ?.id) {
				usedQuestionIds.add(String(matchedQ.id));
			}

			return createDraftQuestion({
				...(matchedQ?.id ? { id: matchedQ.id } : {}),
				fieldKey:
					matchedQ?.fieldKey ||
					q?.field_key ||
					slugifyValue(q?.label || q?.question || `question-${idx + 1}`),
				label: q?.label ?? q?.question ?? '',
				helpText: q?.help_text ?? q?.helpText ?? '',
				fieldType: q?.field_type ?? q?.fieldType ?? q?.questionType ?? 'text',
				isRequired: q?.is_required ?? q?.isRequired ?? false,
				opportunityId: q?.opportunity_id ?? q?.opportunityId ?? '',
				optionsRaw: Array.isArray(q?.options)
					? q.options.join('\n')
					: Array.isArray(q?.choices)
						? q.choices.join('\n')
						: ''
			});
		});
	}

	let nextEmails = eventEmails;
	if (Array.isArray(draft.emails)) {
		if (draft.emails.length) {
			openSections.remindersOpen = true;
		}
		const historyEmails = eventEmails.filter(
			(email) => email && (email.lastSentAt || email.emailType === 'immediate')
		);
		const editableExisting = eventEmails.filter(
			(email) => email && !email.lastSentAt && email.emailType !== 'immediate'
		);
		const mappedDraftEmails = draft.emails.map((email, idx) => {
			const preservedEmail = editableExisting[idx];
			return createDraftEmailTemplate({
				...(preservedEmail?.id ? { id: preservedEmail.id } : {}),
				emailType: readValue(email, ['email_type', 'emailType']) ?? 'reminder',
				sendOffsetMinutes: readValue(email, ['send_offset_minutes', 'sendOffsetMinutes']) ?? 720,
				subject: email?.subject ?? '',
				body: email?.body ?? '',
				requireConfirmation: email?.require_confirmation ?? email?.requireConfirmation ?? false,
				surveyUrl: email?.survey_url ?? email?.surveyUrl ?? ''
			});
		});
		nextEmails = [...mappedDraftEmails, ...historyEmails];
	}

	return {
		eventPatch,
		slugSource,
		opportunities: nextOpportunities,
		customQuestions: nextQuestions,
		eventEmails: nextEmails,
		openSections
	};
}
