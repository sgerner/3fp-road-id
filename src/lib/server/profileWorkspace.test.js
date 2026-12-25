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
	cloneProfileWorkspaceDraft,
	computeProfileReadiness,
	inspectContactDraft,
	partitionPresetAndCustomItems,
	reconcileProfileSaveResponse,
	removeMedicalItem,
	resolveEmergencyIdentityState,
	serializeProfileWorkspaceDraft,
	shouldEnableSeparateSmsPhone,
	toggleMedicalNoneKnown,
	toggleMedicalPreset,
	validateUnifiedProfileForm
} from '../utils/profileWorkspace.js';
import { ALLERGY_OPTIONS, MEDICATION_OPTIONS, normalizeMedicationItem } from '../utils/roadId.js';
import { buildProfileServerSeed } from '../utils/profileHydration.js';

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
const { syncVolunteerContactToProfile, validateSafetyPayload } = await import('./roadIdProfile.js');
const { shouldProcessUnifiedSmsPayload, validateSmsPreferencesMutation } =
	await import('./smsPreferences.js');
const { handleSignalWireInbound } = await import('./sms.js');
const { PUT: putProfileEndpoint } = await import('../../routes/api/profile/+server.js');
const { PUT: putSmsPreferencesEndpoint } =
	await import('../../routes/api/sms/preferences/+server.js');

/**
 * In-memory Supabase + Storage mock tracking every table, RPC, and storage operation in order.
 * @param {{
 *   tables?: Record<string, any[]>,
 *   objects?: string[],
 *   failProfileUpdate?: boolean,
 *   failRpcStage?:
 *     | 'sms_unique_conflict'
 *     | 'sms_consent_events'
 *     | 'sms_outbox'
 *     | 'road_id_profiles'
 *     | 'emergency_contacts'
 *     | 'profiles'
 *     | null
 * }} [options]
 */
function createWorkspaceMockSupabase({
	tables = {},
	objects = [],
	failProfileUpdate = false,
	failRpcStage = null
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
		sms_threads: structuredClone(tables.sms_threads ?? []),
		sms_thread_members: structuredClone(tables.sms_thread_members ?? [])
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
		async rpc(fnName, params = {}) {
			operations.push({ kind: 'rpc', action: fnName, detail: params });
			if (fnName !== 'save_unified_profile_workspace') {
				return { data: null, error: { message: `Unknown RPC ${fnName}` } };
			}

			// Simulate PostgreSQL single-transaction execution: mutate working state in exact
			// RPC order, and roll back the entire snapshot if any stage raises an error.
			const txSnapshot = structuredClone(state);
			const now = '2026-11-29T22:00:00.000Z';
			try {
				const userId = params.p_user_id;
				const payload = params.p_payload ?? {};
				const profileInput = payload.profile ?? {};
				const safetyInput = payload.safety ?? {};
				const hasSmsPlan =
					Boolean(payload.sms) && typeof payload.sms === 'object' && !Array.isArray(payload.sms);
				const smsInput = hasSmsPlan ? payload.sms : {};

				const currentProfileIdx = state.profiles.findIndex((r) => r.user_id === userId);
				const currentProfile = currentProfileIdx >= 0 ? state.profiles[currentProfileIdx] : null;
				const currentRoadIdIdx = state.road_id_profiles.findIndex((r) => r.user_id === userId);
				const currentRoadId =
					currentRoadIdIdx >= 0 ? state.road_id_profiles[currentRoadIdIdx] : null;
				const existingSmsIdx = state.sms_subscriptions.findIndex((r) => r.user_id === userId);
				const existingSms = existingSmsIdx >= 0 ? state.sms_subscriptions[existingSmsIdx] : null;

				let savedSms = null;
				let hasSmsSubscription = false;
				let welcomeQueued = false;

				// Stage 1: SMS mutations
				if (hasSmsPlan) {
					const isExplicitClear = Boolean(smsInput.is_explicit_profile_phone_clear);
					const phoneForSub = String(smsInput.phone_for_subscription ?? '').trim();
					const activeRequested = Boolean(smsInput.active_requested);
					const categories = smsInput.categories ?? {};

					if (isExplicitClear && existingSms) {
						state.sms_outbox = state.sms_outbox.map((row) =>
							row.phone_e164 === existingSms.phone_e164 &&
							['queued', 'sending'].includes(row.status)
								? { ...row, status: 'cancelled' }
								: row
						);
						state.sms_threads = state.sms_threads.map((row) =>
							row.user_id === userId &&
							row.phone_e164 === existingSms.phone_e164 &&
							row.status === 'open'
								? { ...row, status: 'closed' }
								: row
						);
						if (failRpcStage === 'sms_consent_events') {
							throw new Error('Simulated sms_consent_events failure');
						}
						state.sms_consent_events.push({
							id: nextId++,
							subscription_id: existingSms.id,
							user_id: userId,
							phone_e164: existingSms.phone_e164,
							event_type: 'web_pause',
							status: 'paused'
						});
						state.sms_subscriptions = state.sms_subscriptions.filter(
							(r) => r.id !== existingSms.id
						);
						hasSmsSubscription = false;
						savedSms = null;
					} else if (!isExplicitClear && phoneForSub) {
						if (
							failRpcStage === 'sms_unique_conflict' ||
							state.sms_subscriptions.some(
								(r) => r.phone_e164 === phoneForSub && r.user_id !== userId
							)
						) {
							/** @type {Error & { code?: string }} */
							const conflictErr = new Error('duplicate key value violates unique constraint');
							conflictErr.code = '23505';
							throw conflictErr;
						}
						const nextStatus =
							existingSms?.status === 'blocked'
								? 'blocked'
								: activeRequested
									? 'active'
									: existingSms?.status === 'unsubscribed' && existingSms.phone_e164 === phoneForSub
										? 'unsubscribed'
										: 'paused';
						const nextSub = {
							id: existingSms?.id ?? nextId++,
							user_id: userId,
							phone_e164: phoneForSub,
							status: nextStatus,
							ride_reminders: Boolean(categories.ride_reminders),
							volunteer_reminders: Boolean(categories.volunteer_reminders),
							admin_messages: Boolean(categories.admin_messages),
							bike_valet_messages: Boolean(categories.bike_valet_messages),
							consent_version: smsInput.consent_version || '2026-09-23',
							opted_in_at: activeRequested ? now : (existingSms?.opted_in_at ?? null),
							opted_out_at: activeRequested ? null : (existingSms?.opted_out_at ?? now),
							updated_at: now
						};
						if (existingSmsIdx >= 0) state.sms_subscriptions[existingSmsIdx] = nextSub;
						else state.sms_subscriptions.push(nextSub);
						savedSms = { ...nextSub };
						hasSmsSubscription = true;

						if (failRpcStage === 'sms_consent_events') {
							throw new Error('Simulated sms_consent_events failure');
						}
						state.sms_consent_events.push({
							id: nextId++,
							subscription_id: savedSms.id,
							user_id: userId,
							phone_e164: phoneForSub,
							event_type: activeRequested ? 'web_opt_in' : 'web_pause',
							status: nextStatus
						});

						if (
							activeRequested &&
							nextStatus === 'active' &&
							(!existingSms ||
								existingSms.status !== 'active' ||
								existingSms.phone_e164 !== phoneForSub)
						) {
							if (failRpcStage === 'sms_outbox') {
								throw new Error('Simulated sms_outbox failure');
							}
							state.sms_threads.push({
								id: nextId++,
								user_id: userId,
								phone_e164: phoneForSub,
								context_key: 'general',
								status: 'open'
							});
							state.sms_outbox.push({
								id: nextId++,
								subscription_id: savedSms.id,
								user_id: userId,
								phone_e164: phoneForSub,
								kind: 'opt_in',
								status: 'queued',
								body: smsInput.welcome_body
							});
							welcomeQueued = true;
						}
					} else {
						savedSms = existingSms ? { ...existingSms } : null;
						hasSmsSubscription = Boolean(existingSms);
					}
				}

				// Stage 2: road_id_profiles upsert
				const cleanNonEmailName = (val) => {
					const trimmed = String(val ?? '').trim();
					return trimmed && !trimmed.includes('@') ? trimmed : '';
				};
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
					if (failRpcStage === 'road_id_profiles') {
						throw new Error('Simulated road_id_profiles write failure');
					}
					savedRoadId = {
						user_id: userId,
						full_name: nextRoadName,
						phone: nextRoadPhone,
						blood_type: nextBloodType,
						allergies: nextAllergies,
						medication: nextMedication,
						created_at: currentRoadId?.created_at ?? now
					};
					if (currentRoadIdIdx >= 0) state.road_id_profiles[currentRoadIdIdx] = savedRoadId;
					else state.road_id_profiles.push(savedRoadId);
				}

				// Stage 3: emergency_contacts delete + update + insert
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
						if (failRpcStage === 'emergency_contacts') {
							throw new Error('Simulated emergency_contacts write failure after delete');
						}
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
								id: nextId++,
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

				// Stage 4: profiles update / insert
				if (failProfileUpdate || failRpcStage === 'profiles') {
					throw new Error('Simulated profiles write failure');
				}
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
				const cleanedProfileName = hasFullNameKey
					? cleanNonEmailName(profileInput.full_name) || null
					: (currentProfile?.full_name ?? null);
				const nextProfile = {
					id: currentProfile?.id ?? nextId++,
					user_id: userId,
					full_name: cleanedProfileName,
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
					metadata: baseMeta,
					updated_at: now,
					created_at: currentProfile?.created_at ?? now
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
						sms_subscription: savedSms,
						has_sms_subscription: hasSmsSubscription,
						welcome_queued: welcomeQueued
					},
					error: null
				};
			} catch (err) {
				for (const key of Object.keys(state)) {
					state[key] = txSnapshot[key];
				}
				return {
					data: null,
					error: {
						code: err?.code,
						message: err?.message || 'RPC transaction failed'
					}
				};
			}
		},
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
	const matching = resolveEmergencyIdentityState(
		{ full_name: 'Maya Chen', phone: '+14805550101' },
		{ full_name: 'Maya Chen', phone: '(480) 555-0101' }
	);
	assert.equal(matching.emergencyNameOverridden, false);
	assert.equal(matching.emergencyPhoneOverridden, false);

	// Unset Ride Tag fields also inherit from Section 01
	const inherited = resolveEmergencyIdentityState(
		{ full_name: null, phone: null },
		{ full_name: 'Maya Chen', phone: '(480) 555-0101' }
	);
	assert.equal(inherited.emergencyNameOverridden, false);
	assert.equal(inherited.emergencyPhoneOverridden, false);
	assert.equal(inherited.emergencyFullName, 'Maya Chen');
	assert.equal(inherited.emergencyPhone, '(480) 555-0101');

	// Distinct legal name or emergency phone turns override ON
	const distinctName = resolveEmergencyIdentityState(
		{ full_name: 'Maya L. Chen', phone: '+14805550101' },
		{ full_name: 'Maya', phone: '(480) 555-0101' }
	);
	assert.equal(distinctName.emergencyNameOverridden, true);
	assert.equal(distinctName.emergencyPhoneOverridden, false);

	const distinctPhone = resolveEmergencyIdentityState(
		{ full_name: 'Maya Chen', phone: '+16025550199' },
		{ full_name: 'Maya Chen', phone: '(480) 555-0101' }
	);
	assert.equal(distinctPhone.emergencyNameOverridden, false);
	assert.equal(distinctPhone.emergencyPhoneOverridden, true);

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
	assert.equal(blockedDraft.targetTab, 'road-id');
	assert.match(blockedDraft.error, /phone number/i);

	const blockedMissingConsent = validateUnifiedProfileForm({
		phone: '(480) 555-0101',
		smsConsent: false,
		smsCategories: { ride_reminders: true },
		baselineSmsCategories: { ride_reminders: false }
	});
	assert.equal(blockedMissingConsent.ok, false);
	assert.equal(blockedMissingConsent.targetTab, 'sms');
	assert.match(blockedMissingConsent.error, /consent/i);

	const blockedInvalidPrimaryPhone = validateUnifiedProfileForm({
		phone: '123'
	});
	assert.equal(blockedInvalidPrimaryPhone.ok, false);
	assert.equal(blockedInvalidPrimaryPhone.targetTab, 'profile');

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
	// Verify zero standalone table writes: all writes execute in a single save_unified_profile_workspace RPC call
	assert.equal(
		dbValid.operations.some(
			(op) => op.kind === 'db' && ['insert', 'update', 'upsert', 'delete'].includes(op.action)
		),
		false
	);
	assert.equal(
		dbValid.operations.filter(
			(op) => op.kind === 'rpc' && op.action === 'save_unified_profile_workspace'
		).length,
		1
	);
});

