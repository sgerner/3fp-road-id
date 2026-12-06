import assert from 'node:assert/strict';
import test from 'node:test';
import {
	cancelEventSponsorshipRequestCore,
	cancelPendingSponsorshipRequestsForEventCore,
	createOrUpdateEventSponsorshipRequestCore,
	isMissingSponsorshipSchemaError,
	listGroupSponsorshipRequestsCore,
	loadActiveEventSponsorshipRequestCore,
	loadVolunteerSponsorshipPreviewCore,
	resolveUpdatedRideHostUserId,
	reviewEventSponsorshipRequestCore,
	sanitizeRideSponsorshipPreview,
	shouldAuthorizeRideHostGroupChange,
	verifyPendingSponsorshipPreviewCore
} from './eventSponsorshipsCore.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

function createInMemorySponsorshipDb() {
	const state = {
		groups: [
			{
				id: 'group-claimed',
				name: 'Desert Wheelmen',
				slug: 'desert-wheelmen',
				city: 'Phoenix',
				state_region: 'AZ',
				public_contact_email: 'board@desertwheelmen.example'
			},
			{
				id: 'group-unclaimed',
				name: 'Tempe Pedalers',
				slug: 'tempe-pedalers',
				city: 'Tempe',
				state_region: 'AZ',
				public_contact_email: null
			},
			{
				id: 'group-managed',
				name: 'Organizer Own Club',
				slug: 'organizer-own-club',
				city: 'Mesa',
				state_region: 'AZ',
				public_contact_email: null
			}
		],
		group_members: [
			{ group_id: 'group-claimed', user_id: 'club-owner-1', role: 'owner' },
			{ group_id: 'group-managed', user_id: 'organizer-1', role: 'owner' }
		],
		profiles: [
			{
				user_id: 'organizer-1',
				full_name: 'Alex Rider',
				email: 'alex@organizer.example',
				admin: false
			},
			{
				user_id: 'club-owner-1',
				full_name: 'Jordan Board',
				email: 'jordan@club.example',
				admin: false
			}
		],
		activity_events: [
			{
				id: 'ride-1',
				activity_type: 'ride',
				title: 'Sunrise Canal Roll',
				slug: 'sunrise-canal-roll',
				status: 'published',
				starts_at: '2026-12-05T14:00:00.000Z',
				ends_at: '2026-12-05T16:00:00.000Z',
				timezone: 'America/Phoenix',
				/** @type {string | null} */
				host_user_id: 'organizer-1',
				created_by_user_id: 'organizer-1',
				/** @type {string | null} */
				host_group_id: null,
				contact_email: 'alex@organizer.example'
			}
		],
		/** @type {Record<string, any>[]} */
		volunteer_events: [],
		/** @type {Record<string, any>[]} */
		volunteer_event_types: [],
		/** @type {Record<string, any>[]} */
		volunteer_opportunities: [],
		/** @type {Record<string, any>[]} */
		volunteer_opportunity_shifts: [],
		/** @type {Record<string, any>[]} */
		volunteer_custom_questions: [],
		/** @type {Record<string, any>[]} */
		activity_hosts: [],
		/** @type {Record<string, any>[]} */
		volunteer_event_hosts: [],
		/** @type {Record<string, any>[]} */
		event_sponsorship_requests: []
	};

	let seq = 1;

	function makeQuery(table) {
		const filters = [];
		let pendingUpdate = null;
		let pendingInsert = null;
		let pendingDelete = false;
		let headOptions = null;

		const applyFilters = (rows) =>
			rows.filter((row) => filters.every((predicate) => predicate(row)));

		const execute = () => {
			const tableRows = state[table];
			if (!tableRows) throw new Error(`Unknown table: ${table}`);

			if (pendingInsert) {
				const inserted = {
					id: pendingInsert.id || `req-${seq++}`,
					...pendingInsert
				};
				tableRows.push(inserted);
				return { data: [inserted], count: 1, error: null };
			}

			const matched = applyFilters(tableRows);

			if (pendingDelete) {
				const matchedSet = new Set(matched);
				state[table] = tableRows.filter((row) => !matchedSet.has(row));
				return { data: matched.map((r) => ({ ...r })), count: matched.length, error: null };
			}

			if (pendingUpdate) {
				for (const row of matched) {
					Object.assign(row, pendingUpdate);
				}
				return { data: matched.map((r) => ({ ...r })), count: matched.length, error: null };
			}

			if (headOptions?.head) {
				return { data: null, count: matched.length, error: null };
			}

			return { data: matched.map((r) => ({ ...r })), count: matched.length, error: null };
		};

		return {
			select(_cols, options) {
				headOptions = options || null;
				return this;
			},
			insert(payload) {
				pendingInsert = payload;
				return this;
			},
			update(patch) {
				pendingUpdate = patch;
				return this;
			},
			delete() {
				pendingDelete = true;
				return this;
			},
			eq(col, val) {
				filters.push((row) => String(row[col] ?? '') === String(val ?? ''));
				return this;
			},
			is(col, val) {
				filters.push((row) => (row[col] ?? null) === val);
				return this;
			},
			in(col, vals) {
				const allowed = new Set((vals ?? []).map((v) => String(v)));
				filters.push((row) => allowed.has(String(row[col] ?? '')));
				return this;
			},
			order() {
				return this;
			},
			limit() {
				return this;
			},
			maybeSingle() {
				const res = execute();
				return Promise.resolve({ data: res.data?.[0] ?? null, error: res.error });
			},
			single() {
				const res = execute();
				return Promise.resolve({ data: res.data?.[0] ?? null, error: res.error });
			},
			then(resolve, reject) {
				return Promise.resolve(execute()).then(resolve, reject);
			}
		};
	}

	return {
		state,
		client: {
			from(table) {
				return makeQuery(table);
			}
		}
	};
}

test('sponsorship lifecycle: request under personal hosting, notify managers without spam, list, and approve in one click', async () => {
	const db = createInMemorySponsorshipDb();
	const sentEmails = [];
	const sendEmailStub = async (payload) => {
		sentEmails.push(payload);
	};

	// Unclaimed group is rejected with clear guidance to claim inline
	const unclaimedRes = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-unclaimed',
		sendEmailFn: sendEmailStub
	});
	assert.equal(unclaimedRes.ok, false);
	assert.equal(unclaimedRes.status, 409);
	assert.equal(unclaimedRes.code, 'GROUP_UNCLAIMED');

	// Managed group is rejected with guidance to attach directly
	const managedRes = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-managed',
		sendEmailFn: sendEmailStub
	});
	assert.equal(managedRes.ok, false);
	assert.equal(managedRes.status, 409);
	assert.equal(managedRes.code, 'GROUP_ALREADY_MANAGED');

	// Claimed external group creates pending request, keeps host_group_id null, and emails club manager
	const createdRes = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed',
		message: 'Happy to co-promote safety marshals!',
		sendEmailFn: sendEmailStub,
		publicOrigin: 'https://3fp.org'
	});
	assert.equal(createdRes.ok, true);
	assert.equal(createdRes.status, 201);
	assert.equal(createdRes.notified, true);
	assert.ok(createdRes.data);
	assert.equal(createdRes.data.status, 'pending');
	assert.equal(db.state.activity_events[0].host_group_id, null);
	assert.equal(sentEmails.length, 1);
	assert.deepEqual(sentEmails[0].to, ['jordan@club.example']);
	assert.match(sentEmails[0].text, /\/groups\/desert-wheelmen\/manage#sponsorship-requests/);

	// Duplicate submission for same (event, group) updates message without re-sending email
	const duplicateRes = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed',
		message: 'Updated note with route link',
		sendEmailFn: sendEmailStub
	});
	assert.equal(duplicateRes.ok, true);
	assert.equal(duplicateRes.status, 200);
	assert.equal(duplicateRes.notified, false);
	assert.equal(sentEmails.length, 1);

	// Club manager lists pending requests in workspace
	const listed = await listGroupSponsorshipRequestsCore({
		serviceSupabase: db.client,
		groupId: 'group-claimed',
		group: db.state.groups[0]
	});
	assert.equal(listed.length, 1);
	assert.ok(listed[0]);
	assert.equal(listed[0].eventTitle, 'Sunrise Canal Roll');
	assert.equal(listed[0].message, 'Updated note with route link');

	// Non-manager cannot approve
	const unauthorizedReview = await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1' },
		groupSlug: 'desert-wheelmen',
		requestId: createdRes.data.id,
		decision: 'approve',
		sendEmailFn: sendEmailStub
	});
	assert.equal(unauthorizedReview.ok, false);
	assert.equal(unauthorizedReview.status, 403);

	// Club owner approves in one click -> attaches host_group_id on event and emails organizer
	const approvedRes = await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: createdRes.data.id,
		decision: 'approve',
		sendEmailFn: sendEmailStub
	});
	assert.equal(approvedRes.ok, true);
	assert.ok(approvedRes.data);
	assert.equal(approvedRes.data.status, 'approved');
	assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
	assert.equal(sentEmails.length, 2);
	assert.deepEqual(sentEmails[1].to, ['alex@organizer.example']);
});

test('sponsorship decline and cancel keep event under personal hosting (host_group_id = null)', async () => {
	const db = createInMemorySponsorshipDb();
	const first = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.equal(first.ok, true);
	assert.ok(first.data);

	const invalidatedTargets = [];
	const declined = await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: first.data.id,
		decision: 'decline',
		decisionNote: 'Schedule conflict this weekend',
		invalidateGroupCacheFn: (target) => invalidatedTargets.push(target)
	});
	assert.equal(declined.ok, true);
	assert.ok(declined.data);
	assert.equal(declined.data.status, 'declined');
	assert.equal(db.state.activity_events[0].host_group_id, null);
	assert.deepEqual(invalidatedTargets, []);

	const second = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.ok(second.data);
	const cancelled = await cancelEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1' },
		requestId: second.data.id
	});
	assert.equal(cancelled.ok, true);
	assert.ok(cancelled.data);
	assert.equal(cancelled.data.cancelled, true);

	const third = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.ok(third.data);
	const approved = await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: third.data.id,
		decision: 'approve',
		invalidateGroupCacheFn: (target) => invalidatedTargets.push(target)
	});
	assert.equal(approved.ok, true);
	assert.deepEqual(invalidatedTargets, [{ groupId: 'group-claimed', slug: 'desert-wheelmen' }]);
});

test('co-host ride update helpers preserve unchanged host_group_id and primary host_user_id', () => {
	assert.equal(shouldAuthorizeRideHostGroupChange('group-1', 'group-1'), false);
	assert.equal(shouldAuthorizeRideHostGroupChange('group-1', null), false);
	assert.equal(shouldAuthorizeRideHostGroupChange('group-1', 'group-2'), true);
	assert.equal(shouldAuthorizeRideHostGroupChange(null, 'group-2'), true);

	// Co-host editing ride keeps original host_user_id intact
	assert.equal(
		resolveUpdatedRideHostUserId({
			existingHostUserId: 'primary-host',
			editorUserId: 'invited-cohost',
			isHost: true
		}),
		'primary-host'
	);

	// Primary host unchecking isHost clears host_user_id
	assert.equal(
		resolveUpdatedRideHostUserId({
			existingHostUserId: 'primary-host',
			editorUserId: 'primary-host',
			isHost: false
		}),
		null
	);
});

test('sponsorship dashboard notifications only email group owners so non-owner social admins do not get forbidden dashboard links', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.group_members.push({
		group_id: 'group-claimed',
		user_id: 'club-social-admin-1',
		role: 'admin'
	});
	db.state.profiles.push({
		user_id: 'club-social-admin-1',
		full_name: 'Casey Social',
		email: 'casey-social@club.example',
		admin: false
	});

	const sentEmails = [];
	const res = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed',
		sendEmailFn: async (payload) => {
			sentEmails.push(payload);
		}
	});

	assert.equal(res.ok, true);
	assert.equal(sentEmails.length, 1);
	assert.deepEqual(sentEmails[0].to, ['jordan@club.example']);
});

