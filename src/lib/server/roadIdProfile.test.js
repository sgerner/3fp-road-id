import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPhoneNumber } from '../utils/phone.js';
import {
	claimBraceletForUser,
	formatMedicationList,
	isValidRoadIdCode,
	reconcileAfterBraceletClaim,
	reconcileRiderSafetyData,
	saveUnifiedRiderSafety,
	syncVolunteerContactToProfile,
	validateSafetyPayload
} from './roadIdProfile.js';

/**
 * @param {Record<string, any[]>} [initialTables]
 */
function createMockSupabase(initialTables = {}) {
	/** @type {Record<string, any>[]} */
	const operations = [];
	/** @type {Record<string, any[]>} */
	const state = {
		profiles: structuredClone(initialTables.profiles ?? []),
		road_id_profiles: structuredClone(initialTables.road_id_profiles ?? []),
		emergency_contacts: structuredClone(initialTables.emergency_contacts ?? []),
		qr_codes: structuredClone(initialTables.qr_codes ?? [])
	};
	let nextContactId =
		state.emergency_contacts.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;

	/**
	 * @param {Record<string, any>} row
	 * @param {Record<string, any>[]} filters
	 */
	function matchesFilters(row, filters) {
		return filters.every((f) => {
			if (f.type === 'eq') return row[f.column] === f.value;
			if (f.type === 'is') return row[f.column] === f.value;
			return true;
		});
	}

	return {
		state,
		operations,
		from(/** @type {string} */ table) {
			/** @type {Record<string, any>} */
			const ctx = {
				table,
				action: 'select',
				payload: null,
				onConflict: null,
				filters: [],
				orderCol: null,
				orderAsc: true,
				expectSingle: false,
				expectMaybeSingle: false
			};

			const execute = async () => {
				operations.push({ table: ctx.table, action: ctx.action });
				const rows = state[ctx.table];
				if (!rows) return { data: null, error: { message: `Unknown table ${ctx.table}` } };

				if (ctx.action === 'insert') {
					const items = Array.isArray(ctx.payload) ? ctx.payload : [ctx.payload];
					// Enforce emergency_contacts RLS/FK invariant: road_id_profiles row must exist first
					if (ctx.table === 'emergency_contacts') {
						for (const item of items) {
							const hasOwner = state.road_id_profiles.some((rp) => rp.user_id === item.profile_id);
							if (!hasOwner) {
								return {
									data: null,
									error: { message: 'RLS violation: missing road_id_profiles row' }
								};
							}
						}
					}
					const inserted = items.map((item) => {
						const copy = { ...item };
						if (ctx.table === 'emergency_contacts' && (copy.id === undefined || copy.id === null)) {
							copy.id = nextContactId++;
						}
						if (ctx.table === 'profiles' && (copy.id === undefined || copy.id === null)) {
							copy.id = state.profiles.length + 1;
						}
						rows.push(copy);
						return { ...copy };
					});
					const out = ctx.expectSingle || ctx.expectMaybeSingle ? (inserted[0] ?? null) : inserted;
					return { data: out, error: null };
				}

				if (ctx.action === 'upsert') {
					const key = ctx.onConflict || 'id';
					const existingIdx = rows.findIndex((r) => r[key] === ctx.payload[key]);
					let saved;
					if (existingIdx >= 0) {
						rows[existingIdx] = { ...rows[existingIdx], ...ctx.payload };
						saved = { ...rows[existingIdx] };
					} else {
						saved = { ...ctx.payload };
						rows.push(saved);
					}
					return {
						data: ctx.expectSingle || ctx.expectMaybeSingle ? saved : [saved],
						error: null
					};
				}

				if (ctx.action === 'update') {
					const matched = [];
					for (let i = 0; i < rows.length; i += 1) {
						if (matchesFilters(rows[i], ctx.filters)) {
							rows[i] = { ...rows[i], ...ctx.payload };
							matched.push({ ...rows[i] });
						}
					}
					if (ctx.expectSingle) {
						return matched.length === 1
							? { data: matched[0], error: null }
							: { data: null, error: { message: 'Expected single row' } };
					}
					if (ctx.expectMaybeSingle) {
						return { data: matched[0] ?? null, error: null };
					}
					return { data: matched, error: null };
				}

				if (ctx.action === 'delete') {
					const kept = [];
					const deleted = [];
					for (const row of rows) {
						if (matchesFilters(row, ctx.filters)) deleted.push(row);
						else kept.push(row);
					}
					state[ctx.table] = kept;
					return { data: deleted, error: null };
				}

				let matched = rows.filter((row) => matchesFilters(row, ctx.filters)).map((r) => ({ ...r }));
				if (ctx.orderCol) {
					matched.sort((a, b) => {
						if (a[ctx.orderCol] < b[ctx.orderCol]) return ctx.orderAsc ? -1 : 1;
						if (a[ctx.orderCol] > b[ctx.orderCol]) return ctx.orderAsc ? 1 : -1;
						return 0;
					});
				}
				if (ctx.expectSingle) {
					return matched.length === 1
						? { data: matched[0], error: null }
						: { data: null, error: { message: 'Expected single row' } };
				}
				if (ctx.expectMaybeSingle) {
					return { data: matched[0] ?? null, error: null };
				}
				return { data: matched, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				insert(payload) {
					ctx.action = 'insert';
					ctx.payload = payload;
					return builder;
				},
				upsert(payload, /** @type {Record<string, any>} */ opts = {}) {
					ctx.action = 'upsert';
					ctx.payload = payload;
					ctx.onConflict = opts.onConflict || null;
					return builder;
				},
				update(payload) {
					ctx.action = 'update';
					ctx.payload = payload;
					return builder;
				},
				delete() {
					ctx.action = 'delete';
					return builder;
				},
				eq(column, value) {
					ctx.filters.push({ type: 'eq', column, value });
					return builder;
				},
				is(column, value) {
					ctx.filters.push({ type: 'is', column, value });
					return builder;
				},
				order(column, /** @type {Record<string, any>} */ opts = {}) {
					ctx.orderCol = column;
					ctx.orderAsc = opts.ascending !== false;
					return builder;
				},
				single() {
					ctx.expectSingle = true;
					return execute();
				},
				maybeSingle() {
					ctx.expectMaybeSingle = true;
					return execute();
				},
				then(onFulfilled, onRejected) {
					return execute().then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

test('formatPhoneNumber handles 10-digit, +1 E.164, and international numbers', () => {
	assert.equal(formatPhoneNumber('4805550123'), '(480) 555-0123');
	assert.equal(formatPhoneNumber('+14805550123'), '(480) 555-0123');
	assert.equal(formatPhoneNumber('1-480-555-0123'), '(480) 555-0123');
	assert.equal(formatPhoneNumber('+44 20 7946 0958'), '+442079460958');
});

test('reconcileRiderSafetyData merges bracelet and profile fields without blanking medical data', () => {
	const reconciled = reconcileRiderSafetyData({
		profileRow: {
			full_name: null,
			phone: '',
			emergency_contact_name: 'Taylor Rider',
			emergency_contact_phone: '480-555-0199'
		},
		roadIdRow: {
			full_name: 'Jordan Rider',
			phone: '+14805550100',
			blood_type: 'O-',
			allergies: 'Penicillin',
			medication: 'asprin, Albuterol'
		},
		emergencyContacts: []
	});

	assert.equal(reconciled.full_name, 'Jordan Rider');
	assert.equal(reconciled.phone, '+14805550100');
	assert.equal(reconciled.blood_type, 'O-');
	assert.equal(reconciled.allergies, 'Penicillin');
	assert.equal(reconciled.medication, 'Aspirin, Albuterol');
	assert.equal(reconciled.emergency_contacts.length, 1);
	assert.ok(reconciled.primary_emergency_contact);
	assert.equal(reconciled.primary_emergency_contact.contact_name, 'Taylor Rider');
	assert.equal(reconciled.primary_emergency_contact.contact_phone, '480-555-0199');
});

test('validateSafetyPayload validates blood types and ignores completely blank draft contacts', () => {
	const invalidBlood = validateSafetyPayload({
		safety: { blood_type: 'Z+' }
	});
	assert.equal(invalidBlood.ok, false);

	const missingPhone = validateSafetyPayload({
		safety: {
			blood_type: 'A+',
			emergency_contacts: [{ contact_name: 'Sam', contact_phone: '', contact_relationship: '' }]
		}
	});
	assert.equal(missingPhone.ok, false);

	const valid = validateSafetyPayload({
		safety: {
			blood_type: 'AB+',
			allergies: ' Latex ',
			medication: 'asprin, Insulin ',
			emergency_contacts: [
				{ contact_name: '', contact_phone: '', contact_relationship: '' },
				{
					contact_name: 'Sam Rider',
					contact_phone: '(480) 555-0199',
					contact_relationship: 'Spouse'
				}
			]
		}
	});
	assert.equal(valid.ok, true);
	assert.equal(valid.value.blood_type, 'AB+');
	assert.equal(valid.value.allergies, 'Latex');
	assert.equal(valid.value.medication, 'Aspirin, Insulin');
	assert.equal(valid.value.emergency_contacts.length, 1);
	assert.equal(valid.value.emergency_contacts[0].contact_phone, '+14805550199');
});

test('saveUnifiedRiderSafety upserts road_id_profiles before emergency_contacts for zero-bracelet riders', async () => {
	const db = createMockSupabase();
	const parsed = validateSafetyPayload({
		safety: {
			blood_type: 'O+',
			allergies: 'Sulfa',
			medication: 'Albuterol',
			emergency_contacts: [
				{
					contact_name: 'Casey Rider',
					contact_phone: '480-555-0144',
					contact_relationship: 'Partner'
				}
			]
		}
	});
	assert.equal(parsed.ok, true);

	const saved = await saveUnifiedRiderSafety(db, 'user-1', {
		fullName: 'Alex Rider',
		phone: '+14805550111',
		safety: parsed.value,
		allowBlankIdentity: true
	});

	assert.ok(saved.roadIdProfile);
	assert.equal(saved.roadIdProfile.blood_type, 'O+');
	assert.equal(saved.emergencyContacts.length, 1);
	assert.equal(saved.emergencyContacts[0].contact_name, 'Casey Rider');
	assert.equal(db.state.qr_codes.length, 0);

	// Partial update omitting medical fields must preserve blood_type, allergies, medication
	const partial = validateSafetyPayload({});
	if (!partial.ok) throw new Error(partial.error);
	const afterPartial = await saveUnifiedRiderSafety(db, 'user-1', {
		fullName: 'Alex Updated',
		phone: '',
		safety: partial.value,
		allowBlankIdentity: false
	});
	assert.ok(afterPartial.roadIdProfile);
	assert.equal(afterPartial.roadIdProfile.full_name, 'Alex Updated');
	assert.equal(afterPartial.roadIdProfile.phone, '+14805550111');
	assert.equal(afterPartial.roadIdProfile.blood_type, 'O+');
	assert.equal(afterPartial.roadIdProfile.allergies, 'Sulfa');
	assert.equal(afterPartial.roadIdProfile.medication, 'Albuterol');
});

test('syncVolunteerContactToProfile updates primary contact without clobbering medical fields or secondary contacts', async () => {
	const db = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-2',
				full_name: 'Rider Two',
				phone: '+14805550102',
				emergency_contact_name: 'Old Contact',
				emergency_contact_phone: '+14805550188'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-2',
				full_name: 'Rider Two',
				phone: '+14805550102',
				blood_type: 'B-',
				allergies: 'Iodine',
				medication: 'Insulin'
			}
		],
		emergency_contacts: [
			{
				id: 10,
				profile_id: 'user-2',
				contact_name: 'Old Contact',
				contact_phone: '+14805550188',
				contact_relationship: 'Parent'
			},
			{
				id: 11,
				profile_id: 'user-2',
				contact_name: 'Backup Contact',
				contact_phone: '+14805550177',
				contact_relationship: 'Sibling'
			}
		]
	});

	const synced = await syncVolunteerContactToProfile(db, 'user-2', {
		fullName: 'Rider Two',
		phone: '480-555-0102',
		emergencyContactName: 'New Primary',
		emergencyContactPhone: '480-555-0199'
	});

	assert.ok(synced.profile);
	assert.ok(synced.roadIdProfile);
	assert.equal(synced.profile.emergency_contact_name, 'New Primary');
	assert.equal(synced.profile.emergency_contact_phone, '+14805550199');
	assert.equal(synced.roadIdProfile.blood_type, 'B-');
	assert.equal(synced.roadIdProfile.allergies, 'Iodine');
	assert.equal(synced.emergencyContacts.length, 2);
	assert.equal(synced.emergencyContacts[0].contact_name, 'New Primary');
	assert.equal(synced.emergencyContacts[0].contact_relationship, 'Parent');
	assert.equal(synced.emergencyContacts[1].contact_name, 'Backup Contact');
	assert.equal(db.state.qr_codes.length, 0);
});

test('claimBraceletForUser attaches unclaimed code and preserves existing rider and medical details', async () => {
	const db = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-3',
				full_name: 'Morgan Rider',
				phone: '+14805550133',
				emergency_contact_name: 'Robin Rider',
				emergency_contact_phone: '+14805550166'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-3',
				full_name: '',
				phone: '',
				blood_type: 'A-',
				allergies: 'Bees',
				medication: ''
			}
		],
		emergency_contacts: [],
		qr_codes: [
			{ code: '3feetnew', profile_id: null },
			{ code: 'taken123', profile_id: 'other-user' },
			{ code: 'qr-orphan2345', profile_id: null },
			{ code: 'qr-23456789abcdefgh', profile_id: 'user-3' }
		]
	});

	assert.equal(isValidRoadIdCode('3feetnew'), true);
	assert.equal(isValidRoadIdCode('bad code!'), false);

	const claimed = await claimBraceletForUser({
		serviceSupabase: db,
		userSupabase: db,
		userId: 'user-3',
		code: '3feetnew'
	});
	assert.equal(claimed.ok, true);
	assert.equal(db.state.qr_codes[0].profile_id, 'user-3');
	assert.equal(db.state.road_id_profiles[0].full_name, 'Morgan Rider');
	assert.equal(db.state.road_id_profiles[0].phone, '+14805550133');
	assert.equal(db.state.road_id_profiles[0].blood_type, 'A-');
	assert.equal(db.state.road_id_profiles[0].allergies, 'Bees');
	assert.equal(db.state.emergency_contacts.length, 1);
	assert.equal(db.state.emergency_contacts[0].contact_name, 'Robin Rider');

	// Idempotent repeat claim by same owner succeeds
	const repeat = await claimBraceletForUser({
		serviceSupabase: db,
		userSupabase: db,
		userId: 'user-3',
		code: '3feetnew'
	});
	assert.equal(repeat.ok, true);
	assert.equal(repeat.alreadyOwned, true);

	// Claiming another rider's bracelet is rejected
	const conflict = await claimBraceletForUser({
		serviceSupabase: db,
		userSupabase: db,
		userId: 'user-3',
		code: 'taken123'
	});
	assert.equal(conflict.ok, false);
	assert.equal(conflict.status, 409);

	// Unowned digital qr- codes cannot be claimed as physical bracelets
	const orphanQrClaim = await claimBraceletForUser({
		serviceSupabase: db,
		userSupabase: db,
		userId: 'user-3',
		code: 'qr-orphan2345'
	});
	assert.equal(orphanQrClaim.ok, false);
	assert.equal(orphanQrClaim.status, 404);

	// Owned lowercase digital qr- code resolves idempotently even when uppercase-scanned
	const ownedUpperQrClaim = await claimBraceletForUser({
		serviceSupabase: db,
		userSupabase: db,
		userId: 'user-3',
		code: 'QR-23456789ABCDEFGH'
	});
	assert.deepEqual(ownedUpperQrClaim, {
		ok: true,
		code: 'qr-23456789abcdefgh',
		alreadyOwned: true
	});

	assert.equal(formatMedicationList('asprin,  Albuterol , '), 'Aspirin, Albuterol');
});

