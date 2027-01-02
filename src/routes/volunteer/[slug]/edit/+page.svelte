<script>
	import { onDestroy, onMount, tick } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import VolunteerEventForm from '#lib/components/volunteer/VolunteerEventForm.svelte';
	import { HOST_GROUP_STATUS } from '#lib/groups/hostGroupDirectory';
	import { consumeSponsorshipRecoveryHandoff } from '#lib/groups/sponsorshipHandoff';
	import { toaster } from '../../../toaster-svelte';
	import {
		mapEventRecordToFormDetails,
		mapOpportunityRecordToFormDetails,
		mapQuestionRecordToFormDetails,
		mapEmailRecordToFormDetails,
		ensureArray
	} from '#lib/components/volunteer/form-utils';
	import {
		isCompleteModernCivilDateTime,
		rebaseVolunteerScheduleByStartDelta
	} from '#lib/calendar/zonedDateTime';
	import {
		FALLBACK_TIMEZONES,
		statusOptions,
		opportunityTypeOptions,
		emailTypeOptions,
		fieldTypeOptions
	} from '#lib/components/volunteer/form-options';
	import {
		createDraftEmailTemplate,
		createDraftOpportunity,
		createDraftQuestion,
		createDraftShift,
		createVolunteerAiDraftController,
		createVolunteerDirtyNavigationGuard,
		slugifyVolunteerText,
		syncVolunteerBeforeUnload
	} from '#lib/components/volunteer/ai-draft';
	import { saveVolunteerEventGraph } from '#lib/services/volunteers';
	import { createPersistedSnapshot, findDeletedPublishedEntities } from '#lib/volunteer/reconcile';
	import { buildVolunteerCommunicationsContextSnapshot } from '#lib/volunteer/communications-ai';
	import { VOLUNTEER_MERGE_TAGS } from '#lib/volunteer/merge-tags';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { volunteerDraftFingerprint } from '#lib/ai/assistantHelpers.js';

	let { data } = $props();

	const notifySuccess = (message) => toaster.success({ title: message });
	const notifyError = (message) => toaster.error({ title: message });

	const optionFieldTypes = new Set(['select', 'multiselect', 'checkbox']);
	const assistantContext = getAssistantContext();

	function ensureFieldKey(label, fallback) {
		const base = label ? slugifyVolunteerText(label) : fallback;
		return base || `question-${crypto.randomUUID().slice(0, 8)}`;
	}

	function getPageData() {
		return data ?? {};
	}
	const pageData = getPageData();
	const currentUser = $derived(data?.currentUser ?? null);
	const eventTypes = pageData.eventTypes ?? [];
	const eventTypeOptions = eventTypes.map((item) => ({
		value: String(item.slug ?? ''),
		label: String(item.event_type ?? ''),
		description: item.description ?? ''
	}));

	const eventRecordInitial = pageData.event ?? {};
	const eventId = eventRecordInitial.id ?? '';
	const initialEventDetails = mapEventRecordToFormDetails({ ...eventRecordInitial });
	const initialOpportunities = ensureArray(pageData.opportunities ?? []).map((op) =>
		mapOpportunityRecordToFormDetails(
			op,
			ensureArray(op?.shifts ?? []),
			initialEventDetails.timezone
		)
	);
	const initialQuestions = ensureArray(pageData.customQuestions ?? []).map((question) =>
		mapQuestionRecordToFormDetails(question)
	);
	const initialEmails = ensureArray(pageData.eventEmails ?? []).map((email) =>
		mapEmailRecordToFormDetails(email)
	);

	let eventRecord = $state({ ...eventRecordInitial });
	let eventDetails = $state(initialEventDetails);
	let lastValidEventStart = $state(
		isCompleteModernCivilDateTime(initialEventDetails.eventStart)
			? initialEventDetails.eventStart
			: ''
	);
	let timezoneManuallySelected = $state(false);
	let opportunities = $state(initialOpportunities);
	let customQuestions = $state(initialQuestions);
	let eventEmails = $state(initialEmails);

	let persistedStatus = $state(String(eventRecordInitial.status || 'draft'));
	let persistedSnapshot = $state(
		createPersistedSnapshot({
			opportunities: initialOpportunities,
			customQuestions: initialQuestions,
			eventEmails: initialEmails
		})
	);

	function computeFullStateSignature(
		details,
		opps,
		questions,
		emails,
		stagedSponsorshipGroupId = '',
		stagedSponsorshipMessage = ''
	) {
		const contentFp = volunteerDraftFingerprint({
			eventDetails: details,
			opportunities: opps,
			customQuestions: questions,
			eventEmails: emails
		});
		const entityIds = JSON.stringify({
			opportunities: (opps ?? []).map((op) => ({
				id: String(op?.id ?? ''),
				shifts: (op?.shifts ?? []).map((s) => String(s?.id ?? ''))
			})),
			questions: (questions ?? []).map((q) => String(q?.id ?? '')),
			emails: (emails ?? [])
				.filter((e) => e && !e.lastSentAt && e.emailType !== 'immediate')
				.map((e) => String(e?.id ?? ''))
		});
		const normalizedSponsorshipGroupId = String(stagedSponsorshipGroupId ?? '').trim();
		const sponsorshipState = JSON.stringify({
			sponsorshipGroupId: normalizedSponsorshipGroupId,
			sponsorshipMessage: normalizedSponsorshipGroupId ? String(stagedSponsorshipMessage ?? '') : ''
		});
		return `${contentFp}::${entityIds}::${sponsorshipState}`;
	}

	let savedEventDetails = $state({ ...initialEventDetails });
	let savedOpportunities = $state(initialOpportunities);
	let savedCustomQuestions = $state(initialQuestions);
	let savedEventEmails = $state(initialEmails);
	let hasUncommittedPartialSave = $state(false);

	let hostGroups = $state(pageData.hostGroups ?? []);
	const initialHostGroupId = $derived(eventRecord.host_group_id ?? eventRecord.hostGroupId ?? '');
	let sponsorshipGroupId = $state('');
	let sponsorshipMessage = $state('');
	let sponsorshipWarning = $state('');
	let sponsorshipRetrying = $state(false);
	let activeSponsorshipRequest = $state(pageData.activeSponsorshipRequest ?? null);

	const savedStateSignature = $derived(
		computeFullStateSignature(
			savedEventDetails,
			savedOpportunities,
			savedCustomQuestions,
			savedEventEmails,
			'',
			''
		)
	);
	const currentStateSignature = $derived(
		computeFullStateSignature(
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails,
			sponsorshipGroupId,
			sponsorshipMessage
		)
	);
	const isDirty = $derived(
		hasUncommittedPartialSave || currentStateSignature !== savedStateSignature
	);

	let saving = $state(false);
	let saveIntent = $state('save');
	let saveError = $state('');
	let saveSuccess = $state('');

	let capacityOpen = $state(
		Boolean(
			initialEventDetails.maxVolunteers ||
			initialEventDetails.requireSignupApproval ||
			!initialEventDetails.waitlistEnabled
		)
	);
	let rolesOpen = $state(initialOpportunities.length > 0);
	let questionsOpen = $state(initialQuestions.length > 0);
	let remindersOpen = $state(
		initialEmails.some((email) => email && !email.lastSentAt && email.emailType !== 'immediate')
	);

	/** @type {HTMLDialogElement | null} */
	let deletionDialogEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let cancelDeletionBtnEl = $state(null);
	/** @type {HTMLHeadingElement | null} */
	let formHeadingEl = $state(null);
	/** @type {{ targetStatus: string, intent: string } | null} */
	let pendingSaveAction = $state(null);
	let pendingDeletionCounts = $state({ deletedRoleCount: 0, deletedShiftCount: 0 });
	/** @type {(() => void) | null} */
	let releaseDeletionScrollLock = null;
	/** @type {HTMLElement | null} */
	let deletionReturnFocusEl = null;
	let deletionFocusRestorePending = false;

	let unpublishConfirmOpen = $state(false);
	/** @type {{ targetStatus: string; intent: string; eventTitle: string; deletionSummary: { hasDeletions: boolean; deletedRoleCount: number; deletedShiftCount: number } } | null} */
	let pendingUnpublishAction = $state(null);
	/** @type {HTMLElement | null} */
	let unpublishReturnFocusEl = $state(null);

	const pendingUnpublishHasDeletions = $derived(
		Boolean(pendingUnpublishAction?.deletionSummary?.hasDeletions)
	);

	/**
	 * @param {{ deletedRoleCount?: number; deletedShiftCount?: number } | null | undefined} summary
	 */
	function formatDeletedEntitiesSummary(summary) {
		if (!summary) return '';
		/** @type {string[]} */
		const parts = [];
		const roleCount = Number(summary.deletedRoleCount || 0);
		const shiftCount = Number(summary.deletedShiftCount || 0);
		if (roleCount > 0) {
			parts.push(`${roleCount} role${roleCount === 1 ? '' : 's'}`);
		}
		if (shiftCount > 0) {
			parts.push(`${shiftCount} shift${shiftCount === 1 ? '' : 's'}`);
		}
		return parts.join(' and ');
	}

	/** @type {Array<{ label: string; value: string }>} */
	const unpublishConfirmDetails = $derived.by(() => {
		const items = [
			{
				label: 'Event',
				value: pendingUnpublishAction?.eventTitle || eventDetails.title?.trim() || 'Untitled event'
			},
			{
				label: 'Status change',
				value: 'Published → Draft'
			}
		];
		const deletedSummary = formatDeletedEntitiesSummary(pendingUnpublishAction?.deletionSummary);
		if (deletedSummary) {
			items.push({
				label: 'Removed',
				value: deletedSummary
			});
		}
		return items;
	});

	const unpublishConfirmTitle = $derived(
		pendingUnpublishHasDeletions
			? 'Unpublish event and delete removed roles or shifts?'
			: 'Unpublish volunteer event?'
	);

	const unpublishConfirmDescription = $derived(
		pendingUnpublishHasDeletions
			? 'Unpublishing moves this event back to draft, takes the public signup page offline, and permanently deletes the removed roles or shifts.'
			: 'Unpublishing moves this event back to draft and takes the public signup page offline.'
	);

	const unpublishConfirmWarning = $derived(
		pendingUnpublishHasDeletions
			? 'The public volunteer event page will go offline immediately, and any volunteer signups and responses attached to removed roles or shifts will be permanently deleted.'
			: 'The public volunteer event page will go offline immediately and new volunteers will not be able to sign up until you publish it again.'
	);

	/** @type {HTMLButtonElement | null} */
	let volunteerMuseBtnEl = $state(null);
	/** @type {{ snapshot: { eventDetails: any, opportunities: any[], customQuestions: any[], eventEmails: any[] } | null, appliedFingerprint: string, undoConflictMessage: string }} */
	let aiDraftState = $state({
		snapshot: null,
		appliedFingerprint: '',
		undoConflictMessage: ''
	});

	let baseTimezones = $state(FALLBACK_TIMEZONES);
	const timezoneOptions = $derived(
		eventDetails.timezone && !baseTimezones.includes(eventDetails.timezone)
			? [eventDetails.timezone, ...baseTimezones]
			: baseTimezones
	);

	onMount(() => {
		try {
			if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
				baseTimezones = Intl.supportedValuesOf('timeZone');
			}
		} catch {
			// keep fallback timezones
		}

		const targetSlug = eventRecordInitial.slug || eventDetails.slug;
		if (targetSlug && activeSponsorshipRequest?.status !== 'pending') {
			const handoff = consumeSponsorshipRecoveryHandoff('volunteer', targetSlug);
			if (handoff) {
				sponsorshipGroupId = handoff.groupId;
				sponsorshipMessage = handoff.message;
				sponsorshipWarning = handoff.warning;
			}
		}
	});

	const volunteerAiDraft = createVolunteerAiDraftController({
		mode: 'edit',
		state: aiDraftState,
		assistantContext,
		applyEventPatch: (eventPatch) => {
			eventDetails = { ...eventDetails, ...eventPatch };
		},
		onAfterApply: () => {
			lastValidEventStart = isCompleteModernCivilDateTime(eventDetails.eventStart)
				? eventDetails.eventStart
				: lastValidEventStart;
			saveSuccess = '';
		},
		onAfterUndo: (_snapshot, restoredDetails) => {
			lastValidEventStart = isCompleteModernCivilDateTime(restoredDetails.eventStart)
				? restoredDetails.eventStart
				: '';
			timezoneManuallySelected = false;
		},
		getTriggerElement: () => volunteerMuseBtnEl,
		mergeTags: VOLUNTEER_MERGE_TAGS,
		buildContextSnapshot: buildVolunteerCommunicationsContextSnapshot,
		getFormState: () => ({
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails,
			eventTypeOptions,
			opportunityTypeOptions
		}),
		setFormState: (next) => {
			if (next.eventDetails) eventDetails = next.eventDetails;
			if (next.opportunities) opportunities = next.opportunities;
			if (next.customQuestions) customQuestions = next.customQuestions;
			if (next.eventEmails) eventEmails = next.eventEmails;
			if (next.openSections?.capacityOpen) capacityOpen = true;
			if (next.openSections?.rolesOpen) rolesOpen = true;
			if (next.openSections?.questionsOpen) questionsOpen = true;
			if (next.openSections?.remindersOpen) remindersOpen = true;
		}
	});
	const { openVolunteerMuse } = volunteerAiDraft;

	let leaveConfirmOpen = $state(false);
	const dirtyNavigationGuard = createVolunteerDirtyNavigationGuard({
		isDirty: () => isDirty,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	async function handleConfirmLeave() {
		try {
			await dirtyNavigationGuard.confirmLeave();
		} catch {
			// Guard resets bypass state and closes the dialog in finally.
		}
	}

	beforeNavigate((navigation) => {
		dirtyNavigationGuard.handleBeforeNavigate(navigation);
	});

	$effect(() => syncVolunteerBeforeUnload(isDirty));

	$effect(() => {
		if (!currentUser?.id) return;
		return volunteerAiDraft.registerAssistant();
	});

	function currentEventTypeDescription() {
		const match = eventTypeOptions.find((option) => option.value === eventDetails.eventTypeSlug);
		return match?.description ?? '';
	}

	/**
	 * @param {string} nextGroupId
	 * @param {{ skipAutosave?: boolean }} [options]
	 */
	function handleHostGroupChange(nextGroupId, options = {}) {
		const normalizedId = nextGroupId || '';
		if (normalizedId) {
			sponsorshipWarning = '';
		}
		if (options?.skipAutosave) {
			eventRecord = { ...eventRecord, host_group_id: normalizedId || null };
			savedEventDetails = { ...savedEventDetails, hostGroupId: normalizedId };
			eventDetails = { ...eventDetails, hostGroupId: normalizedId };
			return;
		}
		if (String(eventDetails.hostGroupId || '') !== String(normalizedId)) {
			updateEventDetails({ hostGroupId: normalizedId });
		}
	}

	function handleActiveSponsorshipRequestChange(nextReq) {
		activeSponsorshipRequest = nextReq;
		if (nextReq) {
			sponsorshipWarning = '';
		}
		if (nextReq?.status === 'pending') {
			eventRecord = { ...eventRecord, host_group_id: null };
			savedEventDetails = { ...savedEventDetails, hostGroupId: '' };
			eventDetails = { ...eventDetails, hostGroupId: '' };
		}
	}

	function handleSponsorshipChange({ groupId = '', message = '' } = {}) {
		sponsorshipGroupId = groupId || '';
		sponsorshipMessage = message || '';
		if (!sponsorshipGroupId) {
			sponsorshipWarning = '';
		}
	}

	async function retrySponsorshipRequest() {
		if (!eventId || !sponsorshipGroupId || sponsorshipRetrying) return;
		sponsorshipRetrying = true;
		try {
			const response = await fetch('/api/event-sponsorship-requests', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					eventType: 'volunteer',
					eventId,
					groupId: sponsorshipGroupId,
					message: sponsorshipMessage
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(result?.error || 'Unable to send sponsorship request right now.');
			}
			handleActiveSponsorshipRequestChange(result?.data ?? null);
			sponsorshipGroupId = '';
			sponsorshipMessage = '';
			sponsorshipWarning = '';
			notifySuccess('Sponsorship request sent.');
		} catch (err) {
			const message = err?.message || 'Unable to send sponsorship request right now.';
			sponsorshipWarning = message;
			notifyError(message);
		} finally {
			sponsorshipRetrying = false;
		}
	}

	function handleGroupClaimed(claimedGroup) {
		if (!claimedGroup?.id) return;
		const claimedId = String(claimedGroup.id);
		hostGroups = hostGroups.map((group) =>
			String(group.id) === claimedId
				? { ...group, status: HOST_GROUP_STATUS.MANAGED, isClaimed: true, canManage: true }
				: group
		);
	}

	function updateEventDetails(patch) {
		const prevDetails = eventDetails;
		const explicitEventEndChanged =
			'eventEnd' in patch && String(patch.eventEnd ?? '') !== String(prevDetails.eventEnd ?? '');
		let nextDetails = { ...prevDetails, ...patch };
		let nextOpps = opportunities;

		if (
			'timezone' in patch &&
			nextDetails.timezone &&
			nextDetails.timezone !== prevDetails.timezone
		) {
			nextOpps = nextOpps.map((opp) => ({
				...opp,
				shifts: (opp.shifts ?? []).map((shift) =>
					!shift.timezone || shift.timezone === prevDetails.timezone
						? { ...shift, timezone: nextDetails.timezone }
						: shift
				)
			}));
		}

		if ('eventStart' in patch || 'eventEnd' in patch) {
			const rebased = rebaseVolunteerScheduleByStartDelta({
				prevEventStart: lastValidEventStart || prevDetails.eventStart || '',
				prevEventEnd: prevDetails.eventEnd || '',
				nextEventStart: nextDetails.eventStart || '',
				nextEventEnd: nextDetails.eventEnd || '',
				explicitEventEndChanged,
				timezone: nextDetails.timezone || 'UTC',
				opportunities: nextOpps
			});
			lastValidEventStart = rebased.nextAnchorStart;
			nextDetails = { ...nextDetails, eventEnd: rebased.eventEnd };
			nextOpps = rebased.opportunities;
		}

		eventDetails = nextDetails;
		if (nextOpps !== opportunities) {
			opportunities = nextOpps;
		}
		saveSuccess = '';
	}

	function addOpportunity() {
		const created = createDraftOpportunity(eventDetails, opportunityTypeOptions, {
			title: '',
			opportunityType: opportunityTypeOptions[0]?.value ?? 'coordination'
		});
		opportunities = [...opportunities, created];
		rolesOpen = true;
		saveSuccess = '';
	}

	function removeOpportunity(id) {
		opportunities = opportunities.filter((op) => op.id !== id);
		customQuestions = customQuestions.map((question) =>
			String(question.opportunityId) === String(id) ? { ...question, opportunityId: '' } : question
		);
		saveSuccess = '';
	}

	function updateOpportunity(id, patch) {
		opportunities = opportunities.map((op) => (op.id === id ? { ...op, ...patch } : op));
		saveSuccess = '';
	}

	function addShift(opportunityId) {
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			const firstShift = op.shifts?.[0];
			const nextShift = createDraftShift(eventDetails, {
				startsAt: firstShift?.startsAt || eventDetails.eventStart || '',
				endsAt: firstShift?.endsAt || eventDetails.eventEnd || '',
				timezone: firstShift?.timezone || eventDetails.timezone || '',
				locationName: op.locationName || eventDetails.locationName || '',
				locationAddress: op.locationNotes || eventDetails.locationAddress || ''
			});
			return { ...op, shifts: [...(op.shifts ?? []), nextShift] };
		});
		saveSuccess = '';
	}

	function removeShift(opportunityId, shiftId) {
		opportunities = opportunities.map((op) =>
			op.id === opportunityId
				? { ...op, shifts: (op.shifts ?? []).filter((shift) => shift.id !== shiftId) }
				: op
		);
		saveSuccess = '';
	}

	function updateShift(opportunityId, shiftId, patch) {
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			const shifts = (op.shifts ?? []).map((shift) =>
				shift.id === shiftId ? { ...shift, ...patch } : shift
			);
			return { ...op, shifts };
		});
		saveSuccess = '';
	}

	function addQuestion() {
		customQuestions = [...customQuestions, createDraftQuestion()];
		questionsOpen = true;
		saveSuccess = '';
	}

	function removeQuestion(id) {
		customQuestions = customQuestions.filter((question) => question.id !== id);
		saveSuccess = '';
	}

	function updateQuestion(id, patch) {
		customQuestions = customQuestions.map((question) => {
			if (question.id !== id) return question;
			const next = { ...question, ...patch };
			if (!('fieldKey' in patch) && 'label' in patch) {
				next.fieldKey = ensureFieldKey(
					patch.label,
					question.fieldKey || next.fieldKey || question.id
				);
			}
			if ('fieldType' in patch && !optionFieldTypes.has(patch.fieldType)) {
				next.optionsRaw = '';
				next.optionDraft = '';
			}
			return next;
		});
		saveSuccess = '';
	}

	function addEmail() {
		eventEmails = [
			...eventEmails,
			createDraftEmailTemplate({
				emailType: 'reminder',
				sendOffsetMinutes: 720
			})
		];
		remindersOpen = true;
		saveSuccess = '';
	}

	function removeEmail(id) {
		eventEmails = eventEmails.filter((email) => email.id !== id);
		saveSuccess = '';
	}

	function updateEmail(id, patch) {
		eventEmails = eventEmails.map((email) => (email.id === id ? { ...email, ...patch } : email));
		saveSuccess = '';
	}

	/**
	 * @param {string} targetStatus
	 * @param {string} intent
	 * @param {{ confirmedDeletions?: boolean; confirmedUnpublish?: boolean; triggerEl?: HTMLElement | null }} [options]
	 */
	async function executeSave(
		targetStatus,
		intent,
		{ confirmedDeletions = false, confirmedUnpublish = false, triggerEl = null } = {}
	) {
		if (saving) return;
		saveError = '';
		saveSuccess = '';

		const normalizedTargetStatus = String(targetStatus || persistedStatus || 'draft')
			.trim()
			.toLowerCase();

		if (!eventDetails.title?.trim()) {
			const msg = 'Event title is required.';
			saveError = msg;
			notifyError(msg);
			return;
		}
		if (!eventDetails.eventStart) {
			const msg = 'Event start date and time are required.';
			saveError = msg;
			notifyError(msg);
			return;
		}

		const isPublished = String(persistedStatus).toLowerCase() === 'published';
		const deletionSummary = findDeletedPublishedEntities({
			opportunities,
			persistedSnapshot
		});
		if (!confirmedUnpublish && isPublished && normalizedTargetStatus === 'draft') {
			pendingUnpublishAction = {
				targetStatus: normalizedTargetStatus,
				intent,
				eventTitle: eventDetails.title.trim(),
				deletionSummary
			};
			unpublishReturnFocusEl =
				triggerEl ||
				(typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null);
			unpublishConfirmOpen = true;
			return;
		}
		if (!confirmedDeletions && isPublished && deletionSummary.hasDeletions) {
			pendingSaveAction = { targetStatus: normalizedTargetStatus, intent };
			pendingDeletionCounts = deletionSummary;
			openDeletionDialog();
			return;
		}

		saving = true;
		saveIntent = intent;
		let checkpointedDuringAttempt = false;
		try {
			const effectiveDetailsForSave = sponsorshipGroupId
				? { ...eventDetails, hostGroupId: '' }
				: eventDetails;
			const reconciled = await saveVolunteerEventGraph({
				eventId,
				eventDetails: effectiveDetailsForSave,
				currentStatus: persistedStatus,
				targetStatus: normalizedTargetStatus,
				opportunities,
				customQuestions,
				eventEmails,
				persistedSnapshot,
				onCheckpoint(checkpoint) {
					checkpointedDuringAttempt = true;
					hasUncommittedPartialSave = true;
					if (checkpoint.eventRecord && typeof checkpoint.eventRecord === 'object') {
						eventRecord = { ...eventRecord, ...checkpoint.eventRecord };
					}
					if (checkpoint.status) {
						persistedStatus = checkpoint.status;
						eventDetails = { ...eventDetails, status: checkpoint.status };
					}
					opportunities = checkpoint.opportunities;
					customQuestions = checkpoint.customQuestions;
					eventEmails = checkpoint.eventEmails;
					persistedSnapshot = checkpoint.persistedSnapshot;
				}
			});

			if (reconciled.eventRecord && typeof reconciled.eventRecord === 'object') {
				eventRecord = { ...eventRecord, ...reconciled.eventRecord };
			}
			const mergedDetails = { ...eventDetails, ...reconciled.eventDetails };
			eventRecord = { ...eventRecord, host_group_id: mergedDetails.hostGroupId || null };
			eventDetails = mergedDetails;
			lastValidEventStart = isCompleteModernCivilDateTime(mergedDetails.eventStart)
				? mergedDetails.eventStart
				: lastValidEventStart;
			opportunities = reconciled.opportunities;
			customQuestions = reconciled.customQuestions;
			eventEmails = reconciled.eventEmails;
			persistedSnapshot = reconciled.persistedSnapshot;
			persistedStatus = normalizedTargetStatus;
			hasUncommittedPartialSave = false;
			savedEventDetails = { ...mergedDetails };
			savedOpportunities = reconciled.opportunities;
			savedCustomQuestions = reconciled.customQuestions;
			savedEventEmails = reconciled.eventEmails;

			let sponsorshipQueued = false;
			if (sponsorshipGroupId) {
				let sponsorshipFailedWarning = '';
				try {
					const sponsorshipRes = await fetch('/api/event-sponsorship-requests', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							eventType: 'volunteer',
							eventId,
							groupId: sponsorshipGroupId,
							message: sponsorshipMessage
						})
					});
					const sponsorshipJson = await sponsorshipRes.json().catch(() => ({}));
					if (!sponsorshipRes.ok) {
						sponsorshipFailedWarning =
							sponsorshipJson?.error || 'Unable to send sponsorship request right now.';
					} else {
						handleActiveSponsorshipRequestChange(sponsorshipJson?.data ?? null);
						sponsorshipGroupId = '';
						sponsorshipMessage = '';
						sponsorshipWarning = '';
						sponsorshipQueued = true;
					}
				} catch (sponsorshipError) {
					sponsorshipFailedWarning =
						sponsorshipError?.message || 'Unable to send sponsorship request right now.';
				}

				if (sponsorshipFailedWarning) {
					sponsorshipWarning = sponsorshipFailedWarning;
					return;
				}
			} else if (mergedDetails.hostGroupId && activeSponsorshipRequest?.status === 'pending') {
				await fetch('/api/event-sponsorship-requests', {
					method: 'DELETE',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ requestId: activeSponsorshipRequest.id })
				}).catch(() => {});
				activeSponsorshipRequest = null;
			}

			let message = sponsorshipQueued
				? 'Event changes saved under personal hosting and sponsorship request sent.'
				: 'Event changes saved.';
			if (intent === 'draft') {
				message = sponsorshipQueued
					? 'Draft saved under personal hosting and sponsorship request sent.'
					: 'Draft saved.';
			} else if (intent === 'unpublish') {
				message = sponsorshipQueued
					? 'Event unpublished to draft under personal hosting and sponsorship request sent.'
					: 'Event unpublished to draft.';
			} else if (intent === 'publish') {
				message = sponsorshipQueued
					? 'Volunteer event published under personal hosting and sponsorship request sent.'
					: 'Volunteer event published.';
			}
			saveSuccess = message;
			notifySuccess(message);
		} catch (err) {
			if (checkpointedDuringAttempt) {
				hasUncommittedPartialSave = true;
			}
			const msg = err?.message || 'Unable to save event changes.';
			saveError = msg;
			notifyError(msg);
		} finally {
			saving = false;
		}
	}

	function handleSaveDraft() {
		return executeSave('draft', 'draft');
	}

	function handlePublish() {
		return executeSave('published', 'publish');
	}

	function handleSaveChanges() {
		const target = eventDetails.status || persistedStatus || 'published';
		return executeSave(target, 'save');
	}

	/**
	 * @param {Event} [event]
	 */
	function handleUnpublish(event) {
		const triggerEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		return executeSave('draft', 'unpublish', { triggerEl });
	}

	function cancelUnpublishEvent() {
		if (saving) return;
		unpublishConfirmOpen = false;
		pendingUnpublishAction = null;
	}

	async function confirmUnpublishEvent() {
		if (!pendingUnpublishAction || saving) return;
		const action = pendingUnpublishAction;
		const hasDeletions = Boolean(action.deletionSummary?.hasDeletions);
		await executeSave(action.targetStatus, action.intent, {
			confirmedUnpublish: true,
			confirmedDeletions: hasDeletions
		});
		if (String(persistedStatus).toLowerCase() !== 'published' && formHeadingEl) {
			unpublishReturnFocusEl = formHeadingEl;
		}
		pendingUnpublishAction = null;
	}

	function lockDeletionDialogScroll() {
		if (!releaseDeletionScrollLock) {
			releaseDeletionScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockDeletionDialogScroll() {
		releaseDeletionScrollLock?.();
		releaseDeletionScrollLock = null;
	}

	onDestroy(() => {
		unlockDeletionDialogScroll();
	});

	function openDeletionDialog() {
		if (!deletionDialogEl) return;
		deletionReturnFocusEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		deletionFocusRestorePending = true;
		lockDeletionDialogScroll();
		try {
			deletionDialogEl.showModal();
		} catch (error) {
			deletionFocusRestorePending = false;
			unlockDeletionDialogScroll();
			throw error;
		}
		if (!deletionDialogEl.open) {
			deletionFocusRestorePending = false;
			unlockDeletionDialogScroll();
			return;
		}
		void tick().then(() => {
			cancelDeletionBtnEl?.focus?.({ preventScroll: true });
		});
	}

	function restoreDeletionDialogFocus() {
		if (!deletionFocusRestorePending) return;
		deletionFocusRestorePending = false;
		const triggerEl = deletionReturnFocusEl;
		deletionReturnFocusEl = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, formHeadingEl);
		});
	}

	function closeDeletionDialog() {
		if (saving) return;
		deletionDialogEl?.close();
		unlockDeletionDialogScroll();
		restoreDeletionDialogFocus();
	}

	/**
	 * @param {Event} event
	 */
	function handleDeletionDialogCancel(event) {
		event.preventDefault();
		event.stopPropagation();
		closeDeletionDialog();
	}

	/**
	 * @param {KeyboardEvent} event
	 */
	function handleDeletionDialogKeydown(event) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closeDeletionDialog();
		}
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handleDeletionDialogClick(event) {
		if (isDialogBackdropClick(event)) {
			event.stopPropagation();
			closeDeletionDialog();
		}
	}

	function handleDeletionDialogClose() {
		unlockDeletionDialogScroll();
		if (!saving) {
			pendingSaveAction = null;
		}
		restoreDeletionDialogFocus();
	}

	async function confirmPublishedDeletions() {
		if (!pendingSaveAction || saving) return;
		const action = pendingSaveAction;
		pendingSaveAction = null;
		await executeSave(action.targetStatus, action.intent, { confirmedDeletions: true });
		if (deletionDialogEl?.open) {
			deletionDialogEl.close();
		}
		unlockDeletionDialogScroll();
		restoreDeletionDialogFocus();
	}

	function handleKeydown(e) {
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
			e.preventDefault();
			if (String(persistedStatus).toLowerCase() === 'draft') {
				void handleSaveDraft();
			} else {
				void handleSaveChanges();
			}
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<svelte:head>
	<title>Edit volunteer event</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-6 px-4 pt-4 pb-24">
	<header class="card border-surface-300-700 bg-surface-50-950/80 border p-5 sm:p-6">
		<div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
			<div class="min-w-0 space-y-1">
				<p
					class="text-secondary-700 dark:text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase"
				>
					Volunteer Event Editor
				</p>
				<h1
					bind:this={formHeadingEl}
					tabindex="-1"
					class="!text-left text-2xl font-bold tracking-tight sm:text-3xl"
				>
					Edit volunteer event
				</h1>
				<p class="text-surface-600-400 text-sm">
					Review your updates locally and save when ready. Use Manage Event in the navigation bar
					for live volunteer broadcasts and roster tools.
				</p>
			</div>
			<div class="flex shrink-0 flex-wrap items-center gap-2">
				<button
					bind:this={volunteerMuseBtnEl}
					type="button"
					class="btn btn-sm preset-filled-secondary-500 min-h-11 gap-2"
					onclick={() => openVolunteerMuse()}
				>
					<IconSparkles class="h-4 w-4" />
					<span>Volunteer Muse</span>
				</button>
			</div>
		</div>
	</header>

	<VolunteerEventForm
		mode="edit"
		id="manual-builder"
		{eventDetails}
		{eventTypeOptions}
		{statusOptions}
		{timezoneOptions}
		{opportunityTypeOptions}
		{fieldTypeOptions}
		{emailTypeOptions}
		{hostGroups}
		{initialHostGroupId}
		{sponsorshipGroupId}
		{sponsorshipMessage}
		{sponsorshipWarning}
		{sponsorshipRetrying}
		{activeSponsorshipRequest}
		{eventId}
		currentEventTypeDescription={currentEventTypeDescription()}
		{opportunities}
		{customQuestions}
		{eventEmails}
		{saving}
		{saveIntent}
		{saveError}
		{saveSuccess}
		{persistedStatus}
		{isDirty}
		bind:capacityOpen
		bind:rolesOpen
		bind:questionsOpen
		bind:remindersOpen
		bind:timezoneManuallySelected
		onEventDetailsChange={updateEventDetails}
		onHostGroupChange={handleHostGroupChange}
		onSponsorshipChange={handleSponsorshipChange}
		onActiveSponsorshipRequestChange={handleActiveSponsorshipRequestChange}
		onRetrySponsorship={retrySponsorshipRequest}
		onGroupClaimed={handleGroupClaimed}
		onAddOpportunity={addOpportunity}
		onRemoveOpportunity={removeOpportunity}
		onUpdateOpportunity={updateOpportunity}
		onAddShift={addShift}
		onRemoveShift={removeShift}
		onUpdateShift={updateShift}
		onAddQuestion={addQuestion}
		onRemoveQuestion={removeQuestion}
		onUpdateQuestion={updateQuestion}
		onAddEmail={addEmail}
		onRemoveEmail={removeEmail}
		onUpdateEmail={updateEmail}
		onSubmit={handlePublish}
		onSaveDraft={handleSaveDraft}
		onSaveChanges={handleSaveChanges}
		onUnpublish={handleUnpublish}
	/>

	<dialog
		bind:this={deletionDialogEl}
		oncancel={handleDeletionDialogCancel}
		onclose={handleDeletionDialogClose}
		onkeydown={handleDeletionDialogKeydown}
		onclick={handleDeletionDialogClick}
		aria-labelledby="confirm-published-deletions-title"
		aria-describedby="confirm-published-deletions-desc"
		class="bg-surface-900 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg flex-col gap-5 overflow-y-auto overscroll-contain border-2 border-t-4 p-6 open:flex"
	>
		<div class="space-y-2">
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Published event warning
			</p>
			<h2
				id="confirm-published-deletions-title"
				class="text-surface-50! m-0 text-2xl font-black uppercase"
			>
				Remove live roles or shifts?
			</h2>
			<p id="confirm-published-deletions-desc" class="text-surface-300 m-0 text-sm leading-relaxed">
				Saving these changes will delete
				{#if pendingDeletionCounts.deletedRoleCount > 0}
					<strong class="text-surface-50">
						{pendingDeletionCounts.deletedRoleCount}
						role{pendingDeletionCounts.deletedRoleCount === 1 ? '' : 's'}
					</strong>
				{/if}
				{#if pendingDeletionCounts.deletedRoleCount > 0 && pendingDeletionCounts.deletedShiftCount > 0}
					and
				{/if}
				{#if pendingDeletionCounts.deletedShiftCount > 0}
					<strong class="text-surface-50">
						{pendingDeletionCounts.deletedShiftCount}
						shift{pendingDeletionCounts.deletedShiftCount === 1 ? '' : 's'}
					</strong>
				{/if}
				from this live published event. Any volunteer signups and responses attached to removed roles
				or shifts will also be permanently deleted.
			</p>
		</div>

		<div class="flex flex-wrap items-center justify-end gap-3">
			<button
				bind:this={cancelDeletionBtnEl}
				type="button"
				class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 min-h-11 border-2 px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
				onclick={closeDeletionDialog}
				disabled={saving}
			>
				Cancel
			</button>
			<button
				type="button"
				class="bg-error-500 text-surface-950 hover:bg-error-400 inline-flex min-h-11 items-center gap-2 px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
				onclick={confirmPublishedDeletions}
				disabled={saving}
			>
				{#if saving}
					<IconLoader class="h-4 w-4 motion-safe:animate-spin" />
					<span>Saving…</span>
				{:else}
					<span>Delete &amp; save changes</span>
				{/if}
			</button>
		</div>
	</dialog>

	<ConfirmDialog
		bind:open={unpublishConfirmOpen}
		title={unpublishConfirmTitle}
		description={unpublishConfirmDescription}
		details={unpublishConfirmDetails}
		warning={unpublishConfirmWarning}
		confirmLabel={pendingUnpublishHasDeletions ? 'Unpublish & delete' : 'Unpublish to draft'}
		busyLabel="Unpublishing…"
		cancelLabel="Keep published"
		tone={pendingUnpublishHasDeletions ? 'danger' : 'warning'}
		busy={saving}
		returnFocusEl={unpublishReturnFocusEl}
		onCancel={cancelUnpublishEvent}
		onConfirm={confirmUnpublishEvent}
	/>

	<ConfirmDialog
		open={leaveConfirmOpen}
		title="Leave without saving?"
		description="You have unsaved changes to this volunteer event. If you leave now, your edits will be lost."
		confirmLabel="Leave page"
		busyLabel="Leaving…"
		cancelLabel="Stay on page"
		tone="warning"
		onConfirm={handleConfirmLeave}
		onCancel={dirtyNavigationGuard.cancelLeave}
	/>
</div>
