import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createPersistedSnapshot,
	findDeletedPublishedEntities,
	reconcileVolunteerEventGraph
} from '#lib/volunteer/reconcile.js';
import {
	createDraftEmailTemplate,
	createDraftOpportunity,
	createDraftQuestion,
	createDraftShift,
	createVolunteerAiDraftController,
	createVolunteerDirtyNavigationGuard,
	mergeVolunteerAiDraft,
	slugifyVolunteerText,
	syncVolunteerBeforeUnload
} from '#lib/components/volunteer/ai-draft.js';

function createRecorderApi() {
	/** @type {Array<{ op: string, id?: string, body?: any }>} */
	const calls = [];
	let seq = 1;
	return {
		calls,
		api: {
			updateEvent: async (id, body) => {
				calls.push({ op: 'updateEvent', id, body });
				return { data: { id, ...body } };
			},
			createOpportunity: async (body) => {
				const id = `opp-new-${seq++}`;
				calls.push({ op: 'createOpportunity', id, body });
				return { data: { id, ...body } };
			},
			updateOpportunity: async (id, body) => {
				calls.push({ op: 'updateOpportunity', id, body });
				return { data: { id, ...body } };
			},
			deleteOpportunity: async (id) => {
				calls.push({ op: 'deleteOpportunity', id });
				return { deleted: [{ id }] };
			},
			createShift: async (body) => {
				const id = `shift-new-${seq++}`;
				calls.push({ op: 'createShift', id, body });
				return { data: { id, ...body } };
			},
			updateShift: async (id, body) => {
				calls.push({ op: 'updateShift', id, body });
				return { data: { id, ...body } };
			},
			deleteShift: async (id) => {
				calls.push({ op: 'deleteShift', id });
				return { deleted: [{ id }] };
			},
			createQuestion: async (body) => {
				const id = `question-new-${seq++}`;
				calls.push({ op: 'createQuestion', id, body });
				return { data: { id, ...body } };
			},
			updateQuestion: async (id, body) => {
				calls.push({ op: 'updateQuestion', id, body });
				return { data: { id, ...body } };
			},
			deleteQuestion: async (id) => {
				calls.push({ op: 'deleteQuestion', id });
				return { deleted: [{ id }] };
			},
			createEmail: async (body) => {
				const id = `email-new-${seq++}`;
				calls.push({ op: 'createEmail', id, body });
				return { data: { id, ...body } };
			},
			updateEmail: async (id, body) => {
				calls.push({ op: 'updateEmail', id, body });
				return { data: { id, ...body } };
			},
			deleteEmail: async (id) => {
				calls.push({ op: 'deleteEmail', id });
				return { deleted: [{ id }] };
			}
		}
	};
}

test('createDraftEmailTemplate defaults new email drafts to active and preserves inactive state', () => {
	assert.equal(createDraftEmailTemplate({ emailType: 'reminder' }).isActive, true);
	assert.equal(createDraftEmailTemplate({ emailType: 'custom', isActive: false }).isActive, false);
});

test('reconcileVolunteerEventGraph updates existing records in place preserving UUIDs and published status', async () => {
	const initialOpportunities = [
		{
			id: 'opp-existing-1',
			title: 'Course Marshal',
			description: 'Guide riders safely',
			opportunityType: 'marshal',
			requiresApproval: false,
			autoConfirmAttendance: true,
			minVolunteers: '2',
			maxVolunteers: '8',
			waitlistLimit: '4',
			locationName: 'Main Corner',
			locationNotes: 'Bring vest',
			tags: [],
			shifts: [
				{
					id: 'shift-existing-1',
					startsAt: '2026-07-10T08:00',
					endsAt: '2026-07-10T10:00',
					timezone: 'America/New_York',
					capacity: '4',
					locationName: 'Main Corner',
					locationAddress: '',
					notes: 'Morning wave'
				}
			]
		}
	];
	const initialQuestions = [
		{
			id: 'q-existing-1',
			fieldKey: 'tshirt-size',
			label: 'T-Shirt Size',
			helpText: '',
			fieldType: 'select',
			isRequired: true,
			optionsRaw: 'S\nM\nL',
			optionDraft: 'XL-unsubmitted',
			opportunityId: 'opp-existing-1'
		}
	];
	const initialEmails = [
		{
			id: 'email-scheduled-1',
			emailType: 'reminder',
			sendOffsetMinutes: 1440,
			subject: 'See you tomorrow!',
			body: 'Meet 15 minutes early.',
			requireConfirmation: false,
			surveyUrl: '',
			lastSentAt: null
		},
		{
			id: 'email-sent-history-1',
			emailType: 'immediate',
			sendOffsetMinutes: 0,
			subject: 'Welcome broadcast',
			body: 'Already sent',
			requireConfirmation: false,
			surveyUrl: '',
			lastSentAt: '2026-07-01T12:00:00.000Z'
		}
	];

	const snapshot = createPersistedSnapshot({
		opportunities: initialOpportunities,
		customQuestions: initialQuestions,
		eventEmails: initialEmails
	});

	const { calls, api } = createRecorderApi();

	const modifiedOpportunities = [
		{
			...initialOpportunities[0],
			title: 'Lead Course Marshal',
			shifts: [
				{
					...initialOpportunities[0].shifts[0],
					capacity: '6'
				},
				{
					id: 'local-temp-shift',
					startsAt: '2026-07-10T10:00',
					endsAt: '2026-07-10T12:00',
					timezone: 'America/New_York',
					capacity: '4',
					locationName: 'Main Corner',
					locationAddress: '',
					notes: 'Midday wave'
				}
			]
		}
	];

	const result = await reconcileVolunteerEventGraph({
		eventId: 'event-123',
		eventDetails: {
			title: 'Open Streets Ride',
			slug: 'open-streets-ride',
			summary: 'Updated summary',
			description: 'Full details',
			eventTypeSlug: 'ride',
			hostGroupId: '',
			status: 'published',
			maxVolunteers: '30',
			requireSignupApproval: false,
			waitlistEnabled: true,
			eventStart: '2026-07-10T08:00',
			eventEnd: '2026-07-10T13:00',
			timezone: 'America/New_York',
			locationName: 'City Hall',
			locationAddress: '100 Main St',
			latitude: '',
			longitude: '',
			contactEmail: 'host@3fp.org',
			contactPhone: ''
		},
		targetStatus: 'published',
		opportunities: modifiedOpportunities,
		customQuestions: [
			{
				...initialQuestions[0],
				optionsRaw: 'S\nM\nL\nXL'
			}
		],
		eventEmails: [
			{
				...initialEmails[0],
				subject: 'Updated reminder subject'
			},
			initialEmails[1]
		],
		persistedSnapshot: snapshot,
		api
	});

	assert.equal(result.eventDetails.status, 'published');
	assert.equal(result.opportunities[0].id, 'opp-existing-1');
	assert.equal(result.opportunities[0].shifts[0].id, 'shift-existing-1');
	assert.equal(result.opportunities[0].shifts[1].id, 'shift-new-1');
	assert.equal(result.customQuestions[0].id, 'q-existing-1');
	assert.equal(result.eventEmails.length, 2);

	const updateEventCall = calls.find((c) => c.op === 'updateEvent');
	assert.equal(updateEventCall?.body.status, 'published');

	assert.ok(calls.some((c) => c.op === 'updateOpportunity' && c.id === 'opp-existing-1'));
	assert.ok(calls.some((c) => c.op === 'updateShift' && c.id === 'shift-existing-1'));
	assert.ok(
		calls.some((c) => c.op === 'createShift' && c.body.opportunity_id === 'opp-existing-1')
	);
	assert.ok(calls.some((c) => c.op === 'updateQuestion' && c.id === 'q-existing-1'));
	assert.ok(calls.some((c) => c.op === 'updateEmail' && c.id === 'email-scheduled-1'));
	// Sent/immediate email must never be deleted or mutated
	assert.ok(!calls.some((c) => c.id === 'email-sent-history-1'));
	assert.ok(!calls.some((c) => c.op === 'deleteOpportunity'));
	assert.ok(!calls.some((c) => c.op === 'deleteShift'));
});

test('reconcileVolunteerEventGraph detaches custom questions before deleting removed roles and supports zero roles', async () => {
	const persistedSnapshot = createPersistedSnapshot({
		opportunities: [
			{
				id: 'opp-to-remove',
				title: 'Starter Role',
				shifts: [{ id: 'shift-1' }]
			}
		],
		customQuestions: [
			{
				id: 'q-attached',
				fieldKey: 'dietary',
				label: 'Dietary restrictions',
				fieldType: 'text',
				isRequired: false,
				optionsRaw: '',
				opportunityId: 'opp-to-remove'
			}
		],
		eventEmails: []
	});

	const deletionCheck = findDeletedPublishedEntities({
		opportunities: [],
		persistedSnapshot
	});
	assert.equal(deletionCheck.hasDeletions, true);
	assert.equal(deletionCheck.deletedRoleCount, 1);
	assert.equal(deletionCheck.deletedShiftCount, 1);

	const { calls, api } = createRecorderApi();
	const result = await reconcileVolunteerEventGraph({
		eventId: 'event-zero-roles',
		eventDetails: {
			title: 'Simple Gathering',
			slug: 'simple-gathering',
			eventTypeSlug: 'meeting',
			status: 'published',
			eventStart: '2026-08-01T18:00',
			eventEnd: '',
			timezone: 'UTC'
		},
		targetStatus: 'published',
		opportunities: [],
		customQuestions: [
			{
				id: 'q-attached',
				fieldKey: 'dietary',
				label: 'Dietary restrictions',
				fieldType: 'text',
				isRequired: false,
				optionsRaw: '',
				opportunityId: ''
			}
		],
		eventEmails: [],
		persistedSnapshot,
		api
	});

	assert.equal(result.opportunities.length, 0);
	// event_end should be auto-normalized > event_start so volunteer_events CHECK constraint passes
	const updateEventCall = calls.find((c) => c.op === 'updateEvent');
	assert.ok(updateEventCall);
	assert.ok(
		Date.parse(updateEventCall.body.event_end) > Date.parse(updateEventCall.body.event_start)
	);

	const updateQIdx = calls.findIndex((c) => c.op === 'updateQuestion' && c.id === 'q-attached');
	const deleteOppIdx = calls.findIndex(
		(c) => c.op === 'deleteOpportunity' && c.id === 'opp-to-remove'
	);
	assert.ok(updateQIdx !== -1 && deleteOppIdx !== -1);
	assert.ok(
		updateQIdx < deleteOppIdx,
		'Question must detach opportunity_id before opportunity is deleted to avoid ON DELETE CASCADE'
	);
	assert.equal(calls[updateQIdx].body.opportunity_id, null);
});

