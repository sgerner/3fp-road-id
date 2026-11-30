import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
	DIGITAL_ROAD_ID_ALPHABET,
	DIGITAL_ROAD_ID_CODE_PATTERN,
	DIGITAL_ROAD_ID_PREFIX,
	DIGITAL_ROAD_ID_RANDOM_LENGTH,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	QR_V3_M_MAX_BYTES,
	ROAD_ID_CODE_PATTERN,
	claimRoadIdCodeForUser,
	formatPublicResponderProfile,
	generateDigitalRoadIdCode,
	isDigitalRoadIdCode,
	isDigitalRoadIdIssuanceAvailable,
	issueDigitalRoadIdCodeForUser,
	lookupRoadIdCode,
	normalizeRoadIdCodeInput,
	pickRoadIdProfileFields,
	resolveConfirmRedirectDestination,
	unlinkRoadIdCodeForUser
} from './roadId.js';
import { encodeQrMatrix, renderPrintableQrSheetSvg, renderQrSvg } from '../utils/qr.js';
import {
	ROAD_ID_STRING_FIELDS,
	hasBloodTypeChanged,
	isValidRoadIdEmail,
	normalizeRoadIdProfile
} from '../utils/roadId.js';

const readSource = (relativePath) =>
	fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');

test('normalizeRoadIdCodeInput accepts raw codes and /roadid/[code] URLs while rejecting invalid inputs', () => {
	assert.equal(normalizeRoadIdCodeInput('3feetpls'), '3feetpls');
	assert.equal(normalizeRoadIdCodeInput('  BAND_2026-01  '), 'BAND_2026-01');
	assert.equal(normalizeRoadIdCodeInput('https://3fp.org/roadid/3feetpls?scan=1'), '3feetpls');
	assert.equal(normalizeRoadIdCodeInput('/roadid/SpareBand99#top'), 'SpareBand99');
	assert.equal(normalizeRoadIdCodeInput('abc'), '');
	assert.equal(normalizeRoadIdCodeInput('bad code with spaces'), '');
	assert.equal(normalizeRoadIdCodeInput('https://3fp.org/groups/tempe'), '');
	assert.equal(normalizeRoadIdCodeInput('<script>alert(1)</script>'), '');
});

test('resolveConfirmRedirectDestination prioritizes /profile#road-id when claiming a bracelet', () => {
	assert.equal(
		resolveConfirmRedirectDestination({ rid: '3feetpls', returnTo: '/' }),
		'/profile#road-id'
	);
	assert.equal(
		resolveConfirmRedirectDestination({ rid: '3feetpls', returnTo: '/roadid/3feetpls' }),
		'/profile#road-id'
	);
	assert.equal(
		resolveConfirmRedirectDestination({ rid: '3feetpls', returnTo: '/profile' }),
		'/profile#road-id'
	);
	assert.equal(
		resolveConfirmRedirectDestination({
			rid: '3feetpls',
			returnTo: '/groups/tempe?auto_claim_group=tempe'
		}),
		'/groups/tempe?auto_claim_group=tempe'
	);
	assert.equal(
		resolveConfirmRedirectDestination({ rid: '', returnTo: '/volunteer/shifts' }),
		'/volunteer/shifts'
	);
	assert.equal(
		resolveConfirmRedirectDestination({ rid: '', returnTo: 'https://evil.example/phish' }),
		'/'
	);
});

test('pickRoadIdProfileFields trims allowed strings and rejects invalid payloads', () => {
	assert.deepEqual(
		pickRoadIdProfileFields({
			full_name: '  Maya Chen ',
			phone: ' (480) 555-0101 ',
			blood_type: ' O+ ',
			allergies: ' Penicillin ',
			medication: null,
			ignored_extra: 'nope'
		}),
		{
			full_name: 'Maya Chen',
			phone: '(480) 555-0101',
			blood_type: 'O+',
			allergies: 'Penicillin',
			medication: ''
		}
	);
	assert.equal(pickRoadIdProfileFields(null), null);
	assert.equal(pickRoadIdProfileFields([]), null);
	assert.equal(pickRoadIdProfileFields({ full_name: 123 }), null);
	assert.equal(pickRoadIdProfileFields({ full_name: 'x'.repeat(201) }), null);
});

test('formatPublicResponderProfile omits user_id while preserving responder fields and ownership', () => {
	const raw = {
		user_id: '00000000-0000-0000-0000-000000000099',
		full_name: 'Maya Chen',
		phone: '4805550101',
		blood_type: 'A+',
		allergies: 'Latex',
		medication: 'Albuterol',
		emergency_contacts: [
			{
				id: 7,
				profile_id: '00000000-0000-0000-0000-000000000099',
				contact_name: 'Jordan Chen',
				contact_phone: '4805550199',
				contact_relationship: 'Spouse'
			}
		]
	};

	const publicView = formatPublicResponderProfile(raw, false);
	assert.ok(publicView);
	assert.equal('user_id' in publicView, false);
	assert.equal('profile_id' in publicView.emergency_contacts[0], false);
	assert.equal(publicView.claimed, true);
	assert.equal(publicView.is_owner, false);

	const ownerView = formatPublicResponderProfile(raw, true);
	assert.ok(ownerView);
	assert.equal('user_id' in ownerView, false);
	assert.equal(ownerView.claimed, true);
	assert.equal(ownerView.is_owner, true);
});

/**
 * @param {{
 *   rpcHandler?: (fn: string, args: any) => any,
 *   profile?: Record<string, any> | null,
 *   codes?: { code: string, created_at: string }[]
 * }} [options]
 */