test('claimBraceletForUser reconciles account identity overrides, backfills blank profiles, and passes reconciled seed to RPC', async () => {
	const overrideDb = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-override',
				full_name: 'Account Name',
				phone: '+14805550101',
				emergency_contact_name: '',
				emergency_contact_phone: ''
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-override',
				full_name: 'Custom Card Name',
				phone: '+14805559999',
				blood_type: 'O-',
				allergies: 'Penicillin',
				medication: 'asprin'
			}
		],
		emergency_contacts: [
			{
				id: 5,
				profile_id: 'user-override',
				contact_name: 'Existing Contact',
				contact_phone: '+14805550177',
				contact_relationship: 'Spouse'
			}
		],
		qr_codes: [{ code: 'BAND7777', profile_id: null }]
	});

	/** @type {Record<string, any>[]} */
	const rpcCalls = [];
	const serviceWithRpc = {
		...overrideDb,
		async rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args) {
			rpcCalls.push({ fn, args });
			overrideDb.state.qr_codes[0].profile_id = args.claimant_user_id;
			return {
				data: [{ status: 'claimed', code: args.target_code, profile_id: args.claimant_user_id }],
				error: null
			};
		}
	};

	const claimed = await claimBraceletForUser({
		serviceSupabase: serviceWithRpc,
		userSupabase: overrideDb,
		userId: 'user-override',
		code: 'BAND7777'
	});
	assert.deepEqual(claimed, { ok: true, code: 'BAND7777', alreadyOwned: false });
	// Direct claim unconditionally syncs road_id_profiles with reconciled account identity while preserving medical fields
	assert.equal(overrideDb.state.road_id_profiles[0].full_name, 'Account Name');
	assert.equal(overrideDb.state.road_id_profiles[0].phone, '+14805550101');
	assert.equal(overrideDb.state.road_id_profiles[0].blood_type, 'O-');
	assert.equal(overrideDb.state.road_id_profiles[0].allergies, 'Penicillin');
	assert.equal(overrideDb.state.road_id_profiles[0].medication, 'Aspirin');
	assert.equal(overrideDb.state.emergency_contacts.length, 1);
	// Backfills blank emergency contact fields on profiles from existing emergency_contacts
	assert.equal(overrideDb.state.profiles[0].emergency_contact_name, 'Existing Contact');
	assert.equal(overrideDb.state.profiles[0].emergency_contact_phone, '+14805550177');
	assert.equal(rpcCalls.length, 1);
	assert.deepEqual(rpcCalls[0], {
		fn: 'claim_road_id_code',
		args: {
			target_code: 'BAND7777',
			claimant_user_id: 'user-override',
			seed_full_name: 'Account Name',
			seed_phone: '+14805550101'
		}
	});

	// When profiles identity is blank, road_id_profiles custom identity is preserved and backfilled onto profiles
	const backfillDb = createMockSupabase({
		profiles: [
			{
				id: 2,
				user_id: 'user-card-only',
				full_name: '',
				phone: null,
				emergency_contact_name: null,
				emergency_contact_phone: ''
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-card-only',
				full_name: 'Card Only Rider',
				phone: '+14805550144',
				blood_type: 'AB+',
				allergies: 'Latex',
				medication: 'Albuterol'
			}
		],
		emergency_contacts: [
			{
				id: 6,
				profile_id: 'user-card-only',
				contact_name: 'Card Contact',
				contact_phone: '+14805550155',
				contact_relationship: 'Sibling'
			}
		],
		qr_codes: [{ code: 'BAND8888', profile_id: null }]
	});

	const backfilledClaim = await claimBraceletForUser({
		serviceSupabase: backfillDb,
		userSupabase: backfillDb,
		userId: 'user-card-only',
		code: 'BAND8888'
	});
	assert.equal(backfilledClaim.ok, true);
	assert.equal(backfillDb.state.road_id_profiles[0].full_name, 'Card Only Rider');
	assert.equal(backfillDb.state.road_id_profiles[0].phone, '+14805550144');
	assert.equal(backfillDb.state.profiles[0].full_name, 'Card Only Rider');
	assert.equal(backfillDb.state.profiles[0].phone, '+14805550144');
	assert.equal(backfillDb.state.profiles[0].emergency_contact_name, 'Card Contact');
	assert.equal(backfillDb.state.profiles[0].emergency_contact_phone, '+14805550155');
});

