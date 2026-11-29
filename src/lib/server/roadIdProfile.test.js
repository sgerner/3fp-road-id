import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { formatPhoneNumber } from '../utils/phone.js';
import {
	claimBraceletForUser,
	formatMedicationList,
	isValidRoadIdCode,
	reconcileRiderSafetyData,
	saveUnifiedRiderSafety,
	syncVolunteerContactToProfile,
	validateDialablePhoneInput,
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
			{ code: 'taken123', profile_id: 'other-user' }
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

	assert.equal(formatMedicationList('asprin,  Albuterol , '), 'Aspirin, Albuterol');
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
});

test('reconcileRiderSafetyData masks @-containing full_name strings in profile and Road ID rows', () => {
	const bothEmails = reconcileRiderSafetyData({
		profileRow: { full_name: 'rider@example.com', phone: '+14805550101' },
		roadIdRow: { full_name: 'rider+tag@3fp.org', phone: '' },
		preferRoadIdIdentity: true
	});
	assert.equal(bothEmails.full_name, '');

	const profileEmailRoadName = reconcileRiderSafetyData({
		profileRow: { full_name: 'rider@example.com', phone: '+14805550101' },
		roadIdRow: { full_name: 'Taylor Rider', phone: '+14805550102' },
		preferRoadIdIdentity: false
	});
	assert.equal(profileEmailRoadName.full_name, 'Taylor Rider');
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

	/** @type {{ currentDb: ReturnType<typeof createMockSupabase> }} */
	const routeCtx = {
		currentDb: createMockSupabase({
			road_id_profiles: [
				{
					user_id: 'user-v1',
					full_name: 'Maya Chen',
					phone: '+14805550101',
					blood_type: 'O+',
					allergies: '',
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
				}
			]
		})
	};
	globalThis.__roadIdRouteTestCtx = routeCtx;

	/** @type {any} */ (nodeModule).registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === 'virtual:roadid-test-session') {
				return { url: 'virtual:roadid-test-session', shortCircuit: true };
			}
			if (specifier === 'virtual:roadid-test-supabase') {
				return { url: 'virtual:roadid-test-supabase', shortCircuit: true };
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
						return { accessToken: 'tok-v1', user: { id: 'user-v1', email: 'maya@3fp.org', user_metadata: {} } };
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

	// Clearing phone ("") on PUT /api/v1/road-id-profile is allowed and stores ""
	const clearProfilePhoneRes = await roadIdProfileRoute.PUT({
		request: new Request('https://3fp.org/api/v1/road-id-profile', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ full_name: '', phone: '' })
		}),
		cookies: {}
	});
	assert.equal(clearProfilePhoneRes.status, 200);
	const clearedBody = await clearProfilePhoneRes.json();
	assert.equal(clearedBody.profile?.phone, '');
	assert.equal(clearedBody.profile?.full_name, '');

	// 2. Non-dialable or blank phone on POST /api/v1/emergency-contacts returns 400 before touching Supabase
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

	// 3. Non-dialable or blank phone on PUT /api/v1/emergency-contacts/[id] returns 400 before touching Supabase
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
});