test('PUT /api/profile preserves 100% of prior SMS, profile, medical, and contact state when any database stage fails mid-save', async () => {
	const baselineTables = {
		profiles: [
			{
				id: 1,
				user_id: 'user-1',
				full_name: 'Original Name',
				email: 'maya@example.com',
				phone: '+14805550100',
				bio: 'Original Bio',
				emergency_contact_name: 'Keep Contact',
				emergency_contact_phone: '+14805550199',
				metadata: { custom_flag: 'intact' }
			}
		],
		road_id_profiles: [
			{
				user_id: 'user-1',
				full_name: 'Original Name',
				phone: '+14805550100',
				blood_type: 'O+',
				allergies: 'Latex',
				medication: 'Aspirin'
			}
		],
		emergency_contacts: [
			{
				id: 10,
				profile_id: 'user-1',
				contact_name: 'Keep Contact',
				contact_phone: '+14805550199',
				contact_relationship: 'Spouse'
			},
			{
				id: 11,
				profile_id: 'user-1',
				contact_name: 'Delete Candidate',
				contact_phone: '+14805550188',
				contact_relationship: 'Sibling'
			}
		],
		sms_subscriptions: [
			{
				id: 25,
				user_id: 'user-1',
				phone_e164: '+14805550100',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			}
		],
		sms_consent_events: [],
		sms_outbox: [],
		sms_threads: [],
		sms_thread_members: []
	};

	const unifiedRequestBody = {
		full_name: 'Mutated Name',
		phone: '(480) 555-0155',
		bio: 'Mutated Bio',
		location: 'Tempe, AZ',
		interests: ['Gravel rides'],
		recommendation_focus: ['rides'],
		safety: {
			full_name: 'Mutated Responder Name',
			phone: '(480) 555-0155',
			blood_type: 'AB-',
			allergies: 'Penicillin',
			medication: 'Albuterol',
			emergency_contacts: [
				{
					id: 10,
					contact_name: 'Mutated Contact',
					contact_phone: '(480) 555-0177',
					contact_relationship: 'Partner'
				},
				{
					id: null,
					contact_name: 'Brand New Contact',
					contact_phone: '(480) 555-0166',
					contact_relationship: 'Friend'
				}
			]
		},
		sms: {
			use_separate_phone: true,
			phone: '(602) 555-0144',
			sms_consent: true,
			ride_reminders: true,
			volunteer_reminders: false,
			admin_messages: true,
			bike_valet_messages: false
		}
	};

	/** @type {Array<{ stage: 'sms_consent_events' | 'sms_outbox' | 'road_id_profiles' | 'emergency_contacts' | 'profiles', expectedStatus: number }>} */
	const failureStages = [
		{ stage: 'sms_consent_events', expectedStatus: 500 },
		{ stage: 'sms_outbox', expectedStatus: 500 },
		{ stage: 'road_id_profiles', expectedStatus: 500 },
		{ stage: 'emergency_contacts', expectedStatus: 500 },
		{ stage: 'profiles', expectedStatus: 500 }
	];

	for (const { stage, expectedStatus } of failureStages) {
		const db = createWorkspaceMockSupabase({
			tables: baselineTables,
			failRpcStage: stage
		});
		const expectedState = structuredClone(db.state);

		const response = await putProfileEndpoint(
			{
				cookies: {},
				fetch: globalThis.fetch,
				request: new Request('https://3fp.org/api/profile', {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(unifiedRequestBody)
				})
			},
			{
				getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: db }),
				getSmsServiceClient: () => db,
				hasSmsInboxAccess: async () => false,
				geocodeFn: async () => [{ label: 'Tempe, AZ', latitude: 33.4255, longitude: -111.94 }]
			}
		);

		assert.equal(
			response.status,
			expectedStatus,
			`Expected HTTP ${expectedStatus} on ${stage} failure`
		);
		const payload = await response.json();
		assert.equal(typeof payload.error, 'string');
		assert.deepEqual(
			db.state,
			expectedState,
			`Expected 100% of prior state preserved when ${stage} fails`
		);
	}

	// Concurrent 23505 unique SMS phone conflict inside the RPC returns HTTP 409 and preserves prior state
	const dbConflict = createWorkspaceMockSupabase({
		tables: baselineTables,
		failRpcStage: 'sms_unique_conflict'
	});
	const expectedConflictState = structuredClone(dbConflict.state);
	const conflictResponse = await putProfileEndpoint(
		{
			cookies: {},
			fetch: globalThis.fetch,
			request: new Request('https://3fp.org/api/profile', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(unifiedRequestBody)
			})
		},
		{
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbConflict }),
			getSmsServiceClient: () => dbConflict,
			hasSmsInboxAccess: async () => false,
			geocodeFn: async () => []
		}
	);
	assert.equal(conflictResponse.status, 409);
	assert.deepEqual(dbConflict.state, expectedConflictState);

	// Missing service_role client never falls back to authenticated `supabase` (even without SMS)
	const dbAuthOnly = createWorkspaceMockSupabase({ tables: baselineTables });
	const missingServiceResponse = await putProfileEndpoint(
		{
			cookies: {},
			fetch: globalThis.fetch,
			request: new Request('https://3fp.org/api/profile', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					full_name: 'No Service Role Save',
					phone: '(480) 555-0155'
				})
			})
		},
		{
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbAuthOnly }),
			getSmsServiceClient: () => null,
			hasSmsInboxAccess: async () => false,
			geocodeFn: async () => []
		}
	);
	assert.equal(missingServiceResponse.status, 503);
	assert.equal(
		dbAuthOnly.operations.some((op) => op.kind === 'rpc'),
		false,
		'Authenticated request client must never invoke save_unified_profile_workspace RPC'
	);
	assert.deepEqual(dbAuthOnly.state, expectedConflictState);

	// Cross-user body.user_id spoofing is rejected with HTTP 403 and zero writes
	const spoofUserResponse = await putProfileEndpoint(
		{
			cookies: {},
			fetch: globalThis.fetch,
			request: new Request('https://3fp.org/api/profile', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					user_id: 'other-user-id',
					full_name: 'Spoofed Name'
				})
			})
		},
		{
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbAuthOnly }),
			getSmsServiceClient: () => dbAuthOnly,
			hasSmsInboxAccess: async () => false,
			geocodeFn: async () => []
		}
	);
	assert.equal(spoofUserResponse.status, 403);
	assert.deepEqual(dbAuthOnly.state, expectedConflictState);

	// Unapplied RPC migration (PGRST202 / 42883) maps cleanly to HTTP 503 with zero partial writes
	const unmigratedServiceClient = {
		...dbAuthOnly,
		async rpc() {
			return {
				data: null,
				error: {
					code: 'PGRST202',
					message: 'Could not find the function public.save_unified_profile_workspace'
				}
			};
		}
	};
	const unmigratedResponse = await putProfileEndpoint(
		{
			cookies: {},
			fetch: globalThis.fetch,
			request: new Request('https://3fp.org/api/profile', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					full_name: 'Before Migration Rollout',
					phone: '(480) 555-0155'
				})
			})
		},
		{
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbAuthOnly }),
			getSmsServiceClient: () => unmigratedServiceClient,
			hasSmsInboxAccess: async () => false,
			geocodeFn: async () => []
		}
	);
	assert.equal(unmigratedResponse.status, 503);
	const unmigratedPayload = await unmigratedResponse.json();
	assert.equal(unmigratedPayload.error, 'Profile save service is temporarily unavailable.');
	assert.deepEqual(dbAuthOnly.state, expectedConflictState);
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

	// Sticky primary save bar and direct Save now button inside unsaved Emergency ID banner
	assert.match(source, /id="profile-sticky-save-bar"/);
	assert.match(source, /id="profile-unified-save-button"/);
	assert.equal((source.match(/onclick=\{saveProfile\}/g) || []).length, 2);

	// Stale linear numerals, Section 01 copy, duplicate hero jump link, and Jump to Save removed
	assert.doesNotMatch(source, /Section 01/);
	assert.doesNotMatch(
		source,
		/Jump to Emergency ID &amp; Bracelets|Jump to Emergency ID & Bracelets/
	);
	assert.doesNotMatch(source, /Jump to Save/);
	assert.doesNotMatch(source, /04 · Optional notifications/);
	assert.doesNotMatch(source, />\s*0[1235]\s*</);

	// Interactive readiness tiles map to target tabs and section anchors
	assert.match(
		source,
		/discovery:\s*\{\s*tab:\s*'profile',\s*scrollToId:\s*'essentials-heading'\s*\}/
	);
	assert.match(source, /medical:\s*\{\s*tab:\s*'road-id',\s*scrollToId:\s*'road-id-medical'\s*\}/);
	assert.match(
		source,
		/contacts:\s*\{\s*tab:\s*'road-id',\s*scrollToId:\s*'road-id-contacts'\s*\}/
	);
	assert.match(
		source,
		/bracelets:\s*\{\s*tab:\s*'road-id',\s*scrollToId:\s*'road-id-bracelets'\s*\}/
	);
	assert.match(source, /<button[\s\S]*?data-readiness-pillar=\{pillar\.key\}/);
	assert.match(source, /id="essentials-heading"/);
	assert.match(source, /id="road-id-medical"/);
	assert.match(source, /id="road-id-contacts"/);
	assert.match(source, /id="road-id-bracelets"/);

	// Four peer saveProfile forms with sr-only submit buttons and separate sibling bracelet claim form
	assert.equal((source.match(/onsubmit=\{saveProfile\}/g) || []).length, 4);
	assert.equal((source.match(/<button type="submit" class="sr-only"/g) || []).length, 4);
	assert.equal((source.match(/onsubmit=\{handleClaimBracelet\}/g) || []).length, 1);

	// Verify AST has zero nested <form> elements
	const countNestedForms = (node, insideForm = false) => {
		if (!node || typeof node !== 'object') return 0;
		const isForm = node.type === 'RegularElement' && node.name === 'form';
		let nested = isForm && insideForm ? 1 : 0;
		const nextInside = insideForm || isForm;
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (const child of value) nested += countNestedForms(child, nextInside);
			} else if (value && typeof value === 'object' && typeof value.type === 'string') {
				nested += countNestedForms(value, nextInside);
			}
		}
		return nested;
	};
	assert.equal(
		countNestedForms(ast.fragment),
		0,
		'Profile workspace must not nest <form> elements'
	);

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