test('unavailable schema (42P01 / PGRST205) returns retryable 503 on create/cancel/review while logging read warnings and preserving 400/404 for other errors', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.activity_events[0].host_group_id = 'group-managed';

	const schemaCacheError = {
		code: 'PGRST205',
		message: "Could not find the table 'public.event_sponsorship_requests' in the schema cache"
	};
	const missingRelationError = {
		code: '42P01',
		message: 'relation "public.event_sponsorship_requests" does not exist'
	};
	assert.equal(isMissingSponsorshipSchemaError(schemaCacheError), true);
	assert.equal(isMissingSponsorshipSchemaError(missingRelationError), true);
	assert.equal(isMissingSponsorshipSchemaError({ code: '23505', message: 'duplicate key' }), false);

	function makeFailingSponsorshipClient(errorPayload) {
		return {
			from(table) {
				if (table !== 'event_sponsorship_requests') {
					return db.client.from(table);
				}
				const chain = {
					select: () => chain,
					insert: () => chain,
					update: () => chain,
					eq: () => chain,
					in: () => chain,
					order: () => chain,
					limit: () => chain,
					maybeSingle: () => Promise.resolve({ data: null, error: errorPayload }),
					single: () => Promise.resolve({ data: null, error: errorPayload }),
					then: (resolve, reject) =>
						Promise.resolve({ data: null, error: errorPayload }).then(resolve, reject)
				};
				return chain;
			}
		};
	}

	/** @type {string[]} */
	const warnings = [];
	/** @type {string[]} */
	const errors = [];
	const origWarn = console.warn;
	const origError = console.error;
	console.warn = (msg) => warnings.push(String(msg));
	console.error = (msg) => errors.push(String(msg));

	try {
		// 1. Unavailable schema (PGRST205 & 42P01): SSR reads/cancels log console.warn and degrade safely;
		//    create, cancel, and review return retryable 503 SPONSORSHIP_SCHEMA_UNAVAILABLE without mutating host_group_id.
		for (const unavailableErr of [schemaCacheError, missingRelationError]) {
			const unavailableClient = makeFailingSponsorshipClient(unavailableErr);

			const listed = await listGroupSponsorshipRequestsCore({
				serviceSupabase: unavailableClient,
				groupId: 'group-claimed',
				group: db.state.groups[0]
			});
			assert.deepEqual(listed, []);

			const active = await loadActiveEventSponsorshipRequestCore({
				serviceSupabase: unavailableClient,
				activityEventId: 'ride-1'
			});
			assert.equal(active, null);

			await cancelPendingSponsorshipRequestsForEventCore({
				serviceSupabase: unavailableClient,
				activityEventId: 'ride-1'
			});

			const preview = await verifyPendingSponsorshipPreviewCore({
				supabase: unavailableClient,
				serviceSupabase: unavailableClient,
				userId: 'club-owner-1',
				eventType: 'ride',
				slug: 'sunrise-canal-roll'
			});
			assert.equal(preview, null);

			const createRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: unavailableClient,
				serviceSupabase: unavailableClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed'
			});
			assert.equal(createRes.ok, false);
			assert.equal(createRes.status, 503);
			assert.equal(createRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

			const cancelRes = await cancelEventSponsorshipRequestCore({
				supabase: unavailableClient,
				serviceSupabase: unavailableClient,
				user: { id: 'organizer-1' },
				requestId: 'req-1'
			});
			assert.equal(cancelRes.ok, false);
			assert.equal(cancelRes.status, 503);
			assert.equal(cancelRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');

			const reviewRes = await reviewEventSponsorshipRequestCore({
				supabase: unavailableClient,
				serviceSupabase: unavailableClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: 'req-1',
				decision: 'approve'
			});
			assert.equal(reviewRes.ok, false);
			assert.equal(reviewRes.status, 503);
			assert.equal(reviewRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');
		}

		assert.deepEqual(warnings, [
			'Unable to list group sponsorship requests',
			'Unable to load active sponsorship request',
			'Unable to cancel superseded sponsorship requests',
			'Unable to verify pending sponsorship preview',
			'Unable to list group sponsorship requests',
			'Unable to load active sponsorship request',
			'Unable to cancel superseded sponsorship requests',
			'Unable to verify pending sponsorship preview'
		]);

		// 2. Ordinary non-schema database errors retain 400 on create/cancel and 404 on review.
		errors.length = 0;
		const ordinaryErrorClient = makeFailingSponsorshipClient({
			code: '22P02',
			message: 'invalid input syntax for type uuid: "req-invalid"'
		});

		const ordinaryCreateRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: ordinaryErrorClient,
			serviceSupabase: ordinaryErrorClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(ordinaryCreateRes.ok, false);
		assert.equal(ordinaryCreateRes.status, 400);
		assert.equal(ordinaryCreateRes.code, undefined);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

		const ordinaryCancelRes = await cancelEventSponsorshipRequestCore({
			supabase: ordinaryErrorClient,
			serviceSupabase: ordinaryErrorClient,
			user: { id: 'organizer-1' },
			requestId: 'req-invalid'
		});
		assert.equal(ordinaryCancelRes.ok, false);
		assert.equal(ordinaryCancelRes.status, 400);
		assert.equal(ordinaryCancelRes.code, undefined);

		assert.deepEqual(errors, [
			'Unable to query pending sponsorship request',
			'Unable to look up sponsorship request to cancel'
		]);

		const ordinaryReviewRes = await reviewEventSponsorshipRequestCore({
			supabase: ordinaryErrorClient,
			serviceSupabase: ordinaryErrorClient,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: 'req-invalid',
			decision: 'approve'
		});
		assert.equal(ordinaryReviewRes.ok, false);
		assert.equal(ordinaryReviewRes.status, 404);
		assert.equal(ordinaryReviewRes.code, undefined);

		// 3. Mutation-step (insert/update) failures after a successful lookup also distinguish 503 vs 400/409.
		const seededPending = {
			id: 'req-seeded-1',
			group_id: 'group-claimed',
			requester_user_id: 'organizer-1',
			activity_event_id: 'ride-1',
			volunteer_event_id: null,
			status: 'pending'
		};
		function makeMutationFailingClient(existingRow, mutationError) {
			return {
				from(table) {
					if (table !== 'event_sponsorship_requests') {
						return db.client.from(table);
					}
					let isMutation = false;
					const chain = {
						select: () => chain,
						insert: () => {
							isMutation = true;
							return chain;
						},
						update: () => {
							isMutation = true;
							return chain;
						},
						eq: () => chain,
						in: () => chain,
						order: () => chain,
						limit: () => chain,
						maybeSingle: () =>
							Promise.resolve(
								isMutation
									? { data: null, error: mutationError }
									: { data: existingRow, error: null }
							),
						single: () =>
							Promise.resolve(
								isMutation
									? { data: null, error: mutationError }
									: { data: existingRow, error: null }
							),
						then: (resolve, reject) =>
							Promise.resolve(
								isMutation
									? { data: null, error: mutationError }
									: { data: existingRow ? [existingRow] : [], error: null }
							).then(resolve, reject)
					};
					return chain;
				}
			};
		}

		const insertUnavailableRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: makeMutationFailingClient(null, schemaCacheError),
			serviceSupabase: makeMutationFailingClient(null, schemaCacheError),
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(insertUnavailableRes.status, 503);
		assert.equal(insertUnavailableRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

		const cancelMutationUnavailableRes = await cancelEventSponsorshipRequestCore({
			supabase: makeMutationFailingClient(seededPending, missingRelationError),
			serviceSupabase: makeMutationFailingClient(seededPending, missingRelationError),
			user: { id: 'organizer-1' },
			requestId: 'req-seeded-1'
		});
		assert.equal(cancelMutationUnavailableRes.status, 503);
		assert.equal(cancelMutationUnavailableRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');

		const reviewMutationUnavailableRes = await reviewEventSponsorshipRequestCore({
			supabase: makeMutationFailingClient(seededPending, schemaCacheError),
			serviceSupabase: makeMutationFailingClient(seededPending, schemaCacheError),
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: 'req-seeded-1',
			decision: 'approve'
		});
		assert.equal(reviewMutationUnavailableRes.status, 503);
		assert.equal(reviewMutationUnavailableRes.code, 'SPONSORSHIP_SCHEMA_UNAVAILABLE');

		const reviewMutationOrdinaryRes = await reviewEventSponsorshipRequestCore({
			supabase: makeMutationFailingClient(seededPending, {
				code: '23514',
				message: 'check constraint'
			}),
			serviceSupabase: makeMutationFailingClient(seededPending, {
				code: '23514',
				message: 'check constraint'
			}),
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: 'req-seeded-1',
			decision: 'approve'
		});
		assert.equal(reviewMutationOrdinaryRes.status, 409);
		assert.equal(reviewMutationOrdinaryRes.code, undefined);
	} finally {
		console.warn = origWarn;
		console.error = origError;
	}
});

test('thrown and returned transport or server failures preserve retryable 5xx semantics and failed inserts preserve prior host_group_id', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.activity_events[0].host_group_id = 'group-managed';

	const seededPendingSameGroup = {
		id: 'req-pending-same',
		group_id: 'group-claimed',
		requester_user_id: 'organizer-1',
		activity_event_id: 'ride-1',
		volunteer_event_id: null,
		message: 'Original note',
		status: 'pending',
		created_at: '2026-12-01T00:00:00.000Z',
		updated_at: '2026-12-01T00:00:00.000Z'
	};

	/**
	 * @param {Record<string, any> | null} existingRow
	 * @param {{ thrown?: any, error?: any, responseStatus?: number }} failure
	 */
	function makeSponsorshipMutationFailureClient(existingRow, failure) {
		return {
			/** @param {string} table */
			from(table) {
				if (table !== 'event_sponsorship_requests') {
					return db.client.from(table);
				}
				let isMutation = false;
				const settleMutation = () => {
					if (failure.thrown) {
						return Promise.reject(failure.thrown);
					}
					return Promise.resolve({
						data: null,
						error: failure.error,
						...(failure.responseStatus !== undefined ? { status: failure.responseStatus } : {})
					});
				};
				const chain = {
					select: () => chain,
					insert: () => {
						isMutation = true;
						return chain;
					},
					update: () => {
						isMutation = true;
						return chain;
					},
					eq: () => chain,
					in: () => chain,
					order: () => chain,
					limit: () => chain,
					maybeSingle: () =>
						isMutation ? settleMutation() : Promise.resolve({ data: existingRow, error: null }),
					single: () =>
						isMutation ? settleMutation() : Promise.resolve({ data: existingRow, error: null }),
					/**
					 * @param {any} onFulfilled
					 * @param {any} onRejected
					 */
					then: (onFulfilled, onRejected) =>
						(isMutation
							? settleMutation()
							: Promise.resolve({ data: existingRow ? [existingRow] : [], error: null })
						).then(onFulfilled, onRejected)
				};
				return chain;
			}
		};
	}

	/** @type {any[][]} */
	const loggedErrors = [];
	const origError = console.error;
	console.error = (...args) => {
		loggedErrors.push(args);
	};
	try {
		const transportFetchFailure = new TypeError('fetch failed');
		const resetError = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
		const serverException = new Error('Unexpected upstream database failure');
		const gatewayError = Object.assign(new Error('Upstream gateway failure'), { status: 502 });
		const statementTimeoutError = {
			code: '57014',
			message: 'canceling statement due to statement timeout'
		};
		const postgrestTransportError = {
			code: '',
			message: 'TypeError: fetch failed',
			details: 'TypeError: fetch failed'
		};

		// 1. Thrown transport and server errors on existing-pending update (around line 611), new insert (around line 668),
		//    cancel update (around line 848), and review update (around line 1382) return 5xx rather than 400 or 409,
		//    and preserve prior host_group_id across every failed create/update path.
		for (const [failureSpec, expectedStatus] of /** @type {const} */ ([
			[{ thrown: transportFetchFailure }, 503],
			[{ thrown: resetError }, 503],
			[{ thrown: serverException }, 500],
			[{ thrown: gatewayError }, 502],
			[{ error: statementTimeoutError, responseStatus: 500 }, 503],
			[{ error: postgrestTransportError, responseStatus: 0 }, 503],
			[{ error: { code: 'XX000', message: 'internal error' }, responseStatus: 500 }, 500]
		])) {
			loggedErrors.length = 0;
			const updateFailClient = makeSponsorshipMutationFailureClient(
				seededPendingSameGroup,
				failureSpec
			);
			const updateRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: updateFailClient,
				serviceSupabase: updateFailClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed',
				message: 'Updated note during outage'
			});
			assert.equal(updateRes.ok, false);
			assert.equal(updateRes.status, expectedStatus);
			assert.equal(updateRes.code, undefined);
			assert.equal(updateRes.error, 'Unable to update sponsorship request.');
			assert.equal(loggedErrors.length, 1);
			assert.equal(loggedErrors[0][0], 'Unable to update existing sponsorship request');
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

			loggedErrors.length = 0;
			const insertFailClient = makeSponsorshipMutationFailureClient(null, failureSpec);
			const insertRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: insertFailClient,
				serviceSupabase: insertFailClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed'
			});
			assert.equal(insertRes.ok, false);
			assert.equal(insertRes.status, expectedStatus);
			assert.equal(insertRes.code, undefined);
			assert.equal(insertRes.error, 'Unable to create sponsorship request.');
			assert.equal(loggedErrors.length, 1);
			assert.equal(loggedErrors[0][0], 'Unable to create sponsorship request');
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

			const cancelFailClient = makeSponsorshipMutationFailureClient(
				seededPendingSameGroup,
				failureSpec
			);
			const cancelRes = await cancelEventSponsorshipRequestCore({
				supabase: cancelFailClient,
				serviceSupabase: cancelFailClient,
				user: { id: 'organizer-1' },
				requestId: 'req-pending-same'
			});
			assert.equal(cancelRes.ok, false);
			assert.equal(cancelRes.status, expectedStatus);
			assert.equal(cancelRes.code, undefined);

			const reviewFailClient = makeSponsorshipMutationFailureClient(
				seededPendingSameGroup,
				failureSpec
			);
			const reviewRes = await reviewEventSponsorshipRequestCore({
				supabase: reviewFailClient,
				serviceSupabase: reviewFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: 'req-pending-same',
				decision: 'approve'
			});
			assert.equal(reviewRes.ok, false);
			assert.equal(reviewRes.status, expectedStatus);
			assert.equal(reviewRes.code, undefined);
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		}

		// 2. Client validation and conflict errors on insert still map to 400 / 409 AND preserve prior host_group_id.
		const validationInsertClient = makeSponsorshipMutationFailureClient(null, {
			error: { code: '23514', message: 'violates check constraint' }
		});
		const validationInsertRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: validationInsertClient,
			serviceSupabase: validationInsertClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(validationInsertRes.ok, false);
		assert.equal(validationInsertRes.status, 400);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

		const conflictInsertClient = makeSponsorshipMutationFailureClient(null, {
			error: { code: '23505', message: 'duplicate key value violates unique constraint' }
		});
		const conflictInsertRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: conflictInsertClient,
			serviceSupabase: conflictInsertClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(conflictInsertRes.ok, false);
		assert.equal(conflictInsertRes.status, 409);
		assert.equal(conflictInsertRes.error, 'Unable to create sponsorship request.');
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

		// 2b. Empty-row insert result (data: null, error: null) returns 500 without logging a write error or clearing host_group_id.
		loggedErrors.length = 0;
		const emptyInsertClient = makeSponsorshipMutationFailureClient(null, {
			error: null,
			responseStatus: 200
		});
		const emptyInsertRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: emptyInsertClient,
			serviceSupabase: emptyInsertClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(emptyInsertRes.ok, false);
		assert.equal(emptyInsertRes.status, 500);
		assert.equal(emptyInsertRes.error, 'Unable to create sponsorship request.');
		assert.equal(loggedErrors.length, 0);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');

		// 3. If insert succeeds but clearing targetEvent.host_group_id fails afterward, the inserted request is rolled back
		//    and the event retains its prior host_group_id.
		const hostResetFailingClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'activity_events') {
					return db.client.from(table);
				}
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => db.client.from(table).select(cols, options),
					update: () => ({
						eq: () => Promise.reject(new TypeError('fetch failed'))
					})
				};
			}
		};
		const hostResetFailRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: hostResetFailingClient,
			serviceSupabase: hostResetFailingClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(hostResetFailRes.ok, false);
		assert.equal(hostResetFailRes.status, 503);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		assert.equal(db.state.event_sponsorship_requests.length, 0);
	} finally {
		console.error = origError;
	}
});

