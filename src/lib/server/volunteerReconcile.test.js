import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createPersistedSnapshot,
	findDeletedPublishedEntities,
	reconcileVolunteerEventGraph
} from '#lib/volunteer/reconcile.js';
import { mergeVolunteerAiDraft } from '#lib/components/volunteer/ai-draft.js';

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
