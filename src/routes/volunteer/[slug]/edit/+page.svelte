<script>
	import { onMount } from 'svelte';
	import { beforeNavigate } from '$app/navigation';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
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
		mergeVolunteerAiDraft
	} from '#lib/components/volunteer/ai-draft';
	import { saveVolunteerEventGraph } from '#lib/services/volunteers';
	import { createPersistedSnapshot, findDeletedPublishedEntities } from '#lib/volunteer/reconcile';
	import { buildVolunteerCommunicationsContextSnapshot } from '#lib/volunteer/communications-ai';
	import { VOLUNTEER_MERGE_TAGS } from '#lib/volunteer/merge-tags';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import {
		verifyAppliedFingerprint,
		verifyBaseFingerprint,
		volunteerDraftFingerprint
	} from '#lib/ai/assistantHelpers.js';

	let { data } = $props();

	const notifySuccess = (message) => toaster.success({ title: message });
	const notifyError = (message) => toaster.error({ title: message });

	const optionFieldTypes = new Set(['select', 'multiselect', 'checkbox']);
	const emailMergeTags = VOLUNTEER_MERGE_TAGS.map((tag) => tag.token);
	const assistantContext = getAssistantContext();

	function slugify(text) {
		return (text || '')
			.toString()
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, '')
			.replace(/\s+/g, '-')
			.replace(/-+/g, '-');
	}

	function ensureFieldKey(label, fallback) {
		const base = label ? slugify(label) : fallback;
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

	function computeFullStateSignature(details, opps, questions, emails) {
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
		return `${contentFp}::${entityIds}`;
	}

	let savedEventDetails = $state({ ...initialEventDetails });
	let savedOpportunities = $state(initialOpportunities);
	let savedCustomQuestions = $state(initialQuestions);
	let savedEventEmails = $state(initialEmails);
	let hasUncommittedPartialSave = $state(false);

	const savedStateSignature = $derived(
		computeFullStateSignature(
			savedEventDetails,
			savedOpportunities,
			savedCustomQuestions,
			savedEventEmails
		)
	);
	const currentStateSignature = $derived(
		computeFullStateSignature(eventDetails, opportunities, customQuestions, eventEmails)
	);
	const isDirty = $derived(
		hasUncommittedPartialSave || currentStateSignature !== savedStateSignature
	);

	let hostGroups = $state(pageData.hostGroups ?? []);
	const initialHostGroupId = $derived(eventRecord.host_group_id ?? eventRecord.hostGroupId ?? '');
	let sponsorshipGroupId = $state('');
	let sponsorshipMessage = $state('');
	let sponsorshipWarning = $state('');
	let sponsorshipRetrying = $state(false);
	let activeSponsorshipRequest = $state(pageData.activeSponsorshipRequest ?? null);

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
	/** @type {{ targetStatus: string, intent: string } | null} */
	let pendingSaveAction = $state(null);
	let pendingDeletionCounts = $state({ deletedRoleCount: 0, deletedShiftCount: 0 });

	/** @type {HTMLButtonElement | null} */
	let volunteerMuseBtnEl = $state(null);
	/** @type {{ eventDetails: any, opportunities: any[], customQuestions: any[], eventEmails: any[] } | null} */
	let aiAppliedSnapshot = $state(null);
	let aiAppliedFingerprint = $state('');
	let aiUndoConflictMessage = $state('');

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

	beforeNavigate(({ cancel }) => {
		if (isDirty && !window.confirm('You have unsaved changes. Are you sure you want to leave?')) {
			cancel();
		}
	});

	$effect(() => {
		if (typeof window === 'undefined') return;
		window.onbeforeunload = isDirty ? () => true : null;
		return () => {
			window.onbeforeunload = null;
		};
	});

	function currentDraftFingerprint() {
		return volunteerDraftFingerprint({
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails
		});
	}

	const buildContextSnapshot = () =>
		buildVolunteerCommunicationsContextSnapshot({
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails,
			eventTypeOptions,
			opportunityTypeOptions,
			mergeTags: VOLUNTEER_MERGE_TAGS
		});

	function applyVolunteerAiProposal(proposal) {
		if (!proposal?.draft) {
			return { ok: false, error: 'No volunteer event draft to apply.' };
		}
		const currentFp = currentDraftFingerprint();
		const check = verifyBaseFingerprint(
			currentFp,
			proposal.baseFingerprint,
			'Your event form changed after this draft was created. Ask Volunteer Muse again so it uses your latest edits.'
		);
		if (!check.ok) return check;

		const previous = {
			eventDetails: JSON.parse(JSON.stringify(eventDetails)),
			opportunities: JSON.parse(JSON.stringify(opportunities)),
			customQuestions: JSON.parse(JSON.stringify(customQuestions)),
			eventEmails: JSON.parse(JSON.stringify(eventEmails))
		};

		const merged = mergeVolunteerAiDraft({
			draft: proposal.draft,
			mode: 'edit',
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails,
			eventTypeOptions,
			opportunityTypeOptions
		});

		if (merged.eventPatch) {
			eventDetails = { ...eventDetails, ...merged.eventPatch };
		}
		opportunities = merged.opportunities;
		lastValidEventStart = isCompleteModernCivilDateTime(eventDetails.eventStart)
			? eventDetails.eventStart
			: lastValidEventStart;
		customQuestions = merged.customQuestions;
		eventEmails = merged.eventEmails;
		if (merged.openSections.capacityOpen) capacityOpen = true;
		if (merged.openSections.rolesOpen) rolesOpen = true;
		if (merged.openSections.questionsOpen) questionsOpen = true;
		if (merged.openSections.remindersOpen) remindersOpen = true;
		saveSuccess = '';

		aiAppliedSnapshot = previous;
		aiAppliedFingerprint = currentDraftFingerprint();
		aiUndoConflictMessage = '';
		return { ok: true };
	}

	function undoVolunteerAiProposal() {
		if (!aiAppliedSnapshot) {
			return { ok: false, error: 'No applied Volunteer Muse draft to undo.' };
		}
		const currentFp = currentDraftFingerprint();
		const check = verifyAppliedFingerprint(
			currentFp,
			aiAppliedFingerprint,
			'You edited the event form after applying this draft, so undo was skipped to protect your newer changes.'
		);
		if (!check.ok) {
			aiUndoConflictMessage = check.error;
			return check;
		}
		eventDetails = JSON.parse(JSON.stringify(aiAppliedSnapshot.eventDetails));
		opportunities = JSON.parse(JSON.stringify(aiAppliedSnapshot.opportunities));
		customQuestions = JSON.parse(JSON.stringify(aiAppliedSnapshot.customQuestions));
		eventEmails = JSON.parse(JSON.stringify(aiAppliedSnapshot.eventEmails));
		lastValidEventStart = isCompleteModernCivilDateTime(eventDetails.eventStart)
			? eventDetails.eventStart
			: '';
		timezoneManuallySelected = false;
		aiAppliedSnapshot = null;
		aiAppliedFingerprint = '';
		aiUndoConflictMessage = '';
		return { ok: true };
	}

	function openVolunteerMuse(prompt = '', triggerEl = volunteerMuseBtnEl) {
		assistantContext.open({
			mode: 'page',
			prompt,
			submit: Boolean(prompt),
			triggerEl
		});
	}

	$effect(() => {
		if (!currentUser?.id) return;
		return assistantContext.register(() => ({
			mode: 'volunteer-write',
			getContext: () => ({
				context: buildContextSnapshot(),
				fingerprint: currentDraftFingerprint(),
				eventTypeOptions,
				opportunityTypeOptions,
				emailMergeTags
			}),
			applyDraft: applyVolunteerAiProposal,
			undoDraft: undoVolunteerAiProposal,
			canUndoDraft: Boolean(aiAppliedSnapshot) && !aiUndoConflictMessage,
			undoConflictMessage: aiUndoConflictMessage
		}));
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

	async function executeSave(targetStatus, intent, { confirmedDeletions = false } = {}) {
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

		const deletionSummary = findDeletedPublishedEntities({
			opportunities,
			persistedSnapshot
		});
		if (
			!confirmedDeletions &&
			String(persistedStatus).toLowerCase() === 'published' &&
			deletionSummary.hasDeletions
		) {
			pendingSaveAction = { targetStatus: normalizedTargetStatus, intent };
			pendingDeletionCounts = deletionSummary;
			deletionDialogEl?.showModal();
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

			if (mergedDetails.hostGroupId && activeSponsorshipRequest?.status === 'pending') {
				await fetch('/api/event-sponsorship-requests', {
					method: 'DELETE',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ requestId: activeSponsorshipRequest.id })
				}).catch(() => {});
				activeSponsorshipRequest = null;
			}

			let message = 'Event changes saved.';
			if (intent === 'draft') {
				message = 'Draft saved.';
			} else if (intent === 'unpublish') {
				message = 'Event unpublished to draft.';
			} else if (intent === 'publish') {
				message = 'Volunteer event published.';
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

	function handleUnpublish() {
		return executeSave('draft', 'unpublish');
	}

	function closeDeletionDialog() {
		if (saving) return;
		deletionDialogEl?.close();
	}

	function handleDeletionDialogClose() {
		if (!saving) {
			pendingSaveAction = null;
		}
	}

	function confirmPublishedDeletions() {
		if (!pendingSaveAction || saving) return;
		const action = pendingSaveAction;
		pendingSaveAction = null;
		deletionDialogEl?.close();
		void executeSave(action.targetStatus, action.intent, { confirmedDeletions: true });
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
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Volunteer Event Editor
				</p>
				<h1 class="!text-left text-2xl font-bold tracking-tight sm:text-3xl">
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
		immediateSponsorshipMode={true}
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
		onclose={handleDeletionDialogClose}
		aria-labelledby="confirm-published-deletions-title"
		class="bg-surface-900 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto w-[calc(100%-2rem)] max-w-lg flex-col gap-5 border-2 border-t-4 p-6 open:flex"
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
			<p class="text-surface-300 m-0 text-sm leading-relaxed">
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
</div>
