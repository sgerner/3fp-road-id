import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';
import { MAIN_ORG_GROUP_ID, MAIN_ORG_GROUP_SLUG, MAIN_ORG_NAME } from '#lib/donations/constants.js';
import {
	VOLUNTEER_EVENT_COLUMNS,
	buildVolunteerExplorerProps,
	normalizeVolunteerEvents
} from '#lib/volunteer/event-utils.js';
import { loadVolunteerDirectoryData } from './volunteerDirectory.js';

const FIXED_NOW = new Date('2026-11-28T18:00:00.000Z');
const EXPECTED_HORIZON_ISO = '2026-11-21T18:00:00.000Z';

/**
 * @param {Record<string, any>} [overrides]
 */
function makeEventRow(overrides = {}) {
	return {
		id: 'event-1',
		slug: 'bike-rodeo-1',
		title: 'Neighborhood Bike Rodeo',
		summary: 'Youth safety skills clinic',
		description: 'Set up cones and fit helmets.',
		event_start: '2026-11-29T16:00:00.000Z',
		event_end: '2026-11-29T19:00:00.000Z',
		timezone: 'America/Phoenix',
		location_name: 'Tempe Beach Park',
		location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		latitude: 33.43,
		longitude: -111.94,
		host_group_id: 'group-1',
		event_type_slug: 'workshop',
		status: 'published',
		max_volunteers: 25,
		extra_unselected_column: 'should-be-stripped',
		...overrides
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function makeGroupRow(overrides = {}) {
	return {
		id: 'group-1',
		slug: 'tempe-bicycle-action-group',
		is_published: true,
		name: 'Tempe Bicycle Action Group',
		tagline: 'Better biking in Tempe',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		logo_url: 'https://example.org/logo.png',
		cover_photo_url: 'https://example.org/cover.jpg',
		website_url: 'https://biketempe.org',
		latitude: 33.4255,
		longitude: -111.94,
		...overrides
	};
}

/**
 * @param {(url: string) => { ok?: boolean, body?: any }} responder
 */
function createFetchMock(responder) {
	/** @type {string[]} */
	const calls = [];

	/** @type {typeof globalThis.fetch} */
	const fetchImpl = async (input) => {
		const url = String(input);
		calls.push(url);
		const reply = responder(url) ?? {};
		const ok = reply.ok ?? true;
		const body = reply.body ?? { data: [], error: null };
		return /** @type {Response} */ (
			/** @type {unknown} */ ({
				ok,
				status: ok ? 200 : 500,
				async json() {
					return body;
				}
			})
		);
	};

	return { fetchImpl, calls };
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 */
async function captureConsole(fn) {
	/** @type {Array<{ level: 'error' | 'warn', args: any[] }>} */
	const logs = [];
	const origError = console.error;
	const origWarn = console.warn;
	console.error = (...args) => {
		logs.push({ level: 'error', args });
	};
	console.warn = (...args) => {
		logs.push({ level: 'warn', args });
	};
	try {
		const result = await fn();
		return { result, logs };
	} finally {
		console.error = origError;
		console.warn = origWarn;
	}
}

test('VOLUNTEER_EVENT_COLUMNS and normalizeVolunteerEvents share the exact 16-column contract', () => {
	assert.equal(VOLUNTEER_EVENT_COLUMNS.length, 16);
	assert.deepEqual(VOLUNTEER_EVENT_COLUMNS, [
		'id',
		'slug',
		'title',
		'summary',
		'description',
		'event_start',
		'event_end',
		'timezone',
		'location_name',
		'location_address',
		'latitude',
		'longitude',
		'host_group_id',
		'event_type_slug',
		'status',
		'max_volunteers'
	]);

	assert.deepEqual(normalizeVolunteerEvents(null), []);
	const normalized = normalizeVolunteerEvents([null, 'bad', makeEventRow()]);
	assert.equal(normalized.length, 1);
	assert.deepEqual(Object.keys(normalized[0]), [...VOLUNTEER_EVENT_COLUMNS]);
	assert.equal('extra_unselected_column' in normalized[0], false);
});

test('buildVolunteerExplorerProps normalizes explorer arrays, fallback keys, and user', () => {
	assert.deepEqual(buildVolunteerExplorerProps(undefined), {
		eventsData: [],
		hostGroupsData: [],
		eventTypesData: [],
		hostOrgsData: [],
		opportunitiesData: [],
		user: null
	});

	const mapped = buildVolunteerExplorerProps({
		events: [{ id: 'ev-1' }, null, undefined, false],
		hostGroups: [null, { id: 'grp-1' }],
		eventTypes: [{ slug: 'ride' }, ''],
		organizations: [{ id: 'org-1' }, null],
		volunteerOpportunities: [{ id: 'opp-1', event_id: 'ev-1' }, undefined],
		user: { id: 'user-42', email: 'rider@example.org' }
	});

	assert.deepEqual(mapped, {
		eventsData: [{ id: 'ev-1' }],
		hostGroupsData: [{ id: 'grp-1' }],
		eventTypesData: [{ slug: 'ride' }],
		hostOrgsData: [{ id: 'org-1' }],
		opportunitiesData: [{ id: 'opp-1', event_id: 'ev-1' }],
		user: { id: 'user-42', email: 'rider@example.org' }
	});
});

test('loadVolunteerDirectoryData (hub options) filters ended events, keeps missing/invalid dates, deduplicates hostGroups, and sets retrievedAt', async () => {
	const eventRows = [
		// Ended by event_end (< now) -> excluded
		makeEventRow({
			id: 'ended-by-end',
			host_group_id: 'ended-only-group',
			event_start: '2026-11-28T15:00:00.000Z',
			event_end: '2026-11-28T17:59:59.000Z'
		}),
		// Ended by event_start when event_end missing -> excluded
		makeEventRow({
			id: 'ended-by-start',
			host_group_id: 'ended-only-group',
			event_start: '2026-11-28T17:00:00.000Z',
			event_end: null
		}),
		// Ongoing (event_start < now, event_end >= now) -> kept
		makeEventRow({
			id: 'ongoing-event',
			host_group_id: 'group-1',
			event_start: '2026-11-28T16:00:00.000Z',
			event_end: '2026-11-28T18:00:00.000Z'
		}),
		// Upcoming with duplicate host_group_id -> kept & deduplicated
		makeEventRow({
			id: 'upcoming-event',
			host_group_id: 'group-1',
			event_start: '2026-11-30T16:00:00.000Z',
			event_end: '2026-11-30T19:00:00.000Z'
		}),
		// Missing dates -> kept
		makeEventRow({
			id: 'missing-dates',
			host_group_id: 'group-2',
			event_start: null,
			event_end: null
		}),
		// Invalid dates -> kept
		makeEventRow({
			id: 'invalid-dates',
			host_group_id: null,
			event_start: 'not-a-date',
			event_end: 'also-invalid'
		})
	];

	const { fetchImpl, calls } = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: eventRows, error: null } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return {
				body: {
					data: [{ id: 'opp-1', event_id: 'ongoing-event' }],
					error: null
				}
			};
		}
		if (url.startsWith('/api/v1/groups?')) {
			return {
				body: {
					data: [makeGroupRow({ id: 'group-1' }), makeGroupRow({ id: 'group-2', slug: 'group-2' })],
					error: null
				}
			};
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return {
				body: {
					data: [
						{
							slug: 'workshop',
							event_type: 'Workshop',
							description: 'Hands-on repair and safety sessions',
							extra: 'ignored'
						}
					],
					error: null
				}
			};
		}
		throw new Error(`Unexpected URL: ${url}`);
	});

	const result = await loadVolunteerDirectoryData(fetchImpl, {
		filterEndedEvents: true,
		abortOnEventsError: true,
		now: FIXED_NOW
	});

	assert.equal(
		calls[0],
		`/api/v1/volunteer-events?status=eq.published&event_start=gte.${EXPECTED_HORIZON_ISO}&order=event_start.asc&limit=500&select=${VOLUNTEER_EVENT_COLUMNS.join(',')}`
	);
	assert.deepEqual(
		result.events.map((e) => e.id),
		['ongoing-event', 'upcoming-event', 'missing-dates', 'invalid-dates']
	);
	assert.deepEqual(result.volunteer_opportunities, [{ id: 'opp-1', event_id: 'ongoing-event' }]);

	const groupsCall = calls.find((url) => url.startsWith('/api/v1/groups?'));
	assert.equal(
		groupsCall,
		'/api/v1/groups?id=in.(group-1,group-2)&select=id,slug,name,city,state_region,country,logo_url,latitude,longitude'
	);
	assert.equal(result.hostGroups.length, 2);
	assert.deepEqual(Object.keys(result.hostGroups[0]), [
		'id',
		'slug',
		'name',
		'city',
		'state_region',
		'country',
		'logo_url',
		'latitude',
		'longitude'
	]);
	assert.equal('tagline' in result.hostGroups[0], false);
	assert.deepEqual(result.eventTypes, [
		{
			slug: 'workshop',
			event_type: 'Workshop',
			description: 'Hands-on repair and safety sessions'
		}
	]);
	assert.equal(result.retrievedAt, FIXED_NOW.toISOString());
});

