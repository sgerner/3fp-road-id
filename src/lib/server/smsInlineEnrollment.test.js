import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path, { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
	SMS_INLINE_DEFAULT_CONSENT_TEXT,
	VOLUNTEER_MANAGE_SMS_CATEGORIES,
	VOLUNTEER_SIGNUP_SMS_CATEGORIES,
	createSingleFlightPreferencesLoader,
	emptySmsPreferences,
	getInlineSmsMode,
	getSelectedNewCategoryKeys,
	resolveInlineConsentSource,
	saveInlineSmsPreferences,
	validateInlineSmsInput
} from '../sms/inlineEnrollment.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role";'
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

const { GET: getSmsPreferences, PUT: putSmsPreferences } =
	await import('../../routes/api/sms/preferences/+server.js');

let clientIpCounter = 0;

function nextClientIp() {
	clientIpCounter += 1;
	return `198.51.100.${clientIpCounter}`;
}

/**
 * @param {any} record
 * @param {Record<string, any>} needle
 * @returns {boolean}
 */
function objectContains(record, needle) {
	if (!record || typeof record !== 'object') return false;
	return Object.entries(needle).every(([key, expected]) => {
		if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
			return objectContains(record[key], expected);
		}
		return record[key] === expected;
	});
}

/**
 * @param {{
 *   profiles?: Array<Record<string, any>>,
 *   sms_subscriptions?: Array<Record<string, any>>,
 *   sms_consent_events?: Array<Record<string, any>>,
 *   sms_threads?: Array<Record<string, any>>,
 *   sms_thread_members?: Array<Record<string, any>>,
 *   sms_outbox?: Array<Record<string, any>>,
 *   qr_codes?: Array<Record<string, any>>
 * }} [seed]
 */