test('mergeVolunteerAiDraft preserves published status and matching UUIDs in edit mode', () => {
	const merged = mergeVolunteerAiDraft({
		mode: 'edit',
		draft: {
			metadata: {
				title: 'Updated Repair Jam',
				status: 'draft'
			},
			opportunities: [
				{
					title: 'Bike Mechanic',
					opportunity_type: 'repair',
					shifts: [{ starts_at: '2026-09-01T09:00', ends_at: '2026-09-01T12:00', capacity: 5 }]
				}
			]
		},
		eventDetails: {
			title: 'Repair Jam',
			slug: 'repair-jam',
			status: 'published',
			eventTypeSlug: 'repair',
			eventStart: '2026-09-01T09:00',
			eventEnd: '2026-09-01T12:00',
			timezone: 'UTC'
		},
		opportunities: [
			{
				id: 'opp-uuid-keep',
				title: 'Bike Mechanic',
				opportunityType: 'repair',
				shifts: [
					{ id: 'shift-uuid-keep', startsAt: '2026-09-01T09:00', endsAt: '2026-09-01T11:00' }
				]
			}
		],
		customQuestions: [],
		eventEmails: [
			{
				id: 'sent-1',
				emailType: 'immediate',
				subject: 'Past broadcast',
				body: 'Hello',
				lastSentAt: '2026-08-20T10:00:00Z'
			}
		],
		eventTypeOptions: [{ value: 'repair', label: 'Repair' }],
		opportunityTypeOptions: [{ value: 'repair', label: 'Repair' }]
	});

	assert.equal(merged.eventPatch?.status, 'published');
	assert.equal(merged.slugSource, null);
	assert.equal(merged.opportunities[0].id, 'opp-uuid-keep');
	assert.equal(merged.opportunities[0].shifts[0].id, 'shift-uuid-keep');
	assert.equal(merged.eventEmails.length, 1);
	assert.equal(merged.eventEmails[0].id, 'sent-1');
});

test('createVolunteerAiDraftController applies, undoes, enforces fingerprint guards, and runs create/edit callbacks in order', async () => {
	const mutationLog = [];
	let isDirty = false;
	let saveSuccess = 'Existing create toast';
	let slugUpdateToken = 0;
	let lastEventDefaults = {
		timezone: 'UTC',
		locationName: 'Old Hub',
		locationAddress: '100 Main St'
	};
	const openSectionsState = {
		capacityOpen: false,
		rolesOpen: false,
		questionsOpen: false,
		remindersOpen: false
	};
	const createForm = {
		eventDetails: {
			title: 'Starter Event',
			slug: 'starter-event',
			summary: 'Initial summary',
			description: 'Initial description',
			status: 'draft',
			eventTypeSlug: 'ride',
			eventStart: '2026-09-01T09:00',
			eventEnd: '2026-09-01T11:00',
			timezone: 'UTC',
			locationName: 'Old Hub',
			locationAddress: '100 Main St',
			latitude: '',
			longitude: '',
			contactEmail: 'host@3fp.org',
			contactPhone: '',
			maxVolunteers: '',
			requireSignupApproval: false,
			waitlistEnabled: true,
			hostGroupId: ''
		},
		opportunities: [
			{
				id: 'opp-existing',
				title: 'Marshal',
				opportunityType: 'safety',
				shifts: [
					{
						id: 'shift-existing',
						startsAt: '2026-09-01T09:00',
						endsAt: '2026-09-01T11:00',
						timezone: 'UTC',
						capacity: '4',
						locationName: 'Old Hub',
						locationAddress: '100 Main St',
						notes: ''
					}
				]
			}
		],
		customQuestions: /** @type {any[]} */ ([]),
		eventEmails: /** @type {any[]} */ ([]),
		eventTypeOptions: [{ value: 'ride', label: 'Ride' }],
		opportunityTypeOptions: [{ value: 'safety', label: 'Safety' }]
	};

	/** @type {Array<Record<string, any>>} */
	const openedRequests = [];
	const registry = {
		/** @type {(() => Record<string, any>) | null} */
		getConfig: null
	};
	const triggerBtn = /** @type {any} */ ({ id: 'muse-trigger' });
	const createAiState = { snapshot: null, appliedFingerprint: '', undoConflictMessage: '' };

	const createController = createVolunteerAiDraftController({
		mode: 'create',
		state: createAiState,
		assistantContext: {
			open: (req) => openedRequests.push(req ?? {}),
			register: (getConfig) => {
				registry.getConfig = getConfig;
				return () => {
					registry.getConfig = null;
				};
			}
		},
		getTriggerElement: () => triggerBtn,
		mergeTags: [{ token: '{{event_title}}' }, '{{volunteer_name}}'],
		getFormState: () => createForm,
		setFormState: (next) => {
			if (next.eventDetails) {
				mutationLog.push('setEventDetails');
				createForm.eventDetails = next.eventDetails;
			}
			if (next.opportunities) {
				mutationLog.push('setOpportunities');
				createForm.opportunities = next.opportunities;
			}
			if (next.customQuestions) createForm.customQuestions = next.customQuestions;
			if (next.eventEmails) createForm.eventEmails = next.eventEmails;
			if (next.openSections) {
				for (const [key, value] of Object.entries(next.openSections)) {
					if (value) openSectionsState[/** @type {keyof typeof openSectionsState} */ (key)] = true;
				}
			}
		},
		onBeforeMutate: () => {
			mutationLog.push('onBeforeMutate');
			slugUpdateToken += 1;
		},
		captureExtraSnapshot: () => ({ isDirty }),
		applyEventPatch: async (eventPatch, merged) => {
			mutationLog.push('applyEventPatch');
			const slugBase = slugifyVolunteerText(
				merged.slugSource?.preferred || merged.slugSource?.fallback || ''
			);
			const resolvedSlug = slugBase ? `${slugBase}-unique` : createForm.eventDetails.slug;
			createForm.eventDetails = { ...createForm.eventDetails, ...eventPatch, slug: resolvedSlug };
			// Simulate create-mode mergeEventDetails shift propagation before controller sets merged.opportunities
			createForm.opportunities = createForm.opportunities.map((opp) => ({
				...opp,
				shifts: opp.shifts.map((shift) => ({
					...shift,
					locationName: 'Propagated Temporary Location'
				}))
			}));
		},
		onAfterApply: () => {
			mutationLog.push('onAfterApply');
			isDirty = true;
		},
		onAfterUndo: (snapshot, restoredDetails) => {
			mutationLog.push('onAfterUndo');
			isDirty = snapshot.isDirty;
			lastEventDefaults = {
				timezone: restoredDetails.timezone,
				locationName: restoredDetails.locationName,
				locationAddress: restoredDetails.locationAddress
			};
		}
	});

	const unregister = createController.registerAssistant();
	assert.equal(typeof unregister, 'function');
	assert.equal(registry.getConfig?.().mode, 'volunteer-write');
	assert.equal(registry.getConfig?.().canUndoDraft, false);
	assert.deepEqual(registry.getConfig?.().getContext().emailMergeTags, [
		'{{event_title}}',
		'{{volunteer_name}}'
	]);

	createController.openVolunteerMuse('Plan shifts');
	assert.deepEqual(openedRequests, [
		{ mode: 'page', prompt: 'Plan shifts', submit: true, triggerEl: triggerBtn }
	]);

	const emptyResult = await createController.applyDraft(null);
	assert.deepEqual(emptyResult, { ok: false, error: 'No volunteer event draft to apply.' });
	assert.deepEqual(createController.undoDraft(), {
		ok: false,
		error: 'No applied Volunteer Muse draft to undo.'
	});

	const staleApply = await createController.applyDraft({
		baseFingerprint: 'stale-fingerprint',
		draft: { metadata: { title: 'Should Not Apply' } }
	});
	assert.equal(staleApply.ok, false);
	assert.equal(staleApply.conflict, true);
	assert.equal(slugUpdateToken, 0);
	assert.equal(createForm.eventDetails.title, 'Starter Event');

	const baseFp = createController.currentDraftFingerprint();
	const applied = await createController.applyDraft({
		baseFingerprint: baseFp,
		draft: {
			metadata: {
				title: 'Desert Trail Cleanup!',
				location_name: 'Papago Trailhead',
				max_volunteers: 25
			},
			opportunities: [
				{
					title: 'Marshal',
					opportunity_type: 'safety',
					shifts: [
						{
							starts_at: '2026-09-01T08:00',
							ends_at: '2026-09-01T12:00',
							capacity: 10,
							location_name: 'North Gate'
						}
					]
				}
			],
			custom_questions: [{ label: 'T-Shirt Size?', field_type: 'text', is_required: true }],
			emails: [{ email_type: 'reminder', send_offset_minutes: 1440, subject: 'See you tomorrow' }]
		}
	});
	assert.deepEqual(applied, { ok: true });
	assert.deepEqual(mutationLog, [
		'onBeforeMutate',
		'applyEventPatch',
		'setOpportunities',
		'onAfterApply'
	]);
	assert.equal(createForm.eventDetails.title, 'Desert Trail Cleanup!');
	assert.equal(createForm.eventDetails.slug, 'desert-trail-cleanup-unique');
	assert.equal(createForm.opportunities[0].shifts[0].locationName, 'North Gate');
	assert.equal(isDirty, true);
	assert.equal(saveSuccess, 'Existing create toast');
	assert.deepEqual(openSectionsState, {
		capacityOpen: true,
		rolesOpen: true,
		questionsOpen: true,
		remindersOpen: true
	});
	assert.equal(registry.getConfig?.().canUndoDraft, true);

	const undone = createController.undoDraft();
	assert.deepEqual(undone, { ok: true });
	assert.equal(createForm.eventDetails.title, 'Starter Event');
	assert.equal(createForm.eventDetails.slug, 'starter-event');
	assert.equal(createForm.opportunities[0].shifts[0].locationName, 'Old Hub');
	assert.equal(createForm.customQuestions.length, 0);
	assert.equal(createForm.eventEmails.length, 0);
	assert.equal(isDirty, false);
	assert.deepEqual(lastEventDefaults, {
		timezone: 'UTC',
		locationName: 'Old Hub',
		locationAddress: '100 Main St'
	});
	assert.equal(registry.getConfig?.().canUndoDraft, false);
	unregister?.();
	assert.equal(registry.getConfig, null);

	// Edit mode: clears saveSuccess on apply, preserves published status, and blocks undo after manual edits
	let editSaveSuccess = 'Event changes saved.';
	const editState = { snapshot: null, appliedFingerprint: '', undoConflictMessage: '' };
	const editForm = {
		eventDetails: {
			title: 'Published Ride Support',
			slug: 'published-ride-support',
			summary: 'Before AI',
			description: '',
			status: 'published',
			eventTypeSlug: 'ride',
			eventStart: '2026-10-05T07:00',
			eventEnd: '2026-10-05T11:00',
			timezone: 'UTC',
			locationName: 'Civic Space',
			locationAddress: '',
			latitude: '',
			longitude: '',
			contactEmail: '',
			contactPhone: '',
			maxVolunteers: '',
			requireSignupApproval: false,
			waitlistEnabled: true,
			hostGroupId: ''
		},
		opportunities: /** @type {any[]} */ ([]),
		customQuestions: /** @type {any[]} */ ([]),
		eventEmails: /** @type {any[]} */ ([]),
		eventTypeOptions: [{ value: 'ride', label: 'Ride' }],
		opportunityTypeOptions: [{ value: 'safety', label: 'Safety' }]
	};

	const editController = createVolunteerAiDraftController({
		mode: 'edit',
		state: editState,
		getFormState: () => editForm,
		setFormState: (next) => {
			if (next.eventDetails) editForm.eventDetails = next.eventDetails;
			if (next.opportunities) editForm.opportunities = next.opportunities;
			if (next.customQuestions) editForm.customQuestions = next.customQuestions;
			if (next.eventEmails) editForm.eventEmails = next.eventEmails;
		},
		applyEventPatch: (eventPatch) => {
			editForm.eventDetails = { ...editForm.eventDetails, ...eventPatch };
		},
		onAfterApply: () => {
			editSaveSuccess = '';
		}
	});

	const editApplied = await editController.applyDraft({
		baseFingerprint: editController.currentDraftFingerprint(),
		draft: {
			metadata: {
				summary: 'Refined AI summary',
				status: 'draft'
			}
		}
	});
	assert.deepEqual(editApplied, { ok: true });
	assert.equal(editForm.eventDetails.status, 'published');
	assert.equal(editForm.eventDetails.slug, 'published-ride-support');
	assert.equal(editForm.eventDetails.summary, 'Refined AI summary');
	assert.equal(editSaveSuccess, '');

	editForm.eventDetails = { ...editForm.eventDetails, summary: 'Manual post-apply edit' };
	const conflictUndo = editController.undoDraft();
	assert.equal(conflictUndo.ok, false);
	assert.equal(conflictUndo.conflict, true);
	assert.match(editState.undoConflictMessage, /edited the event form after applying/i);
	assert.equal(editController.getAssistantConfig().canUndoDraft, false);
	assert.equal(editForm.eventDetails.summary, 'Manual post-apply edit');
});