function createRoadIdServiceStub({
	rpcHandler,
	profile = {
		user_id: 'user-1',
		full_name: 'Maya Chen',
		phone: '+14805550101',
		blood_type: 'O+',
		allergies: '',
		medication: ''
	},
	codes = [{ code: 'BAND0001', created_at: '2026-11-21T00:00:00Z' }]
} = {}) {
	return {
		rpc(fn, args) {
			return Promise.resolve(rpcHandler?.(fn, args));
		},
		from(table) {
			const chain = {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				order() {
					return this;
				},
				maybeSingle() {
					if (table === 'road_id_profiles') {
						return Promise.resolve({ data: profile, error: null });
					}
					return Promise.resolve({ data: null, error: null });
				},
				then(resolve, reject) {
					if (table === 'qr_codes') {
						return Promise.resolve({ data: codes, error: null }).then(resolve, reject);
					}
					if (table === 'emergency_contacts') {
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
					return Promise.resolve({ data: null, error: null }).then(resolve, reject);
				}
			};
			return chain;
		}
	};
}

test('claimRoadIdCodeForUser maps RPC outcomes to HTTP statuses and supports idempotent confirm retries', async () => {
	const claimedClient = createRoadIdServiceStub({
		rpcHandler: (fn, args) => {
			assert.equal(fn, 'claim_road_id_code');
			assert.equal(args.target_code, 'BAND0001');
			assert.equal(args.claimant_user_id, 'user-1');
			return {
				data: [{ status: 'claimed', code: 'BAND0001', profile_id: 'user-1' }],
				error: null
			};
		}
	});
	const claimed = await claimRoadIdCodeForUser({
		serviceSupabase: claimedClient,
		userId: 'user-1',
		rawCode: 'https://3fp.org/roadid/BAND0001'
	});
	assert.equal(claimed.ok, true);
	assert.equal(claimed.status, 200);
	assert.equal(claimed.code, 'BAND0001');
	assert.equal(claimed.profile?.full_name, 'Maya Chen');

	const conflictClient = createRoadIdServiceStub({
		rpcHandler: () => ({
			data: [{ status: 'conflict', code: 'BAND0001', profile_id: null }],
			error: null
		})
	});
	const conflict = await claimRoadIdCodeForUser({
		serviceSupabase: conflictClient,
		userId: 'user-2',
		rawCode: 'BAND0001'
	});
	assert.equal(conflict.ok, false);
	assert.equal(conflict.status, 409);

	const ownedClient = createRoadIdServiceStub({
		rpcHandler: () => ({
			data: [{ status: 'already_owned', code: 'BAND0001', profile_id: 'user-1' }],
			error: null
		})
	});
	const manualDuplicate = await claimRoadIdCodeForUser({
		serviceSupabase: ownedClient,
		userId: 'user-1',
		rawCode: 'BAND0001',
		allowAlreadyOwned: false
	});
	assert.equal(manualDuplicate.ok, false);
	assert.equal(manualDuplicate.status, 409);

	const confirmRetry = await claimRoadIdCodeForUser({
		serviceSupabase: ownedClient,
		userId: 'user-1',
		rawCode: 'BAND0001',
		allowAlreadyOwned: true
	});
	assert.equal(confirmRetry.ok, true);
	assert.equal(confirmRetry.status, 200);

	const missingClient = createRoadIdServiceStub({
		rpcHandler: () => ({
			data: [{ status: 'not_found', code: 'UNKNOWN1', profile_id: null }],
			error: null
		})
	});
	const missing = await claimRoadIdCodeForUser({
		serviceSupabase: missingClient,
		userId: 'user-1',
		rawCode: 'UNKNOWN1'
	});
	assert.equal(missing.ok, false);
	assert.equal(missing.status, 404);
});

test('unlinkRoadIdCodeForUser unlinks owned codes and returns 404 for unowned codes', async () => {
	const okClient = createRoadIdServiceStub({
		codes: [{ code: 'SPARE002', created_at: '2026-11-21T01:00:00Z' }],
		rpcHandler: (fn, args) => {
			assert.equal(fn, 'unlink_road_id_code');
			assert.equal(args.target_code, 'BAND0001');
			assert.equal(args.owner_user_id, 'user-1');
			return { data: true, error: null };
		}
	});
	const unlinked = await unlinkRoadIdCodeForUser({
		serviceSupabase: okClient,
		userId: 'user-1',
		rawCode: 'BAND0001'
	});
	assert.equal(unlinked.ok, true);
	assert.deepEqual(unlinked.codes, [{ code: 'SPARE002', created_at: '2026-11-21T01:00:00Z' }]);

	const notOwnedClient = createRoadIdServiceStub({
		rpcHandler: () => ({ data: false, error: null })
	});
	const notOwned = await unlinkRoadIdCodeForUser({
		serviceSupabase: notOwnedClient,
		userId: 'user-1',
		rawCode: 'OTHER999'
	});
	assert.equal(notOwned.ok, false);
	assert.equal(notOwned.status, 404);
});

/**
 * Stateful in-memory Supabase stub enforcing FK order (`road_id_profiles` must
 * exist before `qr_codes.profile_id` can reference `user_id`) and primary-key
 * uniqueness on `qr_codes.code`.
 *
 * @param {{
 *   profiles?: Record<string, any>[],
 *   road_id_profiles?: Record<string, any>[],
 *   qr_codes?: Record<string, any>[],
 *   failNextInsertWithDuplicate?: boolean,
 *   missingIssueRpc?: boolean,
 *   asyncDelayMs?: number
 * }} [initial]
 */
function createStatefulRoadIdDb(initial = {}) {
	/** @type {string[]} */
	const events = [];
	/** @type {Record<string, Record<string, any>[]>} */
	const tables = {
		profiles: structuredClone(initial.profiles ?? []),
		road_id_profiles: structuredClone(initial.road_id_profiles ?? []),
		emergency_contacts: [],
		qr_codes: structuredClone(initial.qr_codes ?? [])
	};
	let failNextDuplicate = Boolean(initial.failNextInsertWithDuplicate);
	const missingIssueRpc = Boolean(initial.missingIssueRpc);
	const asyncDelayMs = Math.max(0, Number(initial.asyncDelayMs) || 0);
	let clock = 1;
	/** @type {Map<string, Promise<void>>} */
	const rpcUserLocks = new Map();

	const maybeDelay = () =>
		asyncDelayMs > 0
			? new Promise((resolve) => setTimeout(resolve, asyncDelayMs))
			: Promise.resolve();

	/**
	 * @template T
	 * @param {string} key
	 * @param {() => Promise<T>} fn
	 * @returns {Promise<T>}
	 */
	const withRpcLock = async (key, fn) => {
		const prev = rpcUserLocks.get(key) ?? Promise.resolve();
		/** @type {() => void} */
		let release = () => {};
		const gate = new Promise((resolve) => {
			release = /** @type {() => void} */ (resolve);
		});
		const next = prev.then(() => gate);
		rpcUserLocks.set(key, next);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (rpcUserLocks.get(key) === next) rpcUserLocks.delete(key);
		}
	};

	/**
	 * @param {Record<string, any>} row
	 * @param {{ col: string, val: any }[]} filters
	 */
	const matches = (row, filters) => filters.every((f) => row[f.col] === f.val);

	return {
		tables,
		events,
		rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args) {
			events.push(`rpc:${fn}`);
			if (fn === 'issue_digital_road_id_code') {
				if (missingIssueRpc) {
					return Promise.resolve({
						data: null,
						error: {
							code: 'PGRST202',
							message:
								'Could not find the function public.issue_digital_road_id_code in the schema cache'
						}
					});
				}
				const ownerId = String(args.owner_user_id || '');
				const candidate = String(args.target_code || '')
					.trim()
					.toLowerCase();
				const cap = Math.max(1, Number(args.max_digital_codes) || 5);
				if (!ownerId || !DIGITAL_ROAD_ID_CODE_PATTERN.test(candidate)) {
					return Promise.resolve({
						data: [{ status: 'invalid', code: candidate, profile_id: null }],
						error: null
					});
				}
				return withRpcLock(ownerId, async () => {
					await maybeDelay();
					const activeDigital = tables.qr_codes.filter(
						(q) => q.profile_id === ownerId && isDigitalRoadIdCode(q.code)
					).length;
					if (activeDigital >= cap) {
						return {
							data: [{ status: 'limit_reached', code: null, profile_id: ownerId }],
							error: null
						};
					}
					if (failNextDuplicate) {
						failNextDuplicate = false;
						return {
							data: [{ status: 'code_conflict', code: candidate, profile_id: null }],
							error: null
						};
					}
					if (tables.qr_codes.some((q) => q.code === candidate)) {
						return {
							data: [{ status: 'code_conflict', code: candidate, profile_id: null }],
							error: null
						};
					}
					const account = tables.profiles.find((p) => p.user_id === ownerId);
					const seededName = String(args.seed_full_name || account?.full_name || '').trim() || null;
					const seededPhone = String(args.seed_phone || account?.phone || '').trim() || null;
					const existingIdx = tables.road_id_profiles.findIndex((rp) => rp.user_id === ownerId);
					if (existingIdx >= 0) {
						const cur = tables.road_id_profiles[existingIdx];
						tables.road_id_profiles[existingIdx] = {
							...cur,
							full_name: String(cur.full_name || '').trim() ? cur.full_name : seededName,
							phone: String(cur.phone || '').trim() ? cur.phone : seededPhone
						};
					} else {
						tables.road_id_profiles.push({
							user_id: ownerId,
							full_name: seededName,
							phone: seededPhone,
							blood_type: '',
							allergies: '',
							medication: ''
						});
					}
					tables.qr_codes.push({
						code: candidate,
						profile_id: ownerId,
						created_at: `2026-11-28T00:00:${String(clock++).padStart(2, '0')}Z`
					});
					return {
						data: [{ status: 'issued', code: candidate, profile_id: ownerId }],
						error: null
					};
				});
			}
			if (fn === 'unlink_road_id_code') {
				const row = tables.qr_codes.find(
					(q) => q.code === args.target_code && q.profile_id === args.owner_user_id
				);
				if (!row) return Promise.resolve({ data: false, error: null });
				row.profile_id = null;
				return Promise.resolve({ data: true, error: null });
			}
			return Promise.resolve({ data: null, error: { message: `Unexpected RPC ${fn}` } });
		},
		from(/** @type {string} */ table) {
			/** @type {{ action: string, payload: any, filters: { col: string, val: any }[], singleMode: 'none' | 'single' | 'maybe' }} */
			const ctx = {
				action: 'select',
				payload: null,
				filters: [],
				singleMode: 'none'
			};

			const run = async () => {
				events.push(`${table}:${ctx.action}`);
				await maybeDelay();
				const rows = tables[table];
				if (!rows) return { data: null, error: { message: `Unknown table ${table}` } };

				if (ctx.action === 'insert') {
					const item = { ...ctx.payload };
					if (table === 'qr_codes') {
						if (failNextDuplicate) {
							failNextDuplicate = false;
							return {
								data: null,
								error: { code: '23505', message: 'duplicate key value violates unique constraint' }
							};
						}
						if (
							item.profile_id &&
							!tables.road_id_profiles.some((rp) => rp.user_id === item.profile_id)
						) {
							return {
								data: null,
								error: {
									code: '23503',
									message: 'insert or update on table "qr_codes" violates foreign key constraint'
								}
							};
						}
						if (rows.some((r) => r.code === item.code)) {
							return {
								data: null,
								error: { code: '23505', message: 'duplicate key value violates unique constraint' }
							};
						}
						item.created_at =
							item.created_at ?? `2026-11-28T00:00:${String(clock++).padStart(2, '0')}Z`;
					}
					rows.push(item);
					return {
						data: ctx.singleMode === 'none' ? [{ ...item }] : { ...item },
						error: null
					};
				}

				if (ctx.action === 'upsert') {
					const idx = rows.findIndex((r) => r.user_id === ctx.payload.user_id);
					const saved = idx >= 0 ? { ...rows[idx], ...ctx.payload } : { ...ctx.payload };
					if (idx >= 0) rows[idx] = saved;
					else rows.push(saved);
					return {
						data: ctx.singleMode === 'none' ? [{ ...saved }] : { ...saved },
						error: null
					};
				}

				if (ctx.action === 'delete') {
					/** @type {Record<string, any>[]} */
					const deleted = [];
					/** @type {Record<string, any>[]} */
					const kept = [];
					for (const row of rows) {
						if (matches(row, ctx.filters)) deleted.push({ ...row });
						else kept.push(row);
					}
					tables[table] = kept;
					return { data: deleted, error: null };
				}

				const found = rows.filter((r) => matches(r, ctx.filters)).map((r) => ({ ...r }));
				if (ctx.singleMode === 'single') {
					return found.length === 1
						? { data: found[0], error: null }
						: { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
				}
				if (ctx.singleMode === 'maybe') {
					return { data: found[0] ?? null, error: null };
				}
				return { data: found, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				insert(/** @type {any} */ payload) {
					ctx.action = 'insert';
					ctx.payload = payload;
					return builder;
				},
				upsert(/** @type {any} */ payload) {
					ctx.action = 'upsert';
					ctx.payload = payload;
					return builder;
				},
				delete() {
					ctx.action = 'delete';
					return builder;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					ctx.filters.push({ col, val });
					return builder;
				},
				order() {
					return builder;
				},
				single() {
					ctx.singleMode = 'single';
					return run();
				},
				maybeSingle() {
					ctx.singleMode = 'maybe';
					return run();
				},
				then(/** @type {any} */ resolve, /** @type {any} */ reject) {
					return run().then(resolve, reject);
				}
			};
			return builder;
		}
	};
}

test('generateDigitalRoadIdCode creates 80-bit base32 qr- codes within the 42-byte Version 3 Level M QR budget', () => {
	assert.equal(DIGITAL_ROAD_ID_ALPHABET.length, 32);
	assert.equal(new Set(DIGITAL_ROAD_ID_ALPHABET).size, 32);
	assert.equal(DIGITAL_ROAD_ID_RANDOM_LENGTH, 16);
	assert.equal(DIGITAL_ROAD_ID_RANDOM_LENGTH * Math.log2(DIGITAL_ROAD_ID_ALPHABET.length), 80);
	assert.equal(QR_V3_M_MAX_BYTES, 42);

	const generated = new Set();
	for (let i = 0; i < 100; i += 1) {
		const code = generateDigitalRoadIdCode();
		generated.add(code);
		assert.ok(code.startsWith(DIGITAL_ROAD_ID_PREFIX));
		assert.equal(code.length, DIGITAL_ROAD_ID_PREFIX.length + DIGITAL_ROAD_ID_RANDOM_LENGTH);
		assert.equal(code.length, 19);
		assert.equal(DIGITAL_ROAD_ID_CODE_PATTERN.test(code), true);
		assert.equal(ROAD_ID_CODE_PATTERN.test(code), true);
		assert.equal(isDigitalRoadIdCode(code), true);
		assert.equal(isDigitalRoadIdCode(`https://3fp.org/roadid/${code}`), true);

		const targetUrl = `https://3fp.org/roadid/${encodeURIComponent(code)}`;
		assert.equal(targetUrl, `https://3fp.org/roadid/${code}`);
		assert.equal(
			Buffer.byteLength(targetUrl, 'utf8'),
			QR_V3_M_MAX_BYTES,
			`Expected ${targetUrl} to use the full 42-byte Version 3 Level M capacity`
		);
		const matrix = encodeQrMatrix(targetUrl);
		// QR Version 3 has 17 + 4 * 3 = 29 modules per side
		assert.equal(matrix.version, 3);
		assert.equal(matrix.size, 29);

		// Confirm 43 bytes steps up to Version 4 (33 modules), proving 16 suffix chars is tight
		const overBudgetMatrix = encodeQrMatrix(`${targetUrl}a`);
		assert.equal(overBudgetMatrix.version, 4);
		assert.equal(overBudgetMatrix.size, 33);
	}
	assert.equal(generated.size, 100);

	assert.equal(DIGITAL_ROAD_ID_CODE_PATTERN.test('qr-23456789'), false);
	assert.equal(DIGITAL_ROAD_ID_CODE_PATTERN.test('qr-0123456789abcdef'), false);
	assert.equal(DIGITAL_ROAD_ID_CODE_PATTERN.test('QR-23456789abcdefgh'), false);
	assert.equal(isDigitalRoadIdCode('3feetpls'), false);
	assert.equal(isDigitalRoadIdCode('BAND0001'), false);
	assert.equal(isDigitalRoadIdCode('qr-'), false);
});

test('issueDigitalRoadIdCodeForUser initializes road_id_profiles, retries collisions, enforces 409 cap via RPC, and fails closed with 503 when RPC is missing', async () => {
	// 1. Transactional RPC path (including physical wristband exclusion and legacy qr- cap counting)
	const rpcDb = createStatefulRoadIdDb({
		profiles: [
			{
				user_id: 'rider-zero',
				full_name: 'Elena Vance',
				phone: '+14805550177'
			}
		],
		qr_codes: [
			// Physical wristbands do not count against the per-rider digital sticker cap
			{ code: 'BAND0001', profile_id: 'rider-zero', created_at: '2026-11-20T00:00:00Z' },
			// Pre-existing legacy qr- codes DO count toward the per-rider digital sticker cap
			{ code: 'qr-abc23456', profile_id: 'rider-zero', created_at: '2026-11-21T00:00:00Z' }
		],
		failNextInsertWithDuplicate: true
	});

	const first = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: rpcDb,
		userId: 'rider-zero'
	});
	assert.equal(first.ok, true);
	assert.equal(first.status, 201);
	assert.ok(first.code && DIGITAL_ROAD_ID_CODE_PATTERN.test(first.code));
	assert.equal(first.profile?.full_name, 'Elena Vance');
	assert.equal(first.profile?.phone, '+14805550177');
	assert.equal(first.codes?.length, 3);
	assert.equal(
		rpcDb.events.filter((e) => e === 'rpc:issue_digital_road_id_code').length,
		2,
		'Expected retry after initial code_conflict'
	);

	// Mint remaining digital codes up to MAX_DIGITAL_ROAD_ID_CODES_PER_USER (1 legacy + 1 issued = 2 so far)
	for (let count = 3; count <= MAX_DIGITAL_ROAD_ID_CODES_PER_USER; count += 1) {
		const next = await issueDigitalRoadIdCodeForUser({
			serviceSupabase: rpcDb,
			userId: 'rider-zero'
		});
		assert.equal(next.ok, true);
	}

	const overCap = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: rpcDb,
		userId: 'rider-zero'
	});
	assert.equal(overCap.ok, false);
	assert.equal(overCap.status, 409);
	assert.match(overCap.error || '', /active digital QR codes/i);

	// 2. Missing RPC (PGRST202 / 42883 / client without .rpc) fails closed with HTTP 503 and zero writes
	const missingRpcDb = createStatefulRoadIdDb({
		profiles: [
			{
				user_id: 'rider-pre-schema',
				full_name: 'Nadia Ortiz',
				phone: '+16025550144'
			}
		],
		missingIssueRpc: true
	});

	const preSchemaAttempt = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: missingRpcDb,
		userId: 'rider-pre-schema'
	});
	assert.equal(preSchemaAttempt.ok, false);
	assert.equal(preSchemaAttempt.status, 503);
	assert.equal(missingRpcDb.tables.road_id_profiles.length, 0);
	assert.equal(missingRpcDb.tables.qr_codes.length, 0);
	assert.equal(missingRpcDb.events.includes('road_id_profiles:upsert'), false);
	assert.equal(missingRpcDb.events.includes('qr_codes:insert'), false);

	const pgUndefinedFunctionAttempt = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: {
			rpc: async () => ({
				data: null,
				error: {
					code: '42883',
					message:
						'function public.issue_digital_road_id_code(text, uuid, text, text, integer) does not exist'
				}
			})
		},
		userId: 'rider-pre-schema'
	});
	assert.equal(pgUndefinedFunctionAttempt.ok, false);
	assert.equal(pgUndefinedFunctionAttempt.status, 503);

	const noRpcMethodAttempt = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: { from: () => ({}) },
		userId: 'rider-pre-schema'
	});
	assert.equal(noRpcMethodAttempt.ok, false);
	assert.equal(noRpcMethodAttempt.status, 503);

	// 3. Readiness gate helper confirms deployed RPC presence before enabling UI issuance
	assert.equal(await isDigitalRoadIdIssuanceAvailable(null), false);
	assert.equal(await isDigitalRoadIdIssuanceAvailable({ from: () => ({}) }), false);
	assert.equal(await isDigitalRoadIdIssuanceAvailable(missingRpcDb), false);
	assert.equal(
		await isDigitalRoadIdIssuanceAvailable({
			rpc: async () => ({
				data: null,
				error: {
					code: '42501',
					message: 'permission denied for function issue_digital_road_id_code'
				}
			})
		}),
		false
	);
	assert.equal(
		await isDigitalRoadIdIssuanceAvailable({
			rpc: async () => ({
				data: [{ status: 'misconfigured_acl', code: null, profile_id: null }],
				error: null
			})
		}),
		false
	);
	const misconfiguredAclAttempt = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: {
			rpc: async () => ({
				data: [{ status: 'misconfigured_acl', code: null, profile_id: null }],
				error: null
			})
		},
		userId: 'rider-pre-schema'
	});
	assert.equal(misconfiguredAclAttempt.ok, false);
	assert.equal(misconfiguredAclAttempt.status, 503);
	assert.equal(await isDigitalRoadIdIssuanceAvailable(rpcDb), true);
});