test('loadVolunteerDirectoryData skips /api/v1/groups when hostGroupIds is empty and aborts early on hub events failure', async () => {
	// 1. Empty hostGroupIds skips /api/v1/groups
	const emptyGroupMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: [makeEventRow({ id: 'unhosted', host_group_id: null })],
					error: null
				}
			};
		}
		return { body: { data: [], error: null } };
	});

	const unhostedResult = await loadVolunteerDirectoryData(emptyGroupMock.fetchImpl, {
		filterEndedEvents: true,
		abortOnEventsError: true,
		now: FIXED_NOW
	});
	assert.equal(
		emptyGroupMock.calls.some((url) => url.startsWith('/api/v1/groups?')),
		false
	);
	assert.deepEqual(unhostedResult.hostGroups, []);

	// 2. HTTP failure with abortOnEventsError: true logs console.error and returns early shape
	const httpFailMock = createFetchMock(() => ({ ok: false }));
	const httpFail = await captureConsole(() =>
		loadVolunteerDirectoryData(httpFailMock.fetchImpl, {
			filterEndedEvents: true,
			abortOnEventsError: true,
			now: FIXED_NOW
		})
	);
	assert.deepEqual(httpFail.result, {
		events: [],
		hostGroups: [],
		eventTypes: []
	});
	assert.equal(httpFailMock.calls.length, 1);
	assert.equal(httpFail.logs.length, 1);
	assert.equal(httpFail.logs[0].level, 'error');

	// 3. Payload error with abortOnEventsError: true logs console.error and returns early shape
	const payloadFailMock = createFetchMock(() => ({
		ok: true,
		body: { data: null, error: { message: 'db timeout' } }
	}));
	const payloadFail = await captureConsole(() =>
		loadVolunteerDirectoryData(payloadFailMock.fetchImpl, {
			filterEndedEvents: true,
			abortOnEventsError: true,
			now: FIXED_NOW
		})
	);
	assert.deepEqual(payloadFail.result, {
		events: [],
		hostGroups: [],
		eventTypes: []
	});
	assert.equal(payloadFailMock.calls.length, 1);
	assert.equal(payloadFail.logs.length, 1);
	assert.equal(payloadFail.logs[0].level, 'error');
});