test('slugifyVolunteerText and dirty-navigation guards handle prompts and SSR safely', async () => {
	assert.equal(
		slugifyVolunteerText('  Spring   Bike & Repair -- 2026! '),
		'spring-bike-repair-2026'
	);
	assert.equal(slugifyVolunteerText(null), '');

	let dirty = false;
	let dialogOpen = false;
	/** @type {string[]} */
	const navigatedTargets = [];
	/** @type {number[]} */
	const traversedDeltas = [];
	let shouldFailNavigate = false;
	let shouldFailHistory = false;
	let cancelCount = 0;

	/**
	 * @param {{
	 *   type?: string;
	 *   delta?: number | null;
	 *   from?: string;
	 *   to?: string | null;
	 *   willUnload?: boolean;
	 *   shallow?: boolean;
	 * }} [overrides]
	 */
	const createNavigation = ({
		type = 'link',
		delta = null,
		from = 'https://3fp.org/volunteer/new',
		to = 'https://3fp.org/volunteer?tab=upcoming#list',
		willUnload = false,
		shallow = false
	} = {}) => ({
		type,
		delta,
		willUnload,
		shallow,
		from: { url: new URL(from) },
		to: to === null ? null : { url: new URL(to) },
		cancel: () => {
			cancelCount += 1;
		}
	});

	/** @type {ReturnType<typeof createVolunteerDirtyNavigationGuard>} */
	let guard;
	guard = createVolunteerDirtyNavigationGuard({
		isDirty: () => dirty,
		navigate: async (target) => {
			navigatedTargets.push(target);
			if (shouldFailNavigate) {
				throw new Error('goto failed');
			}
			// Simulate SvelteKit firing beforeNavigate during goto(target).
			const resumedCancelled = guard.handleBeforeNavigate(
				createNavigation({ type: 'goto', to: `https://3fp.org${target}` })
			);
			assert.equal(resumedCancelled, false);
		},
		traverseHistory: (delta) => {
			traversedDeltas.push(delta);
			if (shouldFailHistory) {
				throw new Error('history.go failed');
			}
			// Real window.history.go(delta) returns synchronously and dispatches popstate asynchronously.
		},
		onOpenChange: (open) => {
			dialogOpen = open;
		}
	});

	// Clean form never cancels or opens the dialog.
	assert.equal(guard.handleBeforeNavigate(createNavigation()), false);
	assert.equal(cancelCount, 0);
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);

	// Dirty form skips willUnload, shallow, same-pathname, and missing target URL.
	dirty = true;
	assert.equal(guard.handleBeforeNavigate(createNavigation({ willUnload: true })), false);
	assert.equal(guard.handleBeforeNavigate(createNavigation({ shallow: true })), false);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				from: 'https://3fp.org/volunteer/new',
				to: 'https://3fp.org/volunteer/new#details'
			})
		),
		false
	);
	assert.equal(guard.handleBeforeNavigate(createNavigation({ to: null })), false);
	assert.equal(cancelCount, 0);
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);

	// Dirty cross-route navigation cancels, stores target, and opens dialog.
	assert.equal(guard.handleBeforeNavigate(createNavigation()), true);
	assert.equal(cancelCount, 1);
	assert.equal(dialogOpen, true);
	assert.equal(guard.getPendingTarget(), '/volunteer?tab=upcoming#list');

	// cancelLeave clears pending target and closes dialog without navigating.
	guard.cancelLeave();
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);
	assert.deepEqual(navigatedTargets, []);
	assert.equal(await guard.confirmLeave(), false);

	// Re-intercepting and confirming resumes via goto with a one-shot bypass.
	assert.equal(guard.handleBeforeNavigate(createNavigation()), true);
	assert.equal(cancelCount, 2);
	assert.equal(dialogOpen, true);
	assert.equal(await guard.confirmLeave(), true);
	assert.deepEqual(navigatedTargets, ['/volunteer?tab=upcoming#list']);
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);
	assert.equal(cancelCount, 2);

	// Bypass is one-shot: a subsequent dirty navigation is intercepted again.
	assert.equal(
		guard.handleBeforeNavigate(createNavigation({ to: 'https://3fp.org/volunteer/demo' })),
		true
	);
	assert.equal(cancelCount, 3);
	assert.equal(dialogOpen, true);
	assert.equal(guard.getPendingTarget(), '/volunteer/demo');

	// Bypass and dialog state reset in finally when goto rejects.
	shouldFailNavigate = true;
	await assert.rejects(() => guard.confirmLeave(), /goto failed/);
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);

	// Guard still intercepts future dirty navigations after a failed goto.
	shouldFailNavigate = false;
	assert.equal(
		guard.handleBeforeNavigate(createNavigation({ to: 'https://3fp.org/volunteer/after-error' })),
		true
	);
	assert.equal(cancelCount, 4);
	assert.equal(dialogOpen, true);
	guard.cancelLeave();

	// Popstate Back navigation cancels, then confirmLeave traverses history via delta without calling goto.
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: -1,
				to: 'https://3fp.org/volunteer'
			})
		),
		true
	);
	assert.equal(cancelCount, 5);
	assert.equal(dialogOpen, true);
	assert.equal(await guard.confirmLeave(), true);
	assert.deepEqual(traversedDeltas, [-1]);
	assert.deepEqual(navigatedTargets, ['/volunteer?tab=upcoming#list', '/volunteer/demo']);
	assert.equal(dialogOpen, false);

	// Asynchronous resumed popstate with matching delta is allowed once, then subsequent popstate is intercepted again.
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: -1,
				to: 'https://3fp.org/volunteer'
			})
		),
		false
	);
	assert.equal(cancelCount, 5);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: -1,
				to: 'https://3fp.org/volunteer'
			})
		),
		true
	);
	assert.equal(cancelCount, 6);

	// If traverseHistory throws, history bypass and dialog state are reset.
	shouldFailHistory = true;
	await assert.rejects(() => guard.confirmLeave(), /history\.go failed/);
	assert.equal(dialogOpen, false);
	shouldFailHistory = false;
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: 1,
				to: 'https://3fp.org/volunteer/hosted'
			})
		),
		true
	);
	assert.equal(cancelCount, 7);

	// Non-popstate navigation arriving while a history bypass is armed clears the stale bypass and is still intercepted.
	assert.equal(await guard.confirmLeave(), true);
	assert.deepEqual(traversedDeltas, [-1, -1, 1]);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'link',
				to: 'https://3fp.org/volunteer/other'
			})
		),
		true
	);
	assert.equal(cancelCount, 8);
	guard.cancelLeave();

	assert.equal(syncVolunteerBeforeUnload(true, undefined), undefined);

	const mockWindow = /** @type {{ onbeforeunload: any }} */ ({ onbeforeunload: null });
	const cleanupDirty = syncVolunteerBeforeUnload(true, mockWindow);
	assert.equal(typeof mockWindow.onbeforeunload, 'function');
	assert.equal(mockWindow.onbeforeunload(), true);
	cleanupDirty?.();
	assert.equal(mockWindow.onbeforeunload, null);

	const cleanupClean = syncVolunteerBeforeUnload(false, mockWindow);
	assert.equal(mockWindow.onbeforeunload, null);
	cleanupClean?.();
});

