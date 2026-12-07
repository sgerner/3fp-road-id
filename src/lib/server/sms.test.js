import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { normalizeE164PhoneNumber } from '../utils/phone.js';
import {
	buildSmsContextKey,
	classifySmsKeyword,
	measureSmsBudget,
	resolveSmsThreadReplyKind,
	shouldApplySmsStatus,
	smsSegmentCount,
	smsProviderMessageId,
	smsProviderStatus,
	subscriptionAllowsSms,
	validateSmsBody
} from '../utils/sms.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const {
	enqueueSms,
	handleSignalWireInbound,
	hasSmsInboxAccess,
	loadSmsThreadsForUser,
	normalizeSmsOutboxThreadMessage
} = await import('./sms.js');
const { executeSmsPreferencesMutation, validateSmsPreferencesMutation } =
	await import('./smsPreferences.js');

function createSmsAccessSupabaseStub(tables = {}) {
	return {
		from(table) {
			const filters = [];
			const evaluateRows = () => {
				const source = Array.isArray(tables[table]) ? tables[table] : [];
				return source.filter((row) =>
					filters.every((filter) => {
						if (filter.type === 'eq') return row?.[filter.column] === filter.value;
						if (filter.type === 'in') return filter.values.includes(row?.[filter.column]);
						return true;
					})
				);
			};

			const builder = {
				select() {
					return builder;
				},
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				in(column, values) {
					filters.push({ type: 'in', column, values });
					return builder;
				},
				limit(count) {
					return Promise.resolve({
						data: evaluateRows().slice(0, count),
						error: null
					});
				},
				maybeSingle() {
					const rows = evaluateRows();
					return Promise.resolve({
						data: rows[0] ?? null,
						error: null
					});
				}
			};
			return builder;
		}
	};
}

test('normalizes SMS phone numbers to E.164', () => {
	assert.equal(normalizeE164PhoneNumber('(480) 286-9717'), '+14802869717');
	assert.equal(normalizeE164PhoneNumber('+44 20 7946 0958'), '+442079460958');
	assert.equal(normalizeE164PhoneNumber('12345'), '');
});

test('counts GSM and Unicode SMS segments conservatively', () => {
	assert.equal(smsSegmentCount('a'.repeat(160)), 1);
	assert.equal(smsSegmentCount('a'.repeat(161)), 2);
	assert.equal(smsSegmentCount('é'.repeat(160)), 1);
	assert.equal(smsSegmentCount('é'.repeat(161)), 2);
	assert.equal(smsSegmentCount('^'.repeat(80)), 1);
	assert.equal(smsSegmentCount('^'.repeat(81)), 2);
	assert.equal(smsSegmentCount('🙂'.repeat(35)), 1);
	assert.equal(smsSegmentCount('🙂'.repeat(36)), 2);
});

test('derives SMS reply kind from thread bike valet reference', () => {
	assert.equal(resolveSmsThreadReplyKind(null), 'admin');
	assert.equal(resolveSmsThreadReplyKind({ activity_event_id: 'ride-1' }), 'admin');
	assert.equal(resolveSmsThreadReplyKind({ volunteer_event_id: 'event-1' }), 'admin');
	assert.equal(resolveSmsThreadReplyKind({ bike_valet_reference: '   ' }), 'admin');
	assert.equal(resolveSmsThreadReplyKind({ bike_valet_reference: 'claim-42' }), 'bike_valet');
	assert.equal(resolveSmsThreadReplyKind({ bikeValetReference: 'claim-99' }), 'bike_valet');
});