test('lookupRoadIdCode resolves legacy wristbands, legacy qr- codes, and uppercase digital scans while rejecting orphaned qr- rows', async () => {
	const db = createStatefulRoadIdDb({
		profiles: [
			{
				user_id: 'rider-lookup',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				emergency_contact_name: 'Jordan Chen',
				emergency_contact_phone: '+14805550199'
			}
		],
		road_id_profiles: [
			{
				user_id: 'rider-lookup',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				blood_type: 'A+',
				allergies: 'Latex',
				medication: 'Aspirin'
			}
		],
		qr_codes: [
			{ code: '3feetpls', profile_id: 'rider-lookup' },
			{ code: 'BAND_UNCLAIMED', profile_id: null },
			{ code: 'qr-01legacy', profile_id: 'rider-lookup' },
			{ code: 'qr-23456789abcdefgh', profile_id: 'rider-lookup' },
			{ code: 'qr-orphan00', profile_id: null }
		]
	});

	// Extend stateful stub qr_codes single select to attach joined road_id_profiles
	const origFrom = db.from.bind(db);
	const lookupStub = {
		...db,
		from(/** @type {string} */ table) {
			if (table !== 'qr_codes') return origFrom(table);
			let targetCode = '';
			const chain = {
				select() {
					return chain;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					if (col === 'code') targetCode = String(val);
					return chain;
				},
				async single() {
					const qr = db.tables.qr_codes.find((row) => row.code === targetCode);
					if (!qr) return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
					const rp = qr.profile_id
						? db.tables.road_id_profiles.find((p) => p.user_id === qr.profile_id) || null
						: null;
					return {
						data: {
							...qr,
							profile: rp ? { ...rp, emergency_contacts: [] } : null
						},
						error: null
					};
				}
			};
			return chain;
		}
	};

	const claimedLegacyBand = await lookupRoadIdCode({
		serviceSupabase: lookupStub,
		rawCode: '3feetpls',
		viewerUserId: 'rider-lookup'
	});
	assert.equal(claimedLegacyBand.ok, true);
	assert.equal(claimedLegacyBand.status, 200);
	assert.equal(claimedLegacyBand.profile?.full_name, 'Maya Chen');
	assert.equal(claimedLegacyBand.profile?.is_owner, true);
	assert.equal(claimedLegacyBand.profile?.emergency_contacts[0]?.contact_name, 'Jordan Chen');

	const unclaimedBand = await lookupRoadIdCode({
		serviceSupabase: lookupStub,
		rawCode: 'BAND_UNCLAIMED'
	});
	assert.deepEqual(unclaimedBand, {
		ok: true,
		status: 200,
		code: 'BAND_UNCLAIMED',
		profile: null
	});

	const legacyDigital = await lookupRoadIdCode({
		serviceSupabase: lookupStub,
		rawCode: 'qr-01legacy'
	});
	assert.equal(legacyDigital.ok, true);
	assert.equal(legacyDigital.status, 200);
	assert.equal(legacyDigital.profile?.blood_type, 'A+');

	const uppercaseDigital = await lookupRoadIdCode({
		serviceSupabase: lookupStub,
		rawCode: 'QR-23456789ABCDEFGH'
	});
	assert.equal(uppercaseDigital.ok, true);
	assert.equal(uppercaseDigital.status, 200);
	assert.equal(uppercaseDigital.code, 'qr-23456789abcdefgh');

	const orphanedDigital = await lookupRoadIdCode({
		serviceSupabase: lookupStub,
		rawCode: 'qr-orphan00'
	});
	assert.equal(orphanedDigital.ok, false);
	assert.equal(orphanedDigital.status, 404);
});