function createStatefulMockApi() {
	/** @type {Array<{ op: string, id?: string, body?: any }>} */
	const calls = [];
	/** @type {Map<string, any>} */
	const opportunitiesTable = new Map();
	/** @type {Map<string, any>} */
	const shiftsTable = new Map();
	/** @type {Map<string, any>} */
	const questionsTable = new Map();
	/** @type {Map<string, any>} */
	const emailsTable = new Map();
	let seq = 1;
	/** @type {((op: string, payload: any) => void) | null} */
	let failRule = null;

	const maybeFail = (/** @type {string} */ op, /** @type {any} */ payload) => {
		if (failRule) {
			failRule(op, payload);
		}
	};

	const filterRowsByQuery = (/** @type {Map<string, any>} */ table, /** @type {any} */ options) => {
		const query = options?.query ?? {};
		let rows = Array.from(table.values());
		for (const [column, rawFilter] of Object.entries(query)) {
			if (
				column === 'select' ||
				column === 'order' ||
				column === 'limit' ||
				column === 'offset' ||
				rawFilter === null ||
				rawFilter === undefined
			) {
				continue;
			}
			const expr = String(rawFilter);
			if (expr.startsWith('eq.')) {
				const expected = expr.slice(3);
				rows = rows.filter((row) => String(row?.[column] ?? '') === expected);
			} else if (expr.startsWith('in.(') && expr.endsWith(')')) {
				const allowed = new Set(expr.slice(4, -1).split(',').filter(Boolean));
				rows = rows.filter((row) => allowed.has(String(row?.[column] ?? '')));
			} else {
				rows = rows.filter((row) => String(row?.[column] ?? '') === expr);
			}
		}
		return rows.map((row) => ({ ...row }));
	};

	return {
		calls,
		tables: {
			opportunities: opportunitiesTable,
			shifts: shiftsTable,
			questions: questionsTable,
			emails: emailsTable
		},
		setFailRule(/** @type {((op: string, payload: any) => void) | null} */ fn) {
			failRule = fn;
		},
		api: {
			updateEvent: async (id, body) => {
				maybeFail('updateEvent', { id, body });
				calls.push({ op: 'updateEvent', id, body });
				return { data: { id, ...body } };
			},
			listOpportunities: async (options) => {
				maybeFail('listOpportunities', { options });
				return { data: filterRowsByQuery(opportunitiesTable, options) };
			},
			getOpportunity: async (id) => {
				maybeFail('getOpportunity', { id });
				return {
					data: opportunitiesTable.get(id) ?? null
				};
			},
			createOpportunity: async (body) => {
				maybeFail('createOpportunity', { body });
				const id = body?.id || `opp-db-${seq++}`;
				if (opportunitiesTable.has(id)) {
					const err = /** @type {Error & { status?: number }} */ (
						new Error('Unable to complete request.')
					);
					err.status = 400;
					throw err;
				}
				const row = { id, ...body };
				opportunitiesTable.set(id, row);
				calls.push({ op: 'createOpportunity', id, body });
				return { data: row };
			},
			updateOpportunity: async (id, body) => {
				maybeFail('updateOpportunity', { id, body });
				if (!opportunitiesTable.has(id)) {
					throw new Error(`Missing opportunity ${id}`);
				}
				const row = { ...opportunitiesTable.get(id), ...body, id };
				opportunitiesTable.set(id, row);
				calls.push({ op: 'updateOpportunity', id, body });
				return { data: row };
			},
			deleteOpportunity: async (id) => {
				maybeFail('deleteOpportunity', { id });
				opportunitiesTable.delete(id);
				for (const [shiftId, shift] of shiftsTable.entries()) {
					if (shift.opportunity_id === id) shiftsTable.delete(shiftId);
				}
				for (const [questionId, question] of questionsTable.entries()) {
					if (question.opportunity_id === id) questionsTable.delete(questionId);
				}
				calls.push({ op: 'deleteOpportunity', id });
				return { deleted: [{ id }] };
			},
			listShifts: async (options) => {
				maybeFail('listShifts', { options });
				return { data: filterRowsByQuery(shiftsTable, options) };
			},
			getShift: async (id) => {
				maybeFail('getShift', { id });
				return {
					data: shiftsTable.get(id) ?? null
				};
			},
			createShift: async (body) => {
				maybeFail('createShift', { body });
				const id = body?.id || `shift-db-${seq++}`;
				if (shiftsTable.has(id)) {
					const err = /** @type {Error & { status?: number }} */ (
						new Error('Unable to complete request.')
					);
					err.status = 400;
					throw err;
				}
				const row = { id, ...body };
				shiftsTable.set(id, row);
				calls.push({ op: 'createShift', id, body });
				return { data: row };
			},
			updateShift: async (id, body) => {
				maybeFail('updateShift', { id, body });
				if (!shiftsTable.has(id)) {
					throw new Error(`Missing shift ${id}`);
				}
				const row = { ...shiftsTable.get(id), ...body, id };
				shiftsTable.set(id, row);
				calls.push({ op: 'updateShift', id, body });
				return { data: row };
			},
			deleteShift: async (id) => {
				maybeFail('deleteShift', { id });
				shiftsTable.delete(id);
				calls.push({ op: 'deleteShift', id });
				return { deleted: [{ id }] };
			},
			listQuestions: async (options) => {
				maybeFail('listQuestions', { options });
				return { data: filterRowsByQuery(questionsTable, options) };
			},
			getQuestion: async (id) => {
				maybeFail('getQuestion', { id });
				return {
					data: questionsTable.get(id) ?? null
				};
			},
			createQuestion: async (body) => {
				maybeFail('createQuestion', { body });
				const id = body?.id || `question-db-${seq++}`;
				if (questionsTable.has(id)) {
					const err = /** @type {Error & { status?: number }} */ (
						new Error('Unable to complete request.')
					);
					err.status = 400;
					throw err;
				}
				for (const existing of questionsTable.values()) {
					if (
						existing.event_id === body?.event_id &&
						existing.field_key &&
						existing.field_key === body?.field_key
					) {
						const dupFieldErr = /** @type {Error & { status?: number }} */ (
							new Error('Duplicate question field_key for event.')
						);
						dupFieldErr.status = 409;
						throw dupFieldErr;
					}
				}
				const row = { id, ...body };
				questionsTable.set(id, row);
				calls.push({ op: 'createQuestion', id, body });
				return { data: row };
			},
			updateQuestion: async (id, body) => {
				maybeFail('updateQuestion', { id, body });
				if (!questionsTable.has(id)) {
					throw new Error(`Missing question ${id}`);
				}
				const row = { ...questionsTable.get(id), ...body, id };
				questionsTable.set(id, row);
				calls.push({ op: 'updateQuestion', id, body });
				return { data: row };
			},
			deleteQuestion: async (id) => {
				maybeFail('deleteQuestion', { id });
				questionsTable.delete(id);
				calls.push({ op: 'deleteQuestion', id });
				return { deleted: [{ id }] };
			},
			listEmails: async (options) => {
				maybeFail('listEmails', { options });
				return { data: filterRowsByQuery(emailsTable, options) };
			},
			getEmail: async (id) => {
				maybeFail('getEmail', { id });
				return {
					data: emailsTable.get(id) ?? null
				};
			},
			createEmail: async (body) => {
				maybeFail('createEmail', { body });
				const id = body?.id || `email-db-${seq++}`;
				if (emailsTable.has(id)) {
					const err = /** @type {Error & { status?: number }} */ (
						new Error('Unable to complete request.')
					);
					err.status = 400;
					throw err;
				}
				const row = { id, ...body };
				emailsTable.set(id, row);
				calls.push({ op: 'createEmail', id, body });
				return { data: row };
			},
			updateEmail: async (id, body) => {
				maybeFail('updateEmail', { id, body });
				if (!emailsTable.has(id)) {
					throw new Error(`Missing email ${id}`);
				}
				const row = { ...emailsTable.get(id), ...body, id };
				emailsTable.set(id, row);
				calls.push({ op: 'updateEmail', id, body });
				return { data: row };
			},
			deleteEmail: async (id) => {
				maybeFail('deleteEmail', { id });
				emailsTable.delete(id);
				calls.push({ op: 'deleteEmail', id });
				return { deleted: [{ id }] };
			}
		}
	};
}