function createSmsPreferencesDbStub(seed = {}) {
	let idCounter = 100;
	const nextId = (/** @type {string} */ prefix) => {
		idCounter += 1;
		return `${prefix}-${idCounter}`;
	};

	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {
		profiles: (seed.profiles ?? []).map((row) => ({ ...row })),
		sms_subscriptions: (seed.sms_subscriptions ?? []).map((row) => ({ ...row })),
		sms_consent_events: (seed.sms_consent_events ?? []).map((row) => ({ ...row })),
		sms_threads: (seed.sms_threads ?? []).map((row) => ({ ...row })),
		sms_thread_members: (seed.sms_thread_members ?? []).map((row) => ({ ...row })),
		sms_outbox: (seed.sms_outbox ?? []).map((row) => ({ ...row })),
		qr_codes: (seed.qr_codes ?? []).map((row) => ({ ...row }))
	};

	let profilePhoneReads = 0;
	let profileWrites = 0;

	/**
	 * @param {string} table
	 */
	function from(table) {
		if (!(table in tables)) {
			tables[table] = [];
		}
		/** @type {Array<(row: Record<string, any>) => boolean>} */
		const filters = [];
		/** @type {{ column: string, ascending: boolean } | null} */
		let sortOrder = null;
		/** @type {number | null} */
		let maxRows = null;
		/** @type {'select' | 'insert' | 'update' | 'upsert' | 'delete'} */
		let operation = 'select';
		/** @type {string} */
		let selectedColumns = '*';
		/** @type {any} */
		let payload = null;
		/** @type {any} */
		let upsertOptions = null;

		const matchingRows = () => {
			let rows = tables[table].filter((row) => filters.every((fn) => fn(row)));
			if (sortOrder) {
				const { column, ascending } = sortOrder;
				rows = [...rows].sort((a, b) => {
					const left = String(a?.[column] ?? '');
					const right = String(b?.[column] ?? '');
					return ascending ? left.localeCompare(right) : right.localeCompare(left);
				});
			}
			if (maxRows !== null) {
				rows = rows.slice(0, maxRows);
			}
			return rows;
		};

		const execute = () => {
			if (operation === 'select') {
				if (
					table === 'profiles' &&
					(selectedColumns.trim() === '*' || /\bphone\b/.test(selectedColumns))
				) {
					profilePhoneReads += 1;
				}
				return {
					data: matchingRows().map((row) => ({ ...row })),
					error: null
				};
			}

			if (table === 'profiles') profileWrites += 1;

			if (operation === 'insert') {
				const items = Array.isArray(payload) ? payload : [payload];
				/** @type {Array<Record<string, any>>} */
				const inserted = [];
				for (const item of items) {
					const record = {
						id: item?.id ?? nextId(table),
						created_at: item?.created_at ?? new Date().toISOString(),
						...item
					};
					tables[table].push(record);
					inserted.push({ ...record });
				}
				return { data: inserted, error: null };
			}

			if (operation === 'upsert') {
				const items = Array.isArray(payload) ? payload : [payload];
				const conflictKeys = String(upsertOptions?.onConflict || 'id')
					.split(',')
					.map((k) => k.trim())
					.filter(Boolean);
				/** @type {Array<Record<string, any>>} */
				const upserted = [];
				for (const item of items) {
					const existingIndex = tables[table].findIndex((row) =>
						conflictKeys.every((key) => row[key] === item[key])
					);
					if (existingIndex >= 0) {
						if (upsertOptions?.ignoreDuplicates) {
							upserted.push({ ...tables[table][existingIndex] });
							continue;
						}
						const merged = {
							...tables[table][existingIndex],
							...item
						};
						tables[table][existingIndex] = merged;
						upserted.push({ ...merged });
					} else {
						const created = {
							id: item?.id ?? nextId(table),
							created_at: item?.created_at ?? new Date().toISOString(),
							...item
						};
						tables[table].push(created);
						upserted.push({ ...created });
					}
				}
				return { data: upserted, error: null };
			}

			if (operation === 'update') {
				/** @type {Array<Record<string, any>>} */
				const updated = [];
				for (let index = 0; index < tables[table].length; index += 1) {
					const row = tables[table][index];
					if (filters.every((fn) => fn(row))) {
						const nextRow = { ...row, ...payload };
						tables[table][index] = nextRow;
						updated.push({ ...nextRow });
					}
				}
				return { data: updated, error: null };
			}

			if (operation === 'delete') {
				/** @type {Array<Record<string, any>>} */
				const removed = [];
				tables[table] = tables[table].filter((row) => {
					if (filters.every((fn) => fn(row))) {
						removed.push({ ...row });
						return false;
					}
					return true;
				});
				return { data: removed, error: null };
			}

			return { data: [], error: null };
		};

		const builder = {
			/**
			 * @param {string} [columns]
			 */
			select(columns = '*') {
				selectedColumns = String(columns ?? '*');
				return builder;
			},
			/**
			 * @param {any} nextPayload
			 */
			insert(nextPayload) {
				operation = 'insert';
				payload = nextPayload;
				return builder;
			},
			/**
			 * @param {any} nextPayload
			 * @param {any} [options]
			 */
			upsert(nextPayload, options = {}) {
				operation = 'upsert';
				payload = nextPayload;
				upsertOptions = options;
				return builder;
			},
			/**
			 * @param {any} nextPayload
			 */
			update(nextPayload) {
				operation = 'update';
				payload = nextPayload;
				return builder;
			},
			delete() {
				operation = 'delete';
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			eq(column, value) {
				filters.push((row) => row?.[column] === value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			neq(column, value) {
				filters.push((row) => row?.[column] !== value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any[]} values
			 */
			in(column, values) {
				filters.push((row) => values.includes(row?.[column]));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {Record<string, any>} needle
			 */
			contains(column, needle) {
				filters.push((row) => objectContains(row?.[column], needle));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {{ ascending?: boolean }} [options]
			 */
			order(column, options = {}) {
				sortOrder = { column, ascending: options.ascending !== false };
				return builder;
			},
			/**
			 * @param {number} count
			 */
			limit(count) {
				maxRows = count;
				return builder;
			},
			maybeSingle() {
				const result = execute();
				return Promise.resolve({
					data: result.data[0] ?? null,
					error: result.error
				});
			},
			single() {
				const result = execute();
				if (!result.data[0]) {
					return Promise.resolve({
						data: null,
						error: { code: 'PGRST116', message: 'No rows found' }
					});
				}
				return Promise.resolve({
					data: result.data[0],
					error: result.error
				});
			},
			/**
			 * @param {any} onFulfilled
			 * @param {any} [onRejected]
			 */
			then(onFulfilled, onRejected) {
				return Promise.resolve(execute()).then(onFulfilled, onRejected);
			}
		};

		return builder;
	}

	/**
	 * @param {string} fnName
	 * @param {Record<string, any>} args
	 */
	function rpc(fnName, args) {
		if (fnName !== 'enqueue_sms_outbox') {
			throw new Error(`Unexpected RPC in test stub: ${fnName}`);
		}
		const duplicate = tables.sms_outbox.find((row) => row.dedupe_key === args.p_dedupe_key);
		return {
			single() {
				if (duplicate) {
					return Promise.resolve({
						data: null,
						error: { code: '23505', message: 'duplicate key value violates unique constraint' }
					});
				}
				const created = {
					id: nextId('outbox'),
					subscription_id: args.p_subscription_id,
					thread_id: args.p_thread_id,
					user_id: args.p_user_id,
					phone_e164: args.p_phone_e164,
					kind: args.p_kind,
					body: args.p_body,
					dedupe_key: args.p_dedupe_key,
					status: 'queued',
					attempts: 0,
					created_by_user_id: args.p_created_by_user_id,
					metadata: args.p_metadata ?? {},
					created_at: new Date().toISOString(),
					updated_at: new Date().toISOString()
				};
				tables.sms_outbox.push(created);
				return Promise.resolve({ data: { ...created }, error: null });
			}
		};
	}

	return {
		client: { from, rpc },
		tables,
		getProfileStats() {
			return { profilePhoneReads, profileWrites };
		}
	};
}

/**
 * @param {{
 *   db: ReturnType<typeof createSmsPreferencesDbStub>,
 *   getUserId: () => string | null
 * }} options
 */
function createSmsPreferencesHandlerFetch({ db, getUserId }) {
	const dependencies = {
		async getActivityClient() {
			const userId = getUserId();
			return /** @type {any} */ ({
				user: userId ? { id: userId } : null,
				supabase: db.client
			});
		},
		getSmsServiceClient() {
			return /** @type {any} */ (db.client);
		}
	};

	/**
	 * @param {any} url
	 * @param {any} [init]
	 */
	const fetchImpl = async (url, init = undefined) => {
		assert.equal(url, '/api/sms/preferences');
		const method = String(init?.method || 'GET').toUpperCase();
		const ip = nextClientIp();
		const event = {
			cookies: {},
			request: new Request('https://3fp.org/api/sms/preferences', {
				method,
				headers: init?.headers || { 'Content-Type': 'application/json' },
				body: init?.body
			}),
			getClientAddress: () => ip
		};
		if (method === 'GET') {
			return getSmsPreferences(event, dependencies);
		}
		if (method === 'PUT') {
			return putSmsPreferences(event, dependencies);
		}
		throw new Error(`Unsupported method ${method}`);
	};

	return { fetchImpl, dependencies };
}

test('inline default consent text matches SMS_CONSENT_TEXT verbatim and avoids repeated disclosures', () => {
	const serverSmsSource = readFileSync(resolve('src/lib/server/sms.js'), 'utf8');
	const match = serverSmsSource.match(/export const SMS_CONSENT_TEXT =\s*\n?\s*'([^']+)';/);
	assert.ok(match, 'expected SMS_CONSENT_TEXT constant in src/lib/server/sms.js');
	assert.equal(SMS_INLINE_DEFAULT_CONSENT_TEXT, match[1]);

	const inlineComponentSource = readFileSync(
		resolve('src/lib/components/sms/SmsInlineSection.svelte'),
		'utf8'
	);
	assert.equal(inlineComponentSource.includes('<dialog'), false);
	assert.equal(
		existsSync(resolve('src/lib/components/sms/SmsContextOptIn.svelte')),
		false,
		'standalone modal SmsContextOptIn widget should be removed'
	);

	const combinedRenderedDisclosure = `${SMS_INLINE_DEFAULT_CONSENT_TEXT} SMS is optional. See our Terms and Privacy Policy.`;
	assert.equal((combinedRenderedDisclosure.match(/Message frequency varies\./gi) || []).length, 1);
	assert.equal(
		(combinedRenderedDisclosure.match(/Message and data rates may apply\./gi) || []).length,
		1
	);
	assert.equal((combinedRenderedDisclosure.match(/\bSTOP\b/g) || []).length, 1);
	assert.equal((combinedRenderedDisclosure.match(/\bSTART\b/g) || []).length, 1);
	assert.equal((combinedRenderedDisclosure.match(/\bHELP\b/g) || []).length, 1);
});

test('hides already active SMS categories, allows inline rejoin when unsubscribed, and keeps blocked read-only', () => {
	const unsubscribed = getInlineSmsMode(
		{ ...emptySmsPreferences(), status: 'unsubscribed', volunteer_reminders: true },
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(unsubscribed.mode, 'unsubscribed');
	assert.deepEqual(
		unsubscribed.availableCategories.map((item) => item.key),
		['volunteer_reminders', 'admin_messages']
	);
	assert.deepEqual(unsubscribed.activeCategories, []);

	const blocked = getInlineSmsMode(
		{ ...emptySmsPreferences(), status: 'blocked' },
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(blocked.mode, 'blocked');
	assert.deepEqual(blocked.availableCategories, []);

	const partialActive = getInlineSmsMode(
		{
			...emptySmsPreferences(),
			status: 'active',
			phone: '+14805550123',
			volunteer_reminders: true,
			admin_messages: false
		},
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(partialActive.mode, 'editable');
	assert.deepEqual(
		partialActive.availableCategories.map((item) => item.key),
		['admin_messages']
	);
	assert.deepEqual(
		partialActive.activeCategories.map((item) => item.key),
		['volunteer_reminders']
	);

	const allActive = getInlineSmsMode(
		{
			...emptySmsPreferences(),
			status: 'active',
			phone: '+14805550123',
			volunteer_reminders: true,
			admin_messages: true
		},
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(allActive.mode, 'all_active');
	assert.deepEqual(allActive.availableCategories, []);

	const pausedWithSavedFlags = getInlineSmsMode(
		{
			...emptySmsPreferences(),
			status: 'paused',
			volunteer_reminders: true,
			admin_messages: true
		},
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(pausedWithSavedFlags.mode, 'editable');
	assert.equal(pausedWithSavedFlags.availableCategories.length, 2);
});

test('requires mobile phone and explicit consent only when new SMS categories are checked', () => {
	assert.deepEqual(
		validateInlineSmsInput({
			selectedKeys: [],
			phone: '',
			consentChecked: false
		}),
		{ ok: true, phoneError: '', consentError: '', error: '' }
	);

	const missingBoth = validateInlineSmsInput({
		selectedKeys: ['volunteer_reminders'],
		phone: '   ',
		consentChecked: false
	});
	assert.equal(missingBoth.ok, false);
	assert.ok(missingBoth.phoneError);
	assert.ok(missingBoth.consentError);

	const missingConsent = validateInlineSmsInput({
		selectedKeys: ['volunteer_reminders'],
		phone: '(480) 555-0123',
		consentChecked: false
	});
	assert.equal(missingConsent.ok, false);
	assert.equal(missingConsent.phoneError, '');
	assert.ok(missingConsent.consentError);

	const valid = validateInlineSmsInput({
		selectedKeys: ['volunteer_reminders', 'admin_messages'],
		phone: '(480) 555-0123',
		consentChecked: true
	});
	assert.equal(valid.ok, true);
});

test('deduplicates concurrent and repeated SMS preferences reads to one GET request', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'user-dedupe', phone: null }],
		sms_subscriptions: [
			{
				id: 'sub-dedupe',
				user_id: 'user-dedupe',
				phone_e164: '+14805550199',
				status: 'active',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: true,
				bike_valet_messages: false
			}
		]
	});
	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'user-dedupe'
	});

	let fetchCalls = 0;
	const loader = createSingleFlightPreferencesLoader(async (url) => {
		assert.equal(url, '/api/sms/preferences');
		fetchCalls += 1;
		await new Promise((r) => setTimeout(r, 10));
		return fetchImpl(url);
	});

	const [first, second] = await Promise.all([loader.load(), loader.load()]);
	const third = await loader.load();
	assert.equal(fetchCalls, 1);
	assert.equal(first.preferences.phone, '+14805550199');
	assert.equal(second.preferences.admin_messages, true);
	assert.equal(third.preferences.status, 'active');
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('keeps SMS preferences caches isolated by signed-in user', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [
			{ user_id: 'user-a', phone: '+16025559991' },
			{ user_id: 'user-b', phone: null }
		],
		sms_subscriptions: [
			{
				id: 'sub-a',
				user_id: 'user-a',
				phone_e164: '+14805550101',
				status: 'active',
				admin_messages: true
			},
			{
				id: 'sub-b',
				user_id: 'user-b',
				phone_e164: '+14805550102',
				status: 'active',
				admin_messages: true
			}
		]
	});
	let activeUserId = 'user-a';
	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => activeUserId
	});

	let fetchCalls = 0;
	const loader = createSingleFlightPreferencesLoader(async (url, init) => {
		assert.equal(url, '/api/sms/preferences');
		assert.equal(init, undefined);
		fetchCalls += 1;
		return fetchImpl(url, init);
	});

	const userA = await loader.load({ cacheKey: 'user-a' });
	activeUserId = 'user-b';
	const userB = await loader.load({ cacheKey: 'user-b' });
	const cachedUserA = await loader.load({ cacheKey: 'user-a' });

	assert.equal(userA.preferences.phone, '+14805550101');
	assert.equal(userB.preferences.phone, '+14805550102');
	assert.equal(cachedUserA.preferences.phone, '+14805550101');
	assert.equal(fetchCalls, 2);
	assert.equal(loader.getCached({ cacheKey: 'user-b' })?.preferences.phone, '+14805550102');
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('flags 400 and 409 phone errors and inactive categories with retry messages on volunteer SMS saves', async () => {
	assert.equal(
		resolveInlineConsentSource('volunteer-signup', ['volunteer_reminders', 'admin_messages']),
		'volunteer-signup'
	);
	assert.equal(
		resolveInlineConsentSource('volunteer-signup', ['admin_messages']),
		'volunteer-signup-admin-messages'
	);
	assert.equal(
		resolveInlineConsentSource('volunteer-management', ['admin_messages']),
		'volunteer-management'
	);
	assert.equal(resolveInlineConsentSource('unknown-context', ['admin_messages']), 'profile');

	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'user-inline-save', phone: '+16025550100' }],
		sms_subscriptions: [
			{
				id: 'sub-other-owner',
				user_id: 'other-user',
				phone_e164: '+14805550123',
				status: 'active',
				ride_reminders: true
			}
		]
	});
	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'user-inline-save'
	});

	/** @type {Array<Record<string, any>>} */
	const capturedPayloads = [];
	/**
	 * @param {any} url
	 * @param {any} [init]
	 */
	const trackedFetch = async (url, init) => {
		assert.equal(url, '/api/sms/preferences');
		assert.equal(init?.method, 'PUT');
		capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')));
		return fetchImpl(url, init);
	};

	const conflictResult = await saveInlineSmsPreferences({
		phone: '(480) 555-0123',
		selectedKeys: ['admin_messages'],
		source: resolveInlineConsentSource('volunteer-signup', ['admin_messages']),
		registrationLabel: 'shift signup',
		fetchImpl: trackedFetch
	});

	assert.equal(capturedPayloads[0]?.source, 'volunteer-signup-admin-messages');
	assert.equal(capturedPayloads[0]?.preserve_profile_phone, true);
	assert.equal(capturedPayloads[0]?.sms_consent, true);
	assert.equal(capturedPayloads[0]?.admin_messages, true);
	assert.equal(conflictResult.ok, false);
	assert.equal(conflictResult.status, 409);
	assert.equal(conflictResult.phoneInvalid, true);
	assert.match(conflictResult.retryMessage, /Your shift signup is saved/i);
	assert.match(conflictResult.retryMessage, /retry SMS signup/i);

	const invalidPhoneResult = await saveInlineSmsPreferences({
		phone: '123',
		selectedKeys: ['volunteer_reminders'],
		source: resolveInlineConsentSource('volunteer-signup', ['volunteer_reminders']),
		registrationLabel: 'shift signup',
		fetchImpl: trackedFetch
	});
	assert.equal(capturedPayloads[1]?.source, 'volunteer-signup');
	assert.equal(capturedPayloads[1]?.preserve_profile_phone, true);
	assert.equal(invalidPhoneResult.ok, false);
	assert.equal(invalidPhoneResult.status, 400);
	assert.equal(invalidPhoneResult.phoneInvalid, true);
	assert.match(invalidPhoneResult.retryMessage, /Your shift signup is saved/i);

	const inactiveResult = await saveInlineSmsPreferences({
		phone: '(480) 555-0155',
		selectedKeys: ['volunteer_reminders'],
		source: resolveInlineConsentSource('volunteer-signup', ['volunteer_reminders']),
		registrationLabel: 'shift signup',
		fetchImpl: async (_url, init) => {
			const parsed = JSON.parse(String(init?.body ?? '{}'));
			assert.equal(parsed.preserve_profile_phone, true);
			return new Response(
				JSON.stringify({
					preferences: {
						phone: '+14805550155',
						status: 'paused',
						volunteer_reminders: false
					},
					consentText: SMS_INLINE_DEFAULT_CONSENT_TEXT
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
	});
	assert.equal(inactiveResult.ok, false);
	assert.equal(inactiveResult.status, 200);
	assert.equal(inactiveResult.phoneInvalid, false);
	assert.match(inactiveResult.retryMessage, /Your shift signup is saved/i);
	assert.match(inactiveResult.retryMessage, /retry SMS signup/i);

	const retrySuccess = await saveInlineSmsPreferences({
		phone: '(480) 555-0188',
		selectedKeys: getSelectedNewCategoryKeys(VOLUNTEER_MANAGE_SMS_CATEGORIES, {
			admin_messages: true
		}),
		source: resolveInlineConsentSource('volunteer-management', ['admin_messages']),
		fetchImpl: trackedFetch
	});
	const capturedRetryPayload = capturedPayloads[2];
	assert.ok(capturedRetryPayload);
	assert.equal(capturedRetryPayload.source, 'volunteer-management');
	assert.equal(capturedRetryPayload.preserve_profile_phone, true);
	assert.equal(capturedRetryPayload.sms_consent, true);
	assert.equal(capturedRetryPayload.admin_messages, true);
	assert.equal(retrySuccess.ok, true);
	assert.equal(retrySuccess.preferences?.phone, '+14805550188');
	assert.equal(db.tables.profiles[0].phone, '+16025550100');
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('GET /api/sms/preferences reads only sms_subscriptions for active, paused, and unsubscribed users', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [
			{ user_id: 'user-active', phone: null },
			{ user_id: 'user-paused', phone: '+16025550111' },
			{ user_id: 'user-no-sub', phone: '+16025550122' }
		],
		sms_subscriptions: [
			{
				id: 'sub-active',
				user_id: 'user-active',
				phone_e164: '+14805550131',
				status: 'active',
				ride_reminders: true,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			{
				id: 'sub-paused',
				user_id: 'user-paused',
				phone_e164: '+14805550132',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			}
		]
	});

	let currentUserId = 'user-active';
	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => currentUserId
	});

	const activeRes = await fetchImpl('/api/sms/preferences');
	assert.equal(activeRes.status, 200);
	const activePayload = await activeRes.json();
	assert.equal(activePayload.preferences.phone, '+14805550131');
	assert.equal(activePayload.preferences.status, 'active');

	currentUserId = 'user-paused';
	const pausedRes = await fetchImpl('/api/sms/preferences');
	assert.equal(pausedRes.status, 200);
	const pausedPayload = await pausedRes.json();
	assert.equal(pausedPayload.preferences.phone, '+14805550132');
	assert.equal(pausedPayload.preferences.status, 'paused');

	currentUserId = 'user-no-sub';
	const emptyRes = await fetchImpl('/api/sms/preferences');
	assert.equal(emptyRes.status, 200);
	const emptyPayload = await emptyRes.json();
	assert.equal(emptyPayload.preferences.phone, '');
	assert.equal(emptyPayload.preferences.status, 'paused');

	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('turning off ride SMS in SmsPreferencesSheet preserves non-ride categories, open threads, and subscription phone while cancelling queued ride_reminder outbox rows', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'rider-multi', phone: null }],
		sms_subscriptions: [
			{
				id: 'sub-multi',
				user_id: 'rider-multi',
				phone_e164: '+14805550144',
				status: 'active',
				ride_reminders: true,
				volunteer_reminders: true,
				admin_messages: true,
				bike_valet_messages: true,
				consent_version: '2026-09-23',
				consent_source: 'volunteer-signup',
				opted_in_at: '2026-10-01T00:00:00.000Z'
			}
		],
		sms_threads: [
			{
				id: 'thread-open-1',
				user_id: 'rider-multi',
				phone_e164: '+14805550144',
				context_key: 'volunteer:event-1:signup-1',
				status: 'open'
			}
		],
		sms_outbox: [
			{
				id: 'outbox-ride-queued',
				subscription_id: 'sub-multi',
				user_id: 'rider-multi',
				phone_e164: '+14805550144',
				kind: 'ride_reminder',
				status: 'queued',
				body: 'Ride reminder'
			},
			{
				id: 'outbox-ride-sent',
				subscription_id: 'sub-multi',
				user_id: 'rider-multi',
				phone_e164: '+14805550144',
				kind: 'ride_reminder',
				status: 'sent',
				body: 'Earlier ride reminder'
			},
			{
				id: 'outbox-vol-queued',
				subscription_id: 'sub-multi',
				user_id: 'rider-multi',
				phone_e164: '+14805550144',
				kind: 'volunteer_reminder',
				status: 'queued',
				body: 'Volunteer shift reminder'
			}
		]
	});

	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'rider-multi'
	});

	const optOutRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			preserve_profile_phone: true,
			ride_reminders: false,
			admin_messages: false,
			source: 'ride-rsvp'
		})
	});
	assert.equal(optOutRes.status, 200);
	const optOutPayload = await optOutRes.json();

	assert.equal(optOutPayload.preferences.phone, '+14805550144');
	assert.equal(optOutPayload.preferences.status, 'active');
	assert.equal(optOutPayload.preferences.ride_reminders, false);
	assert.equal(optOutPayload.preferences.admin_messages, false);
	assert.equal(optOutPayload.preferences.volunteer_reminders, true);
	assert.equal(optOutPayload.preferences.bike_valet_messages, true);

	assert.equal(db.tables.sms_subscriptions.length, 1);
	assert.equal(db.tables.sms_subscriptions[0].phone_e164, '+14805550144');
	assert.equal(db.tables.sms_subscriptions[0].status, 'active');
	assert.equal(db.tables.sms_threads[0].status, 'open');

	const rideQueued = db.tables.sms_outbox.find((row) => row.id === 'outbox-ride-queued');
	const rideSent = db.tables.sms_outbox.find((row) => row.id === 'outbox-ride-sent');
	const volQueued = db.tables.sms_outbox.find((row) => row.id === 'outbox-vol-queued');
	assert.equal(rideQueued?.status, 'cancelled');
	assert.equal(rideSent?.status, 'sent');
	assert.equal(volQueued?.status, 'queued');

	assert.equal(db.tables.profiles[0].phone, null);
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('turning off ride SMS when all other categories are false pauses subscription in place without deleting row or closing threads', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'rider-ride-only', phone: null }],
		sms_subscriptions: [
			{
				id: 'sub-ride-only',
				user_id: 'rider-ride-only',
				phone_e164: '+14805550155',
				status: 'active',
				ride_reminders: true,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false,
				consent_version: '2026-09-23',
				opted_in_at: '2026-10-01T00:00:00.000Z'
			}
		],
		sms_threads: [
			{
				id: 'thread-ride-1',
				user_id: 'rider-ride-only',
				phone_e164: '+14805550155',
				context_key: 'ride:ride-1:occ-1',
				status: 'open'
			}
		],
		sms_outbox: [
			{
				id: 'outbox-ride-1',
				subscription_id: 'sub-ride-only',
				user_id: 'rider-ride-only',
				phone_e164: '+14805550155',
				kind: 'ride_reminder',
				status: 'queued',
				body: 'Upcoming ride'
			}
		]
	});

	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'rider-ride-only'
	});

	const pauseRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			preserve_profile_phone: true,
			ride_reminders: false,
			admin_messages: false,
			source: 'ride-rsvp'
		})
	});
	assert.equal(pauseRes.status, 200);
	const pausePayload = await pauseRes.json();

	assert.equal(pausePayload.preferences.phone, '+14805550155');
	assert.equal(pausePayload.preferences.status, 'paused');
	assert.equal(pausePayload.preferences.ride_reminders, false);
	assert.equal(db.tables.sms_subscriptions.length, 1);
	assert.equal(db.tables.sms_subscriptions[0].status, 'paused');
	assert.equal(db.tables.sms_subscriptions[0].phone_e164, '+14805550155');
	assert.equal(db.tables.sms_threads[0].status, 'open');
	assert.equal(db.tables.sms_outbox[0].status, 'cancelled');

	// Even a blank phone sent from a non-/profile source keeps the subscription paused rather than deleting it.
	const nonProfileBlankRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			phone: '',
			ride_reminders: false,
			admin_messages: false,
			source: 'ride-rsvp'
		})
	});
	assert.equal(nonProfileBlankRes.status, 200);
	assert.equal(db.tables.sms_subscriptions.length, 1);
	assert.equal(db.tables.sms_threads[0].status, 'open');
});