test('claimBraceletForUser returns status 500 on profile load, road_id_profiles upsert, and emergency_contacts seed errors', async () => {
	/**
	 * @param {{
	 *   failProfileSelect?: boolean,
	 *   failRoadIdUpsert?: boolean,
	 *   failContactInsert?: boolean
	 * }} hooks
	 */
	function createFailingUserClient(hooks) {
		const base = createMockSupabase({
			profiles: [
				{
					id: 1,
					user_id: 'user-err',
					full_name: 'Casey Rider',
					phone: '+14805550122',
					emergency_contact_name: 'Pat Rider',
					emergency_contact_phone: '+14805550188'
				}
			],
			road_id_profiles: [],
			emergency_contacts: [],
			qr_codes: [{ code: 'ERRCODE1', profile_id: null }]
		});
		let roadIdUpsertChainedSingle = false;

		const wrapped = {
			state: base.state,
			get roadIdUpsertChainedSingle() {
				return roadIdUpsertChainedSingle;
			},
			from(/** @type {string} */ table) {
				const builder = base.from(table);
				if (table === 'profiles' && hooks.failProfileSelect) {
					return {
						...builder,
						select() {
							return this;
						},
						eq() {
							return this;
						},
						async maybeSingle() {
							return { data: null, error: { message: 'profiles select failed' } };
						}
					};
				}
				if (table === 'road_id_profiles') {
					const origUpsert = builder.upsert.bind(builder);
					return {
						...builder,
						upsert(/** @type {any} */ payload, /** @type {any} */ opts) {
							const upserted = origUpsert(payload, opts);
							return {
								...upserted,
								select() {
									return {
										async single() {
											roadIdUpsertChainedSingle = true;
											if (hooks.failRoadIdUpsert) {
												return { data: null, error: { message: 'road_id upsert failed' } };
											}
											return upserted.single();
										}
									};
								}
							};
						}
					};
				}
				if (table === 'emergency_contacts' && hooks.failContactInsert) {
					return {
						...builder,
						insert() {
							return Promise.resolve({ data: null, error: { message: 'contact insert failed' } });
						}
					};
				}
				return builder;
			}
		};

		return { base, wrapped };
	}

	const profileErrSetup = createFailingUserClient({ failProfileSelect: true });
	const profileErrRes = await claimBraceletForUser({
		serviceSupabase: profileErrSetup.base,
		userSupabase: profileErrSetup.wrapped,
		userId: 'user-err',
		code: 'ERRCODE1'
	});
	assert.deepEqual(profileErrRes, {
		ok: false,
		status: 500,
		reason: 'profile_error',
		error: 'Unable to load profile.'
	});
	assert.equal(profileErrSetup.base.state.qr_codes[0].profile_id, null);

	const upsertErrSetup = createFailingUserClient({ failRoadIdUpsert: true });
	const upsertErrRes = await claimBraceletForUser({
		serviceSupabase: upsertErrSetup.base,
		userSupabase: upsertErrSetup.wrapped,
		userId: 'user-err',
		code: 'ERRCODE1'
	});
	assert.equal(upsertErrSetup.wrapped.roadIdUpsertChainedSingle, true);
	assert.deepEqual(upsertErrRes, {
		ok: false,
		status: 500,
		reason: 'road_id_upsert_error',
		error: 'Unable to prepare safety profile.'
	});
	assert.equal(upsertErrSetup.base.state.qr_codes[0].profile_id, null);

	const contactErrSetup = createFailingUserClient({ failContactInsert: true });
	const contactErrRes = await claimBraceletForUser({
		serviceSupabase: contactErrSetup.base,
		userSupabase: contactErrSetup.wrapped,
		userId: 'user-err',
		code: 'ERRCODE1'
	});
	assert.equal(contactErrSetup.wrapped.roadIdUpsertChainedSingle, true);
	assert.deepEqual(contactErrRes, {
		ok: false,
		status: 500,
		reason: 'contact_seed_error',
		error: 'Unable to sync emergency contact.'
	});
	assert.equal(contactErrSetup.base.state.qr_codes[0].profile_id, null);
});