test('reconcileVolunteerEventGraph checkpoints created role and shift IDs so fail-then-retry produces zero duplicates', async () => {
	const { calls, tables, setFailRule, api } = createStatefulMockApi();

	const baseEventDetails = {
		title: 'Community Repair Ride',
		slug: 'community-repair-ride',
		summary: 'Neighborhood bike tune-up',
		description: 'Full event description',
		eventTypeSlug: 'ride',
		hostGroupId: '',
		status: 'draft',
		eventStart: '2026-10-12T08:00',
		eventEnd: '2026-10-12T14:00',
		timezone: 'America/Phoenix',
		locationName: 'Civic Park',
		locationAddress: '500 Central Ave'
	};

	let opportunitiesState = [
		{
			id: 'local-opp-1',
			title: 'Course Marshal',
			description: 'Intersection safety',
			opportunityType: 'marshal',
			requiresApproval: false,
			autoConfirmAttendance: true,
			minVolunteers: '1',
			maxVolunteers: '6',
			waitlistLimit: '',
			locationName: 'Civic Park',
			locationNotes: '',
			shifts: [
				{
					id: 'local-shift-1',
					startsAt: '2026-10-12T08:00',
					endsAt: '2026-10-12T10:00',
					timezone: 'America/Phoenix',
					capacity: '3',
					locationName: 'North Gate',
					locationAddress: '',
					notes: 'Wave 1'
				},
				{
					id: 'local-shift-2',
					startsAt: '2026-10-12T10:00',
					endsAt: '2026-10-12T12:00',
					timezone: 'America/Phoenix',
					capacity: '3',
					locationName: 'South Gate',
					locationAddress: '',
					notes: 'Wave 2'
				}
			]
		},
		{
			id: 'local-opp-2',
			title: 'Check-In Table',
			description: 'Greet volunteers',
			opportunityType: 'coordination',
			requiresApproval: false,
			autoConfirmAttendance: true,
			minVolunteers: '1',
			maxVolunteers: '4',
			waitlistLimit: '',
			locationName: 'Civic Park',
			locationNotes: '',
			shifts: [
				{
					id: 'local-shift-3',
					startsAt: '2026-10-12T07:30',
					endsAt: '2026-10-12T09:30',
					timezone: 'America/Phoenix',
					capacity: '2',
					locationName: 'Welcome Tent',
					locationAddress: '',
					notes: 'Early check-in'
				}
			]
		}
	];

	let questionsState = [
		{
			id: 'local-q-1',
			fieldKey: 'vest-size',
			label: 'Safety vest size',
			helpText: '',
			fieldType: 'select',
			isRequired: true,
			optionsRaw: 'S\nM\nL',
			optionDraft: '',
			opportunityId: 'local-opp-1'
		}
	];

	let emailsState = [
		{
			id: 'local-email-1',
			emailType: 'reminder',
			sendOffsetMinutes: 1440,
			subject: 'Reminder for {{event_title}}',
			body: 'See you at Civic Park!',
			requireConfirmation: false,
			surveyUrl: '',
			lastSentAt: null
		}
	];

	let persistedSnapshot = createPersistedSnapshot();

	// Attempt 1: Role 1 + Shift 1 succeed, then Shift 2 fails mid-reconcile
	let shiftCreateAttempts = 0;
	setFailRule((op) => {
		if (op === 'createShift') {
			shiftCreateAttempts += 1;
			if (shiftCreateAttempts === 2) {
				throw new Error('Transient network failure while creating second shift');
			}
		}
	});

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-retry-1',
				eventDetails: baseEventDetails,
				targetStatus: 'draft',
				opportunities: opportunitiesState,
				customQuestions: questionsState,
				eventEmails: emailsState,
				persistedSnapshot,
				onCheckpoint(cp) {
					opportunitiesState = cp.opportunities;
					questionsState = cp.customQuestions;
					emailsState = cp.eventEmails;
					persistedSnapshot = cp.persistedSnapshot;
				},
				api
			}),
		/Transient network failure while creating second shift/
	);

	assert.equal(tables.opportunities.size, 1, 'Role 1 created once in Attempt 1');
	assert.equal(tables.shifts.size, 1, 'Shift 1 created once in Attempt 1');
	assert.equal(opportunitiesState[0].id, 'opp-db-1', 'Checkpointed Role 1 remote ID');
	assert.equal(opportunitiesState[0].shifts[0].id, 'shift-db-2', 'Checkpointed Shift 1 remote ID');
	assert.equal(opportunitiesState[0].shifts[1].id, 'local-shift-2', 'Uncreated Shift 2 retained');
	assert.equal(opportunitiesState[1].id, 'local-opp-2', 'Unprocessed Role 2 retained');
	assert.equal(
		questionsState[0].opportunityId,
		'opp-db-1',
		'Role-scoped question remapped to checkpointed Role 1 ID'
	);

	// Attempt 2: Shift 2 + Role 2 + Shift 3 + Question 1 succeed, then Email 1 fails
	setFailRule((op) => {
		if (op === 'createEmail') {
			throw new Error('Transient failure while creating scheduled email');
		}
	});

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-retry-1',
				eventDetails: baseEventDetails,
				targetStatus: 'draft',
				opportunities: opportunitiesState,
				customQuestions: questionsState,
				eventEmails: emailsState,
				persistedSnapshot,
				onCheckpoint(cp) {
					opportunitiesState = cp.opportunities;
					questionsState = cp.customQuestions;
					emailsState = cp.eventEmails;
					persistedSnapshot = cp.persistedSnapshot;
				},
				api
			}),
		/Transient failure while creating scheduled email/
	);

	assert.equal(tables.opportunities.size, 2, 'Exactly 2 roles exist after Attempt 2');
	assert.equal(tables.shifts.size, 3, 'Exactly 3 shifts exist after Attempt 2');
	assert.equal(tables.questions.size, 1, 'Exactly 1 question exists after Attempt 2');
	assert.equal(tables.emails.size, 0, 'Email not yet created');

	// Attempt 3: Full retry succeeds cleanly without duplicating any previously created entity
	setFailRule(null);
	const finalResult = await reconcileVolunteerEventGraph({
		eventId: 'event-retry-1',
		eventDetails: baseEventDetails,
		targetStatus: 'published',
		opportunities: opportunitiesState,
		customQuestions: questionsState,
		eventEmails: emailsState,
		persistedSnapshot,
		onCheckpoint(cp) {
			opportunitiesState = cp.opportunities;
			questionsState = cp.customQuestions;
			emailsState = cp.eventEmails;
			persistedSnapshot = cp.persistedSnapshot;
		},
		api
	});

	assert.equal(tables.opportunities.size, 2, 'No duplicate roles after retry');
	assert.equal(tables.shifts.size, 3, 'No duplicate shifts after retry');
	assert.equal(tables.questions.size, 1, 'No duplicate questions after retry');
	assert.equal(tables.emails.size, 1, 'Scheduled email created once on final retry');

	assert.equal(
		calls.filter((c) => c.op === 'createOpportunity').length,
		2,
		'createOpportunity called at most once per logical role across all 3 attempts'
	);
	assert.equal(
		calls.filter((c) => c.op === 'createShift').length,
		3,
		'createShift succeeded once per logical shift across all 3 attempts'
	);
	assert.equal(finalResult.opportunities.length, 2);
	assert.equal(finalResult.opportunities[0].shifts.length, 2);
	assert.equal(finalResult.opportunities[1].shifts.length, 1);
	assert.equal(finalResult.customQuestions[0].opportunityId, 'opp-db-1');
});

test('reconcileVolunteerEventGraph is retry-safe even when caller retries with unmutated input arrays and shared persistedSnapshot', async () => {
	const { tables, setFailRule, api } = createStatefulMockApi();

	const frozenInputs = {
		opportunities: [
			{
				id: 'draft-role-a',
				title: 'Sweep Rider',
				opportunityType: 'marshal',
				shifts: [
					{
						id: 'draft-shift-a1',
						startsAt: '2026-11-05T09:00',
						endsAt: '2026-11-05T11:00',
						timezone: 'UTC'
					}
				]
			},
			{
				id: 'draft-role-b',
				title: 'Mechanic',
				opportunityType: 'repair',
				shifts: [
					{
						id: 'draft-shift-b1',
						startsAt: '2026-11-05T09:00',
						endsAt: '2026-11-05T12:00',
						timezone: 'UTC'
					}
				]
			}
		],
		customQuestions: [
			{
				id: 'draft-question-a',
				fieldKey: 'tools',
				label: 'Bringing repair stand?',
				fieldType: 'text',
				isRequired: false,
				optionsRaw: '',
				opportunityId: 'draft-role-b'
			}
		]
	};

	const sharedSnapshot = createPersistedSnapshot();

	// Fail when creating second role after first role + its shift already succeeded
	let oppCreates = 0;
	setFailRule((op) => {
		if (op === 'createOpportunity') {
			oppCreates += 1;
			if (oppCreates === 2) {
				throw new Error('Second role create failed');
			}
		}
	});

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-retry-unmutated',
				eventDetails: {
					title: 'Autumn Sweep',
					slug: 'autumn-sweep',
					eventTypeSlug: 'ride',
					status: 'draft',
					eventStart: '2026-11-05T09:00',
					eventEnd: '2026-11-05T12:00',
					timezone: 'UTC'
				},
				targetStatus: 'draft',
				opportunities: structuredClone(frozenInputs.opportunities),
				customQuestions: structuredClone(frozenInputs.customQuestions),
				eventEmails: [],
				persistedSnapshot: sharedSnapshot,
				api
			}),
		/Second role create failed/
	);

	assert.equal(tables.opportunities.size, 1);
	assert.equal(tables.shifts.size, 1);

	// Retry passing brand-new clones with the original local IDs ('draft-role-a', 'draft-shift-a1')
	setFailRule(null);
	const retried = await reconcileVolunteerEventGraph({
		eventId: 'event-retry-unmutated',
		eventDetails: {
			title: 'Autumn Sweep',
			slug: 'autumn-sweep',
			eventTypeSlug: 'ride',
			status: 'draft',
			eventStart: '2026-11-05T09:00',
			eventEnd: '2026-11-05T12:00',
			timezone: 'UTC'
		},
		targetStatus: 'published',
		opportunities: structuredClone(frozenInputs.opportunities),
		customQuestions: structuredClone(frozenInputs.customQuestions),
		eventEmails: [],
		persistedSnapshot: sharedSnapshot,
		api
	});

	assert.equal(tables.opportunities.size, 2, 'Zero duplicate roles when retrying with local IDs');
	assert.equal(tables.shifts.size, 2, 'Zero duplicate shifts when retrying with local IDs');
	assert.equal(tables.questions.size, 1);
	assert.equal(retried.customQuestions[0].opportunityId, retried.opportunities[1].id);
});