test('enrolling in SMS via SmsPreferencesSheet or saveInlineSmsPreferences keeps profiles.phone and public Ride Tag responses unchanged', async () => {
	const { reconcileRiderSafetyData } = await import('./roadIdProfile.js');
	const { lookupRoadIdCode } = await import('./roadId.js');

	const db = createSmsPreferencesDbStub({
		profiles: [
			{
				user_id: 'rider-private-sms',
				full_name: 'Casey Rider',
				phone: null,
				emergency_contact_name: 'Alex Contact',
				emergency_contact_phone: '(602) 555-0190'
			}
		]
	});

	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'rider-private-sms'
	});

	const sheetEnrollRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			phone: '(480) 555-0177',
			preserve_profile_phone: true,
			sms_consent: true,
			ride_reminders: true,
			admin_messages: false,
			source: 'ride-rsvp'
		})
	});
	assert.equal(sheetEnrollRes.status, 200);

	const inlineVolunteerSave = await saveInlineSmsPreferences({
		fetchImpl,
		phone: '(480) 555-0177',
		selectedKeys: ['volunteer_reminders'],
		source: 'volunteer-signup',
		registrationLabel: 'shift signup'
	});
	assert.equal(inlineVolunteerSave.ok, true);
	assert.equal(inlineVolunteerSave.preferences?.phone, '+14805550177');
	assert.equal(inlineVolunteerSave.preferences?.ride_reminders, true);
	assert.equal(inlineVolunteerSave.preferences?.volunteer_reminders, true);

	assert.equal(db.tables.profiles[0].phone, null);
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });

	const reconciled = reconcileRiderSafetyData({
		profileRow: db.tables.profiles[0],
		roadIdRow: {
			user_id: 'rider-private-sms',
			full_name: 'Casey Rider',
			phone: '',
			blood_type: 'O+',
			allergies: 'None',
			medication: 'None'
		},
		emergencyContacts: [],
		preferRoadIdIdentity: true
	});
	const lookupResult = await lookupRoadIdCode({
		serviceSupabase: {
			from(/** @type {string} */ table) {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					single() {
						return Promise.resolve({
							data: {
								code: 'BAND0001',
								profile_id: 'rider-private-sms',
								profile: {
									user_id: 'rider-private-sms',
									full_name: 'Casey Rider',
									phone: '',
									blood_type: 'O+',
									allergies: 'None',
									medication: 'None',
									emergency_contacts: []
								}
							},
							error: null
						});
					},
					maybeSingle() {
						return Promise.resolve({
							data: table === 'profiles' ? db.tables.profiles[0] : null,
							error: null
						});
					}
				};
			}
		},
		rawCode: 'BAND0001'
	});
	assert.equal(reconciled.phone, '');
	assert.equal(lookupResult.ok, true);
	assert.equal(lookupResult.profile?.phone, '');
	assert.equal(JSON.stringify(lookupResult.profile).includes('4805550177'), false);
});

