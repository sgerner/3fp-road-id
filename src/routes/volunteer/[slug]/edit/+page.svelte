<script>
	import { browser } from '$app/env';
	import { onDestroy, onMount } from 'svelte';
	import IconClipboardList from '@lucide/svelte/icons/clipboard-list';
	import VolunteerEventForm from '#lib/components/volunteer/VolunteerEventForm.svelte';
	import { HOST_GROUP_STATUS } from '#lib/groups/hostGroupDirectory';
	import { consumeSponsorshipRecoveryHandoff } from '#lib/groups/sponsorshipHandoff';
	import { toaster } from '../../../toaster-svelte';

	import {
		mapEventRecordToFormDetails,
		buildEventUpdatePayload,
		mapOpportunityRecordToFormDetails,
		buildOpportunityPayload,
		mapShiftRecordToFormDetails,
		buildShiftPayload,
		mapQuestionRecordToFormDetails,
		buildQuestionPayload,
		mapEmailRecordToFormDetails,
		buildEmailPayload,
		ensureArray
	} from '#lib/components/volunteer/form-utils';
	import {
		FALLBACK_TIMEZONES,
		statusOptions,
		opportunityTypeOptions,
		emailTypeOptions,
		fieldTypeOptions
	} from '#lib/components/volunteer/form-options';
	import {
		getVolunteerEvent,
		updateVolunteerEvent,
		createVolunteerOpportunity,
		updateVolunteerOpportunity,
		deleteVolunteerOpportunity,
		getVolunteerOpportunity,
		listVolunteerShifts,
		createVolunteerShift,
		updateVolunteerShift,
		deleteVolunteerShift,
		getVolunteerShift,
		createVolunteerCustomQuestion,
		updateVolunteerCustomQuestion,
		deleteVolunteerCustomQuestion,
		getVolunteerCustomQuestion,
		createVolunteerEventEmail,
		updateVolunteerEventEmail,
		deleteVolunteerEventEmail,
		getVolunteerEventEmail
	} from '#lib/services/volunteers';

	let { data } = $props();

	const notifySuccess = (message) => toaster.success({ title: message });
	const notifyError = (message) => toaster.error({ title: message });

	let activeSaveCount = $state(0);
	let saveIntent = $state('publish');

	function trackSaving(delta) {
		activeSaveCount = Math.max(0, activeSaveCount + delta);
	}

	function slugify(text) {
		return (text || '')
			.toString()
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, '')
			.replace(/\s+/g, '-')
			.replace(/-+/g, '-');
	}

	function isInteractiveBrowserSession() {
		return browser && typeof window !== 'undefined';
	}

	/**
	 * @param {{
	 *   delay?: number,
	 *   onSave: (patch: Record<string, any>) => Promise<void>,
	 *   successMessage?: string,
	 *   errorMessage?: string,
	 *   setSaving?: (value: boolean) => void
	 * }} options
	 */
	function createAutosave({
		delay = 600,
		onSave,
		successMessage,
		errorMessage,
		setSaving = undefined
	}) {
		/** @type {ReturnType<typeof setTimeout> | null} */
		let timer = null;
		/** @type {Record<string, any>} */
		let pending = {};
		let saving = false;

		function cancel() {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			pending = {};
		}

		async function run() {
			if (!isInteractiveBrowserSession()) {
				cancel();
				return false;
			}
			if (!Object.keys(pending).length) return false;
			const payload = pending;
			pending = {};
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			saving = true;
			trackSaving(1);
			setSaving?.(true);
			try {
				await onSave(payload);
				if (successMessage) {
					notifySuccess(successMessage);
				}
				return true;
			} catch (err) {
				const message = err?.message || errorMessage || 'Unable to save changes.';
				notifyError(message);
				throw err;
			} finally {
				saving = false;
				trackSaving(-1);
				setSaving?.(false);
			}
		}

		function queue(patch) {
			if (!isInteractiveBrowserSession()) return;
			pending = { ...pending, ...patch };
			if (timer) clearTimeout(timer);
			timer = setTimeout(run, delay);
		}

		/** @param {string[]} [keys] */
		function clearKeys(keys = []) {
			for (const key of keys) {
				delete pending[key];
			}
			if (!Object.keys(pending).length && timer) {
				clearTimeout(timer);
				timer = null;
			}
		}

		return {
			queue,
			clearKeys,
			flush: run,
			cancel,
			get isSaving() {
				return saving;
			}
		};
	}

	function getPageData() {
		return data ?? {};
	}
	const pageData = getPageData();
	const eventTypes = pageData.eventTypes ?? [];
	const eventTypeOptions = eventTypes.map((item) => ({
		value: String(item.slug ?? ''),
		label: String(item.event_type ?? ''),
		description: item.description ?? ''
	}));

	const eventRecordInitial = pageData.event ?? {};
	const eventId = eventRecordInitial.id ?? '';
	let eventRecord = $state({ ...eventRecordInitial });
	let eventDetails = $state(mapEventRecordToFormDetails({ ...eventRecordInitial }));

	let hostGroups = $state(pageData.hostGroups ?? []);
	const initialHostGroupId =
		eventRecordInitial.host_group_id ?? eventRecordInitial.hostGroupId ?? '';
	let sponsorshipGroupId = $state('');
	let sponsorshipMessage = $state('');
	let sponsorshipWarning = $state('');
	let sponsorshipRetrying = $state(false);
	let activeSponsorshipRequest = $state(pageData.activeSponsorshipRequest ?? null);
	let eventSaving = $state(false);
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

	function currentEventTypeDescription() {
		const match = eventTypeOptions.find((option) => option.value === eventDetails.eventTypeSlug);
		return match?.description ?? '';
	}

	/**
	 * @param {string} nextGroupId
	 * @param {{ skipAutosave?: boolean }} [options]
	 */
	async function handleHostGroupChange(nextGroupId, options = {}) {
		const normalizedId = nextGroupId || '';
		if (normalizedId) {
			sponsorshipWarning = '';
		}
		if (options?.skipAutosave) {
			eventAutosave.clearKeys(['hostGroupId']);
			eventRecord = { ...eventRecord, host_group_id: normalizedId || null };
			eventDetails = { ...eventDetails, hostGroupId: normalizedId };
			return;
		}
		if (String(eventDetails.hostGroupId || '') !== String(normalizedId)) {
			updateEventDetails({ hostGroupId: normalizedId });
		}
		if (normalizedId && activeSponsorshipRequest?.status === 'pending') {
			await fetch('/api/event-sponsorship-requests', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ requestId: activeSponsorshipRequest.id })
			}).catch(() => {});
			activeSponsorshipRequest = null;
		}
	}

	function handleActiveSponsorshipRequestChange(nextReq) {
		activeSponsorshipRequest = nextReq;
		if (nextReq) {
			sponsorshipWarning = '';
		}
		if (nextReq?.status === 'pending') {
			eventAutosave.clearKeys(['hostGroupId']);
			eventRecord = { ...eventRecord, host_group_id: null };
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

	const eventAutosave = createAutosave({
		onSave: async (patch) => {
			const payload = buildEventUpdatePayload(patch);
			await updateVolunteerEvent(eventId, payload);
			const refreshed = await getVolunteerEvent(eventId);
			const freshRecord = refreshed?.data ?? refreshed;
			if (freshRecord && typeof freshRecord === 'object') {
				eventRecord = { ...eventRecord, ...freshRecord };
				const normalized = mapEventRecordToFormDetails(eventRecord);
				eventDetails = normalized;
			}
		},
		successMessage: 'Event details saved',
		errorMessage: 'Unable to save event details.',
		setSaving: (value) => (eventSaving = value)
	});

	function updateEventDetails(patch) {
		eventDetails = { ...eventDetails, ...patch };
		eventAutosave.queue(patch);
	}

	const loadedOpportunities = ensureArray(pageData.opportunities ?? []);
	let opportunities = $state(
		loadedOpportunities.map((op) =>
			mapOpportunityRecordToFormDetails(op, ensureArray(op?.shifts ?? []))
		)
	);
	const opportunityAutosaves = new Map();
	const shiftAutosaves = new Map();

	function getOpportunityAutosave(id) {
		if (!opportunityAutosaves.has(id)) {
			const autosave = createAutosave({
				onSave: async (patch) => {
					const payload = buildOpportunityPayload(patch);
					await updateVolunteerOpportunity(id, payload);
					const [freshOpp, freshShifts] = await Promise.all([
						getVolunteerOpportunity(id),
						listVolunteerShifts({
							query: {
								opportunity_id: `eq.${id}`,
								order: 'starts_at.asc'
							}
						})
					]);
					const rawOpp = freshOpp?.data ?? freshOpp;

					const normalized = mapOpportunityRecordToFormDetails(
						{ id, ...(rawOpp ?? {}) },
						ensureArray(freshShifts?.data ?? freshShifts)
					);
					opportunities = opportunities.map((op) => (op.id === id ? normalized : op));
				},
				successMessage: 'Role saved',
				errorMessage: 'Unable to save role.'
			});
			opportunityAutosaves.set(id, autosave);
		}
		return opportunityAutosaves.get(id);
	}

	function getShiftAutosave(id, opportunityId) {
		if (!shiftAutosaves.has(id)) {
			const autosave = createAutosave({
				onSave: async (patch) => {
					const payload = buildShiftPayload(patch);
					await updateVolunteerShift(id, payload);
					const refreshed = await getVolunteerShift(id);
					const freshRecord = refreshed?.data ?? refreshed;
					const normalized = mapShiftRecordToFormDetails({
						id,
						...(freshRecord ?? {})
					});
					opportunities = opportunities.map((op) => {
						if (op.id !== opportunityId) return op;
						const shifts = op.shifts.map((shift) => (shift.id === id ? normalized : shift));
						return { ...op, shifts };
					});
				},
				successMessage: 'Shift saved',
				errorMessage: 'Unable to save shift.'
			});
			shiftAutosaves.set(id, autosave);
		}
		return shiftAutosaves.get(id);
	}

	async function addOpportunity() {
		try {
			const payload = buildOpportunityPayload(
				{
					title: 'New role',
					opportunityType: opportunityTypeOptions[0]?.value ?? 'coordination',
					requiresApproval: false,
					autoConfirmAttendance: true,
					minVolunteers: '0',
					locationName: eventDetails.locationName,
					locationNotes: eventDetails.locationAddress
				},
				eventId
			);
			const response = await createVolunteerOpportunity(payload);
			const created = response?.data ?? response;
			if (!created || typeof created !== 'object') throw new Error('Unable to create role.');
			const freshShifts = await listVolunteerShifts({
				query: {
					opportunity_id: `eq.${created.id}`,
					order: 'starts_at.asc'
				}
			});
			const normalized = mapOpportunityRecordToFormDetails(
				created,
				ensureArray(freshShifts?.data ?? freshShifts)
			);
			opportunities = [...opportunities, normalized];
			notifySuccess('Role added');
		} catch (err) {
			notifyError(err?.message || 'Unable to add role.');
		}
	}

	async function removeOpportunity(id) {
		try {
			await deleteVolunteerOpportunity(id);
			opportunities = opportunities.filter((op) => op.id !== id);
			customQuestions = customQuestions.map((question) =>
				String(question.opportunityId) === String(id)
					? { ...question, opportunityId: null }
					: question
			);
			opportunityAutosaves.delete(id);
			for (const [shiftId] of shiftAutosaves.entries()) {
				const belongsToRemoved = opportunities.every((op) =>
					op.shifts.every((shift) => shift.id !== shiftId)
				);
				if (belongsToRemoved) shiftAutosaves.delete(shiftId);
			}
			notifySuccess('Role removed');
		} catch (err) {
			notifyError(err?.message || 'Unable to remove role.');
		}
	}

	function updateOpportunity(id, patch) {
		opportunities = opportunities.map((op) => (op.id === id ? { ...op, ...patch } : op));
		getOpportunityAutosave(id).queue(patch);
	}

	async function addShift(opportunityId) {
		try {
			const opportunity = opportunities.find((op) => op.id === opportunityId);
			const defaultStartsAt = opportunity?.shifts?.[0]?.startsAt || eventDetails.eventStart;
			const rawDefaultEndsAt = opportunity?.shifts?.[0]?.endsAt || eventDetails.eventEnd;
			let defaultEndsAt = rawDefaultEndsAt;
			const startMs = defaultStartsAt ? Date.parse(String(defaultStartsAt)) : NaN;
			const endMs = defaultEndsAt ? Date.parse(String(defaultEndsAt)) : NaN;
			if (Number.isFinite(startMs) && (!Number.isFinite(endMs) || endMs <= startMs)) {
				defaultEndsAt = new Date(startMs + 60 * 60 * 1000).toISOString().slice(0, 16);
			}
			const payload = buildShiftPayload(
				{
					startsAt: defaultStartsAt,
					endsAt: defaultEndsAt,
					timezone: opportunity?.shifts?.[0]?.timezone || eventDetails.timezone,
					locationName: opportunity?.locationName || eventDetails.locationName,
					locationAddress: opportunity?.locationNotes || eventDetails.locationAddress,
					notes: ''
				},
				opportunityId
			);
			const response = await createVolunteerShift(payload);
			const created = response?.data ?? response;
			if (!created || typeof created !== 'object') throw new Error('Unable to create shift.');
			const normalized = mapShiftRecordToFormDetails(created);
			opportunities = opportunities.map((op) =>
				op.id === opportunityId ? { ...op, shifts: [...op.shifts, normalized] } : op
			);
			notifySuccess('Shift added');
		} catch (err) {
			notifyError(err?.message || 'Unable to add shift.');
		}
	}

	async function removeShift(opportunityId, shiftId) {
		try {
			await deleteVolunteerShift(shiftId);
			opportunities = opportunities.map((op) =>
				op.id === opportunityId
					? { ...op, shifts: op.shifts.filter((shift) => shift.id !== shiftId) }
					: op
			);
			shiftAutosaves.delete(shiftId);
			notifySuccess('Shift removed');
		} catch (err) {
			notifyError(err?.message || 'Unable to remove shift.');
		}
	}

	function updateShift(opportunityId, shiftId, patch) {
		/** @type {any} */
		let nextShiftRecord = null;
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			const shifts = op.shifts.map((shift) =>
				shift.id === shiftId ? ((nextShiftRecord = { ...shift, ...patch }), nextShiftRecord) : shift
			);
			return { ...op, shifts };
		});

		/** @type {Record<string, any>} */
		const queuePatch = { ...patch };
		if (nextShiftRecord && ('startsAt' in patch || 'endsAt' in patch)) {
			const startMs = nextShiftRecord.startsAt ? Date.parse(String(nextShiftRecord.startsAt)) : NaN;
			const endMs = nextShiftRecord.endsAt ? Date.parse(String(nextShiftRecord.endsAt)) : NaN;
			if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
				queuePatch.startsAt = nextShiftRecord.startsAt;
				queuePatch.endsAt = nextShiftRecord.endsAt;
			} else {
				delete queuePatch.startsAt;
				delete queuePatch.endsAt;
			}
		}

		if (Object.keys(queuePatch).length > 0) {
			getShiftAutosave(shiftId, opportunityId).queue(queuePatch);
		}
	}

	const loadedQuestions = ensureArray(pageData.customQuestions ?? []);
	let customQuestions = $state(
		loadedQuestions.map((question) => mapQuestionRecordToFormDetails(question))
	);
	const questionAutosaves = new Map();

	function getQuestionAutosave(id) {
		if (!questionAutosaves.has(id)) {
			const autosave = createAutosave({
				onSave: async (patch) => {
					const payload = buildQuestionPayload(patch);
					await updateVolunteerCustomQuestion(id, payload);
					const refreshed = await getVolunteerCustomQuestion(id);
					const freshRecord = refreshed?.data ?? refreshed;
					const normalized = mapQuestionRecordToFormDetails({
						id,
						...(freshRecord ?? {})
					});
					customQuestions = customQuestions.map((question) =>
						question.id === id ? normalized : question
					);
				},
				successMessage: 'Question saved',
				errorMessage: 'Unable to save question.'
			});
			questionAutosaves.set(id, autosave);
		}
		return questionAutosaves.get(id);
	}

	function generateQuestionKey(label, index) {
		const base = slugify(label || `question-${index + 1}`);
		return base || `question-${crypto.randomUUID().slice(0, 8)}`;
	}

	async function addQuestion() {
		try {
			const position = customQuestions.length;
			const label = 'New question';
			const payload = buildQuestionPayload(
				{
					label,
					fieldType: 'text',
					isRequired: false,
					helpText: '',
					fieldKey: generateQuestionKey(label, position),
					position
				},
				eventId
			);
			const response = await createVolunteerCustomQuestion(payload);
			const created = response?.data ?? response;
			if (!created || typeof created !== 'object') throw new Error('Unable to add question.');
			const normalized = mapQuestionRecordToFormDetails(created);
			customQuestions = [...customQuestions, normalized];
			notifySuccess('Question added');
		} catch (err) {
			notifyError(err?.message || 'Unable to add question.');
		}
	}

	async function removeQuestion(id) {
		try {
			await deleteVolunteerCustomQuestion(id);
			customQuestions = customQuestions.filter((question) => question.id !== id);
			questionAutosaves.delete(id);
			notifySuccess('Question removed');
		} catch (err) {
			notifyError(err?.message || 'Unable to remove question.');
		}
	}

	function updateQuestion(id, patch) {
		customQuestions = customQuestions.map((question) =>
			question.id === id ? { ...question, ...patch } : question
		);
		getQuestionAutosave(id).queue(patch);
	}

	const loadedEmails = ensureArray(pageData.eventEmails ?? []);
	let eventEmails = $state(loadedEmails.map((email) => mapEmailRecordToFormDetails(email)));
	const emailAutosaves = new Map();

	function getEmailAutosave(id) {
		if (!emailAutosaves.has(id)) {
			const autosave = createAutosave({
				onSave: async (patch) => {
					const payload = buildEmailPayload(patch);
					await updateVolunteerEventEmail(id, payload);
					const refreshed = await getVolunteerEventEmail(id);
					const freshRecord = refreshed?.data ?? refreshed;
					const normalized = mapEmailRecordToFormDetails({
						id,
						...(freshRecord ?? {})
					});
					eventEmails = eventEmails.map((email) => (email.id === id ? normalized : email));
				},
				successMessage: 'Email saved',
				errorMessage: 'Unable to save email.'
			});
			emailAutosaves.set(id, autosave);
		}
		return emailAutosaves.get(id);
	}

	async function addEmail() {
		try {
			const payload = buildEmailPayload(
				{
					emailType: 'reminder',
					sendOffsetMinutes: 720,
					subject: '',
					body: '',
					requireConfirmation: false,
					surveyUrl: ''
				},
				eventId
			);
			const response = await createVolunteerEventEmail(payload);
			const created = response?.data ?? response;
			if (!created || typeof created !== 'object') throw new Error('Unable to add email.');
			const normalized = mapEmailRecordToFormDetails(created);
			eventEmails = [...eventEmails, normalized];
			notifySuccess('Email added');
		} catch (err) {
			notifyError(err?.message || 'Unable to add email.');
		}
	}

	async function removeEmail(id) {
		try {
			await deleteVolunteerEventEmail(id);
			eventEmails = eventEmails.filter((email) => email.id !== id);
			emailAutosaves.delete(id);
			notifySuccess('Email removed');
		} catch (err) {
			notifyError(err?.message || 'Unable to remove email.');
		}
	}

	function updateEmail(id, patch) {
		eventEmails = eventEmails.map((email) => (email.id === id ? { ...email, ...patch } : email));
		getEmailAutosave(id).queue(patch);
	}

	onDestroy(() => {
		eventAutosave.cancel();
		for (const entry of opportunityAutosaves.values()) entry.cancel();
		for (const entry of shiftAutosaves.values()) entry.cancel();
		for (const entry of questionAutosaves.values()) entry.cancel();
		for (const entry of emailAutosaves.values()) entry.cancel();
	});

	async function flushAllAutosaves() {
		const results = await Promise.all([
			eventAutosave.flush(),
			...Array.from(opportunityAutosaves.values(), (entry) => entry.flush()),
			...Array.from(shiftAutosaves.values(), (entry) => entry.flush()),
			...Array.from(questionAutosaves.values(), (entry) => entry.flush()),
			...Array.from(emailAutosaves.values(), (entry) => entry.flush())
		]);
		return results.some(Boolean);
	}

	async function handleSaveChanges() {
		const isDraftStatus = !eventDetails.status || eventDetails.status === 'draft';
		saveIntent = isDraftStatus ? 'draft' : 'save';
		if (!isDraftStatus) {
			if (!eventDetails.title?.trim()) {
				notifyError('Event title is required.');
				return;
			}
			if (!eventDetails.eventStart) {
				notifyError('Event start is required.');
				return;
			}
		}
		try {
			const flushedAny = await flushAllAutosaves();
			if (!flushedAny && activeSaveCount === 0) {
				notifySuccess(isDraftStatus ? 'Draft saved' : 'Event changes saved');
			}
		} catch {
			// individual autosave handlers report errors via toast
		}
	}

	async function handleSaveDraft() {
		return handleSaveChanges();
	}

	async function handlePublish() {
		saveIntent = 'publish';
		if (!eventDetails.title?.trim()) {
			notifyError('Event title is required.');
			return;
		}
		if (!eventDetails.eventStart) {
			notifyError('Event start is required.');
			return;
		}
		try {
			const statusChanged = eventDetails.status !== 'published';
			if (statusChanged) {
				updateEventDetails({ status: 'published' });
			}
			await flushAllAutosaves();
			if (!statusChanged) {
				notifySuccess('Event changes saved');
			}
		} catch {
			// individual autosave handlers report errors via toast
		}
	}

	/** @param {KeyboardEvent} event */
	function handleKeydown(event) {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
			event.preventDefault();
			void handleSaveChanges();
		}
	}

	const rolesAddOpportunityWrapper = () => {
		addOpportunity();
	};
	function rolesRemoveOpportunityWrapper(...args) {
		const id = args?.[0];
		if (id === undefined) return;
		removeOpportunity(id);
	}
	function rolesUpdateOpportunityWrapper(...args) {
		const [id, patch] = args;

		if (id === undefined || !patch) return;
		updateOpportunity(id, patch);
	}
	function rolesAddShiftWrapper(...args) {
		const id = args?.[0];
		if (id === undefined) return;
		addShift(id);
	}
	function rolesRemoveShiftWrapper(...args) {
		const [opportunityId, shiftId] = args;

		if (opportunityId === undefined || shiftId === undefined) return;
		removeShift(opportunityId, shiftId);
	}
	function rolesUpdateShiftWrapper(...args) {
		const [opportunityId, shiftId, patch] = args;

		if (opportunityId === undefined || shiftId === undefined || !patch) return;
		updateShift(opportunityId, shiftId, patch);
	}

	const commAddQuestionWrapper = () => {
		addQuestion();
	};
	function commRemoveQuestionWrapper(...args) {
		const id = args?.[0];
		if (id === undefined) return;
		removeQuestion(id);
	}
	function commUpdateQuestionWrapper(...args) {
		const [id, patch] = args;

		if (id === undefined || !patch) return;
		updateQuestion(id, patch);
	}
	const commAddEmailWrapper = () => {
		addEmail();
	};
	function commRemoveEmailWrapper(...args) {
		const id = args?.[0];
		if (id === undefined) return;
		removeEmail(id);
	}
	function commUpdateEmailWrapper(...args) {
		const [id, patch] = args;
		if (id === undefined || !patch) return;
		updateEmail(id, patch);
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
			<div class="space-y-1">
				<h1 class="!text-left text-2xl font-bold tracking-tight sm:text-3xl">
					Edit volunteer event
				</h1>
				<p class="text-surface-600-400 text-sm">
					Updates save automatically. Use Manage Event for live volunteer broadcasts and host
					alerts.
				</p>
			</div>
			{#if eventDetails.slug}
				<a
					href={`/volunteer/${encodeURIComponent(eventDetails.slug)}/manage`}
					class="btn preset-tonal-tertiary flex min-h-11 shrink-0 items-center gap-2"
				>
					<IconClipboardList class="h-4 w-4" />
					<span>Manage event</span>
				</a>
			{/if}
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
		saving={eventSaving || activeSaveCount > 0}
		{saveIntent}
		onEventDetailsChange={updateEventDetails}
		onHostGroupChange={handleHostGroupChange}
		onSponsorshipChange={handleSponsorshipChange}
		onActiveSponsorshipRequestChange={handleActiveSponsorshipRequestChange}
		onRetrySponsorship={retrySponsorshipRequest}
		onGroupClaimed={handleGroupClaimed}
		onAddOpportunity={rolesAddOpportunityWrapper}
		onRemoveOpportunity={rolesRemoveOpportunityWrapper}
		onUpdateOpportunity={rolesUpdateOpportunityWrapper}
		onAddShift={rolesAddShiftWrapper}
		onRemoveShift={rolesRemoveShiftWrapper}
		onUpdateShift={rolesUpdateShiftWrapper}
		onAddQuestion={commAddQuestionWrapper}
		onRemoveQuestion={commRemoveQuestionWrapper}
		onUpdateQuestion={commUpdateQuestionWrapper}
		onAddEmail={commAddEmailWrapper}
		onRemoveEmail={commRemoveEmailWrapper}
		onUpdateEmail={commUpdateEmailWrapper}
		onSubmit={handlePublish}
		onSaveDraft={handleSaveDraft}
		onSaveChanges={handleSaveChanges}
	/>
</div>