test('reconcileVolunteerEventGraph keeps draft status on mid-publish child failure and avoids empty-ID collisions on retry', async () => {
	const { calls, tables, setFailRule, api } = createStatefulMockApi();
	const sharedSnapshot = createPersistedSnapshot();
	let latestCheckpointStatus = 'draft';

	const idLessOpportunities = [
		{
			id: '',
			title: 'Route Marshal',
			opportunityType: 'marshal',
			shifts: [
				{
					id: '',
					startsAt: '2026-12-01T08:00',
					endsAt: '2026-12-01T10:00',
					timezone: 'UTC'
				}
			]
		},
		{
			id: '',
			title: 'Water Station',
			opportunityType: 'hospitality',
			shifts: [
				{
					id: '',
					startsAt: '2026-12-01T09:00',
					endsAt: '2026-12-01T11:00',
					timezone: 'UTC'
				}
			]
		}
	];

	let shiftCreates = 0;
	setFailRule((op) => {
		if (op === 'createShift') {
			shiftCreates += 1;
			if (shiftCreates === 2) {
				throw new Error('Water station shift failed during publish');
			}
		}
	});

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-draft-publish-retry',
				eventDetails: {
					title: 'Winter Solstice Ride',
					slug: 'winter-solstice-ride',
					eventTypeSlug: 'ride',
					status: 'draft',
					eventStart: '2026-12-01T08:00',
					eventEnd: '2026-12-01T12:00',
					timezone: 'UTC'
				},
				currentStatus: 'draft',
				targetStatus: 'published',
				opportunities: structuredClone(idLessOpportunities),
				customQuestions: [],
				eventEmails: [],
				persistedSnapshot: sharedSnapshot,
				onCheckpoint(cp) {
					latestCheckpointStatus = cp.status;
				},
				api
			}),
		/Water station shift failed during publish/
	);

	// Event must NOT be prematurely promoted to 'published' while child writes failed
	assert.equal(
		calls.filter((c) => c.op === 'updateEvent').length,
		0,
		'Draft event is not promoted to published when a child write fails'
	);
	assert.equal(latestCheckpointStatus, 'draft');
	assert.equal(tables.opportunities.size, 2);
	assert.equal(tables.shifts.size, 1);
	assert.equal(sharedSnapshot.opportunityIdByLocalId.has(''), false);
	assert.equal(sharedSnapshot.shiftIdByLocalId.has(''), false);

	// Retry publishing with fresh clones of the id-less roles/shifts
	setFailRule(null);
	const published = await reconcileVolunteerEventGraph({
		eventId: 'event-draft-publish-retry',
		eventDetails: {
			title: 'Winter Solstice Ride',
			slug: 'winter-solstice-ride',
			eventTypeSlug: 'ride',
			status: 'draft',
			eventStart: '2026-12-01T08:00',
			eventEnd: '2026-12-01T12:00',
			timezone: 'UTC'
		},
		currentStatus: 'draft',
		targetStatus: 'published',
		opportunities: structuredClone(idLessOpportunities),
		customQuestions: [],
		eventEmails: [],
		persistedSnapshot: sharedSnapshot,
		onCheckpoint(cp) {
			latestCheckpointStatus = cp.status;
		},
		api
	});

	assert.equal(tables.opportunities.size, 2, 'No duplicate roles even when inputs had empty IDs');
	assert.equal(tables.shifts.size, 2, 'No duplicate shifts even when inputs had empty IDs');
	assert.equal(published.eventDetails.status, 'published');
	assert.equal(latestCheckpointStatus, 'published');
	const updateEventCalls = calls.filter((c) => c.op === 'updateEvent');
	assert.equal(updateEventCalls.length, 1);
	assert.equal(updateEventCalls[0].body.status, 'published');
});

test('reconcileVolunteerEventGraph preserves client UUIDs for primary-key idempotency across post-commit timeouts and stateless retries', async () => {
	const { tables, api } = createStatefulMockApi();

	const eventDetails = {
		title: 'UUID Idempotent Rally',
		slug: 'uuid-idempotent-rally',
		eventTypeSlug: 'ride',
		status: 'draft',
		eventStart: '2026-12-15T08:00',
		eventEnd: '2026-12-15T12:00',
		timezone: 'UTC',
		locationName: 'Downtown Plaza',
		locationAddress: '10 Plaza Way'
	};

	const draftRole = createDraftOpportunity(eventDetails, [{ value: 'marshal', label: 'Marshal' }], {
		title: 'Intersection Marshal',
		shifts: [
			createDraftShift(eventDetails, {
				startsAt: '2026-12-15T08:00',
				endsAt: '2026-12-15T10:00',
				capacity: '4'
			}),
			createDraftShift(eventDetails, {
				startsAt: '2026-12-15T10:00',
				endsAt: '2026-12-15T12:00',
				capacity: '4'
			})
		]
	});
	const draftQuestion = createDraftQuestion({
		label: 'Walkie-talkie experience?',
		opportunityId: draftRole.id
	});
	const draftEmail = createDraftEmailTemplate({
		emailType: 'reminder',
		sendOffsetMinutes: 1440,
		subject: 'Marshal briefing',
		body: 'Arrive 15 minutes early.'
	});

	// Simulate a network outage right AFTER the 2nd shift POST committed to Postgres,
	// so neither onCheckpoint nor persistedSnapshot observed the 2nd shift response while offline.
	let networkOffline = false;
	let secondShiftCommitted = false;
	const flakyPostCommitApi = {
		...api,
		getShift: async (id) => {
			if (networkOffline) {
				throw new Error('Network connection reset after shift commit');
			}
			return api.getShift(id);
		},
		createShift: async (body) => {
			if (!secondShiftCommitted && body?.id === draftRole.shifts[1].id) {
				secondShiftCommitted = true;
				await api.createShift(body);
				networkOffline = true;
				throw new Error('Network connection reset after shift commit');
			}
			return api.createShift(body);
		}
	};

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-uuid-idempotent',
				eventDetails,
				targetStatus: 'draft',
				opportunities: structuredClone([draftRole]),
				customQuestions: structuredClone([draftQuestion]),
				eventEmails: structuredClone([draftEmail]),
				// Omit persistedSnapshot sharing completely to prove PK-level idempotency
				persistedSnapshot: createPersistedSnapshot(),
				api: flakyPostCommitApi
			}),
		/Network connection reset after shift commit/
	);

	// Role + both shifts were committed in DB with their exact client UUIDs before the response dropped
	assert.equal(tables.opportunities.size, 1);
	assert.equal(tables.shifts.size, 2);
	assert.equal(tables.opportunities.has(draftRole.id), true);
	assert.equal(tables.shifts.has(draftRole.shifts[0].id), true);
	assert.equal(tables.shifts.has(draftRole.shifts[1].id), true);

	// Network comes back online; retry with a brand-new empty persistedSnapshot (worst-case lost checkpoint)
	networkOffline = false;
	const updatedRole = structuredClone(draftRole);
	updatedRole.title = 'Lead Intersection Marshal';
	updatedRole.shifts[1].capacity = '6';

	const recovered = await reconcileVolunteerEventGraph({
		eventId: 'event-uuid-idempotent',
		eventDetails,
		targetStatus: 'published',
		opportunities: [updatedRole],
		customQuestions: structuredClone([draftQuestion]),
		eventEmails: structuredClone([draftEmail]),
		persistedSnapshot: createPersistedSnapshot(),
		api: flakyPostCommitApi
	});

	assert.equal(tables.opportunities.size, 1, 'Zero duplicate roles even without shared snapshot');
	assert.equal(tables.shifts.size, 2, 'Zero duplicate shifts after post-commit network timeout');
	assert.equal(tables.questions.size, 1);
	assert.equal(tables.emails.size, 1);
	assert.equal(tables.opportunities.get(draftRole.id)?.title, 'Lead Intersection Marshal');
	assert.equal(tables.shifts.get(draftRole.shifts[1].id)?.capacity, 6);
	assert.equal(recovered.opportunities[0].id, draftRole.id);
	assert.equal(recovered.opportunities[0].shifts[1].id, draftRole.shifts[1].id);
});

test('reconcileVolunteerEventGraph detaches questions when a partially created role is removed before retry', async () => {
	const { tables, setFailRule, api } = createStatefulMockApi();
	let snapshot = createPersistedSnapshot();

	const eventDetails = {
		title: 'Mid-Save Edit Retry',
		slug: 'mid-save-edit-retry',
		eventTypeSlug: 'ride',
		status: 'draft',
		eventStart: '2026-12-20T09:00',
		eventEnd: '2026-12-20T12:00',
		timezone: 'UTC'
	};

	let opportunities = [
		{
			id: 'local-role-temp',
			title: 'Temporary Role',
			opportunityType: 'marshal',
			shifts: [
				{
					id: 'local-shift-temp-1',
					startsAt: '2026-12-20T09:00',
					endsAt: '2026-12-20T10:30',
					timezone: 'UTC'
				},
				{
					id: 'local-shift-temp-2',
					startsAt: '2026-12-20T10:30',
					endsAt: '2026-12-20T12:00',
					timezone: 'UTC'
				}
			]
		}
	];
	let questions = [
		{
			id: 'local-question-keep',
			fieldKey: 'emergency-note',
			label: 'Any medical notes?',
			fieldType: 'text',
			isRequired: false,
			optionsRaw: '',
			opportunityId: 'local-role-temp'
		}
	];

	let shiftAttempts = 0;
	setFailRule((op) => {
		if (op === 'createShift') {
			shiftAttempts += 1;
			if (shiftAttempts === 2) {
				throw new Error('Second shift failed');
			}
		}
	});

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-remove-partial-role',
				eventDetails,
				targetStatus: 'draft',
				opportunities,
				customQuestions: questions,
				eventEmails: [],
				persistedSnapshot: snapshot,
				onCheckpoint(cp) {
					opportunities = cp.opportunities;
					questions = cp.customQuestions;
					snapshot = cp.persistedSnapshot;
				},
				api
			}),
		/Second shift failed/
	);

	assert.equal(tables.opportunities.size, 1);
	assert.equal(tables.shifts.size, 1);

	// Before retrying, user removes the partially created role (even if question still carried old local ID)
	setFailRule(null);
	const afterRetry = await reconcileVolunteerEventGraph({
		eventId: 'event-remove-partial-role',
		eventDetails,
		targetStatus: 'draft',
		opportunities: [],
		customQuestions: [{ ...questions[0], opportunityId: 'local-role-temp' }],
		eventEmails: [],
		persistedSnapshot: snapshot,
		api
	});

	assert.equal(tables.opportunities.size, 0, 'Partially created role cleaned up on retry');
	assert.equal(tables.shifts.size, 0, 'Partially created shift cleaned up on retry');
	assert.equal(
		tables.questions.size,
		1,
		'Question detached before role delete instead of cascading'
	);
	assert.equal(afterRetry.customQuestions[0].opportunityId, '');
});