test('clearing SMS mobile number with all categories disabled on /profile cancels outbox, closes threads, and deletes sms_subscriptions while preserving profiles.phone', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'rider-profile-clear', phone: '+16025550188' }],
		sms_subscriptions: [
			{
				id: 'sub-clear',
				user_id: 'rider-profile-clear',
				phone_e164: '+14805550166',
				status: 'active',
				ride_reminders: true,
				volunteer_reminders: true,
				admin_messages: false,
				bike_valet_messages: false,
				consent_version: '2026-09-23'
			}
		],
		sms_threads: [
			{
				id: 'thread-clear-1',
				user_id: 'rider-profile-clear',
				phone_e164: '+14805550166',
				context_key: 'ride:ride-9:occ-1',
				status: 'open'
			}
		],
		sms_outbox: [
			{
				id: 'outbox-clear-1',
				subscription_id: 'sub-clear',
				user_id: 'rider-profile-clear',
				phone_e164: '+14805550166',
				kind: 'volunteer_reminder',
				status: 'queued',
				body: 'Shift tomorrow'
			}
		]
	});

	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => 'rider-profile-clear'
	});

	// Clearing phone while a category is still enabled returns HTTP 400 and retains subscription.
	const prematureClearRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			phone: '',
			preserve_profile_phone: true,
			sms_consent: false,
			ride_reminders: false,
			volunteer_reminders: true,
			admin_messages: false,
			bike_valet_messages: false
		})
	});
	assert.equal(prematureClearRes.status, 400);
	assert.equal(db.tables.sms_subscriptions.length, 1);

	// Clearing phone with all categories disabled on /profile deletes sms_subscriptions, closes threads, and cancels outbox.
	const clearRes = await fetchImpl('/api/sms/preferences', {
		method: 'PUT',
		body: JSON.stringify({
			phone: '',
			preserve_profile_phone: true,
			sms_consent: false,
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		})
	});
	assert.equal(clearRes.status, 200);
	const clearPayload = await clearRes.json();
	assert.equal(clearPayload.preferences.phone, '');
	assert.equal(clearPayload.preferences.status, 'paused');
	assert.equal(db.tables.sms_subscriptions.length, 0);
	assert.equal(db.tables.sms_threads[0].status, 'closed');
	assert.equal(db.tables.sms_outbox[0].status, 'cancelled');
	assert.equal(db.tables.profiles[0].phone, '+16025550188');
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
});

