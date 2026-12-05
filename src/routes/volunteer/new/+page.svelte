<script>
	import { onMount } from 'svelte';
	import { slide } from 'svelte/transition';
	import { goto, beforeNavigate } from '$app/navigation';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import {
		createVolunteerEvent,
		listVolunteerEvents,
		listVolunteerOpportunities,
		listVolunteerShifts,
		listVolunteerCustomQuestions,
		listVolunteerEventEmails,
		saveVolunteerEventGraph
	} from '#lib/services/volunteers';
	import { createPersistedSnapshot } from '#lib/volunteer/reconcile';
	import { buildVolunteerCommunicationsContextSnapshot } from '#lib/volunteer/communications-ai';
	import { VOLUNTEER_MERGE_TAGS } from '#lib/volunteer/merge-tags';
	import {
		buildShiftPayload,
		ensureArray,
		ensureDefaultEmail,
		mapEmailRecordToFormDetails,
		mapEventRecordToFormDetails,
		mapOpportunityRecordToFormDetails,
		mapQuestionRecordToFormDetails
	} from '#lib/components/volunteer/form-utils';
	import {
		isCompleteModernCivilDateTime,
		rebaseVolunteerScheduleByStartDelta,
		toZonedIso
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
		mergeVolunteerAiDraft,
		sanitizeVolunteerEventTypeSlug,
		sanitizeVolunteerOpportunityType
	} from '#lib/components/volunteer/ai-draft';
	import VolunteerEventForm from '#lib/components/volunteer/VolunteerEventForm.svelte';
	import { HOST_GROUP_STATUS, getHostGroupStatus } from '#lib/groups/hostGroupDirectory';
	import { stashSponsorshipRecoveryHandoff } from '#lib/groups/sponsorshipHandoff';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import {
		verifyAppliedFingerprint,
		verifyBaseFingerprint,
		volunteerDraftFingerprint
	} from '#lib/ai/assistantHelpers.js';

	const { data } = $props();

	const optionFieldTypes = new Set(['select', 'multiselect', 'checkbox']);
	const emailMergeTags = VOLUNTEER_MERGE_TAGS.map((tag) => tag.token);
	const assistantContext = getAssistantContext();

	function chunk(values, size) {
		if (!Array.isArray(values) || !values.length || size <= 0) return [];
		const result = [];
		for (let i = 0; i < values.length; i += size) {
			result.push(values.slice(i, i + size));
		}
		return result;
	}

	function getInitialEventTypeSlug() {
		const initialTypes = data?.eventTypes ?? [];
		return initialTypes[0]?.slug ?? 'ride';
	}
	const pageData = $derived(data ?? {});
	/** @type {string[]} */
	let claimedGroupIds = $state([]);
	const hostGroups = $derived.by(() => {
		const baseGroups = pageData.hostGroups ?? [];
		if (!claimedGroupIds.length) return baseGroups;
		const claimedSet = new Set(claimedGroupIds.map(String));
		return baseGroups.map((group) =>
			claimedSet.has(String(group.id))
				? { ...group, status: HOST_GROUP_STATUS.MANAGED, isClaimed: true, canManage: true }
				: group
		);
	});
	const ownerGroupIds = $derived.by(() => {
		const baseOwnerIds = (pageData.ownerGroupIds ?? []).map(String);
		if (!claimedGroupIds.length) return baseOwnerIds;
		return Array.from(new Set([...baseOwnerIds, ...claimedGroupIds.map(String)]));
	});
	const eventTypes = $derived(pageData.eventTypes ?? []);

	const eventTypeOptions = $derived(
		eventTypes.map((item) => ({
			value: item.slug,
			label: item.event_type,
			description: item.description
		}))
	);

	const initialTimezone = FALLBACK_TIMEZONES[0];
	const currentUser = $derived(pageData.currentUser ?? null);

	function sanitizeEventTypeSlug(value) {
		return sanitizeVolunteerEventTypeSlug(value, eventTypeOptions);
	}

	function sanitizeOpportunityType(value) {
		return sanitizeVolunteerOpportunityType(value, opportunityTypeOptions);
	}

	let baseTimezones = $state(FALLBACK_TIMEZONES);
	let timezoneManuallySelected = $state(false);
	let lastValidEventStart = $state('');
	let hostGroupTouched = $state(false);
	let eventDetails = $state({
		title: '',
		slug: '',
		summary: '',
		description: '',
		eventTypeSlug: getInitialEventTypeSlug(),
		hostGroupId: '',
		status: 'draft',
		maxVolunteers: '',
		requireSignupApproval: false,
		waitlistEnabled: true,
		eventStart: '',
		eventEnd: '',
		timezone: initialTimezone,
		locationName: '',
		locationAddress: '',
		latitude: '',
		longitude: '',
		contactEmail: '',
		contactPhone: '',
		registerNotifications: true,
		cancelNotifications: true
	});
	const timezoneOptions = $derived(
		eventDetails.timezone && !baseTimezones.includes(eventDetails.timezone)
			? [eventDetails.timezone, ...baseTimezones]
			: baseTimezones
	);

	let lastEventDefaults = $state({
		timezone: initialTimezone,
		locationName: '',
		locationAddress: ''
	});

	let sponsorshipGroupId = $state('');
	let sponsorshipMessage = $state('');
	let sponsorshipWarning = $state('');
	let sponsorshipRetrying = $state(false);
	let createdEventIdForRetry = $state('');
	let createdEventSlugForRetry = $state('');
	let slugUpdateToken = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let slugDebounce;
	let cloneSearchOpen = $state(false);
	let cloneSearchQuery = $state('');
	let cloneSearchResults = $state([]);
	let cloneSearchLoading = $state(false);
	let cloneSearchError = $state('');
	let cloneApplyError = $state('');
	let cloneSuccess = $state('');
	let cloneApplying = $state(false);
	let cloneSearchToken = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let cloneSearchDebounce;

	/** @type {any[]} */
	let opportunities = $state([]);
	/** @type {any[]} */
	let customQuestions = $state([]);
	/** @type {any[]} */
	let eventEmails = $state([
		createDraftEmailTemplate({
			id: 'initial-default-reminder',
			emailType: 'reminder',
			sendOffsetMinutes: 2160,
			subject: 'Reminder: {{event_title}} starts soon',
			body: "We're excited to see you at {{event_title}}!\n\n{{event_details_block}}\n\n{{shift_details_block}}\n\n{{volunteer_portal_block}}"
		})
	]);

	let capacityOpen = $state(false);
	let rolesOpen = $state(false);
	let questionsOpen = $state(false);
	let remindersOpen = $state(false);
	let isDirty = $state(false);

	/** @type {HTMLButtonElement | null} */
	let volunteerMuseBtnEl = $state(null);
	/** @type {{ eventDetails: any, opportunities: any[], customQuestions: any[], eventEmails: any[], isDirty: boolean } | null} */
	let aiAppliedSnapshot = $state(null);
	let aiAppliedFingerprint = $state('');
	let aiUndoConflictMessage = $state('');

	let saveError = $state('');
	let saveSuccess = $state('');
	let saving = $state(false);
	let navigatingAfterSave = $state(false);
	let saveIntent = $state('publish');
	/** @type {Record<string, any> | null} */
	let pendingCreatedEvent = $state(null);
	let pendingPersistedSnapshot = $state(createPersistedSnapshot());
	let sponsorshipSentForEventId = $state('');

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

	async function applyVolunteerAiProposal(proposal) {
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

		if (slugDebounce) {
			clearTimeout(slugDebounce);
			slugDebounce = undefined;
		}
		slugUpdateToken += 1;

		const previous = {
			eventDetails: JSON.parse(JSON.stringify(eventDetails)),
			opportunities: JSON.parse(JSON.stringify(opportunities)),
			customQuestions: JSON.parse(JSON.stringify(customQuestions)),
			eventEmails: JSON.parse(JSON.stringify(eventEmails)),
			isDirty
		};

		const merged = mergeVolunteerAiDraft({
			draft: proposal.draft,
			mode: 'create',
			eventDetails,
			opportunities,
			customQuestions,
			eventEmails,
			eventTypeOptions,
			opportunityTypeOptions
		});

		if (merged.eventPatch) {
			let resolvedSlug = eventDetails.slug;
			if (merged.slugSource) {
				const rawSlugBase = slugify(
					merged.slugSource.preferred || merged.slugSource.fallback || ''
				);
				resolvedSlug = rawSlugBase ? await ensureUniqueEventSlug(rawSlugBase) : '';
			}
			mergeEventDetails(
				{ ...merged.eventPatch, slug: resolvedSlug },
				{ slugSource: null, skipShiftTimePropagation: true }
			);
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
		isDirty = true;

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
		if (slugDebounce) {
			clearTimeout(slugDebounce);
			slugDebounce = undefined;
		}
		slugUpdateToken += 1;
		eventDetails = JSON.parse(JSON.stringify(aiAppliedSnapshot.eventDetails));
		opportunities = JSON.parse(JSON.stringify(aiAppliedSnapshot.opportunities));
		customQuestions = JSON.parse(JSON.stringify(aiAppliedSnapshot.customQuestions));
		eventEmails = JSON.parse(JSON.stringify(aiAppliedSnapshot.eventEmails));
		isDirty = aiAppliedSnapshot.isDirty;
		lastValidEventStart = isCompleteModernCivilDateTime(eventDetails.eventStart)
			? eventDetails.eventStart
			: '';
		timezoneManuallySelected = false;
		lastEventDefaults = {
			timezone: eventDetails.timezone,
			locationName: eventDetails.locationName,
			locationAddress: eventDetails.locationAddress
		};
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

	function mergeEventDetails(patch, options = {}) {
		const normalizedPatch = { ...patch };
		if ('eventTypeSlug' in normalizedPatch) {
			normalizedPatch.eventTypeSlug = sanitizeEventTypeSlug(normalizedPatch.eventTypeSlug);
		}
		if ('registerNotifications' in normalizedPatch) {
			normalizedPatch.registerNotifications = !!normalizedPatch.registerNotifications;
		}
		if ('cancelNotifications' in normalizedPatch) {
			normalizedPatch.cancelNotifications = !!normalizedPatch.cancelNotifications;
		}
		const prevDefaults = { ...lastEventDefaults };
		const prevEventDetails = eventDetails;
		const next = { ...eventDetails, ...normalizedPatch };
		eventDetails = next;
		if (options.markDirty !== false) {
			isDirty = true;
		}
		lastEventDefaults = {
			timezone: next.timezone,
			locationName: next.locationName,
			locationAddress: next.locationAddress
		};

		if (
			'timezone' in normalizedPatch ||
			'locationName' in normalizedPatch ||
			'locationAddress' in normalizedPatch
		) {
			propagateShiftDefaults(prevDefaults);
		}

		if (
			!options.skipShiftTimePropagation &&
			('eventStart' in normalizedPatch || 'eventEnd' in normalizedPatch)
		) {
			const explicitEventEndChanged =
				'eventEnd' in normalizedPatch &&
				String(normalizedPatch.eventEnd ?? '') !== String(prevEventDetails.eventEnd ?? '');
			propagateShiftTimes(prevEventDetails, next, explicitEventEndChanged);
		}

		if (options.slugSource === null) return;
		if (options.slugSource) {
			const preferred =
				typeof options.slugSource === 'string'
					? options.slugSource
					: (options.slugSource.preferred ?? options.slugSource.slug ?? options.slugSource.title);
			const fallback =
				typeof options.slugSource === 'object'
					? (options.slugSource.fallback ?? options.slugSource.title ?? next.title)
					: next.title;
			scheduleSlugRefresh(preferred, fallback);
			return;
		}
		if ('title' in normalizedPatch) {
			scheduleSlugRefresh(next.title);
		}
	}

	function updateEventDetails(patch, options) {
		mergeEventDetails(patch, options);
	}

	function handleHostGroupChange(nextGroupId) {
		hostGroupTouched = true;
		if (nextGroupId) {
			sponsorshipWarning = '';
		}
		updateEventDetails({ hostGroupId: nextGroupId || '' });
	}

	function handleSponsorshipChange({ groupId = '', message = '' } = {}) {
		hostGroupTouched = true;
		sponsorshipGroupId = groupId || '';
		sponsorshipMessage = message || '';
		if (!sponsorshipGroupId) {
			sponsorshipWarning = '';
		}
		isDirty = true;
	}

	async function retrySponsorshipRequest() {
		if (!createdEventIdForRetry || !sponsorshipGroupId || sponsorshipRetrying) return;
		sponsorshipRetrying = true;
		saveError = '';
		try {
			const response = await fetch('/api/event-sponsorship-requests', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					eventType: 'volunteer',
					eventId: createdEventIdForRetry,
					groupId: sponsorshipGroupId,
					message: sponsorshipMessage
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(result?.error || 'Unable to send sponsorship request right now.');
			}
			sponsorshipSentForEventId = String(createdEventIdForRetry);
			sponsorshipGroupId = '';
			sponsorshipMessage = '';
			sponsorshipWarning = '';
			saveSuccess = 'Sponsorship request sent.';
			if (createdEventSlugForRetry) {
				const destination =
					eventDetails.status === 'published'
						? `/volunteer/${encodeURIComponent(createdEventSlugForRetry)}`
						: `/volunteer/${encodeURIComponent(createdEventSlugForRetry)}/edit`;
				await goto(destination, { replaceState: true }).catch(() => {});
			}
		} catch (error) {
			sponsorshipWarning = error?.message || 'Unable to send sponsorship request right now.';
		} finally {
			sponsorshipRetrying = false;
		}
	}

	function handleGroupClaimed(claimedGroup) {
		if (!claimedGroup?.id) return;
		const claimedId = String(claimedGroup.id);
		if (!claimedGroupIds.includes(claimedId)) {
			claimedGroupIds = [...claimedGroupIds, claimedId];
		}
	}

	function currentEventType() {
		return (
			eventTypeOptions.find((option) => option.value === eventDetails.eventTypeSlug) ??
			eventTypeOptions[0]
		);
	}

	function createOpportunity(partial = {}) {
		return createDraftOpportunity(eventDetails, opportunityTypeOptions, partial);
	}

	function createShift(partial = {}) {
		return createDraftShift(eventDetails, partial);
	}

	function propagateShiftDefaults(prevDefaults = {}) {
		const currentDefaults = {
			timezone: eventDetails.timezone,
			locationName: eventDetails.locationName,
			locationAddress: eventDetails.locationAddress
		};

		let hasChanges = false;
		const nextOpportunities = opportunities.map((opportunity) => {
			let shiftsChanged = false;
			const nextShifts = opportunity.shifts.map((shift) => {
				const updated = { ...shift };
				if (
					currentDefaults.timezone &&
					(!shift.timezone || shift.timezone === prevDefaults.timezone)
				) {
					updated.timezone = currentDefaults.timezone;
				}
				if (
					currentDefaults.locationName &&
					(!shift.locationName || shift.locationName === prevDefaults.locationName)
				) {
					updated.locationName = currentDefaults.locationName;
				}
				if (
					currentDefaults.locationAddress &&
					(!shift.locationAddress || shift.locationAddress === prevDefaults.locationAddress)
				) {
					updated.locationAddress = currentDefaults.locationAddress;
				}

				if (
					updated.timezone !== shift.timezone ||
					updated.locationName !== shift.locationName ||
					updated.locationAddress !== shift.locationAddress
				) {
					shiftsChanged = true;
					return updated;
				}
				return shift;
			});

			if (shiftsChanged) {
				hasChanges = true;
				return { ...opportunity, shifts: nextShifts };
			}
			return opportunity;
		});

		if (hasChanges) {
			opportunities = nextOpportunities;
		}
	}

	function propagateShiftTimes(previous = {}, next = {}, explicitEventEndChanged = false) {
		const rebased = rebaseVolunteerScheduleByStartDelta({
			prevEventStart: lastValidEventStart || previous.eventStart || '',
			prevEventEnd: previous.eventEnd || '',
			nextEventStart: next.eventStart || '',
			nextEventEnd: next.eventEnd || '',
			explicitEventEndChanged,
			timezone: next.timezone || 'UTC',
			opportunities
		});
		lastValidEventStart = rebased.nextAnchorStart;
		if (rebased.eventEnd !== (eventDetails.eventEnd || '')) {
			eventDetails = { ...eventDetails, eventEnd: rebased.eventEnd };
		}
		if (rebased.opportunities !== opportunities) {
			opportunities = rebased.opportunities;
		}
	}

	async function checkSlugExists(slug) {
		if (typeof window === 'undefined') return false;
		try {
			const excludeParam = pendingCreatedEvent?.id
				? `&id=neq.${encodeURIComponent(String(pendingCreatedEvent.id))}`
				: '';
			const res = await fetch(
				`/api/v1/volunteer-events?select=id&slug=eq.${encodeURIComponent(slug)}${excludeParam}&limit=1`
			);
			if (!res.ok) return false;
			const payload = await res.json().catch(() => ({}));
			const rows = Array.isArray(payload?.data)
				? payload.data
				: payload?.data
					? [payload.data]
					: [];
			return rows.length > 0;
		} catch (error) {
			console.error('Unable to verify event slug uniqueness', error);
			return false;
		}
	}

	async function ensureUniqueEventSlug(base) {
		if (!base) return '';
		let candidate = base;
		let attempt = 2;
		while (await checkSlugExists(candidate)) {
			candidate = `${base}-${attempt++}`;
		}
		return candidate;
	}

	function assignSlug(nextSlug) {
		if (eventDetails.slug === nextSlug) return;
		const next = { ...eventDetails, slug: nextSlug };
		eventDetails = next;
		lastEventDefaults = {
			timezone: next.timezone,
			locationName: next.locationName,
			locationAddress: next.locationAddress
		};
	}

	function scheduleSlugRefresh(preferredSource, fallbackSource = '') {
		const baseSource = preferredSource || fallbackSource || '';
		if (!baseSource.trim()) {
			assignSlug('');
			return;
		}
		if (slugDebounce) clearTimeout(slugDebounce);
		slugDebounce = setTimeout(async () => {
			const base = slugify(baseSource);
			if (!base) {
				assignSlug('');
				return;
			}
			const token = ++slugUpdateToken;
			try {
				const unique = await ensureUniqueEventSlug(base);
				if (slugUpdateToken === token) {
					assignSlug(unique);
				}
			} catch (error) {
				console.error('Failed to generate unique slug', error);
			}
		}, 180);
	}

	const cloneDateFormatter = new Intl.DateTimeFormat(undefined, {
		dateStyle: 'medium',
		timeStyle: 'short'
	});
	function formatCloneEventDate(event) {
		const value = event?.event_start ?? event?.eventStart ?? '';
		if (!value) return 'Date to be announced';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Date to be announced';
		return cloneDateFormatter.format(date);
	}

	async function searchCloneEvents(termOverride) {
		const term = (termOverride ?? cloneSearchQuery ?? '').trim();
		cloneSearchError = '';
		cloneSuccess = '';
		cloneApplyError = '';
		if (!term) {
			cloneSearchToken += 1;
			cloneSearchLoading = false;
			cloneSearchResults = [];
			return;
		}
		if (term.length < 2) {
			cloneSearchToken += 1;
			cloneSearchLoading = false;
			cloneSearchError = 'Type at least two characters to search events.';
			cloneSearchResults = [];
			return;
		}

		const requestToken = ++cloneSearchToken;
		cloneSearchLoading = true;
		try {
			const response = await listVolunteerEvents({
				fetch,
				query: {
					or: `title.ilike.%${term}%,summary.ilike.%${term}%`,
					order: 'event_start.desc',
					limit: 15
				}
			});
			if (requestToken !== cloneSearchToken) return;
			const rows = ensureArray(response?.data ?? response);
			cloneSearchResults = rows;
			if (!rows.length) {
				cloneSearchError = 'No matching events found.';
			}
		} catch (error) {
			if (requestToken !== cloneSearchToken) return;
			console.error('Unable to search volunteer events to clone', error);
			cloneSearchError = error?.message || 'Unable to search events right now.';
			cloneSearchResults = [];
		} finally {
			if (requestToken === cloneSearchToken) {
				cloneSearchLoading = false;
			}
		}
	}

	function handleCloneSearchInput(event) {
		const nextQuery = event.currentTarget.value;
		cloneSearchQuery = nextQuery;
		if (cloneSearchDebounce) {
			clearTimeout(cloneSearchDebounce);
			cloneSearchDebounce = undefined;
		}
		const trimmed = nextQuery.trim();
		if (!trimmed) {
			cloneSearchToken += 1;
			cloneSearchLoading = false;
			cloneSearchError = '';
			cloneSearchResults = [];
			return;
		}
		cloneSearchDebounce = setTimeout(() => {
			cloneSearchDebounce = undefined;
			void searchCloneEvents(nextQuery);
		}, 220);
	}

	async function fetchCloneBundle(identifier) {
		if (!identifier) throw new Error('Select an event to clone.');

		const searchParams = { single: 'true' };
		let eventResponse = null;
		try {
			eventResponse = await listVolunteerEvents({
				fetch,
				query: { ...searchParams, slug: `eq.${identifier}` }
			});
		} catch (error) {
			console.warn('Unable to fetch event by slug for cloning', error);
		}

		let eventRecord = eventResponse?.data ?? eventResponse ?? null;
		if (!eventRecord?.id) {
			const fallbackResponse = await listVolunteerEvents({
				fetch,
				query: { ...searchParams, id: `eq.${identifier}` }
			});
			eventRecord = fallbackResponse?.data ?? fallbackResponse ?? null;
		}

		if (!eventRecord?.id) {
			throw new Error('Volunteer event not found.');
		}

		const eventId = eventRecord.id;

		const [opportunityResponse, questionResponse, emailResponse] = await Promise.all([
			listVolunteerOpportunities({
				fetch,
				query: { event_id: `eq.${eventId}`, order: 'title.asc' }
			}).catch(() => ({ data: [] })),
			listVolunteerCustomQuestions({
				fetch,
				query: { event_id: `eq.${eventId}`, order: 'position.asc' }
			}).catch(() => ({ data: [] })),
			listVolunteerEventEmails({
				fetch,
				query: { event_id: `eq.${eventId}`, order: 'send_offset_minutes.asc' }
			}).catch(() => ({ data: [] }))
		]);

		const opportunityRows = ensureArray(opportunityResponse?.data ?? opportunityResponse);
		const opportunityIds = opportunityRows
			.map((row) => row?.id)
			.filter((value) => value !== null && value !== undefined);

		let shiftRows = [];
		if (opportunityIds.length) {
			const batches = chunk(opportunityIds, 20);
			const shiftResponses = await Promise.all(
				batches.map((batch) =>
					listVolunteerShifts({
						fetch,
						query: {
							opportunity_id: `in.(${batch.join(',')})`,
							order: 'starts_at.asc'
						}
					}).catch(() => ({ data: [] }))
				)
			);
			shiftRows = shiftResponses.flatMap((response) => ensureArray(response?.data ?? response));
		}

		const shiftsByOpportunity = new Map();
		for (const shift of shiftRows) {
			const shiftId = shift?.opportunity_id ?? shift?.opportunityId;
			if (shiftId === null || shiftId === undefined) continue;
			const list = shiftsByOpportunity.get(shiftId) ?? [];
			list.push(shift);
			shiftsByOpportunity.set(shiftId, list);
		}

		const loadedOpportunities = opportunityRows.map((opportunity) => ({
			...opportunity,
			shifts: shiftsByOpportunity.get(opportunity.id) ?? []
		}));

		const loadedQuestions = ensureArray(questionResponse?.data ?? questionResponse);
		const loadedEmails = ensureArray(emailResponse?.data ?? emailResponse);

		return {
			event: eventRecord,
			opportunities: loadedOpportunities,
			customQuestions: loadedQuestions,
			eventEmails: loadedEmails
		};
	}

	function mapClonedOpportunities(items, fallbackTimezone = '') {
		return ensureArray(items).map((opportunity) => {
			const mapped = mapOpportunityRecordToFormDetails(
				opportunity,
				ensureArray(opportunity?.shifts ?? []),
				fallbackTimezone
			);
			const id = crypto.randomUUID();
			const remappedShifts = mapped.shifts.map((shift) => ({
				...shift,
				id: crypto.randomUUID()
			}));
			return {
				...mapped,
				opportunityType: sanitizeOpportunityType(mapped.opportunityType),
				id,
				shifts: remappedShifts
			};
		});
	}

	function applyClonedBundle(bundle) {
		if (!bundle?.event?.id) throw new Error('Invalid volunteer event to clone.');

		const mappedEvent = mapEventRecordToFormDetails(bundle.event);
		const clonedGroupId = mappedEvent.hostGroupId || '';
		const clonedGroup = clonedGroupId
			? hostGroups.find((group) => String(group.id) === String(clonedGroupId))
			: null;
		const clonedStatus = clonedGroup ? getHostGroupStatus(clonedGroup) : null;

		const safeHostGroupId =
			clonedGroup && clonedStatus === HOST_GROUP_STATUS.MANAGED ? String(clonedGroup.id) : '';
		hostGroupTouched = true;
		sponsorshipGroupId =
			clonedGroup && clonedStatus === HOST_GROUP_STATUS.EXTERNAL ? String(clonedGroup.id) : '';
		sponsorshipMessage = '';
		timezoneManuallySelected = false;

		const detailPatch = {
			...mappedEvent,
			hostGroupId: safeHostGroupId,
			status: 'draft',
			slug: '',
			registerNotifications:
				bundle.event.register_notifications ??
				bundle.event.registerNotifications ??
				eventDetails.registerNotifications,
			cancelNotifications:
				bundle.event.cancel_notifications ??
				bundle.event.cancelNotifications ??
				eventDetails.cancelNotifications,
			requireSignupApproval: mappedEvent.requireSignupApproval ?? false,
			waitlistEnabled: mappedEvent.waitlistEnabled ?? true
		};

		mergeEventDetails(detailPatch, {
			slugSource: mappedEvent.title || '',
			skipShiftTimePropagation: true
		});

		const clonedOpportunities = mapClonedOpportunities(
			bundle.opportunities ?? [],
			mappedEvent.timezone
		);
		const idMap = new Map();
		for (let i = 0; i < (bundle.opportunities ?? []).length; i += 1) {
			const originalId = bundle.opportunities[i]?.id;
			const newId = clonedOpportunities[i]?.id;
			if (originalId != null && newId) {
				idMap.set(String(originalId), newId);
			}
		}
		opportunities = clonedOpportunities;
		lastValidEventStart = isCompleteModernCivilDateTime(detailPatch.eventStart)
			? detailPatch.eventStart
			: '';

		customQuestions = ensureArray(bundle.customQuestions ?? []).map((question, index) => {
			const mapped = mapQuestionRecordToFormDetails(question);
			const targetOpportunityId = mapped.opportunityId && idMap.get(String(mapped.opportunityId));
			return {
				...mapped,
				id: crypto.randomUUID(),
				position: index,
				opportunityId: targetOpportunityId ?? ''
			};
		});

		const mappedEmails = ensureDefaultEmail(
			ensureArray(bundle.eventEmails ?? []).map((email) => ({
				...mapEmailRecordToFormDetails(email),
				id: crypto.randomUUID(),
				lastSentAt: null
			}))
		);
		eventEmails = mappedEmails;

		isDirty = true;
		capacityOpen = Boolean(
			detailPatch.maxVolunteers || detailPatch.requireSignupApproval || !detailPatch.waitlistEnabled
		);
		rolesOpen = clonedOpportunities.length > 0;
		questionsOpen = customQuestions.length > 0;
		remindersOpen = mappedEmails.length > 0;
	}

	async function loadClone(identifier) {
		cloneApplyError = '';
		cloneSuccess = '';
		cloneSearchError = '';
		cloneApplying = true;
		try {
			const bundle = await fetchCloneBundle(identifier);
			applyClonedBundle(bundle);
			cloneSuccess = `Copied details from “${bundle.event?.title || 'Volunteer event'}”.`;
			cloneSearchOpen = false;
		} catch (error) {
			console.error('Unable to apply cloned volunteer event', error);
			cloneApplyError = error?.message || 'Unable to clone that event right now.';
		} finally {
			cloneApplying = false;
		}
	}

	$effect(() => {
		if (isDirty || hostGroupTouched || sponsorshipGroupId || pendingCreatedEvent?.id) return;
		if (!currentUser?.id) {
			if (eventDetails.hostGroupId) {
				mergeEventDetails({ hostGroupId: '' }, { markDirty: false, slugSource: null });
			}
			return;
		}
		if (!pageData.isAdmin && !eventDetails.hostGroupId) {
			const ownedSet = new Set(ownerGroupIds.map(String));
			const ownedDefault = hostGroups.find((group) => ownedSet.has(String(group.id)))?.id;
			if (ownedDefault) {
				mergeEventDetails(
					{ hostGroupId: String(ownedDefault) },
					{ markDirty: false, slugSource: null }
				);
			}
		}
	});

	$effect(() => {
		if (isDirty || pendingCreatedEvent?.id || !eventTypeOptions.length) return;
		if (!eventTypeOptions.some((option) => option.value === eventDetails.eventTypeSlug)) {
			mergeEventDetails(
				{ eventTypeSlug: eventTypeOptions[0].value },
				{ markDirty: false, slugSource: null }
			);
		}
	});

	onMount(() => {
		try {
			if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
				const supportedZones = Intl.supportedValuesOf('timeZone');
				baseTimezones = supportedZones;
				const userZone = (() => {
					try {
						return Intl.DateTimeFormat().resolvedOptions()?.timeZone;
					} catch {
						return null;
					}
				})();
				if (!supportedZones.includes(eventDetails.timezone)) {
					const fallbackTimezone =
						userZone && supportedZones.includes(userZone) ? userZone : supportedZones[0];
					updateEventDetails(
						{ timezone: fallbackTimezone },
						{ markDirty: false, slugSource: null }
					);
				} else if (
					userZone &&
					supportedZones.includes(userZone) &&
					eventDetails.timezone === initialTimezone &&
					!timezoneManuallySelected
				) {
					updateEventDetails({ timezone: userZone }, { markDirty: false, slugSource: null });
				}
			}
		} catch {
			// ignore unsupported browsers
		}

		const searchParams = new URLSearchParams(window.location.search);
		const cloneId = searchParams.get('clone');
		if (cloneId) {
			cloneSearchOpen = true;
			void loadClone(cloneId);
		}

		return () => {
			if (slugDebounce) clearTimeout(slugDebounce);
			if (cloneSearchDebounce) clearTimeout(cloneSearchDebounce);
		};
	});

	function slugify(text) {
		return (text || '')
			.toString()
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, '')
			.replace(/\s+/g, '-')
			.replace(/-+/g, '-');
	}

	function numberOrNull(value) {
		if (value === null || value === undefined || value === '') return null;
		const n = Number(value);
		return Number.isFinite(n) ? n : null;
	}

	function isDuplicateEventSlugError(error) {
		const message = String(error?.message || '').toLowerCase();
		return (
			message.includes('volunteer_events_slug_key') ||
			(message.includes('duplicate key value') && message.includes('(slug)='))
		);
	}

	async function createVolunteerEventWithUniqueSlug(payload) {
		const baseSlug =
			slugify(payload?.slug || payload?.title || 'volunteer-event') || 'volunteer-event';
		let nextSlug = baseSlug;
		for (let attempt = 0; attempt < 6; attempt += 1) {
			try {
				return await createVolunteerEvent({ ...payload, slug: nextSlug });
			} catch (error) {
				if (!isDuplicateEventSlugError(error)) throw error;
				nextSlug = await ensureUniqueEventSlug(`${baseSlug}-${attempt + 2}`);
			}
		}
		throw new Error('Could not find an available event slug. Please try saving again.');
	}

	function updateOpportunity(id, patch) {
		opportunities = opportunities.map((op) => (op.id === id ? { ...op, ...patch } : op));
		isDirty = true;
	}

	function updateShift(opportunityId, shiftId, patch) {
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			const shifts = op.shifts.map((shift) =>
				shift.id === shiftId ? { ...shift, ...patch } : shift
			);
			return { ...op, shifts };
		});
		isDirty = true;
	}

	function removeShift(opportunityId, shiftId) {
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			const shifts = op.shifts.filter((shift) => shift.id !== shiftId);
			return { ...op, shifts };
		});
		isDirty = true;
	}

	function addShift(opportunityId) {
		opportunities = opportunities.map((op) => {
			if (op.id !== opportunityId) return op;
			return {
				...op,
				shifts: [
					...op.shifts,
					createShift({
						timezone: eventDetails.timezone,
						locationName: eventDetails.locationName,
						locationAddress: eventDetails.locationAddress
					})
				]
			};
		});
		isDirty = true;
	}

	function addOpportunity() {
		opportunities = [
			...opportunities,
			createOpportunity({
				opportunityType: opportunityTypeOptions[0]?.value ?? 'coordination',
				shifts: [
					createShift({
						timezone: eventDetails.timezone,
						locationName: eventDetails.locationName,
						locationAddress: eventDetails.locationAddress
					})
				]
			})
		];
		isDirty = true;
	}

	function removeOpportunity(id) {
		opportunities = opportunities.filter((op) => op.id !== id);
		customQuestions = customQuestions.map((q) =>
			String(q.opportunityId) === String(id) ? { ...q, opportunityId: '' } : q
		);
		isDirty = true;
	}

	function addQuestion() {
		customQuestions = [...customQuestions, createDraftQuestion()];
		isDirty = true;
	}

	function removeQuestion(id) {
		customQuestions = customQuestions.filter((q) => q.id !== id);
		isDirty = true;
	}

	function updateQuestion(id, patch) {
		customQuestions = customQuestions.map((q) => {
			if (q.id !== id) return q;
			const next = { ...q, ...patch };
			if ('fieldKey' in patch) return next;
			if ('label' in patch) {
				next.fieldKey = ensureFieldKey(patch.label, q.fieldKey || next.fieldKey || q.id);
			}
			if ('fieldType' in patch && !optionFieldTypes.has(patch.fieldType)) {
				next.optionsRaw = '';
				next.optionDraft = '';
			}
			return next;
		});
		isDirty = true;
	}

	function addEmailTemplate() {
		eventEmails = [...eventEmails, createDraftEmailTemplate()];
		isDirty = true;
	}

	function removeEmailTemplate(id) {
		eventEmails = eventEmails.filter((email) => email.id !== id);
		isDirty = true;
	}

	function updateEmailTemplate(id, patch) {
		eventEmails = eventEmails.map((email) => (email.id === id ? { ...email, ...patch } : email));
		isDirty = true;
	}

	function ensureFieldKey(label, fallback) {
		const base = label ? slugify(label) : fallback;
		return base || `custom-field-${Math.random().toString(36).slice(2, 6)}`;
	}

	async function handleSubmit(targetStatus = 'published') {
		if (saving || navigatingAfterSave) return;
		if (!isDirty && createdEventIdForRetry) {
			if (sponsorshipGroupId) {
				await retrySponsorshipRequest();
				return;
			}
			if (createdEventSlugForRetry) {
				navigatingAfterSave = true;
				try {
					await goto(`/volunteer/${encodeURIComponent(createdEventSlugForRetry)}/edit`, {
						replaceState: true
					});
					return;
				} catch {
					navigatingAfterSave = false;
				}
			}
			return;
		}
		saving = true;
		saveError = '';
		saveSuccess = '';
		sponsorshipWarning = '';
		const normalizedStatus = targetStatus === 'published' ? 'published' : 'draft';
		const previousStatus = eventDetails.status;

		try {
			if (!currentUser?.id) throw new Error('You must be logged in to create an event.');
			if (!eventDetails.title?.trim()) throw new Error('Event title is required.');
			if (!eventDetails.eventStart) throw new Error('Event start is required.');

			for (let idx = 0; idx < opportunities.length; idx += 1) {
				if (!opportunities[idx]?.title?.trim()) {
					throw new Error(
						`Role ${idx + 1} needs a title before saving (or remove the unused role).`
					);
				}
			}
			for (let idx = 0; idx < customQuestions.length; idx += 1) {
				if (!customQuestions[idx]?.label?.trim()) {
					throw new Error(
						`Question ${idx + 1} needs a label before saving (or remove the unused question).`
					);
				}
			}

			updateEventDetails({ status: normalizedStatus }, { markDirty: false });

			const activeTimezone = eventDetails.timezone || 'UTC';
			for (let oppIdx = 0; oppIdx < opportunities.length; oppIdx += 1) {
				const opp = opportunities[oppIdx];
				const oppShifts = opp?.shifts ?? [];
				for (let shiftIdx = 0; shiftIdx < oppShifts.length; shiftIdx += 1) {
					const shift = oppShifts[shiftIdx];
					const rawStart = String(shift?.startsAt ?? '').trim();
					const rawEnd = String(shift?.endsAt ?? '').trim();
					if (!rawStart && !rawEnd) continue;
					const shiftTz = shift?.timezone || activeTimezone;
					const checkPayload = buildShiftPayload(
						{ ...shift, startsAt: rawStart, endsAt: rawEnd, timezone: shiftTz },
						undefined,
						shiftTz
					);
					const startsMs = checkPayload.starts_at ? Date.parse(checkPayload.starts_at) : Number.NaN;
					if (!Number.isFinite(startsMs)) {
						throw new Error(
							`Shift ${shiftIdx + 1} in “${opp.title.trim()}” needs a valid start date and time.`
						);
					}
					const endsMs = checkPayload.ends_at ? Date.parse(checkPayload.ends_at) : Number.NaN;
					if (!Number.isFinite(endsMs)) {
						throw new Error(
							`Shift ${shiftIdx + 1} in “${opp.title.trim()}” needs an end date and time.`
						);
					}
					if (endsMs <= startsMs) {
						throw new Error(
							`Shift ${shiftIdx + 1} in “${opp.title.trim()}” end time must be after its start time.`
						);
					}
				}
			}

			const eventStartIso = toZonedIso(eventDetails.eventStart, activeTimezone);
			if (!eventStartIso) throw new Error('Event start is invalid.');
			let eventEndIso = toZonedIso(eventDetails.eventEnd, activeTimezone);
			const eventStartMs = Date.parse(eventStartIso);
			const eventEndMs = eventEndIso ? Date.parse(eventEndIso) : Number.NaN;
			if (!Number.isFinite(eventEndMs) || eventEndMs <= eventStartMs) {
				eventEndIso = new Date(eventStartMs + 60 * 60 * 1000).toISOString();
			}

			const hasChildEntities =
				opportunities.some((op) => op?.title?.trim()) ||
				customQuestions.some((q) => q?.label?.trim()) ||
				eventEmails.some((e) => e && (e.subject?.trim() || e.body?.trim()));

			const isRetryingCreatedEvent = Boolean(pendingCreatedEvent?.id);
			/** @type {Record<string, any>} */
			let createdEvent = pendingCreatedEvent ?? {};

			if (!createdEvent.id) {
				const initialCreateStatus =
					hasChildEntities && normalizedStatus === 'published' ? 'draft' : normalizedStatus;
				const eventPayload = {
					title: eventDetails.title.trim(),
					slug: eventDetails.slug || slugify(eventDetails.title),
					summary: eventDetails.summary || null,
					description: eventDetails.description || null,
					event_type_slug: eventDetails.eventTypeSlug || 'ride',
					host_group_id: sponsorshipGroupId ? null : eventDetails.hostGroupId || null,
					event_start: eventStartIso,
					event_end: eventEndIso,
					timezone: eventDetails.timezone,
					location_name: eventDetails.locationName || null,
					location_address: eventDetails.locationAddress || null,
					latitude: numberOrNull(eventDetails.latitude),
					longitude: numberOrNull(eventDetails.longitude),
					max_volunteers: numberOrNull(eventDetails.maxVolunteers),
					status: initialCreateStatus,
					contact_email: eventDetails.contactEmail || null,
					contact_phone: eventDetails.contactPhone || null,
					require_signup_approval: !!eventDetails.requireSignupApproval,
					waitlist_enabled: !!eventDetails.waitlistEnabled,
					register_notifications: !!eventDetails.registerNotifications,
					cancel_notifications: !!eventDetails.cancelNotifications,
					host_user_id: currentUser.id,
					created_by_user_id: currentUser.id
				};

				const eventResponse = await createVolunteerEventWithUniqueSlug(eventPayload);
				createdEvent = eventResponse?.data ?? eventResponse;
				if (!createdEvent?.id) throw new Error('Failed to create event.');
				pendingCreatedEvent = createdEvent;
				pendingPersistedSnapshot = createPersistedSnapshot();
				if (createdEvent.slug) {
					assignSlug(createdEvent.slug);
				}
			}

			const eventId = createdEvent.id;

			if (isRetryingCreatedEvent || hasChildEntities || createdEvent.status !== normalizedStatus) {
				const resolvedRetrySlug =
					eventDetails.slug ||
					createdEvent.slug ||
					(await ensureUniqueEventSlug(slugify(eventDetails.title) || 'volunteer-event'));
				const reconciled = await saveVolunteerEventGraph({
					eventId,
					eventDetails: {
						...eventDetails,
						slug: resolvedRetrySlug,
						hostGroupId: sponsorshipGroupId ? '' : eventDetails.hostGroupId
					},
					currentStatus: String(createdEvent.status || 'draft'),
					targetStatus: normalizedStatus,
					opportunities,
					customQuestions,
					eventEmails,
					persistedSnapshot: pendingPersistedSnapshot,
					onCheckpoint(checkpoint) {
						if (checkpoint.eventRecord && typeof checkpoint.eventRecord === 'object') {
							createdEvent = { ...createdEvent, ...checkpoint.eventRecord };
							pendingCreatedEvent = createdEvent;
						} else if (checkpoint.status && createdEvent) {
							createdEvent = { ...createdEvent, status: checkpoint.status };
							pendingCreatedEvent = createdEvent;
						}
						opportunities = checkpoint.opportunities;
						customQuestions = checkpoint.customQuestions;
						eventEmails = checkpoint.eventEmails;
						pendingPersistedSnapshot = checkpoint.persistedSnapshot;
					}
				});

				if (reconciled.eventRecord && typeof reconciled.eventRecord === 'object') {
					createdEvent = { ...createdEvent, ...reconciled.eventRecord };
				}
				createdEvent = {
					...createdEvent,
					slug: createdEvent.slug || reconciled.eventDetails?.slug || eventDetails.slug,
					status: normalizedStatus
				};
				pendingCreatedEvent = createdEvent;
				opportunities = reconciled.opportunities;
				customQuestions = reconciled.customQuestions;
				eventEmails = reconciled.eventEmails;
				pendingPersistedSnapshot = reconciled.persistedSnapshot;
			}

			let sponsorshipQueued = sponsorshipSentForEventId === String(eventId);
			let sponsorshipFailedWarning = '';
			if (sponsorshipGroupId && !sponsorshipQueued) {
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
						sponsorshipQueued = true;
						sponsorshipSentForEventId = String(eventId);
					}
				} catch (sponsorshipError) {
					sponsorshipFailedWarning =
						sponsorshipError?.message || 'Unable to send sponsorship request right now.';
				}
			}

			if (sponsorshipFailedWarning) {
				createdEventIdForRetry = String(eventId);
				createdEventSlugForRetry = String(createdEvent.slug || '');
				sponsorshipWarning = sponsorshipFailedWarning;
				isDirty = false;
				if (createdEvent.slug) {
					let stashed = false;
					try {
						stashed = stashSponsorshipRecoveryHandoff('volunteer', createdEvent.slug, {
							groupId: sponsorshipGroupId,
							message: sponsorshipMessage,
							warning: sponsorshipFailedWarning
						});
					} catch {
						stashed = false;
					}
					if (stashed) {
						navigatingAfterSave = true;
						if (slugDebounce) clearTimeout(slugDebounce);
						try {
							await goto(`/volunteer/${encodeURIComponent(createdEvent.slug)}/edit`, {
								replaceState: true
							});
							return;
						} catch {
							// Keep inline sponsorshipWarning + retry banner active on the current view.
						} finally {
							navigatingAfterSave = false;
						}
					}
				}
				return;
			}

			saveSuccess =
				normalizedStatus === 'published'
					? sponsorshipQueued
						? 'Volunteer event published under personal hosting and sponsorship request sent.'
						: 'Volunteer event published and ready for volunteers.'
					: sponsorshipQueued
						? 'Draft saved under personal hosting and sponsorship request sent.'
						: 'Draft saved. Moving to the event editor…';

			isDirty = false;
			if (createdEvent.slug) {
				navigatingAfterSave = true;
				if (slugDebounce) clearTimeout(slugDebounce);
				try {
					if (normalizedStatus === 'published') {
						await goto(`/volunteer/${encodeURIComponent(createdEvent.slug)}`);
					} else {
						await goto(`/volunteer/${encodeURIComponent(createdEvent.slug)}/edit`, {
							replaceState: true
						});
					}
					return;
				} catch (navError) {
					navigatingAfterSave = false;
					throw navError;
				}
			}
		} catch (error) {
			if (previousStatus !== normalizedStatus) {
				updateEventDetails({ status: previousStatus }, { markDirty: false });
			}
			if (pendingCreatedEvent?.id) {
				isDirty = true;
			}
			saveError = error?.message || 'Unable to save event right now.';
		} finally {
			if (!navigatingAfterSave) {
				saving = false;
			}
		}
	}

	const handlePublish = () => {
		if (saving || navigatingAfterSave) return;
		saveIntent = 'publish';
		return handleSubmit('published');
	};
	const handleSaveDraft = () => {
		if (saving || navigatingAfterSave) return;
		saveIntent = 'draft';
		return handleSubmit('draft');
	};

	function handleKeydown(e) {
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
			e.preventDefault();
			if (saving || navigatingAfterSave) return;
			handleSaveDraft();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<svelte:head>
	<title>Volunteer Event Builder • 3FP</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

{#if currentUser?.id}
	<div class="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-6 px-4 pt-4 pb-24">
		<!-- ── Page Header ── -->
		<header class="card preset-outlined-primary-500 bg-surface-50-950/80 border p-5 sm:p-6">
			<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
				<div class="min-w-0 space-y-1">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Volunteer Event Builder
					</p>
					<h1 class="!text-left text-2xl font-bold tracking-tight sm:text-3xl">
						Create volunteer event
					</h1>
					<p class="text-surface-600-400 text-sm">
						Plan manually, clone a past setup, or co-draft with Volunteer Muse in the assistant
						panel.
					</p>
				</div>
				<div class="flex shrink-0 flex-wrap items-center gap-2">
					{#if cloneSuccess}
						<p transition:slide class="text-success-600-400 text-xs font-medium">{cloneSuccess}</p>
					{/if}
					{#if cloneApplyError}
						<p transition:slide class="text-error-600-400 text-xs font-medium">{cloneApplyError}</p>
					{/if}
					<button
						bind:this={volunteerMuseBtnEl}
						type="button"
						class="btn btn-sm preset-filled-secondary-500 min-h-11 gap-2"
						onclick={() => openVolunteerMuse()}
					>
						<IconSparkles class="h-4 w-4" />
						<span>Volunteer Muse</span>
					</button>
					<button
						class="btn btn-sm preset-outlined-secondary-500 min-h-11 gap-2"
						type="button"
						onclick={() => (cloneSearchOpen = !cloneSearchOpen)}
					>
						{cloneSearchOpen ? 'Hide Clone' : 'Clone Event'}
					</button>
				</div>
			</div>
		</header>

		<!-- ── Clone Search Panel ── -->
		{#if cloneSearchOpen}
			<section
				class="card preset-outlined-surface-500 bg-surface-50-950 min-w-0 border p-5"
				transition:slide
			>
				<div class="mb-4 flex items-center gap-2">
					<h2 class="!text-left text-base font-semibold">Clone an existing event</h2>
					<span class="chip preset-tonal-surface text-xs">Copy your setup</span>
				</div>
				<div class="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end">
					<label class="min-w-0 flex-1 space-y-1">
						<span class="text-surface-600-400 text-xs font-semibold tracking-wider uppercase"
							>Search events</span
						>
						<input
							type="search"
							class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
							placeholder="Start typing a title or summary…"
							value={cloneSearchQuery}
							oninput={handleCloneSearchInput}
						/>
					</label>
					<button
						type="button"
						class="btn btn-sm preset-filled-secondary-500 min-h-11 shrink-0"
						onclick={() => searchCloneEvents()}
						disabled={cloneSearchLoading}
					>
						{cloneSearchLoading ? 'Searching…' : 'Search'}
					</button>
				</div>

				{#if cloneSearchError}
					<p class="text-warning-600-400 mt-3 text-sm" transition:slide>{cloneSearchError}</p>
				{/if}

				{#if cloneSearchResults.length}
					<ul class="mt-3 space-y-2" transition:slide>
						{#each cloneSearchResults as result (result.id)}
							<li
								class="card preset-outlined-secondary-500 flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
								transition:slide
							>
								<div class="min-w-0 space-y-0.5">
									<p class="text-secondary-800-200 truncate font-semibold">
										{result.title || 'Untitled event'}
									</p>
									<div class="text-surface-600-400 text-xs">{formatCloneEventDate(result)}</div>
									{#if result.location_name || result.locationName}
										<div class="text-surface-600-400 text-xs">
											{result.location_name || result.locationName}
										</div>
									{/if}
								</div>
								<div class="flex flex-wrap gap-2">
									{#if result.slug}
										<a
											class="btn btn-sm preset-outlined-secondary-500 min-h-11"
											href={`/volunteer/${result.slug}`}
											target="_blank">View</a
										>
									{/if}
									<button
										type="button"
										class="btn btn-sm preset-filled-secondary-500 min-h-11"
										onclick={() => loadClone(result.slug || result.id)}
										disabled={cloneApplying}
									>
										{cloneApplying ? 'Loading…' : 'Clone this'}
									</button>
								</div>
							</li>
						{/each}
					</ul>
				{:else if !cloneSearchLoading && !cloneSearchError}
					<p class="text-surface-600-400 mt-3 text-sm">Search to find an event to copy.</p>
				{/if}
			</section>
		{/if}

		<!-- ── Progressive Event Form ── -->
		<VolunteerEventForm
			mode="create"
			id="manual-builder"
			{eventDetails}
			{eventTypeOptions}
			{statusOptions}
			{timezoneOptions}
			{opportunityTypeOptions}
			{fieldTypeOptions}
			{emailTypeOptions}
			{hostGroups}
			{sponsorshipGroupId}
			{sponsorshipMessage}
			{sponsorshipWarning}
			{sponsorshipRetrying}
			currentEventTypeDescription={currentEventType()?.description ?? ''}
			{opportunities}
			{customQuestions}
			{eventEmails}
			saving={saving || navigatingAfterSave}
			{saveIntent}
			{saveError}
			{saveSuccess}
			persistedStatus="draft"
			{isDirty}
			bind:capacityOpen
			bind:rolesOpen
			bind:questionsOpen
			bind:remindersOpen
			bind:timezoneManuallySelected
			onEventDetailsChange={updateEventDetails}
			onHostGroupChange={handleHostGroupChange}
			onSponsorshipChange={handleSponsorshipChange}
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
			onAddEmail={addEmailTemplate}
			onRemoveEmail={removeEmailTemplate}
			onUpdateEmail={updateEmailTemplate}
			onSubmit={handlePublish}
			onSaveDraft={handleSaveDraft}
		/>
	</div>
{:else}
	<div class="mx-auto w-full max-w-4xl px-4 py-12 lg:py-20">
		<section
			class="bg-surface-950 border-surface-800 flex flex-col gap-6 border-t-[3px] p-6 sm:p-10"
		>
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Volunteer event builder
			</p>
			<h1
				class="text-surface-50! m-0 text-4xl leading-[0.92] font-black uppercase italic sm:text-6xl"
			>
				Sign in to create a volunteer event
			</h1>
			<p class="text-surface-300 m-0 max-w-2xl text-lg leading-relaxed">
				Create an event with shifts, signup questions, and reminder emails. Your sign-in link will
				return you here.
			</p>
			<div class="flex flex-wrap gap-3">
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-surface-50 px-6 py-3 text-sm font-black uppercase transition"
					onclick={() => window.dispatchEvent(new Event('open-login'))}
				>
					Log in / Register
				</button>
				<a
					class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex items-center gap-2 border-2 px-6 py-3 text-sm font-black uppercase transition"
					href="/volunteer"
				>
					<IconArrowLeft class="h-4 w-4" />
					Browse volunteer events
				</a>
			</div>
		</section>
	</div>
{/if}