test('issueDigitalRoadIdCodeForUser enforces the 5-code cap across concurrent RPC requests without overflow', async () => {
	const concurrentRpcDb = createStatefulRoadIdDb({
		profiles: [{ user_id: 'rider-race-rpc', full_name: 'Kai Lin', phone: '+14805550133' }],
		road_id_profiles: [{ user_id: 'rider-race-rpc', full_name: 'Kai Lin', phone: '+14805550133' }],
		qr_codes: [
			{ code: 'BAND0007', profile_id: 'rider-race-rpc', created_at: '2026-11-28T00:00:01Z' },
			{
				code: 'qr-23456789abcdefgh',
				profile_id: 'rider-race-rpc',
				created_at: '2026-11-28T00:00:02Z'
			},
			{
				code: 'qr-3456789abcdefghj',
				profile_id: 'rider-race-rpc',
				created_at: '2026-11-28T00:00:03Z'
			},
			{
				code: 'qr-456789abcdefghjk',
				profile_id: 'rider-race-rpc',
				created_at: '2026-11-28T00:00:04Z'
			}
		],
		asyncDelayMs: 12
	});

	// Simulate 8 concurrent requests arriving simultaneously across workers when 3 of 5 slots are already used
	const rpcResults = await Promise.all(
		Array.from({ length: 8 }, () =>
			issueDigitalRoadIdCodeForUser({
				serviceSupabase: {
					rpc: (/** @type {string} */ fn, /** @type {Record<string, any>} */ args) =>
						concurrentRpcDb.rpc(fn, args),
					from: (/** @type {string} */ table) => concurrentRpcDb.from(table)
				},
				userId: 'rider-race-rpc'
			})
		)
	);

	const rpcIssued = rpcResults.filter((r) => r.ok);
	const rpcRejected = rpcResults.filter((r) => !r.ok);
	assert.equal(rpcIssued.length, 2);
	assert.equal(rpcRejected.length, 6);
	for (const rejected of rpcRejected) {
		assert.equal(rejected.status, 409);
	}
	assert.equal(
		concurrentRpcDb.tables.qr_codes.filter(
			(row) => row.profile_id === 'rider-race-rpc' && isDigitalRoadIdCode(row.code)
		).length,
		MAX_DIGITAL_ROAD_ID_CODES_PER_USER
	);
});

