import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from 'svelte/compiler';
import {
	NONE_KNOWN_LABEL,
	addCustomMedicalItems,
	computeProfileReadiness,
	inspectContactDraft,
	partitionPresetAndCustomItems,
	removeMedicalItem,
	serializeProfileWorkspaceDraft,
	shouldEnableEmergencyIdentityOverride,
	shouldEnableSeparateSmsPhone,
	toggleMedicalNoneKnown,
	toggleMedicalPreset,
	validateUnifiedProfileForm
} from '../utils/profileWorkspace.js';
import { ALLERGY_OPTIONS, MEDICATION_OPTIONS, normalizeMedicationItem } from '../utils/roadId.js';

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

const { saveUnifiedProfileWorkspace } = await import('./profileSave.js');
const { removePersistedAvatar, uploadAndPersistAvatar } = await import('./profileAvatar.js');

/**
 * In-memory Supabase + Storage mock tracking every table and storage operation in order.
 * @param {{
 *   tables?: Record<string, any[]>,
 *   objects?: string[],
 *   failProfileUpdate?: boolean
 * }} [options]
 */
function createWorkspaceMockSupabase({
	tables = {},
	objects = [],
	failProfileUpdate = false
} = {}) {
	/** @type {Array<{ kind: string, table?: string, action: string, detail?: any }>} */
	const operations = [];
	/** @type {Record<string, any[]>} */
	const state = {
		profiles: structuredClone(tables.profiles ?? []),
		road_id_profiles: structuredClone(tables.road_id_profiles ?? []),
		emergency_contacts: structuredClone(tables.emergency_contacts ?? []),
		qr_codes: structuredClone(tables.qr_codes ?? []),
		sms_subscriptions: structuredClone(tables.sms_subscriptions ?? []),
		sms_consent_events: structuredClone(tables.sms_consent_events ?? []),
		sms_outbox: structuredClone(tables.sms_outbox ?? []),
		sms_threads: structuredClone(tables.sms_threads ?? [])
	};
	const storedObjects = new Set(objects);
	let nextId = 100;

	function matchesFilters(row, filters) {
		return filters.every((f) => {
			if (f.type === 'eq') return row?.[f.column] === f.value;
			if (f.type === 'neq') return row?.[f.column] !== f.value;
			if (f.type === 'in') return f.values.includes(row?.[f.column]);
			if (f.type === 'is') return row?.[f.column] === f.value;
			if (f.type === 'contains') {
				const target = row?.[f.column];
				if (!target || typeof target !== 'object') return false;
				return Object.entries(f.value).every(([k, v]) => target[k] === v);
			}
			return true;
		});
	}

	return {
		state,
		storedObjects,
		operations,
		storage: {
			from(bucket) {
				return {
					async upload(objectPath) {
						operations.push({ kind: 'storage', action: 'upload', detail: { bucket, objectPath } });
						storedObjects.add(objectPath);
						return { data: { path: objectPath }, error: null };
					},
					getPublicUrl(objectPath) {
						return {
							data: {
								publicUrl: `https://example.supabase.co/storage/v1/object/public/${bucket}/${objectPath}`
							}
						};
					},
					async remove(paths) {
						operations.push({ kind: 'storage', action: 'remove', detail: { bucket, paths } });
						for (const p of paths) storedObjects.delete(p);
						return { data: paths, error: null };
					}
				};
			}
		},
		from(table) {
			/** @type {{ table: string, action: string, payload: any, onConflict: string | null, filters: Array<Record<string, any>>, limitCount: number | null, expectSingle: boolean, expectMaybeSingle: boolean }} */
			const ctx = {
				table,
				action: 'select',
				payload: null,
				onConflict: null,
				filters: [],
				limitCount: null,
				expectSingle: false,
				expectMaybeSingle: false
			};

			const execute = async () => {
				operations.push({ kind: 'db', table: ctx.table, action: ctx.action });
				const rows = state[ctx.table];
				if (!rows) return { data: null, error: { message: `Unknown table ${ctx.table}` } };

				if (
					failProfileUpdate &&
					ctx.table === 'profiles' &&
					(ctx.action === 'update' || ctx.action === 'insert' || ctx.action === 'upsert')
				) {
					return { data: null, error: { message: 'Simulated profile write failure' } };
				}

				if (ctx.action === 'insert') {
					const items = Array.isArray(ctx.payload) ? ctx.payload : [ctx.payload];
					const inserted = items.map((item) => {
						const copy = { ...item };
						if (copy.id === undefined || copy.id === null) {
							copy.id = nextId++;
						}
						rows.push(copy);
						return { ...copy };
					});
					const out = ctx.expectSingle || ctx.expectMaybeSingle ? (inserted[0] ?? null) : inserted;
					return { data: out, error: null };
				}

				if (ctx.action === 'upsert') {
					const key = ctx.onConflict || 'id';
					if (ctx.table === 'sms_subscriptions' && ctx.payload?.phone_e164) {
						const phoneConflict = rows.find(
							(r) => r.phone_e164 === ctx.payload.phone_e164 && r.user_id !== ctx.payload.user_id
						);
						if (phoneConflict) {
							return {
								data: null,
								error: { code: '23505', message: 'duplicate key value violates unique constraint' }
							};
						}
					}
					const idx = rows.findIndex((r) => r[key] === ctx.payload[key]);
					let saved;
					if (idx >= 0) {
						rows[idx] = { ...rows[idx], ...ctx.payload };
						saved = { ...rows[idx] };
					} else {
						saved = { id: ctx.payload.id ?? nextId++, ...ctx.payload };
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
				if (typeof ctx.limitCount === 'number') {
					matched = matched.slice(0, ctx.limitCount);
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
				upsert(payload, opts = {}) {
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
				neq(column, value) {
					ctx.filters.push({ type: 'neq', column, value });
					return builder;
				},
				in(column, values) {
					ctx.filters.push({ type: 'in', column, values });
					return builder;
				},
				is(column, value) {
					ctx.filters.push({ type: 'is', column, value });
					return builder;
				},
				contains(column, value) {
					ctx.filters.push({ type: 'contains', column, value });
					return builder;
				},
				order() {
					return builder;
				},
				limit(count) {
					ctx.limitCount = count;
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

test('override switches stay off across reloads when saved values match Section 01 and enable only when distinct', () => {
	// Matching saved values keep override OFF so edits in Section 01 continue syncing to Section 05
	assert.equal(
		shouldEnableEmergencyIdentityOverride({
			primaryName: 'Maya Chen',
			primaryPhone: '(480) 555-0101',
			roadIdName: 'Maya Chen',
			roadIdPhone: '+14805550101'
		}),
		false
	);

	// Blank Road ID fields also inherit from Section 01
	assert.equal(
		shouldEnableEmergencyIdentityOverride({
			primaryName: 'Maya Chen',
			primaryPhone: '(480) 555-0101',
			roadIdName: '',
			roadIdPhone: ''
		}),
		false
	);

	// Distinct legal name or emergency phone turns override ON
	assert.equal(
		shouldEnableEmergencyIdentityOverride({
			primaryName: 'Maya',
			primaryPhone: '(480) 555-0101',
			roadIdName: 'Maya L. Chen',
			roadIdPhone: '+14805550101'
		}),
		true
	);
	assert.equal(
		shouldEnableEmergencyIdentityOverride({
			primaryName: 'Maya Chen',
			primaryPhone: '(480) 555-0101',
			roadIdName: 'Maya Chen',
			roadIdPhone: '+16025550199'
		}),
		true
	);

	// SMS separate phone switch
	assert.equal(
		shouldEnableSeparateSmsPhone({
			primaryPhone: '(480) 555-0101',
			smsPhone: '+14805550101'
		}),
		false
	);
	assert.equal(
		shouldEnableSeparateSmsPhone({
			primaryPhone: '(480) 555-0101',
			smsPhone: '+16025550188'
		}),
		true
	);
});

test('unified chip helpers deduplicate presets, isolate custom tags, and enforce None known exclusivity', () => {
	const interestSplit = partitionPresetAndCustomItems(
		['Road riding', 'Night photography', 'gravel rides'],
		['Road riding', 'Gravel rides', 'Advocacy']
	);
	assert.deepEqual(interestSplit.activePresets, ['Road riding', 'Gravel rides']);
	assert.deepEqual(interestSplit.customItems, ['Night photography']);

	let allergies = '';
	allergies = toggleMedicalPreset(allergies, 'Penicillin');
	allergies = addCustomMedicalItems(allergies, 'Bee stings, latex', {
		presetOptions: ALLERGY_OPTIONS
	});
	assert.equal(allergies, 'Penicillin, Bee stings, Latex');

	const allergyParts = partitionPresetAndCustomItems(
		allergies.split(',').map((s) => s.trim()),
		ALLERGY_OPTIONS,
		{ excludeNoneKnown: true }
	);
	assert.deepEqual(allergyParts.activePresets, ['Penicillin', 'Latex']);
	assert.deepEqual(allergyParts.customItems, ['Bee stings']);
	assert.equal(allergyParts.noneKnownSelected, false);

	// Selecting None known clears presets and custom entries
	allergies = toggleMedicalNoneKnown(allergies);
	assert.equal(allergies, NONE_KNOWN_LABEL);
	const noneKnownParts = partitionPresetAndCustomItems([allergies], ALLERGY_OPTIONS, {
		excludeNoneKnown: true
	});
	assert.equal(noneKnownParts.noneKnownSelected, true);
	assert.deepEqual(noneKnownParts.activePresets, []);
	assert.deepEqual(noneKnownParts.customItems, []);

	// Selecting a preset or adding custom medication clears None known and normalizes asprin -> Aspirin
	let meds = NONE_KNOWN_LABEL;
	meds = toggleMedicalPreset(meds, 'Albuterol', { normalizer: normalizeMedicationItem });
	meds = addCustomMedicalItems(meds, 'asprin, Eliquis 5mg', {
		normalizer: normalizeMedicationItem,
		presetOptions: MEDICATION_OPTIONS
	});
	assert.equal(meds, 'Albuterol, Aspirin, Eliquis 5mg');
	meds = removeMedicalItem(meds, 'Eliquis 5mg', { normalizer: normalizeMedicationItem });
	assert.equal(meds, 'Albuterol, Aspirin');
});

test('contact draft and unified client validation block half-filled drafts and missing SMS consent', () => {
	assert.equal(
		inspectContactDraft({ contact_name: '', contact_phone: '', contact_relationship: '' })
			.hasAnyContent,
		false
	);
	assert.equal(
		inspectContactDraft({ contact_name: 'Alex', contact_phone: '', contact_relationship: '' })
			.isComplete,
		false
	);
	assert.equal(
		inspectContactDraft({ contact_name: '', contact_phone: '4805550199', contact_relationship: '' })
			.isComplete,
		false
	);
	assert.equal(
		inspectContactDraft({ contact_name: '', contact_phone: '', contact_relationship: 'Spouse' })
			.isComplete,
		false
	);
	assert.equal(
		inspectContactDraft({
			contact_name: 'Alex',
			contact_phone: '(480) 555-0199',
			contact_relationship: 'Spouse'
		}).isComplete,
		true
	);

	const blockedDraft = validateUnifiedProfileForm({
		phone: '(480) 555-0101',
		newContact: { contact_name: 'Alex', contact_phone: '', contact_relationship: 'Partner' }
	});
	assert.equal(blockedDraft.ok, false);
	assert.match(blockedDraft.error, /phone number/i);

	const blockedMissingConsent = validateUnifiedProfileForm({
		phone: '(480) 555-0101',
		smsConsent: false,
		smsCategories: { ride_reminders: true },
		baselineSmsCategories: { ride_reminders: false }
	});
	assert.equal(blockedMissingConsent.ok, false);
	assert.match(blockedMissingConsent.error, /consent/i);

	const snapshotA = serializeProfileWorkspaceDraft({ fullName: 'Maya', phone: '4805550101' });
	const snapshotB = serializeProfileWorkspaceDraft({ fullName: 'Maya', phone: '(480) 555-0101' });
	const snapshotC = serializeProfileWorkspaceDraft({
		fullName: 'Maya Updated',
		phone: '(480) 555-0101'
	});
	assert.equal(snapshotA, snapshotB);
	assert.notEqual(snapshotA, snapshotC);
});

test('hero readiness distinguishes unreviewed medical details and unlinked bracelets from a 100% complete card', () => {
	const baseCompleteDiscoveryAndContact = {
		avatarUrl:
			'https://example.supabase.co/storage/v1/object/public/storage/profiles/u1/avatar.webp',
		fullName: 'Maya Chen',
		location: 'Tempe, AZ',
		interests: ['Road riding'],
		recommendationFocus: ['rides'],
		emergencyContacts: [{ contact_name: 'Jordan Chen', contact_phone: '(480) 555-0199' }]
	};

	const unreviewedMedicalAndUnlinked = computeProfileReadiness({
		...baseCompleteDiscoveryAndContact,
		allergies: '',
		medication: '',
		linkedCodes: []
	});
	assert.ok(unreviewedMedicalAndUnlinked.score < 100);
	assert.equal(unreviewedMedicalAndUnlinked.medicalReviewed, false);
	assert.equal(unreviewedMedicalAndUnlinked.hasLinkedBracelet, false);
	assert.match(unreviewedMedicalAndUnlinked.summary, /allergies and medications/i);

	const reviewedMedicalNoBracelet = computeProfileReadiness({
		...baseCompleteDiscoveryAndContact,
		allergies: NONE_KNOWN_LABEL,
		medication: 'Albuterol',
		linkedCodes: []
	});
	assert.ok(reviewedMedicalNoBracelet.score < 100);
	assert.equal(reviewedMedicalNoBracelet.medicalReviewed, true);
	assert.equal(reviewedMedicalNoBracelet.hasLinkedBracelet, false);
	assert.match(reviewedMedicalNoBracelet.summary, /bracelet/i);

	const fullyReady = computeProfileReadiness({
		...baseCompleteDiscoveryAndContact,
		allergies: NONE_KNOWN_LABEL,
		medication: NONE_KNOWN_LABEL,
		linkedCodes: [{ code: 'BAND0001' }]
	});
	assert.equal(fullyReady.score, 100);
	assert.equal(fullyReady.medicalReviewed, true);
	assert.equal(fullyReady.hasLinkedBracelet, true);
});

test('saveUnifiedProfileWorkspace commits zero profile or safety updates when SMS phone is malformed, claimed, or missing consent, or when contact draft is partial', async () => {
	const initialTables = {
		profiles: [
			{
				id: 1,
				user_id: 'user-1',
				full_name: 'Original Name',
				phone: '+14805550100',
				bio: 'Original Bio',
				metadata: {}
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-1',
				full_name: 'Original Name',
				phone: '+14805550100',
				blood_type: 'O+',
				allergies: 'Latex',
				medication: ''
			}
		],
		emergency_contacts: [
			{
				id: 10,
				profile_id: 'user-1',
				contact_name: 'Original Contact',
				contact_phone: '+14805550199',
				contact_relationship: 'Spouse'
			}
		],
		sms_subscriptions: [
			{
				id: 50,
				user_id: 'other-user',
				phone_e164: '+16025550177',
				status: 'active',
				ride_reminders: true
			}
		]
	};

	// 1. Claimed SMS phone -> HTTP 409 and zero mutations across all tables
	const dbClaimed = createWorkspaceMockSupabase({ tables: initialTables });
	const claimedRes = await saveUnifiedProfileWorkspace({
		supabase: dbClaimed,
		smsServiceClient: dbClaimed,
		userId: 'user-1',
		geocodeFn: async () => [],
		body: {
			full_name: 'Mutated Name',
			phone: '(480) 555-0100',
			bio: 'Mutated Bio',
			safety: {
				full_name: 'Mutated Name',
				phone: '(480) 555-0100',
				blood_type: 'AB-',
				allergies: 'Penicillin',
				medication: 'Insulin',
				emergency_contacts: [
					{
						id: 10,
						contact_name: 'Mutated Contact',
						contact_phone: '(480) 555-0199',
						contact_relationship: 'Spouse'
					}
				]
			},
			sms: {
				use_separate_phone: true,
				phone: '(602) 555-0177',
				sms_consent: true,
				ride_reminders: true
			}
		}
	});
	assert.equal(claimedRes.ok, false);
	assert.equal(claimedRes.status, 409);
	assert.equal(dbClaimed.state.profiles[0].full_name, 'Original Name');
	assert.equal(dbClaimed.state.profiles[0].bio, 'Original Bio');
	assert.equal(dbClaimed.state.road_id_profiles[0].blood_type, 'O+');
	assert.equal(dbClaimed.state.emergency_contacts[0].contact_name, 'Original Contact');
	assert.equal(
		dbClaimed.operations.some((op) => ['insert', 'update', 'upsert', 'delete'].includes(op.action)),
		false
	);

	// 2. Malformed SMS phone -> HTTP 400 and zero mutations
	const dbMalformed = createWorkspaceMockSupabase({ tables: initialTables });
	const malformedRes = await saveUnifiedProfileWorkspace({
		supabase: dbMalformed,
		smsServiceClient: dbMalformed,
		userId: 'user-1',
		geocodeFn: async () => [],
		body: {
			full_name: 'Mutated Name',
			phone: '(480) 555-0100',
			safety: { blood_type: 'A+' },
			sms: {
				use_separate_phone: true,
				phone: '12345',
				sms_consent: true,
				ride_reminders: true
			}
		}
	});
	assert.equal(malformedRes.ok, false);
	assert.equal(malformedRes.status, 400);
	assert.equal(dbMalformed.state.profiles[0].full_name, 'Original Name');
	assert.equal(dbMalformed.state.road_id_profiles[0].blood_type, 'O+');

	// 3. Partial contact draft -> HTTP 400 and zero mutations
	const dbPartialContact = createWorkspaceMockSupabase({ tables: initialTables });
	const partialContactRes = await saveUnifiedProfileWorkspace({
		supabase: dbPartialContact,
		smsServiceClient: dbPartialContact,
		userId: 'user-1',
		geocodeFn: async () => [],
		body: {
			full_name: 'Mutated Name',
			phone: '(480) 555-0100',
			safety: {
				blood_type: 'A+',
				emergency_contacts: [
					{
						id: 10,
						contact_name: 'Original Contact',
						contact_phone: '(480) 555-0199',
						contact_relationship: 'Spouse'
					},
					{
						id: null,
						contact_name: 'Half Filled Draft',
						contact_phone: '',
						contact_relationship: 'Friend'
					}
				]
			}
		}
	});
	assert.equal(partialContactRes.ok, false);
	assert.equal(partialContactRes.status, 400);
	assert.equal(dbPartialContact.state.profiles[0].full_name, 'Original Name');
	assert.equal(dbPartialContact.state.emergency_contacts.length, 1);

	// 4. Valid unified save updates profile, safety, contacts, and SMS while preserving primary phone
	const dbValid = createWorkspaceMockSupabase({ tables: initialTables });
	const validRes = await saveUnifiedProfileWorkspace({
		supabase: dbValid,
		smsServiceClient: dbValid,
		userId: 'user-1',
		geocodeFn: async () => [{ label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 }],
		body: {
			full_name: 'Maya Chen',
			phone: '(480) 555-0100',
			bio: 'Desert commuter',
			location: 'Tempe, AZ',
			interests: ['Road riding', 'Night loops'],
			recommendation_focus: ['rides', 'volunteer'],
			safety: {
				full_name: 'Maya Chen',
				phone: '(480) 555-0100',
				blood_type: 'O-',
				allergies: NONE_KNOWN_LABEL,
				medication: 'Albuterol',
				emergency_contacts: [
					{
						id: 10,
						contact_name: 'Jordan Chen',
						contact_phone: '(480) 555-0199',
						contact_relationship: 'Spouse'
					}
				]
			},
			sms: {
				use_separate_phone: true,
				phone: '(602) 555-0188',
				sms_consent: false,
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			}
		}
	});
	assert.equal(validRes.ok, true);
	assert.equal(dbValid.state.profiles[0].full_name, 'Maya Chen');
	assert.equal(dbValid.state.profiles[0].phone, '+14805550100');
	assert.equal(dbValid.state.profiles[0].emergency_contact_name, 'Jordan Chen');
	assert.equal(dbValid.state.road_id_profiles[0].full_name, 'Maya Chen');
	assert.equal(dbValid.state.road_id_profiles[0].allergies, NONE_KNOWN_LABEL);
	assert.equal(
		dbValid.state.sms_subscriptions.find((s) => s.user_id === 'user-1')?.phone_e164,
		'+16025550188'
	);
});

test('avatar upload and removal persist profiles.avatar_url before removing Storage files and keep old files on DB error', async () => {
	const oldPath = 'profiles/user-1/avatar.png';
	const oldUrl = `https://example.supabase.co/storage/v1/object/public/storage/${oldPath}?v=1`;

	// 1. Replacement upload updates profiles BEFORE removing old Storage path
	const dbReplace = createWorkspaceMockSupabase({
		tables: { profiles: [{ id: 1, user_id: 'user-1', avatar_url: oldUrl }] },
		objects: [oldPath]
	});
	const uploaded = await uploadAndPersistAvatar({
		userId: 'user-1',
		profileClient: dbReplace,
		storageClient: dbReplace,
		optimized: {
			buffer: Buffer.from('webp-bytes'),
			contentType: 'image/webp',
			extension: 'webp'
		},
		now: 999
	});
	if (!uploaded.ok) assert.fail(uploaded.error);
	assert.match(uploaded.url, /profiles\/user-1\/avatar\.webp\?v=999$/);
	assert.equal(dbReplace.state.profiles[0].avatar_url, uploaded.url);
	assert.equal(dbReplace.storedObjects.has(oldPath), false);
	assert.equal(dbReplace.storedObjects.has('profiles/user-1/avatar.webp'), true);

	const profileUpdateIdx = dbReplace.operations.findIndex(
		(op) => op.kind === 'db' && op.table === 'profiles' && op.action === 'update'
	);
	const storageRemoveIdx = dbReplace.operations.findIndex(
		(op) => op.kind === 'storage' && op.action === 'remove'
	);
	assert.ok(profileUpdateIdx >= 0 && storageRemoveIdx > profileUpdateIdx);

	// 2. Failed DB update leaves old Storage object intact
	const dbFail = createWorkspaceMockSupabase({
		tables: { profiles: [{ id: 1, user_id: 'user-1', avatar_url: oldUrl }] },
		objects: [oldPath],
		failProfileUpdate: true
	});
	const failedUpload = await uploadAndPersistAvatar({
		userId: 'user-1',
		profileClient: dbFail,
		storageClient: dbFail,
		optimized: {
			buffer: Buffer.from('webp-bytes'),
			contentType: 'image/webp',
			extension: 'webp'
		}
	});
	assert.equal(failedUpload.ok, false);
	assert.equal(dbFail.storedObjects.has(oldPath), true);

	const failedDelete = await removePersistedAvatar({
		userId: 'user-1',
		profileClient: dbFail,
		storageClient: dbFail
	});
	assert.equal(failedDelete.ok, false);
	assert.equal(dbFail.storedObjects.has(oldPath), true);

	// 3. Successful avatar removal clears profiles.avatar_url BEFORE removing Storage object
	const dbRemove = createWorkspaceMockSupabase({
		tables: { profiles: [{ id: 1, user_id: 'user-1', avatar_url: oldUrl }] },
		objects: [oldPath]
	});
	const removed = await removePersistedAvatar({
		userId: 'user-1',
		profileClient: dbRemove,
		storageClient: dbRemove
	});
	assert.equal(removed.ok, true);
	assert.equal(dbRemove.state.profiles[0].avatar_url, null);
	assert.equal(dbRemove.storedObjects.has(oldPath), false);
	const clearIdx = dbRemove.operations.findIndex(
		(op) => op.kind === 'db' && op.table === 'profiles' && op.action === 'update'
	);
	const delIdx = dbRemove.operations.findIndex(
		(op) => op.kind === 'storage' && op.action === 'remove'
	);
	assert.ok(clearIdx >= 0 && delIdx > clearIdx);
});

test('/profile Svelte template mounts one sticky save bar, removes legacy save/copy/comma controls, and preserves Lane Lines & anchors', () => {
	const source = fs.readFileSync(
		new URL('../../routes/profile/+page.svelte', import.meta.url),
		'utf8'
	);
	const ast = parse(source, { modern: true });
	assert.ok(ast.fragment);

	// Sticky primary save bar and single saveProfile button
	assert.match(source, /id="profile-sticky-save-bar"/);
	assert.match(source, /id="profile-unified-save-button"/);
	assert.equal((source.match(/onclick=\{saveProfile\}/g) || []).length, 1);

	// Legacy competing save buttons, copy buttons, and comma-separated medical inputs removed
	assert.doesNotMatch(source, /Save profile &amp; SMS|Save profile & SMS/i);
	assert.doesNotMatch(source, /Save Emergency ID/i);
	assert.doesNotMatch(source, /Save Contact/i);
	assert.doesNotMatch(source, /Use profile phone number/i);
	assert.doesNotMatch(source, /Copy name &amp; phone from profile|Copy name & phone from profile/i);
	assert.doesNotMatch(source, /comma-separated/i);

	// Preserved deep-link anchors and beforeunload guard
	assert.match(source, /id="road-id"/);
	assert.match(source, /id="safety"/);
	assert.match(source, /onbeforeunload=\{handleBeforeUnload\}/);

	// Lane Lines rules: zero rounded-* or backdrop-blur classes
	assert.doesNotMatch(source, /\brounded-/);
	assert.doesNotMatch(source, /\bbackdrop-blur\b/);
});