test('reconcileVolunteerEventGraph recovers committed child inserts after lost POST and failed recovery GET when removed before retry', async () => {
	const { tables, api } = createStatefulMockApi();

	const eventDetails = {
		title: 'Solstice Night Ride',
		slug: 'solstice-night-ride',
		eventTypeSlug: 'ride',
		status: 'draft',
		eventStart: '2026-12-21T18:00',
		eventEnd: '2026-12-21T22:00',
		timezone: 'UTC',
		locationName: 'Riverfront Park',
		locationAddress: '200 River Rd'
	};

	const marshalRole = createDraftOpportunity(
		eventDetails,
		[{ value: 'marshal', label: 'Marshal' }],
		{
			title: 'Course Marshal',
			shifts: [
				createDraftShift(eventDetails, {
					startsAt: '2026-12-21T18:00',
					endsAt: '2026-12-21T20:00',
					capacity: '4',
					notes: 'Wave 1'
				}),
				createDraftShift(eventDetails, {
					startsAt: '2026-12-21T20:00',
					endsAt: '2026-12-21T22:00',
					capacity: '4',
					notes: 'Ambiguous Wave 2'
				})
			]
		}
	);
	const removedShiftId = marshalRole.shifts[1].id;

	const hospitalityRole = createDraftOpportunity(
		eventDetails,
		[{ value: 'hospitality', label: 'Hospitality' }],
		{
			title: 'Hot Cocoa Station',
			shifts: [
				createDraftShift(eventDetails, {
					startsAt: '2026-12-21T18:30',
					endsAt: '2026-12-21T21:30',
					capacity: '3',
					notes: 'Warm drinks'
				})
			]
		}
	);

	const question1 = createDraftQuestion({
		label: 'Reflective vest size',
		fieldType: 'select',
		optionsRaw: 'S\nM\nL',
		opportunityId: marshalRole.id
	});
	const reminderEmail = createDraftEmailTemplate({
		emailType: 'reminder',
		sendOffsetMinutes: 720,
		subject: 'Night ride check-in details',
		body: 'Bring lights and layers.'
	});

	let workingOpportunities = structuredClone([marshalRole, hospitalityRole]);
	let workingQuestions = structuredClone([question1]);
	let workingEmails = structuredClone([reminderEmail]);
	let snapshot = createPersistedSnapshot();
	let sawAmbiguousCheckpoint = false;

	// Phase 1: Shift 2 commits on the server, then POST response is lost AND recovery GET fails.
	let networkOffline = false;
	let shift2Committed = false;
	let tempRoleCommitted = false;
	/** @type {string} */
	let tempRoleId = '';

	const flakyApi = {
		...api,
		listOpportunities: async (options) => {
			if (networkOffline) throw new Error('Offline during listOpportunities');
			return api.listOpportunities(options);
		},
		getOpportunity: async (id) => {
			if (networkOffline) throw new Error('Offline during recovery getOpportunity');
			return api.getOpportunity(id);
		},
		createOpportunity: async (body) => {
			if (tempRoleId && !tempRoleCommitted && body?.id === tempRoleId) {
				tempRoleCommitted = true;
				await api.createOpportunity(body);
				networkOffline = true;
				throw new Error('Lost POST response after committing role');
			}
			return api.createOpportunity(body);
		},
		listShifts: async (options) => {
			if (networkOffline) throw new Error('Offline during listShifts');
			return api.listShifts(options);
		},
		getShift: async (id) => {
			if (networkOffline) throw new Error('Offline during recovery getShift');
			return api.getShift(id);
		},
		createShift: async (body) => {
			if (!shift2Committed && body?.id === removedShiftId) {
				shift2Committed = true;
				await api.createShift(body);
				networkOffline = true;
				throw new Error('Lost POST response after committing shift');
			}
			return api.createShift(body);
		}
	};

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-ambiguous-remove-retry',
				eventDetails,
				currentStatus: 'draft',
				targetStatus: 'draft',
				opportunities: workingOpportunities,
				customQuestions: workingQuestions,
				eventEmails: workingEmails,
				persistedSnapshot: snapshot,
				onCheckpoint(cp) {
					workingOpportunities = cp.opportunities;
					workingQuestions = cp.customQuestions;
					workingEmails = cp.eventEmails;
					snapshot = cp.persistedSnapshot;
					if (cp.persistedSnapshot.ambiguousShifts?.has(removedShiftId)) {
						sawAmbiguousCheckpoint = true;
					}
				},
				api: flakyApi
			}),
		/Lost POST response after committing shift/
	);

	// Shift 2 IS committed in DB, even though neither POST nor recovery GET succeeded
	assert.equal(tables.opportunities.size, 1);
	assert.equal(tables.shifts.size, 2);
	assert.equal(tables.shifts.has(removedShiftId), true);
	assert.equal(sawAmbiguousCheckpoint, true, 'Ambiguous write emitted a recovery checkpoint');

	// User removes the failed Shift 2, edits Shift 1 capacity, adds a replacement Shift 3, and retries
	const replacementShift = createDraftShift(eventDetails, {
		startsAt: '2026-12-21T20:30',
		endsAt: '2026-12-21T22:00',
		capacity: '5',
		notes: 'Closing Sweep'
	});
	workingOpportunities = workingOpportunities.map((opp) =>
		opp.id === marshalRole.id
			? {
					...opp,
					shifts: [
						{ ...opp.shifts[0], capacity: '6' },
						...opp.shifts.slice(1).filter((s) => s.id !== removedShiftId),
						replacementShift
					]
				}
			: opp
	);

	networkOffline = false;
	const afterShiftRetry = await reconcileVolunteerEventGraph({
		eventId: 'event-ambiguous-remove-retry',
		eventDetails,
		currentStatus: 'draft',
		targetStatus: 'draft',
		opportunities: workingOpportunities,
		customQuestions: workingQuestions,
		eventEmails: workingEmails,
		persistedSnapshot: snapshot,
		onCheckpoint(cp) {
			workingOpportunities = cp.opportunities;
			workingQuestions = cp.customQuestions;
			workingEmails = cp.eventEmails;
			snapshot = cp.persistedSnapshot;
		},
		api: flakyApi
	});

	assert.equal(tables.shifts.has(removedShiftId), false, 'Removed ambiguous shift was deleted');
	assert.equal(tables.opportunities.size, 2, 'Submitted 2 roles persisted with zero duplicates');
	assert.equal(tables.shifts.size, 3, 'Submitted 3 shifts persisted with zero orphans/duplicates');
	assert.equal(tables.shifts.get(marshalRole.shifts[0].id)?.capacity, 6);
	assert.equal(tables.shifts.has(replacementShift.id), true);
	assert.equal(tables.questions.size, 1);
	assert.equal(tables.emails.size, 1);
	assert.deepEqual(
		afterShiftRetry.opportunities.find((o) => o.id === marshalRole.id)?.shifts.map((s) => s.id),
		[marshalRole.shifts[0].id, replacementShift.id]
	);

	// Phase 2: User adds a 3rd role + role-scoped question; Role 3 commits, loses POST + recovery GET,
	// then user removes Role 3 (keeping the detached question) before retrying publish.
	const tempRole = createDraftOpportunity(eventDetails, [{ value: 'other', label: 'Other' }], {
		title: 'Temporary Booth',
		shifts: [
			createDraftShift(eventDetails, {
				startsAt: '2026-12-21T19:00',
				endsAt: '2026-12-21T21:00',
				capacity: '2'
			})
		]
	});
	tempRoleId = tempRole.id;
	const questionOnTempRole = createDraftQuestion({
		label: 'Can you bring a folding table?',
		opportunityId: tempRole.id
	});

	workingOpportunities = [...afterShiftRetry.opportunities, tempRole];
	workingQuestions = [...afterShiftRetry.customQuestions, questionOnTempRole];
	workingEmails = afterShiftRetry.eventEmails;
	snapshot = afterShiftRetry.persistedSnapshot;
	let sawAmbiguousRoleCheckpoint = false;

	await assert.rejects(
		() =>
			reconcileVolunteerEventGraph({
				eventId: 'event-ambiguous-remove-retry',
				eventDetails,
				currentStatus: 'draft',
				targetStatus: 'published',
				opportunities: workingOpportunities,
				customQuestions: workingQuestions,
				eventEmails: workingEmails,
				persistedSnapshot: snapshot,
				onCheckpoint(cp) {
					workingOpportunities = cp.opportunities;
					workingQuestions = cp.customQuestions;
					workingEmails = cp.eventEmails;
					snapshot = cp.persistedSnapshot;
					if (cp.persistedSnapshot.ambiguousOpportunities?.has(tempRole.id)) {
						sawAmbiguousRoleCheckpoint = true;
					}
				},
				api: flakyApi
			}),
		/Lost POST response after committing role/
	);

	assert.equal(tables.opportunities.has(tempRole.id), true, 'Ambiguous role committed in DB');
	assert.equal(
		sawAmbiguousRoleCheckpoint,
		true,
		'Ambiguous role checkpointed even when publish status update was deferred'
	);

	// User removes Temporary Booth (clearing question opportunityId like removeOpportunity in editor) and retries publish
	workingOpportunities = workingOpportunities.filter((opp) => opp.id !== tempRole.id);
	workingQuestions = workingQuestions.map((q) =>
		q.opportunityId === tempRole.id ? { ...q, opportunityId: '' } : q
	);
	networkOffline = false;

	const publishedResult = await reconcileVolunteerEventGraph({
		eventId: 'event-ambiguous-remove-retry',
		eventDetails,
		currentStatus: 'draft',
		targetStatus: 'published',
		opportunities: workingOpportunities,
		customQuestions: workingQuestions,
		eventEmails: workingEmails,
		persistedSnapshot: snapshot,
		api: flakyApi
	});

	assert.equal(
		tables.opportunities.has(tempRole.id),
		false,
		'Removed ambiguous role was deleted rather than orphaned'
	);
	assert.deepEqual(
		Array.from(tables.opportunities.keys()).sort(),
		[marshalRole.id, hospitalityRole.id].sort(),
		'Persisted opportunities match exact submitted roster'
	);
	assert.deepEqual(
		Array.from(tables.shifts.keys()).sort(),
		[marshalRole.shifts[0].id, replacementShift.id, hospitalityRole.shifts[0].id].sort(),
		'Persisted shifts match exact submitted roster'
	);
	assert.equal(tables.questions.size, 2);
	assert.equal(tables.questions.get(questionOnTempRole.id)?.opportunity_id, null);
	assert.equal(tables.emails.size, 1);
	assert.equal(publishedResult.eventDetails.status, 'published');
	assert.equal(publishedResult.opportunities.length, 2);
	assert.equal(publishedResult.customQuestions.length, 2);
});