test('unlinkRoadIdCodeForUser permanently deletes qr- rows while resetting physical wristbands via RPC', async () => {
	const db = createStatefulRoadIdDb({
		road_id_profiles: [
			{
				user_id: 'rider-1',
				full_name: 'Sam Patel',
				phone: '+14805550122',
				blood_type: 'A+',
				allergies: 'Penicillin',
				medication: ''
			}
		],
		qr_codes: [
			{ code: 'qr-abc2345678', profile_id: 'rider-1', created_at: '2026-11-28T00:00:01Z' },
			{ code: 'BAND0099', profile_id: 'rider-1', created_at: '2026-11-28T00:00:02Z' }
		]
	});

	// Non-owner cannot delete rider-1's digital QR code
	const wrongOwner = await unlinkRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-2',
		rawCode: 'qr-abc2345678'
	});
	assert.equal(wrongOwner.ok, false);
	assert.equal(wrongOwner.status, 404);
	assert.equal(
		db.tables.qr_codes.some((row) => row.code === 'qr-abc2345678'),
		true
	);

	// Owner unlinking qr- code permanently deletes the public.qr_codes row
	const deletedDigital = await unlinkRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-1',
		rawCode: 'qr-abc2345678'
	});
	assert.equal(deletedDigital.ok, true);
	assert.equal(deletedDigital.deleted, true);
	assert.equal(
		db.tables.qr_codes.some((row) => row.code === 'qr-abc2345678'),
		false
	);
	assert.equal(db.events.includes('rpc:unlink_road_id_code'), false);

	// Discarded qr- code cannot be claimed after deletion
	const claimDeleted = await claimRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-2',
		rawCode: 'qr-abc2345678'
	});
	assert.equal(claimDeleted.ok, false);
	assert.equal(claimDeleted.status, 404);

	// Unlinking a physical wristband preserves RPC reset (row kept with profile_id = null)
	const unlinkedBand = await unlinkRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-1',
		rawCode: 'BAND0099'
	});
	assert.equal(unlinkedBand.ok, true);
	assert.equal(unlinkedBand.deleted, false);
	assert.equal(db.events.includes('rpc:unlink_road_id_code'), true);
	const resetRow = db.tables.qr_codes.find((row) => row.code === 'BAND0099');
	assert.ok(resetRow);
	assert.equal(resetRow.profile_id, null);
});