test('loadVolunteerDirectoryData (group options) scopes by hostGroup, keeps ended events, projects 9 hostGroup fields, and warns without aborting on errors', async () => {
	const groupRow = makeGroupRow({ id: 'group-99', slug: 'desert-spokes' });
	const endedRow = makeEventRow({
		id: 'recent-ended',
		host_group_id: 'group-99',
		event_start: '2026-11-25T16:00:00.000Z',
		event_end: '2026-11-25T18:00:00.000Z'
	});

	const { fetchImpl, calls } = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: [endedRow], error: null } };
		}
		if (url.startsWith('/api/v1/volunteer-opportunities?')) {
			return { body: { data: [{ id: 'opp-99', event_id: 'recent-ended' }], error: null } };
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return { ok: false };
		}
		throw new Error(`Unexpected URL: ${url}`);
	});

	const { result, logs } = await captureConsole(() =>
		loadVolunteerDirectoryData(fetchImpl, {
			hostGroup: groupRow,
			filterEndedEvents: false,
			abortOnEventsError: false,
			now: FIXED_NOW
		})
	);

	assert.equal(
		calls[0],
		`/api/v1/volunteer-events?status=eq.published&host_group_id=eq.group-99&event_start=gte.${EXPECTED_HORIZON_ISO}&order=event_start.asc&limit=500&select=${VOLUNTEER_EVENT_COLUMNS.join(',')}`
	);
	assert.equal(
		calls.some((url) => url.startsWith('/api/v1/groups?')),
		false
	);
	assert.equal(result.events.length, 1);
	assert.equal(result.events[0].id, 'recent-ended');
	assert.deepEqual(result.hostGroups, [
		{
			id: 'group-99',
			slug: 'desert-spokes',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			logo_url: 'https://example.org/logo.png',
			latitude: 33.4255,
			longitude: -111.94
		}
	]);
	assert.deepEqual(result.eventTypes, []);
	assert.equal(result.retrievedAt, FIXED_NOW.toISOString());
	assert.equal(logs.length, 1);
	assert.equal(logs[0].level, 'warn');

	// Events error with abortOnEventsError: false warns and still returns full group directory fallback shape
	const eventsWarnMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { ok: true, body: { data: null, error: { message: 'temporary failure' } } };
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return {
				body: {
					data: [{ slug: 'popup', event_type: 'Pop-up Shop', description: 'Mobile repair' }],
					error: null
				}
			};
		}
		return { body: { data: [], error: null } };
	});

	const eventsWarn = await captureConsole(() =>
		loadVolunteerDirectoryData(eventsWarnMock.fetchImpl, {
			hostGroup: groupRow,
			filterEndedEvents: false,
			abortOnEventsError: false,
			now: FIXED_NOW
		})
	);

	assert.deepEqual(eventsWarn.result.events, []);
	assert.deepEqual(eventsWarn.result.volunteer_opportunities, []);
	assert.equal(eventsWarn.result.hostGroups.length, 1);
	assert.equal(eventsWarn.result.eventTypes.length, 1);
	assert.equal(eventsWarn.result.retrievedAt, FIXED_NOW.toISOString());
	assert.equal(eventsWarn.logs.length, 1);
	assert.equal(eventsWarn.logs[0].level, 'warn');
});

