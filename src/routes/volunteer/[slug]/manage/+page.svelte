<script>
	import { beforeNavigate, goto } from '$app/navigation';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import EventSummary from '#lib/components/volunteer/manage/EventSummary.svelte';
	import SignupManagement from '#lib/components/volunteer/manage/SignupManagement.svelte';
	import EventHostManagement from '#lib/components/volunteer/manage/EventHostManagement.svelte';
	import CommunicationsStep from '#lib/components/volunteer/CommunicationsStep.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import { normalizeConfirmationEmailBody } from '#lib/components/volunteer/form-utils';
	import SmsInlineSection from '#lib/components/sms/SmsInlineSection.svelte';
	import {
		SMS_INLINE_DEFAULT_CONSENT_TEXT,
		VOLUNTEER_MANAGE_SMS_CATEGORIES,
		createSingleFlightPreferencesLoader,
		emptySmsPreferences,
		getInlineSmsMode,
		getSelectedNewCategoryKeys,
		resolveInlineConsentSource,
		saveInlineSmsPreferences,
		validateInlineSmsInput
	} from '#lib/sms/inlineEnrollment';
	import { onMount, onDestroy } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { sendEmail } from '#lib/services/email';
	import {
		createVolunteerEventEmail,
		updateVolunteerEventEmail,
		deleteVolunteerEventEmail,
		updateVolunteerEvent,
		createVolunteerSignup,
		createVolunteerSignupShift,
		deleteVolunteerSignupShift,
		updateVolunteerSignupShift
	} from '#lib/services/volunteers.js';
	import { buildVolunteerStatusUpdateEmail } from '#lib/volunteer/email-templates';
	import {
		clearScheduledBroadcastDeliveryLedger,
		computeVolunteerCounts,
		createStatusEmailCoordinator,
		deliverVolunteerBroadcastEmail,
		filterVolunteerAssignments,
		findCurrentAssignmentSnapshot,
		parseAssignmentRevision,
		planTargetedShiftMove,
		volunteerMatchesTargetStatuses
	} from '#lib/volunteer/manage-utils.js';
	import {
		buildShiftCalendarBlocks,
		createMergeContext,
		renderEmailBody,
		renderSubject,
		VOLUNTEER_MERGE_TAGS
	} from '#lib/volunteer/merge-tags';
	import {
		buildVolunteerCommunicationsContextSnapshot,
		createVolunteerEmailComposer
	} from '#lib/volunteer/communications-ai';
	import {
		MANAGED_ALLOWED_EMAIL_TYPES,
		buildImmediateBroadcastRecordPayload,
		calculateScheduledHoursForAssignments,
		computeShiftDurationHours,
		deriveManagedVolunteerStatus,
		normalizeAssignmentStatus,
		normalizeManagedEmailType
	} from '#lib/volunteer/attendance-workflows';
	import { slide } from 'svelte/transition';
	import { toaster } from '../../../toaster-svelte';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconShield from '@lucide/svelte/icons/shield';

	const { data } = $props();
	function getPageData() {
		return data ?? {};
	}
	const pageData = getPageData();
	const currentUser = $derived(/** @type {any} */ (data)?.session?.user ?? data?.user ?? null);

	const event = pageData.event ?? {};
	const opportunitiesRaw = pageData.opportunities ?? [];
	const signupsRaw = pageData.signups ?? [];
	const signupShiftsRaw = pageData.signupShifts ?? [];
	const signupResponsesRaw = pageData.signupResponses ?? [];
	const customQuestionsRaw = pageData.customQuestions ?? [];
	const eventEmailsRaw = pageData.eventEmails ?? [];
	const customQuestions = customQuestionsRaw ?? [];
	let profileRecords = $state(pageData.profiles ?? []);
	let eventHosts = $state(pageData.eventHosts ?? []);
	const groupOwners = pageData.groupOwners ?? [];
	const primaryHost =
		pageData.primaryHost ?? (event?.host_user_id ? { user_id: event.host_user_id } : null);
	const hostGroup = pageData.hostGroup ?? null;
	const organizerEmail = pageData.organizerEmail?.trim?.() || '';
	const contactEmail =
		event?.contact_email?.trim?.() || event?.contactEmail?.trim?.() || organizerEmail;
	const contactPhone = event?.contact_phone?.trim?.() || event?.contactPhone?.trim?.() || '';

	const initialRegisterNotifications =
		event?.register_notifications ?? event?.registerNotifications ?? false;
	const initialCancelNotifications =
		event?.cancel_notifications ?? event?.cancelNotifications ?? false;
	let hostNotificationSettings = $state({
		register: Boolean(initialRegisterNotifications),
		cancel: Boolean(initialCancelNotifications)
	});
	let hostNotificationSaving = $state(false);

	const smsPreferencesLoader = createSingleFlightPreferencesLoader();
	let manageSmsLoading = $state(false);
	let manageSmsSaving = $state(false);
	let manageSmsPreferences = $state(emptySmsPreferences());
	let manageSmsConsentText = $state(SMS_INLINE_DEFAULT_CONSENT_TEXT);
	let manageSmsSelected = $state({ admin_messages: false });
	let manageSmsPhone = $state('');
	let manageSmsPhoneDirty = $state(false);
	let manageSmsConsent = $state(false);
	let manageSmsPhoneError = $state('');
	let manageSmsConsentError = $state('');
	let manageSmsError = $state('');
	let manageSmsSuccess = $state('');
	const manageSmsMode = $derived(
		getInlineSmsMode(manageSmsPreferences, VOLUNTEER_MANAGE_SMS_CATEGORIES)
	);
	const selectedManageSmsKeys = $derived(
		getSelectedNewCategoryKeys(manageSmsMode.availableCategories, manageSmsSelected)
	);
	const manageSmsDirty = $derived(
		!manageSmsSaving &&
			(Boolean(manageSmsConsent) ||
				selectedManageSmsKeys.length > 0 ||
				Object.values(manageSmsSelected).some(Boolean) ||
				(manageSmsPhoneDirty &&
					manageSmsPhone.trim() !== String(manageSmsPreferences?.phone ?? '').trim()))
	);

	function resetManageSmsDraft() {
		manageSmsSelected = { admin_messages: false };
		manageSmsConsent = false;
		manageSmsPhone = manageSmsPreferences?.phone || '';
		manageSmsPhoneDirty = false;
		manageSmsPhoneError = '';
		manageSmsConsentError = '';
		manageSmsError = '';
	}

	onMount(async () => {
		if (!currentUser?.id) return;
		manageSmsLoading = true;
		try {
			const loaded = await smsPreferencesLoader.load();
			manageSmsPreferences = loaded.preferences;
			manageSmsConsentText = loaded.consentText;
			if (!manageSmsPhoneDirty && loaded.preferences.phone) {
				manageSmsPhone = loaded.preferences.phone;
			}
		} catch (loadErr) {
			const err = /** @type {any} */ (loadErr);
			manageSmsError = err?.message || 'Unable to load SMS preferences.';
		} finally {
			manageSmsLoading = false;
		}
	});

	async function saveManageSmsPreferences() {
		if (manageSmsSaving) return;
		manageSmsPhoneError = '';
		manageSmsConsentError = '';
		manageSmsError = '';
		manageSmsSuccess = '';

		const validation = validateInlineSmsInput({
			selectedKeys: selectedManageSmsKeys,
			phone: manageSmsPhone,
			consentChecked: manageSmsConsent,
			requireSelection: true
		});
		if (!validation.ok) {
			manageSmsPhoneError = validation.phoneError;
			manageSmsConsentError = validation.consentError;
			manageSmsError = validation.error;
			return;
		}

		manageSmsSaving = true;
		try {
			const result = await saveInlineSmsPreferences({
				phone: manageSmsPhone,
				selectedKeys: selectedManageSmsKeys,
				source: resolveInlineConsentSource('volunteer-management', selectedManageSmsKeys)
			});
			if (!result.ok) {
				manageSmsError = result.retryMessage;
				if (result.phoneInvalid) {
					manageSmsPhoneError = result.error;
				}
				return;
			}
			manageSmsPreferences = result.preferences;
			manageSmsConsentText = result.consentText || manageSmsConsentText;
			smsPreferencesLoader.setCached({
				preferences: manageSmsPreferences,
				consentText: manageSmsConsentText
			});
			manageSmsSelected = { admin_messages: false };
			manageSmsConsent = false;
			manageSmsPhone = result.preferences?.phone || manageSmsPhone;
			manageSmsPhoneDirty = false;
			manageSmsSuccess = 'Organizer text messages are enabled.';
		} finally {
			manageSmsSaving = false;
		}
	}

	/**
	 * @param {any} value
	 */
	function toNumber(value) {
		const numeric = Number(value);
		return Number.isFinite(numeric) ? numeric : 0;
	}

	/**
	 * @param {any} value
	 */
	function coerceArray(value) {
		if (!value) return [];
		if (Array.isArray(value)) return value;
		return [value];
	}

	const eventTimezone =
		event.timezone || event.timezone_name || event.timezoneName || event.time_zone || 'UTC';

	/**
	 * @param {any} value
	 * @param {any} timezone
	 * @param {Record<string, any>} [options]
	 */
	function formatDate(value, timezone, options = {}) {
		if (!value) return null;
		const date = value instanceof Date ? value : new Date(value);
		if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
		try {
			const formatter = new Intl.DateTimeFormat('en-US', {
				timeZone: timezone || eventTimezone,
				...options
			});
			return formatter.format(date);
		} catch {
			return null;
		}
	}

	/**
	 * @param {{ startsAt: any, endsAt: any, timezone: any }} range
	 * @param {{ includeDay?: boolean }} [opts]
	 */
	function formatShiftRange({ startsAt, endsAt, timezone }, { includeDay = false } = {}) {
		if (!startsAt && !endsAt) return '';
		const baseOptions = includeDay
			? { weekday: 'short', hour: 'numeric', minute: '2-digit' }
			: { hour: 'numeric', minute: '2-digit' };
		const startLabel = startsAt ? formatDate(startsAt, timezone, baseOptions) : null;
		const endLabel = endsAt
			? formatDate(endsAt, timezone, { hour: 'numeric', minute: '2-digit' })
			: null;
		if (startLabel && endLabel) return `${startLabel} – ${endLabel}`;
		return startLabel || endLabel || '';
	}

	/**
	 * @param {any} details
	 */
	function formatEventWindow(details) {
		if (!details) return 'Schedule coming soon';
		const start = formatDate(
			details.eventStart || details.starts_at || details.startsAt,
			eventTimezone,
			{
				dateStyle: 'medium',
				timeStyle: 'short'
			}
		);
		const end = formatDate(details.eventEnd || details.ends_at || details.endsAt, eventTimezone, {
			dateStyle: 'medium',
			timeStyle: 'short'
		});
		if (start && end) return `${start} → ${end}`;
		return start || end || 'Schedule coming soon';
	}

	const eventWindowLabel = formatEventWindow({
		eventStart: event.event_start || event.starts_at || event.eventStart,
		eventEnd: event.event_end || event.ends_at || event.eventEnd
	});

	const eventLocationLabel =
		event?.location_name?.trim() ||
		event?.location_address?.trim() ||
		event?.meeting_location?.trim() ||
		event?.meeting_address?.trim() ||
		'Location to be announced';

	const eventStatusLabel = (() => {
		const raw =
			event?.status || event?.volunteer_event_status || event?.event_status || event?.state || '';
		if (!raw) return 'Active';
		return String(raw)
			.replace(/[_-]+/g, ' ')
			.replace(/\b\w/g, (char) => char.toUpperCase());
	})();

	const eventDescription =
		event?.summary?.trim() ||
		event?.short_description?.trim() ||
		event?.description?.trim() ||
		event?.details?.trim() ||
		'';

	const communicationsEventDetails = {
		title: event?.title || 'Volunteer event',
		summary: eventDescription,
		description: event?.description ?? event?.details ?? '',
		eventStart: event.event_start || event.starts_at || event.eventStart,
		eventEnd: event.event_end || event.ends_at || event.eventEnd,
		timezone: eventTimezone,
		locationName: event?.location_name || event?.locationName || '',
		locationAddress: event?.location_address || event?.locationAddress || '',
		contactEmail,
		contactPhone,
		hostGroupId: hostGroup?.id ? String(hostGroup.id) : null,
		hostGroupName: hostGroup?.name ?? '',
		status: event?.status ?? event?.volunteer_event_status ?? event?.event_status ?? ''
	};

	/**
	 * @param {any} opportunity
	 * @param {any} shift
	 */
	function normalizeShift(opportunity, shift) {
		if (!shift) return null;
		const id = shift.id ? String(shift.id) : null;
		if (!id) return null;
		const timezone = shift.timezone || shift.time_zone || opportunity?.timezone || eventTimezone;
		const startsAt = shift.starts_at || shift.startsAt || shift.begin_at || null;
		const endsAt = shift.ends_at || shift.endsAt || shift.finish_at || null;
		const windowLabel = formatShiftRange({ startsAt, endsAt, timezone });
		const optionLabel = formatShiftRange({ startsAt, endsAt, timezone }, { includeDay: true });
		const capacity = toNumber(shift.capacity ?? shift.max_volunteers ?? shift.max_signups);
		const expectedHours = computeShiftDurationHours(shift);
		return {
			id,
			opportunityId: opportunity?.id ? String(opportunity.id) : null,
			opportunityTitle: opportunity?.title || 'Volunteer activity',
			timezone,
			startsAt,
			endsAt,
			windowLabel,
			optionLabel,
			capacity: capacity > 0 ? capacity : null,
			expectedHours
		};
	}

	const opportunityGroups = opportunitiesRaw.map((/** @type {any} */ opportunity) => {
		const id = opportunity?.id ? String(opportunity.id) : null;
		const title = opportunity?.title?.trim() || 'Volunteer activity';
		const shifts = coerceArray(opportunity?.shifts)
			.map((shift) => normalizeShift(opportunity, shift))
			.filter((shift) => shift !== null);
		return { id, title, shifts };
	});

	const shiftMap = new SvelteMap(
		opportunityGroups
			.flatMap((/** @type {any} */ group) =>
				group.shifts.map(
					(/** @type {any} */ shift) =>
						/** @type {[string, any]} */ ([shift.id, { ...shift, groupId: group.id }])
				)
			)
			.filter(([key]) => Boolean(key))
	);

	const rawOpportunityMap = new SvelteMap(
		opportunitiesRaw
			.map(
				(/** @type {any} */ opportunity) =>
					/** @type {[string, any]} */ ([String(opportunity?.id ?? ''), opportunity])
			)
			.filter(([key]) => Boolean(key) && key !== 'null' && key !== 'undefined')
	);

	const rawShiftMap = new SvelteMap();
	for (const opportunity of opportunitiesRaw) {
		const opportunityId = opportunity?.id ? String(opportunity.id) : null;
		for (const shift of coerceArray(opportunity?.shifts)) {
			if (!shift?.id) continue;
			const key = String(shift.id);
			rawShiftMap.set(key, {
				...shift,
				opportunity_id:
					shift?.opportunity_id ??
					shift?.volunteer_opportunity_id ??
					(opportunityId ? Number(opportunityId) : null)
			});
		}
	}

	const emailStatusTriggers = new Set([
		'approved',
		'waitlisted',
		'declined',
		'cancelled',
		'confirmed'
	]);
	const manualStatusEmailTriggers = new Set(['approved', 'waitlisted']);

	const responsesBySignupId = new SvelteMap();
	for (const row of signupResponsesRaw ?? []) {
		const signupId = row?.signup_id ?? row?.volunteer_signup_id ?? row?.signupId;
		if (!signupId) continue;
		const key = String(signupId);
		if (!responsesBySignupId.has(key)) responsesBySignupId.set(key, []);
		responsesBySignupId.get(key)?.push({
			id: row?.id ? String(row.id) : undefined,
			questionId: row?.question_id ?? row?.custom_question_id ?? null,
			response:
				row?.response ??
				row?.answer ??
				row?.value ??
				row?.text ??
				row?.freeform_response ??
				row?.selection ??
				'',
			createdAt: row?.created_at ?? row?.createdAt ?? null
		});
	}

	for (const entries of responsesBySignupId.values()) {
		entries.sort((/** @type {any} */ a, /** @type {any} */ b) => {
			const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
			const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
			return timeA - timeB;
		});
	}

	/**
	 * @param {any} patch
	 */
	async function handleHostNotificationSettingsChange(patch) {
		if (!patch || typeof patch !== 'object') return;
		const next = {
			register: patch.register !== undefined ? !!patch.register : hostNotificationSettings.register,
			cancel: patch.cancel !== undefined ? !!patch.cancel : hostNotificationSettings.cancel
		};
		if (
			next.register === hostNotificationSettings.register &&
			next.cancel === hostNotificationSettings.cancel
		) {
			return;
		}

		const previous = { ...hostNotificationSettings };
		hostNotificationSettings = next;
		if (!event?.id) {
			hostNotificationSettings = previous;
			return;
		}

		hostNotificationSaving = true;
		try {
			/** @type {Record<string, any>} */
			const payload = {};
			if (patch.register !== undefined) {
				payload.register_notifications = next.register;
			}
			if (patch.cancel !== undefined) {
				payload.cancel_notifications = next.cancel;
			}
			if (Object.keys(payload).length === 0) {
				return;
			}
			await updateVolunteerEvent(event.id, payload);
			toaster.success({ title: 'Host notification preferences updated.' });
		} catch (error) {
			const err = /** @type {any} */ (error);
			hostNotificationSettings = previous;
			toaster.error({
				title: 'Update failed',
				description: err?.message || 'Unable to update notification preferences.'
			});
		} finally {
			hostNotificationSaving = false;
		}
	}

	/**
	 * @param {any} row
	 */
	function normalizeAssignment(row) {
		if (!row) return null;
		const id = row?.id ? String(row.id) : null;
		const signupId = row?.signup_id ?? row?.volunteer_signup_id ?? row?.signupId;
		const shiftId = row?.shift_id ?? row?.volunteer_shift_id ?? row?.shiftId ?? null;
		const revision = parseAssignmentRevision(row?.revision);
		const status = row?.status || row?.attendance_status || 'pending';
		const attendanceStatus = normalizeAssignmentStatus(status);
		const attended =
			row?.attended === true ||
			['checked_in', 'present', 'attended', 'complete'].includes(attendanceStatus);

		const recordedHours = toNumber(
			row?.hours_recorded ?? row?.hours_logged ?? row?.confirmed_hours ?? row?.hours
		);
		const confirmedAtRaw =
			row?.confirmed_at !== undefined ? row.confirmed_at : (row?.confirmedAt ?? null);
		const cancelledAtRaw =
			row?.cancelled_at !== undefined ? row.cancelled_at : (row?.cancelledAt ?? null);
		const checkedInAtRaw =
			row?.checked_in_at !== undefined ? row.checked_in_at : (row?.checkedInAt ?? null);
		return {
			id,
			signupId: signupId ? String(signupId) : null,
			shiftId: shiftId ? String(shiftId) : null,
			revision,
			status,
			attendanceStatus,
			attended,
			recordedHours: recordedHours > 0 ? recordedHours : 0,
			confirmedAt:
				confirmedAtRaw instanceof Date
					? confirmedAtRaw.toISOString()
					: confirmedAtRaw
						? String(confirmedAtRaw)
						: null,
			cancelledAt:
				cancelledAtRaw instanceof Date
					? cancelledAtRaw.toISOString()
					: cancelledAtRaw
						? String(cancelledAtRaw)
						: null,
			checkedInAt:
				checkedInAtRaw instanceof Date
					? checkedInAtRaw.toISOString()
					: checkedInAtRaw
						? String(checkedInAtRaw)
						: null
		};
	}

	/**
	 * @param {any[]} assignments
	 */
	function sortAssignmentsByStart(assignments = []) {
		return [...assignments].sort((a, b) => {
			const shiftA = shiftMap.get(a?.shiftId ?? '') ?? {};
			const shiftB = shiftMap.get(b?.shiftId ?? '') ?? {};
			const startA = shiftA.startsAt ? new Date(shiftA.startsAt).getTime() : 0;
			const startB = shiftB.startsAt ? new Date(shiftB.startsAt).getTime() : 0;
			return startA - startB;
		});
	}

	const assignmentsBySignupId = new SvelteMap();
	for (const row of signupShiftsRaw ?? []) {
		const assignment = normalizeAssignment(row);
		if (!assignment?.signupId) continue;
		const key = assignment.signupId;
		if (!assignmentsBySignupId.has(key)) assignmentsBySignupId.set(key, []);
		assignmentsBySignupId.get(key)?.push(assignment);
	}

	for (const [key, assignments] of assignmentsBySignupId.entries()) {
		assignmentsBySignupId.set(key, sortAssignmentsByStart(assignments));
	}

	/**
	 * @param {any[]} [assignments]
	 */
	function deriveAttendance(assignments = []) {
		let attended = false;
		/** @type {string | null} */
		let checkIn = null;
		for (const assignment of assignments) {
			if (assignment.attended) attended = true;
			if (!checkIn && assignment.checkedInAt) {
				const shift = shiftMap.get(assignment.shiftId ?? '') ?? {};
				checkIn = formatDate(assignment.checkedInAt, shift.timezone, {
					hour: 'numeric',
					minute: '2-digit'
				});
			}
		}
		return { attended, checkIn };
	}

	/**
	 * @param {any[]} [assignments]
	 */
	function calculateScheduledHours(assignments = []) {
		return calculateScheduledHoursForAssignments(assignments, shiftMap);
	}

	/**
	 * @param {any} signup
	 */
	function findProfileForSignup(signup) {
		const userId =
			signup?.volunteer_user_id ?? signup?.volunteerUserId ?? signup?.user_id ?? signup?.userId;
		const profileId = signup?.volunteer_user_id;

		return (
			profileRecords.find((/** @type {any} */ p) => {
				if (userId && String(p.user_id) === String(userId)) return true;
				if (profileId && String(p.id) === String(profileId)) return true;
				return false;
			}) ?? null
		);
	}

	/**
	 * @param {any} signup
	 * @param {any[]} assignments
	 * @param {any[]} responses
	 * @param {any} profile
	 */
	function normalizeVolunteer(signup, assignments, responses, profile) {
		const sortedAssignments = sortAssignmentsByStart(assignments);
		const status = deriveManagedVolunteerStatus(sortedAssignments);

		const waitlisted = status === 'waitlisted';
		const attendance = deriveAttendance(sortedAssignments);
		let shiftIds = sortedAssignments
			.map((assignment) => assignment.shiftId)
			.filter((value) => value !== null && value !== undefined);

		if (shiftIds.length === 0 && signup.opportunity_id) {
			const opportunityId = String(signup.opportunity_id);
			const opportunity = opportunityGroups.find(
				(/** @type {any} */ group) => group.id === opportunityId
			);
			if (opportunity) {
				shiftIds = opportunity.shifts.map((/** @type {any} */ shift) => shift.id);
			}
		}

		const primaryShiftId = shiftIds[0] ?? null;
		const scheduledHours = calculateScheduledHours(sortedAssignments);
		const nameSource =
			profile?.full_name ||
			signup?.volunteer_name ||
			signup?.full_name ||
			signup?.volunteer_email ||
			'Volunteer';

		return {
			id: signup?.id ? String(signup.id) : undefined,
			signupId: signup?.id ? String(signup.id) : undefined,
			signup,
			assignments: sortedAssignments,
			responses,
			profile,
			name: nameSource,
			email: signup?.volunteer_email || signup?.email || profile?.email || '',
			phone: signup?.volunteer_phone || signup?.phone || profile?.phone || '',
			status,
			waitlisted,
			attended: attendance.attended,
			checkIn: attendance.checkIn,
			shiftIds,
			hasMultipleShifts: sortedAssignments.length > 1 || shiftIds.length > 1,
			primaryShiftId,
			scheduledHours,
			emergencyContactName: signup?.emergency_contact_name || profile?.emergency_contact_name || '',
			emergencyContactPhone:
				signup?.emergency_contact_phone || profile?.emergency_contact_phone || '',
			notes: signup?.host_notes || signup?.notes || signup?.internal_notes || '',
			displayShifts: shiftIds
				.map((/** @type {string} */ id) => shiftMap.get(id)?.windowLabel)
				.filter(Boolean)
		};
	}

	const initialVolunteers = signupsRaw.map((/** @type {any} */ signup) => {
		const assignments = assignmentsBySignupId.get(String(signup.id)) ?? [];
		const responses = responsesBySignupId.get(String(signup.id)) ?? [];
		const profile = findProfileForSignup(signup);
		return normalizeVolunteer(signup, assignments, responses, profile);
	});

	let volunteers = $state(initialVolunteers);
	/** @type {string[]} */
	let activityLog = $state([]);
	let sendStatusNotifications = $state(true);
	/** @type {any[]} */
	let statusEmailFailures = $state([]);

	/** @type {Map<string, string>} */
	const pendingStatusIntents = new Map();

	/**
	 * @param {string} assignmentId
	 */
	async function loadPersistedAssignmentFromApi(assignmentId) {
		const response = await fetch(
			`/api/v1/volunteer-signup-shifts/${encodeURIComponent(assignmentId)}`,
			{ cache: 'no-store' }
		);
		let payload = null;
		const raw = await response.text();
		if (raw) {
			try {
				payload = JSON.parse(raw);
			} catch {
				payload = null;
			}
		}
		if (response.status === 404) {
			return null;
		}
		if (!response.ok) {
			throw new Error(
				payload?.error || response.statusText || 'Unable to verify saved assignment status.'
			);
		}
		return payload?.data ?? null;
	}

	/**
	 * @param {string} assignmentId
	 * @param {any} persistedRow
	 */
	function applyPersistedAssignmentState(assignmentId, persistedRow) {
		const targetId = String(assignmentId);
		const current = findCurrentAssignmentSnapshot(volunteers, targetId);
		if (!current) {
			return { changed: false, volunteer: null, assignment: null };
		}

		if (persistedRow === null || persistedRow === undefined) {
			const nextAssignments = (current.volunteer.assignments ?? []).filter(
				(/** @type {any} */ item) => String(item.id) !== targetId
			);
			const updatedVolunteer = updateVolunteerState(current.volunteer.id, {
				assignments: nextAssignments,
				signup: current.volunteer.signup
			});
			return { changed: true, volunteer: updatedVolunteer, assignment: null };
		}

		const normalized = normalizeAssignment({
			...current.assignment,
			...(typeof persistedRow === 'object' ? persistedRow : {})
		});
		if (!normalized) {
			return { changed: false, volunteer: current.volunteer, assignment: current.assignment };
		}

		const statusChanged =
			normalizeAssignmentStatus(current.assignment.status) !==
			normalizeAssignmentStatus(normalized.status);
		const shiftChanged =
			String(current.assignment.shiftId ?? '') !== String(normalized.shiftId ?? '');
		const revisionChanged =
			parseAssignmentRevision(current.assignment.revision) !==
			parseAssignmentRevision(normalized.revision);

		const nextAssignments = sortAssignmentsByStart(
			(current.volunteer.assignments ?? []).map((/** @type {any} */ item) =>
				String(item.id) === targetId ? normalized : item
			)
		);
		const updatedVolunteer = updateVolunteerState(current.volunteer.id, {
			assignments: nextAssignments,
			signup: current.volunteer.signup
		});
		return {
			changed: statusChanged || shiftChanged || revisionChanged,
			volunteer: updatedVolunteer,
			assignment: normalized
		};
	}

	const statusEmailCoordinator = createStatusEmailCoordinator({
		getVolunteers: () => volunteers,
		getFailures: () => statusEmailFailures,
		setFailures: (nextFailures) => {
			statusEmailFailures = nextFailures;
		},
		sendEmail,
		loadPersistedAssignment: loadPersistedAssignmentFromApi,
		applyPersistedAssignment: applyPersistedAssignmentState,
		emailStatusTriggers,
		onSendSuccess: (details) => {
			addActivityEntry(`Sent ${details.status} email to ${details.volunteerName}.`);
			toaster.success({
				title: `Status updated — emailed ${details.volunteerName}.`
			});
		},
		onSendFailure: (failure, error) => {
			console.error('Failed to send volunteer shift email', error);
			addActivityEntry(`Failed to send status email to ${failure.volunteerName}.`);
			toaster.error({
				title: `Failed to email ${failure.volunteerName}`,
				description: `${failure.error} Retry from the banner in Volunteers.`
			});
		},
		onRetrySuccess: (entry) => {
			addActivityEntry(`Sent retried ${entry.status} email to ${entry.volunteerName}.`);
			toaster.success({ title: `Status email sent to ${entry.volunteerName}.` });
		},
		onRetryFailure: (entry, nextError) => {
			toaster.error({
				title: `Retry failed for ${entry.volunteerName}`,
				description: nextError
			});
		},
		onRetryDiscarded: (entry) => {
			addActivityEntry(`Skipped outdated ${entry.status} email retry for ${entry.volunteerName}.`);
		}
	});

	/**
	 * @param {any} id
	 * @param {Record<string, any>} updates
	 */
	function updateVolunteerState(id, updates) {
		/** @type {any} */
		let updatedVolunteer = null;
		volunteers = volunteers.map((/** @type {any} */ volunteer) => {
			if (volunteer.id !== id) return volunteer;
			const nextSignup = updates.signup ?? volunteer.signup;
			const nextAssignments = updates.assignments ?? volunteer.assignments;
			const nextResponses = updates.responses ?? volunteer.responses;
			const nextProfile = updates.profile ?? volunteer.profile;
			updatedVolunteer = normalizeVolunteer(
				nextSignup,
				nextAssignments,
				nextResponses,
				nextProfile
			);
			return updatedVolunteer;
		});
		return updatedVolunteer;
	}

	/**
	 * @param {string} message
	 */
	function addActivityEntry(message) {
		if (!message) return;
		activityLog = [message, ...activityLog].slice(0, 50);
	}

	/**
	 * @param {any} id
	 */
	function volunteerById(id) {
		return volunteers.find((/** @type {any} */ volunteer) => volunteer.id === id);
	}

	/**
	 * @param {any} volunteer
	 */
	function resolveVolunteerEmail(volunteer) {
		const candidates = [
			volunteer?.email,
			volunteer?.signup?.volunteer_email,
			volunteer?.signup?.email,
			volunteer?.profile?.email
		];
		for (const value of candidates) {
			if (typeof value !== 'string') continue;
			const trimmed = value.trim();
			if (trimmed) return trimmed;
		}
		return '';
	}

	/**
	 * @param {any} volunteer
	 * @param {string} fallbackEmail
	 */
	function resolveVolunteerName(volunteer, fallbackEmail) {
		const candidates = [
			volunteer?.name,
			volunteer?.signup?.volunteer_name,
			volunteer?.signup?.full_name
		];
		for (const value of candidates) {
			if (typeof value !== 'string') continue;
			const trimmed = value.trim();
			if (trimmed) return trimmed;
		}
		return fallbackEmail;
	}

	/**
	 * @param {{ volunteer: any, assignment: any, statusOverride?: string }} params
	 */
	function buildShiftStatusEmailDetails({ volunteer, assignment, statusOverride = undefined }) {
		if (!assignment?.shiftId) return null;

		const targetStatus = statusOverride
			? String(statusOverride)
			: assignment?.status
				? String(assignment.status)
				: '';
		const normalizedTargetStatus = normalizeAssignmentStatus(targetStatus);
		if (!normalizedTargetStatus || !emailStatusTriggers.has(normalizedTargetStatus)) return null;

		const volunteerEmail = resolveVolunteerEmail(volunteer);
		if (!volunteerEmail) return null;

		const normalizedShift = shiftMap.get(assignment.shiftId) ?? null;
		const rawShift = rawShiftMap.get(assignment.shiftId) ?? null;
		const fallbackShift =
			!rawShift && normalizedShift
				? {
						id: normalizedShift.id,
						title: normalizedShift.optionLabel || normalizedShift.windowLabel || 'Volunteer shift',
						starts_at: normalizedShift.startsAt ?? null,
						ends_at: normalizedShift.endsAt ?? null,
						timezone: normalizedShift.timezone ?? eventTimezone,
						location_name: '',
						location_address: '',
						notes: ''
					}
				: null;
		const shiftsForEmail = rawShift ? [rawShift] : fallbackShift ? [fallbackShift] : [];
		if (!shiftsForEmail.length) return null;

		let eventUrl = '';
		let origin = '';
		if (typeof window !== 'undefined') {
			eventUrl = window.location.href;
			origin = window.location.origin;
		}

		let shiftsUrl = '';
		if (origin) {
			try {
				shiftsUrl = new URL('/volunteer/shifts', origin).toString();
			} catch (error) {
				console.warn('Unable to resolve volunteer shifts URL', error);
				shiftsUrl = '';
			}
		}

		const opportunityId =
			normalizedShift?.opportunityId ??
			rawShift?.opportunity_id ??
			rawShift?.volunteer_opportunity_id ??
			null;
		const rawOpportunity =
			opportunityId !== null && opportunityId !== undefined
				? (rawOpportunityMap.get(String(opportunityId)) ?? null)
				: null;
		const fallbackOpportunity = normalizedShift
			? { title: normalizedShift.opportunityTitle || 'Volunteer activity' }
			: null;
		const opportunity = rawOpportunity ?? fallbackOpportunity;

		const volunteerName = resolveVolunteerName(volunteer, volunteerEmail);

		const emailPayload = buildVolunteerStatusUpdateEmail({
			event,
			opportunity,
			shifts: shiftsForEmail,
			volunteer: { name: volunteerName, email: volunteerEmail },
			hostGroup,
			contactEmail,
			contactPhone,
			hostEmail: organizerEmail,
			eventUrl,
			shiftsUrl,
			status: targetStatus
		});

		if (!emailPayload) return null;

		const shiftLabel =
			normalizedShift?.optionLabel ||
			normalizedShift?.windowLabel ||
			rawShift?.title ||
			fallbackShift?.title ||
			'';
		const opportunityTitle =
			normalizedShift?.opportunityTitle || opportunity?.title?.trim?.() || '';

		return {
			emailPayload,
			volunteerName,
			volunteerEmail,
			status: targetStatus,
			shiftId: assignment.shiftId,
			opportunityTitle,
			shiftLabel
		};
	}

	/**
	 * @param {{ volunteer: any, assignment: any, statusOverride?: string, revision?: number }} params
	 */
	async function sendShiftStatusEmailInline({
		volunteer,
		assignment,
		statusOverride = undefined,
		revision = undefined
	}) {
		if (!assignment?.id || !assignment?.shiftId) return;
		const emailDetails = buildShiftStatusEmailDetails({
			volunteer,
			assignment,
			statusOverride
		});
		if (!emailDetails) return;

		await statusEmailCoordinator.sendStatusEmail({
			assignmentId: String(assignment.id),
			shiftId: String(assignment.shiftId),
			status: emailDetails.status,
			volunteerName: emailDetails.volunteerName,
			volunteerEmail: emailDetails.volunteerEmail,
			shiftLabel: emailDetails.shiftLabel,
			emailPayload: emailDetails.emailPayload,
			revision,
			persistedRevision: parseAssignmentRevision(assignment?.revision)
		});
	}

	/**
	 * @param {string} failureId
	 */
	async function retryStatusEmail(failureId) {
		await statusEmailCoordinator.retryStatusEmail(failureId);
	}

	/**
	 * @param {string} failureId
	 */
	function dismissStatusEmailFailure(failureId) {
		statusEmailCoordinator.dismissFailure(failureId);
	}

	/**
	 * @param {string} assignmentId
	 * @param {string} status
	 */
	async function updateAssignmentStatus(assignmentId, status) {
		if (!assignmentId) return;
		const targetId = String(assignmentId);
		const initialSnapshot = findCurrentAssignmentSnapshot(volunteers, targetId);
		if (!initialSnapshot) return;

		const fallbackVolunteerName = initialSnapshot.volunteer.name;
		pendingStatusIntents.set(targetId, status);

		try {
			const outcome = await statusEmailCoordinator.mutateAssignment({
				assignmentId: targetId,
				performWrite: async ({ beforeSnapshot, preconditions }) => {
					const response = await updateVolunteerSignupShift(
						targetId,
						{ status },
						preconditions ? { query: preconditions } : undefined
					);
					const payload = response?.data ?? response;
					return {
						action: 'update',
						row:
							payload && typeof payload === 'object'
								? { ...beforeSnapshot.assignment, status, ...payload }
								: { ...beforeSnapshot.assignment, status }
					};
				}
			});

			if (outcome.isLatest) {
				pendingStatusIntents.delete(targetId);
			}

			if (outcome.status === 'missing' || outcome.status === 'superseded') {
				return;
			}

			if (outcome.status === 'conflict' || outcome.status === 'not_found') {
				addActivityEntry(
					`Refreshed ${fallbackVolunteerName}'s shift after another update changed it.`
				);
				toaster.error({
					title: 'Shift changed before save',
					description: `Refreshed ${fallbackVolunteerName}'s shift to match the latest saved status.`
				});
				return;
			}

			const updatedVolunteer = outcome.applied?.volunteer ?? outcome.snapshot?.volunteer;
			const updatedAssignment = outcome.applied?.assignment ?? outcome.snapshot?.assignment;
			if (!updatedVolunteer || !updatedAssignment) return;

			const volunteerName = updatedVolunteer.name || fallbackVolunteerName;
			const statusChanged = outcome.beforeSnapshot?.status !== outcome.snapshot?.status;

			addActivityEntry(`Set status to ${status} for ${volunteerName}'s shift.`);

			if (statusChanged) {
				if (
					sendStatusNotifications &&
					emailStatusTriggers.has(normalizeAssignmentStatus(updatedAssignment.status))
				) {
					await sendShiftStatusEmailInline({
						volunteer: updatedVolunteer,
						assignment: updatedAssignment,
						revision: outcome.revision
					});
				} else {
					statusEmailCoordinator.pruneStaleFailures();
					toaster.success({
						title: sendStatusNotifications
							? `Updated shift status for ${volunteerName}.`
							: `Updated ${volunteerName} (status emails muted).`
					});
				}
			}
		} catch (error) {
			if (pendingStatusIntents.get(targetId) === status) {
				pendingStatusIntents.delete(targetId);
			}
			const err = /** @type {any} */ (error);
			console.error(`Failed to set status to ${status}`, err);
			addActivityEntry(`Failed to update status for ${fallbackVolunteerName}.`);
			toaster.error({
				title: 'Status update failed',
				description: err?.message || `Unable to update shift status for ${fallbackVolunteerName}.`
			});
		}
	}

	/**
	 * @param {string} assignmentId
	 */
	function approveAssignment(assignmentId) {
		updateAssignmentStatus(assignmentId, 'approved');
	}

	/**
	 * @param {string} assignmentId
	 */
	function declineAssignment(assignmentId) {
		updateAssignmentStatus(assignmentId, 'declined');
	}

	/**
	 * @param {string} assignmentId
	 */
	function waitlistAssignment(assignmentId) {
		const volunteer = volunteers.find((/** @type {any} */ v) =>
			v.assignments.some((/** @type {any} */ a) => a.id === assignmentId)
		);
		if (!volunteer) return;
		const assignment = volunteer.assignments.find((/** @type {any} */ a) => a.id === assignmentId);
		if (!assignment) return;
		const effectiveStatus = pendingStatusIntents.get(String(assignmentId)) ?? assignment.status;
		const isWaitlisted = normalizeAssignmentStatus(effectiveStatus) === 'waitlisted';
		updateAssignmentStatus(assignmentId, isWaitlisted ? 'pending' : 'waitlisted');
	}

	/**
	 * @param {string | null} assignmentId
	 * @param {string | boolean} status
	 */
	async function setAssignmentPresent(assignmentId, status) {
		if (!assignmentId) return;
		const targetId = String(assignmentId);
		const resolvedStatus =
			typeof status === 'boolean' ? (status ? 'checked_in' : 'approved') : status;
		const initialSnapshot = findCurrentAssignmentSnapshot(volunteers, targetId);
		if (!initialSnapshot) return;

		const fallbackVolunteerName = initialSnapshot.volunteer.name;
		pendingStatusIntents.set(targetId, resolvedStatus);

		try {
			const outcome = await statusEmailCoordinator.mutateAssignment({
				assignmentId: targetId,
				performWrite: async ({ beforeSnapshot, preconditions }) => {
					const response = await updateVolunteerSignupShift(
						targetId,
						{ status: resolvedStatus },
						preconditions ? { query: preconditions } : undefined
					);
					const payload = response?.data ?? response;
					return {
						action: 'update',
						row:
							payload && typeof payload === 'object'
								? { ...beforeSnapshot.assignment, status: resolvedStatus, ...payload }
								: { ...beforeSnapshot.assignment, status: resolvedStatus }
					};
				}
			});

			if (outcome.isLatest) {
				pendingStatusIntents.delete(targetId);
			}

			if (outcome.status === 'missing' || outcome.status === 'superseded') {
				return;
			}

			if (outcome.status === 'conflict' || outcome.status === 'not_found') {
				addActivityEntry(
					`Refreshed ${fallbackVolunteerName}'s shift after another update changed it.`
				);
				toaster.error({
					title: 'Shift changed before save',
					description: `Refreshed ${fallbackVolunteerName}'s shift to match the latest saved status.`
				});
				return;
			}

			const volunteerName =
				outcome.applied?.volunteer?.name ??
				outcome.snapshot?.volunteer?.name ??
				fallbackVolunteerName;
			addActivityEntry(`Set status to ${resolvedStatus} for ${volunteerName}'s shift.`);
		} catch (error) {
			if (pendingStatusIntents.get(targetId) === resolvedStatus) {
				pendingStatusIntents.delete(targetId);
			}
			const err = /** @type {any} */ (error);
			console.error(`Failed to set status to ${resolvedStatus}`, err);
			addActivityEntry(`Failed to update status for ${fallbackVolunteerName}.`);
			toaster.error({
				title: 'Attendance update failed',
				description: err?.message || `Unable to update attendance for ${fallbackVolunteerName}.`
			});
		}
	}

	/**
	 * Updates only the targeted assignment on a signup without deleting sibling shift assignments.
	 *
	 * @param {string} id
	 * @param {string | null} shiftId
	 * @param {string | null} [assignmentId]
	 */
	async function moveVolunteerToShift(id, shiftId, assignmentId = null) {
		const volunteer = volunteerById(id);
		if (!volunteer?.signupId) return;
		const assignments = volunteer.assignments ?? [];

		const plan = planTargetedShiftMove(assignments, {
			assignmentId,
			targetShiftId: shiftId,
			primaryShiftId: volunteer.primaryShiftId
		});

		if (plan.action === 'noop') {
			return;
		}

		if (plan.action === 'duplicate') {
			toaster.error({
				title: 'Already assigned to shift',
				description: `${volunteer.name} is already assigned to that shift.`
			});
			return;
		}

		if (plan.action === 'delete') {
			const targetId = plan.targetAssignment?.id ? String(plan.targetAssignment.id) : '';
			if (!targetId) return;
			pendingStatusIntents.delete(targetId);
			try {
				const outcome = await statusEmailCoordinator.mutateAssignment({
					assignmentId: targetId,
					performWrite: async ({ preconditions }) => {
						await deleteVolunteerSignupShift(
							targetId,
							preconditions ? { query: preconditions } : undefined
						);
						return { action: 'delete', row: null };
					}
				});
				if (outcome.status === 'missing' || outcome.status === 'superseded') {
					return;
				}
				if (outcome.status === 'conflict') {
					addActivityEntry(`Refreshed ${volunteer.name}'s shift after another update changed it.`);
					toaster.error({
						title: 'Shift changed before save',
						description: `Refreshed ${volunteer.name}'s shift to match the latest saved state.`
					});
					return;
				}
				const currentVolunteer = volunteerById(id) ?? volunteer;
				addActivityEntry(`Removed ${currentVolunteer.name} from shift.`);
				toaster.success({ title: `Removed ${currentVolunteer.name} from shift.` });
			} catch (error) {
				const err = /** @type {any} */ (error);
				console.error('Failed to remove volunteer shift', err);
				addActivityEntry(`Failed to remove ${volunteer.name} from their shift.`);
				toaster.error({
					title: 'Shift removal failed',
					description: err?.message || 'Unable to remove shift assignment.'
				});
			}
			return;
		}

		const shift = shiftMap.get(plan.targetShiftId);
		if (!shift) return;

		if (plan.action === 'update' && plan.targetAssignment?.id) {
			const targetId = String(plan.targetAssignment.id);
			try {
				const outcome = await statusEmailCoordinator.mutateAssignment({
					assignmentId: targetId,
					performWrite: async ({ beforeSnapshot, preconditions }) => {
						const response = await updateVolunteerSignupShift(
							targetId,
							{ shift_id: plan.targetShiftId },
							preconditions ? { query: preconditions } : undefined
						);
						const payload = response?.data ??
							response ?? { ...beforeSnapshot.assignment, shift_id: plan.targetShiftId };
						return {
							action: 'update',
							row: {
								...beforeSnapshot.assignment,
								...(payload && typeof payload === 'object' ? payload : {}),
								shift_id: plan.targetShiftId
							}
						};
					}
				});
				if (outcome.status === 'missing' || outcome.status === 'superseded') {
					return;
				}
				if (outcome.status === 'conflict' || outcome.status === 'not_found') {
					addActivityEntry(`Refreshed ${volunteer.name}'s shift after another update changed it.`);
					toaster.error({
						title: 'Shift changed before save',
						description: `Refreshed ${volunteer.name}'s shift to match the latest saved state.`
					});
					return;
				}
				const currentVolunteer = outcome.applied?.volunteer ?? volunteerById(id) ?? volunteer;
				addActivityEntry(`Moved ${currentVolunteer.name} to ${shift.optionLabel}.`);
				toaster.success({ title: `Moved ${currentVolunteer.name} to ${shift.optionLabel}.` });
			} catch (error) {
				const err = /** @type {any} */ (error);
				console.error('Failed to move volunteer shift', err);
				addActivityEntry(`Failed to move ${volunteer.name} to the selected shift.`);
				toaster.error({
					title: 'Shift move failed',
					description: err?.message || 'Unable to move volunteer to the selected shift.'
				});
			}
			return;
		}

		if (plan.action === 'create') {
			try {
				const response = await createVolunteerSignupShift({
					signup_id: volunteer.signupId,
					shift_id: plan.targetShiftId,
					status: volunteer.status || 'pending'
				});
				const created = response?.data ??
					response ?? {
						signup_id: volunteer.signupId,
						shift_id: plan.targetShiftId,
						status: volunteer.status || 'pending'
					};
				const normalized = normalizeAssignment(created);
				if (!normalized) return;
				const currentVolunteer = volunteerById(id) ?? volunteer;
				const nextAssignments = sortAssignmentsByStart([
					...(currentVolunteer.assignments ?? []),
					normalized
				]);
				updateVolunteerState(id, {
					assignments: nextAssignments,
					signup: currentVolunteer.signup
				});
				if (normalized.id) {
					statusEmailCoordinator.advanceRevision(normalized.id);
				}
				addActivityEntry(`Assigned ${currentVolunteer.name} to ${shift.optionLabel}.`);
				toaster.success({ title: `Assigned ${currentVolunteer.name} to ${shift.optionLabel}.` });
			} catch (error) {
				const err = /** @type {any} */ (error);
				console.error('Failed to assign volunteer shift', err);
				addActivityEntry(`Failed to assign ${volunteer.name} to the selected shift.`);
				toaster.error({
					title: 'Shift assignment failed',
					description: err?.message || 'Unable to assign volunteer to the selected shift.'
				});
			}
		}
	}

	/**
	 * @param {any} profile
	 * @param {string} email
	 */
	function profileMatchesEmail(profile, email) {
		if (!profile) return false;
		const profileEmail = (profile?.email ?? '').trim().toLowerCase();
		return profileEmail && profileEmail === email;
	}

	/**
	 * @param {any} profile
	 * @param {any} details
	 */
	function normalizeProfileForVolunteer(profile, details) {
		if (!profile) {
			return {
				email: details.email,
				full_name: details.name || null,
				phone: details.phone || null,
				emergency_contact_name: details.emergencyContactName || null,
				emergency_contact_phone: details.emergencyContactPhone || null
			};
		}

		return {
			...profile,
			email: details.email,
			full_name: details.name || profile.full_name || profile.name || null,
			phone: details.phone || profile.phone || null,
			emergency_contact_name:
				details.emergencyContactName || profile.emergency_contact_name || null,
			emergency_contact_phone:
				details.emergencyContactPhone || profile.emergency_contact_phone || null
		};
	}

	/**
	 * @param {any} details
	 */
	async function addVolunteerToShift(details) {
		const email = (details?.email ?? '').trim();
		const normalizedEmail = email.toLowerCase();
		if (!email) {
			return { ok: false, error: 'Email is required.' };
		}

		const shiftId = details?.shiftId ?? '';
		const shift = shiftMap.get(shiftId);
		if (!shift) {
			return { ok: false, error: 'Select a valid shift to assign the volunteer.' };
		}

		const duplicate = volunteers.find(
			(/** @type {any} */ volunteer) =>
				volunteer.email?.toLowerCase() === normalizedEmail &&
				(volunteer.assignments ?? []).some(
					(/** @type {any} */ assignment) => assignment.shiftId === shiftId
				)
		);
		if (duplicate) {
			return {
				ok: false,
				error: 'That volunteer is already assigned to the selected shift.'
			};
		}

		const name = (details?.name ?? '').trim();
		const phone = (details?.phone ?? '').trim();
		const emergencyContactName = (details?.emergencyContactName ?? '').trim();
		const emergencyContactPhone = (details?.emergencyContactPhone ?? '').trim();
		const status = details?.status ?? 'approved';

		/** @type {any} */
		let profile = null;
		if (details?.profileId) {
			profile =
				profileRecords.find((/** @type {any} */ p) => String(p.id) === String(details.profileId)) ??
				null;
		}
		if (!profile) {
			profile =
				profileRecords.find((/** @type {any} */ p) => profileMatchesEmail(p, normalizedEmail)) ??
				null;
		}

		const hasProfileReference = Boolean(details?.profileId || details?.userId);
		const profileFromReferenceOnly = !profile && hasProfileReference;

		if (profileFromReferenceOnly) {
			profile = {
				id: details?.profileId ?? null,
				user_id: details?.userId ?? null,
				email,
				full_name: name || null,
				phone: phone || null,
				emergency_contact_name: emergencyContactName || null,
				emergency_contact_phone: emergencyContactPhone || null
			};
		}

		if (!profile) {
			profile = {
				id: null,
				user_id: null,
				email,
				full_name: name || null,
				phone: phone || null,
				emergency_contact_name: emergencyContactName || null,
				emergency_contact_phone: emergencyContactPhone || null
			};
		} else if (!profileFromReferenceOnly && profile?.id) {
			/** @type {Record<string, any>} */
			const updates = {};
			if (name && name !== (profile.full_name ?? profile.name ?? '')) {
				updates.full_name = name;
			}
			if (phone && phone !== (profile.phone ?? '')) {
				updates.phone = phone;
			}
			if (emergencyContactName && emergencyContactName !== (profile.emergency_contact_name ?? '')) {
				updates.emergency_contact_name = emergencyContactName;
			}
			if (
				emergencyContactPhone &&
				emergencyContactPhone !== (profile.emergency_contact_phone ?? '')
			) {
				updates.emergency_contact_phone = emergencyContactPhone;
			}

			if (Object.keys(updates).length > 0) {
				try {
					const response = await fetch(`/api/v1/profiles/${profile.id}`, {
						method: 'PUT',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(updates)
					});
					const payload = await response.json();
					if (response.ok) {
						profile = payload?.data ?? payload ?? profile;
						profileRecords = profileRecords.map((/** @type {any} */ row) =>
							String(row.id) === String(profile.id) ? profile : row
						);
					} else {
						console.warn('Unable to update profile details', payload?.error);
					}
				} catch (error) {
					console.warn('Failed to update volunteer profile details', error);
				}
			}
		}

		const volunteerUserId =
			details?.userId ?? profile?.user_id ?? profile?.userId ?? profile?.volunteer_user_id ?? null;
		const volunteerName = profile?.full_name || email;

		let signupRecord;
		try {
			const response = await createVolunteerSignup({
				event_id: event?.id ?? null,
				opportunity_id: shift?.opportunityId ?? shift?.groupId ?? null,
				volunteer_user_id: volunteerUserId,
				volunteer_name: volunteerName,
				volunteer_email: email,
				volunteer_phone: phone || profile?.phone || null,
				emergency_contact_name: emergencyContactName || profile?.emergency_contact_name || null,
				emergency_contact_phone: emergencyContactPhone || profile?.emergency_contact_phone || null,
				signed_waiver: true,
				source: 'host-added'
			});
			signupRecord = response?.data ?? response;
			if (!signupRecord?.id) {
				throw new Error('Signup creation failed.');
			}
		} catch (error) {
			const err = /** @type {any} */ (error);
			console.error('Failed to create volunteer signup', err);
			return {
				ok: false,
				error: err?.message || 'Unable to create the volunteer signup.'
			};
		}

		let assignment;
		try {
			const response = await createVolunteerSignupShift({
				signup_id: signupRecord.id,
				shift_id: shiftId,
				status
			});
			const created = response?.data ??
				response ?? {
					signup_id: signupRecord.id,
					shift_id: shiftId,
					status
				};
			assignment = normalizeAssignment({
				status,
				...(created && typeof created === 'object' ? created : {})
			});
		} catch (error) {
			const err = /** @type {any} */ (error);
			console.error('Failed to create volunteer shift assignment', err);
			return {
				ok: false,
				error: err?.message || 'Unable to assign the volunteer to the shift.'
			};
		}

		const volunteerProfile = normalizeProfileForVolunteer(profile, {
			email,
			name,
			phone,
			emergencyContactName,
			emergencyContactPhone
		});
		const volunteerEntry = normalizeVolunteer(signupRecord, [assignment], [], volunteerProfile);
		volunteers = [volunteerEntry, ...volunteers];
		const initialRevision = assignment?.id
			? statusEmailCoordinator.advanceRevision(assignment.id)
			: 0;

		if (sendStatusNotifications && manualStatusEmailTriggers.has(status) && assignment) {
			await sendShiftStatusEmailInline({
				volunteer: volunteerEntry,
				assignment,
				statusOverride: status,
				revision: initialRevision
			});
		}

		const additionMessage = `Added ${volunteerEntry.name} to ${shift.optionLabel} as ${status}.`;
		addActivityEntry(additionMessage);

		return {
			ok: true,
			message: `${volunteerEntry.name} was added to ${shift.optionLabel}.`
		};
	}

	const statusFilters = [
		{ value: 'all', label: 'All statuses' },
		{ value: 'approved', label: 'Approved' },
		{ value: 'pending', label: 'Pending' },
		{ value: 'waitlisted', label: 'Waitlisted' },
		{ value: 'no_show', label: 'No Show' },
		{ value: 'declined', label: 'Declined' },
		{ value: 'cancelled', label: 'Cancelled' }
	];

	const activityFilterOptions = opportunityGroups
		.filter((/** @type {any} */ group) => group.id && group.shifts.length)
		.map((/** @type {any} */ group) => ({ value: String(group.id), label: group.title }));

	const initialActivity =
		activityFilterOptions.length === 1 ? activityFilterOptions[0].value : 'all';

	let selectedStatus = $state('all');
	let selectedActivityId = $state(initialActivity);
	let selectedShiftId = $state('all');
	let searchTerm = $state('');

	/**
	 * @param {string} value
	 */
	function handleActivityChange(value) {
		selectedActivityId = value;
		if (value !== 'all' && selectedShiftId !== 'all') {
			const shift = shiftMap.get(selectedShiftId);
			if (!shift || String(shift.groupId ?? shift.opportunityId ?? '') !== String(value)) {
				selectedShiftId = 'all';
			}
		}
	}

	const shiftOptions = Array.from(shiftMap.values());

	const shiftFilterOptions = $derived.by(() => {
		if (selectedActivityId === 'all') {
			if (shiftOptions.length <= 1) return [];
			const includeActivityName = activityFilterOptions.length > 1;
			return shiftOptions.map((shift) => ({
				value: shift.id,
				label: includeActivityName
					? `${shift.opportunityTitle} · ${shift.optionLabel}`
					: shift.optionLabel
			}));
		}
		const group = opportunityGroups.find(
			(/** @type {any} */ item) => item.id === selectedActivityId
		);
		if (!group) return [];
		return group.shifts.map((/** @type {any} */ shift) => ({
			value: shift.id,
			label: shift.optionLabel
		}));
	});

	const filteredVolunteers = $derived(
		filterVolunteerAssignments(volunteers, {
			selectedStatus,
			selectedActivityId,
			selectedShiftId,
			searchTerm,
			shiftMap
		})
	);

	const volunteerCounts = $derived(computeVolunteerCounts(volunteers));

	const allowedEmailTypes = MANAGED_ALLOWED_EMAIL_TYPES;

	/**
	 * @param {any} row
	 */
	function normalizeEmailRecord(row) {
		if (!row) return null;
		const sendOffsetMinutes = toNumber(
			row.send_offset_minutes ?? row.sendOffsetMinutes ?? row.schedule_offset_minutes
		);
		const emailType = normalizeManagedEmailType(
			row.email_type ?? row.emailType ?? 'reminder',
			allowedEmailTypes
		);
		const isActive = row.is_active !== false && row.isActive !== false;
		const defaultSendOffset = emailType === 'immediate' || !isActive ? 0 : 1440;
		const requireConfirmation = !!(row.require_confirmation ?? row.requireConfirmation);
		const body = normalizeConfirmationEmailBody(row.body ?? '', emailType, requireConfirmation);
		return {
			id: row.id ? String(row.id) : null,
			eventId: row.event_id ? String(row.event_id) : event?.id ? String(event.id) : null,
			emailType,
			isActive,
			subject: row.subject ?? '',
			body,
			sendOffsetMinutes: Number.isFinite(sendOffsetMinutes) ? sendOffsetMinutes : defaultSendOffset,
			requireConfirmation,
			surveyUrl: row.survey_url ?? row.surveyUrl ?? '',
			lastSentAt: row.last_sent_at ?? row.lastSentAt ?? null,
			createdAt: row.created_at ?? row.createdAt ?? null,
			updatedAt: row.updated_at ?? row.updatedAt ?? null,
			...(row.ai_prompt !== undefined || row.aiPrompt !== undefined
				? { aiPrompt: row.ai_prompt ?? row.aiPrompt ?? '' }
				: {}),
			...(row.ai_error !== undefined || row.aiError !== undefined
				? { aiError: row.ai_error ?? row.aiError ?? '' }
				: {})
		};
	}

	let eventEmails = $state(
		eventEmailsRaw
			.map((/** @type {any} */ record) => {
				const normalized = normalizeEmailRecord(record);
				if (!normalized) return null;
				return {
					...normalized,
					aiPrompt: record?.ai_prompt ?? record?.aiPrompt ?? '',
					aiError: record?.ai_error ?? record?.aiError ?? '',
					aiLoading: false,
					aiComposerOpen: false
				};
			})
			.filter(Boolean)
	);

	/**
	 * @param {any} id
	 * @param {Record<string, any>} patch
	 */
	function updateEmailLocal(id, patch) {
		eventEmails = eventEmails.map((/** @type {any} */ email) =>
			email.id === id ? { ...email, ...patch } : email
		);
	}

	/**
	 * @param {any} record
	 */
	function upsertEmail(record) {
		const normalized = normalizeEmailRecord(record);
		if (!normalized) return;
		const index = eventEmails.findIndex((/** @type {any} */ email) => email.id === normalized.id);
		if (index >= 0) {
			const next = [...eventEmails];
			const resolvedLastSentAt = normalized.lastSentAt ?? next[index].lastSentAt ?? null;
			if (resolvedLastSentAt) {
				composeEmailWithAi.cancel?.(normalized.id);
			}
			next[index] = {
				...next[index],
				...normalized,
				lastSentAt: resolvedLastSentAt,
				aiLoading: false
			};
			eventEmails = next;
		} else {
			eventEmails = [
				{
					...normalized,
					aiPrompt: normalized.aiPrompt ?? '',
					aiError: normalized.aiError ?? '',
					aiLoading: false,
					aiComposerOpen: false
				},
				...eventEmails
			];
		}
	}

	/**
	 * @param {any} email
	 */
	function buildEmailPayload(email) {
		const sendOffsetMinutes = Math.round(email.sendOffsetMinutes ?? 0);
		const emailType =
			email.emailType === 'thankyou'
				? 'thank_you'
				: email.emailType === 'immediate'
					? 'custom'
					: email.emailType;
		return {
			event_id: email.eventId ?? (event?.id ? String(event.id) : null),
			email_type: emailType,
			...(email.isActive === false ? { is_active: false } : {}),
			subject: email.subject ?? '',
			body: email.body ?? '',
			send_offset_minutes: Number.isFinite(sendOffsetMinutes) ? sendOffsetMinutes : 0,
			require_confirmation: email.requireConfirmation ?? false,
			survey_url: email.surveyUrl ?? ''
		};
	}

	const buildContextSnapshot = () =>
		buildVolunteerCommunicationsContextSnapshot({
			eventDetails: communicationsEventDetails,
			opportunities: opportunitiesRaw,
			customQuestions,
			eventEmails,
			eventTypeOptions: [],
			opportunityTypeOptions: [],
			mergeTags: VOLUNTEER_MERGE_TAGS
		});

	async function addEmailTemplate() {
		if (!event?.id) return;
		const payload = {
			event_id: event.id,
			email_type: 'reminder',
			subject: 'Reminder: {{event_title}} starts soon',
			body: "We're excited to have you on the crew!\n\n{{event_details_block}}\n\n{{shift_details_block}}\n\n{{volunteer_portal_block}}",
			send_offset_minutes: 2160,
			require_confirmation: false,
			survey_url: ''
		};
		try {
			const response = await createVolunteerEventEmail(payload);
			const created = response?.data ?? response;
			if (created) {
				upsertEmail(created);
			}
		} catch (error) {
			console.error('Failed to create volunteer email', error);
		}
	}

	let pendingRemoveEmail = $state(/** @type {any} */ (null));
	let confirmRemoveEmailOpen = $state(false);
	let removingEmailId = $state(/** @type {string | null} */ (null));
	let confirmRemoveEmailReturnFocusEl = $state(/** @type {HTMLElement | null} */ (null));

	/**
	 * @param {any} emailType
	 */
	function formatScheduledEmailType(emailType) {
		switch (emailType) {
			case 'reminder':
				return 'Reminder';
			case 'thankyou':
				return 'Thank you';
			case 'follow_up':
				return 'Follow-up';
			case 'custom':
				return 'Custom';
			default:
				return typeof emailType === 'string' && emailType.trim()
					? emailType.replace(/[_-]+/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase())
					: 'Scheduled email';
		}
	}

	const pendingRemoveEmailDetails = $derived.by(() => {
		if (!pendingRemoveEmail) return [];
		const typeLabel = formatScheduledEmailType(pendingRemoveEmail.emailType);
		const subjectLabel =
			typeof pendingRemoveEmail.subject === 'string' && pendingRemoveEmail.subject.trim()
				? pendingRemoveEmail.subject.trim()
				: '(No subject)';
		return [
			{ label: 'Type', value: typeLabel },
			{ label: 'Subject', value: subjectLabel }
		];
	});

	function resolveCommunicationsReturnFocusTarget() {
		if (typeof document === 'undefined') return null;
		const section = document.getElementById('section-communications');
		if (!(section instanceof HTMLElement)) return null;
		const buttons = Array.from(section.querySelectorAll('button'));
		const addEmailButton = buttons.find(
			(button) =>
				button instanceof HTMLButtonElement &&
				!button.disabled &&
				button.textContent?.trim().toLowerCase() === 'add email'
		);
		if (addEmailButton instanceof HTMLElement) return addEmailButton;
		const firstFocusable = section.querySelector(
			'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
		);
		if (firstFocusable instanceof HTMLElement) return firstFocusable;
		return section;
	}

	/**
	 * @param {any} id
	 */
	function requestRemoveEmailTemplate(id) {
		if (!id || removingEmailId !== null) return;
		const targetEmail = eventEmails.find((/** @type {any} */ email) => email.id === id);
		if (!targetEmail) return;
		pendingRemoveEmail = targetEmail;
		confirmRemoveEmailReturnFocusEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		confirmRemoveEmailOpen = true;
	}

	/**
	 * @param {any} id
	 */
	async function removeEmailTemplate(id) {
		if (!id || removingEmailId !== null) return false;
		removingEmailId = String(id);
		composeEmailWithAi.cancel?.(id);
		try {
			await deleteVolunteerEventEmail(id);
			clearScheduledBroadcastDeliveryLedger(event?.id, id);
			eventEmails = eventEmails.filter((/** @type {any} */ email) => email.id !== id);
			toaster.success({ title: 'Scheduled email removed.' });
			const survivingTarget = resolveCommunicationsReturnFocusTarget();
			if (survivingTarget) {
				confirmRemoveEmailReturnFocusEl = survivingTarget;
			}
			return true;
		} catch (error) {
			console.error('Failed to delete volunteer email', error);
			const description =
				error instanceof Error && error.message
					? error.message
					: 'Unable to remove this scheduled email. Please try again.';
			toaster.error({
				title: 'Error removing scheduled email',
				description
			});
			return false;
		} finally {
			removingEmailId = null;
		}
	}

	async function confirmRemoveEmailTemplate() {
		const target = pendingRemoveEmail;
		if (!target?.id) return;
		await removeEmailTemplate(target.id);
		pendingRemoveEmail = null;
	}

	const persistableEmailFields = new Set([
		'emailType',
		'subject',
		'body',
		'sendOffsetMinutes',
		'requireConfirmation',
		'surveyUrl'
	]);

	/**
	 * @param {any} id
	 * @param {Record<string, any>} patch
	 */
	async function updateEmailTemplate(id, patch) {
		if (patch?.lastSentAt || patch?.last_sent_at) {
			composeEmailWithAi.cancel?.(id);
		}
		updateEmailLocal(id, patch);
		const shouldPersist = Object.keys(patch).some((key) => persistableEmailFields.has(key));
		if (!shouldPersist) return;
		const current = eventEmails.find((/** @type {any} */ email) => email.id === id);
		if (!current || current.lastSentAt || current.last_sent_at) return;
		try {
			const payload = buildEmailPayload(current);
			const response = await updateVolunteerEventEmail(id, payload);
			const updated = response?.data ?? response ?? current;
			upsertEmail(updated);
		} catch (error) {
			console.error('Failed to update volunteer email', error);
		}
	}

	const composeEmailWithAi = createVolunteerEmailComposer({
		getEmails: () => eventEmails,
		updateEmailTemplate,
		buildContextSnapshot,
		eventTypeOptions: [],
		opportunityTypeOptions: [],
		mergeTags: VOLUNTEER_MERGE_TAGS
	});

	onDestroy(() => {
		composeEmailWithAi.cancelAll?.();
	});

	/**
	 * @param {{
	 *   subject: string,
	 *   body: string,
	 *   requireConfirmation?: boolean,
	 *   emailId?: string,
	 *   emailType?: string,
	 *   sendOffsetMinutes?: number | null,
	 *   targetStatuses?: string[]
	 * }} params
	 */
	async function sendImmediateVolunteerEmail({
		subject,
		body,
		requireConfirmation,
		emailId,
		emailType,
		sendOffsetMinutes,
		targetStatuses = ['approved']
	}) {
		const targetVolunteers = volunteers.filter((/** @type {any} */ volunteer) =>
			volunteerMatchesTargetStatuses(volunteer, targetStatuses)
		);
		const origin =
			typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
		return deliverVolunteerBroadcastEmail({
			subject,
			body,
			requireConfirmation,
			emailId,
			emailType,
			sendOffsetMinutes,
			targetStatuses,
			targetVolunteers,
			volunteers,
			event,
			eventTimezone,
			opportunityGroups,
			shiftMap,
			hostGroup,
			contactEmail,
			contactPhone,
			origin,
			getEmails: () => eventEmails,
			normalizeStatusFn: normalizeAssignmentStatus,
			createMergeContextFn: createMergeContext,
			renderSubjectFn: renderSubject,
			renderEmailBodyFn: renderEmailBody,
			buildShiftCalendarBlocksFn: buildShiftCalendarBlocks,
			sendEmailFn: sendEmail,
			updateVolunteerEventEmailFn: updateVolunteerEventEmail,
			createVolunteerEventEmailFn: createVolunteerEventEmail,
			buildHistoryPayload: buildImmediateBroadcastRecordPayload,
			upsertEmail,
			updateEmailLocal,
			addActivityEntry
		});
	}

	/**
	 * @param {string[]} assignmentIds
	 * @param {string} status
	 */
	async function setAssignmentsPresent(assignmentIds, status) {
		for (const assignmentId of assignmentIds) {
			await setAssignmentPresent(assignmentId, status);
		}
		addActivityEntry(`Set status to ${status} for ${assignmentIds.length} volunteers.`);
	}

	const sections = [
		{ id: 'volunteers', label: 'Volunteers', icon: IconUsers },
		{ id: 'communications', label: 'Communications', icon: IconMail },
		{ id: 'hosts', label: 'Hosts', icon: IconShield }
	];

	function hasCheckInQueryParam(searchString = '') {
		if (!searchString) return false;
		const queryStart = searchString.indexOf('?');
		const rawQuery = queryStart >= 0 ? searchString.slice(queryStart + 1) : searchString;
		const params = new URLSearchParams(rawQuery);
		return params.get('checkin') === '1' || params.get('mode') === 'checkin';
	}

	const initialCheckInRequested = hasCheckInQueryParam(pageData.returnTo ?? '');

	let activeSection = $state('volunteers');
	let checkInMode = $state(initialCheckInRequested);
	/** @type {HTMLDivElement | null} */
	let manageHeaderEl = $state(null);
	let manageHeaderHeight = $state(0);
	let immediateBroadcastDirty = $state(false);
	let discardCommunicationsConfirmOpen = $state(false);
	/** @type {string | null} */
	let pendingSectionId = $state(null);
	/** @type {HTMLElement | null} */
	let discardCommunicationsReturnFocusEl = $state(null);
	let leaveConfirmOpen = $state(false);

	const hasUnsavedCommunicationsChanges = $derived(
		activeSection === 'communications' && (immediateBroadcastDirty || manageSmsDirty)
	);

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => hasUnsavedCommunicationsChanges && !manageSmsSaving,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		const warn = (/** @type {BeforeUnloadEvent} */ event) => {
			if (!hasUnsavedCommunicationsChanges || manageSmsSaving) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => {
			window.removeEventListener('beforeunload', warn);
		};
	});

	/**
	 * @param {string} id
	 * @param {{ force?: boolean; triggerEl?: EventTarget | null }} [options]
	 */
	function setActiveSection(id, options = {}) {
		if (!sections.some((section) => section.id === id)) return;
		if (activeSection === id) return;
		if (!options?.force && hasUnsavedCommunicationsChanges && !manageSmsSaving) {
			pendingSectionId = id;
			discardCommunicationsReturnFocusEl =
				options?.triggerEl instanceof HTMLElement
					? options.triggerEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
			discardCommunicationsConfirmOpen = true;
			return;
		}
		activeSection = id;
	}

	function cancelDiscardCommunicationsSwitch() {
		discardCommunicationsConfirmOpen = false;
		pendingSectionId = null;
		discardCommunicationsReturnFocusEl = null;
	}

	function confirmDiscardCommunicationsSwitch() {
		const nextSectionId = pendingSectionId;
		pendingSectionId = null;
		discardCommunicationsReturnFocusEl = null;
		discardCommunicationsConfirmOpen = false;
		resetManageSmsDraft();
		immediateBroadcastDirty = false;
		if (nextSectionId) {
			setActiveSection(nextSectionId, { force: true });
		}
	}

	/**
	 * @param {string} id
	 */
	function isSectionActive(id) {
		return activeSection === id;
	}

	$effect(() => {
		if (typeof window === 'undefined') return;
		if (hasCheckInQueryParam(window.location.search)) {
			checkInMode = true;
			activeSection = 'volunteers';
		}
	});

	$effect(() => {
		if (!sections.some((section) => section.id === activeSection)) {
			activeSection = sections[0].id;
		}
	});

	$effect(() => {
		if (typeof window === 'undefined') return;
		const headerEl = manageHeaderEl;
		if (!headerEl) {
			manageHeaderHeight = 0;
			return;
		}

		const desktopQuery = window.matchMedia('(min-width: 1024px)');
		const syncHeaderHeight = () => {
			if (!desktopQuery.matches) {
				manageHeaderHeight = 0;
				return;
			}
			const rectHeight = headerEl.getBoundingClientRect().height;
			const measured = Math.ceil(rectHeight > 0 ? rectHeight : headerEl.offsetHeight);
			manageHeaderHeight = Number.isFinite(measured) && measured > 0 ? measured : 0;
		};

		syncHeaderHeight();

		/** @type {ResizeObserver | null} */
		let resizeObserver = null;
		if (typeof ResizeObserver !== 'undefined') {
			resizeObserver = new ResizeObserver(syncHeaderHeight);
			resizeObserver.observe(headerEl);
		}
		desktopQuery.addEventListener('change', syncHeaderHeight);
		window.addEventListener('resize', syncHeaderHeight);

		return () => {
			resizeObserver?.disconnect();
			desktopQuery.removeEventListener('change', syncHeaderHeight);
			window.removeEventListener('resize', syncHeaderHeight);
		};
	});