test('reconcileAfterBraceletClaim guards missing inputs, preserves custom Road ID overrides, seeds contacts, and backfills profiles', async () => {
	const guardDb = createMockSupabase();
	assert.equal(await reconcileAfterBraceletClaim(null, 'user-1'), undefined);
	assert.equal(await reconcileAfterBraceletClaim(guardDb, ''), undefined);
	assert.equal(await reconcileAfterBraceletClaim(guardDb, null), undefined);
	assert.equal(guardDb.operations.length, 0);

	// 1. Full custom overrides on road_id_profiles are preserved without upserting road_id_profiles,
	//    while contacts are seeded and blank profile contact fields are untouched if already set.
	const fullOverrideDb = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-custom',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				emergency_contact_name: 'Jordan Chen',
				emergency_contact_phone: '+14805550199'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-custom',
				full_name: 'Maya L. Chen',
				phone: '+14805559999',
				blood_type: 'O+',
				allergies: 'Bees',
				medication: 'asprin'
			}
		],
		emergency_contacts: []
	});

	const fullRes = await reconcileAfterBraceletClaim(fullOverrideDb, 'user-custom');
	assert.equal(fullRes, undefined);
	assert.equal(
		fullOverrideDb.operations.some(
			(op) => op.table === 'road_id_profiles' && op.action === 'upsert'
		),
		false
	);
	assert.equal(fullOverrideDb.state.road_id_profiles[0].full_name, 'Maya L. Chen');
	assert.equal(fullOverrideDb.state.road_id_profiles[0].phone, '+14805559999');
	assert.equal(fullOverrideDb.state.emergency_contacts.length, 1);
	assert.deepEqual(fullOverrideDb.state.emergency_contacts[0], {
		id: 1,
		profile_id: 'user-custom',
		contact_name: 'Jordan Chen',
		contact_phone: '+14805550199',
		contact_relationship: 'Emergency contact'
	});

	// 2. Partial custom override fills only the blank identity field on road_id_profiles (without .single())
	//    and backfills blank profiles fields from road_id_profiles and emergency_contacts.
	const partialDb = createMockSupabase({
		profiles: [
			{
				id: 2,
				user_id: 'user-partial',
				full_name: '',
				phone: '+14805550202',
				emergency_contact_name: '',
				emergency_contact_phone: null
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-partial',
				full_name: 'Custom Alias',
				phone: '',
				blood_type: 'B+',
				allergies: 'Sulfa',
				medication: 'asprin, Insulin'
			}
		],
		emergency_contacts: [
			{
				id: 10,
				profile_id: 'user-partial',
				contact_name: 'Taylor Alias',
				contact_phone: '+14805550299',
				contact_relationship: 'Partner'
			}
		]
	});

	let partialUpsertCalledSingle = false;
	const origPartialFrom = partialDb.from.bind(partialDb);
	const wrappedPartialDb = {
		...partialDb,
		from(/** @type {string} */ table) {
			const builder = origPartialFrom(table);
			if (table !== 'road_id_profiles') return builder;
			const origUpsert = builder.upsert.bind(builder);
			return {
				...builder,
				upsert(/** @type {any} */ payload, /** @type {any} */ opts) {
					const upserted = origUpsert(payload, opts);
					return {
						...upserted,
						single() {
							partialUpsertCalledSingle = true;
							return upserted.single();
						}
					};
				}
			};
		}
	};

	await reconcileAfterBraceletClaim(wrappedPartialDb, 'user-partial');
	assert.equal(partialUpsertCalledSingle, false);
	assert.equal(partialDb.state.road_id_profiles[0].full_name, 'Custom Alias');
	assert.equal(partialDb.state.road_id_profiles[0].phone, '+14805550202');
	assert.equal(partialDb.state.road_id_profiles[0].blood_type, 'B+');
	assert.equal(partialDb.state.road_id_profiles[0].allergies, 'Sulfa');
	assert.equal(partialDb.state.road_id_profiles[0].medication, 'Aspirin, Insulin');
	assert.equal(partialDb.state.emergency_contacts.length, 1);
	assert.equal(partialDb.state.profiles[0].full_name, 'Custom Alias');
	assert.equal(partialDb.state.profiles[0].phone, '+14805550202');
	assert.equal(partialDb.state.profiles[0].emergency_contact_name, 'Taylor Alias');
	assert.equal(partialDb.state.profiles[0].emergency_contact_phone, '+14805550299');
});

