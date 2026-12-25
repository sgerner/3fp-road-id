import {
	verifyAppliedFingerprint,
	verifyBaseFingerprint,
	volunteerDraftFingerprint
} from '#lib/ai/assistantHelpers.js';
import { isNonShallowNavigation, isSamePathnameNavigation } from '#lib/client/navigationCore.js';
import { normalizeConfirmationEmailBody, numberOrNull, toLocalDatetime } from './form-utils.js';

/**
 * @param {unknown} text
 * @returns {string}
 */
export function slugifyVolunteerText(text) {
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
		const normalized = slugifyVolunteerText(value);
		const directMatch = eventTypeOptions.find((option) => option.value === normalized);
		if (directMatch) return directMatch.value;
		const labelMatch = eventTypeOptions.find(
			(option) => slugifyVolunteerText(option.label) === normalized
		);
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
		const normalized = slugifyVolunteerText(value);
		const directMatch = opportunityTypeOptions.find((option) => option.value === normalized);
		if (directMatch) return directMatch.value;
		const labelMatch = opportunityTypeOptions.find(
			(option) => slugifyVolunteerText(option.label) === normalized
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
					slugifyVolunteerText(q?.label || q?.question || `question-${idx + 1}`),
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

const BASE_FINGERPRINT_CONFLICT_MESSAGE =
	'Your event form changed after this draft was created. Ask Volunteer Muse again so it uses your latest edits.';
const APPLIED_FINGERPRINT_CONFLICT_MESSAGE =
	'You edited the event form after applying this draft, so undo was skipped to protect your newer changes.';

/**
 * @typedef {{
 *   type?: string;
 *   delta?: number | null;
 *   shallow?: boolean;
 *   willUnload?: boolean;
 *   from?: { url?: URL | { origin?: string; pathname?: string; search?: string } | null } | null;
 *   to?: { url?: URL | { origin?: string; pathname?: string; search?: string; hash?: string } | null } | null;
 *   cancel?: () => void;
 * }} VolunteerBeforeNavigation
 */

/**
 * @param {URL | { pathname?: string; search?: string; hash?: string } | null | undefined} url
 * @returns {string | null}
 */
function resolveVolunteerNavigationTarget(url) {
	if (!url || typeof url.pathname !== 'string' || !url.pathname) return null;
	return `${url.pathname}${url.search ?? ''}${url.hash ?? ''}`;
}

/**
 * Creates a stateful navigation guard for volunteer forms so dirty cross-route client
 * navigations can be confirmed via ConfirmDialog instead of blocking `window.confirm()`.
 *
 * @param {{
 *   isDirty: boolean | (() => boolean);
 *   navigate: (target: string) => unknown | Promise<unknown>;
 *   traverseHistory?: (delta: number) => unknown | Promise<unknown>;
 *   onOpenChange?: (open: boolean) => void;
 *   ignoreSearch?: boolean;
 * }} options
 */
export function createVolunteerDirtyNavigationGuard({
	isDirty,
	navigate,
	traverseHistory = typeof window === 'undefined' ? undefined : (delta) => window.history.go(delta),
	onOpenChange,
	ignoreSearch = false
}) {
	/** @type {{ kind: 'goto'; target: string; delta: null } | { kind: 'history'; target: string | null; delta: number } | null} */
	let pendingNavigation = null;
	/** @type {'goto' | 'history' | null} */
	let bypassMode = null;
	/** @type {number | null} */
	let bypassDelta = null;

	/**
	 * @param {boolean} nextOpen
	 */
	function setOpen(nextOpen) {
		onOpenChange?.(nextOpen);
	}

	/**
	 * @param {VolunteerBeforeNavigation | null | undefined} navigation
	 * @returns {boolean} True when navigation was intercepted and cancelled.
	 */
	function handleBeforeNavigate(navigation) {
		if (bypassMode === 'goto') {
			bypassMode = null;
			bypassDelta = null;
			return false;
		}
		if (bypassMode === 'history') {
			const expectedDelta = bypassDelta;
			bypassMode = null;
			bypassDelta = null;
			if (
				navigation?.type === 'popstate' &&
				(navigation.delta == null || navigation.delta === expectedDelta)
			) {
				return false;
			}
		}
		const dirty = typeof isDirty === 'function' ? isDirty() : Boolean(isDirty);
		if (!dirty) return false;
		if (
			!isNonShallowNavigation(navigation) ||
			navigation?.willUnload ||
			isSamePathnameNavigation(navigation, { ignoreSearch })
		) {
			return false;
		}
		const target = resolveVolunteerNavigationTarget(navigation?.to?.url);
		const isHistoryTraversal =
			navigation?.type === 'popstate' &&
			typeof navigation.delta === 'number' &&
			Number.isInteger(navigation.delta) &&
			navigation.delta !== 0;
		if (!isHistoryTraversal && !target) return false;
		navigation?.cancel?.();
		pendingNavigation = isHistoryTraversal
			? {
					kind: 'history',
					delta: /** @type {number} */ (navigation.delta),
					target
				}
			: {
					kind: 'goto',
					delta: null,
					target: /** @type {string} */ (target)
				};
		setOpen(true);
		return true;
	}

	function cancelLeave() {
		pendingNavigation = null;
		setOpen(false);
	}

	async function confirmLeave() {
		const pending = pendingNavigation;
		pendingNavigation = null;
		if (!pending) {
			setOpen(false);
			return false;
		}
		if (pending.kind === 'history' && typeof traverseHistory === 'function') {
			bypassMode = 'history';
			bypassDelta = pending.delta;
			try {
				await traverseHistory(pending.delta);
				return true;
			} catch (error) {
				bypassMode = null;
				bypassDelta = null;
				throw error;
			} finally {
				setOpen(false);
			}
		}
		if (!pending.target) {
			setOpen(false);
			return false;
		}
		bypassMode = 'goto';
		bypassDelta = null;
		try {
			await navigate(pending.target);
			return true;
		} finally {
			bypassMode = null;
			bypassDelta = null;
			setOpen(false);
		}
	}

	return {
		handleBeforeNavigate,
		cancelLeave,
		confirmLeave,
		getPendingTarget: () => pendingNavigation?.target ?? null
	};
}

/**
 * Synchronizes `window.onbeforeunload` with the volunteer form dirty state and returns an effect cleanup function.
 *
 * @param {boolean | (() => boolean)} isDirty
 * @param {{ onbeforeunload: any } | null | undefined} [targetWindow]
 * @returns {(() => void) | undefined}
 */
export function syncVolunteerBeforeUnload(
	isDirty,
	targetWindow = typeof window === 'undefined' ? undefined : window
) {
	const dirty = typeof isDirty === 'function' ? isDirty() : Boolean(isDirty);
	if (!targetWindow) return undefined;
	targetWindow.onbeforeunload = dirty ? () => true : null;
	return () => {
		targetWindow.onbeforeunload = null;
	};
}

/**
 * @param {any[]} [mergeTags]
 * @returns {string[]}
 */
function resolveEmailMergeTagTokens(mergeTags = []) {
	return Array.from(
		new Set(
			mergeTags
				.map((entry) => {
					if (!entry) return null;
					return typeof entry === 'string' ? entry : entry.token;
				})
				.filter(Boolean)
		)
	);
}

/**
 * @param {any} value
 */
function deepCloneJson(value) {
	return JSON.parse(JSON.stringify(value));
}

/**
 * @param {any} value
 */
function cloneWithFallback(value) {
	try {
		return structuredClone(value);
	} catch {
		try {
			return deepCloneJson(value);
		} catch {
			return value;
		}
	}
}

/**
 * @param {{
 *   eventDetails?: Record<string, any>,
 *   opportunities?: any[],
 *   customQuestions?: any[],
 *   eventEmails?: any[],
 *   eventTypeOptions?: any[],
 *   opportunityTypeOptions?: any[],
 *   mergeTags?: any[]
 * }} [options]
 */
function defaultBuildContextSnapshot({
	eventDetails = {},
	opportunities = [],
	customQuestions = [],
	eventEmails = [],
	eventTypeOptions = [],
	opportunityTypeOptions = [],
	mergeTags = []
} = {}) {
	const metadata = cloneWithFallback(eventDetails) ?? {};
	const locationAddress =
		metadata.locationAddress ??
		metadata.location_address ??
		metadata.locationNotes ??
		metadata.location_notes ??
		'';
	const locationNotes = metadata.locationNotes ?? metadata.location_notes ?? '';
	if (!metadata.location_notes) {
		metadata.location_notes = locationNotes || locationAddress || '';
	}
	if (!metadata.location_address) {
		metadata.location_address = locationAddress || locationNotes || '';
	}
	return {
		metadata,
		opportunities: cloneWithFallback(opportunities),
		custom_questions: cloneWithFallback(customQuestions),
		emails: cloneWithFallback(eventEmails),
		event_type_options: cloneWithFallback(eventTypeOptions),
		opportunity_type_options: cloneWithFallback(opportunityTypeOptions),
		email_merge_tags: cloneWithFallback(resolveEmailMergeTagTokens(mergeTags))
	};
}

/**
 * Creates a shared Volunteer Muse draft controller for create and edit routes.
 *
 * @template {Record<string, any>} [TDetails=Record<string, any>]
 * @param {{
 *   mode?: 'create' | 'edit',
 *   state?: { snapshot: any, appliedFingerprint: string, undoConflictMessage: string },
 *   assistantContext?: { open?: (options?: Record<string, any>) => void, register?: (getConfig: () => Record<string, any>) => (() => void) } | null,
 *   getTriggerElement?: () => HTMLElement | null,
 *   getFormState: () => {
 *     eventDetails: TDetails,
 *     opportunities: any[],
 *     customQuestions: any[],
 *     eventEmails: any[],
 *     eventTypeOptions?: any[],
 *     opportunityTypeOptions?: any[]
 *   },
 *   setFormState: (patch: {
 *     eventDetails?: TDetails,
 *     opportunities?: any[],
 *     customQuestions?: any[],
 *     eventEmails?: any[],
 *     openSections?: Record<string, boolean>
 *   }) => void,
 *   mergeTags?: any[],
 *   buildContextSnapshot?: (options: Record<string, any>) => Record<string, any>,
 *   onBeforeMutate?: () => void,
 *   captureExtraSnapshot?: () => Record<string, any>,
 *   applyEventPatch?: (eventPatch: Record<string, any>, merged: ReturnType<typeof mergeVolunteerAiDraft>) => Promise<void> | void,
 *   onAfterApply?: (merged: ReturnType<typeof mergeVolunteerAiDraft>) => void,
 *   onAfterUndo?: (snapshot: Record<string, any>, restoredEventDetails: TDetails) => void
 * }} options
 */
export function createVolunteerAiDraftController({
	mode = 'create',
	state = { snapshot: null, appliedFingerprint: '', undoConflictMessage: '' },
	assistantContext = null,
	getTriggerElement = () => null,
	getFormState,
	setFormState,
	mergeTags = [],
	buildContextSnapshot = defaultBuildContextSnapshot,
	onBeforeMutate,
	captureExtraSnapshot,
	applyEventPatch,
	onAfterApply,
	onAfterUndo
}) {
	const emailMergeTags = resolveEmailMergeTagTokens(mergeTags);

	function currentDraftFingerprint() {
		const current = getFormState();
		return volunteerDraftFingerprint({
			eventDetails: current.eventDetails,
			opportunities: current.opportunities,
			customQuestions: current.customQuestions,
			eventEmails: current.eventEmails
		});
	}

	function getContextSnapshot() {
		const current = getFormState();
		return buildContextSnapshot({
			eventDetails: current.eventDetails,
			opportunities: current.opportunities,
			customQuestions: current.customQuestions,
			eventEmails: current.eventEmails,
			eventTypeOptions: current.eventTypeOptions ?? [],
			opportunityTypeOptions: current.opportunityTypeOptions ?? [],
			mergeTags
		});
	}

	/**
	 * @param {Record<string, any> | null | undefined} proposal
	 */
	async function applyDraft(proposal) {
		if (!proposal?.draft) {
			return { ok: false, error: 'No volunteer event draft to apply.' };
		}
		const currentFp = currentDraftFingerprint();
		const check = verifyBaseFingerprint(
			currentFp,
			proposal.baseFingerprint,
			BASE_FINGERPRINT_CONFLICT_MESSAGE
		);
		if (!check.ok) return check;

		onBeforeMutate?.();

		const current = getFormState();
		const extraSnapshot = captureExtraSnapshot ? deepCloneJson(captureExtraSnapshot()) : {};
		const previous = {
			...extraSnapshot,
			eventDetails: deepCloneJson(current.eventDetails),
			opportunities: deepCloneJson(current.opportunities),
			customQuestions: deepCloneJson(current.customQuestions),
			eventEmails: deepCloneJson(current.eventEmails)
		};

		const merged = mergeVolunteerAiDraft({
			draft: proposal.draft,
			mode,
			eventDetails: current.eventDetails,
			opportunities: current.opportunities,
			customQuestions: current.customQuestions,
			eventEmails: current.eventEmails,
			eventTypeOptions: current.eventTypeOptions ?? [],
			opportunityTypeOptions: current.opportunityTypeOptions ?? []
		});

		if (merged.eventPatch) {
			if (applyEventPatch) {
				await applyEventPatch(merged.eventPatch, merged);
			} else {
				setFormState({ eventDetails: { ...getFormState().eventDetails, ...merged.eventPatch } });
			}
		}

		setFormState({
			opportunities: merged.opportunities,
			customQuestions: merged.customQuestions,
			eventEmails: merged.eventEmails,
			openSections: merged.openSections
		});
		onAfterApply?.(merged);

		state.snapshot = previous;
		state.appliedFingerprint = currentDraftFingerprint();
		state.undoConflictMessage = '';
		return { ok: true };
	}

	function undoDraft() {
		if (!state.snapshot) {
			return { ok: false, error: 'No applied Volunteer Muse draft to undo.' };
		}
		const currentFp = currentDraftFingerprint();
		const check = verifyAppliedFingerprint(
			currentFp,
			state.appliedFingerprint,
			APPLIED_FINGERPRINT_CONFLICT_MESSAGE
		);
		if (!check.ok) {
			state.undoConflictMessage = check.error;
			return check;
		}

		onBeforeMutate?.();

		const snapshot = state.snapshot;
		const restoredEventDetails = deepCloneJson(snapshot.eventDetails);
		setFormState({
			eventDetails: restoredEventDetails,
			opportunities: deepCloneJson(snapshot.opportunities),
			customQuestions: deepCloneJson(snapshot.customQuestions),
			eventEmails: deepCloneJson(snapshot.eventEmails)
		});
		onAfterUndo?.(snapshot, restoredEventDetails);

		state.snapshot = null;
		state.appliedFingerprint = '';
		state.undoConflictMessage = '';
		return { ok: true };
	}

	/**
	 * @param {string} [prompt]
	 * @param {HTMLElement | null} [triggerEl]
	 */
	function openVolunteerMuse(prompt = '', triggerEl = getTriggerElement()) {
		assistantContext?.open?.({
			mode: 'page',
			prompt,
			submit: Boolean(prompt),
			triggerEl
		});
	}

	function getAssistantConfig() {
		return {
			mode: 'volunteer-write',
			getContext: () => {
				const current = getFormState();
				return {
					context: getContextSnapshot(),
					fingerprint: currentDraftFingerprint(),
					eventTypeOptions: current.eventTypeOptions ?? [],
					opportunityTypeOptions: current.opportunityTypeOptions ?? [],
					emailMergeTags
				};
			},
			applyDraft,
			undoDraft,
			canUndoDraft: Boolean(state.snapshot) && !state.undoConflictMessage,
			undoConflictMessage: state.undoConflictMessage
		};
	}

	/**
	 * @param {{ register?: (getConfig: () => Record<string, any>) => (() => void) } | null | undefined} [targetAssistantContext]
	 */
	function registerAssistant(targetAssistantContext = assistantContext) {
		return targetAssistantContext?.register?.(() => getAssistantConfig());
	}

	return {
		currentDraftFingerprint,
		buildContextSnapshot: getContextSnapshot,
		applyDraft,
		undoDraft,
		openVolunteerMuse,
		getAssistantConfig,
		registerAssistant
	};
}