test('approval link failures (returned and thrown) keep sponsorship request pending and retryable, and post-link request update failures roll back host_group_id', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.volunteer_events.push({
		id: 'vol-1',
		title: 'Neighborhood Trail Sweep',
		slug: 'neighborhood-trail-sweep',
		status: 'published',
		event_start: '2026-12-10T15:00:00.000Z',
		event_end: '2026-12-10T18:00:00.000Z',
		timezone: 'America/Phoenix',
		host_user_id: 'organizer-1',
		created_by_user_id: 'organizer-1',
		host_group_id: null,
		contact_email: 'alex@organizer.example'
	});

	const rideCreated = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.equal(rideCreated.ok, true);
	assert.ok(rideCreated.data);
	const rideRequestId = rideCreated.data.id;

	const volCreated = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-1',
		groupId: 'group-claimed'
	});
	assert.equal(volCreated.ok, true);
	assert.ok(volCreated.data);
	const volRequestId = volCreated.data.id;

	/**
	 * @param {string} targetTable
	 * @param {{ thrown?: any, error?: any, responseStatus?: number }} failure
	 */
	function makeEventLinkFailureClient(targetTable, failure) {
		return {
			/** @param {string} table */
			from(table) {
				if (table !== targetTable) {
					return db.client.from(table);
				}
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => db.client.from(table).select(cols, options),
					update: () => {
						const settle = () => {
							if (failure.thrown) {
								return Promise.reject(failure.thrown);
							}
							return Promise.resolve({
								data: null,
								error: failure.error,
								...(failure.responseStatus !== undefined ? { status: failure.responseStatus } : {})
							});
						};
						const chain = {
							eq: () => chain,
							select: () => chain,
							maybeSingle: () => settle(),
							/**
							 * @param {any} onFulfilled
							 * @param {any} onRejected
							 */
							then: (onFulfilled, onRejected) => settle().then(onFulfilled, onRejected)
						};
						return chain;
					}
				};
			}
		};
	}

	/** @type {any[]} */
	const sentEmails = [];
	/** @type {any[]} */
	const invalidatedGroups = [];
	const origError = console.error;
	console.error = () => {};

	try {
		const linkFailureCases = /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ thrown: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }, 503],
			[{ thrown: new Error('Unexpected link write failure') }, 500],
			[{ thrown: Object.assign(new Error('Upstream gateway failure'), { status: 502 }) }, 502],
			[
				{
					error: { code: '57014', message: 'canceling statement due to statement timeout' },
					responseStatus: 500
				},
				503
			],
			[
				{
					error: { code: '', message: 'TypeError: fetch failed', details: 'TypeError' },
					responseStatus: 0
				},
				503
			],
			[{ error: { code: 'XX000', message: 'internal error' }, responseStatus: 500 }, 500],
			[{ error: { code: '23503', message: 'foreign key violation' }, responseStatus: 400 }, 400],
			[{ error: { code: '42501', message: 'permission denied' }, responseStatus: 403 }, 403]
		]);

		for (const [failureSpec, expectedStatus] of linkFailureCases) {
			const rideLinkFailClient = makeEventLinkFailureClient('activity_events', failureSpec);
			const rideFailRes = await reviewEventSponsorshipRequestCore({
				supabase: rideLinkFailClient,
				serviceSupabase: rideLinkFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: rideRequestId,
				decision: 'approve',
				sendEmailFn: async (payload) => sentEmails.push(payload),
				invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
			});
			assert.equal(rideFailRes.ok, false);
			assert.equal(rideFailRes.status, expectedStatus);
			assert.equal(db.state.activity_events[0].host_group_id, null);
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
			assert.equal(db.state.event_sponsorship_requests[0].reviewed_at ?? null, null);

			const volLinkFailClient = makeEventLinkFailureClient('volunteer_events', failureSpec);
			const volFailRes = await reviewEventSponsorshipRequestCore({
				supabase: volLinkFailClient,
				serviceSupabase: volLinkFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: volRequestId,
				decision: 'approve',
				sendEmailFn: async (payload) => sentEmails.push(payload),
				invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
			});
			assert.equal(volFailRes.ok, false);
			assert.equal(volFailRes.status, expectedStatus);
			assert.equal(db.state.volunteer_events[0].host_group_id, null);
			assert.equal(db.state.event_sponsorship_requests[1].status, 'pending');
			assert.equal(db.state.event_sponsorship_requests[1].reviewed_at ?? null, null);
		}

		assert.equal(sentEmails.length, 0);
		assert.equal(invalidatedGroups.length, 0);

		// Post-link event_sponsorship_requests update failure (returned, thrown, and 0-row concurrent race)
		// rolls back host_group_id on the event and keeps the request retryable when still pending.
		for (const [reqFailSpec, expectedStatus] of /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ error: { code: 'XX000', message: 'internal error' }, responseStatus: 500 }, 500],
			[{ emptyRow: true }, 409]
		])) {
			const postLinkFailClient = {
				/** @param {string} table */
				from(table) {
					if (table !== 'event_sponsorship_requests') {
						return db.client.from(table);
					}
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => db.client.from(table).select(cols, options),
						update: () => {
							const settle = () => {
								if ('thrown' in reqFailSpec && reqFailSpec.thrown) {
									return Promise.reject(reqFailSpec.thrown);
								}
								if ('emptyRow' in reqFailSpec && reqFailSpec.emptyRow) {
									return Promise.resolve({ data: null, error: null, status: 200 });
								}
								return Promise.resolve({
									data: null,
									error: 'error' in reqFailSpec ? reqFailSpec.error : null,
									status: 'responseStatus' in reqFailSpec ? reqFailSpec.responseStatus : 500
								});
							};
							const chain = {
								eq: () => chain,
								select: () => chain,
								maybeSingle: () => settle()
							};
							return chain;
						}
					};
				}
			};

			const postLinkRes = await reviewEventSponsorshipRequestCore({
				supabase: postLinkFailClient,
				serviceSupabase: postLinkFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: rideRequestId,
				decision: 'approve',
				sendEmailFn: async (payload) => sentEmails.push(payload),
				invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
			});
			assert.equal(postLinkRes.ok, false);
			assert.equal(postLinkRes.status, expectedStatus);
			assert.equal(db.state.activity_events[0].host_group_id, null);
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
		}

		// Retrying both approvals after transient link/update failures clears succeeds cleanly.
		const rideRetryRes = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: rideRequestId,
			decision: 'approve',
			sendEmailFn: async (payload) => sentEmails.push(payload),
			invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
		});
		assert.equal(rideRetryRes.ok, true);
		assert.equal(rideRetryRes.status, 200);
		assert.equal(rideRetryRes.data?.status, 'approved');
		assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
		assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');

		const volRetryRes = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: volRequestId,
			decision: 'approve',
			sendEmailFn: async (payload) => sentEmails.push(payload),
			invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
		});
		assert.equal(volRetryRes.ok, true);
		assert.equal(volRetryRes.status, 200);
		assert.equal(volRetryRes.data?.status, 'approved');
		assert.equal(db.state.volunteer_events[0].host_group_id, 'group-claimed');
		assert.equal(db.state.event_sponsorship_requests[1].status, 'approved');

		assert.equal(sentEmails.length, 2);
		assert.equal(invalidatedGroups.length, 2);

		// Once genuinely approved and linked, duplicate approval returns 409.
		const duplicateApproveRes = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: rideRequestId,
			decision: 'approve'
		});
		assert.equal(duplicateApproveRes.ok, false);
		assert.equal(duplicateApproveRes.status, 409);
	} finally {
		console.error = origError;
	}
});

test('target-event and group lookup failures (returned and thrown) preserve 5xx semantics instead of collapsing to 404 or 403', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.activity_hosts.push({
		activity_event_id: 'ride-1',
		user_id: 'cohost-1'
	});
	db.state.volunteer_events.push({
		id: 'vol-lookup-1',
		title: 'Riverbed Cleanup',
		slug: 'riverbed-cleanup',
		status: 'published',
		event_start: '2026-12-14T15:00:00.000Z',
		event_end: '2026-12-14T18:00:00.000Z',
		timezone: 'America/Phoenix',
		host_user_id: 'organizer-1',
		created_by_user_id: 'organizer-1',
		host_group_id: null,
		contact_email: 'alex@organizer.example'
	});

	const ridePending = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.ok(ridePending.data);

	const volPending = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-lookup-1',
		groupId: 'group-claimed'
	});
	assert.ok(volPending.data);

	/**
	 * @param {string} failingTable
	 * @param {{ thrown?: any, error?: any, responseStatus?: number }} failure
	 */
	function makeTableReadFailureClient(failingTable, failure) {
		return {
			/** @param {string} table */
			from(table) {
				if (table !== failingTable) {
					return db.client.from(table);
				}
				const settle = () => {
					if (failure.thrown) {
						return Promise.reject(failure.thrown);
					}
					return Promise.resolve({
						data: null,
						error: failure.error,
						...(failure.responseStatus !== undefined ? { status: failure.responseStatus } : {})
					});
				};
				const chain = {
					select: () => chain,
					eq: () => chain,
					in: () => chain,
					order: () => chain,
					limit: () => chain,
					maybeSingle: () => settle(),
					single: () => settle(),
					/**
					 * @param {any} onFulfilled
					 * @param {any} onRejected
					 */
					then: (onFulfilled, onRejected) => settle().then(onFulfilled, onRejected)
				};
				return chain;
			}
		};
	}

	const origError = console.error;
	console.error = () => {};

	try {
		const lookupFailures = /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ thrown: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }, 503],
			[{ thrown: new Error('Unexpected target event lookup failure') }, 500],
			[{ thrown: Object.assign(new Error('Upstream gateway failure'), { status: 502 }) }, 502],
			[
				{
					error: { code: '57014', message: 'canceling statement due to statement timeout' },
					responseStatus: 500
				},
				503
			],
			[
				{
					error: { code: '', message: 'TypeError: fetch failed' },
					responseStatus: 0
				},
				503
			],
			[{ error: { code: 'XX000', message: 'internal error' }, responseStatus: 500 }, 500]
		]);

		for (const [failureSpec, expectedStatus] of lookupFailures) {
			const rideEventFailClient = makeTableReadFailureClient('activity_events', failureSpec);
			const volEventFailClient = makeTableReadFailureClient('volunteer_events', failureSpec);
			const groupFailClient = makeTableReadFailureClient('groups', failureSpec);

			const createRideLookupRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: rideEventFailClient,
				serviceSupabase: rideEventFailClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed'
			});
			assert.equal(createRideLookupRes.ok, false);
			assert.equal(createRideLookupRes.status, expectedStatus);

			const createVolLookupRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: volEventFailClient,
				serviceSupabase: volEventFailClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'volunteer',
				eventId: 'vol-lookup-1',
				groupId: 'group-claimed'
			});
			assert.equal(createVolLookupRes.ok, false);
			assert.equal(createVolLookupRes.status, expectedStatus);

			const reviewRideLookupRes = await reviewEventSponsorshipRequestCore({
				supabase: rideEventFailClient,
				serviceSupabase: rideEventFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: ridePending.data.id,
				decision: 'approve'
			});
			assert.equal(reviewRideLookupRes.ok, false);
			assert.equal(reviewRideLookupRes.status, expectedStatus);
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');

			const reviewVolLookupRes = await reviewEventSponsorshipRequestCore({
				supabase: volEventFailClient,
				serviceSupabase: volEventFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: volPending.data.id,
				decision: 'approve'
			});
			assert.equal(reviewVolLookupRes.ok, false);
			assert.equal(reviewVolLookupRes.status, expectedStatus);
			assert.equal(db.state.event_sponsorship_requests[1].status, 'pending');

			const cohostCancelLookupRes = await cancelEventSponsorshipRequestCore({
				supabase: rideEventFailClient,
				serviceSupabase: rideEventFailClient,
				user: { id: 'cohost-1' },
				requestId: ridePending.data.id
			});
			assert.equal(cohostCancelLookupRes.ok, false);
			assert.equal(cohostCancelLookupRes.status, expectedStatus);

			const createGroupLookupRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: groupFailClient,
				serviceSupabase: groupFailClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed'
			});
			assert.equal(createGroupLookupRes.ok, false);
			assert.equal(createGroupLookupRes.status, expectedStatus);

			const reviewGroupLookupRes = await reviewEventSponsorshipRequestCore({
				supabase: groupFailClient,
				serviceSupabase: groupFailClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: ridePending.data.id,
				decision: 'approve'
			});
			assert.equal(reviewGroupLookupRes.ok, false);
			assert.equal(reviewGroupLookupRes.status, expectedStatus);
		}

		// Genuine missing target events and invalid UUID syntax (22P02) still return 404.
		const missingCreateRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-does-not-exist',
			groupId: 'group-claimed'
		});
		assert.equal(missingCreateRes.ok, false);
		assert.equal(missingCreateRes.status, 404);

		const invalidUuidClient = makeTableReadFailureClient('activity_events', {
			error: { code: '22P02', message: 'invalid input syntax for type uuid' },
			responseStatus: 400
		});
		const invalidUuidReviewRes = await reviewEventSponsorshipRequestCore({
			supabase: invalidUuidClient,
			serviceSupabase: invalidUuidClient,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: ridePending.data.id,
			decision: 'approve'
		});
		assert.equal(invalidUuidReviewRes.ok, false);
		assert.equal(invalidUuidReviewRes.status, 404);
		assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');

		// Returned DB/transport errors on co-host permission lookups return 5xx instead of collapsing to 403.
		const cohostPermFailClient = makeTableReadFailureClient('activity_hosts', {
			error: { code: '57014', message: 'canceling statement due to statement timeout' },
			responseStatus: 500
		});
		const cohostCreatePermRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: cohostPermFailClient,
			serviceSupabase: cohostPermFailClient,
			user: { id: 'cohost-1', email: 'cohost@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(cohostCreatePermRes.ok, false);
		assert.equal(cohostCreatePermRes.status, 503);

		const cohostCancelPermRes = await cancelEventSponsorshipRequestCore({
			supabase: cohostPermFailClient,
			serviceSupabase: cohostPermFailClient,
			user: { id: 'cohost-1' },
			requestId: ridePending.data.id
		});
		assert.equal(cohostCancelPermRes.ok, false);
		assert.equal(cohostCancelPermRes.status, 503);
		assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
	} finally {
		console.error = origError;
	}
});