test('reconcileAfterBraceletClaim ignores profile read and write errors while propagating loadRiderSafetyState query errors', async () => {
	// 1. Profile select error returns undefined without throwing or writing
	const profileErrorDb = createMockSupabase({
		road_id_profiles: [{ user_id: 'user-p-err', full_name: 'Alex', phone: '+14805550100' }]
	});
	const origProfileErrFrom = profileErrorDb.from.bind(profileErrorDb);
	const profileErrorClient = {
		from(/** @type {string} */ table) {
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					async maybeSingle() {
						return { data: null, error: { message: 'profiles read error' } };
					}
				};
			}
			return origProfileErrFrom(table);
		}
	};
	assert.equal(await reconcileAfterBraceletClaim(profileErrorClient, 'user-p-err'), undefined);
	assert.equal(
		profileErrorDb.operations.some((op) => op.action !== 'select'),
		false
	);

	// 2. Write errors on road_id_profiles upsert and emergency_contacts insert are ignored,
	//    and blank profiles fields still backfill cleanly.
	const writeErrorDb = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-w-err',
				full_name: '',
				phone: '+14805550300',
				emergency_contact_name: 'Sam Contact',
				emergency_contact_phone: '+14805550399'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-w-err',
				full_name: 'Rider Name',
				phone: '',
				blood_type: 'A+',
				allergies: '',
				medication: ''
			}
		],
		emergency_contacts: []
	});
	const origWriteErrFrom = writeErrorDb.from.bind(writeErrorDb);
	const writeErrorClient = {
		from(/** @type {string} */ table) {
			const builder = origWriteErrFrom(table);
			if (table === 'road_id_profiles') {
				return {
					...builder,
					upsert() {
						return Promise.resolve({ data: null, error: { message: 'rls write denied' } });
					}
				};
			}
			if (table === 'emergency_contacts') {
				return {
					...builder,
					insert() {
						return Promise.resolve({ data: null, error: { message: 'contact rls denied' } });
					}
				};
			}
			return builder;
		}
	};

	assert.equal(await reconcileAfterBraceletClaim(writeErrorClient, 'user-w-err'), undefined);
	assert.equal(writeErrorDb.state.profiles[0].full_name, 'Rider Name');

	// 3. Query errors inside loadRiderSafetyState still propagate to caller try-catch blocks
	const safetyErrClient = {
		from(/** @type {string} */ table) {
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					async maybeSingle() {
						return { data: null, error: null };
					}
				};
			}
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				order() {
					return Promise.resolve({ data: [], error: null });
				},
				async maybeSingle() {
					return { data: null, error: new Error('road_id_profiles query failed') };
				}
			};
		}
	};

	await assert.rejects(
		() => reconcileAfterBraceletClaim(safetyErrClient, 'user-s-err'),
		/road_id_profiles query failed/
	);
});