test('remaining service_role server paths validate standalone SMS preferences, avatar paths/URLs, and safety phone payloads', async () => {
	// 1. validateSafetyPayload rejects script/alpha characters in 10-digit strings and non-string scalar fields
	const badEmergencyPhone = validateSafetyPayload({
		safety: { phone: '4805550101<script>' }
	});
	assert.equal(badEmergencyPhone.ok, false);
	if (!badEmergencyPhone.ok) assert.match(badEmergencyPhone.error, /valid phone/i);

	const badContactPhone = validateSafetyPayload({
		emergency_contacts: [{ contact_name: 'Jordan', contact_phone: '4805550101abc' }]
	});
	assert.equal(badContactPhone.ok, false);
	if (!badContactPhone.ok) assert.match(badContactPhone.error, /valid phone/i);

	const badMedicalType = validateSafetyPayload({
		blood_type: /** @type {any} */ (123)
	});
	assert.equal(badMedicalType.ok, false);
	if (!badMedicalType.ok) assert.match(badMedicalType.error, /valid blood type/i);

	// 2. validateSmsPreferencesMutation & PUT /api/sms/preferences reject spoofed user_id, array payloads, non-string phone, and unknown consent source
	const spoofedSmsUser = await validateSmsPreferencesMutation({
		body: { user_id: 'other-user', phone: '(480) 555-0101' },
		userId: 'user-1'
	});
	assert.equal(spoofedSmsUser.ok, false);
	if (!spoofedSmsUser.ok) assert.equal(spoofedSmsUser.status, 403);

	const badSmsSource = await validateSmsPreferencesMutation({
		body: { phone: '(480) 555-0101', source: 'spoofed-source' },
		userId: 'user-1'
	});
	assert.equal(badSmsSource.ok, false);
	if (!badSmsSource.ok) assert.equal(badSmsSource.status, 400);

	const badSmsPhoneType = await validateSmsPreferencesMutation({
		body: { phone: 4805550101 },
		userId: 'user-1'
	});
	assert.equal(badSmsPhoneType.ok, false);
	if (!badSmsPhoneType.ok) assert.equal(badSmsPhoneType.status, 400);

	const dbSms = createWorkspaceMockSupabase({ tables: {} });
	const arraySmsResponse = await putSmsPreferencesEndpoint(
		/** @type {any} */ ({
			cookies: {},
			request: new Request('https://3fp.org/api/sms/preferences', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(['not-an-object'])
			})
		}),
		/** @type {any} */ ({
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbSms }),
			getSmsServiceClient: () => dbSms,
			hasSmsInboxAccess: async () => false
		})
	);
	assert.equal(arraySmsResponse.status, 400);

	const crossUserSmsResponse = await putSmsPreferencesEndpoint(
		/** @type {any} */ ({
			cookies: {},
			request: new Request('https://3fp.org/api/sms/preferences', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ user_id: 'user-2', phone: '(480) 555-0101' })
			})
		}),
		/** @type {any} */ ({
			getActivityClient: async () => ({ user: { id: 'user-1' }, supabase: dbSms }),
			getSmsServiceClient: () => dbSms,
			hasSmsInboxAccess: async () => false
		})
	);
	assert.equal(crossUserSmsResponse.status, 403);

	// 3. Avatar upload/removal rejects traversal user IDs, unsupported extensions, missing profileClient, and non-http(s) URLs
	const badOwnerUpload = await uploadAndPersistAvatar({
		userId: '../other-user',
		profileClient: dbSms,
		storageClient: dbSms,
		optimized: { buffer: Buffer.from('x'), contentType: 'image/webp', extension: 'webp' }
	});
	assert.equal(badOwnerUpload.ok, false);
	assert.equal(badOwnerUpload.status, 400);

	const badExtUpload = await uploadAndPersistAvatar({
		userId: 'user-1',
		profileClient: dbSms,
		storageClient: dbSms,
		optimized: { buffer: Buffer.from('<svg/>'), contentType: 'image/svg+xml', extension: 'svg' }
	});
	assert.equal(badExtUpload.ok, false);
	assert.equal(badExtUpload.status, 400);

	const missingProfileClientRemove = await removePersistedAvatar({
		userId: 'user-1',
		profileClient: null,
		storageClient: dbSms
	});
	assert.equal(missingProfileClientRemove.ok, false);
	assert.equal(missingProfileClientRemove.status, 400);

	const nonHttpStorageClient = {
		...dbSms,
		storage: {
			from(bucket) {
				const inner = dbSms.storage.from(bucket);
				return {
					...inner,
					getPublicUrl() {
						return { data: { publicUrl: 'javascript:alert(1)' } };
					}
				};
			}
		}
	};
	const nonHttpUpload = await uploadAndPersistAvatar({
		userId: 'user-1',
		profileClient: dbSms,
		storageClient: nonHttpStorageClient,
		optimized: { buffer: Buffer.from('x'), contentType: 'image/webp', extension: 'webp' }
	});
	assert.equal(nonHttpUpload.ok, false);
	assert.equal(nonHttpUpload.status, 500);
	assert.equal(dbSms.storedObjects.has('profiles/user-1/avatar.webp'), false);
});