test('SmsPreferencesSheet matches /profile phone separation copy and omits phone and sms_consent on opt-out', () => {
	const sheetSource = readFileSync(
		resolve('src/lib/components/sms/SmsPreferencesSheet.svelte'),
		'utf8'
	);
	const inlineSource = readFileSync(
		resolve('src/lib/components/sms/SmsInlineSection.svelte'),
		'utf8'
	);
	const profileSource = readFileSync(resolve('src/routes/profile/+page.svelte'), 'utf8');

	const normalizeWhitespace = (value) => value.replace(/\s+/g, ' ');
	const expectedCopy =
		'Separate from your emergency profile phone. Enter any 10-digit US mobile number.';
	assert.equal(normalizeWhitespace(profileSource).includes(expectedCopy), true);
	assert.equal(normalizeWhitespace(sheetSource).includes(expectedCopy), true);
	assert.equal(normalizeWhitespace(inlineSource).includes(expectedCopy), true);
	assert.equal(profileSource.includes('E.164'), false);
	assert.equal(sheetSource.includes('E.164'), false);
	assert.equal(inlineSource.includes('E.164'), false);
	assert.equal(sheetSource.includes('Saved to your'), false);
	assert.match(sheetSource, /preserve_profile_phone:\s*true/);
});

test('volunteer management header has no SMS controls and mounts inline SMS once in communications', () => {
	const managePage = readFileSync(
		resolve('src/routes/volunteer/[slug]/manage/+page.svelte'),
		'utf8'
	);
	const [, afterStickyStart] = managePage.split('<!-- ── Sticky management header');
	const [stickyHeaderMarkup, bodyPart] = (afterStickyStart || '').split('<!-- ── Section content');
	assert.ok(stickyHeaderMarkup && bodyPart);
	assert.equal(stickyHeaderMarkup.includes('<SmsInlineSection'), false);
	assert.equal(stickyHeaderMarkup.includes('<SmsContextOptIn'), false);
	assert.equal(bodyPart.includes('id="section-communications"'), true);
	assert.equal(bodyPart.includes('id="section-hosts"'), true);
	const [, hostsSection = ''] = bodyPart.split('id="section-hosts"');
	assert.equal(hostsSection.includes('<SmsInlineSection'), false);
	assert.equal((bodyPart.match(/<SmsInlineSection/g) || []).length, 1);

	const ridePage = readFileSync(resolve('src/routes/ride/[slug]/+page.svelte'), 'utf8');
	const volunteerPage = readFileSync(resolve('src/routes/volunteer/[slug]/+page.svelte'), 'utf8');
	assert.equal(ridePage.includes('SmsContextOptIn'), false);
	assert.equal(ridePage.includes('<dialog'), false);
	assert.equal(volunteerPage.includes('SmsContextOptIn'), false);
	assert.equal(volunteerPage.includes('<dialog'), false);
});

