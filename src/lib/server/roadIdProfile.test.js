import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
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
	validateDialablePhoneInput,
	validateSafetyPayload
} from './roadIdProfile.js';

/**
 * @param {Record<string, any[]>} [initialTables]
 * @param {{ enableClaimRpc?: boolean }} [options]
 */
function createMockSupabase(initialTables = {}, { enableClaimRpc = false } = {}) {
	/** @type {Record<string, any>[]} */
	const operations = [];
	/** @type {Record<string, any[]>} */
	const state = {
		profiles: structuredClone(initialTables.profiles ?? []),
		road_id_profiles: structuredClone(initialTables.road_id_profiles ?? []),
		emergency_contacts: structuredClone(initialTables.emergency_contacts ?? []),
		qr_codes: structuredClone(initialTables.qr_codes ?? []),
		sms_subscriptions: structuredClone(initialTables.sms_subscriptions ?? [])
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
			if (f.type === 'is') {
				return f.value === null
					? row[f.column] === null || row[f.column] === undefined
					: row[f.column] === f.value;
			}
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
				selectCols: '*',
				payload: null,
				onConflict: null,
				ignoreDuplicates: false,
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
						const copy =
							ctx.table === 'road_id_profiles'
								? {
										full_name: null,
										phone: null,
										blood_type: null,
										allergies: null,
										medication: null,
										...item
									}
								: { ...item };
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
					if (existingIdx >= 0 && ctx.ignoreDuplicates) {
						if (ctx.expectSingle) {
							return {
								data: null,
								error: {
									code: 'PGRST116',
									message: 'JSON object requested, multiple (or no) rows returned'
								}
							};
						}
						return { data: ctx.expectMaybeSingle ? null : [], error: null };
					}
					let saved;
					if (existingIdx >= 0) {
						rows[existingIdx] = { ...rows[existingIdx], ...ctx.payload };
						saved = { ...rows[existingIdx] };
					} else {
						saved =
							ctx.table === 'road_id_profiles'
								? {
										full_name: null,
										phone: null,
										blood_type: null,
										allergies: null,
										medication: null,
										...ctx.payload
									}
								: { ...ctx.payload };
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
				if (
					ctx.table === 'qr_codes' &&
					typeof ctx.selectCols === 'string' &&
					ctx.selectCols.includes('profile:road_id_profiles')
				) {
					matched = matched.map((qrRow) => {
						const roadProfile = qrRow.profile_id
							? state.road_id_profiles.find((rp) => rp.user_id === qrRow.profile_id)
							: null;
						return {
							...qrRow,
							profile: roadProfile
								? {
										...roadProfile,
										emergency_contacts: state.emergency_contacts
											.filter((ec) => ec.profile_id === qrRow.profile_id)
											.map((ec) => ({ ...ec }))
									}
								: null
						};
					});
				}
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
				select(/** @type {string} */ cols = '*') {
					ctx.selectCols = cols;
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
					ctx.ignoreDuplicates = Boolean(opts.ignoreDuplicates);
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
		},
		async rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args) {
			if (fn === 'save_unified_profile_workspace') {
				operations.push({ table: fn, action: 'rpc' });
				const userId = args.p_user_id ?? args.target_user_id;
				const rawPayload = args.p_payload ?? args.payload;
				const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
				const profileInput = payload.profile ?? {};
				const safetyInput = payload.safety ?? {};

				const cleanNonEmailName = (/** @type {any} */ val) => {
					const trimmed = String(val ?? '').trim();
					return trimmed && !trimmed.includes('@') ? trimmed : '';
				};

				const currentProfileIdx = state.profiles.findIndex((p) => p.user_id === userId);
				const currentProfile =
					currentProfileIdx >= 0 ? { ...state.profiles[currentProfileIdx] } : null;
				const currentRoadIdIdx = state.road_id_profiles.findIndex((r) => r.user_id === userId);
				const currentRoadId =
					currentRoadIdIdx >= 0 ? { ...state.road_id_profiles[currentRoadIdIdx] } : null;

				const effectiveName = cleanNonEmailName(safetyInput.effective_name);
				const hasBlood =
					typeof safetyInput.has_blood_type === 'boolean'
						? safetyInput.has_blood_type
						: Boolean(safetyInput.has_medical_fields);
				const hasAllergies =
					typeof safetyInput.has_allergies === 'boolean'
						? safetyInput.has_allergies
						: Boolean(safetyInput.has_medical_fields);
				const hasMedication =
					typeof safetyInput.has_medication === 'boolean'
						? safetyInput.has_medication
						: Boolean(safetyInput.has_medical_fields);

				const nextRoadName = safetyInput.has_emergency_name
					? cleanNonEmailName(safetyInput.emergency_full_name)
					: safetyInput.clear_emergency_name
						? null
						: currentRoadId
							? currentRoadId.full_name === null || currentRoadId.full_name === undefined
								? null
								: String(currentRoadId.full_name).includes('@')
									? effectiveName
									: String(currentRoadId.full_name).trim() === ''
										? ''
										: String(currentRoadId.full_name).trim()
							: null;

				const nextRoadPhone = safetyInput.has_emergency_phone
					? String(safetyInput.emergency_phone ?? '').trim()
					: safetyInput.clear_emergency_phone
						? null
						: currentRoadId
							? currentRoadId.phone === null || currentRoadId.phone === undefined
								? null
								: String(currentRoadId.phone).trim() === ''
									? ''
									: String(currentRoadId.phone).trim()
							: null;

				const nextBloodType = hasBlood
					? String(safetyInput.blood_type ?? '').trim()
					: (currentRoadId?.blood_type ?? null);
				const nextAllergies = hasAllergies
					? String(safetyInput.allergies ?? '').trim()
					: (currentRoadId?.allergies ?? null);
				const nextMedication = hasMedication
					? String(safetyInput.medication ?? '').trim()
					: (currentRoadId?.medication ?? null);

				const shouldWriteRoadId =
					Boolean(currentRoadId) ||
					Boolean(safetyInput.has_emergency_name) ||
					Boolean(safetyInput.clear_emergency_name) ||
					Boolean(safetyInput.has_emergency_phone) ||
					Boolean(safetyInput.clear_emergency_phone) ||
					hasBlood ||
					hasAllergies ||
					hasMedication ||
					Boolean(safetyInput.has_contacts_list);

				let savedRoadId = currentRoadId ? { ...currentRoadId } : null;
				if (shouldWriteRoadId) {
					savedRoadId = {
						user_id: userId,
						full_name: nextRoadName,
						phone: nextRoadPhone,
						blood_type: nextBloodType,
						allergies: nextAllergies,
						medication: nextMedication
					};
					if (currentRoadIdIdx >= 0) state.road_id_profiles[currentRoadIdIdx] = savedRoadId;
					else state.road_id_profiles.push(savedRoadId);
				}

				if (safetyInput.has_contacts_list) {
					const submitted = Array.isArray(safetyInput.emergency_contacts)
						? safetyInput.emergency_contacts
						: [];
					const ownedIds = new Set(
						state.emergency_contacts.filter((r) => r.profile_id === userId).map((r) => String(r.id))
					);
					const retainedIds = new Set(
						submitted
							.filter(
								(item) =>
									item?.id !== null && item?.id !== undefined && ownedIds.has(String(item.id))
							)
							.map((item) => String(item.id))
					);
					state.emergency_contacts = state.emergency_contacts.filter(
						(r) => r.profile_id !== userId || retainedIds.has(String(r.id))
					);
					for (const item of submitted) {
						const idKey = item?.id !== null && item?.id !== undefined ? String(item.id) : null;
						const existingContactIdx = idKey
							? state.emergency_contacts.findIndex(
									(r) => r.profile_id === userId && String(r.id) === idKey
								)
							: -1;
						if (existingContactIdx >= 0) {
							state.emergency_contacts[existingContactIdx] = {
								...state.emergency_contacts[existingContactIdx],
								contact_name: item.contact_name,
								contact_phone: item.contact_phone,
								contact_relationship: item.contact_relationship
							};
						} else {
							state.emergency_contacts.push({
								id: nextContactId++,
								profile_id: userId,
								contact_name: item.contact_name,
								contact_phone: item.contact_phone,
								contact_relationship: item.contact_relationship
							});
						}
					}
				}

				const savedContacts = state.emergency_contacts
					.filter((r) => r.profile_id === userId)
					.sort((a, b) => Number(a.id) - Number(b.id))
					.map((r) => ({ ...r }));
				const primaryContact = savedContacts[0] ?? null;

				const baseMeta =
					currentProfile?.metadata && typeof currentProfile.metadata === 'object'
						? { ...currentProfile.metadata }
						: {};
				if (Object.prototype.hasOwnProperty.call(profileInput, 'recommendation_context')) {
					baseMeta.recommendation_context = profileInput.recommendation_context;
				}
				const hasFullNameKey = Object.prototype.hasOwnProperty.call(profileInput, 'full_name');
				const hasAvatarKey = Object.prototype.hasOwnProperty.call(profileInput, 'avatar_url');
				const hasBioKey = Object.prototype.hasOwnProperty.call(profileInput, 'bio');
				const nextProfile = {
					id: currentProfile?.id ?? nextContactId++,
					user_id: userId,
					full_name: hasFullNameKey
						? cleanNonEmailName(profileInput.full_name) || null
						: (currentProfile?.full_name ?? null),
					avatar_url: hasAvatarKey
						? (profileInput.avatar_url ?? null)
						: (currentProfile?.avatar_url ?? null),
					bio: hasBioKey ? (profileInput.bio ?? null) : (currentProfile?.bio ?? null),
					email: currentProfile?.email ?? null,
					phone: profileInput.has_phone_input
						? (profileInput.phone ?? null)
						: (currentProfile?.phone ?? null),
					emergency_contact_name: safetyInput.has_contacts_list
						? (primaryContact?.contact_name ?? null)
						: (currentProfile?.emergency_contact_name ?? null),
					emergency_contact_phone: safetyInput.has_contacts_list
						? (primaryContact?.contact_phone ?? null)
						: (currentProfile?.emergency_contact_phone ?? null),
					admin: currentProfile?.admin === true,
					metadata: baseMeta
				};
				if (currentProfileIdx >= 0) state.profiles[currentProfileIdx] = nextProfile;
				else state.profiles.push(nextProfile);

				const linkedCodes = state.qr_codes
					.filter((q) => q.profile_id === userId)
					.map((q) => ({ code: q.code, created_at: q.created_at ?? null }));

				return {
					data: {
						profile: { ...nextProfile },
						road_id_profile: savedRoadId ? { ...savedRoadId } : null,
						emergency_contacts: savedContacts,
						linked_codes: linkedCodes,
						sms_subscription: null,
						has_sms_subscription: false,
						welcome_queued: false
					},
					error: null
				};
			}

			if (!enableClaimRpc) {
				return {
					data: null,
					error: { code: 'PGRST202', message: `Function ${fn} not available` }
				};
			}

			operations.push({ table: fn, action: 'rpc' });
			if (fn === 'unlink_road_id_code') {
				const unlinkCode = String(args.target_code ?? '').trim();
				const ownerId = args.owner_user_id;
				const ownedQr = state.qr_codes.find(
					(q) => q.code === unlinkCode && q.profile_id === ownerId
				);
				if (!ownedQr) {
					return { data: false, error: null };
				}
				ownedQr.profile_id = null;
				return { data: true, error: null };
			}
			if (fn !== 'claim_road_id_code') {
				return { data: null, error: { message: `Unknown RPC ${fn}` } };
			}
			const targetCode = String(args.target_code ?? '').trim();
			const claimantId = args.claimant_user_id;
			if (!claimantId || !/^[A-Za-z0-9_-]{4,64}$/.test(targetCode)) {
				return {
					data: [{ status: 'invalid', code: targetCode, profile_id: null }],
					error: null
				};
			}
			const qrRow = state.qr_codes.find((q) => q.code === targetCode);
			if (!qrRow) {
				return {
					data: [{ status: 'not_found', code: targetCode, profile_id: null }],
					error: null
				};
			}
			if (qrRow.profile_id && qrRow.profile_id !== claimantId) {
				return {
					data: [{ status: 'conflict', code: qrRow.code, profile_id: null }],
					error: null
				};
			}
			const acct = state.profiles.find((p) => p.user_id === claimantId) ?? null;
			const nonBlank = (/** @type {any} */ v) => {
				const t = String(v ?? '').trim();
				return t ? t : null;
			};
			const nonEmailNonBlank = (/** @type {any} */ v) => {
				const t = nonBlank(v);
				return t && !t.includes('@') ? t : null;
			};
			const seedName = nonEmailNonBlank(args.seed_full_name) ?? nonEmailNonBlank(acct?.full_name);
			const seedPhone = nonBlank(args.seed_phone) ?? nonBlank(acct?.phone);
			const existingIdx = state.road_id_profiles.findIndex((rp) => rp.user_id === claimantId);
			if (existingIdx >= 0) {
				const cur = state.road_id_profiles[existingIdx];
				const nextFullName =
					cur.full_name === null || cur.full_name === undefined
						? seedName
						: String(cur.full_name).includes('@')
							? (seedName ?? '')
							: String(cur.full_name).trim() === ''
								? ''
								: cur.full_name;
				const nextPhone =
					cur.phone === null || cur.phone === undefined
						? seedPhone
						: String(cur.phone).trim() === ''
							? ''
							: cur.phone;
				state.road_id_profiles[existingIdx] = {
					...cur,
					full_name: nextFullName,
					phone: nextPhone
				};
			} else {
				state.road_id_profiles.push({
					user_id: claimantId,
					full_name: seedName,
					phone: seedPhone,
					blood_type: null,
					allergies: null,
					medication: null
				});
			}
			if (qrRow.profile_id === claimantId) {
				return {
					data: [{ status: 'already_owned', code: qrRow.code, profile_id: claimantId }],
					error: null
				};
			}
			qrRow.profile_id = claimantId;
			return {
				data: [{ status: 'claimed', code: qrRow.code, profile_id: claimantId }],
				error: null
			};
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

	// Partial update omitting nested safety identity and medical fields must preserve unset (null)
	// responder identity as well as blood_type, allergies, and medication via column-scoped writes
	const partial = validateSafetyPayload({});
	if (!partial.ok) throw new Error(partial.error);
	const afterPartial = await saveUnifiedRiderSafety(db, 'user-1', {
		fullName: 'Alex Updated',
		phone: '',
		safety: partial.value,
		allowBlankIdentity: false
	});
	assert.ok(afterPartial.roadIdProfile);
	assert.equal(afterPartial.roadIdProfile.full_name, null);
	assert.equal(afterPartial.roadIdProfile.phone, null);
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
				full_name: null,
				phone: null,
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

test('claimBraceletForUser invokes RPC first without pre-RPC reads or unconditional upserts, preserves custom overrides, and backfills blank profiles', async () => {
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
	let preRpcOperations = -1;
	const serviceWithRpc = {
		...overrideDb,
		async rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args) {
			preRpcOperations = overrideDb.operations.length;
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
	// RPC executes first with zero pre-RPC reads/writes on road_id_profiles and zero unconditional upserts
	assert.equal(preRpcOperations, 0);
	assert.equal(
		overrideDb.operations.some((op) => op.table === 'road_id_profiles' && op.action === 'upsert'),
		false
	);
	// Direct claim preserves custom road_id_profiles overrides and medical fields while normalizing medication
	assert.equal(overrideDb.state.road_id_profiles[0].full_name, 'Custom Card Name');
	assert.equal(overrideDb.state.road_id_profiles[0].phone, '+14805559999');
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
			seed_full_name: null,
			seed_phone: null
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

	// Real RPC execution errors fail closed (500) without bypassing the atomic RPC via non-transactional writes
	const rpcErrDb = createMockSupabase({
		profiles: [{ id: 3, user_id: 'user-rpc-err', full_name: 'Alex', phone: '+14805550100' }],
		road_id_profiles: [{ user_id: 'user-rpc-err', full_name: '', phone: '' }],
		qr_codes: [{ code: 'BAND9999', profile_id: null }]
	});
	const rpcErrRes = await claimBraceletForUser({
		serviceSupabase: {
			...rpcErrDb,
			async rpc() {
				return { data: null, error: { code: '40001', message: 'serialization_failure' } };
			}
		},
		userSupabase: rpcErrDb,
		userId: 'user-rpc-err',
		code: 'BAND9999'
	});
	assert.deepEqual(rpcErrRes, {
		ok: false,
		status: 500,
		reason: 'claim_error',
		error: 'Unable to claim bracelet.'
	});
	assert.equal(rpcErrDb.operations.length, 0);
	assert.equal(rpcErrDb.state.qr_codes[0].profile_id, null);
	assert.equal(rpcErrDb.state.road_id_profiles[0].full_name, '');

	// Unnamed/unphoned rider on non-RPC fallback initializes road_id_profiles fields as null (unset), not ""
	const unnamedFallbackDb = createMockSupabase({
		profiles: [{ id: 4, user_id: 'user-unnamed-fb', full_name: null, phone: null }],
		road_id_profiles: [],
		qr_codes: [{ code: 'BAND0004', profile_id: null }]
	});
	const unnamedFallbackClaim = await claimBraceletForUser({
		serviceSupabase: {
			...unnamedFallbackDb,
			async rpc() {
				return { data: null, error: { code: 'PGRST202', message: 'function not found' } };
			}
		},
		userSupabase: unnamedFallbackDb,
		userId: 'user-unnamed-fb',
		code: 'BAND0004'
	});
	assert.equal(unnamedFallbackClaim.ok, true);
	assert.equal(unnamedFallbackDb.state.road_id_profiles[0].full_name, null);
	assert.equal(unnamedFallbackDb.state.road_id_profiles[0].phone, null);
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

	// 2. Partial custom override fills only the unset (null) identity field on road_id_profiles (without .single())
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
				phone: null,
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

	// 3. Saved intentional blank overrides ("") on road_id_profiles are preserved when profiles has nonempty identity fields
	const blankOverrideDb = createMockSupabase({
		profiles: [
			{
				id: 3,
				user_id: 'user-blank-override',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				emergency_contact_name: 'Jordan Chen',
				emergency_contact_phone: '+14805550199'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-blank-override',
				full_name: '',
				phone: '',
				blood_type: 'O+',
				allergies: 'Penicillin',
				medication: 'Eliquis'
			}
		],
		emergency_contacts: []
	});

	await reconcileAfterBraceletClaim(blankOverrideDb, 'user-blank-override');
	assert.equal(
		blankOverrideDb.operations.some(
			(op) => op.table === 'road_id_profiles' && op.action === 'upsert'
		),
		false
	);
	assert.equal(blankOverrideDb.state.road_id_profiles[0].full_name, '');
	assert.equal(blankOverrideDb.state.road_id_profiles[0].phone, '');
	assert.equal(blankOverrideDb.state.emergency_contacts.length, 1);
	assert.equal(blankOverrideDb.state.emergency_contacts[0].contact_name, 'Jordan Chen');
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
				phone: null,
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
					},
					update() {
						return {
							eq() {
								return this;
							},
							is() {
								return Promise.resolve({ data: null, error: { message: 'rls update denied' } });
							}
						};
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

test('syncVolunteerContactToProfile preserves custom and cleared road_id_profiles overrides and masks email names', async () => {
	const db = createMockSupabase({
		profiles: [
			{
				id: 1,
				user_id: 'user-override',
				full_name: 'Trail Nickname',
				phone: '+14805550101',
				emergency_contact_name: 'Old Contact',
				emergency_contact_phone: '+14805550188'
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-override',
				full_name: 'Jordan Legal Name',
				phone: '+14805559999',
				blood_type: 'O-',
				allergies: 'Penicillin',
				medication: 'Eliquis'
			}
		],
		emergency_contacts: [
			{
				id: 21,
				profile_id: 'user-override',
				contact_name: 'Old Contact',
				contact_phone: '+14805550188',
				contact_relationship: 'Spouse'
			}
		]
	});

	const afterVolunteerSignup = await syncVolunteerContactToProfile(db, 'user-override', {
		fullName: 'Shift Nickname',
		phone: '480-555-0122',
		emergencyContactName: 'Updated Contact',
		emergencyContactPhone: '480-555-0177'
	});

	assert.equal(afterVolunteerSignup.profile?.full_name, 'Shift Nickname');
	assert.equal(afterVolunteerSignup.profile?.phone, '+14805550122');
	assert.equal(afterVolunteerSignup.roadIdProfile?.full_name, 'Jordan Legal Name');
	assert.equal(afterVolunteerSignup.roadIdProfile?.phone, '+14805559999');
	assert.equal(afterVolunteerSignup.roadIdProfile?.blood_type, 'O-');

	// Explicitly cleared Emergency ID overrides ("") must stay "" after PATCH /api/profile
	db.state.road_id_profiles[0].full_name = '';
	db.state.road_id_profiles[0].phone = '';

	const afterClearedSync = await syncVolunteerContactToProfile(db, 'user-override', {
		emergencyContactName: 'Updated Contact',
		emergencyContactPhone: '480-555-0177'
	});
	assert.equal(afterClearedSync.roadIdProfile?.full_name, '');
	assert.equal(afterClearedSync.roadIdProfile?.phone, '');

	// Brand-new volunteer signup with email-valued fullName never seeds email into road_id_profiles
	const freshDb = createMockSupabase();
	const emailSeeded = await syncVolunteerContactToProfile(freshDb, 'user-email-seed', {
		fullName: 'magic.rider@example.com',
		phone: '480-555-0133',
		emergencyContactName: 'Casey',
		emergencyContactPhone: '480-555-0144'
	});
	assert.equal(emailSeeded.roadIdProfile?.full_name, '');
	assert.equal(emailSeeded.roadIdProfile?.phone, '+14805550133');

	// Partial blank override (full_name: '', phone: null) keeps blank full_name and seeds unset phone
	const partialSyncDb = createMockSupabase({
		profiles: [
			{
				id: 2,
				user_id: 'user-partial-sync',
				full_name: 'Alex Diaz',
				phone: null,
				emergency_contact_name: null,
				emergency_contact_phone: null
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-partial-sync',
				full_name: '',
				phone: null,
				blood_type: 'B+',
				allergies: 'Sulfa',
				medication: ''
			}
		],
		emergency_contacts: []
	});
	const partialSynced = await syncVolunteerContactToProfile(partialSyncDb, 'user-partial-sync', {
		fullName: 'Alex Diaz',
		phone: '602-555-0177',
		emergencyContactName: 'Sam Diaz',
		emergencyContactPhone: '602-555-0188'
	});
	assert.equal(partialSynced.roadIdProfile?.full_name, '');
	assert.equal(partialSynced.roadIdProfile?.phone, '+16025550177');
});

test('saveUnifiedRiderSafety honors custom and cleared emergency overrides without profile fallbacks', async () => {
	const db = createMockSupabase();

	const customSafety = validateSafetyPayload({
		safety: {
			full_name: 'Maya Legal Name',
			phone: '(480) 555-9999',
			blood_type: 'A+',
			allergies: 'Latex',
			medication: 'Albuterol',
			emergency_contacts: []
		}
	});
	assert.equal(customSafety.ok, true);

	const savedCustom = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		fullName: 'Maya Nickname',
		phone: '+14805550111',
		safety: customSafety.value,
		allowBlankIdentity: true
	});
	assert.equal(savedCustom.roadIdProfile?.full_name, 'Maya Legal Name');
	assert.equal(savedCustom.roadIdProfile?.phone, '+14805559999');

	const clearedSafety = validateSafetyPayload({
		safety: {
			full_name: '',
			phone: '',
			blood_type: 'A+',
			allergies: 'Latex',
			medication: 'Albuterol',
			emergency_contacts: []
		}
	});
	assert.equal(clearedSafety.ok, true);

	const savedCleared = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		fullName: 'Maya Nickname',
		phone: '+14805550111',
		safety: clearedSafety.value,
		allowBlankIdentity: true
	});
	assert.equal(savedCleared.roadIdProfile?.full_name, '');
	assert.equal(savedCleared.roadIdProfile?.phone, '');

	// Omitting nested identity fields or individual medical fields performs column-scoped writes
	// that never overwrite saved custom or blank responder identity
	const medicalOnlySafety = validateSafetyPayload({
		safety: {
			blood_type: 'O-'
		}
	});
	assert.equal(medicalOnlySafety.ok, true);
	const afterMedicalOnly = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		fullName: 'Maya Nickname',
		phone: '+14805550111',
		safety: medicalOnlySafety.value
	});
	assert.equal(afterMedicalOnly.roadIdProfile?.full_name, '');
	assert.equal(afterMedicalOnly.roadIdProfile?.phone, '');
	assert.equal(afterMedicalOnly.roadIdProfile?.blood_type, 'O-');
	assert.equal(afterMedicalOnly.roadIdProfile?.allergies, 'Latex');
	assert.equal(afterMedicalOnly.roadIdProfile?.medication, 'Albuterol');

	const nameOnlySafety = validateSafetyPayload({
		safety: {
			full_name: 'Maya Legal Restored'
		}
	});
	assert.equal(nameOnlySafety.ok, true);
	const afterNameOnly = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		fullName: 'Maya Nickname',
		phone: '+14805550111',
		safety: nameOnlySafety.value
	});
	assert.equal(afterNameOnly.roadIdProfile?.full_name, 'Maya Legal Restored');
	assert.equal(afterNameOnly.roadIdProfile?.phone, '');

	const accountOnlySafety = validateSafetyPayload({
		full_name: 'Maya Nickname Updated',
		phone: '(480) 555-0222'
	});
	assert.equal(accountOnlySafety.ok, true);
	db.operations.length = 0;
	const afterAccountOnly = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		safety: accountOnlySafety.value,
		existingRoadId: db.state.road_id_profiles[0]
	});
	assert.equal(
		db.operations.some((op) => op.table === 'road_id_profiles' && op.action === 'upsert'),
		false
	);
	assert.equal(afterAccountOnly.roadIdProfile?.full_name, 'Maya Legal Restored');
	assert.equal(afterAccountOnly.roadIdProfile?.phone, '');

	// Direct raw safety object calls (without validateSafetyPayload wrapper) also apply column-scoped writes
	const afterRawPartial = await saveUnifiedRiderSafety(db, 'user-safety-1', {
		safety: { blood_type: 'AB-' }
	});
	assert.equal(afterRawPartial.roadIdProfile?.full_name, 'Maya Legal Restored');
	assert.equal(afterRawPartial.roadIdProfile?.phone, '');
	assert.equal(afterRawPartial.roadIdProfile?.blood_type, 'AB-');
});