test('reconcileProfileSaveResponse applies server normalization when clean and preserves post-submit edits + dirty state when modified mid-request', () => {
	const submittedDraft = cloneProfileWorkspaceDraft({
		fullName: 'Maya Chen',
		phone: '4805550101',
		avatarUrl: 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u1/a.webp',
		bio: 'Submitted commuter bio',
		location: 'Tempe, AZ',
		locationConfirmation: '',
		interests: ['Road riding'],
		recommendationFocus: ['rides'],
		hasSmsSubscription: false,
		smsStatus: 'paused',
		smsPhoneOverridden: false,
		customSmsPhone: '',
		smsConsent: true,
		smsRideReminders: true,
		smsVolunteerReminders: false,
		smsAdminMessages: false,
		smsBikeValetMessages: false,
		baselineSmsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		emergencyIdentityOverridden: false,
		overrideEmergencyName: '',
		overrideEmergencyPhone: '',
		emergencyBloodType: 'O+',
		emergencyAllergies: 'Penicillin',
		emergencyMedication: 'asprin',
		customInterest: '',
		customAllergyInput: '',
		customMedicationInput: '',
		emergencyContacts: [
			{
				id: 11,
				contact_name: 'Jordan Chen',
				contact_phone: '4805550111',
				contact_relationship: 'Spouse'
			}
		],
		newContact: {
			contact_name: 'Taylor Diaz',
			contact_phone: '4805550122',
			contact_relationship: 'Friend'
		},
		linkedCodes: [{ code: 'BAND01' }]
	});

	const serverPayload = {
		profile: {
			full_name: 'Maya Chen',
			phone: '+14805550101',
			avatar_url: 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u1/a.webp',
			bio: 'Submitted commuter bio'
		},
		context: {
			location: 'Tempe, AZ',
			home_location: { label: 'Tempe, Maricopa County, AZ', latitude: 33.4255, longitude: -111.94 },
			interests: ['Road riding'],
			recommendation_focus: ['rides']
		},
		roadIdProfile: {
			full_name: 'Maya Chen',
			phone: '+14805550101'
		},
		safetyProfile: {
			blood_type: 'O+',
			allergies: 'Penicillin',
			medication: 'Aspirin'
		},
		emergencyContacts: [
			{
				id: 11,
				contact_name: 'Jordan Chen',
				contact_phone: '+14805550111',
				contact_relationship: 'Spouse'
			},
			{
				id: 25,
				contact_name: 'Taylor Diaz',
				contact_phone: '+14805550122',
				contact_relationship: 'Friend'
			}
		],
		linkedCodes: [{ code: 'BAND01' }],
		smsPreferences: {
			phone: '+14805550101',
			status: 'active',
			ride_reminders: true,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		hasSmsSubscription: true
	};

	// 1. No edits made after submit -> server-normalized fields apply cleanly and workspace is clean
	const cleanReconciled = reconcileProfileSaveResponse({
		submittedDraft,
		liveDraft: submittedDraft,
		payload: serverPayload
	});
	assert.equal(cleanReconciled.hasUnsavedChanges, false);
	assert.equal(cleanReconciled.liveSnapshot, cleanReconciled.savedSnapshot);
	assert.equal(cleanReconciled.nextDraft.phone, '(480) 555-0101');
	assert.equal(cleanReconciled.nextDraft.emergencyMedication, 'Aspirin');
	assert.equal(cleanReconciled.nextDraft.locationConfirmation, 'Tempe, Maricopa County, AZ');
	assert.equal(cleanReconciled.nextDraft.emergencyIdentityOverridden, false);
	assert.equal(cleanReconciled.nextDraft.emergencyContacts.length, 2);
	assert.equal(cleanReconciled.nextDraft.emergencyContacts[1].id, 25);
	assert.deepEqual(cleanReconciled.nextDraft.newContact, {
		contact_name: '',
		contact_phone: '',
		contact_relationship: ''
	});

	// 2. Edits made while request is in flight -> live edits survive, untouched fields normalize,
	//    Emergency ID override does NOT falsely enable when fullName changed mid-flight, and dirty state survives
	const midFlightLiveDraft = {
		...cloneProfileWorkspaceDraft(submittedDraft),
		fullName: 'Maya Chen-Rivera',
		bio: 'Edited while save was still in flight',
		interests: ['Road riding', 'Gravel'],
		customInterest: 'Night photography',
		smsVolunteerReminders: true,
		emergencyAllergies: 'Penicillin, Latex',
		emergencyContacts: [
			{
				id: 11,
				contact_name: 'Jordan Chen',
				contact_phone: '(480) 555-0199',
				contact_relationship: 'Spouse'
			}
		],
		newContact: {
			contact_name: 'Sam Patel',
			contact_phone: '(602) 555-0144',
			contact_relationship: 'Neighbor'
		}
	};

	const dirtyReconciled = reconcileProfileSaveResponse({
		submittedDraft,
		liveDraft: midFlightLiveDraft,
		payload: serverPayload
	});

	assert.equal(dirtyReconciled.hasUnsavedChanges, true);
	assert.notEqual(dirtyReconciled.liveSnapshot, dirtyReconciled.savedSnapshot);
	assert.equal(
		dirtyReconciled.savedSnapshot,
		serializeProfileWorkspaceDraft(dirtyReconciled.savedDraft)
	);
	assert.equal(dirtyReconciled.nextDraft.bio, 'Edited while save was still in flight');
	assert.equal(dirtyReconciled.nextDraft.fullName, 'Maya Chen-Rivera');
	assert.equal(dirtyReconciled.nextDraft.emergencyIdentityOverridden, false);
	assert.deepEqual(dirtyReconciled.nextDraft.interests, ['Road riding', 'Gravel']);
	assert.equal(dirtyReconciled.nextDraft.customInterest, 'Night photography');
	assert.equal(dirtyReconciled.nextDraft.smsVolunteerReminders, true);
	assert.equal(dirtyReconciled.nextDraft.emergencyAllergies, 'Penicillin, Latex');
	// Untouched fields still receive server normalization
	assert.equal(dirtyReconciled.nextDraft.phone, '(480) 555-0101');
	assert.equal(dirtyReconciled.nextDraft.emergencyMedication, 'Aspirin');
	// Both the mid-flight contact edit AND the previously submitted newContact (id: 25) survive, plus the new mid-flight draft
	assert.equal(dirtyReconciled.nextDraft.emergencyContacts.length, 2);
	assert.equal(dirtyReconciled.nextDraft.emergencyContacts[0].contact_phone, '(480) 555-0199');
	assert.equal(dirtyReconciled.nextDraft.emergencyContacts[1].id, 25);
	assert.equal(dirtyReconciled.nextDraft.emergencyContacts[1].contact_name, 'Taylor Diaz');
	assert.deepEqual(dirtyReconciled.nextDraft.newContact, {
		contact_name: 'Sam Patel',
		contact_phone: '(602) 555-0144',
		contact_relationship: 'Neighbor'
	});

	// 3. Staging the already-submitted newContact into emergencyContacts mid-flight adopts its new ID without duplicating
	const stagedMidFlightDraft = {
		...cloneProfileWorkspaceDraft(submittedDraft),
		emergencyContacts: [
			...cloneProfileWorkspaceDraft(submittedDraft).emergencyContacts,
			{
				id: null,
				contact_name: 'Taylor Diaz',
				contact_phone: '(480) 555-0122',
				contact_relationship: 'Friend'
			}
		],
		newContact: {
			contact_name: '',
			contact_phone: '',
			contact_relationship: ''
		}
	};
	const stagedMidFlightReconciled = reconcileProfileSaveResponse({
		submittedDraft,
		liveDraft: stagedMidFlightDraft,
		payload: serverPayload
	});
	assert.equal(stagedMidFlightReconciled.nextDraft.emergencyContacts.length, 2);
	assert.equal(stagedMidFlightReconciled.nextDraft.emergencyContacts[0].id, 11);
	assert.equal(
		stagedMidFlightReconciled.nextDraft.emergencyContacts[0].contact_phone,
		'(480) 555-0111'
	);
	assert.equal(stagedMidFlightReconciled.nextDraft.emergencyContacts[1].id, 25);
	assert.equal(stagedMidFlightReconciled.hasUnsavedChanges, false);
});

test('avatar, volunteer-sync, and partial workspace saves preserve unchanged legacy invalid emergency_contact_phone values', async () => {
	const legacyUserId = '11111111-2222-4333-8444-555555555555';
	const legacyDb = createWorkspaceMockSupabase({
		tables: {
			profiles: [
				{
					id: 'prof-legacy-1',
					user_id: legacyUserId,
					full_name: 'Legacy Rider',
					email: 'legacy@example.com',
					phone: '555-legacy',
					bio: 'Original bio',
					avatar_url: null,
					emergency_contact_name: 'Front Desk',
					emergency_contact_phone: 'ext 404 / call desk',
					metadata: {}
				}
			]
		}
	});

	// Wrap `from('profiles').update(...)` to mimic change-gated PostgreSQL trigger validation:
	// fail if a caller explicitly sends an invalid emergency_contact_phone that differs from OLD.
	const baseFrom = legacyDb.from.bind(legacyDb);
	legacyDb.from = (table) => {
		const builder = baseFrom(table);
		if (table !== 'profiles') return builder;
		const origUpdate = builder.update.bind(builder);
		builder.update = (payload) => {
			if (
				payload &&
				Object.prototype.hasOwnProperty.call(payload, 'emergency_contact_phone') &&
				payload.emergency_contact_phone !== 'ext 404 / call desk' &&
				payload.emergency_contact_phone !== null &&
				!/^\+[1-9][0-9]{6,14}$/.test(String(payload.emergency_contact_phone))
			) {
				throw new Error('violates check constraint "profiles_emergency_phone_format_check"');
			}
			return origUpdate(payload);
		};
		return builder;
	};

	const avatarUploadResult = await uploadAndPersistAvatar({
		userId: legacyUserId,
		profileClient: legacyDb,
		storageClient: legacyDb,
		optimized: { buffer: Buffer.from('webp-bytes'), contentType: 'image/webp', extension: 'webp' }
	});
	assert.equal(avatarUploadResult.ok, true);
	if (!avatarUploadResult.ok) throw new Error('Expected avatar upload to succeed');
	assert.equal(legacyDb.state.profiles[0].emergency_contact_phone, 'ext 404 / call desk');

	const partialSaveResult = await saveUnifiedProfileWorkspace({
		userId: legacyUserId,
		supabase: legacyDb,
		serviceSupabase: legacyDb,
		geocodeFn: async () => [],
		body: {
			full_name: 'Legacy Rider Updated',
			bio: 'Bio updated without touching contacts',
			avatar_url: avatarUploadResult.url
		}
	});
	assert.equal(partialSaveResult.ok, true);
	assert.equal(legacyDb.state.profiles[0].bio, 'Bio updated without touching contacts');
	assert.equal(legacyDb.state.profiles[0].emergency_contact_phone, 'ext 404 / call desk');

	const syncResult = await syncVolunteerContactToProfile(legacyDb, legacyUserId, {
		fullName: 'Legacy Volunteer Synced'
	});
	assert.equal(syncResult.profile?.full_name, 'Legacy Volunteer Synced');
	assert.equal(legacyDb.state.profiles[0].full_name, 'Legacy Volunteer Synced');
	assert.equal(legacyDb.state.profiles[0].emergency_contact_phone, 'ext 404 / call desk');
	assert.equal(legacyDb.state.emergency_contacts.length, 0);

	const avatarRemoveResult = await removePersistedAvatar({
		userId: legacyUserId,
		profileClient: legacyDb,
		storageClient: legacyDb
	});
	assert.equal(avatarRemoveResult.ok, true);
	assert.equal(legacyDb.state.profiles[0].avatar_url, null);
	assert.equal(legacyDb.state.profiles[0].emergency_contact_phone, 'ext 404 / call desk');
});

test('supports direct SMS mobile phone entry on #panel-sms when primary phone is empty without tab errors on non-SMS saves', async () => {
	// 1. Saving non-SMS profile edits when primary phone is empty produces no SMS tab errors.
	const profileOnlyValidation = validateUnifiedProfileForm({
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '',
		hasSmsSubscription: false,
		smsConsent: false,
		smsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		baselineSmsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		}
	});
	assert.deepEqual(profileOnlyValidation, { ok: true });

	// 2. Malformed direct SMS number on #panel-sms targets the sms tab.
	const invalidSmsValidation = validateUnifiedProfileForm({
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '12345',
		hasSmsSubscription: false,
		smsConsent: true,
		smsCategories: { ride_reminders: true },
		baselineSmsCategories: { ride_reminders: false }
	});
	assert.equal(invalidSmsValidation.ok, false);
	if (!invalidSmsValidation.ok) {
		assert.equal(invalidSmsValidation.targetTab, 'sms');
		assert.match(invalidSmsValidation.error, /valid SMS mobile number/i);
	}

	// 3. Valid direct SMS number on #panel-sms passes validation and marks draft dirty.
	const baselineEmptySnapshot = serializeProfileWorkspaceDraft({
		fullName: 'Riley NoPhone',
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: ''
	});
	const typedSmsSnapshot = serializeProfileWorkspaceDraft({
		fullName: 'Riley NoPhone',
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '(480) 555-0149'
	});
	assert.notEqual(baselineEmptySnapshot, typedSmsSnapshot);

	const directSmsValidation = validateUnifiedProfileForm({
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '(480) 555-0149',
		hasSmsSubscription: false,
		smsConsent: true,
		smsCategories: { volunteer_reminders: true, admin_messages: true },
		baselineSmsCategories: { volunteer_reminders: false, admin_messages: false }
	});
	assert.deepEqual(directSmsValidation, { ok: true });

	// 4. Unified save persists SMS subscription while keeping profiles.phone empty and reconciles cleanly.
	const directSmsUserId = '22222222-3333-4444-8555-666666666666';
	const db = createWorkspaceMockSupabase({
		tables: {
			profiles: [
				{
					id: 'prof-nophone-1',
					user_id: directSmsUserId,
					full_name: 'Riley NoPhone',
					email: 'riley@example.com',
					phone: null,
					bio: '',
					avatar_url: null,
					metadata: {}
				}
			]
		}
	});

	const saveResult = await saveUnifiedProfileWorkspace({
		userId: directSmsUserId,
		supabase: db,
		serviceSupabase: db,
		geocodeFn: async () => [],
		body: {
			full_name: 'Riley NoPhone',
			phone: '',
			sms: {
				use_separate_phone: true,
				phone: '(480) 555-0149',
				sms_consent: true,
				ride_reminders: false,
				volunteer_reminders: true,
				admin_messages: true,
				bike_valet_messages: false,
				source: 'profile'
			}
		}
	});
	assert.equal(saveResult.ok, true);
	if (!saveResult.ok || !saveResult.smsPreferences) {
		throw new Error('Expected unified SMS save without primary phone to succeed');
	}
	assert.equal(db.state.profiles[0].phone, null);
	assert.equal(saveResult.smsPreferences.phone, '+14805550149');
	assert.equal(saveResult.smsPreferences.status, 'active');
	assert.equal(saveResult.smsPreferences.volunteer_reminders, true);
	assert.equal(saveResult.smsPreferences.admin_messages, true);

	const submittedDraft = {
		fullName: 'Riley NoPhone',
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '(480) 555-0149',
		smsConsent: true,
		smsRideReminders: false,
		smsVolunteerReminders: true,
		smsAdminMessages: true,
		smsBikeValetMessages: false
	};
	const reconciled = reconcileProfileSaveResponse({
		submittedDraft,
		liveDraft: submittedDraft,
		payload: saveResult
	});
	assert.equal(reconciled.nextDraft.phone, '');
	assert.equal(reconciled.nextDraft.smsPhoneOverridden, true);
	assert.equal(reconciled.nextDraft.customSmsPhone, '(480) 555-0149');
	assert.equal(reconciled.hasUnsavedChanges, false);
});