test('measures live GSM-7 and UCS-2 SMS budgets including the STOP footer', () => {
	const emptyBudget = measureSmsBudget('');
	assert.equal(emptyBudget.encoding, 'GSM-7');
	assert.equal(emptyBudget.footerUnits, 23);
	assert.equal(emptyBudget.maxMessageUnits, 436);
	assert.equal(emptyBudget.remainingUnits, 436);
	assert.equal(emptyBudget.segments, 0);
	assert.equal(emptyBudget.overLimit, false);

	const maxGsm = measureSmsBudget('a'.repeat(436));
	assert.equal(maxGsm.encoding, 'GSM-7');
	assert.equal(maxGsm.remainingUnits, 0);
	assert.equal(maxGsm.segments, 3);
	assert.equal(maxGsm.overLimit, false);
	assert.doesNotThrow(() => validateSmsBody('a'.repeat(436), { appendStopFooter: true }));

	const overGsm = measureSmsBudget('a'.repeat(437));
	assert.equal(overGsm.encoding, 'GSM-7');
	assert.equal(overGsm.remainingUnits, -1);
	assert.equal(overGsm.segments, 4);
	assert.equal(overGsm.overLimit, true);
	assert.throws(() => validateSmsBody('a'.repeat(437), { appendStopFooter: true }), /3 segments/);

	const manualStop = measureSmsBudget(`${'a'.repeat(437)} Reply STOP`);
	assert.equal(manualStop.footerIncluded, false);
	assert.equal(manualStop.footerUnits, 0);
	assert.equal(manualStop.maxMessageUnits, 459);
	assert.equal(manualStop.remainingUnits, 11);
	assert.equal(manualStop.segments, 3);
	assert.equal(manualStop.overLimit, false);

	const emojiBudget = measureSmsBudget('🚲');
	assert.equal(emojiBudget.encoding, 'UCS-2');
	assert.equal(emojiBudget.messageUnits, 2);
	assert.equal(emojiBudget.maxMessageUnits, 178);
	assert.equal(emojiBudget.remainingUnits, 176);
	assert.equal(emojiBudget.segments, 1);
	assert.equal(emojiBudget.overLimit, false);

	const maxUcs2 = measureSmsBudget(`—${'a'.repeat(177)}`);
	assert.equal(maxUcs2.encoding, 'UCS-2');
	assert.equal(maxUcs2.remainingUnits, 0);
	assert.equal(maxUcs2.segments, 3);
	assert.equal(maxUcs2.overLimit, false);
	assert.doesNotThrow(() => validateSmsBody(`—${'a'.repeat(177)}`, { appendStopFooter: true }));

	const overUcs2 = measureSmsBudget(`—${'a'.repeat(178)}`);
	assert.equal(overUcs2.encoding, 'UCS-2');
	assert.equal(overUcs2.remainingUnits, -1);
	assert.equal(overUcs2.segments, 4);
	assert.equal(overUcs2.overLimit, true);
	assert.throws(
		() => validateSmsBody(`—${'a'.repeat(178)}`, { appendStopFooter: true }),
		/3 segments/
	);
});

test('grants SMS inbox access only to admins, group managers, event hosts, and thread members', async () => {
	assert.equal(await hasSmsInboxAccess(null, 'user-1'), false);
	assert.equal(await hasSmsInboxAccess(createSmsAccessSupabaseStub(), ''), false);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				profiles: [{ user_id: 'rider-1', admin: false }],
				group_members: [{ user_id: 'rider-1', group_id: 'group-1', role: 'member' }]
			}),
			'rider-1'
		),
		false
	);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				profiles: [{ user_id: 'admin-1', admin: true }]
			}),
			'admin-1'
		),
		true
	);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				group_members: [{ user_id: 'group-admin', group_id: 'group-1', role: 'admin' }]
			}),
			'group-admin'
		),
		true
	);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				activity_hosts: [{ user_id: 'ride-cohost', activity_event_id: 'ride-1' }]
			}),
			'ride-cohost'
		),
		true
	);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				volunteer_events: [{ id: 'vol-1', host_user_id: 'vol-host' }]
			}),
			'vol-host'
		),
		true
	);

	assert.equal(
		await hasSmsInboxAccess(
			createSmsAccessSupabaseStub({
				sms_thread_members: [{ user_id: 'member-1', thread_id: 'thread-1' }]
			}),
			'member-1'
		),
		true
	);
});