test('local vector QR generator builds valid finder/timing patterns and standalone SVG sheets without external URLs', () => {
	const matrix = encodeQrMatrix('https://3fp.org/roadid/3feetpls');
	assert.ok(matrix.size >= 25);
	// Top-left finder corners and center must be dark; separator ring must be light
	assert.equal(matrix.modules[0][0], 1);
	assert.equal(matrix.modules[0][6], 1);
	assert.equal(matrix.modules[6][0], 1);
	assert.equal(matrix.modules[3][3], 1);
	assert.equal(matrix.modules[7][7], 0);
	// Dark module is always set at (size - 8, 8)
	assert.equal(matrix.modules[matrix.size - 8][8], 1);

	const singleSvg = renderQrSvg('https://3fp.org/roadid/3feetpls', {
		label: 'Scan <Emergency> & "ID"'
	});
	assert.match(singleSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
	assert.match(singleSvg, /Scan &lt;Emergency&gt; &amp; &quot;ID&quot;/);
	assert.doesNotMatch(singleSvg, /<image|<script|xlink:href/i);

	const sheetSvg = renderPrintableQrSheetSvg({
		codes: ['BAND0001', 'SPARE002'],
		origin: 'https://3fp.org',
		riderName: 'Maya Chen',
		copiesPerCode: 2
	});
	assert.match(sheetSvg, /CODE: BAND0001/);
	assert.match(sheetSvg, /CODE: SPARE002/);
	assert.match(sheetSvg, /Maya Chen/);
	assert.doesNotMatch(sheetSvg, /<image|<script/i);
});

test('normalizeRoadIdProfile sets empty string defaults for missing or nullable profile fields', () => {
	const anonymousEmpty = normalizeRoadIdProfile(null, null);
	assert.deepEqual(anonymousEmpty, {
		user_id: undefined,
		claimed: false,
		is_owner: false,
		full_name: '',
		phone: '',
		blood_type: '',
		allergies: '',
		medication: ''
	});

	const signedInEmpty = normalizeRoadIdProfile(undefined, { id: 'user-123' });
	assert.equal(signedInEmpty.user_id, 'user-123');
	assert.equal(signedInEmpty.claimed, true);
	assert.equal(signedInEmpty.is_owner, true);
	for (const field of ROAD_ID_STRING_FIELDS) {
		assert.equal(signedInEmpty[field], '');
	}

	const nullableDbProfile = normalizeRoadIdProfile(
		{
			user_id: 'user-123',
			claimed: true,
			is_owner: true,
			full_name: 'Jane Rider',
			phone: null,
			blood_type: 'O+',
			allergies: null,
			medication: undefined,
			emergency_contacts: [{ id: 'c1', contact_name: 'Alex' }]
		},
		{ id: 'user-123' }
	);
	assert.equal(nullableDbProfile.full_name, 'Jane Rider');
	assert.equal(nullableDbProfile.blood_type, 'O+');
	assert.equal(nullableDbProfile.phone, '');
	assert.equal(nullableDbProfile.allergies, '');
	assert.equal(nullableDbProfile.medication, '');
	assert.deepEqual(nullableDbProfile.emergency_contacts, [{ id: 'c1', contact_name: 'Alex' }]);
	for (const field of ROAD_ID_STRING_FIELDS) {
		assert.equal(typeof nullableDbProfile[field], 'string');
	}

	const otherOwnersProfile = normalizeRoadIdProfile(
		{
			user_id: null,
			claimed: true,
			is_owner: false,
			full_name: 'Public Rider',
			phone: null,
			blood_type: 'AB-',
			allergies: null,
			medication: null
		},
		{ id: 'different-user' }
	);
	assert.equal(otherOwnersProfile.user_id, null);
	assert.equal(otherOwnersProfile.claimed, true);
	assert.equal(otherOwnersProfile.is_owner, false);
});

test('hasBloodTypeChanged skips unchanged picker blurs and detects selections or clears', () => {
	assert.equal(hasBloodTypeChanged('O+', 'O+'), false);
	assert.equal(hasBloodTypeChanged('', ''), false);
	assert.equal(hasBloodTypeChanged(null, ''), false);
	assert.equal(hasBloodTypeChanged(undefined, ''), false);

	assert.equal(hasBloodTypeChanged('O+', 'A-'), true);
	assert.equal(hasBloodTypeChanged('', 'AB+'), true);
	assert.equal(hasBloodTypeChanged(null, 'B+'), true);
	assert.equal(hasBloodTypeChanged('O+', ''), true);
});

test('isValidRoadIdEmail accepts plus-tagged and 5+ char TLD addresses and rejects malformed input', () => {
	assert.equal(isValidRoadIdEmail('jane@example.com'), true);
	assert.equal(isValidRoadIdEmail('jane+roadid@example.com'), true);
	assert.equal(isValidRoadIdEmail('rider+3fp@club.cycling'), true);
	assert.equal(isValidRoadIdEmail('member+alert@sub.domain.photography'), true);
	assert.equal(isValidRoadIdEmail('  rider+tag@velo.museum  '), true);

	assert.equal(isValidRoadIdEmail(''), false);
	assert.equal(isValidRoadIdEmail(null), false);
	assert.equal(isValidRoadIdEmail('not-an-email'), false);
	assert.equal(isValidRoadIdEmail('@example.com'), false);
	assert.equal(isValidRoadIdEmail('jane@.com'), false);
	assert.equal(isValidRoadIdEmail('jane@localhost'), false);
	assert.equal(isValidRoadIdEmail('jane @example.com'), false);
	assert.equal(isValidRoadIdEmail('jane@@example.com'), false);
	assert.equal(isValidRoadIdEmail(`${'a'.repeat(245)}@example.com`), false);
});

test('Road ID routes share email/profile helpers and bind #blood_type in unified /profile#road-id', () => {
	const codePage = readSource('../../routes/roadid/[code]/+page.svelte');
	const confirmPage = readSource('../../routes/auth/confirm/+page.svelte');
	const profilePage = readSource('../../routes/profile/+page.svelte');

	assert.match(codePage, /normalizeRoadIdProfile\(data\.qrData\.profile,\s*user\)/);
	assert.match(codePage, /isValidRoadIdEmail\(newProfile\.email\)/);
	assert.match(confirmPage, /isValidRoadIdEmail\(resendEmail\)/);
	assert.doesNotMatch(codePage, /id="blood_type"/);
	assert.doesNotMatch(codePage, /\bonblur=/);
	assert.match(
		profilePage,
		/let emergencyBloodType = \$state\(existingRoadId\?\.blood_type \?\? ''\);/
	);
	assert.match(
		profilePage,
		/<select[\s\S]*?id="blood_type"[\s\S]*?bind:value=\{emergencyBloodType\}/
	);
	assert.match(profilePage, /Generate Digital QR Code/);
	assert.match(profilePage, /body:\s*JSON\.stringify\(\{\s*action:\s*'issue'\s*\}\)/);
	assert.match(profilePage, /pageData\.digitalIssuanceAvailable === true/);
	assert.match(profilePage, /disabled=\{digitalIssuanceDisabled\}/);

	const profileServer = readSource('../../routes/profile/+page.server.js');
	assert.match(
		profileServer,
		/isDigitalRoadIdIssuanceAvailable\(createServiceSupabaseClient\(\)\)/
	);
	assert.match(profileServer, /digitalIssuanceAvailable/);

	const codesEndpoint = readSource('../../routes/api/v1/road-id-profile/codes/+server.js');
	assert.match(codesEndpoint, /name:\s*'road-id-issue'/);
	assert.match(codesEndpoint, /name:\s*'road-id-issue-user'/);
	assert.match(codesEndpoint, /issueDigitalRoadIdCodeForUser/);

	const roadIdLanding = readSource('../../routes/roadid/+page.svelte');
	assert.match(roadIdLanding, /Claim a bracelet or generate a digital QR code/i);
});

test('/profile restores vector QR print sheets, syncs workspace tabs, unifies saveProfile, and enlarges SMS targets', () => {
	const appCss = readSource('../../app.css');
	const profilePage = readSource('../../routes/profile/+page.svelte');

	const appPrintIdx = appCss.indexOf('@media print');
	assert.ok(appPrintIdx >= 0, 'src/app.css should define an @media print block');
	const appPrintBlock = appCss.slice(appPrintIdx);
	assert.match(appPrintBlock, /#main-content\s*\{\s*overflow:\s*visible\s*!important;/);
	assert.match(
		appPrintBlock,
		/\.roadid-qr-print-only,\s*\.roadid-qr-print-only \*\s*\{\s*visibility:\s*visible;/
	);
	assert.match(
		appPrintBlock,
		/\.roadid-qr-print-only\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?left:\s*0;[\s\S]*?top:\s*0;/
	);
	assert.match(appPrintBlock, /\.roadid-qr-print-only svg\s*\{[\s\S]*?max-width:\s*100%;/);

	const styleMatch = profilePage.match(/<style>([\s\S]*?)<\/style>/);
	assert.ok(styleMatch, 'profile/+page.svelte should contain a <style> block');
	const profileStyle = styleMatch[1];
	const profilePrintIdx = profileStyle.indexOf('@media print');
	assert.ok(profilePrintIdx >= 0, 'profile/+page.svelte should define an @media print block');
	const beforePrintStyle = profileStyle.slice(0, profilePrintIdx);
	const inPrintStyle = profileStyle.slice(profilePrintIdx);
	assert.doesNotMatch(beforePrintStyle, /printing-roadid-qr/);
	assert.match(
		inPrintStyle,
		/\.roadid-qr-print-only,\s*\.roadid-qr-print-only :global\(\*\)\s*\{\s*visibility:\s*visible\s*!important;/
	);
	assert.match(
		inPrintStyle,
		/\.roadid-qr-print-only\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?top:\s*0;[\s\S]*?left:\s*0;/
	);
	assert.match(
		inPrintStyle,
		/\.roadid-qr-print-only :global\(svg\)\s*\{[\s\S]*?max-width:\s*100%;/
	);

	assert.doesNotMatch(profilePage, /setTimeout\(\s*cleanup\s*,\s*1500\s*\)/);
	assert.match(profilePage, /window\.addEventListener\('afterprint',\s*handleAfterPrint\)/);
	assert.match(profilePage, /window\.matchMedia\('print'\)/);
	assert.match(profilePage, /onDestroy\(\(\)\s*=>\s*\{\s*clearQrPrintMode\(\);/);

	assert.match(profilePage, /role="tablist"/);
	assert.match(profilePage, /label:\s*'Profile'/);
	assert.match(profilePage, /label:\s*'SMS'/);
	assert.match(profilePage, /label:\s*'Emergency ID'/);
	const tabpanelMatches = [
		...profilePage.matchAll(/role="tabpanel"[\s\S]*?hidden=\{activeTab !==/g)
	];
	assert.equal(tabpanelMatches.length, 3);
	assert.match(profilePage, /normalizedHash === 'road-id'/);
	assert.match(profilePage, /normalizedHash === 'safety'/);
	assert.match(profilePage, /params\.has\('claimed'\)/);
	assert.match(profilePage, /normalizedHash === 'sms' \|\| normalizedHash === 'sms-heading'/);
	assert.match(profilePage, /<svelte:window\s+onhashchange=\{handleHashChange\}/);

	assert.doesNotMatch(profilePage, /saveEmergencyProfile/);
	assert.doesNotMatch(profilePage, /\/api\/v1\/road-id-profile['"`]/);
	assert.match(profilePage, /<form[\s\S]*?onsubmit=\{saveProfile\}/);
	assert.match(profilePage, /const shouldSaveSms =/);
	assert.match(
		profilePage,
		/emergencyNameOverridden = Boolean\(String\(payload\.roadIdProfile\.full_name \?\? ''\)\.trim\(\)\);/
	);
	assert.match(
		profilePage,
		/emergencyPhoneOverridden = Boolean\(String\(payload\.roadIdProfile\.phone \?\? ''\)\.trim\(\)\);/
	);
	const saveButtonLabels = [...profilePage.matchAll(/\{saving \? 'Saving…' : 'Save changes'\}/g)];
	assert.equal(saveButtonLabels.length, 3);
	assert.doesNotMatch(profilePage, /Save profile & SMS|Save Emergency ID/);

	assert.match(profileStyle, /\.sms-option input\[role='switch'\]\s*\{[\s\S]*?height:\s*1\.75rem;/);
	assert.match(
		profileStyle,
		/@media \(pointer: coarse\)\s*\{\s*\.sms-option input\[role='switch'\]\s*\{[\s\S]*?height:\s*2\.75rem;/
	);
	assert.match(
		profilePage,
		/<input[\s\S]*?h-6 w-6[\s\S]*?pointer-coarse:h-11 pointer-coarse:w-11[\s\S]*?bind:checked=\{smsConsent\}/
	);
	for (const href of ['/terms', '/privacy']) {
		const escapedHref = href.replace('/', '\\/');
		assert.match(
			profilePage,
			new RegExp(
				`<a[\\s\\S]*?min-h-6[\\s\\S]*?pointer-coarse:min-h-11[\\s\\S]*?href="${escapedHref}"`
			)
		);
	}
});

test('Road ID checklists pair adaptive foreground and surface tokens across color modes', () => {
	const roadIdLanding = readSource('../../routes/roadid/+page.svelte');
	const crashResponse = readSource('../components/CrashResponse.svelte');
	const alertSystem = readSource('../components/AlertSystem.svelte');

	const detailsMatches = [
		...roadIdLanding.matchAll(/<details\s+class="([^"]+)">\s*<summary\s+class="([^"]+)">/g)
	];
	assert.equal(detailsMatches.length, 2);
	for (const [, detailsClass, summaryClass] of detailsMatches) {
		assert.match(detailsClass, /\bbg-surface-50-950\b/);
		assert.match(detailsClass, /\btext-surface-950-50\b/);
		assert.match(detailsClass, /\bborder-surface-700-300\b/);
		assert.match(summaryClass, /\btext-surface-950-50\b/);
	}
	assert.match(roadIdLanding, /<div class="mt-4">\s*<CrashResponse \/>\s*<\/div>/);
	assert.match(roadIdLanding, /<div class="mt-4">\s*<AlertSystem \/>\s*<\/div>/);

	assert.match(
		crashResponse,
		/<div class="[^"]*\bbg-surface-50-950\b[^"]*\btext-surface-950-50\b[^"]*">/
	);
	assert.match(
		alertSystem,
		/<div class="[^"]*\bbg-surface-50-950\b[^"]*\btext-surface-950-50\b[^"]*">/
	);
});