test('validateUnifiedProfileForm returns exact targetFieldId for every invalid field and mobile /profile + SMS templates preserve guardrails', () => {
	const badPrimaryPhone = validateUnifiedProfileForm({ phone: '123' });
	assert.equal(badPrimaryPhone.ok, false);
	if (!badPrimaryPhone.ok) {
		assert.equal(badPrimaryPhone.error, 'Enter a valid phone number on the Profile tab.');
		assert.equal(badPrimaryPhone.targetTab, 'profile');
		assert.equal(badPrimaryPhone.targetFieldId, 'profile-phone');
	}

	const missingSmsPhone = validateUnifiedProfileForm({
		phone: '',
		smsPhoneOverridden: false,
		customSmsPhone: '',
		hasSmsSubscription: false,
		smsConsent: true,
		smsCategories: { ride_reminders: true },
		baselineSmsCategories: { ride_reminders: false }
	});
	assert.equal(missingSmsPhone.ok, false);
	if (!missingSmsPhone.ok) {
		assert.equal(missingSmsPhone.targetTab, 'sms');
		assert.equal(missingSmsPhone.targetFieldId, 'sms-mobile-phone');
	}

	const missingSmsConsent = validateUnifiedProfileForm({
		phone: '(480) 555-0199',
		smsPhoneOverridden: false,
		hasSmsSubscription: false,
		smsConsent: false,
		smsCategories: { ride_reminders: true },
		baselineSmsCategories: { ride_reminders: false }
	});
	assert.equal(missingSmsConsent.ok, false);
	if (!missingSmsConsent.ok) {
		assert.equal(missingSmsConsent.targetTab, 'sms');
		assert.equal(missingSmsConsent.targetFieldId, 'sms-consent-checkbox');
	}

	const badEmergencyOverridePhone = validateUnifiedProfileForm({
		phone: '(480) 555-0199',
		emergencyPhoneOverridden: true,
		emergencyPhone: '555'
	});
	assert.equal(badEmergencyOverridePhone.ok, false);
	if (!badEmergencyOverridePhone.ok) {
		assert.equal(badEmergencyOverridePhone.targetTab, 'road-id');
		assert.equal(badEmergencyOverridePhone.targetFieldId, 'emergency-override-phone');
	}

	const missingExistingContactName = validateUnifiedProfileForm({
		emergencyContacts: [
			{ contact_name: '', contact_phone: '(480) 555-0111', contact_relationship: '' }
		]
	});
	assert.equal(missingExistingContactName.ok, false);
	if (!missingExistingContactName.ok) {
		assert.equal(missingExistingContactName.targetTab, 'road-id');
		assert.equal(missingExistingContactName.targetFieldId, 'emergency-contact-0-name');
	}

	const badExistingContactPhone = validateUnifiedProfileForm({
		emergencyContacts: [
			{ contact_name: 'Jordan', contact_phone: '999', contact_relationship: 'Partner' }
		]
	});
	assert.equal(badExistingContactPhone.ok, false);
	if (!badExistingContactPhone.ok) {
		assert.equal(badExistingContactPhone.targetTab, 'road-id');
		assert.equal(badExistingContactPhone.targetFieldId, 'emergency-contact-0-phone');
	}

	const missingDraftContactName = validateUnifiedProfileForm({
		newContact: { contact_name: '', contact_phone: '(480) 555-0111', contact_relationship: '' }
	});
	assert.equal(missingDraftContactName.ok, false);
	if (!missingDraftContactName.ok) {
		assert.equal(missingDraftContactName.targetTab, 'road-id');
		assert.equal(missingDraftContactName.targetFieldId, 'new-emergency-contact-name');
	}

	const missingDraftContactPhone = validateUnifiedProfileForm({
		newContact: { contact_name: 'Jordan', contact_phone: '', contact_relationship: '' }
	});
	assert.equal(missingDraftContactPhone.ok, false);
	if (!missingDraftContactPhone.ok) {
		assert.equal(missingDraftContactPhone.targetTab, 'road-id');
		assert.equal(missingDraftContactPhone.targetFieldId, 'new-emergency-contact-phone');
	}

	const profileSource = fs.readFileSync(path.resolve('src/routes/profile/+page.svelte'), 'utf8');
	const tablistIdx = profileSource.indexOf('role="tablist"');
	const readinessIdx = profileSource.indexOf('Signals Ready');
	assert.ok(
		tablistIdx > 0 && readinessIdx > tablistIdx,
		'Mobile DOM order places tablist before readiness'
	);
	assert.match(
		profileSource,
		/const pinSaveBar = \$derived\(Boolean\(hasUnsavedChanges \|\| saving \|\| saveError\)\)/
	);
	assert.match(profileSource, /pinSaveBar \? 'sticky bottom-0 z-30' : ''/);

	const sheetSource = fs.readFileSync(
		path.resolve('src/lib/components/sms/SmsPreferencesSheet.svelte'),
		'utf8'
	);
	const inlineSource = fs.readFileSync(
		path.resolve('src/lib/components/sms/SmsInlineSection.svelte'),
		'utf8'
	);
	for (const s of [sheetSource, inlineSource]) {
		assert.doesNotMatch(s, /\brounded-/);
		assert.doesNotMatch(s, /\bbackdrop-blur\b/);
	}
	assert.match(sheetSource, /\bacquireDocumentScrollLock\b/);
	assert.match(sheetSource, /releaseScrollLock\s*=\s*acquireDocumentScrollLock\(\)/);
	assert.match(sheetSource, /function unlockDocumentScroll\(\)\s*\{\s*releaseScrollLock\?\.\(\);/);
	assert.match(sheetSource, /onclose=\{handleDialogClose\}/);
	assert.match(
		sheetSource,
		/async function handleDialogClose\(\)\s*\{\s*unlockDocumentScroll\(\);/
	);
	assert.match(sheetSource, /oncancel=\{unlockDocumentScroll\}/);
	assert.match(sheetSource, /onDestroy\(\(\)\s*=>\s*\{\s*unlockDocumentScroll\(\);\s*\}\);/);
});

test('all 30 paused and unsubscribed SMS category states save medical and profile edits with HTTP 200, skip SMS writes, and preserve categories for inbound START', async () => {
	const categoryKeys = [
		'ride_reminders',
		'volunteer_reminders',
		'admin_messages',
		'bike_valet_messages'
	];

	let verifiedStates = 0;
	for (const status of /** @type {const} */ (['paused', 'unsubscribed'])) {
		for (let mask = 1; mask <= 15; mask += 1) {
			verifiedStates += 1;
			const storedCategories = {
				ride_reminders: Boolean(mask & 1),
				volunteer_reminders: Boolean(mask & 2),
				admin_messages: Boolean(mask & 4),
				bike_valet_messages: Boolean(mask & 8)
			};
			const userId = `user-${status}-${mask}`;
			const phoneE164 = `+1480555${String(1000 + verifiedStates).slice(-4)}`;

			const db = createWorkspaceMockSupabase({
				tables: {
					profiles: [
						{
							id: verifiedStates,
							user_id: userId,
							full_name: 'Alex Rider',
							email: 'alex@3fp.org',
							phone: phoneE164,
							bio: 'Before bio',
							metadata: {}
						}
					],
					road_id_profiles: [
						{
							user_id: userId,
							full_name: null,
							phone: null,
							blood_type: 'O+',
							allergies: 'None known',
							medication: 'None known'
						}
					],
					emergency_contacts: [],
					sms_subscriptions: [
						{
							id: 500 + verifiedStates,
							user_id: userId,
							phone_e164: phoneE164,
							status,
							...storedCategories,
							consent_version: '2026-09-23',
							opted_in_at: '2026-10-01T00:00:00.000Z',
							opted_out_at: '2026-10-15T00:00:00.000Z'
						}
					]
				}
			});

			// Hydrate client workspace seed from server row
			const seed = buildProfileServerSeed(
				{
					currentUser: { id: userId, email: 'alex@3fp.org', user_metadata: {} },
					profile: db.state.profiles[0],
					roadIdProfile: db.state.road_id_profiles[0],
					hasSmsSubscription: true,
					smsPreferences: {
						phone: phoneE164,
						status,
						...storedCategories
					},
					emergencyContacts: [],
					linkedCodes: []
				},
				{ resolveEmergencyIdentity: resolveEmergencyIdentityState }
			);

			for (const key of categoryKeys) {
				assert.equal(seed.baselineSmsCategories[key], false);
			}
			assert.equal(seed.smsConsent, false);
			assert.equal(seed.smsRideReminders, false);
			assert.equal(seed.smsVolunteerReminders, false);
			assert.equal(seed.smsAdminMessages, false);
			assert.equal(seed.smsBikeValetMessages, false);

			const clientValidation = validateUnifiedProfileForm({
				phone: seed.phone,
				smsPhoneOverridden: seed.smsPhoneOverridden,
				customSmsPhone: seed.customSmsPhone,
				hasSmsSubscription: seed.hasSmsSubscription,
				smsStatus: seed.smsStatus,
				smsConsent: seed.smsConsent,
				smsCategories: {
					ride_reminders: seed.smsRideReminders,
					volunteer_reminders: seed.smsVolunteerReminders,
					admin_messages: seed.smsAdminMessages,
					bike_valet_messages: seed.smsBikeValetMessages
				},
				baselineSmsCategories: seed.baselineSmsCategories,
				emergencyNameOverridden: false,
				emergencyPhoneOverridden: false,
				emergencyFullName: seed.fullName,
				emergencyPhone: seed.phone,
				emergencyContacts: [],
				newContact: {
					contact_name: 'Jordan Contact',
					contact_phone: '(480) 555-0199',
					contact_relationship: 'Partner'
				}
			});
			assert.deepEqual(clientValidation, { ok: true });

			const response = await putProfileEndpoint(
				{
					cookies: {},
					fetch: globalThis.fetch,
					request: new Request('https://3fp.org/api/profile', {
						method: 'PUT',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							full_name: 'Alex Rider Updated',
							phone: seed.phone,
							bio: 'Updated bio',
							safety: {
								blood_type: 'A-',
								allergies: 'Penicillin',
								medication: 'Albuterol',
								emergency_contacts: [
									{
										id: null,
										contact_name: 'Jordan Contact',
										contact_phone: '(480) 555-0199',
										contact_relationship: 'Partner'
									}
								]
							},
							sms: {
								use_separate_phone: false,
								phone: seed.phone,
								sms_consent: false,
								ride_reminders: seed.smsRideReminders,
								volunteer_reminders: seed.smsVolunteerReminders,
								admin_messages: seed.smsAdminMessages,
								bike_valet_messages: seed.smsBikeValetMessages,
								source: 'profile'
							}
						})
					})
				},
				{
					getActivityClient: async () => ({ user: { id: userId }, supabase: db }),
					getSmsServiceClient: () => db,
					hasSmsInboxAccess: async () => false,
					geocodeFn: async () => []
				}
			);

			assert.equal(response.status, 200, `Expected HTTP 200 for ${status} mask=${mask}`);
			const payload = await response.json();

			// Verify RPC omitted `sms` plan so zero SMS mutations or web_pause events ran
			const rpcOp = db.operations.find(
				(op) => op.kind === 'rpc' && op.action === 'save_unified_profile_workspace'
			);
			assert.ok(rpcOp);
			assert.equal(rpcOp.detail.p_payload.sms, undefined);
			assert.equal(db.state.sms_consent_events.length, 0);

			// Profile & Emergency ID persisted while dormant SMS categories stayed intact
			assert.equal(db.state.profiles[0].full_name, 'Alex Rider Updated');
			assert.equal(db.state.road_id_profiles[0].allergies, 'Penicillin');
			assert.equal(db.state.emergency_contacts.length, 1);
			for (const key of categoryKeys) {
				assert.equal(db.state.sms_subscriptions[0][key], storedCategories[key]);
			}
			assert.equal(db.state.sms_subscriptions[0].status, status);

			// Reconciling response keeps switches & baseline false and marks form clean
			const submittedDraft = cloneProfileWorkspaceDraft({
				...seed,
				fullName: 'Alex Rider Updated',
				bio: 'Updated bio',
				emergencyBloodType: 'A-',
				emergencyAllergies: 'Penicillin',
				emergencyMedication: 'Albuterol',
				newContact: {
					contact_name: 'Jordan Contact',
					contact_phone: '(480) 555-0199',
					contact_relationship: 'Partner'
				}
			});
			const reconciled = reconcileProfileSaveResponse({
				submittedDraft,
				liveDraft: submittedDraft,
				payload
			});
			assert.equal(reconciled.hasUnsavedChanges, false);
			assert.equal(reconciled.nextDraft.smsConsent, false);
			assert.equal(reconciled.nextDraft.smsRideReminders, false);
			assert.equal(reconciled.nextDraft.smsVolunteerReminders, false);
			assert.equal(reconciled.nextDraft.smsAdminMessages, false);
			assert.equal(reconciled.nextDraft.smsBikeValetMessages, false);
			assert.deepEqual(reconciled.nextDraft.baselineSmsCategories, {
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			});

			// Verify inbound SignalWire START restores the exact saved categories
			Object.assign(db.state, {
				sms_messages: [],
				group_members: [],
				activity_rsvps: [],
				activity_occurrences: [],
				activity_events: [],
				activity_hosts: [],
				volunteer_signups: [],
				volunteer_signup_shifts: [],
				volunteer_opportunity_shifts: [],
				volunteer_opportunities: [],
				volunteer_events: [],
				volunteer_event_hosts: []
			});
			const inboundRpc = async (fnName, params = {}) => {
				if (fnName === 'enqueue_sms_outbox') {
					const created = { id: 9000 + verifiedStates, ...params, status: 'queued' };
					db.state.sms_outbox.push(created);
					return { data: created, error: null };
				}
				return { data: null, error: null };
			};
			/** @type {any} */ (db).rpc = (fnName, params = {}) => {
				const promise = inboundRpc(fnName, params);
				return Object.assign(promise, {
					single: () => promise
				});
			};

			await handleSignalWireInbound({
				supabase: db,
				payload: {
					From: phoneE164,
					To: '+18556980165',
					Body: 'START',
					MessageSid: `SM_START_${status}_${mask}`
				}
			});
			assert.equal(db.state.sms_subscriptions[0].status, 'active');
			for (const key of categoryKeys) {
				assert.equal(
					db.state.sms_subscriptions[0][key],
					storedCategories[key],
					`START must restore ${key} for ${status} mask=${mask}`
				);
			}
		}
	}
	assert.equal(verifiedStates, 30);
});