test('allows unsubscribed users to rejoin inline without touching profiles.phone or reactivating stale categories while keeping blocked non-editable', async () => {
	const db = createSmsPreferencesDbStub({
		profiles: [{ user_id: 'rider-rejoin', phone: '+16025550199' }],
		sms_subscriptions: [
			{
				id: 'sub-rejoin',
				user_id: 'rider-rejoin',
				phone_e164: '+14805550177',
				status: 'unsubscribed',
				ride_reminders: true,
				volunteer_reminders: true,
				admin_messages: false,
				bike_valet_messages: false,
				consent_version: '2026-09-23',
				opted_out_at: '2026-10-01T12:00:00.000Z'
			},
			{
				id: 'sub-blocked',
				user_id: 'rider-blocked',
				phone_e164: '+14805550188',
				status: 'blocked',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false,
				consent_version: '2026-09-23'
			}
		]
	});

	let activeUserId = 'rider-rejoin';
	const { fetchImpl } = createSmsPreferencesHandlerFetch({
		db,
		getUserId: () => activeUserId
	});

	const initialRes = await fetchImpl('/api/sms/preferences');
	assert.equal(initialRes.status, 200);
	const initialPayload = await initialRes.json();
	const modeState = getInlineSmsMode(initialPayload.preferences, VOLUNTEER_SIGNUP_SMS_CATEGORIES);
	assert.equal(modeState.mode, 'unsubscribed');
	assert.equal(modeState.availableCategories.length, 2);

	const rejoinResult = await saveInlineSmsPreferences({
		fetchImpl,
		selectedKeys: ['volunteer_reminders'],
		phone: '(480) 555-0177',
		source: 'volunteer-signup'
	});
	assert.equal(rejoinResult.ok, true);
	if (rejoinResult.ok && 'preferences' in rejoinResult) {
		assert.equal(rejoinResult.preferences?.status, 'active');
		assert.equal(rejoinResult.preferences?.volunteer_reminders, true);
		assert.equal(rejoinResult.preferences?.ride_reminders, false);
		assert.equal(rejoinResult.preferences?.admin_messages, false);
	}
	assert.equal(db.tables.sms_subscriptions[0].status, 'active');
	assert.equal(db.tables.sms_subscriptions[0].opted_out_at, null);
	assert.equal(db.tables.profiles[0].phone, '+16025550199');
	assert.deepEqual(db.getProfileStats(), { profilePhoneReads: 0, profileWrites: 0 });
	assert.equal(db.tables.sms_consent_events.length, 1);
	assert.equal(db.tables.sms_consent_events[0].event_type, 'web_opt_in');

	// Blocked subscriptions remain strictly non-editable on both helper and server PUT.
	activeUserId = 'rider-blocked';
	const blockedGetRes = await fetchImpl('/api/sms/preferences');
	const blockedGetPayload = await blockedGetRes.json();
	const blockedMode = getInlineSmsMode(
		blockedGetPayload.preferences,
		VOLUNTEER_SIGNUP_SMS_CATEGORIES
	);
	assert.equal(blockedMode.mode, 'blocked');
	assert.deepEqual(blockedMode.availableCategories, []);

	const blockedSave = await saveInlineSmsPreferences({
		fetchImpl,
		selectedKeys: ['volunteer_reminders'],
		phone: '+14805550188',
		source: 'volunteer-signup'
	});
	assert.equal(blockedSave.ok, false);
	assert.equal(db.tables.sms_subscriptions[1].status, 'blocked');
});