test('loadVolunteerDirectoryData warns and falls back to empty arrays when /api/v1/groups or /api/v1/volunteer-event-types fails', async () => {
	const futureRow = makeEventRow({
		id: 'future-1',
		host_group_id: 'group-1',
		event_start: '2026-12-02T16:00:00.000Z',
		event_end: '2026-12-02T18:00:00.000Z'
	});

	const httpWarnMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: [futureRow], error: null } };
		}
		if (url.startsWith('/api/v1/groups?')) {
			return { ok: false };
		}
		if (url.startsWith('/api/v1/volunteer-event-types?')) {
			return { body: { data: null, error: { message: 'types error' } } };
		}
		return { body: { data: [], error: null } };
	});

	const httpWarn = await captureConsole(() =>
		loadVolunteerDirectoryData(httpWarnMock.fetchImpl, {
			filterEndedEvents: true,
			abortOnEventsError: true,
			now: FIXED_NOW
		})
	);

	assert.equal(httpWarn.result.events.length, 1);
	assert.deepEqual(httpWarn.result.hostGroups, []);
	assert.deepEqual(httpWarn.result.eventTypes, []);
	assert.equal(httpWarn.logs.length, 2);
	assert.deepEqual(
		httpWarn.logs.map((entry) => entry.level),
		['warn', 'warn']
	);
});