</script>

<svelte:head>
	<title>{event?.title || 'Event'} — Manage Volunteers</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div
	class="volunteer-manage-page"
	data-manage-page-shell
	style:--manage-header-height={`${manageHeaderHeight}px`}
>
	<!-- ── Sticky management header ─────────────────────────────────────────── -->
	<div
		bind:this={manageHeaderEl}
		data-manage-sticky-header
		class="no-print bg-surface-100-900 border-primary-500 z-30 border-b-4 px-3 pt-4 pb-0 sm:px-4 lg:sticky lg:top-[var(--app-header-height,0px)]"
	>
		<!-- Event summary row -->
		<div class="mx-auto max-w-6xl">
			<EventSummary
				title={event?.title || 'Volunteer Event Management'}
				status={eventStatusLabel}
				schedule={eventWindowLabel}
				location={eventLocationLabel}
				description={eventDescription}
				counts={volunteerCounts}
			/>

			<!-- Tab navigation -->
			<nav class="mt-3 -mb-px flex flex-wrap gap-1 sm:gap-2" aria-label="Management sections">
				{#each sections as section (section.id)}
					{@const active = isSectionActive(section.id)}
					{@const Icon = section.icon}
					<button
						type="button"
						class="flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-none! border-b-2 px-2 py-2.5 text-[11px] font-black tracking-tight uppercase transition-colors sm:gap-1.5 sm:px-3.5 sm:text-sm sm:tracking-wide
						{active
							? 'border-primary-500 bg-primary-500 text-surface-950'
							: 'text-surface-700-300 hover:text-surface-950-50 hover:border-surface-500 border-transparent'}"
						aria-current={active ? 'page' : undefined}
						aria-pressed={active}
						onclick={(event) => setActiveSection(section.id, { triggerEl: event.currentTarget })}
					>
						<Icon class="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" aria-hidden="true" />
						<span>{section.label}</span>
					</button>
				{/each}
			</nav>
			<div
				aria-hidden="true"
				class="h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
			></div>
		</div>
	</div>

	<!-- ── Section content ──────────────────────────────────────────────────── -->
	<div class="mx-auto max-w-6xl px-3 py-6">
		{#if activeSection === 'volunteers'}
			<section id="section-volunteers" transition:slide>
				<SignupManagement
					volunteers={filteredVolunteers}
					allVolunteers={volunteers}
					{customQuestions}
					{event}
					{statusFilters}
					activityFilters={activityFilterOptions}
					shiftFilters={shiftFilterOptions}
					shifts={shiftOptions}
					profiles={profileRecords}
					eventId={event?.id ? String(event.id) : undefined}
					{selectedStatus}
					selectedActivity={selectedActivityId}
					selectedShift={selectedShiftId}
					{searchTerm}
					bind:checkInMode
					bind:sendStatusNotifications
					{statusEmailFailures}
					onStatusChange={(value) => (selectedStatus = value)}
					onActivityChange={handleActivityChange}
					onShiftChange={(value) => (selectedShiftId = value)}
					onSearch={(value) => (searchTerm = value)}
					onRetryStatusEmail={retryStatusEmail}
					onDismissStatusEmail={dismissStatusEmailFailure}
					onApprove={approveAssignment}
					onDecline={declineAssignment}
					onWaitlist={waitlistAssignment}
					onMoveShift={moveVolunteerToShift}
					onPresent={setAssignmentPresent}
					onBulkPresent={setAssignmentsPresent}
					onAddVolunteer={addVolunteerToShift}
				/>
			</section>
		{/if}

		{#if activeSection === 'communications'}
			<section id="section-communications" tabindex="-1" class="space-y-8" transition:slide>
				<div class="bg-surface-100-900 border-primary-500 border-t-4 p-6">
					<SmsInlineSection
						categories={VOLUNTEER_MANAGE_SMS_CATEGORIES}
						preferences={manageSmsPreferences}
						consentText={manageSmsConsentText}
						loading={manageSmsLoading}
						saving={manageSmsSaving}
						tone="surface"
						eyebrow="Organizer SMS alerts"
						heading="Volunteer admin text messages"
						selected={manageSmsSelected}
						phone={manageSmsPhone}
						consentChecked={manageSmsConsent}
						showPhoneInput={true}
						phoneError={manageSmsPhoneError}
						consentError={manageSmsConsentError}
						errorMessage={manageSmsError}
						successMessage={manageSmsSuccess}
						standalone={true}
						submitLabel="Enable admin texts"
						savingLabel="Enabling…"
						onToggleCategory={(key, checked) => {
							manageSmsSelected = { ...manageSmsSelected, [key]: checked };
							manageSmsPhoneError = '';
							manageSmsConsentError = '';
							manageSmsError = '';
						}}
						onPhoneChange={(value) => {
							manageSmsPhone = value;
							manageSmsPhoneDirty = true;
							manageSmsPhoneError = '';
							manageSmsError = '';
						}}
						onConsentChange={(checked) => {
							manageSmsConsent = checked;
							manageSmsConsentError = '';
							manageSmsError = '';
						}}
						onSubmit={saveManageSmsPreferences}
					/>
				</div>
				<CommunicationsStep
					showCustomQuestionsSection={false}
					showScheduledEmailsSection={true}
					showSectionHeaders={true}
					showHostNotifications={true}
					showSentHistory={true}
					showImmediateEmailOption={true}
					showAiComposer={true}
					{customQuestions}
					{eventEmails}
					eventDetails={communicationsEventDetails}
					opportunities={opportunityGroups}
					{volunteerCounts}
					{hostNotificationSettings}
					onHostNotificationChange={handleHostNotificationSettingsChange}
					{hostNotificationSaving}
					hostNotificationDisabled={hostNotificationSaving}
					onAddEmail={addEmailTemplate}
					onRemoveEmail={requestRemoveEmailTemplate}
					onUpdateEmail={updateEmailTemplate}
					onComposeEmail={composeEmailWithAi}
					onCancelEmailComposition={(id) => composeEmailWithAi.cancel?.(id)}
					onSendImmediateEmail={sendImmediateVolunteerEmail}
					onImmediateDraftDirtyChange={(dirty) => {
						immediateBroadcastDirty = Boolean(dirty);
					}}
					manageBeforeUnload={false}
					emailTypeOptions={['reminder', 'thankyou', 'follow_up', 'custom']}
					fieldTypeOptions={['short_text', 'long_text', 'select', 'checkbox']}
				/>
			</section>
		{/if}

		{#if activeSection === 'hosts'}
			<section id="section-hosts" class="space-y-6" transition:slide>
				<EventHostManagement
					{event}
					{groupOwners}
					bind:hosts={eventHosts}
					{primaryHost}
					{currentUser}
				/>
			</section>
		{/if}
	</div>
</div>

<ConfirmDialog
	bind:open={confirmRemoveEmailOpen}
	title="Remove scheduled email?"
	description="This scheduled email template will be permanently deleted and will no longer send automatically."
	details={pendingRemoveEmailDetails}
	warning="Any unsaved edits or AI drafts on this template will be lost."
	confirmLabel="Remove email"
	busyLabel="Removing email…"
	cancelLabel="Cancel"
	tone="danger"
	busy={removingEmailId !== null}
	returnFocusEl={confirmRemoveEmailReturnFocusEl}
	onCancel={() => {
		confirmRemoveEmailOpen = false;
		pendingRemoveEmail = null;
	}}
	onConfirm={confirmRemoveEmailTemplate}
/>

<ConfirmDialog
	bind:open={discardCommunicationsConfirmOpen}
	title="Discard unsaved communications?"
	description="You have unsaved broadcast email or SMS preference edits. If you switch sections now, your changes will be lost."
	confirmLabel="Discard changes"
	cancelLabel="Keep editing"
	tone="warning"
	returnFocusEl={discardCommunicationsReturnFocusEl}
	onCancel={cancelDiscardCommunicationsSwitch}
	onConfirm={confirmDiscardCommunicationsSwitch}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	onConfirm={() => unsavedNavigationGuard.confirmLeave()}
	onCancel={() => unsavedNavigationGuard.cancelLeave()}
/>
