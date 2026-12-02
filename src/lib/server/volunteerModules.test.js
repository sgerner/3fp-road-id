import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { VOLUNTEER_PORTAL_PATH } from '../email/branding.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.join(repoRoot, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const volunteersModule = await import('../services/volunteers.js');
const mergeTagsModule = await import('../volunteer/merge-tags.js');

const mergeTagsPath = path.join(repoRoot, 'src/lib/volunteer/merge-tags.js');
const communicationsStepPath = path.join(
	repoRoot,
	'src/lib/components/volunteer/CommunicationsStep.svelte'
);
const volunteerNewPagePath = path.join(repoRoot, 'src/routes/volunteer/new/+page.svelte');

test('volunteers.js exports only the 34 active client wrappers', async () => {
	const expectedExports = [
		'createVolunteerCustomQuestion',
		'createVolunteerEvent',
		'createVolunteerEventEmail',
		'createVolunteerOpportunity',
		'createVolunteerShift',
		'createVolunteerSignup',
		'createVolunteerSignupResponse',
		'createVolunteerSignupShift',
		'deleteVolunteerCustomQuestion',
		'deleteVolunteerEvent',
		'deleteVolunteerEventEmail',
		'deleteVolunteerOpportunity',
		'deleteVolunteerShift',
		'deleteVolunteerSignupResponse',
		'deleteVolunteerSignupShift',
		'getVolunteerCustomQuestion',
		'getVolunteerEvent',
		'getVolunteerEventEmail',
		'getVolunteerOpportunity',
		'getVolunteerShift',
		'listVolunteerCustomQuestions',
		'listVolunteerEventEmails',
		'listVolunteerEvents',
		'listVolunteerOpportunities',
		'listVolunteerShifts',
		'saveVolunteerEventGraph',
		'updateVolunteerCustomQuestion',
		'updateVolunteerEvent',
		'updateVolunteerEventEmail',
		'updateVolunteerOpportunity',
		'updateVolunteerShift',
		'updateVolunteerSignup',
		'updateVolunteerSignupResponse',
		'updateVolunteerSignupShift'
	];

	assert.deepEqual(Object.keys(volunteersModule).sort(), expectedExports);

	const removedExports = [
		'VOLUNTEER_TABLES',
		'callVolunteerApi',
		'volunteerEventsApi',
		'volunteerOpportunitiesApi',
		'volunteerShiftsApi',
		'volunteerSignupsApi',
		'volunteerSignupShiftsApi',
		'volunteerCustomQuestionsApi',
		'volunteerSignupResponsesApi',
		'volunteerEventEmailsApi',
		'listVolunteerSignups',
		'getVolunteerSignup',
		'deleteVolunteerSignup',
		'listVolunteerSignupShifts',
		'getVolunteerSignupShift',
		'listVolunteerSignupResponses',
		'getVolunteerSignupResponse',
		'volunteerApi'
	];
	for (const removedName of removedExports) {
		assert.equal(
			Object.hasOwn(volunteersModule, removedName),
			false,
			`expected ${removedName} not to be exported from volunteers.js`
		);
	}

	const requests = [];
	const mockFetch = async (url, init) => {
		requests.push({ url, init });
		return new Response(JSON.stringify({ data: [{ id: 'evt-1' }] }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	};

	const result = await volunteersModule.listVolunteerEvents({
		fetch: mockFetch,
		query: { slug: 'spring-ride' }
	});
	assert.deepEqual(result, { data: [{ id: 'evt-1' }] });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, '/api/v1/volunteer-events?slug=spring-ride');
	assert.equal(requests[0].init.method, 'GET');
});

test('merge-tags.js exports only the 7 active helpers/constants and keeps portal URLs intact', async () => {
	const expectedExports = [
		'VOLUNTEER_MERGE_TAGS',
		'buildShiftCalendarBlocks',
		'createMergeContext',
		'createPreviewContext',
		'getMergeTagExample',
		'renderEmailBody',
		'renderSubject'
	];

	assert.deepEqual(Object.keys(mergeTagsModule).sort(), expectedExports);
	assert.equal(Object.hasOwn(mergeTagsModule, 'VOLUNTEER_PORTAL_PATH'), false);

	const mergeTagsSource = await readFile(mergeTagsPath, 'utf8');
	assert.doesNotMatch(mergeTagsSource, /\bbuildHostContactBlock\b/);
	assert.doesNotMatch(mergeTagsSource, /\bbuildHostContactText\b/);

	const context = mergeTagsModule.createMergeContext({
		origin: 'https://3fp.org/',
		event: {
			slug: 'tempe-cleanup',
			title: 'Tempe Cleanup',
			hostName: 'Tempe Crew',
			contactEmail: 'crew@3fp.org'
		},
		opportunities: [
			{
				id: 'opp-1',
				title: 'Course Marshal',
				shifts: [
					{
						id: 'shift-1',
						title: 'Morning Shift',
						startsAt: '2026-05-01T15:00:00Z',
						endsAt: '2026-05-01T18:00:00Z'
					}
				]
			}
		],
		assignments: [{ id: 'assign-42', shiftId: 'shift-1' }]
	});

	assert.equal(context.portalUrl, `https://3fp.org${VOLUNTEER_PORTAL_PATH}`);
	assert.equal(context.shiftDetails.length, 1);
	assert.equal(
		context.shiftDetails[0].confirmUrl,
		`https://3fp.org${VOLUNTEER_PORTAL_PATH}/assign-42/confirm`
	);
	assert.equal(
		context.shiftDetails[0].cancelUrl,
		`https://3fp.org${VOLUNTEER_PORTAL_PATH}/assign-42/cancel`
	);
	assert.deepEqual(context.host, {
		name: 'Tempe Crew',
		email: 'crew@3fp.org',
		phone: '',
		website: ''
	});
});

test('CommunicationsStep.svelte and volunteer/new/+page.svelte drop dead helpers and compile cleanly', async () => {
	const [communicationsSource, newPageSource] = await Promise.all([
		readFile(communicationsStepPath, 'utf8'),
		readFile(volunteerNewPagePath, 'utf8')
	]);

	for (const deadHelper of ['parseOptions', 'isSentEmailOpen', 'isMergePreviewOpen']) {
		assert.doesNotMatch(
			communicationsSource,
			new RegExp(`\\b${deadHelper}\\b`),
			`expected ${deadHelper} to be removed from CommunicationsStep.svelte`
		);
	}
	assert.match(communicationsSource, /\blet openMergePreviews = \{\};/);
	assert.match(communicationsSource, /\blet openSentEmails = \{\};/);

	assert.doesNotMatch(
		newPageSource,
		/\bnormalizeArray\b/,
		'expected normalizeArray to be removed from src/routes/volunteer/new/+page.svelte'
	);
	assert.match(newPageSource, /\bensureArray\b/);

	const communicationsClient = compile(communicationsSource, {
		filename: communicationsStepPath,
		generate: 'client'
	});
	const communicationsServer = compile(communicationsSource, {
		filename: communicationsStepPath,
		generate: 'server'
	});
	assert.ok(communicationsClient.js.code.length > 0);
	assert.ok(communicationsServer.js.code.length > 0);

	const newPageClient = compile(newPageSource, {
		filename: volunteerNewPagePath,
		generate: 'client'
	});
	const newPageServer = compile(newPageSource, {
		filename: volunteerNewPagePath,
		generate: 'server'
	});
	assert.ok(newPageClient.js.code.length > 0);
	assert.ok(newPageServer.js.code.length > 0);
});

test('saveVolunteerEventGraph cleans up committed child rows over /api/v1 when removed after lost POST and failed recovery GET', async () => {
	const { createPersistedSnapshot } = await import('../volunteer/reconcile.js');
	const { createDraftOpportunity, createDraftShift } =
		await import('../components/volunteer/ai-draft.js');

	const opportunitiesDb = new Map();
	const shiftsDb = new Map();

	const eventDetails = {
		title: 'Harbor Cleanup',
		slug: 'harbor-cleanup',
		eventTypeSlug: 'cleanup',
		status: 'draft',
		eventStart: '2026-12-19T08:00',
		eventEnd: '2026-12-19T12:00',
		timezone: 'UTC'
	};

	const roleKeep = createDraftOpportunity(eventDetails, [{ value: 'cleanup', label: 'Cleanup' }], {
		title: 'Dock Crew',
		shifts: [
			createDraftShift(eventDetails, {
				startsAt: '2026-12-19T08:00',
				endsAt: '2026-12-19T10:00',
				capacity: '5'
			}),
			createDraftShift(eventDetails, {
				startsAt: '2026-12-19T10:00',
				endsAt: '2026-12-19T12:00',
				capacity: '5'
			})
		]
	});
	const orphanCandidateShiftId = roleKeep.shifts[1].id;

	let offline = false;
	let droppedShiftResponseOnce = false;

	const mockFetch = async (url, init = {}) => {
		const method = (init.method || 'GET').toUpperCase();
		const parsedUrl = new URL(url, 'https://3fp.org');
		const parts = parsedUrl.pathname.replace(/^\/api\/v1\//, '').split('/');
		const table = parts[0];
		const recordId = parts[1] || '';
		const body = init.body ? JSON.parse(String(init.body)) : null;

		if (offline) {
			throw new TypeError('Failed to fetch');
		}

		if (table === 'volunteer-events' && method === 'PUT') {
			return Response.json({ data: { id: recordId, ...body } });
		}
		if (table === 'volunteer-opportunities') {
			if (method === 'GET' && recordId) {
				return Response.json({ data: opportunitiesDb.get(recordId) ?? null });
			}
			if (method === 'GET') {
				return Response.json({ data: Array.from(opportunitiesDb.values()) });
			}
			if (method === 'POST') {
				const row = { id: body.id, ...body };
				opportunitiesDb.set(row.id, row);
				return Response.json({ data: row }, { status: 201 });
			}
			if (method === 'PUT') {
				const row = { ...opportunitiesDb.get(recordId), ...body, id: recordId };
				opportunitiesDb.set(recordId, row);
				return Response.json({ data: row });
			}
			if (method === 'DELETE') {
				opportunitiesDb.delete(recordId);
				return Response.json({ deleted: [{ id: recordId }] });
			}
		}
		if (table === 'volunteer-opportunity-shifts') {
			if (method === 'GET' && recordId) {
				return Response.json({ data: shiftsDb.get(recordId) ?? null });
			}
			if (method === 'GET') {
				return Response.json({ data: Array.from(shiftsDb.values()) });
			}
			if (method === 'POST') {
				const row = { id: body.id, ...body };
				shiftsDb.set(row.id, row);
				if (!droppedShiftResponseOnce && row.id === orphanCandidateShiftId) {
					droppedShiftResponseOnce = true;
					offline = true;
					throw new TypeError('NetworkError when attempting to fetch resource.');
				}
				return Response.json({ data: row }, { status: 201 });
			}
			if (method === 'PUT') {
				const row = { ...shiftsDb.get(recordId), ...body, id: recordId };
				shiftsDb.set(recordId, row);
				return Response.json({ data: row });
			}
			if (method === 'DELETE') {
				shiftsDb.delete(recordId);
				return Response.json({ deleted: [{ id: recordId }] });
			}
		}
		if (table === 'volunteer-custom-questions' || table === 'volunteer-event-emails') {
			return Response.json({ data: recordId ? null : [] });
		}
		throw new Error(`Unexpected request: ${method} ${url}`);
	};

	let snapshot = createPersistedSnapshot();
	let opportunities = structuredClone([roleKeep]);

	await assert.rejects(
		() =>
			volunteersModule.saveVolunteerEventGraph({
				eventId: 'evt-harbor-1',
				eventDetails,
				currentStatus: 'draft',
				targetStatus: 'draft',
				opportunities,
				customQuestions: [],
				eventEmails: [],
				persistedSnapshot: snapshot,
				onCheckpoint(cp) {
					opportunities = cp.opportunities;
					snapshot = cp.persistedSnapshot;
				},
				apiOptions: { fetch: mockFetch }
			}),
		/NetworkError/
	);

	assert.equal(shiftsDb.has(orphanCandidateShiftId), true, 'Second shift committed before drop');

	// Organizer removes second shift before retrying once connectivity returns
	offline = false;
	opportunities = [
		{
			...opportunities[0],
			shifts: opportunities[0].shifts.filter((s) => s.id !== orphanCandidateShiftId)
		}
	];

	const saved = await volunteersModule.saveVolunteerEventGraph({
		eventId: 'evt-harbor-1',
		eventDetails,
		currentStatus: 'draft',
		targetStatus: 'published',
		opportunities,
		customQuestions: [],
		eventEmails: [],
		persistedSnapshot: snapshot,
		apiOptions: { fetch: mockFetch }
	});

	assert.equal(shiftsDb.has(orphanCandidateShiftId), false, 'Orphaned shift deleted on retry');
	assert.deepEqual(Array.from(shiftsDb.keys()), [roleKeep.shifts[0].id]);
	assert.deepEqual(Array.from(opportunitiesDb.keys()), [roleKeep.id]);
	assert.equal(saved.opportunities.length, 1);
	assert.equal(saved.opportunities[0].shifts.length, 1);
});