test('preserves explicit phone clear deletion on non-active rows, preserves dormant categories on phone-only edits, rejects zero-category consent, and returns targetTab on PUT /api/profile errors', async () => {
	// 1. Explicit phone clear on an unsubscribed row with dormant true categories still deletes sms_subscriptions
	const clearDb = createWorkspaceMockSupabase({
		tables: {
			profiles: [
				{
					id: 1,
					user_id: 'user-clear-1',
					full_name: 'Clear Phone Rider',
					phone: '+14805550111',
					metadata: {}
				}
			],
			sms_subscriptions: [
				{
					id: 77,
					user_id: 'user-clear-1',
					phone_e164: '+14805550111',
					status: 'unsubscribed',
					ride_reminders: true,
					volunteer_reminders: true,
					admin_messages: false,
					bike_valet_messages: false
				}
			]
		}
	});
	assert.equal(
		shouldProcessUnifiedSmsPayload({
			smsBody: {
				use_separate_phone: false,
				phone: '',
				sms_consent: false,
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			existingSubscription: clearDb.state.sms_subscriptions[0],
			effectivePhone: '',
			hasPhoneInput: true
		}),
		true
	);
	const clearRes = await saveUnifiedProfileWorkspace({
		supabase: clearDb,
		serviceSupabase: clearDb,
		userId: 'user-clear-1',
		geocodeFn: async () => [],
		body: {
			full_name: 'Clear Phone Rider',
			phone: '',
			sms: {
				use_separate_phone: false,
				phone: '',
				sms_consent: false,
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false,
				source: 'profile'
			}
		}
	});
	assert.equal(clearRes.ok, true);
	assert.equal(clearDb.state.sms_subscriptions.length, 0);
	assert.equal(clearRes.hasSmsSubscription, false);

	// 2. Phone update on a paused row without enabling SMS updates phone_e164 while keeping dormant categories intact
	const phoneEditDb = createWorkspaceMockSupabase({
		tables: {
			profiles: [
				{
					id: 2,
					user_id: 'user-phone-edit',
					full_name: 'Phone Edit Rider',
					phone: '+14805550111',
					metadata: {}
				}
			],
			sms_subscriptions: [
				{
					id: 78,
					user_id: 'user-phone-edit',
					phone_e164: '+14805550111',
					status: 'paused',
					ride_reminders: true,
					volunteer_reminders: false,
					admin_messages: true,
					bike_valet_messages: false
				}
			]
		}
	});
	const phoneEditRes = await saveUnifiedProfileWorkspace({
		supabase: phoneEditDb,
		serviceSupabase: phoneEditDb,
		userId: 'user-phone-edit',
		geocodeFn: async () => [],
		body: {
			full_name: 'Phone Edit Rider',
			phone: '(480) 555-0199',
			sms: {
				use_separate_phone: false,
				phone: '(480) 555-0199',
				sms_consent: false,
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false,
				source: 'profile'
			}
		}
	});
	assert.equal(phoneEditRes.ok, true);
	assert.equal(phoneEditDb.state.sms_subscriptions[0].phone_e164, '+14805550199');
	assert.equal(phoneEditDb.state.sms_subscriptions[0].status, 'paused');
	assert.equal(phoneEditDb.state.sms_subscriptions[0].ride_reminders, true);
	assert.equal(phoneEditDb.state.sms_subscriptions[0].admin_messages, true);

	// 3. Client validation treats enabled switches on non-active rows as newly enabled and rejects zero-category consent
	for (const nonActiveStatus of ['paused', 'unsubscribed', 'blocked']) {
		const missingConsentOnInactive = validateUnifiedProfileForm({
			phone: '(480) 555-0101',
			hasSmsSubscription: true,
			smsStatus: nonActiveStatus,
			smsConsent: false,
			smsCategories: { ride_reminders: true },
			baselineSmsCategories: { ride_reminders: true }
		});
		assert.equal(missingConsentOnInactive.ok, false);
		if (!missingConsentOnInactive.ok) {
			assert.equal(missingConsentOnInactive.targetTab, 'sms');
			assert.match(missingConsentOnInactive.error, /consent/i);
		}
	}

	const clientZeroCategoryConsent = validateUnifiedProfileForm({
		phone: '(480) 555-0101',
		hasSmsSubscription: true,
		smsStatus: 'unsubscribed',
		smsConsent: true,
		smsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		baselineSmsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		}
	});
	assert.equal(clientZeroCategoryConsent.ok, false);
	if (!clientZeroCategoryConsent.ok) {
		assert.equal(clientZeroCategoryConsent.targetTab, 'sms');
		assert.match(clientZeroCategoryConsent.error, /at least one SMS category/i);
	}

	// 4. Server rejects sms_consent: true with zero categories (explicit or omitted on paused/unsubscribed rows) with HTTP 400 and targetTab: 'sms', recording zero web_pause events
	const errDb = createWorkspaceMockSupabase({
		tables: {
			profiles: [
				{
					id: 3,
					user_id: 'user-err-1',
					full_name: 'Error Target Rider',
					phone: '+14805550122',
					metadata: {}
				}
			],
			sms_subscriptions: [
				{
					id: 79,
					user_id: 'user-err-1',
					phone_e164: '+14805550122',
					status: 'paused',
					ride_reminders: true,
					volunteer_reminders: false,
					admin_messages: false,
					bike_valet_messages: false
				},
				{
					id: 80,
					user_id: 'other-owner',
					phone_e164: '+16025550188',
					status: 'active',
					ride_reminders: true
				}
			]
		}
	});

	const omittedCategoriesConsent = await validateSmsPreferencesMutation({
		userId: 'user-err-1',
		existingSubscription: errDb.state.sms_subscriptions[0],
		serviceSupabase: errDb,
		body: {
			phone: '(480) 555-0122',
			sms_consent: true
		}
	});
	assert.equal(omittedCategoriesConsent.ok, false);
	if (!omittedCategoriesConsent.ok) {
		assert.equal(omittedCategoriesConsent.status, 400);
		assert.match(omittedCategoriesConsent.error, /at least one SMS category/i);
	}

	const callPutProfile = async (body) =>
		putProfileEndpoint(
			{
				cookies: {},
				fetch: globalThis.fetch,
				request: new Request('https://3fp.org/api/profile', {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				})
			},
			{
				getActivityClient: async () => ({ user: { id: 'user-err-1' }, supabase: errDb }),
				getSmsServiceClient: () => errDb,
				hasSmsInboxAccess: async () => false,
				geocodeFn: async () => []
			}
		);

	const zeroCatResp = await callPutProfile({
		full_name: 'Error Target Rider',
		phone: '(480) 555-0122',
		sms: {
			use_separate_phone: false,
			phone: '(480) 555-0122',
			sms_consent: true,
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false,
			source: 'profile'
		}
	});
	assert.equal(zeroCatResp.status, 400);
	const zeroCatJson = await zeroCatResp.json();
	assert.equal(zeroCatJson.targetTab, 'sms');
	assert.match(zeroCatJson.error, /at least one SMS category/i);
	assert.equal(errDb.state.sms_consent_events.length, 0);

	// 5. PUT /api/profile returns targetTab: 'profile', 'road-id', and 'sms' across 400 and 409 errors
	const badPrimaryPhoneResp = await callPutProfile({
		full_name: 'Error Target Rider',
		phone: '123'
	});
	assert.equal(badPrimaryPhoneResp.status, 400);
	assert.equal((await badPrimaryPhoneResp.json()).targetTab, 'profile');

	const badSafetyResp = await callPutProfile({
		full_name: 'Error Target Rider',
		phone: '(480) 555-0122',
		safety: {
			emergency_contacts: [{ contact_name: 'Incomplete', contact_phone: '' }]
		}
	});
	assert.equal(badSafetyResp.status, 400);
	assert.equal((await badSafetyResp.json()).targetTab, 'road-id');

	const conflictSmsResp = await callPutProfile({
		full_name: 'Error Target Rider',
		phone: '(480) 555-0122',
		sms: {
			use_separate_phone: true,
			phone: '(602) 555-0188',
			sms_consent: true,
			ride_reminders: true,
			source: 'profile'
		}
	});
	assert.equal(conflictSmsResp.status, 409);
	assert.equal((await conflictSmsResp.json()).targetTab, 'sms');
});