test('replacement, same-group, and new submissions plus host clearing and approval/cancel races are guarded, checked, and recoverable across returned/thrown failures', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.groups.push({
		id: 'group-external-2',
		name: 'Sonoran Velo',
		slug: 'sonoran-velo',
		city: 'Scottsdale',
		state_region: 'AZ',
		public_contact_email: 'board@sonoranvelo.example'
	});
	db.state.group_members.push({
		group_id: 'group-external-2',
		user_id: 'club-owner-2',
		role: 'owner'
	});
	db.state.profiles.push({
		user_id: 'club-owner-2',
		full_name: 'Morgan Velo',
		email: 'morgan@sonoranvelo.example',
		admin: false
	});

	/** @type {any[]} */
	const sentEmails = [];
	/** @param {any} payload */
	const sendEmailStub = async (payload) => {
		sentEmails.push(payload);
	};

	/** @type {any[][]} */
	const loggedErrors = [];
	const origError = console.error;
	console.error = (...args) => {
		loggedErrors.push(args);
	};

	try {
		// --- 1. Replacement submission (group-claimed -> group-external-2) ---
		// Seed initial pending request for group-claimed, then set host_group_id = 'group-managed' to exercise host clearing too.
		const initialCreate = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed',
			message: 'Initial note for Desert Wheelmen',
			sendEmailFn: sendEmailStub
		});
		assert.equal(initialCreate.ok, true);
		assert.equal(initialCreate.status, 201);
		assert.equal(sentEmails.length, 1);
		assert.ok(initialCreate.data);
		const pendingId = initialCreate.data.id;

		db.state.activity_events[0].host_group_id = 'group-managed';

		/**
		 * @param {{
		 *   failRequestUpdate?: { thrown?: any, error?: any, responseStatus?: number, zeroRows?: boolean } | null,
		 *   failHostClear?: { thrown?: any, error?: any, responseStatus?: number, mutateBefore?: () => void } | null,
		 *   failRollback?: { thrown?: any, error?: any, responseStatus?: number } | null
		 * }} rules
		 */
		function makeSubmissionFaultClient(rules) {
			let requestUpdateCount = 0;
			return {
				/** @param {string} table */
				from(table) {
					if (table === 'event_sponsorship_requests') {
						const realTable = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realTable.select(cols, options),
							/** @param {any} payload */
							insert: (payload) => realTable.insert(payload),
							delete: () => {
								if (rules.failRollback) {
									const settleRollback = () =>
										rules.failRollback?.thrown
											? Promise.reject(rules.failRollback.thrown)
											: Promise.resolve({
													data: null,
													error: rules.failRollback?.error,
													status: rules.failRollback?.responseStatus ?? 500
												});
									const chain = {
										eq: () => chain,
										select: () => chain,
										maybeSingle: () => settleRollback(),
										/**
										 * @param {any} onFulfilled
										 * @param {any} onRejected
										 */
										then: (onFulfilled, onRejected) =>
											settleRollback().then(onFulfilled, onRejected)
									};
									return chain;
								}
								return realTable.delete();
							},
							/** @param {any} patch */
							update: (patch) => {
								requestUpdateCount += 1;
								const activeRule =
									requestUpdateCount === 1 ? rules.failRequestUpdate : rules.failRollback;
								if (!activeRule) {
									return realTable.update(patch);
								}
								const settle = () => {
									if ('thrown' in activeRule && activeRule.thrown) {
										return Promise.reject(activeRule.thrown);
									}
									if ('zeroRows' in activeRule && activeRule.zeroRows) {
										return Promise.resolve({ data: null, error: null, status: 200 });
									}
									return Promise.resolve({
										data: null,
										error: activeRule.error,
										...(activeRule.responseStatus !== undefined
											? { status: activeRule.responseStatus }
											: {})
									});
								};
								const chain = {
									eq: () => chain,
									select: () => chain,
									maybeSingle: () => settle(),
									single: () => settle(),
									/**
									 * @param {any} onFulfilled
									 * @param {any} onRejected
									 */
									then: (onFulfilled, onRejected) => settle().then(onFulfilled, onRejected)
								};
								return chain;
							}
						};
					}

					if (table === 'activity_events' && rules.failHostClear) {
						const realTable = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realTable.select(cols, options),
							/** @param {any} patch */
							update: (patch) => {
								if (rules.failHostClear?.mutateBefore) {
									rules.failHostClear.mutateBefore();
									return realTable.update(patch);
								}
								const settleHost = () =>
									rules.failHostClear?.thrown
										? Promise.reject(rules.failHostClear.thrown)
										: Promise.resolve({
												data: null,
												error: rules.failHostClear?.error,
												...(rules.failHostClear?.responseStatus !== undefined
													? { status: rules.failHostClear.responseStatus }
													: {})
											});
								const chain = {
									eq: () => chain,
									select: () => chain,
									maybeSingle: () => settleHost(),
									/**
									 * @param {any} onFulfilled
									 * @param {any} onRejected
									 */
									then: (onFulfilled, onRejected) => settleHost().then(onFulfilled, onRejected)
								};
								return chain;
							}
						};
					}

					return db.client.from(table);
				}
			};
		}

		// 1a. Replacement update failures (returned & thrown) never cancel or overwrite existingPending and never clear host_group_id.
		for (const [failSpec, expectedStatus] of /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ thrown: new Error('Unexpected replacement DB error') }, 500],
			[{ error: { code: '57014', message: 'statement timeout' }, responseStatus: 500 }, 503],
			[{ error: { code: '23514', message: 'check constraint' }, responseStatus: 400 }, 400],
			[{ zeroRows: true }, 409]
		])) {
			loggedErrors.length = 0;
			const client = makeSubmissionFaultClient({ failRequestUpdate: failSpec });
			const res = await createOrUpdateEventSponsorshipRequestCore({
				supabase: client,
				serviceSupabase: client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-external-2',
				message: 'Replacement note for Sonoran Velo',
				sendEmailFn: sendEmailStub
			});
			assert.equal(res.ok, false);
			assert.equal(res.status, expectedStatus);
			if ('zeroRows' in failSpec && failSpec.zeroRows) {
				assert.equal(res.error, 'Sponsorship request state changed. Refresh and try again.');
				assert.equal(loggedErrors.length, 0);
			} else {
				assert.equal(res.error, 'Unable to create sponsorship request.');
				assert.equal(loggedErrors.length, 1);
				assert.equal(loggedErrors[0][0], 'Unable to replace pending sponsorship request');
			}
			assert.equal(db.state.event_sponsorship_requests.length, 1);
			assert.equal(db.state.event_sponsorship_requests[0].id, pendingId);
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
			assert.equal(db.state.event_sponsorship_requests[0].group_id, 'group-claimed');
			assert.equal(
				db.state.event_sponsorship_requests[0].message,
				'Initial note for Desert Wheelmen'
			);
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
			assert.equal(sentEmails.length, 1);
		}

		// 1b. Replacement update succeeds, then host clearing fails (returned & thrown) -> checked restore reverts group_id and message.
		for (const [hostFailSpec, expectedStatus] of /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ thrown: new Error('Unexpected host reset failure') }, 500],
			[{ error: { code: '57014', message: 'statement timeout' }, responseStatus: 500 }, 503],
			[{ error: { code: '42501', message: 'permission denied' }, responseStatus: 403 }, 403]
		])) {
			const client = makeSubmissionFaultClient({ failHostClear: hostFailSpec });
			const res = await createOrUpdateEventSponsorshipRequestCore({
				supabase: client,
				serviceSupabase: client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-external-2',
				message: 'Replacement note for Sonoran Velo',
				sendEmailFn: sendEmailStub
			});
			assert.equal(res.ok, false);
			assert.equal(res.status, expectedStatus);
			assert.equal(db.state.event_sponsorship_requests.length, 1);
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
			assert.equal(db.state.event_sponsorship_requests[0].group_id, 'group-claimed');
			assert.equal(
				db.state.event_sponsorship_requests[0].message,
				'Initial note for Desert Wheelmen'
			);
			assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
			assert.equal(sentEmails.length, 1);
		}

		// 1c. Double-fault on replacement: host clearing fails (e.g. 409 concurrent host change) AND restore fails (returned error)
		//     -> escalates to retryable 503, and subsequent retry recovers cleanly (clears host_group_id & notifies target managers once).
		const doubleFaultReplaceClient = makeSubmissionFaultClient({
			failHostClear: {
				mutateBefore: () => {
					db.state.activity_events[0].host_group_id = 'group-claimed';
				}
			},
			failRollback: {
				error: { code: '57014', message: 'statement timeout during rollback' },
				responseStatus: 500
			}
		});
		const doubleFaultReplaceRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: doubleFaultReplaceClient,
			serviceSupabase: doubleFaultReplaceClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-external-2',
			message: 'Replacement note for Sonoran Velo',
			sendEmailFn: sendEmailStub
		});
		assert.equal(doubleFaultReplaceRes.ok, false);
		assert.equal(doubleFaultReplaceRes.status, 503);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
		assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
		assert.equal(db.state.event_sponsorship_requests[0].group_id, 'group-external-2');
		assert.equal(sentEmails.length, 1);

		// Retry after double-fault finishes clearing host_group_id and sends the missed notification email to group-external-2.
		const recoveredReplaceRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-external-2',
			message: 'Replacement note for Sonoran Velo',
			sendEmailFn: sendEmailStub
		});
		assert.equal(recoveredReplaceRes.ok, true);
		assert.equal(recoveredReplaceRes.notified, true);
		assert.equal(db.state.activity_events[0].host_group_id, null);
		assert.equal(db.state.event_sponsorship_requests.length, 1);
		assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
		assert.equal(db.state.event_sponsorship_requests[0].group_id, 'group-external-2');
		assert.equal(sentEmails.length, 2);
		assert.deepEqual(sentEmails[1].to, ['morgan@sonoranvelo.example']);

		// Clean replacement back to group-claimed when host_group_id is already null succeeds in one guarded write (201, notified: true).
		const cleanReplaceBackRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed',
			message: 'Back to Desert Wheelmen',
			sendEmailFn: sendEmailStub
		});
		assert.equal(cleanReplaceBackRes.ok, true);
		assert.equal(cleanReplaceBackRes.status, 201);
		assert.equal(cleanReplaceBackRes.notified, true);
		assert.equal(db.state.event_sponsorship_requests.length, 1);
		assert.equal(db.state.event_sponsorship_requests[0].group_id, 'group-claimed');
		assert.equal(db.state.event_sponsorship_requests[0].message, 'Back to Desert Wheelmen');
		assert.equal(sentEmails.length, 3);

		// --- 2. Same-group submission + guarded host clearing & compensation ---
		db.state.activity_events[0].host_group_id = 'group-managed';

		// 2a. Same-group 0-row race (request concurrently reviewed) returns 409 without clearing host_group_id.
		const sameGroupRaceClient = makeSubmissionFaultClient({
			failRequestUpdate: { zeroRows: true }
		});
		const sameGroupRaceRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: sameGroupRaceClient,
			serviceSupabase: sameGroupRaceClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed',
			message: 'Should conflict on 0 pending rows'
		});
		assert.equal(sameGroupRaceRes.ok, false);
		assert.equal(sameGroupRaceRes.status, 409);
		assert.equal(
			sameGroupRaceRes.error,
			'Sponsorship request state changed. Refresh and try again.'
		);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		assert.equal(db.state.event_sponsorship_requests[0].message, 'Back to Desert Wheelmen');

		// 2b. Same-group host-clearing failures (returned error, thrown error, and concurrent host conflict) restore prior message.
		for (const [hostFailSpec, expectedStatus] of /** @type {const} */ ([
			[{ thrown: new TypeError('fetch failed') }, 503],
			[{ error: { code: 'XX000', message: 'internal error' }, responseStatus: 500 }, 500],
			[
				{
					mutateBefore: () => {
						db.state.activity_events[0].host_group_id = 'group-claimed';
					}
				},
				409
			]
		])) {
			db.state.activity_events[0].host_group_id = 'group-managed';
			const client = makeSubmissionFaultClient({ failHostClear: hostFailSpec });
			const res = await createOrUpdateEventSponsorshipRequestCore({
				supabase: client,
				serviceSupabase: client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed',
				message: 'Updated note during host clear fault'
			});
			assert.equal(res.ok, false);
			assert.equal(res.status, expectedStatus);
			assert.equal(db.state.event_sponsorship_requests[0].message, 'Back to Desert Wheelmen');
			assert.equal(db.state.event_sponsorship_requests[0].status, 'pending');
		}

		// 2c. Same-group retry succeeds, clears host_group_id, and subsequent note updates do not spam emails.
		db.state.activity_events[0].host_group_id = 'group-managed';
		const sameGroupRetryRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed',
			message: 'Recovered same-group note'
		});
		assert.equal(sameGroupRetryRes.ok, true);
		assert.equal(sameGroupRetryRes.status, 200);
		assert.equal(db.state.activity_events[0].host_group_id, null);
		assert.equal(db.state.event_sponsorship_requests[0].message, 'Recovered same-group note');

		const followUpSameGroupRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed',
			message: 'Second edit while personal hosted',
			sendEmailFn: sendEmailStub
		});
		assert.equal(followUpSameGroupRes.ok, true);
		assert.equal(followUpSameGroupRes.status, 200);
		assert.equal(followUpSameGroupRes.notified, false);
		assert.equal(followUpSameGroupRes.data?.requesterName, 'Community organizer');
		assert.equal(sentEmails.length, 3);

		// --- 3. New submission + host clearing double-fault & cancel fallback ---
		db.state.volunteer_events.push({
			id: 'vol-recover-1',
			title: 'Canal Bench Repair',
			slug: 'canal-bench-repair',
			status: 'published',
			event_start: '2026-12-21T15:00:00.000Z',
			event_end: '2026-12-21T18:00:00.000Z',
			timezone: 'America/Phoenix',
			host_user_id: 'organizer-1',
			created_by_user_id: 'organizer-1',
			host_group_id: 'group-managed',
			contact_email: 'alex@organizer.example'
		});

		// Non-maybeSingle delete rollback paths (both without select() and with select() lacking maybeSingle()):
		// 1) Direct await deleteQuery succeeds -> deletes inserted request without falling back to cancel.
		// 2) Direct await deleteQuery fails or deletes 0 rows -> logs delete fallback error (when error returned) and cancels inserted request.
		for (const withSelectNoMaybeSingle of [false, true]) {
			const deleteSuccessNoMaybeClient = {
				/** @param {string} table */
				from(table) {
					if (table === 'volunteer_events') {
						const realVol = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realVol.select(cols, options),
							update: () => ({
								eq: () =>
									Promise.resolve({
										data: null,
										error: { code: '42501', message: 'denied' },
										status: 403
									})
							})
						};
					}
					if (table === 'event_sponsorship_requests') {
						const realReq = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realReq.select(cols, options),
							/** @param {any} payload */
							insert: (payload) => realReq.insert(payload),
							delete: () => {
								const baseDel = realReq.delete();
								const chain = {
									/**
									 * @param {string} col
									 * @param {any} val
									 */
									eq(col, val) {
										baseDel.eq(col, val);
										return chain;
									},
									...(withSelectNoMaybeSingle ? { select: () => ({}) } : {}),
									/**
									 * @param {any} onFulfilled
									 * @param {any} onRejected
									 */
									then: (onFulfilled, onRejected) => baseDel.then(onFulfilled, onRejected)
								};
								return chain;
							},
							update: () => {
								throw new Error('cancel fallback should not run when await deleteQuery succeeds');
							}
						};
					}
					return db.client.from(table);
				}
			};
			const beforeReqCount = db.state.event_sponsorship_requests.length;
			const delSuccessRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: deleteSuccessNoMaybeClient,
				serviceSupabase: deleteSuccessNoMaybeClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'volunteer',
				eventId: 'vol-recover-1',
				groupId: 'group-external-2',
				message: 'Non-maybeSingle delete success',
				sendEmailFn: sendEmailStub
			});
			assert.equal(delSuccessRes.ok, false);
			assert.equal(delSuccessRes.status, 403);
			assert.equal(db.state.event_sponsorship_requests.length, beforeReqCount);
			assert.equal(db.state.volunteer_events[0].host_group_id, 'group-managed');

			loggedErrors.length = 0;
			const deleteErrorFallbackNoMaybeClient = {
				/** @param {string} table */
				from(table) {
					if (table === 'volunteer_events') {
						const realVol = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realVol.select(cols, options),
							update: () => ({
								eq: () =>
									Promise.resolve({
										data: null,
										error: { code: '42501', message: 'denied' },
										status: 403
									})
							})
						};
					}
					if (table === 'event_sponsorship_requests') {
						const realReq = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => realReq.select(cols, options),
							/** @param {any} payload */
							insert: (payload) => realReq.insert(payload),
							delete: () => {
								const chain = {
									eq: () => chain,
									...(withSelectNoMaybeSingle ? { select: () => ({}) } : {}),
									/**
									 * @param {any} onFulfilled
									 * @param {any} onRejected
									 */
									then: (onFulfilled, onRejected) =>
										Promise.resolve({
											data: null,
											count: 0,
											error: { code: '42501', message: 'delete denied' }
										}).then(onFulfilled, onRejected)
								};
								return chain;
							},
							/** @param {any} patch */
							update: (patch) => realReq.update(patch)
						};
					}
					return db.client.from(table);
				}
			};
			const delFallbackRes = await createOrUpdateEventSponsorshipRequestCore({
				supabase: deleteErrorFallbackNoMaybeClient,
				serviceSupabase: deleteErrorFallbackNoMaybeClient,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'volunteer',
				eventId: 'vol-recover-1',
				groupId: 'group-external-2',
				message: 'Non-maybeSingle delete fallback to cancel',
				sendEmailFn: sendEmailStub
			});
			assert.equal(delFallbackRes.ok, false);
			assert.equal(delFallbackRes.status, 403);
			assert.ok(
				loggedErrors.some(
					(entry) =>
						entry[0] ===
						'Unable to delete inserted sponsorship request during host rollback; attempting cancel fallback'
				)
			);
			const cancelledFallbackRows = db.state.event_sponsorship_requests.filter(
				(r) => r.volunteer_event_id === 'vol-recover-1' && r.status === 'cancelled'
			);
			assert.equal(cancelledFallbackRows.length, 1);
			db.state.event_sponsorship_requests = db.state.event_sponsorship_requests.filter(
				(r) => r.volunteer_event_id !== 'vol-recover-1'
			);
		}

		// Double-fault on new volunteer insert: volunteer_events clear fails AND delete+cancel rollback both fail -> 503, then retry recovers.
		const volDoubleFaultClient = {
			/** @param {string} table */
			from(table) {
				if (table === 'volunteer_events') {
					const realVol = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realVol.select(cols, options),
						update: () => ({
							eq: () => Promise.resolve({ data: null, error: { code: '42501', message: 'denied' } })
						})
					};
				}
				if (table === 'event_sponsorship_requests') {
					const realReq = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realReq.select(cols, options),
						/** @param {any} payload */
						insert: (payload) => realReq.insert(payload),
						delete: () => ({
							eq: () => Promise.reject(new TypeError('fetch failed during delete'))
						}),
						update: () => ({
							eq: () => Promise.reject(new TypeError('fetch failed during cancel fallback'))
						})
					};
				}
				return db.client.from(table);
			}
		};

		const volDoubleFaultRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: volDoubleFaultClient,
			serviceSupabase: volDoubleFaultClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'volunteer',
			eventId: 'vol-recover-1',
			groupId: 'group-external-2',
			message: 'Volunteer sponsorship note',
			sendEmailFn: sendEmailStub
		});
		assert.equal(volDoubleFaultRes.ok, false);
		assert.equal(volDoubleFaultRes.status, 503);
		assert.equal(db.state.volunteer_events[0].host_group_id, 'group-managed');
		assert.equal(sentEmails.length, 3);

		const volRecoveredRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'volunteer',
			eventId: 'vol-recover-1',
			groupId: 'group-external-2',
			message: 'Volunteer sponsorship note',
			sendEmailFn: sendEmailStub
		});
		assert.equal(volRecoveredRes.ok, true);
		assert.equal(volRecoveredRes.notified, true);
		assert.equal(db.state.volunteer_events[0].host_group_id, null);
		assert.equal(sentEmails.length, 4);
		assert.ok(volRecoveredRes.data);
		const volReqId = volRecoveredRes.data.id;

		// --- 4. Approval/decline/cancel affected-row & double-fault races ---
		// 4a. 0-row link update (event vanished between lookup and link) returns 404 and leaves request pending.
		const vanishedLinkClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'volunteer_events') {
					return db.client.from(table);
				}
				const realVol = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => realVol.select(cols, options),
					update: () => {
						const chain = {
							eq: () => chain,
							select: () => chain,
							maybeSingle: () => Promise.resolve({ data: null, error: null, status: 200 })
						};
						return chain;
					}
				};
			}
		};
		const vanishedApproveRes = await reviewEventSponsorshipRequestCore({
			supabase: vanishedLinkClient,
			serviceSupabase: vanishedLinkClient,
			user: { id: 'club-owner-2' },
			groupSlug: 'sonoran-velo',
			requestId: volReqId,
			decision: 'approve'
		});
		assert.equal(vanishedApproveRes.ok, false);
		assert.equal(vanishedApproveRes.status, 404);
		const volReqState = db.state.event_sponsorship_requests.find((r) => r.id === volReqId);
		assert.equal(volReqState?.status, 'pending');
		assert.equal(db.state.volunteer_events[0].host_group_id, null);

		// 4b. Approval double-fault (event links group-external-2, request update fails with 409, AND rollback fails with 503):
		//     escalates to 503, and a subsequent 'decline' cleans up the uncommitted host_group_id back to null!
		let volUpdateCalls = 0;
		const reviewDoubleFaultClient = {
			/** @param {string} table */
			from(table) {
				if (table === 'volunteer_events') {
					const realVol = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realVol.select(cols, options),
						/** @param {any} patch */
						update: (patch) => {
							volUpdateCalls += 1;
							if (volUpdateCalls === 1) {
								return realVol.update(patch);
							}
							const chain = {
								eq: () => chain,
								select: () => chain,
								maybeSingle: () =>
									Promise.resolve({
										data: null,
										error: { code: '57014', message: 'rollback timeout' },
										status: 500
									})
							};
							return chain;
						}
					};
				}
				if (table === 'event_sponsorship_requests') {
					const realReq = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realReq.select(cols, options),
						update: () => {
							const chain = {
								eq: () => chain,
								select: () => chain,
								maybeSingle: () =>
									Promise.resolve({
										data: null,
										error: { code: '23514', message: 'check constraint' },
										status: 400
									})
							};
							return chain;
						}
					};
				}
				return db.client.from(table);
			}
		};
		const reviewDoubleFaultRes = await reviewEventSponsorshipRequestCore({
			supabase: reviewDoubleFaultClient,
			serviceSupabase: reviewDoubleFaultClient,
			user: { id: 'club-owner-2' },
			groupSlug: 'sonoran-velo',
			requestId: volReqId,
			decision: 'approve'
		});
		assert.equal(reviewDoubleFaultRes.ok, false);
		assert.equal(reviewDoubleFaultRes.status, 503);
		assert.equal(db.state.volunteer_events[0].host_group_id, 'group-external-2');
		assert.equal(volReqState?.status, 'pending');

		const declineAfterDoubleFaultRes = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-2' },
			groupSlug: 'sonoran-velo',
			requestId: volReqId,
			decision: 'decline',
			decisionNote: 'Capacity full this month'
		});
		assert.equal(declineAfterDoubleFaultRes.ok, true);
		assert.equal(declineAfterDoubleFaultRes.status, 200);
		assert.equal(db.state.volunteer_events[0].host_group_id, null);
		assert.equal(volReqState?.status, 'declined');

		// 4c. Concurrent same-group double-approval race preserves winner's host_group_id instead of rolling it back,
		//     and concurrent cancel after approval returns 409 without overwriting 'approved' status.
		const concurrentApproveClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'event_sponsorship_requests') {
					return db.client.from(table);
				}
				const realReq = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => realReq.select(cols, options),
					update: () => {
						// Simulate another admin of group-claimed committing 'approved' right before this update executes
						const target = db.state.event_sponsorship_requests.find((r) => r.id === pendingId);
						if (target) {
							target.status = 'approved';
						}
						db.state.activity_events[0].host_group_id = 'group-claimed';
						const chain = {
							eq: () => chain,
							select: () => chain,
							maybeSingle: () => Promise.resolve({ data: null, error: null, status: 200 })
						};
						return chain;
					}
				};
			}
		};
		const concurrentSecondApproveRes = await reviewEventSponsorshipRequestCore({
			supabase: concurrentApproveClient,
			serviceSupabase: concurrentApproveClient,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: pendingId,
			decision: 'approve'
		});
		assert.equal(concurrentSecondApproveRes.ok, false);
		assert.equal(concurrentSecondApproveRes.status, 409);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
		assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');

		// Reset to pending momentarily during lookup, then flip to approved before cancel update runs -> 409, stays 'approved'.
		db.state.event_sponsorship_requests[0].status = 'pending';
		const concurrentCancelClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'event_sponsorship_requests') {
					return db.client.from(table);
				}
				const realReq = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => realReq.select(cols, options),
					/** @param {any} patch */
					update: (patch) => {
						db.state.event_sponsorship_requests[0].status = 'approved';
						return realReq.update(patch);
					}
				};
			}
		};
		const concurrentCancelRes = await cancelEventSponsorshipRequestCore({
			supabase: concurrentCancelClient,
			serviceSupabase: concurrentCancelClient,
			user: { id: 'organizer-1' },
			requestId: pendingId
		});
		assert.equal(concurrentCancelRes.ok, false);
		assert.equal(concurrentCancelRes.status, 409);
		assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');
		assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
	} finally {
		console.error = origError;
	}
});