test('volunteer hub and group +page.server.js loaders preserve route contracts and 404 checks', async () => {
	const { load: loadHub } = await import('../../routes/volunteer/+page.server.js');
	const { load: loadGroup } = await import('../../routes/volunteer/groups/[slug]/+page.server.js');

	const groupRow = makeGroupRow({ id: 'group-7', slug: 'phx-spokes' });
	const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

	const hubMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: [
						makeEventRow({
							id: 'hub-ev',
							host_group_id: 'group-7',
							event_start: futureIso,
							event_end: futureIso
						})
					],
					error: null
				}
			};
		}
		if (url.startsWith('/api/v1/groups?')) {
			return { body: { data: [groupRow], error: null } };
		}
		return { body: { data: [], error: null } };
	});

	const hubData = await loadHub(/** @type {any} */ ({ fetch: hubMock.fetchImpl }));
	assert.equal(hubData.events.length, 1);
	assert.equal(hubData.hostGroups.length, 1);
	assert.equal(typeof hubData.retrievedAt, 'string');

	await assert.rejects(
		async () =>
			loadGroup(/** @type {any} */ ({ params: { slug: '   ' }, fetch: hubMock.fetchImpl })),
		/** @param {any} err */ (err) => err?.status === 404
	);

	const missingGroupMock = createFetchMock(() => ({ body: { data: null, error: null } }));
	await assert.rejects(
		async () =>
			loadGroup(
				/** @type {any} */ ({ params: { slug: 'unknown-club' }, fetch: missingGroupMock.fetchImpl })
			),
		/** @param {any} err */ (err) => err?.status === 404
	);

	const endedRecentIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
	const groupPageMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/groups?slug=eq.phx-spokes')) {
			return { body: { data: groupRow, error: null } };
		}
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return {
				body: {
					data: [
						makeEventRow({
							id: 'grp-ended-ev',
							host_group_id: 'group-7',
							event_start: endedRecentIso,
							event_end: endedRecentIso
						}),
						makeEventRow({
							id: 'grp-ev',
							host_group_id: 'group-7',
							event_start: futureIso,
							event_end: futureIso
						})
					],
					error: null
				}
			};
		}
		return { body: { data: [], error: null } };
	});

	const groupData = await loadGroup(
		/** @type {any} */ ({ params: { slug: 'phx-spokes' }, fetch: groupPageMock.fetchImpl })
	);
	assert.equal(groupData.group.slug, 'phx-spokes');
	assert.deepEqual(
		groupData.events.map((event) => event.id),
		['grp-ev']
	);
	assert.equal(groupData.hostGroups.length, 1);
	assert.equal(groupData.hostGroups[0].slug, 'phx-spokes');
	assert.equal(typeof groupData.retrievedAt, 'string');
});

test('volunteer hub and group pages compile cleanly and spread shared explorerProps', async () => {
	const hubPagePath = fileURLToPath(
		new URL('../../routes/volunteer/+page.svelte', import.meta.url)
	);
	const groupPagePath = fileURLToPath(
		new URL('../../routes/volunteer/groups/[slug]/+page.svelte', import.meta.url)
	);

	for (const pagePath of [hubPagePath, groupPagePath]) {
		const source = await readFile(pagePath, 'utf8');
		assert.match(source, /buildVolunteerExplorerProps\(data\)/);
		assert.match(source, /\{\.\.\.explorerProps\}/);

		const clientCompiled = compile(source, { filename: pagePath, generate: 'client' });
		const serverCompiled = compile(source, { filename: pagePath, generate: 'server' });
		assert.equal(clientCompiled.warnings.length, 0);
		assert.equal(serverCompiled.warnings.length, 0);
	}
});