test('reconcileRiderSafetyData masks @-containing full_name strings and honors intentional blank overrides on public scans', async () => {
	const bothEmails = reconcileRiderSafetyData({
		profileRow: { full_name: 'rider@example.com', phone: '+14805550101' },
		roadIdRow: { full_name: 'rider+tag@3fp.org', phone: '' },
		preferRoadIdIdentity: true
	});
	assert.equal(bothEmails.full_name, '');
	assert.equal(bothEmails.phone, '');

	const profileEmailRoadName = reconcileRiderSafetyData({
		profileRow: { full_name: 'rider@example.com', phone: '+14805550101' },
		roadIdRow: { full_name: 'Taylor Rider', phone: '+14805550102' },
		preferRoadIdIdentity: false
	});
	assert.equal(profileEmailRoadName.full_name, 'Taylor Rider');

	// Intentional blank overrides ("") on road_id_profiles must not leak profile name/phone on public scans
	const intentionalBlankPublic = reconcileRiderSafetyData({
		profileRow: { full_name: 'Maya Private', phone: '+14805550101' },
		roadIdRow: { full_name: '', phone: '', blood_type: 'O+', allergies: '', medication: '' },
		preferRoadIdIdentity: true
	});
	assert.equal(intentionalBlankPublic.full_name, '');
	assert.equal(intentionalBlankPublic.phone, '');

	// Unset (null) fields on road_id_profiles still fall back to non-email profile name/phone
	const unsetRoadPublic = reconcileRiderSafetyData({
		profileRow: { full_name: 'Maya Public', phone: '+14805550101' },
		roadIdRow: { full_name: null, phone: null, blood_type: 'O+', allergies: '', medication: '' },
		preferRoadIdIdentity: true
	});
	assert.equal(unsetRoadPublic.full_name, 'Maya Public');
	assert.equal(unsetRoadPublic.phone, '+14805550101');

	// reconcileAfterBraceletClaim scrubs @-containing email names while preserving custom overrides
	const claimEmailDb = createMockSupabase({
		profiles: [
			{ id: 1, user_id: 'user-email-claim', full_name: 'rider@example.com', phone: '+14805550101' },
			{ id: 2, user_id: 'user-named-claim', full_name: 'Maya Nickname', phone: '+14805550102' }
		],
		road_id_profiles: [
			{
				user_id: 'user-email-claim',
				full_name: 'rider+tag@3fp.org',
				phone: '+14805559999',
				blood_type: 'A+',
				allergies: 'Bees',
				medication: ''
			},
			{
				user_id: 'user-named-claim',
				full_name: 'maya@3fp.org',
				phone: '+14805558888',
				blood_type: 'O-',
				allergies: '',
				medication: ''
			}
		]
	});
	await reconcileAfterBraceletClaim(claimEmailDb, 'user-email-claim');
	assert.equal(claimEmailDb.state.road_id_profiles[0].full_name, '');
	assert.equal(claimEmailDb.state.road_id_profiles[0].phone, '+14805559999');

	await reconcileAfterBraceletClaim(claimEmailDb, 'user-named-claim');
	assert.equal(claimEmailDb.state.road_id_profiles[1].full_name, 'Maya Nickname');
	assert.equal(claimEmailDb.state.road_id_profiles[1].phone, '+14805558888');
});