test('claim-status/group-management fail-closed checks, guarded approval host-race checks, 0-row re-read outages, thrown delete rollback fallbacks, and post-double-fault cancel/approve/decline recovery preserve state invariants', async () => {
	const db = createInMemorySponsorshipDb();
	db.state.groups.push({
		id: 'group-external-3',
		name: 'Canyon Cranks',
		slug: 'canyon-cranks',
		city: 'Flagstaff',
		state_region: 'AZ',
		public_contact_email: 'owners@canyoncranks.example'
	});
	db.state.group_members.push({
		group_id: 'group-external-3',
		user_id: 'club-owner-3',
		role: 'owner'
	});
	db.state.profiles.push({
		user_id: 'club-owner-3',
		full_name: 'Riley Cranks',
		email: 'riley@canyoncranks.example',
		admin: false
	});

	const origError = console.error;
	console.error = () => {};

	try {
		// 1. Claim-status and group-management lookup errors fail closed (503 on transient DB code 08006,
		//    403 on RLS 42501) instead of stripping SQLSTATE codes or bypassing GROUP_ALREADY_MANAGED.
		const transientClaimFailClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'group_members') {
					return db.client.from(table);
				}
				const chain = {
					select: () => chain,
					eq: () => chain,
					in: () => chain,
					/**
					 * @param {any} onFulfilled
					 * @param {any} onRejected
					 */
					then: (onFulfilled, onRejected) =>
						Promise.resolve({
							data: null,
							count: null,
							error: { code: '08006', message: 'server closed the connection unexpectedly' },
							status: 500
						}).then(onFulfilled, onRejected)
				};
				return chain;
			}
		};
		const claimFailRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: transientClaimFailClient,
			serviceSupabase: transientClaimFailClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-managed'
		});
		assert.equal(claimFailRes.ok, false);
		assert.equal(claimFailRes.status, 503);
		assert.equal(db.state.event_sponsorship_requests.length, 0);

		let groupMemberCallCount = 0;
		const groupAccess403Client = {
			/** @param {string} table */
			from(table) {
				if (table !== 'group_members') {
					return db.client.from(table);
				}
				groupMemberCallCount += 1;
				// Let claim-status head count succeed (call 1), then fail groupAccess check (call 2) with 42501
				if (groupMemberCallCount === 1) {
					return db.client.from(table);
				}
				const chain = {
					select: () => chain,
					eq: () => chain,
					in: () => chain,
					/**
					 * @param {any} onFulfilled
					 * @param {any} onRejected
					 */
					then: (onFulfilled, onRejected) =>
						Promise.resolve({
							data: null,
							error: { code: '42501', message: 'permission denied for table group_members' },
							status: 403
						}).then(onFulfilled, onRejected)
				};
				return chain;
			}
		};
		const groupAccess403Res = await createOrUpdateEventSponsorshipRequestCore({
			supabase: groupAccess403Client,
			serviceSupabase: groupAccess403Client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-managed'
		});
		assert.equal(groupAccess403Res.ok, false);
		assert.equal(groupAccess403Res.status, 403);
		assert.equal(db.state.event_sponsorship_requests.length, 0);

		// 2. Thrown delete() failure during rollbackInsertedSponsorshipRequest falls back to status = 'cancelled',
		//    and cascade-deleted event (404) during clearEventHostGroupForSponsorship preserves 404 instead of 503.
		db.state.activity_events[0].host_group_id = 'group-managed';
		const thrownDeleteCancelFallbackClient = {
			/** @param {string} table */
			from(table) {
				if (table === 'activity_events') {
					const realEvents = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realEvents.select(cols, options),
						update: () => ({
							eq: () =>
								Promise.resolve({
									data: null,
									error: { code: '42501', message: 'denied' },
									status: 403
								})
						})
					};
				}
				if (table === 'event_sponsorship_requests') {
					const realReq = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realReq.select(cols, options),
						/** @param {any} payload */
						insert: (payload) => realReq.insert(payload),
						delete: () => ({
							eq: () => Promise.reject(new Error('DELETE privileges unavailable'))
						}),
						/** @param {any} patch */
						update: (patch) => realReq.update(patch)
					};
				}
				return db.client.from(table);
			}
		};
		const fallbackRollbackRes = await createOrUpdateEventSponsorshipRequestCore({
			supabase: thrownDeleteCancelFallbackClient,
			serviceSupabase: thrownDeleteCancelFallbackClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(fallbackRollbackRes.ok, false);
		assert.equal(fallbackRollbackRes.status, 403);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		assert.equal(db.state.event_sponsorship_requests.length, 1);
		assert.equal(db.state.event_sponsorship_requests[0].status, 'cancelled');

		// Cascade-deleted event during clearEventHostGroupForSponsorship on replacement preserves 404 (not false 503).
		db.state.activity_events.push({
			id: 'ride-cascade-1',
			activity_type: 'ride',
			title: 'Ephemeral Ride',
			slug: 'ephemeral-ride',
			status: 'draft',
			starts_at: '2026-12-22T14:00:00.000Z',
			ends_at: '2026-12-22T16:00:00.000Z',
			timezone: 'America/Phoenix',
			host_user_id: 'organizer-1',
			created_by_user_id: 'organizer-1',
			host_group_id: null,
			contact_email: 'alex@organizer.example'
		});
		const cascadeSeed = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-cascade-1',
			groupId: 'group-claimed'
		});
		assert.equal(cascadeSeed.ok, true);
		const ephemRide = db.state.activity_events.find((r) => r.id === 'ride-cascade-1');
		assert.ok(ephemRide);
		ephemRide.host_group_id = 'group-managed';

		const cascadeDeleteDuringClearClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'activity_events') {
					return db.client.from(table);
				}
				const realEvents = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => realEvents.select(cols, options),
					/** @param {any} patch */
					update: (patch) => {
						// Simulate ON DELETE CASCADE removing both the ride and its pending sponsorship request
						db.state.activity_events = db.state.activity_events.filter(
							(r) => r.id !== 'ride-cascade-1'
						);
						db.state.event_sponsorship_requests = db.state.event_sponsorship_requests.filter(
							(r) => r.activity_event_id !== 'ride-cascade-1'
						);
						return realEvents.update(patch);
					}
				};
			}
		};
		const cascade404Res = await createOrUpdateEventSponsorshipRequestCore({
			supabase: cascadeDeleteDuringClearClient,
			serviceSupabase: cascadeDeleteDuringClearClient,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-cascade-1',
			groupId: 'group-external-3'
		});
		assert.equal(cascade404Res.ok, false);
		assert.equal(cascade404Res.status, 404);

		// 3. Concurrent host_group_id change right before attachApprovedHostGroupToEvent returns 409
		//    without clobbering the concurrent host_group_id or marking the request approved.
		db.state.activity_events[0].host_group_id = null;
		const ridePending = await createOrUpdateEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1', email: 'alex@organizer.example' },
			eventType: 'ride',
			eventId: 'ride-1',
			groupId: 'group-claimed'
		});
		assert.equal(ridePending.ok, true);
		assert.ok(ridePending.data);
		const rideReqId = ridePending.data.id;

		const concurrentHostChangeOnApproveClient = {
			/** @param {string} table */
			from(table) {
				if (table !== 'activity_events') {
					return db.client.from(table);
				}
				const realEvents = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => realEvents.select(cols, options),
					/** @param {any} patch */
					update: (patch) => {
						// Organizer attaches group-managed right before club-owner-1's link update runs
						db.state.activity_events[0].host_group_id = 'group-managed';
						return realEvents.update(patch);
					}
				};
			}
		};
		const hostRaceApproveRes = await reviewEventSponsorshipRequestCore({
			supabase: concurrentHostChangeOnApproveClient,
			serviceSupabase: concurrentHostChangeOnApproveClient,
			user: { id: 'club-owner-1' },
			groupSlug: 'desert-wheelmen',
			requestId: rideReqId,
			decision: 'approve'
		});
		assert.equal(hostRaceApproveRes.ok, false);
		assert.equal(hostRaceApproveRes.status, 409);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		assert.equal(
			db.state.event_sponsorship_requests.find((r) => r.id === rideReqId)?.status,
			'pending'
		);

		// 4. Re-read failure (returned error & thrown error) on 0-row concurrent race in reviewEventSponsorshipRequestCore
		//    returns 503 WITHOUT rolling back a committed concurrent approval's host_group_id!
		db.state.activity_events[0].host_group_id = null;
		for (const recheckFailure of [
			{ error: { code: '57014', message: 'statement timeout' }, status: 500 },
			{ thrown: new TypeError('fetch failed') }
		]) {
			const reqRecord = db.state.event_sponsorship_requests.find((r) => r.id === rideReqId);
			assert.ok(reqRecord);
			reqRecord.status = 'pending';
			db.state.activity_events[0].host_group_id = null;

			let reqSelectCalls = 0;
			const blindRereadOutageClient = {
				/** @param {string} table */
				from(table) {
					if (table !== 'event_sponsorship_requests') {
						return db.client.from(table);
					}
					const realReq = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => {
							reqSelectCalls += 1;
							if (reqSelectCalls === 1) {
								return realReq.select(cols, options);
							}
							const chain = {
								eq: () => chain,
								maybeSingle: () =>
									'thrown' in recheckFailure && recheckFailure.thrown
										? Promise.reject(recheckFailure.thrown)
										: Promise.resolve({
												data: null,
												error: recheckFailure.error,
												status: recheckFailure.status
											})
							};
							return chain;
						},
						update: () => {
							// Another manager already committed 'approved' & linked group-claimed
							reqRecord.status = 'approved';
							db.state.activity_events[0].host_group_id = 'group-claimed';
							const chain = {
								eq: () => chain,
								select: () => chain,
								maybeSingle: () => Promise.resolve({ data: null, error: null, status: 200 })
							};
							return chain;
						}
					};
				}
			};

			const blindRereadRes = await reviewEventSponsorshipRequestCore({
				supabase: blindRereadOutageClient,
				serviceSupabase: blindRereadOutageClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: rideReqId,
				decision: 'approve'
			});
			assert.equal(blindRereadRes.ok, false);
			assert.equal(blindRereadRes.status, 503);
			assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
			assert.equal(reqRecord.status, 'approved');
		}

		// Cancelling an already-approved requestId deterministically returns 409 (even before update).
		const cancelApprovedRes = await cancelEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1' },
			requestId: rideReqId
		});
		assert.equal(cancelApprovedRes.ok, false);
		assert.equal(cancelApprovedRes.status, 409);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');

		// 5. Post-approval-double-fault recovery via retry of 'approve', retry of cancel (after cancel-cleanup fault),
		//    and preservation of legitimate direct group hosting on 'decline'.
		const reqRecord = db.state.event_sponsorship_requests.find((r) => r.id === rideReqId);
		assert.ok(reqRecord);
		reqRecord.status = 'pending';
		reqRecord.group_id = 'group-external-3';
		// Simulate uncommitted orphan host_group_id = 'group-external-3' from a prior double-faulted approval
		db.state.activity_events[0].host_group_id = 'group-external-3';

		// 5a. Retry of 'approve' after double-fault commits status = 'approved' and keeps host_group_id = 'group-external-3'.
		const retryApproveAfterDoubleFault = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-3' },
			groupSlug: 'canyon-cranks',
			requestId: rideReqId,
			decision: 'approve'
		});
		assert.equal(retryApproveAfterDoubleFault.ok, true);
		assert.equal(retryApproveAfterDoubleFault.status, 200);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-external-3');
		assert.equal(reqRecord.status, 'approved');

		// 5b. Reset to double-faulted state (pending + orphaned host_group_id = 'group-external-3');
		//     simulate cancel succeeding on status = 'cancelled' while orphan cleanup + pending restore BOTH fail (503),
		//     then verify retrying cancel by requestId finishes cleaning host_group_id back to null!
		reqRecord.status = 'pending';
		db.state.activity_events[0].host_group_id = 'group-external-3';
		let cancelReqUpdateCalls = 0;
		const cancelCleanupDoubleFaultClient = {
			/** @param {string} table */
			from(table) {
				if (table === 'activity_events') {
					return {
						select: () => ({
							eq: () => ({
								eq: () => ({
									maybeSingle: () => Promise.reject(new TypeError('fetch failed'))
								})
							})
						})
					};
				}
				if (table === 'event_sponsorship_requests') {
					const realReq = db.client.from(table);
					return {
						/**
						 * @param {any} cols
						 * @param {any} options
						 */
						select: (cols, options) => realReq.select(cols, options),
						/** @param {any} patch */
						update: (patch) => {
							cancelReqUpdateCalls += 1;
							if (cancelReqUpdateCalls === 1) {
								return realReq.update(patch);
							}
							return {
								eq: () => ({
									eq: () => Promise.reject(new TypeError('fetch failed during restore'))
								})
							};
						}
					};
				}
				return db.client.from(table);
			}
		};
		const cancelDoubleFaultRes = await cancelEventSponsorshipRequestCore({
			supabase: cancelCleanupDoubleFaultClient,
			serviceSupabase: cancelCleanupDoubleFaultClient,
			user: { id: 'organizer-1' },
			requestId: rideReqId
		});
		assert.equal(cancelDoubleFaultRes.ok, false);
		assert.equal(cancelDoubleFaultRes.status, 503);
		assert.equal(reqRecord.status, 'cancelled');
		assert.equal(db.state.activity_events[0].host_group_id, 'group-external-3');

		// Retry of cancel on the already-'cancelled' requestId cleans up the orphaned host_group_id!
		const cancelRetryRes = await cancelEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'organizer-1' },
			requestId: rideReqId
		});
		assert.equal(cancelRetryRes.ok, true);
		assert.equal(cancelRetryRes.status, 200);
		assert.equal(db.state.activity_events[0].host_group_id, null);

		// 5c. Legitimate direct host-group management (host_user_id manages group-managed) is NOT wiped out on 'decline'.
		db.state.activity_events[0].host_user_id = 'organizer-1';
		db.state.activity_events[0].host_group_id = 'group-managed';
		db.state.group_members.push({
			group_id: 'group-managed',
			user_id: 'club-owner-3',
			role: 'owner'
		});
		reqRecord.status = 'pending';
		reqRecord.group_id = 'group-managed';
		const declineLegitManagedRes = await reviewEventSponsorshipRequestCore({
			supabase: db.client,
			serviceSupabase: db.client,
			user: { id: 'club-owner-3' },
			groupSlug: 'organizer-own-club',
			requestId: rideReqId,
			decision: 'decline'
		});
		assert.equal(declineLegitManagedRes.ok, true);
		assert.equal(declineLegitManagedRes.status, 200);
		assert.equal(db.state.activity_events[0].host_group_id, 'group-managed');
		assert.equal(reqRecord.status, 'declined');
	} finally {
		console.error = origError;
	}
});