test('loadVolunteerDirectoryData resolves flagship 3 Feet Please host fallback when /api/v1/groups hides it and keeps unpublished third-party groups hidden', async () => {
	const hiddenThirdPartyId = '11111111-1111-4111-8111-111111111111';
	const publishedGroup = makeGroupRow({
		id: '22222222-2222-4222-8222-222222222222',
		slug: 'tempe-bike-club',
		name: 'Tempe Bike Club'
	});

	const eventRows = [
		makeEventRow({
			id: 'flagship-ev',
			slug: 'kids-learn-to-ride',
			host_group_id: MAIN_ORG_GROUP_ID,
			event_start: '2026-11-30T16:00:00.000Z',
			event_end: '2026-11-30T19:00:00.000Z'
		}),
		makeEventRow({
			id: 'hidden-third-party-ev',
			slug: 'secret-club-ride',
			host_group_id: hiddenThirdPartyId,
			event_start: '2026-12-01T16:00:00.000Z',
			event_end: '2026-12-01T19:00:00.000Z'
		}),
		makeEventRow({
			id: 'published-third-party-ev',
			slug: 'tempe-ride',
			host_group_id: publishedGroup.id,
			event_start: '2026-12-02T16:00:00.000Z',
			event_end: '2026-12-02T19:00:00.000Z'
		})
	];

	// 1. Public RLS returns only published third-party group (flagship and hidden third-party omitted)
	const rlsMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: eventRows, error: null } };
		}
		if (url.startsWith('/api/v1/groups?')) {
			return { body: { data: [publishedGroup], error: null } };
		}
		return { body: { data: [], error: null } };
	});

	const rlsResult = await loadVolunteerDirectoryData(rlsMock.fetchImpl, {
		filterEndedEvents: true,
		abortOnEventsError: true,
		now: FIXED_NOW
	});

	assert.equal(rlsResult.hostGroups.length, 2);
	assert.equal(
		rlsResult.hostGroups.some((g) => g.id === hiddenThirdPartyId),
		false
	);
	const flagshipHost = rlsResult.hostGroups.find((g) => g.id === MAIN_ORG_GROUP_ID);
	assert.deepEqual(flagshipHost, {
		id: MAIN_ORG_GROUP_ID,
		slug: MAIN_ORG_GROUP_SLUG,
		name: MAIN_ORG_NAME,
		city: null,
		state_region: null,
		country: null,
		logo_url: null,
		latitude: null,
		longitude: null,
		is_published: false
	});

	// 2. When /api/v1/groups returns empty for a flagship-only directory, flagship fallback is still included
	const emptyGroupsMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: [eventRows[0]], error: null } };
		}
		return { body: { data: [], error: null } };
	});

	const flagshipOnlyResult = await loadVolunteerDirectoryData(emptyGroupsMock.fetchImpl, {
		filterEndedEvents: true,
		abortOnEventsError: true,
		now: FIXED_NOW
	});
	assert.equal(flagshipOnlyResult.hostGroups.length, 1);
	assert.equal(flagshipOnlyResult.hostGroups[0].id, MAIN_ORG_GROUP_ID);
	assert.equal(flagshipOnlyResult.hostGroups[0].name, MAIN_ORG_NAME);
	assert.equal(flagshipOnlyResult.hostGroups[0].is_published, false);

	// 3. When /api/v1/groups already returns the flagship row (e.g. admin session), it is not duplicated
	const adminMock = createFetchMock((url) => {
		if (url.startsWith('/api/v1/volunteer-events?')) {
			return { body: { data: [eventRows[0]], error: null } };
		}
		if (url.startsWith('/api/v1/groups?')) {
			return {
				body: {
					data: [
						makeGroupRow({
							id: MAIN_ORG_GROUP_ID,
							slug: MAIN_ORG_GROUP_SLUG,
							name: MAIN_ORG_NAME,
							is_published: false
						})
					],
					error: null
				}
			};
		}
		return { body: { data: [], error: null } };
	});

	const adminResult = await loadVolunteerDirectoryData(adminMock.fetchImpl, {
		filterEndedEvents: true,
		abortOnEventsError: true,
		now: FIXED_NOW
	});
	assert.equal(adminResult.hostGroups.length, 1);
	assert.equal(adminResult.hostGroups[0].id, MAIN_ORG_GROUP_ID);
});