test('Road ID RLS migration scopes policies to authenticated and grants DML + sequence privileges', async () => {
	const fs = await import('node:fs');
	const migrationSql = fs.readFileSync(
		new URL(
			'../../../supabase/migrations/20261124033000_grant_authenticated_road_id_writes.sql',
			import.meta.url
		),
		'utf8'
	);

	for (const policyName of [
		'road_id_profiles_select',
		'road_id_profiles_insert',
		'road_id_profiles_update',
		'road_id_profiles_delete',
		'emergency_contacts_select',
		'emergency_contacts_insert',
		'emergency_contacts_update',
		'emergency_contacts_delete',
		'qr_codes_select'
	]) {
		assert.match(
			migrationSql,
			new RegExp(`create policy ${policyName}[\\s\\S]*?to authenticated`, 'i'),
			`Expected ${policyName} to be scoped to authenticated`
		);
	}
	assert.doesNotMatch(migrationSql, /(?<!select\s)auth\.uid\(\)/);
	assert.match(
		migrationSql,
		/grant select, insert, update, delete on table public\.road_id_profiles to authenticated;/i
	);
	assert.match(
		migrationSql,
		/grant select, insert, update, delete on table public\.emergency_contacts to authenticated;/i
	);
	assert.match(migrationSql, /grant select on table public\.qr_codes to authenticated;/i);
	assert.match(migrationSql, /grant usage, select on sequence %I\.%I to authenticated/i);

	const contactIdRoute = fs.readFileSync(
		new URL('../../routes/api/v1/emergency-contacts/[id]/+server.js', import.meta.url),
		'utf8'
	);
	assert.match(contactIdRoute, /import\s*\{\s*normalizeContactPhoneInput\s*\}\s*from/);
	assert.match(
		contactIdRoute,
		/safeFields\.contact_phone\s*=\s*normalizeContactPhoneInput\(safeFields\.contact_phone\)/
	);
});