test('multi-save draft transitions keep a single volunteer_events row, send one sponsorship email, and preserve published status on edit saves', async () => {
	const db = createInMemorySponsorshipDb();
	const sentEmails = [];
	const sendEmailStub = async (payload) => {
		sentEmails.push(payload);
	};

	// First draft save on /volunteer/new creates a single draft volunteer_events record
	await db.client
		.from('volunteer_events')
		.insert({
			id: 'vol-draft-1',
			title: 'Canal Path Cleanup',
			slug: 'canal-path-cleanup',
			status: 'draft',
			event_start: '2026-12-12T15:00:00.000Z',
			event_end: '2026-12-12T18:00:00.000Z',
			timezone: 'America/Phoenix',
			host_user_id: 'organizer-1',
			created_by_user_id: 'organizer-1',
			host_group_id: null,
			contact_email: 'alex@organizer.example'
		})
		.single();

	const firstSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-draft-1',
		groupId: 'group-claimed',
		message: 'Initial draft request for cleanup supplies',
		sendEmailFn: sendEmailStub
	});
	assert.equal(firstSponsorship.ok, true);
	assert.equal(firstSponsorship.status, 201);
	assert.equal(sentEmails.length, 1);

	// Subsequent draft saves / Cmd+S on /volunteer/[slug]/edit update the same event in place
	await db.client
		.from('volunteer_events')
		.update({
			title: 'Canal Path Cleanup & Coffee',
			status: 'draft',
			updated_at: '2026-12-01T10:05:00.000Z'
		})
		.eq('id', 'vol-draft-1')
		.single();

	const secondSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-draft-1',
		groupId: 'group-claimed',
		message: 'Updated shift counts before publishing',
		sendEmailFn: sendEmailStub
	});
	assert.equal(secondSponsorship.ok, true);
	assert.equal(secondSponsorship.status, 200);
	assert.equal(secondSponsorship.notified, false);

	// Publishing transitions the existing row to 'published' and later Save changes keeps status = 'published'
	await db.client
		.from('volunteer_events')
		.update({ status: 'published', updated_at: '2026-12-01T10:10:00.000Z' })
		.eq('id', 'vol-draft-1')
		.single();

	await db.client
		.from('volunteer_events')
		.update({ summary: 'Gloves provided at check-in', updated_at: '2026-12-01T10:15:00.000Z' })
		.eq('id', 'vol-draft-1')
		.single();

	assert.equal(db.state.volunteer_events.length, 1);
	assert.equal(db.state.volunteer_events[0].slug, 'canal-path-cleanup');
	assert.equal(db.state.volunteer_events[0].status, 'published');
	assert.equal(sentEmails.length, 1);

	// Verify route and form contracts for redirect, navigation lock, and status preservation
	const volunteerNewSource = readFileSync(
		resolve(repoRoot, 'src/routes/volunteer/new/+page.svelte'),
		'utf8'
	);
	assert.match(
		volunteerNewSource,
		/goto\(`\/volunteer\/\$\{encodeURIComponent\(createdEvent\.slug\)\}\/edit`,\s*\{\s*replaceState:\s*true\s*\}\)/
	);
	assert.match(volunteerNewSource, /if\s*\(saving\s*\|\|\s*navigatingAfterSave\)\s*return;/);

	const volunteerFormSource = readFileSync(
		resolve(repoRoot, 'src/lib/components/volunteer/VolunteerEventForm.svelte'),
		'utf8'
	);
	assert.match(volunteerFormSource, /Save changes/);
	assert.match(volunteerFormSource, /!isEditMode\s*\|\|\s*isDraftStatus/);

	const volunteerEditSource = readFileSync(
		resolve(repoRoot, 'src/routes/volunteer/[slug]/edit/+page.svelte'),
		'utf8'
	);
	assert.match(volunteerEditSource, /<svelte:window\s+onkeydown=\{handleKeydown\}\s*\/>/);
	assert.doesNotMatch(volunteerEditSource, /eventDetails\.status\s*=\s*'draft'/);
});