test('SmsPreferencesSheet and SmsInlineSection include START + online consent copy and link every Profile reference to /profile#sms', () => {
	const sheetSource = readFileSync(
		resolve('src/lib/components/sms/SmsPreferencesSheet.svelte'),
		'utf8'
	);
	const inlineSource = readFileSync(
		resolve('src/lib/components/sms/SmsInlineSection.svelte'),
		'utf8'
	);

	for (const [name, source] of [
		['SmsPreferencesSheet.svelte', sheetSource],
		['SmsInlineSection.svelte', inlineSource]
	]) {
		assert.match(source, /START/, `${name} must mention texting START when opted out`);
		assert.match(
			source,
			/consent/i,
			`${name} must mention re-checking consent online when opted out`
		);
		assert.match(
			source,
			/mailto:hi@3fp\.org/,
			`${name} must keep blocked accounts pointed at hi@3fp.org`
		);
		assert.equal(
			source.includes('href="/profile"'),
			false,
			`${name} must not link to bare /profile without #sms`
		);
		assert.match(source, /href="\/profile#sms"/, `${name} must deep-link to /profile#sms`);
	}
});

test('SmsInlineSection scopes role="status" to non-interactive text in the unsubscribed branch', () => {
	const inlineSource = readFileSync(
		resolve('src/lib/components/sms/SmsInlineSection.svelte'),
		'utf8'
	);

	const unsubscribedMatch = inlineSource.match(
		/\{#if smsState\.mode === 'unsubscribed'\}([\s\S]*?)\{\/if\}/
	);
	assert.ok(unsubscribedMatch, 'SmsInlineSection.svelte must define the unsubscribed branch');
	const unsubscribedBlock = unsubscribedMatch[1];

	const outerDivMatch = unsubscribedBlock.match(/<div\b([^>]*)>/);
	assert.ok(outerDivMatch, 'unsubscribed branch must render an outer wrapper div');
	assert.doesNotMatch(
		outerDivMatch[1],
		/\brole\s*=\s*["']status["']/,
		'unsubscribed outer wrapper must not set role="status" around the /profile#sms link'
	);

	const statusRoleMatches = unsubscribedBlock.match(/\brole\s*=\s*["']status["']/g) ?? [];
	assert.equal(
		statusRoleMatches.length,
		1,
		'unsubscribed branch must have exactly one role="status" attribute'
	);

	assert.match(
		unsubscribedBlock,
		/<div\b[^>]*\brole="status"[^>]*>\s*SMS opted out via STOP\s*<\/div>/,
		'unsubscribed branch must scope role="status" to the non-interactive opted-out heading text'
	);

	const statusHeadingEnd = unsubscribedBlock.indexOf('SMS opted out via STOP</div>');
	const profileLinkIndex = unsubscribedBlock.indexOf('href="/profile#sms"');
	assert.ok(
		statusHeadingEnd !== -1 && profileLinkIndex > statusHeadingEnd,
		'unsubscribed branch must close the role="status" element before the /profile#sms link'
	);
});