test('SMS validation adds opt-out language and rejects external links', () => {
	const validated = validateSmsBody('Ride details: https://3fp.org/ride/example', {
		appendStopFooter: true
	});
	assert.match(validated.body, /Reply STOP to opt out/);
	assert.throws(() => validateSmsBody('Visit https://example.com'), /only include links/);
	assert.throws(() => validateSmsBody('Visit example.com'), /only include links/);
	assert.doesNotThrow(() => validateSmsBody('Visit updates.3fp.org/ride/example'));
	assert.throws(() => validateSmsBody('Visit fake3fp.org'), /only include links/);
});

test('subscription eligibility requires the current phone and enabled category', () => {
	const subscription = {
		status: 'active',
		phone_e164: '+14802869717',
		ride_reminders: true,
		volunteer_reminders: false,
		admin_messages: true,
		bike_valet_messages: false
	};
	assert.equal(
		subscriptionAllowsSms(subscription, {
			kind: 'ride_reminder',
			phoneE164: '+14802869717'
		}),
		true
	);
	assert.equal(
		subscriptionAllowsSms(subscription, {
			kind: 'volunteer_reminder',
			phoneE164: '+14802869717'
		}),
		false
	);
	assert.equal(
		subscriptionAllowsSms(subscription, {
			kind: 'admin',
			phoneE164: '+16025550123'
		}),
		false
	);
	assert.equal(
		subscriptionAllowsSms({ ...subscription, status: 'paused' }, { kind: 'admin' }),
		false
	);
});

test('delivery status updates cannot regress from terminal states', () => {
	assert.equal(shouldApplySmsStatus('queued', 'sent'), true);
	assert.equal(shouldApplySmsStatus('sent', 'delivered'), true);
	assert.equal(shouldApplySmsStatus('delivered', 'sent'), false);
	assert.equal(shouldApplySmsStatus('failed', 'sent'), false);
	assert.equal(shouldApplySmsStatus('failed', 'delivered'), true);
});

test('normalizes SignalWire REST and compatibility status payloads', () => {
	assert.equal(
		smsProviderMessageId({ id: 'rest-message-id', status: 'delivered' }),
		'rest-message-id'
	);
	assert.equal(smsProviderStatus({ id: 'rest-message-id', status: 'Delivered' }), 'delivered');
	assert.equal(
		smsProviderMessageId({ MessageSid: 'compat-message-id', MessageStatus: 'sent' }),
		'compat-message-id'
	);
	assert.equal(smsProviderStatus({ MessageStatus: 'SENT' }), 'sent');
});

test('classifies STOP, HELP, and START keywords', () => {
	assert.equal(classifySmsKeyword('STOP!!!'), 'stop');
	assert.equal(classifySmsKeyword('help'), 'help');
	assert.equal(classifySmsKeyword('START'), 'start');
	assert.equal(classifySmsKeyword('Can you help?'), null);
});

test('builds stable context keys for ride, volunteer, and bike valet threads', () => {
	assert.equal(
		buildSmsContextKey({ activityEventId: 'ride-1', activityOccurrenceId: 'occ-1' }),
		'ride:ride-1:occ-1'
	);
	assert.equal(
		buildSmsContextKey({ volunteerEventId: 'event-1', volunteerSignupId: 'signup-1' }),
		'volunteer:event-1:signup-1'
	);
	assert.equal(buildSmsContextKey({ bikeValetReference: 'claim-42' }), 'bike-valet:claim-42');
});