test('validateDialablePhoneInput and /api/v1 Road ID & contact endpoints return HTTP 400 for non-dialable phones before Supabase writes', async () => {
	assert.deepEqual(validateDialablePhoneInput('', { allowEmpty: true }), { ok: true, value: '' });
	assert.equal(validateDialablePhoneInput('', { allowEmpty: false }).ok, false);
	assert.equal(validateDialablePhoneInput('123-45', { allowEmpty: true }).ok, false);
	assert.equal(validateDialablePhoneInput('ext only', { allowEmpty: false }).ok, false);
	assert.equal(validateDialablePhoneInput('x'.repeat(65), { allowEmpty: false }).ok, false);
	assert.deepEqual(validateDialablePhoneInput('(480) 555-0199', { allowEmpty: false }), {
		ok: true,
		value: '+14805550199'
	});
	assert.deepEqual(validateDialablePhoneInput('555-0199', { allowEmpty: false }), {
		ok: true,
		value: '555-0199'
	});

	/** @type {{ currentDb: ReturnType<typeof createMockSupabase>, session: any }} */
	const routeCtx = {
		session: {
			accessToken: 'tok-v1',
			user: { id: 'user-v1', email: 'maya@3fp.org', user_metadata: {} }
		},
		currentDb: createMockSupabase({
			profiles: [
				{
					id: 1,
					user_id: 'user-v1',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					emergency_contact_name: 'Alex Chen',
					emergency_contact_phone: '+14805550199',
					metadata: {}
				},
				{
					id: 2,
					user_id: 'user-other',
					full_name: 'Other Rider',
					phone: '+16025550122',
					emergency_contact_name: 'Other Contact',
					emergency_contact_phone: '+16025550188',
					metadata: {}
				}
			],
			road_id_profiles: [
				{
					user_id: 'user-v1',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					blood_type: 'O+',
					allergies: '',
					medication: ''
				},
				{
					user_id: 'user-other',
					full_name: 'Other Rider',
					phone: '+16025550122',
					blood_type: 'B+',
					allergies: 'Latex',
					medication: ''
				}
			],
			emergency_contacts: [
				{
					id: 9,
					profile_id: 'user-v1',
					contact_name: 'Alex Chen',
					contact_phone: '+14805550199',
					contact_relationship: 'Partner'
				},
				{
					id: 99,
					profile_id: 'user-other',
					contact_name: 'Other Contact',
					contact_phone: '+16025550188',
					contact_relationship: 'Spouse'
				}
			]
		})
	};
	/** @type {any} */ (globalThis).__roadIdRouteTestCtx = routeCtx;

	/** @type {any} */ (nodeModule).registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.startsWith('virtual:roadid-test-')) {
				return { url: specifier, shortCircuit: true };
			}
			if (specifier === '$app/env/private' || specifier === '$app/env/public') {
				return {
					shortCircuit: true,
					url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
				};
			}
			if (
				context.parentURL?.includes('/src/routes/api/v1/') &&
				specifier === '#lib/server/session'
			) {
				return { url: 'virtual:roadid-test-session', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/api/v1/') &&
				specifier === '#lib/server/supabaseClient'
			) {
				return { url: 'virtual:roadid-test-supabase', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/api/profile/') &&
				specifier === '#lib/server/activities'
			) {
				return { url: 'virtual:roadid-test-profile-activities', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/api/profile/') &&
				specifier === '#lib/server/sms'
			) {
				return { url: 'virtual:roadid-test-profile-sms', shortCircuit: true };
			}
			if (
				(context.parentURL?.includes('/src/routes/api/profile/') ||
					context.parentURL?.includes('/src/lib/server/profileSave.js')) &&
				specifier === '#lib/server/geocoding'
			) {
				return { url: 'virtual:roadid-test-profile-geocoding', shortCircuit: true };
			}
			if (specifier.startsWith('#lib/') && !/\.[a-z0-9]+$/i.test(specifier)) {
				return nextResolve(`${specifier}.js`, context);
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url === 'virtual:roadid-test-session') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export async function resolveVerifiedSession() {
						return globalThis.__roadIdRouteTestCtx.session;
					}`
				};
			}
			if (url === 'virtual:roadid-test-supabase') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export function createRequestSupabaseClient() {
						return globalThis.__roadIdRouteTestCtx.currentDb;
					}
					export function createServiceSupabaseClient() {
						return globalThis.__roadIdRouteTestCtx.currentDb;
					}`
				};
			}
			if (url === 'virtual:roadid-test-profile-activities') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export async function getActivityClient() {
						return {
							user: globalThis.__roadIdRouteTestCtx.session.user,
							supabase: globalThis.__roadIdRouteTestCtx.currentDb
						};
					}`
				};
			}
			if (url === 'virtual:roadid-test-profile-sms') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export function getSmsServiceClient() { return globalThis.__roadIdRouteTestCtx.currentDb; }
					export async function hasSmsInboxAccess() { return false; }`
				};
			}
			if (url === 'virtual:roadid-test-profile-geocoding') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export async function searchGeocode() { return []; }`
				};
			}
			return nextLoad(url, context);
		}
	});

	const roadIdProfileRoute = await import(
		new URL('../../routes/api/v1/road-id-profile/+server.js?test=1', import.meta.url).href
	);
	const contactsRoute = await import(
		new URL('../../routes/api/v1/emergency-contacts/+server.js?test=1', import.meta.url).href
	);
	const contactByIdRoute = await import(
		new URL('../../routes/api/v1/emergency-contacts/[id]/+server.js?test=1', import.meta.url).href
	);
	const apiProfileRoute = await import(
		new URL('../../routes/api/profile/+server.js?test=1', import.meta.url).href
	);

	routeCtx.currentDb.operations.length = 0;

	// 1. Non-dialable phone on PUT /api/v1/road-id-profile returns 400 before touching Supabase
	const badProfilePhoneRes = await roadIdProfileRoute.PUT({
		request: new Request('https://3fp.org/api/v1/road-id-profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ full_name: 'Maya Chen', phone: '123-45' })
		}),
		cookies: {}
	});
	assert.equal(badProfilePhoneRes.status, 400);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// Cross-user user_id on PUT /api/v1/road-id-profile returns 403 before touching Supabase
	const crossUserRoadProfileRes = await roadIdProfileRoute.PUT({
		request: new Request('https://3fp.org/api/v1/road-id-profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ user_id: 'user-other', full_name: 'Intruder' })
		}),
		cookies: {}
	});
	assert.equal(crossUserRoadProfileRes.status, 403);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// Clearing phone ("") and masking email full_name on PUT /api/v1/road-id-profile stores ""
	const clearProfilePhoneRes = await roadIdProfileRoute.PUT({
		request: new Request('https://3fp.org/api/v1/road-id-profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ full_name: 'maya@3fp.org', phone: '' })
		}),
		cookies: {}
	});
	assert.equal(clearProfilePhoneRes.status, 200);
	const clearedBody = await clearProfilePhoneRes.json();
	assert.equal(clearedBody.profile?.phone, '');
	assert.equal(clearedBody.profile?.full_name, '');

	// 2. Non-dialable phone or blank contact_name on POST /api/v1/emergency-contacts returns 400 before touching Supabase
	routeCtx.currentDb.operations.length = 0;
	for (const badPhone of ['12345', 'call-me', '']) {
		const badCreateRes = await contactsRoute.POST({
			request: new Request('https://3fp.org/api/v1/emergency-contacts', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ contact_name: 'Sam', contact_phone: badPhone })
			}),
			cookies: {}
		});
		assert.equal(badCreateRes.status, 400);
		assert.equal(routeCtx.currentDb.operations.length, 0);
	}
	const blankNameCreateRes = await contactsRoute.POST({
		request: new Request('https://3fp.org/api/v1/emergency-contacts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ contact_name: '   ', contact_phone: '(480) 555-0144' })
		}),
		cookies: {}
	});
	assert.equal(blankNameCreateRes.status, 400);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// Cross-user profile_id on POST /api/v1/emergency-contacts returns 403 before touching Supabase
	const crossUserContactCreateRes = await contactsRoute.POST({
		request: new Request('https://3fp.org/api/v1/emergency-contacts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				profile_id: 'user-other',
				contact_name: 'Intruder',
				contact_phone: '(480) 555-0144'
			})
		}),
		cookies: {}
	});
	assert.equal(crossUserContactCreateRes.status, 403);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// 3. Non-dialable phone or blank name on PUT & PATCH /api/v1/emergency-contacts/[id] returns 400 before touching Supabase
	for (const badPhone of ['999', 'none', '']) {
		const badUpdateRes = await contactByIdRoute.PUT({
			request: new Request('https://3fp.org/api/v1/emergency-contacts/9', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ contact_name: 'Alex Chen', contact_phone: badPhone })
			}),
			cookies: {},
			params: { id: '9' }
		});
		assert.equal(badUpdateRes.status, 400);
		assert.equal(routeCtx.currentDb.operations.length, 0);
	}
	const badPatchNameRes = await contactByIdRoute.PATCH({
		request: new Request('https://3fp.org/api/v1/emergency-contacts/9', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ contact_name: '   ', contact_phone: '(480) 555-0144' })
		}),
		cookies: {},
		params: { id: '9' }
	});
	assert.equal(badPatchNameRes.status, 400);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// Cross-user PUT, PATCH, and DELETE on another user's contact (#99) are denied (403 / 404) without mutating row #99
	const crossUserPutBodyRes = await contactByIdRoute.PUT({
		request: new Request('https://3fp.org/api/v1/emergency-contacts/99', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				profile_id: 'user-other',
				contact_name: 'Hacked',
				contact_phone: '(480) 555-0144'
			})
		}),
		cookies: {},
		params: { id: '99' }
	});
	assert.equal(crossUserPutBodyRes.status, 403);

	const crossUserPutIdRes = await contactByIdRoute.PUT({
		request: new Request('https://3fp.org/api/v1/emergency-contacts/99', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ contact_name: 'Hacked', contact_phone: '(480) 555-0144' })
		}),
		cookies: {},
		params: { id: '99' }
	});
	assert.equal(crossUserPutIdRes.status, 404);

	const crossUserDeleteRes = await contactByIdRoute.DELETE({
		cookies: {},
		params: { id: '99' }
	});
	assert.equal(crossUserDeleteRes.status, 404);
	const otherContactAfter = routeCtx.currentDb.state.emergency_contacts.find((c) => c.id === 99);
	assert.equal(otherContactAfter?.contact_name, 'Other Contact');

	// Deleting own sole contact (#9) clears profiles.emergency_contact_* so fallback cannot resurrect it
	const ownDeleteRes = await contactByIdRoute.DELETE({
		cookies: {},
		params: { id: '9' }
	});
	assert.equal(ownDeleteRes.status, 200);
	const ownProfileAfterDelete = routeCtx.currentDb.state.profiles.find(
		(p) => p.user_id === 'user-v1'
	);
	assert.equal(ownProfileAfterDelete?.emergency_contact_name, null);
	assert.equal(ownProfileAfterDelete?.emergency_contact_phone, null);

	// Valid phone on POST /api/v1/emergency-contacts normalizes and writes
	const validCreateRes = await contactsRoute.POST({
		request: new Request('https://3fp.org/api/v1/emergency-contacts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				contact_name: 'Sam Chen',
				contact_phone: '(480) 555-0144',
				contact_relationship: 'Sibling'
			})
		}),
		cookies: {}
	});
	assert.equal(validCreateRes.status, 200);
	const createdPayload = await validCreateRes.json();
	assert.equal(createdPayload.contact?.contact_phone, '+14805550144');

	// 4. /api/profile PUT & PATCH enforce cross-user 403 denials, PATCH phone validation, and email masking
	routeCtx.currentDb.operations.length = 0;
	const crossUserApiProfilePut = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ user_id: 'user-other', full_name: 'Intruder' })
		}),
		cookies: {},
		fetch
	});
	assert.equal(crossUserApiProfilePut.status, 403);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	const crossUserApiProfilePatch = await apiProfileRoute.PATCH({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ user_id: 'user-other', emergency_contact_name: 'Intruder' })
		}),
		cookies: {}
	});
	assert.equal(crossUserApiProfilePatch.status, 403);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	const invalidPatchPhoneRes = await apiProfileRoute.PATCH({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ emergency_contact_name: 'Sam', emergency_contact_phone: '123' })
		}),
		cookies: {}
	});
	assert.equal(invalidPatchPhoneRes.status, 400);
	assert.equal(routeCtx.currentDb.operations.length, 0);

	// Unauthenticated calls return 401
	routeCtx.session = { accessToken: null, user: null };
	assert.equal((await roadIdProfileRoute.GET({ cookies: {} })).status, 401);
	assert.equal((await apiProfileRoute.GET({ cookies: {} })).status, 401);

	// 5. Claim-to-public-scan regressions: saved blank Road ID overrides ("") remain "" through
	//    both /api/v1/code/[code]/claim and /api/v1/road-id-profile/codes when the account has
	//    nonempty identity fields, and GET /api/v1/code/[code] projects "" without leaking account identity.
	const codeClaimRoute = await import(
		new URL('../../routes/api/v1/code/[code]/claim/+server.js?test=1', import.meta.url).href
	);
	const roadIdCodesRoute = await import(
		new URL('../../routes/api/v1/road-id-profile/codes/+server.js?test=1', import.meta.url).href
	);
	const publicScanRoute = await import(
		new URL('../../routes/api/v1/code/[code]/+server.js?test=1', import.meta.url).href
	);

	const claimScanDb = createMockSupabase(
		{
			profiles: [
				{
					id: 1,
					user_id: 'user-blank-claim',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					email: 'maya@3fp.org',
					emergency_contact_name: 'Jordan Chen',
					emergency_contact_phone: '+14805550199',
					metadata: {}
				},
				{
					id: 2,
					user_id: 'user-partial-blank-claim',
					full_name: 'Alex Diaz',
					phone: '+16025550177',
					email: 'alex@3fp.org',
					emergency_contact_name: 'Sam Diaz',
					emergency_contact_phone: '+16025550188',
					metadata: {}
				}
			],
			road_id_profiles: [
				{
					user_id: 'user-partial-blank-claim',
					full_name: '',
					phone: null,
					blood_type: 'B-',
					allergies: 'Sulfa',
					medication: ''
				}
			],
			emergency_contacts: [],
			qr_codes: [
				{ code: 'BLANKSCAN1', profile_id: null, created_at: '2026-11-30T00:00:00Z' },
				{ code: 'BLANKSCAN2', profile_id: null, created_at: '2026-11-30T00:01:00Z' },
				{ code: 'PARTBLANK1', profile_id: null, created_at: '2026-11-30T00:02:00Z' }
			]
		},
		{ enableClaimRpc: true }
	);
	routeCtx.currentDb = claimScanDb;
	routeCtx.session = {
		accessToken: 'tok-blank-claim',
		user: {
			id: 'user-blank-claim',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		}
	};

	// Save intentional blank overrides ("") via PUT /api/profile while keeping nonempty account identity
	const saveBlankOverridesRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Maya Chen',
				phone: '(480) 555-0101',
				safety: {
					full_name: '',
					phone: '',
					blood_type: 'O+',
					allergies: 'Penicillin',
					medication: 'Eliquis',
					emergency_contacts: [
						{
							contact_name: 'Jordan Chen',
							contact_phone: '(480) 555-0199',
							contact_relationship: 'Spouse'
						}
					]
				}
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(saveBlankOverridesRes.status, 200);
	assert.equal(claimScanDb.state.profiles[0].full_name, 'Maya Chen');
	assert.equal(claimScanDb.state.profiles[0].phone, '+14805550101');
	assert.equal(claimScanDb.state.road_id_profiles[1].full_name, '');
	assert.equal(claimScanDb.state.road_id_profiles[1].phone, '');

	// 5a. Claim BLANKSCAN1 via POST /api/v1/code/[code]/claim, then scan anonymously via GET /api/v1/code/[code]
	const directClaimRes = await codeClaimRoute.POST({
		params: { code: 'BLANKSCAN1' },
		cookies: {},
		getClientAddress: () => '203.0.113.50',
		request: new Request('https://3fp.org/api/v1/code/BLANKSCAN1/claim', { method: 'POST' })
	});
	assert.equal(directClaimRes.status, 200);

	routeCtx.session = { accessToken: null, user: null };
	const scanAfterDirectClaim = await publicScanRoute.GET({
		params: { code: 'BLANKSCAN1' },
		cookies: {},
		getClientAddress: () => '203.0.113.51',
		request: new Request('https://3fp.org/api/v1/code/BLANKSCAN1')
	});
	assert.equal(scanAfterDirectClaim.status, 200);
	const scanDirectPayload = await scanAfterDirectClaim.json();
	assert.equal(scanDirectPayload.code, 'BLANKSCAN1');
	assert.equal(scanDirectPayload.profile?.claimed, true);
	assert.equal(scanDirectPayload.profile?.is_owner, false);
	assert.equal(scanDirectPayload.profile?.full_name, '');
	assert.equal(scanDirectPayload.profile?.phone, '');
	assert.equal(scanDirectPayload.profile?.blood_type, 'O+');
	assert.equal(scanDirectPayload.profile?.allergies, 'Penicillin');
	assert.equal(scanDirectPayload.profile?.medication, 'Eliquis');
	assert.equal(scanDirectPayload.profile?.emergency_contacts?.length, 1);
	assert.equal(scanDirectPayload.profile?.emergency_contacts?.[0]?.contact_name, 'Jordan Chen');

	// 5b. Claim BLANKSCAN2 via POST /api/v1/road-id-profile/codes, then scan anonymously via GET /api/v1/code/[code]
	routeCtx.session = {
		accessToken: 'tok-blank-claim',
		user: {
			id: 'user-blank-claim',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		}
	};
	const codesClaimRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.52',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'BLANKSCAN2' })
		})
	});
	assert.equal(codesClaimRes.status, 200);
	const codesClaimBody = await codesClaimRes.json();
	assert.equal(codesClaimBody.profile?.full_name, '');
	assert.equal(codesClaimBody.profile?.phone, '');

	routeCtx.session = { accessToken: null, user: null };
	const scanAfterCodesClaim = await publicScanRoute.GET({
		params: { code: 'BLANKSCAN2' },
		cookies: {},
		getClientAddress: () => '203.0.113.53',
		request: new Request('https://3fp.org/api/v1/code/BLANKSCAN2')
	});
	assert.equal(scanAfterCodesClaim.status, 200);
	const scanCodesPayload = await scanAfterCodesClaim.json();
	assert.equal(scanCodesPayload.profile?.claimed, true);
	assert.equal(scanCodesPayload.profile?.is_owner, false);
	assert.equal(scanCodesPayload.profile?.full_name, '');
	assert.equal(scanCodesPayload.profile?.phone, '');
	assert.equal(scanCodesPayload.profile?.blood_type, 'O+');
	assert.equal(claimScanDb.state.profiles[0].full_name, 'Maya Chen');
	assert.equal(claimScanDb.state.profiles[0].phone, '+14805550101');

	// 5c. Partial blank overrides in both directions:
	//     - (full_name: '', phone: null) keeps blank full_name while inheriting unset phone
	//     - (full_name: null, phone: '') inherits unset full_name while keeping blank phone
	routeCtx.session = {
		accessToken: 'tok-partial-blank',
		user: {
			id: 'user-partial-blank-claim',
			email: 'alex@3fp.org',
			user_metadata: { full_name: 'Alex Diaz' }
		}
	};
	claimScanDb.operations.length = 0;
	const partialClaimRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.54',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'PARTBLANK1' })
		})
	});
	assert.equal(partialClaimRes.status, 200);
	assert.equal(
		claimScanDb.operations.some((op) => op.table === 'road_id_profiles' && op.action === 'update'),
		false
	);

	routeCtx.session = { accessToken: null, user: null };
	const scanPartialPayload = await (
		await publicScanRoute.GET({
			params: { code: 'PARTBLANK1' },
			cookies: {},
			getClientAddress: () => '203.0.113.55',
			request: new Request('https://3fp.org/api/v1/code/PARTBLANK1')
		})
	).json();
	assert.equal(scanPartialPayload.profile?.full_name, '');
	assert.equal(scanPartialPayload.profile?.phone, '+16025550177');
	assert.equal(scanPartialPayload.profile?.emergency_contacts?.[0]?.contact_name, 'Sam Diaz');

	const roadIdUnlinkRoute = await import(
		new URL('../../routes/api/v1/road-id-profile/codes/[code]/+server.js?test=1', import.meta.url)
			.href
	);

	// Reverse partial blank override: (full_name: null, phone: '') inherits full_name and keeps blank phone
	claimScanDb.state.profiles.push({
		id: 3,
		user_id: 'user-partial-blank-phone',
		full_name: 'Taylor Rivera',
		phone: '+16025550166',
		email: 'taylor@3fp.org',
		emergency_contact_name: 'Morgan Rivera',
		emergency_contact_phone: '+16025550167',
		metadata: {}
	});
	claimScanDb.state.road_id_profiles.push({
		user_id: 'user-partial-blank-phone',
		full_name: null,
		phone: '',
		blood_type: 'A+',
		allergies: 'Latex',
		medication: 'Aspirin'
	});
	claimScanDb.state.qr_codes.push(
		{ code: 'PARTPHONE1', profile_id: null, created_at: '2026-11-30T00:03:00Z' },
		{ code: 'INTRPT0001', profile_id: null, created_at: '2026-11-30T00:04:00Z' },
		{ code: 'CONCUR0001', profile_id: null, created_at: '2026-11-30T00:05:00Z' },
		{ code: 'UNCLAIMED1', profile_id: null, created_at: '2026-11-30T00:06:00Z' }
	);

	routeCtx.session = {
		accessToken: 'tok-partial-phone',
		user: {
			id: 'user-partial-blank-phone',
			email: 'taylor@3fp.org',
			user_metadata: { full_name: 'Taylor Rivera' }
		}
	};
	const reversePartialClaimRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.56',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'PARTPHONE1' })
		})
	});
	assert.equal(reversePartialClaimRes.status, 200);
	routeCtx.session = { accessToken: null, user: null };
	const reversePartialScan = await (
		await publicScanRoute.GET({
			params: { code: 'PARTPHONE1' },
			cookies: {},
			getClientAddress: () => '203.0.113.57',
			request: new Request('https://3fp.org/api/v1/code/PARTPHONE1')
		})
	).json();
	assert.equal(reversePartialScan.profile?.full_name, 'Taylor Rivera');
	assert.equal(reversePartialScan.profile?.phone, '');
	assert.equal(reversePartialScan.profile?.is_owner, false);
	assert.equal('user_id' in (reversePartialScan.profile ?? {}), false);

	// 5d. Interruption immediately after claim_road_id_code RPC (e.g. post-claim bundle/reconcile failure)
	//     never exposes inherited account identity on public scans because blanks are preserved atomically in RPC.
	if (typeof claimScanDb.rpc !== 'function') {
		throw new Error('Expected claimScanDb.rpc to be defined');
	}
	const baseRpc = claimScanDb.rpc.bind(claimScanDb);
	const baseFrom = claimScanDb.from.bind(claimScanDb);
	let rpcFinished = false;
	const interruptedAfterRpcDb = {
		state: claimScanDb.state,
		operations: claimScanDb.operations,
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			const out = await baseRpc(fn, args);
			rpcFinished = true;
			return out;
		},
		from(/** @type {string} */ table) {
			if (rpcFinished && table === 'road_id_profiles') {
				throw new Error('Simulated connection interruption after claim RPC');
			}
			return baseFrom(table);
		}
	};
	routeCtx.currentDb = interruptedAfterRpcDb;
	routeCtx.session = {
		accessToken: 'tok-blank-claim',
		user: {
			id: 'user-blank-claim',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		}
	};
	await assert.rejects(() =>
		roadIdCodesRoute.POST({
			cookies: {},
			getClientAddress: () => '203.0.113.58',
			request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ code: 'INTRPT0001' })
			})
		})
	);

	// Restore normal DB client and verify anonymous public scan on INTRPT0001 still projects blank overrides ("")
	routeCtx.currentDb = claimScanDb;
	routeCtx.session = { accessToken: null, user: null };
	const scanAfterInterruption = await (
		await publicScanRoute.GET({
			params: { code: 'INTRPT0001' },
			cookies: {},
			getClientAddress: () => '203.0.113.59',
			request: new Request('https://3fp.org/api/v1/code/INTRPT0001')
		})
	).json();
	assert.equal(scanAfterInterruption.profile?.claimed, true);
	assert.equal(scanAfterInterruption.profile?.full_name, '');
	assert.equal(scanAfterInterruption.profile?.phone, '');

	// 5e. Concurrent edit landing right after claim_road_id_code commits is NOT overwritten back to ""
	const concurrentEditDb = {
		state: claimScanDb.state,
		operations: claimScanDb.operations,
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			const out = await baseRpc(fn, args);
			// Simulate concurrent PUT /api/v1/road-id-profile updating responder identity right after RPC
			const row = claimScanDb.state.road_id_profiles.find(
				(rp) => rp.user_id === 'user-blank-claim'
			);
			if (row) {
				row.full_name = 'Maya Concurrent';
				row.phone = '+14805557777';
			}
			return out;
		},
		from: baseFrom
	};
	routeCtx.currentDb = concurrentEditDb;
	routeCtx.session = {
		accessToken: 'tok-blank-claim',
		user: {
			id: 'user-blank-claim',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		}
	};
	const concurrentClaimRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.60',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'CONCUR0001' })
		})
	});
	assert.equal(concurrentClaimRes.status, 200);
	const concurrentClaimBody = await concurrentClaimRes.json();
	assert.equal(concurrentClaimBody.profile?.full_name, 'Maya Concurrent');
	assert.equal(concurrentClaimBody.profile?.phone, '+14805557777');

	routeCtx.currentDb = claimScanDb;
	routeCtx.session = { accessToken: null, user: null };
	const scanAfterConcurrentEdit = await (
		await publicScanRoute.GET({
			params: { code: 'CONCUR0001' },
			cookies: {},
			getClientAddress: () => '203.0.113.61',
			request: new Request('https://3fp.org/api/v1/code/CONCUR0001')
		})
	).json();
	assert.equal(scanAfterConcurrentEdit.profile?.full_name, 'Maya Concurrent');
	assert.equal(scanAfterConcurrentEdit.profile?.phone, '+14805557777');

	// 5f. Cross-user denials on bracelet claim & unlink routes + public projection ownership/unclaimed checks
	routeCtx.session = {
		accessToken: 'tok-intruder',
		user: {
			id: 'user-intruder',
			email: 'intruder@3fp.org',
			user_metadata: { full_name: 'Intruder' }
		}
	};
	claimScanDb.operations.length = 0;

	// Foreign user_id / profile_id / claimant_user_id on POST /api/v1/road-id-profile/codes -> 403 without DB writes
	const foreignCodesClaimRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.62',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'UNCLAIMED1', user_id: 'user-blank-claim' })
		})
	});
	assert.equal(foreignCodesClaimRes.status, 403);
	assert.equal(claimScanDb.operations.length, 0);

	// Foreign user_id on POST /api/v1/code/[code]/claim -> 403 without DB writes
	const foreignDirectClaimRes = await codeClaimRoute.POST({
		params: { code: 'UNCLAIMED1' },
		url: new URL('https://3fp.org/api/v1/code/UNCLAIMED1/claim'),
		cookies: {},
		getClientAddress: () => '203.0.113.63',
		request: new Request('https://3fp.org/api/v1/code/UNCLAIMED1/claim', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ profile_id: 'user-blank-claim' })
		})
	});
	assert.equal(foreignDirectClaimRes.status, 403);
	assert.equal(claimScanDb.operations.length, 0);

	// Foreign owner_user_id query param on DELETE /api/v1/road-id-profile/codes/[code] -> 403 without DB writes
	const foreignUnlinkQueryRes = await roadIdUnlinkRoute.DELETE({
		params: { code: 'BLANKSCAN1' },
		url: new URL(
			'https://3fp.org/api/v1/road-id-profile/codes/BLANKSCAN1?owner_user_id=user-blank-claim'
		),
		cookies: {},
		getClientAddress: () => '203.0.113.64',
		request: new Request(
			'https://3fp.org/api/v1/road-id-profile/codes/BLANKSCAN1?owner_user_id=user-blank-claim',
			{ method: 'DELETE' }
		)
	});
	assert.equal(foreignUnlinkQueryRes.status, 403);
	assert.equal(claimScanDb.operations.length, 0);

	// Claiming another rider's already-claimed bracelet returns 409 on both claim endpoints without mutating owner
	const crossClaimCodesRes = await roadIdCodesRoute.POST({
		cookies: {},
		getClientAddress: () => '203.0.113.65',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: 'BLANKSCAN1' })
		})
	});
	assert.equal(crossClaimCodesRes.status, 409);

	const crossClaimDirectRes = await codeClaimRoute.POST({
		params: { code: 'BLANKSCAN1' },
		cookies: {},
		getClientAddress: () => '203.0.113.66',
		request: new Request('https://3fp.org/api/v1/code/BLANKSCAN1/claim', { method: 'POST' })
	});
	assert.equal(crossClaimDirectRes.status, 409);
	assert.equal(
		claimScanDb.state.qr_codes.find((q) => q.code === 'BLANKSCAN1')?.profile_id,
		'user-blank-claim'
	);

	// Unlinking another rider's bracelet returns 404 without unlinking owner's bracelet
	const crossUnlinkRes = await roadIdUnlinkRoute.DELETE({
		params: { code: 'BLANKSCAN1' },
		url: new URL('https://3fp.org/api/v1/road-id-profile/codes/BLANKSCAN1'),
		cookies: {},
		getClientAddress: () => '203.0.113.69',
		request: new Request('https://3fp.org/api/v1/road-id-profile/codes/BLANKSCAN1', {
			method: 'DELETE'
		})
	});
	assert.equal(crossUnlinkRes.status, 404);
	assert.equal(
		claimScanDb.state.qr_codes.find((q) => q.code === 'BLANKSCAN1')?.profile_id,
		'user-blank-claim'
	);

	// Public projection for non-owner vs owner vs unclaimed code
	const nonOwnerScan = await (
		await publicScanRoute.GET({
			params: { code: 'BLANKSCAN1' },
			cookies: {},
			getClientAddress: () => '203.0.113.67',
			request: new Request('https://3fp.org/api/v1/code/BLANKSCAN1')
		})
	).json();
	assert.equal(nonOwnerScan.profile?.is_owner, false);
	assert.equal(nonOwnerScan.profile?.claimed, true);

	const unclaimedScan = await (
		await publicScanRoute.GET({
			params: { code: 'UNCLAIMED1' },
			cookies: {},
			getClientAddress: () => '203.0.113.68',
			request: new Request('https://3fp.org/api/v1/code/UNCLAIMED1')
		})
	).json();
	assert.equal(unclaimedScan.code, 'UNCLAIMED1');
	assert.equal(unclaimedScan.profile, null);

	// 5g. Route-level concurrency regressions on POST /api/v1/code/[code]/claim and
	//     POST /api/v1/road-id-profile/codes: concurrent clears (PUT /api/v1/road-id-profile -> "")
	//     landing before RPC, after RPC, or mid-reconciliation after a stale SELECT read must NEVER
	//     be overwritten by an unconditional identity upsert.
	const raceDb = createMockSupabase(
		{
			profiles: [
				{
					id: 10,
					user_id: 'user-claim-race',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					email: 'maya@3fp.org',
					emergency_contact_name: 'Jordan Chen',
					emergency_contact_phone: '+14805550199',
					metadata: {}
				}
			],
			road_id_profiles: [
				{
					user_id: 'user-claim-race',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					blood_type: 'O+',
					allergies: 'Penicillin',
					medication: 'asprin'
				}
			],
			emergency_contacts: [],
			qr_codes: [
				{ code: 'RACECLR01', profile_id: null, created_at: '2026-11-30T01:00:00Z' },
				{ code: 'RACECLR02', profile_id: null, created_at: '2026-11-30T01:01:00Z' },
				{ code: 'RACESTALE1', profile_id: null, created_at: '2026-11-30T01:02:00Z' },
				{ code: 'RACESTALE2', profile_id: null, created_at: '2026-11-30T01:03:00Z' },
				{ code: 'RACEMISS1', profile_id: null, created_at: '2026-11-30T01:04:00Z' },
				{ code: 'INTRPTCLM1', profile_id: null, created_at: '2026-11-30T01:05:00Z' }
			]
		},
		{ enableClaimRpc: true }
	);
	if (typeof raceDb.rpc !== 'function') {
		throw new Error('Expected raceDb.rpc to be defined');
	}
	const raceBaseRpc = raceDb.rpc.bind(raceDb);
	const raceBaseFrom = raceDb.from.bind(raceDb);
	const raceSession = {
		accessToken: 'tok-claim-race',
		user: {
			id: 'user-claim-race',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		}
	};

	const runConcurrentClearRoute = async () => {
		const prevDb = routeCtx.currentDb;
		const prevSession = routeCtx.session;
		routeCtx.currentDb = raceDb;
		routeCtx.session = raceSession;
		try {
			const clearRes = await roadIdProfileRoute.PUT({
				request: new Request('https://3fp.org/api/v1/road-id-profile', {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						full_name: '',
						phone: '',
						blood_type: 'O+',
						allergies: 'Penicillin',
						medication: 'Aspirin'
					})
				}),
				cookies: {}
			});
			assert.equal(clearRes.status, 200);
		} finally {
			routeCtx.currentDb = prevDb;
			routeCtx.session = prevSession;
		}
	};

	// Race 1: Concurrent PUT /api/v1/road-id-profile clear lands right before claim_road_id_code RPC
	// during POST /api/v1/code/RACECLR01/claim (when account initially had nonempty identity).
	routeCtx.currentDb = {
		state: raceDb.state,
		operations: raceDb.operations,
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			await runConcurrentClearRoute();
			return raceBaseRpc(fn, args);
		},
		from: raceBaseFrom
	};
	routeCtx.session = raceSession;
	raceDb.operations.length = 0;

	const raceClearBeforeRpcRes = await codeClaimRoute.POST({
		params: { code: 'RACECLR01' },
		cookies: {},
		getClientAddress: () => '203.0.113.70',
		request: new Request('https://3fp.org/api/v1/code/RACECLR01/claim', { method: 'POST' })
	});
	assert.equal(raceClearBeforeRpcRes.status, 200);
	assert.equal(raceDb.state.road_id_profiles[0].full_name, '');
	assert.equal(raceDb.state.road_id_profiles[0].phone, '');

	routeCtx.currentDb = raceDb;
	routeCtx.session = { accessToken: null, user: null };
	const scanRaceClear1 = await (
		await publicScanRoute.GET({
			params: { code: 'RACECLR01' },
			cookies: {},
			getClientAddress: () => '203.0.113.71',
			request: new Request('https://3fp.org/api/v1/code/RACECLR01')
		})
	).json();
	assert.equal(scanRaceClear1.profile?.claimed, true);
	assert.equal(scanRaceClear1.profile?.full_name, '');
	assert.equal(scanRaceClear1.profile?.phone, '');

	// Race 2: road_id_profiles starts unset (null), RPC seeds from profiles during
	// POST /api/v1/code/RACECLR02/claim, and concurrent clear lands right after RPC before reconciliation.
	raceDb.state.road_id_profiles[0].full_name = null;
	raceDb.state.road_id_profiles[0].phone = null;
	routeCtx.currentDb = {
		state: raceDb.state,
		operations: raceDb.operations,
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			const out = await raceBaseRpc(fn, args);
			await runConcurrentClearRoute();
			return out;
		},
		from: raceBaseFrom
	};
	routeCtx.session = raceSession;

	const raceClearAfterRpcRes = await codeClaimRoute.POST({
		params: { code: 'RACECLR02' },
		cookies: {},
		getClientAddress: () => '203.0.113.72',
		request: new Request('https://3fp.org/api/v1/code/RACECLR02/claim', { method: 'POST' })
	});
	assert.equal(raceClearAfterRpcRes.status, 200);
	assert.equal(raceDb.state.road_id_profiles[0].full_name, '');
	assert.equal(raceDb.state.road_id_profiles[0].phone, '');

	routeCtx.currentDb = raceDb;
	routeCtx.session = { accessToken: null, user: null };
	const scanRaceClear2 = await (
		await publicScanRoute.GET({
			params: { code: 'RACECLR02' },
			cookies: {},
			getClientAddress: () => '203.0.113.73',
			request: new Request('https://3fp.org/api/v1/code/RACECLR02')
		})
	).json();
	assert.equal(scanRaceClear2.profile?.full_name, '');
	assert.equal(scanRaceClear2.profile?.phone, '');

	// Race 3: Stale SELECT read inside post-claim reconciliation (on BOTH POST /api/v1/code/[code]/claim
	// and POST /api/v1/road-id-profile/codes) followed by a concurrent clear BEFORE reconciliation writes.
	// Atomic CAS predicates (.eq('full_name', staleEmail) and .is('phone', null)) must reject overwriting "".
	for (const [staleCode, viaClaimEndpoint] of /** @type {const} */ ([
		['RACESTALE1', true],
		['RACESTALE2', false]
	])) {
		let injectedConcurrentClear = false;
		let postRpcDone = false;
		let postRpcRoadIdReads = 0;
		const targetReadIndex = viaClaimEndpoint ? 1 : 2;
		const staleReadRaceDb = {
			state: raceDb.state,
			operations: raceDb.operations,
			async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
				const out = await raceBaseRpc(fn, args);
				postRpcDone = true;
				return out;
			},
			from(/** @type {string} */ table) {
				const builder = raceBaseFrom(table);
				if (table !== 'road_id_profiles') return builder;
				const origMaybeSingle = builder.maybeSingle.bind(builder);
				builder.maybeSingle = async () => {
					if (postRpcDone && !injectedConcurrentClear) {
						postRpcRoadIdReads += 1;
						if (postRpcRoadIdReads === targetReadIndex) {
							// Force unset/legacy state right as reconcileClaimSafetyProfile reads roadIdRow
							raceDb.state.road_id_profiles[0].full_name = 'legacy@3fp.org';
							raceDb.state.road_id_profiles[0].phone = null;
							raceDb.state.road_id_profiles[0].medication = 'asprin';
						}
					}
					const snap = await origMaybeSingle();
					if (
						postRpcDone &&
						!injectedConcurrentClear &&
						postRpcRoadIdReads === targetReadIndex &&
						snap.data?.full_name === 'legacy@3fp.org'
					) {
						injectedConcurrentClear = true;
						// Concurrent clear lands AFTER loadRiderSafetyState read stale roadIdRow
						// and BEFORE reconcileClaimSafetyProfile writes to road_id_profiles!
						await runConcurrentClearRoute();
					}
					return snap;
				};
				return builder;
			}
		};

		routeCtx.currentDb = staleReadRaceDb;
		routeCtx.session = raceSession;

		const staleRaceRes = viaClaimEndpoint
			? await codeClaimRoute.POST({
					params: { code: staleCode },
					cookies: {},
					getClientAddress: () => '203.0.113.74',
					request: new Request(`https://3fp.org/api/v1/code/${staleCode}/claim`, {
						method: 'POST'
					})
				})
			: await roadIdCodesRoute.POST({
					cookies: {},
					getClientAddress: () => '203.0.113.75',
					request: new Request('https://3fp.org/api/v1/road-id-profile/codes', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ code: staleCode })
					})
				});
		assert.equal(staleRaceRes.status, 200);
		assert.equal(injectedConcurrentClear, true);
		assert.equal(raceDb.state.road_id_profiles[0].full_name, '');
		assert.equal(raceDb.state.road_id_profiles[0].phone, '');

		routeCtx.currentDb = raceDb;
		routeCtx.session = { accessToken: null, user: null };
		const staleScan = await (
			await publicScanRoute.GET({
				params: { code: staleCode },
				cookies: {},
				getClientAddress: () => '203.0.113.76',
				request: new Request(`https://3fp.org/api/v1/code/${staleCode}`)
			})
		).json();
		assert.equal(staleScan.profile?.claimed, true);
		assert.equal(staleScan.profile?.full_name, '');
		assert.equal(staleScan.profile?.phone, '');
	}

	// Race 4: Non-RPC fallback on POST /api/v1/code/RACEMISS1/claim when roadIdRow === null during
	// pre-claim read and concurrent PUT /api/v1/road-id-profile inserts "" before ignoreDuplicates upsert.
	raceDb.state.road_id_profiles = [];
	let injectedMissingRowClear = false;
	const fallbackNoRpcRaceDb = {
		state: raceDb.state,
		operations: raceDb.operations,
		from(/** @type {string} */ table) {
			const builder = raceBaseFrom(table);
			if (table !== 'road_id_profiles') return builder;
			const origMaybeSingle = builder.maybeSingle.bind(builder);
			builder.maybeSingle = async () => {
				const snap = await origMaybeSingle();
				if (!injectedMissingRowClear && snap.data === null) {
					injectedMissingRowClear = true;
					await runConcurrentClearRoute();
				}
				return snap;
			};
			return builder;
		}
	};
	routeCtx.currentDb = /** @type {any} */ (fallbackNoRpcRaceDb);
	routeCtx.session = raceSession;

	const fallbackRaceRes = await codeClaimRoute.POST({
		params: { code: 'RACEMISS1' },
		cookies: {},
		getClientAddress: () => '203.0.113.77',
		request: new Request('https://3fp.org/api/v1/code/RACEMISS1/claim', { method: 'POST' })
	});
	assert.equal(fallbackRaceRes.status, 200);
	assert.equal(injectedMissingRowClear, true);
	assert.equal(raceDb.state.road_id_profiles[0]?.full_name, '');
	assert.equal(raceDb.state.road_id_profiles[0]?.phone, '');

	// Race 5: Post-RPC interruption on POST /api/v1/code/INTRPTCLM1/claim still succeeds (200)
	// and preserves blank overrides ("") on public scans.
	let directRpcDone = false;
	routeCtx.currentDb = {
		state: raceDb.state,
		operations: raceDb.operations,
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			const out = await raceBaseRpc(fn, args);
			directRpcDone = true;
			return out;
		},
		from(/** @type {string} */ table) {
			if (directRpcDone && table === 'road_id_profiles') {
				throw new Error('Simulated post-RPC connection drop on claim endpoint');
			}
			return raceBaseFrom(table);
		}
	};
	routeCtx.session = raceSession;

	const interruptedDirectClaimRes = await codeClaimRoute.POST({
		params: { code: 'INTRPTCLM1' },
		cookies: {},
		getClientAddress: () => '203.0.113.78',
		request: new Request('https://3fp.org/api/v1/code/INTRPTCLM1/claim', { method: 'POST' })
	});
	assert.equal(interruptedDirectClaimRes.status, 200);

	routeCtx.currentDb = raceDb;
	routeCtx.session = { accessToken: null, user: null };
	const interruptedDirectScan = await (
		await publicScanRoute.GET({
			params: { code: 'INTRPTCLM1' },
			cookies: {},
			getClientAddress: () => '203.0.113.79',
			request: new Request('https://3fp.org/api/v1/code/INTRPTCLM1')
		})
	).json();
	assert.equal(interruptedDirectScan.profile?.claimed, true);
	assert.equal(interruptedDirectScan.profile?.full_name, '');
	assert.equal(interruptedDirectScan.profile?.phone, '');

	// 5h. PUT-to-anonymous-scan regressions: PUT /api/profile omitting safety or omitting nested
	//     safety.full_name / safety.phone preserves full custom overrides, full blank/whitespace
	//     overrides, and partial custom/blank overrides on unauthenticated GET /api/v1/code/[code] scans.
	const putScanDb = createMockSupabase({
		profiles: [
			{
				id: 21,
				user_id: 'user-put-full-custom',
				full_name: 'Maya Nickname',
				phone: '+14805550101',
				email: 'maya@3fp.org',
				metadata: {}
			},
			{
				id: 22,
				user_id: 'user-put-full-blank',
				full_name: 'Jordan Nickname',
				phone: '+16025550102',
				email: 'jordan@3fp.org',
				metadata: {}
			},
			{
				id: 23,
				user_id: 'user-put-partial-name',
				full_name: 'Alex Nickname',
				phone: '+16025550103',
				email: 'alex@3fp.org',
				metadata: {}
			},
			{
				id: 24,
				user_id: 'user-put-partial-phone',
				full_name: 'Taylor Nickname',
				phone: '+16025550104',
				email: 'taylor@3fp.org',
				metadata: {}
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-put-full-custom',
				full_name: 'Maya Legal',
				phone: '+14805559999',
				blood_type: 'O+',
				allergies: 'Latex',
				medication: 'Aspirin'
			},
			{
				user_id: 'user-put-full-blank',
				full_name: '   ',
				phone: ' \t ',
				blood_type: 'A-',
				allergies: 'Penicillin',
				medication: 'Eliquis'
			},
			{
				user_id: 'user-put-partial-name',
				full_name: '   ',
				phone: null,
				blood_type: 'B+',
				allergies: 'Sulfa',
				medication: ''
			},
			{
				user_id: 'user-put-partial-phone',
				full_name: null,
				phone: '+14805558888',
				blood_type: 'AB-',
				allergies: '',
				medication: 'Insulin'
			}
		],
		emergency_contacts: [],
		qr_codes: [
			{ code: 'PUTCUSTM1', profile_id: 'user-put-full-custom', created_at: '2026-11-30T02:00:00Z' },
			{ code: 'PUTBLANK1', profile_id: 'user-put-full-blank', created_at: '2026-11-30T02:01:00Z' },
			{
				code: 'PUTPARTN1',
				profile_id: 'user-put-partial-name',
				created_at: '2026-11-30T02:02:00Z'
			},
			{
				code: 'PUTPARTP1',
				profile_id: 'user-put-partial-phone',
				created_at: '2026-11-30T02:03:00Z'
			}
		]
	});

	const scanAnonymously = async (/** @type {string} */ code, /** @type {string} */ ip) => {
		const prevSession = routeCtx.session;
		routeCtx.currentDb = putScanDb;
		routeCtx.session = { accessToken: null, user: null };
		try {
			const res = await publicScanRoute.GET({
				params: { code },
				cookies: {},
				getClientAddress: () => ip,
				request: new Request(`https://3fp.org/api/v1/code/${code}`)
			});
			assert.equal(res.status, 200);
			return await res.json();
		} finally {
			routeCtx.session = prevSession;
		}
	};

	// Full custom override: account-only PUT and medical-only PUT both preserve custom responder name/phone
	routeCtx.currentDb = putScanDb;
	routeCtx.session = {
		accessToken: 'tok-put-custom',
		user: { id: 'user-put-full-custom', email: 'maya@3fp.org', user_metadata: {} }
	};
	const putCustomAccountRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Maya Trail Alias',
				phone: '(480) 555-0199',
				bio: 'Gravel rider',
				safety: { blood_type: 'AB+' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(putCustomAccountRes.status, 200);
	const scanPutCustom = await scanAnonymously('PUTCUSTM1', '203.0.113.80');
	assert.equal(scanPutCustom.profile?.full_name, 'Maya Legal');
	assert.equal(scanPutCustom.profile?.phone, '+14805559999');
	assert.equal(scanPutCustom.profile?.blood_type, 'AB+');
	assert.equal(scanPutCustom.profile?.allergies, 'Latex');
	assert.equal(scanPutCustom.profile?.medication, 'Aspirin');

	// Full legacy whitespace/blank override: account-only PUT and contact/medical PUT keep "" on anonymous scan
	routeCtx.session = {
		accessToken: 'tok-put-blank',
		user: { id: 'user-put-full-blank', email: 'jordan@3fp.org', user_metadata: {} }
	};
	const putBlankAccountRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Jordan Updated',
				phone: '(602) 555-0199',
				safety: {
					allergies: 'Bees',
					emergency_contacts: [
						{
							contact_name: 'Casey',
							contact_phone: '(602) 555-0144',
							contact_relationship: 'Partner'
						}
					]
				}
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(putBlankAccountRes.status, 200);
	const putBlankBody = await putBlankAccountRes.json();
	assert.equal(putBlankBody.roadIdProfile?.full_name, '');
	assert.equal(putBlankBody.roadIdProfile?.phone, '');
	assert.equal(putBlankBody.roadIdProfile?.has_explicit_name, true);
	assert.equal(putBlankBody.roadIdProfile?.has_explicit_phone, true);

	const scanPutBlank = await scanAnonymously('PUTBLANK1', '203.0.113.81');
	assert.equal(scanPutBlank.profile?.full_name, '');
	assert.equal(scanPutBlank.profile?.phone, '');
	assert.equal(scanPutBlank.profile?.allergies, 'Bees');
	assert.equal(scanPutBlank.profile?.medication, 'Eliquis');
	assert.equal(scanPutBlank.profile?.emergency_contacts?.[0]?.contact_name, 'Casey');

	// Partial override A (whitespace-cleared name + unset null phone): PUT updating account phone
	// updates inherited responder phone while keeping responder full_name blank ("")
	routeCtx.session = {
		accessToken: 'tok-put-partial-name',
		user: { id: 'user-put-partial-name', email: 'alex@3fp.org', user_metadata: {} }
	};
	const putPartialNameRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Alex Updated Name',
				phone: '(602) 555-0177',
				safety: { medication: 'asprin' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(putPartialNameRes.status, 200);
	const scanPutPartialName = await scanAnonymously('PUTPARTN1', '203.0.113.82');
	assert.equal(scanPutPartialName.profile?.full_name, '');
	assert.equal(scanPutPartialName.profile?.phone, '+16025550177');
	assert.equal(scanPutPartialName.profile?.medication, 'Aspirin');

	// Partial override B (unset null name + custom phone) AND safety-only partial nested identity update:
	// 1) Updating account full_name (omitting safety.full_name and safety.phone) updates inherited name and keeps custom phone
	// 2) Updating safety.phone to "" (omitting top-level full_name and safety.full_name) preserves profiles.full_name for inheritance
	routeCtx.session = {
		accessToken: 'tok-put-partial-phone',
		user: { id: 'user-put-partial-phone', email: 'taylor@3fp.org', user_metadata: {} }
	};
	const putPartialPhoneRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Taylor Updated Name',
				phone: '(602) 555-0155'
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(putPartialPhoneRes.status, 200);
	const scanPutPartialPhone1 = await scanAnonymously('PUTPARTP1', '203.0.113.83');
	assert.equal(scanPutPartialPhone1.profile?.full_name, 'Taylor Updated Name');
	assert.equal(scanPutPartialPhone1.profile?.phone, '+14805558888');

	const putSafetyOnlyPhoneClear = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				safety: { phone: '   ' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(putSafetyOnlyPhoneClear.status, 200);
	const scanPutPartialPhone2 = await scanAnonymously('PUTPARTP1', '203.0.113.84');
	assert.equal(scanPutPartialPhone2.profile?.full_name, 'Taylor Updated Name');
	assert.equal(scanPutPartialPhone2.profile?.phone, '');

	// Fresh PUT -> anonymous scan for riders starting with no road_id_profiles row:
	// 1) Full whitespace clear ("   " / "\t") persists "" and stays "" across subsequent omitted-identity PUTs
	// 2) Partial override A (safety.full_name: "   ", safety.phone omitted) keeps full_name "" and phone null (inheriting profiles.phone)
	// 3) Partial override B (safety.phone: "   ", safety.full_name omitted) keeps full_name null (inheriting profiles.full_name) and phone ""
	putScanDb.state.profiles.push(
		{
			id: 25,
			user_id: 'user-put-fresh-ws',
			full_name: 'Riley Account',
			phone: '+14805550165',
			email: 'riley@3fp.org',
			metadata: {}
		},
		{
			id: 26,
			user_id: 'user-put-fresh-part-a',
			full_name: 'Quinn Account',
			phone: '+14805550166',
			email: 'quinn@3fp.org',
			metadata: {}
		},
		{
			id: 27,
			user_id: 'user-put-fresh-part-b',
			full_name: 'Morgan Account',
			phone: '+14805550167',
			email: 'morgan@3fp.org',
			metadata: {}
		}
	);
	putScanDb.state.qr_codes.push(
		{ code: 'PUTFRWS1', profile_id: 'user-put-fresh-ws', created_at: '2026-11-30T02:04:00Z' },
		{ code: 'PUTFRPA1', profile_id: 'user-put-fresh-part-a', created_at: '2026-11-30T02:05:00Z' },
		{ code: 'PUTFRPB1', profile_id: 'user-put-fresh-part-b', created_at: '2026-11-30T02:06:00Z' }
	);

	routeCtx.session = {
		accessToken: 'tok-put-fresh-ws',
		user: { id: 'user-put-fresh-ws', email: 'riley@3fp.org', user_metadata: {} }
	};
	const freshWsSaveRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Riley Account',
				phone: '(480) 555-0165',
				safety: { full_name: '   ', phone: '\t  ', blood_type: 'O+' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(freshWsSaveRes.status, 200);
	const freshWsFollowupRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Riley Renamed',
				phone: '(480) 555-0188',
				safety: { allergies: 'Peanuts' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(freshWsFollowupRes.status, 200);
	const scanFreshWs = await scanAnonymously('PUTFRWS1', '203.0.113.85');
	assert.equal(scanFreshWs.profile?.full_name, '');
	assert.equal(scanFreshWs.profile?.phone, '');
	assert.equal(scanFreshWs.profile?.blood_type, 'O+');
	assert.equal(scanFreshWs.profile?.allergies, 'Peanuts');

	routeCtx.session = {
		accessToken: 'tok-put-fresh-pa',
		user: { id: 'user-put-fresh-part-a', email: 'quinn@3fp.org', user_metadata: {} }
	};
	const freshPartARes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Quinn Account',
				phone: '(480) 555-0166',
				safety: { full_name: '   ', blood_type: 'B+' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(freshPartARes.status, 200);
	const scanFreshPartA = await scanAnonymously('PUTFRPA1', '203.0.113.86');
	assert.equal(scanFreshPartA.profile?.full_name, '');
	assert.equal(scanFreshPartA.profile?.phone, '+14805550166');
	assert.equal(scanFreshPartA.profile?.blood_type, 'B+');

	routeCtx.session = {
		accessToken: 'tok-put-fresh-pb',
		user: { id: 'user-put-fresh-part-b', email: 'morgan@3fp.org', user_metadata: {} }
	};
	const freshPartBRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				full_name: 'Morgan Account',
				phone: '(480) 555-0167',
				safety: { phone: '   ', blood_type: 'A-' }
			})
		}),
		cookies: {},
		fetch
	});
	assert.equal(freshPartBRes.status, 200);
	const scanFreshPartB = await scanAnonymously('PUTFRPB1', '203.0.113.87');
	assert.equal(scanFreshPartB.profile?.full_name, 'Morgan Account');
	assert.equal(scanFreshPartB.profile?.phone, '');
	assert.equal(scanFreshPartB.profile?.blood_type, 'A-');

	const invalidSafetyArrayRes = await apiProfileRoute.PUT({
		request: new Request('https://3fp.org/api/profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ safety: [] })
		}),
		cookies: {},
		fetch
	});
	assert.equal(invalidSafetyArrayRes.status, 400);
});
