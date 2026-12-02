<script>
	import EventSummary from '#lib/components/volunteer/manage/EventSummary.svelte';
	import AnalyticsOverview from '#lib/components/volunteer/manage/AnalyticsOverview.svelte';
	import SignupManagement from '#lib/components/volunteer/manage/SignupManagement.svelte';
	import ApprovedRoster from '#lib/components/volunteer/manage/ApprovedRoster.svelte';
	import EventHostManagement from '#lib/components/volunteer/manage/EventHostManagement.svelte';
	import CommunicationsStep from '#lib/components/volunteer/CommunicationsStep.svelte';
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
	import { onMount } from 'svelte';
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
		computeVolunteerCounts,
		deriveManagedVolunteerStatus,
		normalizeAssignmentStatus,
		normalizeManagedEmailType,
		volunteerMatchesTargetStatuses
	} from '#lib/volunteer/attendance-workflows';
	import { slide } from 'svelte/transition';
	import { toaster } from '../../../toaster-svelte';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconBarChart2 from '@lucide/svelte/icons/chart-no-axes-column';
	import IconList from '@lucide/svelte/icons/list';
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
			manageSmsError = loadErr?.message || 'Unable to load SMS preferences.';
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
			manageSmsSuccess = 'Organizer text messages are enabled.';
		} finally {
			manageSmsSaving = false;
		}
	}

	function toNumber(value) {
		const numeric = Number(value);
		return Number.isFinite(numeric) ? numeric : 0;
	}

	function coerceArray(value) {
		if (!value) return [];
		if (Array.isArray(value)) return value;
		return [value];
	}

	const eventTimezone =
		event.timezone || event.timezone_name || event.timezoneName || event.time_zone || 'UTC';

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

	const opportunityGroups = opportunitiesRaw.map((opportunity) => {
		const id = opportunity?.id ? String(opportunity.id) : null;
		const title = opportunity?.title?.trim() || 'Volunteer activity';
		const shifts = coerceArray(opportunity?.shifts)
			.map((shift) => normalizeShift(opportunity, shift))
			.filter((shift) => shift !== null);
		return { id, title, shifts };
	});

	const shiftMap = new SvelteMap(
		opportunityGroups
			.flatMap((group) =>
				group.shifts.map(
					(shift) => /** @type {[string, any]} */ ([shift.id, { ...shift, groupId: group.id }])
				)
			)
			.filter(([key]) => Boolean(key))
	);

	const rawOpportunityMap = new SvelteMap(
		opportunitiesRaw
			.map(
				(opportunity) => /** @type {[string, any]} */ ([String(opportunity?.id ?? ''), opportunity])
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

	const profilesByUserId = $derived(
		new SvelteMap(
			profileRecords
				.filter((profile) => profile?.user_id || profile?.userId)
				.map((profile) => [String(profile.user_id ?? profile.userId), profile])
		)
	);

	const profilesById = $derived(
		new SvelteMap(
			profileRecords
				.filter((profile) => profile?.id)
				.map((profile) => [String(profile.id), profile])
		)
	);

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
		entries.sort((a, b) => {
			const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
			const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
			return timeA - timeB;
		});
	}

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
			hostNotificationSettings = previous;
			toaster.error({
				title: 'Update failed',
				description: error?.message || 'Unable to update notification preferences.'
			});
		} finally {
			hostNotificationSaving = false;
		}
	}

	function normalizeAssignment(row) {
		if (!row) return null;
		const id = row?.id ? String(row.id) : null;
		const signupId = row?.signup_id ?? row?.volunteer_signup_id ?? row?.signupId;
		const shiftId = row?.shift_id ?? row?.volunteer_shift_id ?? row?.shiftId ?? null;
		const status = row?.status || row?.attendance_status || 'pending';
		const attendanceStatus = normalizeAssignmentStatus(status);
		const attended =
			row?.attended === true ||
			['checked_in', 'present', 'attended', 'complete'].includes(attendanceStatus);

		const recordedHours = toNumber(
			row?.hours_recorded ?? row?.hours_logged ?? row?.confirmed_hours ?? row?.hours
		);
		const confirmedAtRaw = row?.confirmed_at ?? row?.confirmedAt ?? null;
		const cancelledAtRaw = row?.cancelled_at ?? row?.cancelledAt ?? null;
		const checkedInAtRaw = row?.checked_in_at ?? row?.checkedInAt ?? null;
		return {
			id,
			signupId: signupId ? String(signupId) : null,
			shiftId: shiftId ? String(shiftId) : null,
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

	const assignmentsBySignupId = new SvelteMap();
	for (const row of signupShiftsRaw ?? []) {
		const assignment = normalizeAssignment(row);
		if (!assignment?.signupId) continue;
		const key = assignment.signupId;
		if (!assignmentsBySignupId.has(key)) assignmentsBySignupId.set(key, []);
		assignmentsBySignupId.get(key)?.push(assignment);
	}

	for (const assignments of assignmentsBySignupId.values()) {
		assignments.sort((a, b) => {
			const shiftA = shiftMap.get(a.shiftId ?? '') ?? {};
			const shiftB = shiftMap.get(b.shiftId ?? '') ?? {};
			const startA = shiftA.startsAt ? new Date(shiftA.startsAt).getTime() : 0;
			const startB = shiftB.startsAt ? new Date(shiftB.startsAt).getTime() : 0;
			return startA - startB;
		});
	}

	function deriveAttendance(assignments = []) {
		let attended = false;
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

	function calculateScheduledHours(assignments = []) {
		return calculateScheduledHoursForAssignments(assignments, shiftMap);
	}

	function findProfileForSignup(signup) {
		const userId =
			signup?.volunteer_user_id ?? signup?.volunteerUserId ?? signup?.user_id ?? signup?.userId;
		const profileId = signup?.volunteer_user_id;

		return (
			profileRecords.find((p) => {
				if (userId && String(p.user_id) === String(userId)) return true;
				if (profileId && String(p.id) === String(profileId)) return true;
				return false;
			}) ?? null
		);
	}

	function normalizeVolunteer(signup, assignments, responses, profile) {
		const status = deriveManagedVolunteerStatus(assignments);

		const waitlisted = status === 'waitlisted';
		const attendance = deriveAttendance(assignments);
		let shiftIds = assignments
			.map((assignment) => assignment.shiftId)
			.filter((value) => value !== null && value !== undefined);

		if (shiftIds.length === 0 && signup.opportunity_id) {
			const opportunityId = String(signup.opportunity_id);
			const opportunity = opportunityGroups.find((group) => group.id === opportunityId);
			if (opportunity) {
				shiftIds = opportunity.shifts.map((shift) => shift.id);
			}
		}

		const primaryShiftId = shiftIds[0] ?? null;
		const scheduledHours = calculateScheduledHours(assignments);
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
			assignments,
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
			primaryShiftId,
			scheduledHours,
			emergencyContactName: profile?.emergency_contact_name || signup?.emergency_contact_name || '',
			emergencyContactPhone:
				profile?.emergency_contact_phone || signup?.emergency_contact_phone || '',
			notes: signup?.host_notes || signup?.notes || signup?.internal_notes || '',
			displayShifts: shiftIds.map((id) => shiftMap.get(id)?.windowLabel).filter(Boolean)
		};
	}

	const initialVolunteers = signupsRaw.map((signup) => {
		const assignments = assignmentsBySignupId.get(String(signup.id)) ?? [];
		const responses = responsesBySignupId.get(String(signup.id)) ?? [];
		const profile = findProfileForSignup(signup);
		return normalizeVolunteer(signup, assignments, responses, profile);
	});

	let volunteers = $state(initialVolunteers);
	/** @type {string[]} */
	let activityLog = $state([]);
	/** @type {any[]} */
	let emailQueue = $state([]);
	let emailQueueSending = $state(false);
	let emailQueueError = $state('');

	function updateVolunteerState(id, updates) {
		let updatedVolunteer = null;
		volunteers = volunteers.map((volunteer) => {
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

	function addActivityEntry(message) {
		if (!message) return;
		activityLog = [message, ...activityLog].slice(0, 50);
	}

	if (typeof window !== 'undefined') {
		$effect(() => {
			const handleBeforeUnload = (event) => {
				if (!emailQueue.length) return;
				event.preventDefault();
				event.returnValue = 'You have unsent volunteer emails in your queue.';
				return event.returnValue;
			};
			window.addEventListener('beforeunload', handleBeforeUnload);
			return () => window.removeEventListener('beforeunload', handleBeforeUnload);
		});
	}

	function volunteerById(id) {
		return volunteers.find((volunteer) => volunteer.id === id);
	}

	function removeEmailFromQueue(queueId) {
		if (!queueId) return;
		/** @type {any} */
		let removed = null;
		emailQueue = emailQueue.filter((entry) => {
			if (entry.id === queueId) removed = entry;
			return entry.id !== queueId;
		});
		if (removed) {
			addActivityEntry(`Removed queued email for ${removed.volunteerName}.`);
			if (!emailQueue.length) {
				emailQueueError = '';
			}
		}
	}

	function clearEmailQueue() {
		if (!emailQueue.length) return;
		emailQueue = [];
		emailQueueError = '';
		addActivityEntry('Cleared all queued volunteer emails.');
	}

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

	function buildShiftStatusEmailDetails({ volunteer, assignment, statusOverride = undefined }) {
		if (!assignment?.shiftId) return null;

		const targetStatus = statusOverride
			? String(statusOverride)
			: assignment?.status
				? String(assignment.status)
				: '';
		if (!targetStatus || !emailStatusTriggers.has(targetStatus)) return null;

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
			normalizedShift?.opportunityTitle || opportunity?.title?.trim?.() || '' || '';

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

	async function sendQueuedEmail(queueId) {
		if (!queueId || !emailQueue.length) return;
		const entry = emailQueue.find((item) => item.id === queueId);
		if (!entry) return;
		emailQueueSending = true;
		emailQueueError = '';
		try {
			await sendEmail(entry.emailPayload);
			emailQueue = emailQueue.filter((item) => item.id !== queueId);
			if (!emailQueue.length) {
				emailQueueError = '';
			}
			addActivityEntry(`Sent queued email to ${entry.volunteerName}.`);
		} catch (error) {
			console.error('Failed to send volunteer shift email', error);
			emailQueueError = error?.message || 'Failed to send volunteer shift email.';
		} finally {
			emailQueueSending = false;
		}
	}

	async function sendAllQueuedEmails() {
		if (!emailQueue.length) return;
		emailQueueSending = true;
		emailQueueError = '';
		const entries = [...emailQueue];
		for (const entry of entries) {
			try {
				await sendEmail(entry.emailPayload);
				emailQueue = emailQueue.filter((item) => item.id !== entry.id);
				addActivityEntry(`Sent queued email to ${entry.volunteerName}.`);
			} catch (error) {
				console.error('Failed to send volunteer shift email', error);
				emailQueueError = error?.message || 'Failed to send volunteer shift email.';
				break;
			}
		}
		if (!emailQueue.length) {
			emailQueueError = '';
		}
		emailQueueSending = false;
	}

	function queueShiftStatusEmail({ volunteer, assignment, previousStatus }) {
		if (!assignment?.id || !assignment?.shiftId) return;

		const emailDetails = buildShiftStatusEmailDetails({ volunteer, assignment });
		if (!emailDetails) return;

		const queueId =
			globalThis?.crypto?.randomUUID?.() ??
			`email-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

		const previous = previousStatus ? String(previousStatus) : '';

		emailQueue = [
			...emailQueue.filter(
				(entry) => !(entry.assignmentId === assignment.id && entry.status === assignment.status)
			),
			{
				id: queueId,
				assignmentId: assignment.id,
				shiftId: emailDetails.shiftId,
				volunteerId: volunteer.id,
				volunteerName: emailDetails.volunteerName,
				volunteerEmail: emailDetails.volunteerEmail,
				status: assignment.status,
				previousStatus: previous,
				opportunityTitle: emailDetails.opportunityTitle,
				shiftLabel: emailDetails.shiftLabel,
				queuedAt: new Date().toISOString(),
				emailPayload: emailDetails.emailPayload
			}
		];

		addActivityEntry(
			`Queued an email for ${emailDetails.volunteerName} about their shift status change.`
		);
	}

	async function updateAssignmentStatus(assignmentId, status) {
		if (!assignmentId) return;
		let volunteerToUpdate = null;
		let assignmentToUpdate = null;

		for (const v of volunteers) {
			const found = v.assignments.find((a) => a.id === assignmentId);
			if (found) {
				volunteerToUpdate = v;
				assignmentToUpdate = found;
				break;
			}
		}

		if (!volunteerToUpdate || !assignmentToUpdate) return;

		const previousStatus = assignmentToUpdate.status;

		try {
			const response = await updateVolunteerSignupShift(assignmentId, { status });
			const updatedAssignment = normalizeAssignment(
				response?.data ?? response ?? { ...assignmentToUpdate, status }
			);
			if (!updatedAssignment) return;

			const nextAssignments = volunteerToUpdate.assignments.map((a) =>
				a.id === assignmentId ? updatedAssignment : a
			);
			const updatedVolunteer = updateVolunteerState(volunteerToUpdate.id, {
				assignments: nextAssignments
			});

			if (previousStatus !== updatedAssignment.status) {
				queueShiftStatusEmail({
					volunteer: updatedVolunteer,
					assignment: updatedAssignment,
					previousStatus
				});
			}
			addActivityEntry(`Set status to ${status} for ${volunteerToUpdate.name}'s shift.`);
		} catch (error) {
			console.error(`Failed to set status to ${status}`, error);
			addActivityEntry(`Failed to update status for ${volunteerToUpdate.name}.`);
		}
	}

	function approveAssignment(assignmentId) {
		updateAssignmentStatus(assignmentId, 'approved');
	}

	function declineAssignment(assignmentId) {
		updateAssignmentStatus(assignmentId, 'declined');
	}

	function waitlistAssignment(assignmentId) {
		const volunteer = volunteers.find((v) => v.assignments.some((a) => a.id === assignmentId));
		if (!volunteer) return;
		const assignment = volunteer.assignments.find((a) => a.id === assignmentId);
		if (!assignment) return;
		const isWaitlisted = assignment.status === 'waitlisted';
		updateAssignmentStatus(assignmentId, isWaitlisted ? 'pending' : 'waitlisted');
	}

	async function setAssignmentPresent(assignmentId, status) {
		if (!assignmentId) return;
		let volunteerToUpdate = null;
		let assignmentToUpdate = null;

		for (const v of volunteers) {
			const found = v.assignments.find((a) => a.id === assignmentId);
			if (found) {
				volunteerToUpdate = v;
				assignmentToUpdate = found;
				break;
			}
		}

		if (!volunteerToUpdate || !assignmentToUpdate) return;

		try {
			const response = await updateVolunteerSignupShift(assignmentId, { status });
			const updatedAssignment = normalizeAssignment(
				response?.data ?? response ?? { ...assignmentToUpdate, status }
			);

			const nextAssignments = volunteerToUpdate.assignments.map((a) =>
				a.id === assignmentId ? updatedAssignment : a
			);
			updateVolunteerState(volunteerToUpdate.id, { assignments: nextAssignments });
			addActivityEntry(`Set status to ${status} for ${volunteerToUpdate.name}'s shift.`);
		} catch (error) {
			console.error(`Failed to set status to ${status}`, error);
			addActivityEntry(`Failed to update status for ${volunteerToUpdate.name}.`);
		}
	}

	async function moveVolunteerToShift(id, shiftId) {
		const volunteer = volunteerById(id);
		if (!volunteer?.signupId) return;
		const normalizedShiftId = shiftId ? String(shiftId) : '';
		const assignments = volunteer.assignments ?? [];

		if (!normalizedShiftId) {
			try {
				for (const assignment of assignments) {
					if (!assignment?.id) continue;
					try {
						await deleteVolunteerSignupShift(assignment.id);
					} catch (error) {
						console.warn('Failed to clear shift assignment', error);
					}
				}

				updateVolunteerState(id, { assignments: [] });
				addActivityEntry(`Removed ${volunteer.name} from all shifts.`);
			} catch (error) {
				console.error('Failed to remove volunteer shift', error);
				addActivityEntry(`Failed to remove ${volunteer.name} from their shift.`);
			}
			return;
		}

		if (volunteer.primaryShiftId === normalizedShiftId) {
			return;
		}

		const shift = shiftMap.get(normalizedShiftId);
		if (!shift) return;

		const existingAssignment = assignments.find(
			(assignment) => assignment.shiftId === normalizedShiftId
		);
		if (existingAssignment) {
			const remaining = assignments.filter(
				(assignment) => assignment.id && assignment.id !== existingAssignment.id
			);
			for (const extra of remaining) {
				try {
					await deleteVolunteerSignupShift(extra.id);
				} catch (error) {
					console.warn('Failed to remove extra shift assignment', error);
				}
			}
			updateVolunteerState(id, { assignments: [existingAssignment] });
			addActivityEntry(`Confirmed ${volunteer.name}'s assignment for ${shift.optionLabel}.`);
			return;
		}

		try {
			let nextAssignments = [];
			if (assignments.length) {
				const [primary, ...rest] = assignments;
				if (primary?.id) {
					const response = await updateVolunteerSignupShift(primary.id, {
						shift_id: normalizedShiftId
					});
					const payload = response?.data ?? response ?? { ...primary, shift_id: normalizedShiftId };
					const updatedPrimary = normalizeAssignment({ ...payload, shift_id: normalizedShiftId });
					if (updatedPrimary) {
						nextAssignments = [updatedPrimary];
					}
				}
				for (const extra of rest) {
					if (!extra?.id) continue;
					try {
						await deleteVolunteerSignupShift(extra.id);
					} catch (error) {
						console.warn('Failed to remove extra shift assignment', error);
						nextAssignments.push(extra);
					}
				}
			}

			if (!nextAssignments.length) {
				const response = await createVolunteerSignupShift({
					signup_id: volunteer.signupId,
					shift_id: normalizedShiftId,
					status: 'pending'
				});
				const created = response?.data ??
					response ?? {
						signup_id: volunteer.signupId,
						shift_id: normalizedShiftId
					};
				const normalized = normalizeAssignment(created);
				if (normalized) {
					nextAssignments = [normalized];
				}
			}

			updateVolunteerState(id, { assignments: nextAssignments, signup: volunteer.signup });
			addActivityEntry(`Moved ${volunteer.name} to ${shift.optionLabel}.`);
		} catch (error) {
			console.error('Failed to move volunteer shift', error);
			addActivityEntry(`Failed to move ${volunteer.name} to the selected shift.`);
		}
	}

	function profileMatchesEmail(profile, email) {
		if (!profile) return false;
		const profileEmail = (profile?.email ?? '').trim().toLowerCase();
		return profileEmail && profileEmail === email;
	}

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
			(volunteer) =>
				volunteer.email?.toLowerCase() === normalizedEmail &&
				(volunteer.assignments ?? []).some((assignment) => assignment.shiftId === shiftId)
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

		let profile = null;
		if (details?.profileId) {
			profile = profileRecords.find((p) => String(p.id) === String(details.profileId)) ?? null;
		}
		if (!profile) {
			profile = profileRecords.find((p) => profileMatchesEmail(p, normalizedEmail)) ?? null;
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
			// A host can add someone before that person has a Supabase auth account.
			// profiles.user_id is required, so keep the contact details on the signup
			// instead of creating an invalid profile-only placeholder.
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
						profileRecords = profileRecords.map((row) =>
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
		const volunteerProfileId = profile?.id ?? null;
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
			console.error('Failed to create volunteer signup', error);
			return {
				ok: false,
				error: error?.message || 'Unable to create the volunteer signup.'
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
			assignment = normalizeAssignment(created);
		} catch (error) {
			console.error('Failed to create volunteer shift assignment', error);
			return {
				ok: false,
				error: error?.message || 'Unable to assign the volunteer to the shift.'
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

		let emailActivityMessage = null;
		if (manualStatusEmailTriggers.has(status)) {
			try {
				const emailDetails = buildShiftStatusEmailDetails({
					volunteer: volunteerEntry,
					assignment,
					statusOverride: status
				});
				if (emailDetails) {
					await sendEmail(emailDetails.emailPayload);
					const statusLabel = status === 'waitlisted' ? 'waitlist' : 'approval';
					emailActivityMessage = `Sent ${statusLabel} email to ${emailDetails.volunteerName}.`;
				} else {
					emailActivityMessage = `Unable to send ${status} email to ${volunteerEntry.name}.`;
				}
			} catch (error) {
				console.error('Failed to send volunteer status email for manual addition', error);
				emailActivityMessage = `Failed to send ${status} email to ${volunteerEntry.name}.`;
			}
		}

		if (emailActivityMessage) {
			addActivityEntry(emailActivityMessage);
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
		.filter((group) => group.id && group.shifts.length)
		.map((group) => ({ value: String(group.id), label: group.title }));

	const initialActivity =
		activityFilterOptions.length === 1 ? activityFilterOptions[0].value : 'all';

	let selectedStatus = $state('all');
	let selectedActivityId = $state(initialActivity);
	let selectedShiftId = $state('all');
	let searchTerm = $state('');

	function handleActivityChange(value) {
		selectedActivityId = value;
		selectedShiftId = 'all';
	}

	const shiftFilterOptions = $derived.by(() => {
		if (selectedActivityId === 'all') return [];
		const group = opportunityGroups.find((item) => item.id === selectedActivityId);
		if (!group) return [];
		return group.shifts.map((shift) => ({ value: shift.id, label: shift.optionLabel }));
	});

	const filteredVolunteers = $derived.by(() => {
		const term = searchTerm.trim().toLowerCase();
		return volunteers.filter((volunteer) => {
			const matchesStatus = selectedStatus === 'all' ? true : volunteer.status === selectedStatus;
			const matchesActivity =
				selectedActivityId === 'all'
					? true
					: (volunteer.shiftIds ?? []).some(
							(id) => shiftMap.get(id)?.groupId === selectedActivityId
						);
			const matchesShift =
				selectedActivityId !== 'all' && selectedShiftId !== 'all'
					? (volunteer.shiftIds ?? []).includes(selectedShiftId)
					: true;
			const matchesSearch = term
				? `${volunteer.name} ${volunteer.email} ${volunteer.phone}`.toLowerCase().includes(term)
				: true;
			return matchesStatus && matchesActivity && matchesShift && matchesSearch;
		});
	});

	const volunteerCounts = $derived(computeVolunteerCounts(volunteers));

	const shiftOptions = Array.from(shiftMap.values());

	const shiftSummaries = $derived(
		opportunityGroups.map((group) => {
			if (group.shifts.length === 0) {
				const opportunityId = group.id;
				const opportunityDetails = opportunitiesRaw.find((o) => String(o.id) === opportunityId);
				const capacity = toNumber(
					opportunityDetails?.capacity ?? opportunityDetails?.max_volunteers ?? null
				);

				const assigned = volunteers.filter(
					(v) =>
						String(v.signup.opportunity_id) === opportunityId &&
						v.assignments.length === 0 &&
						v.status === 'approved'
				);
				const waitlisted = volunteers.filter(
					(v) =>
						String(v.signup.opportunity_id) === opportunityId &&
						v.assignments.length === 0 &&
						v.status === 'waitlisted'
				);
				const attending = assigned.filter((v) => v.attended);
				const pending = volunteers.filter(
					(v) =>
						String(v.signup.opportunity_id) === opportunityId &&
						v.assignments.length === 0 &&
						v.status === 'pending'
				).length;

				return {
					id: group.id,
					title: group.title,
					shifts: [
						{
							id: group.id,
							label: 'All participants',
							windowLabel: '',
							capacity: capacity > 0 ? capacity : null,
							approved: assigned.length,
							waitlisted: waitlisted.length,
							pending,
							attending: attending.length
						}
					]
				};
			}

			return {
				id: group.id,
				title: group.title,
				shifts: group.shifts.map((shift) => {
					const shiftAssignments = volunteers
						.map((volunteer) => {
							const assignmentsForShift = (volunteer.assignments ?? []).filter(
								(assignment) => assignment.shiftId === shift.id
							);
							if (!assignmentsForShift.length) return null;
							return { volunteer, assignments: assignmentsForShift };
						})
						.filter((entry) => entry !== null);

					const totals = shiftAssignments.reduce(
						(accumulator, entry) => {
							const statuses = entry.assignments.map((assignment) =>
								normalizeAssignmentStatus(assignment.status)
							);

							if (entry.assignments.some((assignment) => assignment.attended)) {
								accumulator.attending += 1;
							}

							if (statuses.some((status) => status === 'approved' || status === 'checked_in')) {
								accumulator.approved += 1;
							} else if (statuses.includes('waitlisted')) {
								accumulator.waitlisted += 1;
							} else if (statuses.includes('pending')) {
								accumulator.pending += 1;
							}

							return accumulator;
						},
						{ approved: 0, waitlisted: 0, pending: 0, attending: 0 }
					);
					return {
						id: shift.id,
						label: shift.optionLabel,
						windowLabel: shift.windowLabel,
						capacity: shift.capacity,
						approved: totals.approved,
						waitlisted: totals.waitlisted,
						pending: totals.pending,
						attending: totals.attending
					};
				})
			};
		})
	);

	const allowedEmailTypes = MANAGED_ALLOWED_EMAIL_TYPES;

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
			.map((record) => {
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

	function updateEmailLocal(id, patch) {
		eventEmails = eventEmails.map((email) => (email.id === id ? { ...email, ...patch } : email));
	}

	function upsertEmail(record) {
		const normalized = normalizeEmailRecord(record);
		if (!normalized) return;
		const index = eventEmails.findIndex((email) => email.id === normalized.id);
		if (index >= 0) {
			const next = [...eventEmails];
			next[index] = { ...next[index], ...normalized, aiLoading: false };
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

	async function removeEmailTemplate(id) {
		if (!id) return;
		try {
			await deleteVolunteerEventEmail(id);
			eventEmails = eventEmails.filter((email) => email.id !== id);
		} catch (error) {
			console.error('Failed to delete volunteer email', error);
		}
	}

	const persistableEmailFields = new Set([
		'emailType',
		'subject',
		'body',
		'sendOffsetMinutes',
		'requireConfirmation',
		'surveyUrl'
	]);

	async function updateEmailTemplate(id, patch) {
		updateEmailLocal(id, patch);
		const shouldPersist = Object.keys(patch).some((key) => persistableEmailFields.has(key));
		if (!shouldPersist) return;
		const current = eventEmails.find((email) => email.id === id);
		if (!current) return;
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

	async function sendImmediateVolunteerEmail({
		subject,
		body,
		requireConfirmation,
		emailId,
		targetStatuses = ['approved']
	}) {
		const targetVolunteers = volunteers.filter((volunteer) =>
			volunteerMatchesTargetStatuses(volunteer, targetStatuses)
		);
		if (!targetVolunteers.length) {
			throw new Error('No volunteers matching the selected statuses are available to email.');
		}
		if (!subject?.trim()) {
			throw new Error('Subject is required to send a volunteer email.');
		}
		if (!body?.trim()) {
			throw new Error('Body is required to send a volunteer email.');
		}
		const origin =
			typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
		const eventDetailsForContext = {
			title: event?.title || 'Volunteer event',
			eventStart:
				event?.event_start || event?.eventStart || event?.starts_at || event?.start || null,
			eventEnd: event?.event_end || event?.eventEnd || event?.ends_at || event?.end || null,
			timezone: eventTimezone,
			locationName: event?.location_name || event?.locationName || '',
			locationAddress: event?.location_address || event?.locationAddress || ''
		};

		const onlyCheckedInTarget = targetStatuses.length === 1 && targetStatuses[0] === 'checked_in';
		let sentCount = 0;
		for (const volunteer of targetVolunteers) {
			const recipientEmail =
				volunteer?.email?.trim?.() ||
				volunteer?.signup?.volunteer_email?.trim?.() ||
				volunteer?.signup?.email?.trim?.() ||
				volunteer?.profile?.email?.trim?.() ||
				'';
			if (!recipientEmail) continue;

			const filteredAssignments = (volunteer.assignments ?? []).filter((assignment) => {
				const assignmentStatus = normalizeAssignmentStatus(assignment.status);
				if (onlyCheckedInTarget) return assignmentStatus === 'checked_in';
				return !['no_show', 'cancelled', 'declined'].includes(assignmentStatus);
			});
			const assignmentsSource = filteredAssignments.length
				? filteredAssignments
				: (volunteer.assignments ?? []);
			const assignments = assignmentsSource.map((assignment) => ({
				...assignment,
				shift: shiftMap.get(assignment.shiftId ?? '') ?? null
			}));

			const context = createMergeContext({
				event,
				eventDetails: eventDetailsForContext,
				opportunities: opportunityGroups,
				volunteer: { name: volunteer.name, email: recipientEmail },
				assignments,
				host: {
					contactEmail,
					contactPhone,
					hostName: hostGroup?.name || event?.contact_name || event?.contactName || ''
				},
				origin,
				requireConfirmation
			});

			const finalSubject = renderSubject(subject, context) || subject || 'Volunteer update';
			const bodyOutput = renderEmailBody(body, context);
			const htmlBody = bodyOutput?.html?.trim?.() ? bodyOutput.html : null;
			const textBody = bodyOutput?.text?.trim?.() ? bodyOutput.text : null;
			if (!htmlBody && !textBody) continue;

			try {
				await sendEmail({
					to: recipientEmail,
					subject: finalSubject,
					html: htmlBody ?? undefined,
					text: textBody ?? undefined,
					replyTo: contactEmail || undefined,
					tags: [
						{ Name: 'context', Value: 'volunteer-manager' },
						event?.id ? { Name: 'volunteer_event_id', Value: String(event.id) } : null
					].filter((tag) => tag !== null)
				});
				sentCount += 1;
			} catch (error) {
				console.error('Failed to send immediate volunteer email', error);
				throw new Error(error?.message || 'Unable to send the volunteer email.');
			}
		}

		if (!sentCount) {
			throw new Error('No matching volunteers had a valid email address.');
		}

		const timestamp = new Date().toISOString();
		let recordedSentAt = timestamp;
		let historyRecorded = true;
		let warning = '';

		if (emailId) {
			try {
				const response = await updateVolunteerEventEmail(emailId, {
					last_sent_at: timestamp
				});
				const updated = response?.data ?? response ?? null;
				recordedSentAt = updated?.last_sent_at ?? updated?.lastSentAt ?? timestamp;
				if (updated) {
					upsertEmail(updated);
				} else {
					updateEmailLocal(emailId, { lastSentAt: recordedSentAt });
				}
			} catch (error) {
				console.error('Failed to persist volunteer email last_sent_at', error);
				historyRecorded = false;
				recordedSentAt = '';
				warning =
					'The email was delivered to recipients, but Sent History could not be updated. Do not resend unless you intend to email volunteers again.';
			}
		} else if (!event?.id) {
			historyRecorded = false;
			recordedSentAt = '';
			warning =
				'The email was delivered to recipients, but Sent History could not be updated for this event. Do not resend unless you intend to email volunteers again.';
		} else {
			try {
				const response = await createVolunteerEventEmail(
					buildImmediateBroadcastRecordPayload({
						eventId: event.id,
						subject,
						body,
						requireConfirmation,
						timestamp
					})
				);
				const created = response?.data ?? response ?? null;
				recordedSentAt = created?.last_sent_at ?? created?.lastSentAt ?? timestamp;
				if (created) {
					upsertEmail(created);
				}
			} catch (error) {
				console.error('Failed to create immediate volunteer email record', error);
				historyRecorded = false;
				recordedSentAt = '';
				warning =
					'The email was delivered to recipients, but Sent History could not be updated. Do not resend unless you intend to email volunteers again.';
			}
		}

		addActivityEntry(
			`Sent immediate volunteer email to ${sentCount} volunteer${sentCount === 1 ? '' : 's'}.`
		);
		return {
			sentCount,
			lastSentAt: recordedSentAt || null,
			historyRecorded,
			warning
		};
	}

	async function setAssignmentsPresent(assignmentIds, status) {
		for (const assignmentId of assignmentIds) {
			await setAssignmentPresent(assignmentId, status);
		}
		addActivityEntry(`Set status to ${status} for ${assignmentIds.length} volunteers.`);
	}

	const sections = [
		{ id: 'signups', label: 'Signups', icon: IconUsers },
		{ id: 'overview', label: 'Overview', icon: IconBarChart2 },
		{ id: 'roster', label: 'Roster', icon: IconList },
		{ id: 'communications', label: 'Communications', icon: IconMail },
		{ id: 'hosts', label: 'Hosts', icon: IconShield }
	];

	let activeSection = $state(sections[0].id);
	let rosterSelectedShift = $state('all');
	let rosterSearchTerm = $state('');
	let rosterCheckInMode = $state(false);

	function setActiveSection(id) {
		if (sections.some((section) => section.id === id)) {
			activeSection = id;
		}
	}

	function isSectionActive(id) {
		return activeSection === id;
	}

	function openMobileCheckIn() {
		rosterCheckInMode = true;
		activeSection = 'roster';
	}

	$effect(() => {
		if (typeof window === 'undefined') return;
		const params = new URLSearchParams(window.location.search);
		if (params.get('checkin') === '1' || params.get('mode') === 'checkin') {
			rosterCheckInMode = true;
			activeSection = 'roster';
		}
	});

	$effect(() => {
		if (!sections.some((section) => section.id === activeSection)) {
			activeSection = sections[0].id;
		}
	});
</script>

<svelte:head>
	<title>{event?.title || 'Event'} — Manage Volunteers</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<!-- ── Sticky management header ─────────────────────────────────────────── -->
<div
	class="bg-surface-100-900 border-primary-500 z-30 border-b-4 px-4 pt-4 pb-0 lg:sticky lg:top-0"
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
			{#each sections as section}
				{@const active = isSectionActive(section.id)}
				{@const Icon = section.icon}
				<button
					type="button"
					class="flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-none! border-b-2 px-3 py-2.5 text-sm font-black tracking-wide uppercase transition-colors
						{active
						? 'border-primary-500 bg-primary-500 text-surface-950'
						: 'text-surface-700-300 hover:text-surface-950-50 hover:border-surface-500 border-transparent'}"
					aria-current={active ? 'page' : undefined}
					aria-label={section.label}
					onclick={() => setActiveSection(section.id)}
				>
					<Icon class="h-4 w-4 flex-shrink-0" aria-hidden="true" />
					<span class="hidden sm:inline">{section.label}</span>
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
	{#if activeSection === 'overview'}
		<section transition:slide>
			<AnalyticsOverview counts={volunteerCounts} shiftGroups={shiftSummaries} />
		</section>
	{/if}

	{#if activeSection === 'signups'}
		<section id="section-signups" transition:slide>
			<SignupManagement
				volunteers={filteredVolunteers}
				{customQuestions}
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
				onStatusChange={(value) => (selectedStatus = value)}
				onActivityChange={handleActivityChange}
				onShiftChange={(value) => (selectedShiftId = value)}
				onSearch={(value) => (searchTerm = value)}
				onApprove={approveAssignment}
				onDecline={declineAssignment}
				onWaitlist={waitlistAssignment}
				onMoveShift={moveVolunteerToShift}
				onPresent={setAssignmentPresent}
				onAddVolunteer={addVolunteerToShift}
				{emailQueue}
				{emailQueueSending}
				{emailQueueError}
				onSendQueuedEmail={sendQueuedEmail}
				onRemoveQueuedEmail={removeEmailFromQueue}
				onSendAllQueuedEmails={sendAllQueuedEmails}
				onClearEmailQueue={clearEmailQueue}
			/>
		</section>
	{/if}

	{#if activeSection === 'roster'}
		<section id="section-roster" transition:slide>
			<ApprovedRoster
				{volunteers}
				{customQuestions}
				{event}
				{shiftMap}
				shifts={shiftOptions}
				bind:selectedShift={rosterSelectedShift}
				bind:searchTerm={rosterSearchTerm}
				bind:checkInMode={rosterCheckInMode}
				onStatusChange={setAssignmentPresent}
				onBulkStatusChange={setAssignmentsPresent}
			/>
		</section>
	{/if}

	{#if activeSection === 'communications'}
		<section id="section-communications" class="space-y-8" transition:slide>
			<div class="border-surface-300-700 bg-surface-100-900 border-primary-500 border-t-4 p-6">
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
				onRemoveEmail={removeEmailTemplate}
				onUpdateEmail={updateEmailTemplate}
				onComposeEmail={composeEmailWithAi}
				onSendImmediateEmail={sendImmediateVolunteerEmail}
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
			<div class="border-surface-300-700 bg-surface-100-900 border-primary-500 border-t-4 p-6">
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
		</section>
	{/if}
</div>