test('staged host preservation avoids premature host_group_id clears and prevents SQLSTATE 42501 co-host lockouts', async () => {
	const db = createInMemorySponsorshipDb();
	const externalGroup = {
		id: 'group-external-2',
		name: 'Sonoran Velo',
		slug: 'sonoran-velo',
		city: 'Scottsdale',
		state_region: 'AZ',
		public_contact_email: 'info@sonoranvelo.example'
	};
	db.state.groups.push(externalGroup);
	db.state.group_members.push({
		group_id: 'group-external-2',
		user_id: 'other-owner-2',
		role: 'owner'
	});

	db.state.volunteer_events.push({
		id: 'vol-affiliated-1',
		title: 'Desert Aid Station',
		slug: 'desert-aid-station',
		status: 'published',
		event_start: '2026-12-20T14:00:00.000Z',
		event_end: '2026-12-20T19:00:00.000Z',
		timezone: 'America/Phoenix',
		host_user_id: 'club-owner-1',
		created_by_user_id: 'club-owner-1',
		host_group_id: 'group-claimed',
		contact_email: 'jordan@club.example'
	});
	db.state.volunteer_event_hosts.push({
		event_id: 'vol-affiliated-1',
		user_id: 'organizer-1'
	});

	// Simulate private.authorize_event_host_group_change() trigger for authenticated co-host updates
	function simulateCohostEventUpdate(actorUserId, patch) {
		const current = db.state.volunteer_events[0];
		const nextHostGroupId =
			patch.host_group_id !== undefined ? patch.host_group_id : current.host_group_id;
		const changed = String(current.host_group_id ?? '') !== String(nextHostGroupId ?? '');
		if (changed && nextHostGroupId !== null) {
			const managesNextGroup = db.state.group_members.some(
				(m) =>
					m.group_id === nextHostGroupId &&
					m.user_id === actorUserId &&
					(m.role === 'owner' || m.role === 'admin')
			);
			if (!managesNextGroup) {
				const err = new Error('Not authorized to attach event to host group');
				/** @type {any} */ (err).code = '42501';
				throw err;
			}
		}
		Object.assign(current, patch);
	}

	// Co-host stages an UNCLAIMED or EXTERNAL group locally: eventDetails.hostGroupId remains 'group-claimed'
	let localHostGroupId = db.state.volunteer_events[0].host_group_id;
	let stagedSponsorshipGroupId = 'group-external-2';
	assert.equal(stagedSponsorshipGroupId, 'group-external-2');

	// Background autosave runs while staging is open -> host_group_id is unchanged, no 42501
	simulateCohostEventUpdate('organizer-1', {
		title: 'Desert Aid Station (Updated)',
		host_group_id: localHostGroupId
	});
	assert.equal(db.state.volunteer_events[0].host_group_id, 'group-claimed');

	// Co-host clicks Cancel on staging -> staging clears and host_group_id stays 'group-claimed' without 42501
	stagedSponsorshipGroupId = '';
	simulateCohostEventUpdate('organizer-1', {
		summary: 'Restored original club card cleanly',
		host_group_id: localHostGroupId
	});
	assert.equal(stagedSponsorshipGroupId, '');
	assert.equal(db.state.volunteer_events[0].host_group_id, 'group-claimed');

	// Explicit confirmation submits sponsorship request -> server resets host_group_id to null via serviceSupabase
	const sponsorshipRes = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-affiliated-1',
		groupId: 'group-external-2'
	});
	assert.equal(sponsorshipRes.ok, true);
	assert.equal(db.state.volunteer_events[0].host_group_id, null);

	// Client syncs localHostGroupId = null with skipAutosave so later co-host edits never send stale 'group-claimed'
	localHostGroupId = null;
	assert.doesNotThrow(() => {
		simulateCohostEventUpdate('organizer-1', {
			summary: 'Follow-up edit after sponsorship submission',
			host_group_id: localHostGroupId
		});
	});
	assert.equal(db.state.volunteer_events[0].host_group_id, null);

	const selectorSource = readFileSync(
		resolve(repoRoot, 'src/lib/components/groups/HostOrganizationSelector.svelte'),
		'utf8'
	);
	assert.match(selectorSource, /function cancelStaging\(\)/);
	assert.doesNotMatch(selectorSource, /submitImmediateSponsorshipRequest/);

	const volunteerEditSource = readFileSync(
		resolve(repoRoot, 'src/routes/volunteer/[slug]/edit/+page.svelte'),
		'utf8'
	);
	assert.match(
		volunteerEditSource,
		/function handleActiveSponsorshipRequestChange[\s\S]*?savedEventDetails\s*=\s*\{\s*\.\.\.savedEventDetails,\s*hostGroupId:\s*''\s*\}/
	);

	const rideEditorSource = readFileSync(
		resolve(repoRoot, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	assert.doesNotMatch(
		rideEditorSource,
		/function handleSponsorshipChange[\s\S]{0,220}hostGroupId:\s*''/
	);
});

test('draft sponsorship previews authorize target club managers, sanitize private fields, block unauthorized viewers, and degrade on missing schema', async () => {
	const db = createInMemorySponsorshipDb();

	// Create a draft ride and a draft volunteer event under personal hosting (host_group_id = null)
	db.state.activity_events.push({
		id: 'ride-draft-preview',
		activity_type: 'ride',
		title: 'Draft Moonlight Ride',
		slug: 'draft-moonlight-ride',
		status: 'draft',
		starts_at: '2026-12-18T02:00:00.000Z',
		ends_at: '2026-12-18T04:00:00.000Z',
		timezone: 'America/Phoenix',
		host_user_id: 'organizer-1',
		created_by_user_id: 'organizer-1',
		host_group_id: null,
		contact_email: 'private-ride-host@organizer.example'
	});

	db.state.volunteer_events.push({
		id: 'vol-draft-preview',
		title: 'Draft Bike Valet',
		slug: 'draft-bike-valet',
		status: 'draft',
		summary: 'Secure bike parking for festival attendees',
		description: 'Volunteers check in bikes and hand out claim tags.',
		event_type_slug: 'marshal',
		event_start: '2026-12-19T16:00:00.000Z',
		event_end: '2026-12-19T21:00:00.000Z',
		timezone: 'America/Phoenix',
		location_name: 'Civic Space Park',
		host_user_id: 'organizer-1',
		created_by_user_id: 'organizer-1',
		host_group_id: null,
		contact_email: 'private-vol-host@organizer.example',
		contact_phone: '602-555-0199'
	});
	db.state.volunteer_event_types.push({
		slug: 'marshal',
		event_type: 'Course Marshal',
		description: 'Event support'
	});
	db.state.volunteer_opportunities.push({
		id: 'opp-valet-1',
		event_id: 'vol-draft-preview',
		title: 'Valet Intake Crew',
		opportunity_type: 'coordination',
		min_volunteers: 2,
		max_volunteers: 6
	});
	db.state.volunteer_opportunity_shifts.push({
		id: 'shift-valet-1',
		opportunity_id: 'opp-valet-1',
		starts_at: '2026-12-19T16:00:00.000Z',
		ends_at: '2026-12-19T18:30:00.000Z',
		timezone: 'America/Phoenix',
		capacity: 4
	});
	db.state.volunteer_custom_questions.push({
		id: 'question-valet-1',
		event_id: 'vol-draft-preview',
		field_key: 'tshirt_size',
		label: 'T-shirt size',
		field_type: 'select',
		options: ['S', 'M', 'L'],
		is_required: false,
		position: 0
	});

	const rideReq = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-draft-preview',
		groupId: 'group-claimed',
		message: 'Please preview our route before publishing'
	});
	assert.equal(rideReq.ok, true);

	const volReq = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'volunteer',
		eventId: 'vol-draft-preview',
		groupId: 'group-claimed',
		message: 'Please review shifts before we open signups'
	});
	assert.equal(volReq.ok, true);

	// Queue exposes eventStatus = 'draft' and public paths so GroupSponsorshipQueue can badge and link them
	const queueItems = await listGroupSponsorshipRequestsCore({
		serviceSupabase: db.client,
		groupId: 'group-claimed',
		group: db.state.groups[0]
	});
	assert.equal(queueItems.length, 2);
	assert.ok(queueItems.every((item) => Boolean(item && item.eventStatus === 'draft')));

	// Target club owner gets authorized preview for both pending draft ride and volunteer event
	const ridePreviewAuth = await verifyPendingSponsorshipPreviewCore({
		supabase: db.client,
		serviceSupabase: db.client,
		userId: 'club-owner-1',
		eventType: 'ride',
		slug: 'draft-moonlight-ride'
	});
	assert.ok(ridePreviewAuth);
	assert.equal(ridePreviewAuth.event.id, 'ride-draft-preview');
	assert.equal(ridePreviewAuth.group?.slug, 'desert-wheelmen');

	const volPreviewAuth = await verifyPendingSponsorshipPreviewCore({
		supabase: db.client,
		serviceSupabase: db.client,
		userId: 'club-owner-1',
		eventType: 'volunteer',
		slug: 'draft-bike-valet'
	});
	assert.ok(volPreviewAuth);
	assert.equal(volPreviewAuth.event.id, 'vol-draft-preview');
	assert.equal(volPreviewAuth.group?.name, 'Desert Wheelmen');

	// Sanitized ride preview strips private emails, phones, RSVPs, and email templates
	const sanitizedRide = sanitizeRideSponsorshipPreview({
		activity: {
			id: 'ride-draft-preview',
			title: 'Draft Moonlight Ride',
			status: 'draft',
			contact_email: 'private-ride-host@organizer.example',
			contact_phone: '602-555-0100'
		},
		canManageRsvps: true,
		occurrences: [
			{
				id: 'occ-1',
				starts_at: '2026-12-18T02:00:00.000Z',
				rsvps: [{ id: 'rsvp-1', participant_email: 'secret@rider.example' }]
			}
		],
		hosts: [
			{
				userId: 'organizer-1',
				profile: {
					userId: 'organizer-1',
					fullName: 'Alex Rider',
					email: 'alex@organizer.example'
				}
			}
		],
		groupManagers: [
			{
				userId: 'club-owner-1',
				role: 'owner',
				profile: {
					userId: 'club-owner-1',
					fullName: 'Jordan Board',
					email: 'jordan@club.example'
				}
			}
		],
		emailTemplates: [{ id: 'tmpl-1', subject: 'Private reminder' }]
	});
	assert.ok(sanitizedRide);
	assert.equal(sanitizedRide.canManageRsvps, false);
	assert.equal(sanitizedRide.activity.contact_email, null);
	assert.equal(sanitizedRide.activity.contact_phone, null);
	assert.deepEqual(sanitizedRide.occurrences[0].rsvps, []);
	assert.equal(sanitizedRide.hosts[0].profile?.fullName, 'Alex Rider');
	assert.equal(sanitizedRide.hosts[0].profile?.email, null);
	assert.equal(sanitizedRide.groupManagers[0].profile?.email, null);
	assert.deepEqual(sanitizedRide.emailTemplates, []);

	// Sanitized volunteer preview loads shifts & questions via serviceSupabase while omitting PII and management flags
	const volPreviewPayload = await loadVolunteerSponsorshipPreviewCore({
		serviceSupabase: db.client,
		eventId: volPreviewAuth.event.id
	});
	assert.ok(volPreviewPayload);
	assert.equal(volPreviewPayload.isSponsorshipPreview, true);
	assert.equal(volPreviewPayload.canManage, false);
	assert.equal(volPreviewPayload.canManageEvent, false);
	assert.equal(volPreviewPayload.draftForbidden, false);
	assert.equal(volPreviewPayload.event.contact_email, null);
	assert.equal(volPreviewPayload.event.contact_phone, null);
	assert.equal(volPreviewPayload.organizerEmail, '');
	assert.deepEqual(volPreviewPayload.signups, []);
	assert.deepEqual(volPreviewPayload.profiles, []);
	assert.equal(volPreviewPayload.opportunities.length, 1);
	assert.equal(volPreviewPayload.opportunities[0].shifts.length, 1);
	assert.equal(volPreviewPayload.customQuestions.length, 1);

	// Anonymous visitors, unrelated users, and managers of other groups are denied preview access
	assert.equal(
		await verifyPendingSponsorshipPreviewCore({
			supabase: db.client,
			serviceSupabase: db.client,
			userId: null,
			eventType: 'volunteer',
			slug: 'draft-bike-valet'
		}),
		null
	);
	assert.equal(
		await verifyPendingSponsorshipPreviewCore({
			supabase: db.client,
			serviceSupabase: db.client,
			userId: 'random-visitor-99',
			eventType: 'volunteer',
			slug: 'draft-bike-valet'
		}),
		null
	);
	assert.equal(
		await verifyPendingSponsorshipPreviewCore({
			supabase: db.client,
			serviceSupabase: db.client,
			userId: 'organizer-1',
			eventType: 'ride',
			slug: 'draft-moonlight-ride'
		}),
		null
	);

	// Declined requests no longer grant draft preview access
	assert.ok(rideReq.data);
	await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: rideReq.data.id,
		decision: 'decline'
	});
	assert.equal(
		await verifyPendingSponsorshipPreviewCore({
			supabase: db.client,
			serviceSupabase: db.client,
			userId: 'club-owner-1',
			eventType: 'ride',
			slug: 'draft-moonlight-ride'
		}),
		null
	);

	// Missing schema (42P01) degrades cleanly to null while emitting a warning diagnostic without throwing HTTP 500
	const missingSchemaClient = {
		from(table) {
			if (table !== 'event_sponsorship_requests') {
				return db.client.from(table);
			}
			const missingErr = {
				code: '42P01',
				message: 'relation "public.event_sponsorship_requests" does not exist'
			};
			const chain = {
				select: () => chain,
				eq: () => chain,
				order: () => chain,
				limit: () => chain,
				then: (resolve, reject) =>
					Promise.resolve({ data: null, error: missingErr }).then(resolve, reject)
			};
			return chain;
		}
	};
	/** @type {string[]} */
	const previewWarnings = [];
	const origPreviewWarn = console.warn;
	console.warn = (msg) => previewWarnings.push(String(msg));
	try {
		assert.equal(
			await verifyPendingSponsorshipPreviewCore({
				supabase: missingSchemaClient,
				serviceSupabase: missingSchemaClient,
				userId: 'club-owner-1',
				eventType: 'volunteer',
				slug: 'draft-bike-valet'
			}),
			null
		);
		assert.deepEqual(previewWarnings, ['Unable to verify pending sponsorship preview']);
	} finally {
		console.warn = origPreviewWarn;
	}

	// Verify merged SeoHead noindex/nofollow and desktop occurrence action guards on preview routes
	const ridePageSource = readFileSync(
		resolve(repoRoot, 'src/routes/ride/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(
		ridePageSource,
		/<SeoHead[\s\S]*?noindex=\{isSponsorshipPreview \|\| activity\?\.status === 'draft'\}[\s\S]*?nofollow=\{isSponsorshipPreview \|\| activity\?\.status === 'draft'\}/
	);
	assert.match(
		ridePageSource,
		/\{#if !isSponsorshipPreview && selectedOccurrence\}[\s\S]*?data-testid="desktop-occurrence-actions"/
	);

	const volunteerPageSource = readFileSync(
		resolve(repoRoot, 'src/routes/volunteer/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(
		volunteerPageSource,
		/<SeoHead[\s\S]*?noindex=\{isSponsorshipPreview \|\| event\.status === 'draft' \|\| draftRestricted \|\| authRequired\}[\s\S]*?nofollow=\{isSponsorshipPreview \|\| event\.status === 'draft'\}/
	);
});

test('ambiguous approval write errors (commit-then-throw, commit-then-return-error, and inconclusive read-back) preserve committed host links and skip premature compensation', async () => {
	const origError = console.error;
	console.error = () => {};
	try {
		// 1. Commit-then-throw across ride and volunteer approvals:
		//    Approval write commits status = 'approved' in DB and then throws a transport/5xx error.
		//    Read-back detects the committed approval, keeps host_group_id linked (zero rollback writes),
		//    runs cache invalidation + organizer notification, and returns 200 OK.
		for (const [eventType, thrownFailure] of /** @type {const} */ ([
			['ride', new TypeError('fetch failed')],
			['volunteer', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
			['ride', new Error('Unexpected upstream proxy disconnect after commit')]
		])) {
			const db = createInMemorySponsorshipDb();
			db.state.volunteer_events.push({
				id: 'vol-commit-throw',
				title: 'Canal Cleanup Crew',
				slug: 'canal-cleanup-crew',
				status: 'published',
				event_start: '2026-12-12T15:00:00.000Z',
				event_end: '2026-12-12T18:00:00.000Z',
				timezone: 'America/Phoenix',
				host_user_id: 'organizer-1',
				created_by_user_id: 'organizer-1',
				host_group_id: null,
				contact_email: 'alex@organizer.example'
			});

			const eventId = eventType === 'ride' ? 'ride-1' : 'vol-commit-throw';
			const created = await createOrUpdateEventSponsorshipRequestCore({
				supabase: db.client,
				serviceSupabase: db.client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType,
				eventId,
				groupId: 'group-claimed'
			});
			assert.equal(created.ok, true);
			assert.ok(created.data);

			const targetTable = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
			let hostRollbackWrites = 0;
			let requestReadBacksAfterCommit = 0;
			let committedApprovalWrite = false;
			/** @type {any[]} */
			const sentEmails = [];
			/** @type {any[]} */
			const invalidatedGroups = [];

			const commitThenThrowClient = {
				/** @param {string} table */
				from(table) {
					if (table === targetTable) {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => inner.select(cols, options),
							/** @param {any} patch */
							update(patch) {
								if (patch && patch.host_group_id !== 'group-claimed') {
									hostRollbackWrites += 1;
								}
								return inner.update(patch);
							}
						};
					}
					if (table === 'event_sponsorship_requests') {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select(cols, options) {
								if (committedApprovalWrite) {
									requestReadBacksAfterCommit += 1;
								}
								return inner.select(cols, options);
							},
							/** @param {any} patch */
							update(patch) {
								const updatedChain = inner.update(patch);
								return {
									/**
									 * @param {string} col
									 * @param {any} val
									 */
									eq(col, val) {
										updatedChain.eq(col, val);
										return this;
									},
									/** @param {any} cols */
									select(cols) {
										updatedChain.select(cols);
										return {
											async maybeSingle() {
												await updatedChain.maybeSingle();
												committedApprovalWrite = true;
												throw thrownFailure;
											}
										};
									}
								};
							}
						};
					}
					return db.client.from(table);
				}
			};

			const res = await reviewEventSponsorshipRequestCore({
				supabase: commitThenThrowClient,
				serviceSupabase: commitThenThrowClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: created.data.id,
				decision: 'approve',
				decisionNote: 'Approved despite network drop!',
				sendEmailFn: async (payload) => sentEmails.push(payload),
				invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
			});

			assert.equal(res.ok, true);
			assert.equal(res.status, 200);
			assert.equal(res.data?.status, 'approved');
			assert.equal(res.data?.decisionNote, 'Approved despite network drop!');
			assert.equal(requestReadBacksAfterCommit, 1);
			assert.equal(hostRollbackWrites, 0);
			const targetRow =
				eventType === 'ride' ? db.state.activity_events[0] : db.state.volunteer_events[0];
			assert.equal(targetRow.host_group_id, 'group-claimed');
			assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');
			assert.equal(invalidatedGroups.length, 1);
			assert.equal(sentEmails.length, 1);
		}

		// 2. Commit-then-return-error across ride and volunteer approvals:
		//    Approval write commits status = 'approved' in DB and returns { data: null, error } (transport/5xx).
		//    Read-back detects the committed approval, keeps host_group_id linked (zero rollback writes),
		//    and returns 200 OK.
		for (const [eventType, returnedFailure, responseStatus] of /** @type {const} */ ([
			['ride', { code: '57014', message: 'canceling statement due to statement timeout' }, 500],
			[
				'volunteer',
				{ code: '', message: 'TypeError: fetch failed', details: 'TypeError: fetch failed' },
				0
			],
			['ride', { code: 'XX000', message: 'upstream gateway error after commit' }, 502]
		])) {
			const db = createInMemorySponsorshipDb();
			db.state.volunteer_events.push({
				id: 'vol-commit-return-err',
				title: 'Spoke Check Clinic',
				slug: 'spoke-check-clinic',
				status: 'published',
				event_start: '2026-12-14T15:00:00.000Z',
				event_end: '2026-12-14T18:00:00.000Z',
				timezone: 'America/Phoenix',
				host_user_id: 'organizer-1',
				created_by_user_id: 'organizer-1',
				host_group_id: null,
				contact_email: 'alex@organizer.example'
			});

			const eventId = eventType === 'ride' ? 'ride-1' : 'vol-commit-return-err';
			const created = await createOrUpdateEventSponsorshipRequestCore({
				supabase: db.client,
				serviceSupabase: db.client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType,
				eventId,
				groupId: 'group-claimed'
			});
			assert.equal(created.ok, true);
			assert.ok(created.data);

			const targetTable = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
			let hostRollbackWrites = 0;
			let requestReadBacksAfterCommit = 0;
			let committedApprovalWrite = false;
			/** @type {any[]} */
			const sentEmails = [];
			/** @type {any[]} */
			const invalidatedGroups = [];

			const commitThenReturnErrorClient = {
				/** @param {string} table */
				from(table) {
					if (table === targetTable) {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => inner.select(cols, options),
							/** @param {any} patch */
							update(patch) {
								if (patch && patch.host_group_id !== 'group-claimed') {
									hostRollbackWrites += 1;
								}
								return inner.update(patch);
							}
						};
					}
					if (table === 'event_sponsorship_requests') {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select(cols, options) {
								if (committedApprovalWrite) {
									requestReadBacksAfterCommit += 1;
								}
								return inner.select(cols, options);
							},
							/** @param {any} patch */
							update(patch) {
								const updatedChain = inner.update(patch);
								return {
									/**
									 * @param {string} col
									 * @param {any} val
									 */
									eq(col, val) {
										updatedChain.eq(col, val);
										return this;
									},
									/** @param {any} cols */
									select(cols) {
										updatedChain.select(cols);
										return {
											async maybeSingle() {
												await updatedChain.maybeSingle();
												committedApprovalWrite = true;
												return {
													data: null,
													error: returnedFailure,
													status: responseStatus
												};
											}
										};
									}
								};
							}
						};
					}
					return db.client.from(table);
				}
			};

			const res = await reviewEventSponsorshipRequestCore({
				supabase: commitThenReturnErrorClient,
				serviceSupabase: commitThenReturnErrorClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: created.data.id,
				decision: 'approve',
				decisionNote: 'Approved despite returned 5xx!',
				sendEmailFn: async (payload) => sentEmails.push(payload),
				invalidateGroupCacheFn: (target) => invalidatedGroups.push(target)
			});

			assert.equal(res.ok, true);
			assert.equal(res.status, 200);
			assert.equal(res.data?.status, 'approved');
			assert.equal(res.data?.decisionNote, 'Approved despite returned 5xx!');
			assert.equal(requestReadBacksAfterCommit, 1);
			assert.equal(hostRollbackWrites, 0);
			const targetRow =
				eventType === 'ride' ? db.state.activity_events[0] : db.state.volunteer_events[0];
			assert.equal(targetRow.host_group_id, 'group-claimed');
			assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');
			assert.equal(invalidatedGroups.length, 1);
			assert.equal(sentEmails.length, 1);
		}

		// 3. Inconclusive read-back after ambiguous approval write (both when committed and when uncommitted):
		//    Returns retryable 5xx WITHOUT compensation (host_group_id stays linked), and recovers cleanly on retry.
		for (const didCommitBeforeOutage of [true, false]) {
			const db = createInMemorySponsorshipDb();
			const created = await createOrUpdateEventSponsorshipRequestCore({
				supabase: db.client,
				serviceSupabase: db.client,
				user: { id: 'organizer-1', email: 'alex@organizer.example' },
				eventType: 'ride',
				eventId: 'ride-1',
				groupId: 'group-claimed'
			});
			assert.equal(created.ok, true);
			assert.ok(created.data);

			let hostRollbackWrites = 0;
			let enteredPostWriteOutage = false;

			const inconclusiveReadBackClient = {
				/** @param {string} table */
				from(table) {
					if (table === 'activity_events') {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select: (cols, options) => inner.select(cols, options),
							/** @param {any} patch */
							update(patch) {
								if (patch && patch.host_group_id !== 'group-claimed') {
									hostRollbackWrites += 1;
								}
								return inner.update(patch);
							}
						};
					}
					if (table === 'event_sponsorship_requests') {
						const inner = db.client.from(table);
						return {
							/**
							 * @param {any} cols
							 * @param {any} options
							 */
							select(cols, options) {
								if (enteredPostWriteOutage) {
									const failChain = {
										eq: () => failChain,
										maybeSingle: () =>
											Promise.resolve({
												data: null,
												error: { code: '08006', message: 'connection failure' },
												status: 503
											})
									};
									return failChain;
								}
								return inner.select(cols, options);
							},
							/** @param {any} patch */
							update(patch) {
								const updatedChain = inner.update(patch);
								return {
									/**
									 * @param {string} col
									 * @param {any} val
									 */
									eq(col, val) {
										updatedChain.eq(col, val);
										return this;
									},
									/** @param {any} cols */
									select(cols) {
										updatedChain.select(cols);
										return {
											async maybeSingle() {
												if (didCommitBeforeOutage) {
													await updatedChain.maybeSingle();
												}
												enteredPostWriteOutage = true;
												throw new TypeError('fetch failed');
											}
										};
									}
								};
							}
						};
					}
					return db.client.from(table);
				}
			};

			const outageRes = await reviewEventSponsorshipRequestCore({
				supabase: inconclusiveReadBackClient,
				serviceSupabase: inconclusiveReadBackClient,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: created.data.id,
				decision: 'approve'
			});

			assert.equal(outageRes.ok, false);
			assert.equal(outageRes.status, 503);
			assert.equal(hostRollbackWrites, 0);
			assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');

			// Once outage clears, retry either completes the pending approval (200) or preserves the already-approved link (409).
			const retryRes = await reviewEventSponsorshipRequestCore({
				supabase: db.client,
				serviceSupabase: db.client,
				user: { id: 'club-owner-1' },
				groupSlug: 'desert-wheelmen',
				requestId: created.data.id,
				decision: 'approve'
			});
			if (didCommitBeforeOutage) {
				assert.equal(retryRes.ok, false);
				assert.equal(retryRes.status, 409);
			} else {
				assert.equal(retryRes.ok, true);
				assert.equal(retryRes.status, 200);
			}
			assert.equal(db.state.activity_events[0].host_group_id, 'group-claimed');
			assert.equal(db.state.event_sponsorship_requests[0].status, 'approved');
		}
	} finally {
		console.error = origError;
	}
});