function createSmsRuntimeSupabaseStub(seed = {}) {
	let seq = 1;
	const nextId = (prefix) => `${prefix}-${seq++}`;
	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {
		profiles: [],
		group_members: [],
		activity_events: [],
		activity_occurrences: [],
		activity_hosts: [],
		activity_rsvps: [],
		volunteer_events: [],
		volunteer_event_hosts: [],
		volunteer_opportunities: [],
		volunteer_opportunity_shifts: [],
		volunteer_signups: [],
		volunteer_signup_shifts: [],
		sms_subscriptions: [],
		sms_consent_events: [],
		sms_threads: [],
		sms_thread_members: [],
		sms_messages: [],
		sms_outbox: []
	};
	for (const [key, value] of Object.entries(seed)) {
		tables[key] = Array.isArray(value) ? value.map((item) => ({ ...item })) : [];
	}

	return {
		tables,
		rpc(fnName, params = {}) {
			return {
				single() {
					if (fnName === 'enqueue_sms_outbox') {
						const existing = tables.sms_outbox.find(
							(row) => row.dedupe_key === params.p_dedupe_key
						);
						if (existing) {
							return Promise.resolve({
								data: null,
								error: { code: '23505', message: 'duplicate' }
							});
						}
						const created = {
							id: nextId('outbox'),
							subscription_id: params.p_subscription_id ?? null,
							thread_id: params.p_thread_id ?? null,
							user_id: params.p_user_id ?? null,
							phone_e164: params.p_phone_e164,
							kind: params.p_kind,
							body: params.p_body,
							dedupe_key: params.p_dedupe_key,
							status: 'queued',
							created_by_user_id: params.p_created_by_user_id ?? null,
							metadata: params.p_metadata ?? {},
							created_at: new Date().toISOString(),
							updated_at: new Date().toISOString()
						};
						tables.sms_outbox.push(created);
						return Promise.resolve({ data: { ...created }, error: null });
					}
					return Promise.resolve({ data: null, error: null });
				}
			};
		},
		from(table) {
			if (!tables[table]) tables[table] = [];
			/** @type {Array<(row: Record<string, any>) => boolean>} */
			const filters = [];
			/** @type {{ col: string, asc: boolean } | null} */
			let sortSpec = null;
			/** @type {number | null} */
			let rowLimit = null;
			/** @type {'select' | 'insert' | 'update' | 'upsert'} */
			let op = 'select';
			let headOnly = false;
			/** @type {any} */
			let opPayload = null;
			/** @type {any} */
			let upsertOpts = null;

			const getMatches = () => {
				let rows = tables[table].filter((row) => filters.every((fn) => fn(row)));
				if (sortSpec) {
					const { col, asc } = sortSpec;
					rows = [...rows].sort((a, b) => {
						const left = String(a?.[col] ?? '');
						const right = String(b?.[col] ?? '');
						return asc ? left.localeCompare(right) : right.localeCompare(left);
					});
				}
				if (rowLimit !== null) rows = rows.slice(0, rowLimit);
				return rows;
			};

			const run = () => {
				if (op === 'select') {
					const matched = getMatches();
					if (headOnly) {
						return { data: null, count: matched.length, error: null };
					}
					return { data: matched.map((row) => ({ ...row })), error: null };
				}
				if (op === 'insert') {
					const items = Array.isArray(opPayload) ? opPayload : [opPayload];
					const inserted = items.map((item) => {
						const record = {
							id: item?.id ?? nextId(table),
							status: table === 'sms_threads' ? (item?.status ?? 'open') : item?.status,
							created_at: item?.created_at ?? new Date().toISOString(),
							...item
						};
						tables[table].push(record);
						return { ...record };
					});
					return { data: inserted, error: null };
				}
				if (op === 'upsert') {
					const items = Array.isArray(opPayload) ? opPayload : [opPayload];
					const conflictCols = String(upsertOpts?.onConflict || 'id')
						.split(',')
						.map((c) => c.trim())
						.filter(Boolean);
					const results = [];
					for (const item of items) {
						const idx = tables[table].findIndex((row) =>
							conflictCols.every((col) => row[col] === item[col])
						);
						if (idx >= 0) {
							if (!upsertOpts?.ignoreDuplicates) {
								tables[table][idx] = { ...tables[table][idx], ...item };
							}
							results.push({ ...tables[table][idx] });
						} else {
							const record = {
								id: item?.id ?? nextId(table),
								created_at: item?.created_at ?? new Date().toISOString(),
								...item
							};
							tables[table].push(record);
							results.push({ ...record });
						}
					}
					return { data: results, error: null };
				}
				if (op === 'update') {
					const updated = [];
					for (let i = 0; i < tables[table].length; i += 1) {
						if (filters.every((fn) => fn(tables[table][i]))) {
							tables[table][i] = { ...tables[table][i], ...opPayload };
							updated.push({ ...tables[table][i] });
						}
					}
					return { data: updated, error: null };
				}
				return { data: [], error: null };
			};

			const builder = {
				select(_cols = '*', opts = {}) {
					headOnly = opts?.head === true;
					return builder;
				},
				insert(payload) {
					op = 'insert';
					opPayload = payload;
					return builder;
				},
				upsert(payload, opts = {}) {
					op = 'upsert';
					opPayload = payload;
					upsertOpts = opts;
					return builder;
				},
				update(payload) {
					op = 'update';
					opPayload = payload;
					return builder;
				},
				eq(col, val) {
					filters.push((row) => row?.[col] === val);
					return builder;
				},
				neq(col, val) {
					filters.push((row) => row?.[col] !== val);
					return builder;
				},
				in(col, vals) {
					filters.push((row) => vals.includes(row?.[col]));
					return builder;
				},
				gte(col, val) {
					filters.push((row) => String(row?.[col] ?? '') >= String(val));
					return builder;
				},
				contains(col, needle) {
					filters.push((row) => {
						const target = row?.[col];
						if (!target || typeof target !== 'object') return false;
						return Object.entries(needle).every(([k, v]) => target[k] === v);
					});
					return builder;
				},
				order(col, opts = {}) {
					sortSpec = { col, asc: opts?.ascending !== false };
					return builder;
				},
				limit(n) {
					rowLimit = n;
					return builder;
				},
				maybeSingle() {
					const res = run();
					return Promise.resolve({
						data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data,
						error: res.error
					});
				},
				single() {
					const res = run();
					const item = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
					return Promise.resolve({
						data: item,
						error: item ? null : { message: 'No row returned' }
					});
				},
				then(onFulfilled, onRejected) {
					return Promise.resolve(run()).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

test('loadSmsThreadsForUser merges unsettled sms_outbox rows, sanitizes email-like names, resolves roles, and attaches context links only for authorized threads', async () => {
	const db = createSmsRuntimeSupabaseStub({
		profiles: [
			{ user_id: 'host-vol', full_name: 'Host Volunteer', admin: false },
			{ user_id: 'vol-user', full_name: 'Maya Lin', email: 'maya@example.com' },
			{
				user_id: 'rider-email-name',
				full_name: 'private.rider@example.com',
				email: 'private.rider@example.com'
			}
		],
		volunteer_events: [
			{
				id: 'vol-event-1',
				title: 'Tempe Aid Station',
				slug: 'tempe-aid-station',
				host_user_id: 'host-vol',
				status: 'published'
			}
		],
		activity_events: [
			{
				id: 'ride-event-1',
				title: 'Sunset Loop',
				slug: 'sunset-loop',
				host_user_id: 'host-vol',
				status: 'published'
			},
			{
				id: 'other-ride',
				title: 'Private Other Ride',
				slug: 'private-other-ride',
				host_user_id: 'someone-else',
				status: 'published'
			}
		],
		sms_threads: [
			{
				id: 'thread-vol',
				user_id: 'vol-user',
				phone_e164: '+14805550192',
				volunteer_event_id: 'vol-event-1',
				volunteer_signup_id: 'signup-1',
				context_key: 'volunteer:vol-event-1:signup-1',
				subject: 'Volunteer: Tempe Aid Station',
				status: 'open',
				last_message_at: '2026-10-12T15:40:00.000Z'
			},
			{
				id: 'thread-ride',
				user_id: 'rider-email-name',
				phone_e164: '+16025550148',
				activity_event_id: 'ride-event-1',
				context_key: 'ride:ride-event-1:occ-1',
				subject: 'Ride: Sunset Loop',
				status: 'open',
				last_message_at: '2026-10-12T15:30:00.000Z'
			},
			{
				id: 'thread-valet',
				user_id: 'vol-user',
				phone_e164: '+14805550171',
				bike_valet_reference: 'BV-1',
				context_key: 'valet:BV-1',
				subject: 'Bike Valet: BV-1',
				status: 'open',
				last_message_at: '2026-10-12T15:20:00.000Z'
			},
			{
				id: 'thread-member',
				user_id: 'vol-user',
				phone_e164: '+14805550172',
				context_key: 'general:vol-user',
				subject: 'General Support',
				status: 'open',
				last_message_at: '2026-10-12T15:10:00.000Z'
			},
			{
				id: 'thread-unauthorized',
				user_id: 'vol-user',
				phone_e164: '+16025550199',
				activity_event_id: 'other-ride',
				context_key: 'ride:other-ride:occ-9',
				subject: 'Ride: Private Other Ride',
				status: 'open',
				last_message_at: '2026-10-12T16:00:00.000Z'
			}
		],
		sms_thread_members: [
			{ thread_id: 'thread-valet', user_id: 'host-vol' },
			{ thread_id: 'thread-member', user_id: 'host-vol' }
		],
		sms_messages: [
			{
				id: 'msg-1',
				thread_id: 'thread-vol',
				direction: 'inbound',
				kind: 'system',
				body: 'On my way to check-in!',
				provider_status: 'received',
				created_at: '2026-10-12T15:40:00.000Z'
			},
			{
				id: 'msg-sent-already',
				thread_id: 'thread-vol',
				direction: 'outbound',
				kind: 'admin',
				body: 'Already delivered reply. Reply STOP to opt out.',
				provider_message_id: 'SM_DELIVERED_1',
				provider_status: 'delivered',
				metadata: { outboxId: 'outbox-already-recorded' },
				created_at: '2026-10-12T15:41:00.000Z'
			}
		],
		sms_outbox: [
			{
				id: 'outbox-already-recorded',
				thread_id: 'thread-vol',
				phone_e164: '+14805550192',
				kind: 'admin',
				body: 'Already delivered reply. Reply STOP to opt out.',
				status: 'sent',
				provider_message_id: 'SM_DELIVERED_1',
				provider_status: 'delivered',
				created_at: '2026-10-12T15:41:00.000Z'
			},
			{
				id: 'outbox-failed-1',
				thread_id: 'thread-vol',
				phone_e164: '+14805550192',
				kind: 'admin',
				body: 'Meet at tent B. Reply STOP to opt out.',
				status: 'failed',
				provider_status: 'failed',
				last_error: 'Destination unreachable (30005)',
				created_at: '2026-10-12T15:43:00.000Z'
			},
			{
				id: 'outbox-queued-1',
				thread_id: 'thread-vol',
				phone_e164: '+14805550192',
				kind: 'admin',
				body: 'Queued follow-up reply. Reply STOP to opt out.',
				status: 'queued',
				created_at: '2026-10-12T15:45:00.000Z'
			},
			{
				id: 'outbox-secret',
				thread_id: 'thread-unauthorized',
				phone_e164: '+16025550199',
				kind: 'admin',
				body: 'Secret unauthorized outbox',
				status: 'queued',
				created_at: '2026-10-12T16:05:00.000Z'
			}
		]
	});

	const loaded = await loadSmsThreadsForUser(db, 'host-vol', {
		managementOnly: true,
		managementClient: db
	});
	assert.equal(loaded.length, 4, 'Unauthorized thread must be filtered out');

	const volThread = loaded.find((t) => t.id === 'thread-vol');
	const rideThread = loaded.find((t) => t.id === 'thread-ride');
	const valetThread = loaded.find((t) => t.id === 'thread-valet');
	const memberThread = loaded.find((t) => t.id === 'thread-member');
	assert.ok(volThread && rideThread && valetThread && memberThread);

	assert.equal(volThread.participant_name, 'Maya Lin');
	assert.equal(volThread.participant_role, 'Volunteer');
	assert.equal(volThread.formatted_phone, '(480) 555-0192');
	assert.equal(volThread.context_title, 'Tempe Aid Station');
	assert.equal(volThread.context_href, '/volunteer/tempe-aid-station/manage');
	assert.equal(volThread.context_link_label, 'Open volunteer event');
	assert.equal(
		volThread.messages.length,
		4,
		'Deduplicates recorded sent outbox while merging failed and queued'
	);
	assert.equal(volThread.messages[2].status, 'failed');
	assert.equal(volThread.messages[2].last_error, 'Destination unreachable (30005)');
	assert.equal(volThread.messages[3].status, 'queued');
	assert.equal(volThread.messages[3].outbox_id, 'outbox-queued-1');

	// Email-like profile full_name must never surface as participant_name
	assert.equal(rideThread.participant_name, '');
	assert.equal(JSON.stringify(rideThread).includes('private.rider@example.com'), false);
	assert.equal(rideThread.participant_role, 'Rider');
	assert.equal(rideThread.context_href, '/ride/sunset-loop');
	assert.equal(rideThread.context_link_label, 'Open ride');

	assert.equal(valetThread.participant_role, 'Valet guest');
	assert.equal(valetThread.context_title, 'Claim BV-1');
	assert.equal(memberThread.participant_role, 'Member');
	assert.equal(memberThread.context_title, 'General Support');

	const normalized = normalizeSmsOutboxThreadMessage(db.tables.sms_outbox[2], 'thread-vol');
	assert.equal(normalized?.status, 'queued');
	assert.equal(normalized?.direction, 'outbound');
	assert.equal(normalized?.outbox_id, 'outbox-queued-1');
});

test('executeSmsPreferencesMutation closes general welcome threads and handleSignalWireInbound routes volunteer replies past open general threads to the volunteer host thread', async () => {
	const futureShiftIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
	const db = createSmsRuntimeSupabaseStub({
		profiles: [
			{ user_id: 'vol-1', full_name: 'Sam Volunteer', email: 'sam@example.com', admin: false },
			{ user_id: 'vol-host-1', full_name: 'Pat Host', email: 'pat@example.com', admin: false }
		],
		volunteer_events: [
			{
				id: 'event-open-streets',
				title: 'Open Streets Aid',
				slug: 'open-streets-aid',
				host_user_id: 'vol-host-1',
				status: 'published'
			}
		],
		volunteer_opportunities: [
			{
				id: 'opp-1',
				event_id: 'event-open-streets',
				title: 'Intersection Marshal'
			}
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-1',
				opportunity_id: 'opp-1',
				starts_at: futureShiftIso
			}
		],
		volunteer_signups: [
			{
				id: 'signup-vol-1',
				event_id: 'event-open-streets',
				volunteer_user_id: 'vol-1',
				volunteer_name: 'Sam Volunteer',
				volunteer_email: 'sam@example.com'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-1',
				signup_id: 'signup-vol-1',
				shift_id: 'shift-1',
				status: 'confirmed'
			}
		]
	});

	// 1. Opting in queues the welcome SMS and closes the general welcome thread.
	const prepared = await validateSmsPreferencesMutation({
		userId: 'vol-1',
		serviceSupabase: db,
		body: {
			use_separate_phone: true,
			phone: '(480) 555-0139',
			preserve_profile_phone: true,
			sms_consent: true,
			volunteer_reminders: true,
			admin_messages: true,
			source: 'volunteer-signup'
		}
	});
	assert.equal(prepared.ok, true);
	if (!prepared.ok) throw new Error('Expected SMS opt-in plan to validate');
	const optInOutcome = await executeSmsPreferencesMutation({
		plan: prepared.plan,
		serviceSupabase: db,
		enqueueSms: enqueueSms
	});
	assert.equal(optInOutcome.welcomeQueued, true);
	const welcomeThread = db.tables.sms_threads.find((t) => t.context_key === 'general');
	assert.ok(welcomeThread, 'Expected general welcome thread record');
	assert.equal(welcomeThread.status, 'closed', 'Welcome thread must not remain open');

	// 2. Even if a legacy open general thread exists, inbound volunteer reply routes to the volunteer event thread.
	db.tables.sms_threads.push({
		id: 'legacy-open-general',
		user_id: 'vol-1',
		phone_e164: '+14805550139',
		context_key: 'general',
		subject: 'SMS subscription',
		status: 'open',
		last_message_at: new Date().toISOString()
	});

	const inbound = await handleSignalWireInbound({
		supabase: db,
		payload: {
			From: '+14805550139',
			To: '+18556980165',
			Body: 'Hi! Where should volunteers park tomorrow morning?',
			MessageSid: 'SM_INBOUND_VOL_1'
		}
	});

	assert.equal(inbound.thread.volunteer_event_id, 'event-open-streets');
	assert.equal(inbound.thread.volunteer_signup_id, 'signup-vol-1');
	assert.equal(inbound.thread.context_key, 'volunteer:event-open-streets:signup-vol-1');

	// Host of the volunteer event now sees the volunteer's inbound reply in /messages!
	const hostThreads = await loadSmsThreadsForUser(db, 'vol-host-1', {
		managementOnly: true,
		managementClient: db
	});
	assert.equal(hostThreads.length, 1);
	assert.equal(hostThreads[0].id, inbound.thread.id);
	assert.equal(hostThreads[0].participant_name, 'Sam Volunteer');
	assert.equal(hostThreads[0].participant_role, 'Volunteer');
	assert.equal(hostThreads[0].context_href, '/volunteer/open-streets-aid/manage');
	assert.equal(
		hostThreads[0].messages.some((m) =>
			m.body.includes('Where should volunteers park tomorrow morning?')
		),
		true
	);
});

test('scoped SMS modules report zero TS6133 unused-local diagnostics', () => {
	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
	const scopedModules = [
		'src/lib/server/sms.js',
		'src/lib/server/smsPreferences.js',
		'src/lib/utils/sms.js',
		'src/lib/sms/inlineEnrollment.js'
	];

	const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
	assert.equal(configFile.error, undefined, 'Expected tsconfig.json to parse without errors');

	const rawConfig = existsSync(path.join(repoRoot, '.svelte-kit/tsconfig.json'))
		? configFile.config
		: { ...configFile.config, extends: undefined };
	const parsedConfig = ts.parseJsonConfigFileContent(
		rawConfig,
		ts.sys,
		repoRoot,
		{
			allowJs: true,
			checkJs: true,
			noUnusedLocals: true,
			noEmit: true
		},
		tsconfigPath
	);

	const resolvedModules = scopedModules.map((relativePath) => path.join(repoRoot, relativePath));
	const virtualProbePath = path.join(
		repoRoot,
		'src/lib/server/__ts6133_sms_unused_local_probe__.js'
	);
	const virtualProbeSource =
		'function unusedLocalProbe() {\n\treturn 1;\n}\nexport const ok = 1;\n';

	const baseHost = ts.createCompilerHost(parsedConfig.options, true);
	/** @type {ts.CompilerHost} */
	const host = {
		...baseHost,
		fileExists(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return true;
			return baseHost.fileExists(fileName);
		},
		readFile(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return virtualProbeSource;
			return baseHost.readFile(fileName);
		},
		getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
			if (path.resolve(fileName) === virtualProbePath) {
				return ts.createSourceFile(
					fileName,
					virtualProbeSource,
					languageVersion,
					true,
					ts.ScriptKind.JS
				);
			}
			return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
		}
	};

	const program = ts.createProgram({
		rootNames: [...resolvedModules, virtualProbePath],
		options: parsedConfig.options,
		host
	});

	const probeFile = program.getSourceFile(virtualProbePath);
	assert.ok(probeFile, 'Expected virtual probe source file in TypeScript program');
	const probeTs6133 = program
		.getSemanticDiagnostics(probeFile)
		.filter((diagnostic) => diagnostic.code === 6133);
	assert.equal(probeTs6133.length, 1, 'Expected TS6133 harness to detect unused local function');

	/** @type {string[]} */
	const unusedLocalDiagnostics = [];
	for (const relativePath of scopedModules) {
		const absolutePath = path.join(repoRoot, relativePath);
		const sourceFile = program.getSourceFile(absolutePath);
		assert.ok(sourceFile, `Expected ${relativePath} to be loaded by TypeScript`);

		for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
			if (diagnostic.code !== 6133) continue;
			const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
			const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
			unusedLocalDiagnostics.push(
				`${relativePath}:${position.line + 1}:${position.character + 1} TS6133: ${message}`
			);
		}
	}

	assert.deepEqual(unusedLocalDiagnostics, []);
});
