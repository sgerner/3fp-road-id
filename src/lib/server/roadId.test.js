import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
	DIGITAL_ROAD_ID_PREFIX,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	ROAD_ID_CODE_PATTERN,
	claimRoadIdCodeForUser,
	formatPublicResponderProfile,
	generateDigitalRoadIdCode,
	isDigitalRoadIdCode,
	issueDigitalRoadIdCodeForUser,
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
 *   failNextInsertWithDuplicate?: boolean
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
	let clock = 1;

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

test('generateDigitalRoadIdCode creates compact qr- codes that encode as Version 3 QR symbols', () => {
	for (let i = 0; i < 25; i += 1) {
		const code = generateDigitalRoadIdCode();
		assert.ok(code.startsWith(DIGITAL_ROAD_ID_PREFIX));
		assert.equal(code.length, 11);
		assert.equal(ROAD_ID_CODE_PATTERN.test(code), true);
		assert.equal(isDigitalRoadIdCode(code), true);
		assert.equal(isDigitalRoadIdCode(`https://3fp.org/roadid/${code}`), true);

		const targetUrl = `https://3fp.org/roadid/${encodeURIComponent(code)}`;
		assert.ok(
			Buffer.byteLength(targetUrl, 'utf8') <= 42,
			`Expected ${targetUrl} to fit within 42-byte Version 3 Level M capacity`
		);
		const matrix = encodeQrMatrix(targetUrl);
		// QR Version 3 has 17 + 4 * 3 = 29 modules per side
		assert.equal(matrix.size, 29);
	}

	assert.equal(isDigitalRoadIdCode('3feetpls'), false);
	assert.equal(isDigitalRoadIdCode('BAND0001'), false);
	assert.equal(isDigitalRoadIdCode('qr-'), false);
});

test('issueDigitalRoadIdCodeForUser initializes road_id_profiles before qr_codes, retries collisions, and enforces 409 cap', async () => {
	const db = createStatefulRoadIdDb({
		profiles: [
			{
				user_id: 'rider-zero',
				full_name: 'Elena Vance',
				phone: '+14805550177'
			}
		],
		qr_codes: [
			// Physical wristbands do not count against the per-rider digital sticker cap
			{ code: 'BAND0001', profile_id: 'rider-zero', created_at: '2026-11-20T00:00:00Z' }
		],
		failNextInsertWithDuplicate: true
	});

	const first = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-zero'
	});
	assert.equal(first.ok, true);
	assert.equal(first.status, 201);
	assert.ok(first.code && isDigitalRoadIdCode(first.code));
	assert.equal(first.profile?.full_name, 'Elena Vance');
	assert.equal(first.profile?.phone, '+14805550177');
	assert.equal(first.codes?.length, 2);

	// Verify FK order: road_id_profiles upsert happened before qr_codes insert
	const upsertIdx = db.events.indexOf('road_id_profiles:upsert');
	const insertIdx = db.events.indexOf('qr_codes:insert');
	assert.ok(upsertIdx >= 0 && insertIdx > upsertIdx);

	// Mint remaining digital codes up to MAX_DIGITAL_ROAD_ID_CODES_PER_USER
	for (let count = 2; count <= MAX_DIGITAL_ROAD_ID_CODES_PER_USER; count += 1) {
		const next = await issueDigitalRoadIdCodeForUser({
			serviceSupabase: db,
			userId: 'rider-zero'
		});
		assert.equal(next.ok, true);
	}

	// Next issuance exceeds the per-rider digital limit and returns HTTP 409
	const overCap = await issueDigitalRoadIdCodeForUser({
		serviceSupabase: db,
		userId: 'rider-zero'
	});
	assert.equal(overCap.ok, false);
	assert.equal(overCap.status, 409);
	assert.match(overCap.error || '', /active digital QR codes/i);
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

	const codesEndpoint = readSource('../../routes/api/v1/road-id-profile/codes/+server.js');
	assert.match(codesEndpoint, /name:\s*'road-id-issue'/);
	assert.match(codesEndpoint, /name:\s*'road-id-issue-user'/);
	assert.match(codesEndpoint, /issueDigitalRoadIdCodeForUser/);

	const roadIdLanding = readSource('../../routes/roadid/+page.svelte');
	assert.match(roadIdLanding, /Claim a bracelet or generate a digital QR code/i);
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