test('unhosted ride guards reject pre-existing and concurrent unhosting during link-first approval, restore host_user_id on re-hosting, and preserve structured external preview fields', async () => {
	const db = createInMemorySponsorshipDb();

	// 1. Pre-existing unhosted ride cannot be attached via sponsorship approval (409 + cancels pending request).
	const created1 = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.equal(created1.ok, true);
	assert.ok(created1.data);

	db.state.activity_events[0].host_user_id = null;
	db.state.activity_events[0].host_group_id = null;

	const unhostedApproveRes = await reviewEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: created1.data.id,
		decision: 'approve'
	});
	assert.equal(unhostedApproveRes.ok, false);
	assert.equal(unhostedApproveRes.status, 409);
	assert.equal(db.state.activity_events[0].host_group_id, null);
	assert.equal(db.state.event_sponsorship_requests[0].status, 'cancelled');

	// 2. Re-hosting an unhosted ride via immediate sponsorship request restores personal host_user_id.
	const rehostedReq = await createOrUpdateEventSponsorshipRequestCore({
		supabase: db.client,
		serviceSupabase: db.client,
		user: { id: 'organizer-1', email: 'alex@organizer.example' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-claimed'
	});
	assert.equal(rehostedReq.ok, true);
	assert.ok(rehostedReq.data);
	assert.equal(db.state.activity_events[0].host_user_id, 'organizer-1');
	assert.equal(db.state.activity_events[0].host_group_id, null);

	// 3. Concurrent unhosting right between target-event lookup and attachApprovedHostGroupToEvent
	//    is caught by the host_user_id CAS guard (409 + cancels pending request + leaves host_group_id null).
	const raceUnhostClient = {
		/** @param {string} table */
		from(table) {
			if (table === 'activity_events') {
				const inner = db.client.from(table);
				return {
					/**
					 * @param {any} cols
					 * @param {any} options
					 */
					select: (cols, options) => inner.select(cols, options),
					/** @param {any} patch */
					update(patch) {
						// Organizer saves ride as unhosted concurrently before link CAS executes
						db.state.activity_events[0].host_user_id = null;
						db.state.activity_events[0].host_group_id = null;
						return inner.update(patch);
					}
				};
			}
			return db.client.from(table);
		}
	};

	const raceApproveRes = await reviewEventSponsorshipRequestCore({
		supabase: raceUnhostClient,
		serviceSupabase: raceUnhostClient,
		user: { id: 'club-owner-1' },
		groupSlug: 'desert-wheelmen',
		requestId: rehostedReq.data.id,
		decision: 'approve'
	});
	assert.equal(raceApproveRes.ok, false);
	assert.equal(raceApproveRes.status, 409);
	assert.equal(db.state.activity_events[0].host_group_id, null);
	assert.equal(db.state.activity_events[0].host_user_id, null);
	assert.equal(
		db.state.event_sponsorship_requests.find((r) => r.id === rehostedReq.data?.id)?.status,
		'cancelled'
	);

	// 4. sanitizeRideSponsorshipPreview preserves structured external ride fields while stripping contact PII.
	const preview = sanitizeRideSponsorshipPreview({
		activity: {
			id: 'ride-ext-1',
			source_event_id: 'meetup:999',
			contact_email: 'secret@organizer.example',
			contact_phone: '555-0199'
		},
		rideDetails: {
			external_event_url: 'https://www.meetup.com/phx-bikes/events/999/',
			external_organizer_name: 'Phoenix Bike Crew'
		},
		occurrences: [],
		hosts: []
	});
	assert.ok(preview);
	assert.equal(preview.source_event_id, 'meetup:999');
	assert.equal(preview.external_event_url, 'https://www.meetup.com/phx-bikes/events/999/');
	assert.equal(preview.external_organizer_name, 'Phoenix Bike Crew');
	assert.equal(preview.activity?.contact_email, null);
	assert.equal(preview.activity?.contact_phone, null);
});