test('reconcileVolunteerEventGraph durably recovers removed ambiguous writes across localStorage journal, offline retries, and question/email replacements', async () => {
	const { tables, api } = createStatefulMockApi();

	// Install a mock browser localStorage to verify durable write-ahead serialization
	/** @type {Map<string, string>} */
	const storageBacking = new Map();
	const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (/** @type {string} */ k) => storageBacking.get(k) ?? null,
			setItem: (/** @type {string} */ k, /** @type {string} */ v) => {
				storageBacking.set(k, String(v));
			},
			removeItem: (/** @type {string} */ k) => {
				storageBacking.delete(k);
			}
		}
	});

	try {
		const eventId = 'event-durable-journal-recovery';
		const eventDetails = {
			title: 'Durable Journal Cleanup',
			slug: 'durable-journal-cleanup',
			eventTypeSlug: 'cleanup',
			status: 'draft',
			eventStart: '2026-12-28T09:00',
			eventEnd: '2026-12-28T12:00',
			timezone: 'UTC'
		};

		// Seed a sent immediate broadcast in DB to verify sent history is never touched
		tables.emails.set('sent-broadcast-1', {
			id: 'sent-broadcast-1',
			event_id: eventId,
			email_type: 'immediate',
			last_sent_at: '2026-12-20T10:00:00.000Z',
			subject: 'Broadcast history',
			body: 'Already sent'
		});

		const ambigQuestion = createDraftQuestion({
			fieldKey: 'glove-size',
			label: 'Glove size',
			fieldType: 'text'
		});
		const ambigEmail = createDraftEmailTemplate({
			emailType: 'reminder',
			sendOffsetMinutes: 1440,
			subject: 'Cleanup reminder',
			body: 'Bring water bottle.'
		});

		let networkOffline = false;
		let questionCommitted = false;
		let emailCommitted = false;

		// Omit list* methods completely so recovery relies purely on durable journal + get*
		const getOnlyFlakyApi = {
			updateEvent: api.updateEvent,
			getOpportunity: api.getOpportunity,
			createOpportunity: api.createOpportunity,
			updateOpportunity: api.updateOpportunity,
			deleteOpportunity: api.deleteOpportunity,
			getShift: api.getShift,
			createShift: api.createShift,
			updateShift: api.updateShift,
			deleteShift: api.deleteShift,
			getQuestion: async (id) => {
				if (networkOffline) throw new Error('Still offline reading question');
				return api.getQuestion(id);
			},
			createQuestion: async (body) => {
				if (!questionCommitted && body?.id === ambigQuestion.id) {
					questionCommitted = true;
					await api.createQuestion(body);
					networkOffline = true;
					throw new Error('Lost POST response after committing question');
				}
				return api.createQuestion(body);
			},
			updateQuestion: api.updateQuestion,
			deleteQuestion: api.deleteQuestion,
			getEmail: async (id) => {
				if (networkOffline) throw new Error('Still offline reading email');
				return api.getEmail(id);
			},
			createEmail: async (body) => {
				if (!emailCommitted && body?.id === ambigEmail.id) {
					emailCommitted = true;
					await api.createEmail(body);
					networkOffline = true;
					throw new Error('Lost POST response after committing email');
				}
				return api.createEmail(body);
			},
			updateEmail: api.updateEmail,
			deleteEmail: api.deleteEmail
		};

		// Attempt 1: Question commits, POST response + recovery GET fail
		await assert.rejects(
			() =>
				reconcileVolunteerEventGraph({
					eventId,
					eventDetails,
					targetStatus: 'draft',
					opportunities: [],
					customQuestions: [ambigQuestion],
					eventEmails: [ambigEmail],
					persistedSnapshot: createPersistedSnapshot(),
					api: getOnlyFlakyApi
				}),
			/Lost POST response after committing question/
		);

		assert.equal(tables.questions.has(ambigQuestion.id), true);
		assert.equal(
			storageBacking.has(`3fp:volunteer-ambiguous-writes:v1:${eventId}`),
			true,
			'Ambiguous write persisted to localStorage journal'
		);

		// User removes ambigQuestion, adds a brand-new question with the SAME fieldKey ('glove-size'),
		// and retries while network is STILL offline: must fail without forgetting ambigQuestion!
		const replacementQuestion = createDraftQuestion({
			fieldKey: 'glove-size',
			label: 'Glove size',
			fieldType: 'select',
			optionsRaw: 'S\nM\nL'
		});

		await assert.rejects(
			() =>
				reconcileVolunteerEventGraph({
					eventId,
					eventDetails,
					targetStatus: 'draft',
					opportunities: [],
					customQuestions: [replacementQuestion],
					eventEmails: [ambigEmail],
					// Fresh empty snapshot (stateless retry)
					persistedSnapshot: createPersistedSnapshot(),
					api: getOnlyFlakyApi
				}),
			/Still offline reading question/
		);

		assert.equal(
			storageBacking.has(`3fp:volunteer-ambiguous-writes:v1:${eventId}`),
			true,
			'Journal entry retained when recovery read fails while still offline'
		);

		// Attempt 3: Network recovers for question cleanup + replacement, then ambigEmail commits + drops
		networkOffline = false;
		await assert.rejects(
			() =>
				reconcileVolunteerEventGraph({
					eventId,
					eventDetails,
					targetStatus: 'draft',
					opportunities: [],
					customQuestions: [replacementQuestion],
					eventEmails: [ambigEmail],
					persistedSnapshot: createPersistedSnapshot(),
					api: getOnlyFlakyApi
				}),
			/Lost POST response after committing email/
		);

		assert.equal(
			tables.questions.has(ambigQuestion.id),
			false,
			'Ambiguous removed question deleted before inserting replacement with same field_key'
		);
		assert.equal(tables.questions.has(replacementQuestion.id), true);
		assert.equal(tables.emails.has(ambigEmail.id), true);

		// Attempt 4: User removes ambigEmail before final retry; network recovers
		networkOffline = false;
		await reconcileVolunteerEventGraph({
			eventId,
			eventDetails,
			targetStatus: 'published',
			opportunities: [],
			customQuestions: [replacementQuestion],
			eventEmails: [
				{
					id: 'sent-broadcast-1',
					emailType: 'immediate',
					lastSentAt: '2026-12-20T10:00:00.000Z',
					subject: 'Broadcast history',
					body: 'Already sent'
				}
			],
			persistedSnapshot: createPersistedSnapshot(),
			api: getOnlyFlakyApi
		});

		assert.equal(tables.emails.has(ambigEmail.id), false, 'Removed ambiguous email deleted');
		assert.equal(
			tables.emails.has('sent-broadcast-1'),
			true,
			'Sent immediate broadcast history preserved'
		);
		assert.equal(tables.questions.size, 1);
		assert.equal(
			storageBacking.has(`3fp:volunteer-ambiguous-writes:v1:${eventId}`),
			false,
			'Durable journal cleaned up once all ambiguous writes are reconciled'
		);

		// Attempt 5 & 6: Pre-existing role gets an ambiguous shift (commit + lost POST + failed GET),
		// then user removes that shift and retries with a stateless empty snapshot and get*-only API
		const persistedRole = createDraftOpportunity(
			eventDetails,
			[{ value: 'cleanup', label: 'Cleanup' }],
			{
				title: 'Trail Sweep',
				shifts: [
					createDraftShift(eventDetails, {
						startsAt: '2026-12-28T09:00',
						endsAt: '2026-12-28T10:30',
						capacity: '4'
					})
				]
			}
		);
		const ambigExtraShift = createDraftShift(eventDetails, {
			startsAt: '2026-12-28T10:30',
			endsAt: '2026-12-28T12:00',
			capacity: '4'
		});
		const initialRoleRes = await reconcileVolunteerEventGraph({
			eventId,
			eventDetails,
			targetStatus: 'published',
			opportunities: [persistedRole],
			customQuestions: [replacementQuestion],
			eventEmails: [],
			persistedSnapshot: createPersistedSnapshot(),
			api: getOnlyFlakyApi
		});

		let shiftCommittedOnce = false;
		const shiftFlakyGetOnlyApi = {
			...getOnlyFlakyApi,
			getShift: async (id) => {
				if (networkOffline) throw new Error('Still offline reading shift');
				return api.getShift(id);
			},
			createShift: async (body) => {
				if (!shiftCommittedOnce && body?.id === ambigExtraShift.id) {
					shiftCommittedOnce = true;
					await api.createShift(body);
					networkOffline = true;
					throw new Error('Lost POST response after committing shift');
				}
				return api.createShift(body);
			}
		};

		await assert.rejects(
			() =>
				reconcileVolunteerEventGraph({
					eventId,
					eventDetails,
					targetStatus: 'published',
					opportunities: [
						{
							...persistedRole,
							shifts: [...persistedRole.shifts, ambigExtraShift]
						}
					],
					customQuestions: [replacementQuestion],
					eventEmails: [],
					persistedSnapshot: initialRoleRes.persistedSnapshot,
					api: shiftFlakyGetOnlyApi
				}),
			/Lost POST response after committing shift/
		);
		assert.equal(tables.shifts.has(ambigExtraShift.id), true);

		networkOffline = false;
		await reconcileVolunteerEventGraph({
			eventId,
			eventDetails,
			targetStatus: 'published',
			opportunities: [persistedRole],
			customQuestions: [replacementQuestion],
			eventEmails: [],
			// Stateless empty snapshot — parent role must be hydrated via getOpportunity so ambigExtraShift is deleted
			persistedSnapshot: createPersistedSnapshot(),
			api: shiftFlakyGetOnlyApi
		});
		assert.equal(
			tables.shifts.has(ambigExtraShift.id),
			false,
			'Stateless get*-only retry deleted removed ambiguous shift on pre-existing role'
		);
		assert.deepEqual(Array.from(tables.shifts.keys()), [persistedRole.shifts[0].id]);
		assert.equal(storageBacking.has(`3fp:volunteer-ambiguous-writes:v1:${eventId}`), false);
	} finally {
		if (originalDescriptor) {
			Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
		} else {
			Reflect.deleteProperty(globalThis, 'localStorage');
		}
	}
});
