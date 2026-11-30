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
	mergeVolunteerAiDraft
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
			getOpportunity: async (id) => ({
				data: opportunitiesTable.get(id) ?? null
			}),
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
			getShift: async (id) => ({
				data: shiftsTable.get(id) ?? null
			}),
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
			getQuestion: async (id) => ({
				data: questionsTable.get(id) ?? null
			}),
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
			getEmail: async (id) => ({
				data: emailsTable.get(id) ?? null
			}),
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
