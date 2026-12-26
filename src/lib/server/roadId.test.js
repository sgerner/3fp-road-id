import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { compile, parse } from 'svelte/compiler';
import { render as renderSvelteComponent } from 'svelte/server';
import { createUnsavedNavigationGuard } from '#lib/client/navigationCore.js';
import {
	ROAD_ID_CODE_PATTERN,
	claimRoadIdCodeForUser,
	ensureRoadIdProfileExists,
	isDigitalRoadIdCode,
	isDigitalRoadIdIssuanceAvailable,
	issueDigitalRoadIdCodeForUser,
	lookupRoadIdCode,
	normalizeRoadIdCodeInput,
	pickRoadIdProfileFields,
	resolveConfirmRedirectDestination,
	unlinkRoadIdCodeForUser
} from './roadId.js';
import { formatPhoneNumber, normalizePhoneNumber } from '#lib/utils/phone.js';
import * as profileHydration from '../utils/profileHydration.js';
import { renderPrintableQrSheetSvg, renderQrSvg } from '../utils/qr.js';
import {
	ALLERGY_OPTIONS,
	BLOOD_TYPE_OPTIONS,
	DIGITAL_ROAD_ID_ALPHABET,
	DIGITAL_ROAD_ID_PREFIX,
	DIGITAL_ROAD_ID_RANDOM_LENGTH,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	MEDICATION_OPTIONS,
	isValidRoadIdEmail,
	normalizeMedicationItem,
	normalizeRoadIdProfile,
	splitCommaItems
} from '#lib/utils/roadId.js';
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
	sanitizeAccountDisplayName,
	serializeProfileWorkspaceDraft,
	shouldEnableSeparateSmsPhone,
	toggleMedicalNoneKnown,
	toggleMedicalPreset,
	validateUnifiedProfileForm
} from '../utils/profileWorkspace.js';

const DIGITAL_CODE_REGEX = new RegExp(
	`^${DIGITAL_ROAD_ID_PREFIX}[${DIGITAL_ROAD_ID_ALPHABET}]{${DIGITAL_ROAD_ID_RANDOM_LENGTH}}$`
);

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

test('lookupRoadIdCode omits user_id while preserving responder fields and ownership', async () => {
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
	const serviceSupabase = {
		from() {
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
							profile_id: raw.user_id,
							profile: raw
						},
						error: null
					});
				}
			};
		}
	};

	const publicRes = await lookupRoadIdCode({
		serviceSupabase,
		rawCode: 'BAND0001',
		viewerUserId: null
	});
	const publicView = publicRes.profile;
	assert.ok(publicView);
	assert.equal('user_id' in publicView, false);
	assert.equal('profile_id' in publicView.emergency_contacts[0], false);
	assert.equal(publicView.full_name, 'Maya Chen');
	assert.equal(publicView.phone, '4805550101');
	assert.equal(publicView.blood_type, 'A+');
	assert.equal(publicView.allergies, 'Latex');
	assert.equal(publicView.medication, 'Albuterol');
	assert.equal(publicView.claimed, true);
	assert.equal(publicView.is_owner, false);

	const ownerRes = await lookupRoadIdCode({
		serviceSupabase,
		rawCode: 'BAND0001',
		viewerUserId: raw.user_id
	});
	const ownerView = ownerRes.profile;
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

	// Blank overrides rely solely on atomic claim_road_id_code without separate post-RPC updates,
	// so concurrent edits after the RPC are preserved and interruptions never expose inherited identity
	let concurrentRow = {
		user_id: 'user-1',
		full_name: '',
		phone: '',
		blood_type: 'O+',
		allergies: '',
		medication: ''
	};
	let updateCalledOnRoadId = false;
	const atomicClaimStub = {
		async rpc(/** @type {string} */ fn, /** @type {any} */ args) {
			assert.equal(fn, 'claim_road_id_code');
			assert.equal(args.seed_full_name, 'Maya Chen');
			assert.equal(args.seed_phone, '+14805550101');
			// Simulate concurrent user edit landing right after claim_road_id_code commits
			concurrentRow = {
				...concurrentRow,
				full_name: 'Maya Concurrent',
				phone: '+14805557777'
			};
			return {
				data: [{ status: 'claimed', code: 'BAND0002', profile_id: 'user-1' }],
				error: null
			};
		},
		from(/** @type {string} */ table) {
			return {
				update() {
					if (table === 'road_id_profiles') updateCalledOnRoadId = true;
					throw new Error('claimRoadIdCodeForUser must not run a post-RPC update');
				},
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
						return Promise.resolve({ data: concurrentRow, error: null });
					}
					return Promise.resolve({ data: null, error: null });
				},
				then(/** @type {any} */ resolve, /** @type {any} */ reject) {
					if (table === 'qr_codes') {
						return Promise.resolve({
							data: [{ code: 'BAND0002', created_at: '2026-11-30T00:00:00Z' }],
							error: null
						}).then(resolve, reject);
					}
					return Promise.resolve({ data: [], error: null }).then(resolve, reject);
				}
			};
		}
	};

	const concurrentClaim = await claimRoadIdCodeForUser({
		serviceSupabase: atomicClaimStub,
		userId: 'user-1',
		rawCode: 'BAND0002',
		seedFullName: 'Maya Chen',
		seedPhone: '+14805550101'
	});
	assert.equal(concurrentClaim.ok, true);
	assert.equal(updateCalledOnRoadId, false);
	assert.equal(concurrentClaim.profile?.full_name, 'Maya Concurrent');
	assert.equal(concurrentClaim.profile?.phone, '+14805557777');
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
				if (!ownerId || !DIGITAL_CODE_REGEX.test(candidate)) {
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

test('issueDigitalRoadIdCodeForUser creates 80-bit base32 qr- codes within the 42-byte Version 3 Level M QR budget', async () => {
	assert.equal(DIGITAL_ROAD_ID_ALPHABET.length, 32);
	assert.equal(new Set(DIGITAL_ROAD_ID_ALPHABET).size, 32);
	assert.equal(DIGITAL_ROAD_ID_RANDOM_LENGTH, 16);
	assert.equal(DIGITAL_ROAD_ID_RANDOM_LENGTH * Math.log2(DIGITAL_ROAD_ID_ALPHABET.length), 80);

	const budgetDb = createStatefulRoadIdDb({
		profiles: [
			{
				user_id: 'rider-qr-budget',
				full_name: 'Maya Chen',
				phone: '+14805550101'
			}
		]
	});

	const generated = new Set();
	for (let i = 0; i < 100; i += 1) {
		const issued = await issueDigitalRoadIdCodeForUser({
			serviceSupabase: budgetDb,
			userId: 'rider-qr-budget',
			maxDigitalCodes: 100
		});
		assert.equal(issued.ok, true);
		const code = String(issued.code || '');
		generated.add(code);
		assert.ok(code.startsWith(DIGITAL_ROAD_ID_PREFIX));
		assert.equal(code.length, DIGITAL_ROAD_ID_PREFIX.length + DIGITAL_ROAD_ID_RANDOM_LENGTH);
		assert.equal(code.length, 19);
		assert.equal(DIGITAL_CODE_REGEX.test(code), true);
		assert.equal(ROAD_ID_CODE_PATTERN.test(code), true);
		assert.equal(isDigitalRoadIdCode(code), true);
		assert.equal(isDigitalRoadIdCode(`https://3fp.org/roadid/${code}`), true);

		const targetUrl = `https://3fp.org/roadid/${encodeURIComponent(code)}`;
		assert.equal(targetUrl, `https://3fp.org/roadid/${code}`);
		assert.equal(
			Buffer.byteLength(targetUrl, 'utf8'),
			42,
			`Expected ${targetUrl} to use the full 42-byte Version 3 Level M capacity`
		);
		// QR Version 3 has 17 + 4 * 3 = 29 modules per side + 2 * 4 quiet zone = 37x37 viewBox
		assert.match(renderQrSvg(targetUrl), /viewBox="0 0 37 37"/);

		// Confirm 43 bytes steps up to Version 4 (33 modules + 2 * 4 quiet zone = 41x41 viewBox)
		assert.match(renderQrSvg(`${targetUrl}a`), /viewBox="0 0 41 41"/);
	}
	assert.equal(generated.size, 100);

	assert.equal(DIGITAL_CODE_REGEX.test('qr-23456789'), false);
	assert.equal(DIGITAL_CODE_REGEX.test('qr-0123456789abcdef'), false);
	assert.equal(DIGITAL_CODE_REGEX.test('QR-23456789abcdefgh'), false);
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
	assert.ok(first.code && DIGITAL_CODE_REGEX.test(first.code));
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
	const singleSvg = renderQrSvg('https://3fp.org/roadid/3feetpls', {
		label: 'Scan <Emergency> & "ID"'
	});
	assert.match(singleSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
	assert.match(singleSvg, /Scan &lt;Emergency&gt; &amp; &quot;ID&quot;/);
	assert.doesNotMatch(singleSvg, /<image|<script|xlink:href/i);

	const viewBoxMatch = singleSvg.match(/viewBox="0 0 (\d+) \1"/);
	assert.ok(viewBoxMatch);
	const quiet = 4;
	const size = Number(viewBoxMatch[1]) - quiet * 2;
	assert.ok(size >= 25);

	const modules = Array.from({ length: size }, () => Array(size).fill(0));
	const pathMatch = singleSvg.match(/<path d="([^"]+)"/);
	assert.ok(pathMatch);
	for (const runMatch of pathMatch[1].matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
		const c0 = Number(runMatch[1]) - quiet;
		const r = Number(runMatch[2]) - quiet;
		const run = Number(runMatch[3]);
		for (let dx = 0; dx < run; dx += 1) {
			modules[r][c0 + dx] = 1;
		}
	}
	// Top-left finder corners and center must be dark; separator ring must be light
	assert.equal(modules[0][0], 1);
	assert.equal(modules[0][6], 1);
	assert.equal(modules[6][0], 1);
	assert.equal(modules[3][3], 1);
	assert.equal(modules[7][7], 0);
	// Dark module is always set at (size - 8, 8)
	assert.equal(modules[size - 8][8], 1);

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

	const stringFields = /** @type {const} */ ([
		'full_name',
		'phone',
		'blood_type',
		'allergies',
		'medication'
	]);
	const signedInEmpty = normalizeRoadIdProfile(undefined, { id: 'user-123' });
	assert.equal(signedInEmpty.user_id, 'user-123');
	assert.equal(signedInEmpty.claimed, true);
	assert.equal(signedInEmpty.is_owner, true);
	for (const field of stringFields) {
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
	for (const field of stringFields) {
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

test('Ride Tag routes share email/profile helpers and bind #blood_type in unified /profile#road-id', () => {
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
	assert.match(
		profilePage,
		/\(data\?\.digitalIssuanceAvailable \?\? pageData\.digitalIssuanceAvailable\) === true/
	);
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
	assert.doesNotMatch(profilePage, /\/api\/sms\/preferences['"`]/);
	assert.match(profilePage, /<form[\s\S]*?onsubmit=\{saveProfile\}/);
	assert.match(profilePage, /resolveEmergencyIdentityState\(/);
	assert.match(profilePage, /reconcileProfileSaveResponse\(/);
	const saveButtonLabels = [...profilePage.matchAll(/\{saving \? 'Saving…' : 'Save changes'\}/g)];
	assert.equal(saveButtonLabels.length, 1);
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

test('Ride Tag checklists pair adaptive foreground and surface tokens across color modes', () => {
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
	assert.match(
		roadIdLanding,
		/<div class="mt-4">\s*<CrashResponse showHeader=\{false\} \/>\s*<\/div>/
	);
	assert.match(
		roadIdLanding,
		/<div class="mt-4">\s*<AlertSystem showHeader=\{false\} \/>\s*<\/div>/
	);

	assert.match(crashResponse, /let\s*\{\s*showHeader\s*=\s*true\s*\}\s*=\s*\$props\(\)/);
	assert.match(alertSystem, /let\s*\{\s*showHeader\s*=\s*true\s*\}\s*=\s*\$props\(\)/);
	assert.match(
		crashResponse,
		/<div class="[^"]*\bbg-surface-50-950\b[^"]*\btext-surface-950-50\b[^"]*">/
	);
	assert.match(
		alertSystem,
		/<div class="[^"]*\bbg-surface-50-950\b[^"]*\btext-surface-950-50\b[^"]*">/
	);
});

test('Emergency ID routes deduplicate QR/sign-in/alert controls and compact /roadid/[code] scan chrome', () => {
	const rootLayout = readSource('../../routes/+layout.svelte');
	const profilePage = readSource('../../routes/profile/+page.svelte');
	const roadIdLanding = readSource('../../routes/roadid/+page.svelte');
	const codePage = readSource('../../routes/roadid/[code]/+page.svelte');
	const hostHelper = readSource('../microsites/host.js');

	// Root shell routing stays unchanged while /roadid/* scans omit assistant and header Log in
	assert.match(hostHelper, /export function resolveRootLayoutWrapperMode\(/);
	assert.doesNotMatch(hostHelper, /\/roadid/);
	assert.match(
		rootLayout,
		/const isRoadIdScanRoute = \$derived\(\/\^\\\/roadid\\\/\[\^\/\]\+\/\.test\(page\.url\.pathname\)\)/
	);
	assert.match(rootLayout, /\{#if !isRoadIdScanRoute\}\s*<LazyGlobalAssistant\b/);
	assert.match(rootLayout, /\{:else if !isRoadIdScanRoute\}\s*<button[\s\S]*?>[\s\S]*?Log in/);

	// #panel-road-id renders one Generate Digital QR Code button, one bg-error-500 claimError alert, and prerequisite note
	const qrButtons = [...profilePage.matchAll(/Generate Digital QR Code/g)];
	assert.equal(qrButtons.length, 1);
	const claimErrorAlerts = [...profilePage.matchAll(/\{#if claimError\}[\s\S]*?\{claimError\}/g)];
	assert.equal(claimErrorAlerts.length, 1);
	assert.match(claimErrorAlerts[0][0], /\bbg-error-500\b/);
	assert.doesNotMatch(claimErrorAlerts[0][0], /\bbg-tertiary-500\b/);
	assert.doesNotMatch(profilePage, /No bracelets or digital QR codes linked yet/);
	assert.match(
		profilePage,
		/Claim a bracelet or generate a digital[\s\S]*?qr-[\s\S]*?unlock printable sticker sheets/i
	);

	// Signed-out /profile#road-id keeps Log in / Register as sole sign-in CTA targeting /profile#road-id
	assert.doesNotMatch(profilePage, /Sign in for Emergency ID/);
	const profileOpenLogin = [...profilePage.matchAll(/new CustomEvent\('open-login'/g)];
	assert.equal(profileOpenLogin.length, 1);
	assert.match(
		profilePage,
		/hash === '#road-id' \|\| hash === '#safety'\s*\?\s*'\/profile#road-id'/
	);

	// Signed-out /roadid exposes one sign-in action targeting /profile#road-id and removes Rider Sign In
	assert.doesNotMatch(roadIdLanding, /Rider Sign In/);
	assert.doesNotMatch(roadIdLanding, /returnTo:\s*'\/roadid'/);
	const landingOpenLogin = [...roadIdLanding.matchAll(/new CustomEvent\('open-login'/g)];
	assert.equal(landingOpenLogin.length, 1);
	assert.match(roadIdLanding, /returnTo:\s*'\/profile#road-id'/);

	// /roadid/[code] replaces slogan hero with compact Code bar, keeps unclaimed outside Tabs, renders Tabs for claimed/error/not-found, moves isOwner below card, and uses bg-error-500 alerts
	assert.doesNotMatch(codePage, /Every rider is/);
	assert.match(codePage, /Code: \{code\}/);
	const unclaimedIdx = codePage.indexOf('{#if !notFound && !isLookupError && !isClaimed}');
	const tabsIdx = codePage.indexOf('<Tabs ');
	const lookupErrorIdx = codePage.indexOf('{#if isLookupError}');
	const notFoundIdx = codePage.indexOf('{:else if notFound}');
	assert.ok(
		unclaimedIdx >= 0 &&
			tabsIdx > unclaimedIdx &&
			lookupErrorIdx > tabsIdx &&
			notFoundIdx > lookupErrorIdx
	);
	const responderCardIdx = codePage.indexOf('<RoadIdResponderCard');
	const isOwnerIdx = codePage.indexOf('{#if isOwner}');
	assert.ok(responderCardIdx >= 0 && isOwnerIdx > responderCardIdx);
	const codeErrorAlerts = [...codePage.matchAll(/\{#if errorMessage\}[\s\S]*?\{errorMessage\}/g)];
	assert.equal(codeErrorAlerts.length, 3);
	for (const [alertBlock] of codeErrorAlerts) {
		assert.match(alertBlock, /\bbg-error-500\b/);
		assert.doesNotMatch(alertBlock, /\bbg-tertiary-500\b/);
	}
	assert.match(codePage, /<CrashResponse showHeader=\{false\} \/>/);
	assert.match(codePage, /<AlertSystem showHeader=\{false\} \/>/);
});

let roadIdHooksRegistered = false;
function ensureRoadIdRouteHooks() {
	if (roadIdHooksRegistered) return;
	roadIdHooksRegistered = true;
	/** @type {any} */ (nodeModule).registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.startsWith('virtual:roadid-suite-')) {
				return { url: specifier, shortCircuit: true };
			}
			if (specifier === '$app/env/public') {
				return { url: 'virtual:roadid-suite-env-public', shortCircuit: true };
			}
			if (specifier === '$app/env/private') {
				return { url: 'virtual:roadid-suite-env-private', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/api/v1/code/') &&
				specifier === '#lib/server/supabaseClient'
			) {
				return { url: 'virtual:roadid-suite-code-supabase', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/api/v1/code/') &&
				specifier === '#lib/server/session'
			) {
				return { url: 'virtual:roadid-suite-code-session', shortCircuit: true };
			}
			if (
				context.parentURL?.includes('/src/routes/profile/') &&
				specifier === '#lib/server/activities'
			) {
				return { url: 'virtual:roadid-suite-profile-activities', shortCircuit: true };
			}
			if (context.parentURL?.includes('/src/routes/profile/') && specifier === '#lib/server/sms') {
				return { url: 'virtual:roadid-suite-profile-sms', shortCircuit: true };
			}
			if (specifier.startsWith('#lib/') && !/\.[a-z0-9]+$/i.test(specifier)) {
				return nextResolve(`${specifier}.js`, context);
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url === 'virtual:roadid-suite-env-public') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
					export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';`
				};
			}
			if (url === 'virtual:roadid-suite-env-private') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export const SUPABASE_SERVICE_ROLE_KEY = '';`
				};
			}
			if (url === 'virtual:roadid-suite-code-supabase') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export function createServiceSupabaseClient() {
						return globalThis.__roadIdCodeEndpointCtx.supabase;
					}
					export function createRequestSupabaseClient() {
						return globalThis.__roadIdCodeEndpointCtx.supabase;
					}`
				};
			}
			if (url === 'virtual:roadid-suite-code-session') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export async function resolveVerifiedSession() {
						return globalThis.__roadIdCodeEndpointCtx.session;
					}`
				};
			}
			if (url === 'virtual:roadid-suite-profile-activities') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export async function getActivityClient() {
						return globalThis.__profileLoadTestCtx;
					}`
				};
			}
			if (url === 'virtual:roadid-suite-profile-sms') {
				return {
					format: 'module',
					shortCircuit: true,
					source: `export const SMS_CONSENT_TEXT = 'Consent text';
					export const SMS_CONSENT_VERSION = 'v1';`
				};
			}
			return nextLoad(url, context);
		}
	});
}

test('lookupRoadIdCode, seed helpers, and GET /api/v1/code/[code] never expose @-containing full_name emails', async () => {
	const emailProfile = {
		user_id: 'user-email-1',
		full_name: 'private.rider+magic@3fp.org',
		phone: '+14805550101',
		blood_type: 'O+',
		allergies: 'Bees',
		medication: 'Albuterol',
		emergency_contacts: []
	};
	const emailLookupStub = {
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
							profile_id: emailProfile.user_id,
							profile: emailProfile
						},
						error: null
					});
				},
				maybeSingle() {
					return Promise.resolve({
						data:
							table === 'profiles'
								? {
										full_name: 'private.rider+magic@3fp.org',
										phone: '+14805550101',
										emergency_contact_name: null,
										emergency_contact_phone: null
									}
								: null,
						error: null
					});
				}
			};
		}
	};

	const publicLookup = await lookupRoadIdCode({
		serviceSupabase: emailLookupStub,
		rawCode: 'BAND0001',
		viewerUserId: null
	});
	const ownerLookup = await lookupRoadIdCode({
		serviceSupabase: emailLookupStub,
		rawCode: 'BAND0001',
		viewerUserId: 'user-email-1'
	});
	assert.equal(publicLookup.profile?.full_name, '');
	assert.equal(publicLookup.profile?.is_owner, false);
	assert.equal(ownerLookup.profile?.full_name, '');
	assert.equal(ownerLookup.profile?.is_owner, true);

	// Seed helpers also avoid persisting email-valued fallback names
	/** @type {any[]} */
	const upsertedRows = [];
	const seedClient = {
		from(/** @type {string} */ table) {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				maybeSingle() {
					if (table === 'road_id_profiles') {
						return Promise.resolve({ data: null, error: null });
					}
					return Promise.resolve({
						data: { full_name: 'fallback@3fp.org', phone: '+14805550101' },
						error: null
					});
				},
				upsert(/** @type {any} */ payload) {
					upsertedRows.push(payload);
					return {
						select() {
							return {
								single() {
									return Promise.resolve({ data: payload, error: null });
								}
							};
						}
					};
				}
			};
		}
	};
	const ensured = await ensureRoadIdProfileExists({
		client: seedClient,
		userId: 'user-email-1',
		fallbackFullName: 'metadata@3fp.org'
	});
	assert.equal(ensured.ok, true);
	assert.equal(upsertedRows[0]?.full_name, null);

	/** @type {any} */
	let capturedRpcArgs = null;
	const claimStub = createRoadIdServiceStub({
		rpcHandler: (_fn, args) => {
			capturedRpcArgs = args;
			return {
				data: [{ status: 'claimed', code: '3feetpls', profile_id: 'user-email-1' }],
				error: null
			};
		}
	});
	await claimRoadIdCodeForUser({
		serviceSupabase: claimStub,
		userId: 'user-email-1',
		rawCode: '3feetpls',
		seedFullName: 'magic@3fp.org'
	});
	assert.equal(capturedRpcArgs?.seed_full_name, null);

	// GET /api/v1/code/3feetpls masks email full_name from both road_id_profiles and profiles fallback
	ensureRoadIdRouteHooks();
	globalThis.__roadIdCodeEndpointCtx = {
		session: { user: null, accessToken: null },
		supabase: {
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
								code: '3feetpls',
								profile_id: 'user-email-1',
								profile: {
									user_id: 'user-email-1',
									full_name: 'rider@3fp.org',
									phone: '+14805550101',
									blood_type: 'O+',
									allergies: 'Latex',
									medication: '',
									emergency_contacts: []
								}
							},
							error: null
						});
					},
					maybeSingle() {
						if (table === 'profiles') {
							return Promise.resolve({
								data: {
									full_name: 'rider@3fp.org',
									phone: '+14805550101',
									emergency_contact_name: null,
									emergency_contact_phone: null
								},
								error: null
							});
						}
						return Promise.resolve({ data: null, error: null });
					}
				};
			}
		}
	};

	const codeRoute = await import(
		new URL('../../routes/api/v1/code/[code]/+server.js?test=1', import.meta.url).href
	);
	const response = await codeRoute.GET({
		params: { code: '3feetpls' },
		cookies: {},
		getClientAddress: () => '203.0.113.10',
		request: new Request('https://3fp.org/api/v1/code/3feetpls')
	});
	assert.equal(response.status, 200);
	const payload = await response.json();
	assert.equal(payload.code, '3feetpls');
	assert.equal(payload.profile?.full_name, '');
	assert.equal('user_id' in (payload.profile ?? {}), false);
	assert.equal(payload.profile?.is_owner, false);

	// Intentional blank overrides ("") on road_id_profiles do not fall back to profiles name/phone on public scans,
	// and cross-user viewers receive is_owner: false while the owner receives is_owner: true
	/** @type {any} */ (globalThis).__roadIdCodeEndpointCtx = {
		session: { user: { id: 'different-user' }, accessToken: 'tok-other' },
		supabase: {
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
								code: '3feetpls',
								profile_id: 'user-blank-1',
								profile: {
									user_id: 'user-blank-1',
									full_name: '',
									phone: '',
									blood_type: 'A-',
									allergies: 'Penicillin',
									medication: 'Eliquis',
									emergency_contacts: [
										{
											id: 12,
											profile_id: 'user-blank-1',
											contact_name: 'Jordan Contact',
											contact_phone: '+14805550199',
											contact_relationship: 'Spouse'
										}
									]
								}
							},
							error: null
						});
					},
					maybeSingle() {
						if (table === 'profiles') {
							return Promise.resolve({
								data: {
									full_name: 'Private Account Name',
									phone: '+14805550101',
									emergency_contact_name: 'Legacy Contact',
									emergency_contact_phone: '+14805550188'
								},
								error: null
							});
						}
						return Promise.resolve({ data: null, error: null });
					}
				};
			}
		}
	};

	const blankScanCrossUser = await codeRoute.GET({
		params: { code: '3feetpls' },
		cookies: {},
		getClientAddress: () => '203.0.113.11',
		request: new Request('https://3fp.org/api/v1/code/3feetpls')
	});
	assert.equal(blankScanCrossUser.status, 200);
	const blankCrossPayload = await blankScanCrossUser.json();
	assert.equal(blankCrossPayload.profile?.full_name, '');
	assert.equal(blankCrossPayload.profile?.phone, '');
	assert.equal(blankCrossPayload.profile?.is_owner, false);
	assert.equal('user_id' in (blankCrossPayload.profile ?? {}), false);
	assert.equal('profile_id' in (blankCrossPayload.profile?.emergency_contacts?.[0] ?? {}), false);

	/** @type {any} */ (globalThis).__roadIdCodeEndpointCtx.session = {
		user: { id: 'user-blank-1' },
		accessToken: 'tok-owner'
	};
	const blankScanOwner = await codeRoute.GET({
		params: { code: '3feetpls' },
		cookies: {},
		getClientAddress: () => '203.0.113.12',
		request: new Request('https://3fp.org/api/v1/code/3feetpls')
	});
	const blankOwnerPayload = await blankScanOwner.json();
	assert.equal(blankOwnerPayload.profile?.full_name, '');
	assert.equal(blankOwnerPayload.profile?.phone, '');
	assert.equal(blankOwnerPayload.profile?.is_owner, true);
});

test('/profile/+page.server.js sets claimedCode to null when ?claimed= is unowned and keeps owned codes', async () => {
	ensureRoadIdRouteHooks();
	globalThis.__profileLoadTestCtx = {
		user: { id: 'user-1', email: 'rider@3fp.org', user_metadata: {} },
		supabase: {
			from(/** @type {string} */ table) {
				return {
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
						if (table === 'profiles') {
							return Promise.resolve({
								data: {
									id: 1,
									user_id: 'user-1',
									full_name: 'rider@3fp.org',
									email: 'rider@3fp.org',
									phone: null,
									metadata: {}
								},
								error: null
							});
						}
						if (table === 'road_id_profiles') {
							return Promise.resolve({
								data: {
									user_id: 'user-1',
									full_name: null,
									phone: null,
									blood_type: 'O+',
									allergies: '',
									medication: ''
								},
								error: null
							});
						}
						return Promise.resolve({ data: null, error: null });
					},
					then(/** @type {any} */ resolve, /** @type {any} */ reject) {
						if (table === 'qr_codes') {
							return Promise.resolve({
								data: [{ code: 'OWNED123', created_at: '2026-11-28T00:00:00Z' }],
								error: null
							}).then(resolve, reject);
						}
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
				};
			}
		}
	};

	const profileServer = await import(
		new URL('../../routes/profile/+page.server.js?test=1', import.meta.url).href
	);

	const unownedLoad = await profileServer.load({
		cookies: {},
		url: new URL('https://3fp.org/profile?claimed=UNOWNED')
	});
	assert.equal(unownedLoad.claimedCode, null);
	assert.equal(unownedLoad.profile?.full_name, null);

	const ownedLoad = await profileServer.load({
		cookies: {},
		url: new URL('https://3fp.org/profile?claimed=OWNED123')
	});
	assert.equal(ownedLoad.claimedCode, 'OWNED123');
	assert.equal(ownedLoad.roadIdProfile?.has_explicit_name, false);
	assert.equal(ownedLoad.roadIdProfile?.has_explicit_phone, false);

	// Legacy whitespace-only overrides on road_id_profiles trim to "" while retaining has_explicit_* = true
	globalThis.__profileLoadTestCtx = {
		user: { id: 'user-ws', email: 'maya@3fp.org', user_metadata: { full_name: 'Maya Chen' } },
		supabase: {
			from(/** @type {string} */ table) {
				return {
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
						if (table === 'profiles') {
							return Promise.resolve({
								data: {
									id: 2,
									user_id: 'user-ws',
									full_name: 'Maya Chen',
									email: 'maya@3fp.org',
									phone: '+14805550101',
									metadata: {}
								},
								error: null
							});
						}
						if (table === 'road_id_profiles') {
							return Promise.resolve({
								data: {
									user_id: 'user-ws',
									full_name: '   ',
									phone: ' \t ',
									blood_type: 'O+',
									allergies: 'Latex',
									medication: ''
								},
								error: null
							});
						}
						return Promise.resolve({ data: null, error: null });
					},
					then(/** @type {any} */ resolve, /** @type {any} */ reject) {
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
				};
			}
		}
	};
	const whitespaceLoad = await profileServer.load({
		cookies: {},
		url: new URL('https://3fp.org/profile')
	});
	assert.equal(whitespaceLoad.profile?.full_name, 'Maya Chen');
	assert.equal(whitespaceLoad.profile?.phone, '+14805550101');
	assert.equal(whitespaceLoad.roadIdProfile?.full_name, '');
	assert.equal(whitespaceLoad.roadIdProfile?.phone, '');
	assert.equal(whitespaceLoad.roadIdProfile?.has_explicit_name, true);
	assert.equal(whitespaceLoad.roadIdProfile?.has_explicit_phone, true);
});

/**
 * Evaluates `/profile/+page.svelte` instance script with lightweight Svelte 5 rune shims
 * so unit tests can exercise mount state, unified saveProfile, inline contact handlers, and sign-out effects.
 * @param {Record<string, any>} initialData
 * @param {(url: string, options?: RequestInit) => Promise<Response>} fetchImpl
 */
function createProfilePageHarness(initialData, fetchImpl) {
	const source = readSource('../../routes/profile/+page.svelte');
	/** @type {any} */
	const ast = parse(source, { modern: true });

	/** @type {{ start: number, end: number, text: string }[]} */
	const edits = [];
	for (const stmt of ast.instance.content.body) {
		if (stmt.type === 'ImportDeclaration') {
			edits.push({ start: stmt.start, end: stmt.end, text: '' });
			continue;
		}
		if (stmt.type === 'VariableDeclaration' && stmt.declarations.length === 1) {
			const decl = stmt.declarations[0];
			const init = decl.init;
			if (init?.type === 'CallExpression' && init.callee?.name === '$props') {
				edits.push({ start: stmt.start, end: stmt.end, text: '' });
				continue;
			}
			if (
				decl.id?.type === 'Identifier' &&
				init?.type === 'CallExpression' &&
				(init.callee?.name === '$derived' ||
					(init.callee?.type === 'MemberExpression' &&
						init.callee.object?.name === '$derived' &&
						init.callee.property?.name === 'by'))
			) {
				const arg = init.arguments[0];
				const argSrc = source.slice(arg.start, arg.end);
				const getterExpr = init.callee?.name === '$derived' ? `() => (${argSrc})` : argSrc;
				const propName = JSON.stringify(decl.id.name);
				edits.push({
					start: stmt.start,
					end: stmt.end,
					text: `Object.defineProperty(globalThis, ${propName}, { get: ${getterExpr}, set() {}, configurable: true });`
				});
			}
		}
	}

	const baseOffset = ast.instance.content.start;
	let instanceRewritten = source.slice(ast.instance.content.start, ast.instance.content.end);
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		instanceRewritten =
			instanceRewritten.slice(0, edit.start - baseOffset) +
			edit.text +
			instanceRewritten.slice(edit.end - baseOffset);
	}

	/** @type {(() => void)[]} */
	const effects = [];
	/** @type {{ data: Record<string, any> }} */
	const propsHolder = { data: initialData };

	let scriptBody = instanceRewritten
		.replace(/\$state\(/g, '__state(')
		.replace(/\$effect\(/g, '__effect(');

	scriptBody += `
	globalThis.__harnessApi = {
		getState: () => ({
			currentUser,
			fullName,
			phone,
			emergencyFullName,
			emergencyPhone,
			emergencyNameOverridden,
			emergencyPhoneOverridden,
			emergencyBloodType,
			emergencyAllergies,
			emergencyMedication,
			emergencyContacts,
			newContact,
			linkedCodes,
			activeDigitalCodeCount,
			digitalIssuanceAvailable,
			digitalIssuanceDisabled,
			claimedNoticeCode,
			completionScore,
			saveError,
			saveSuccess,
			contactError,
			claimError,
			claimSuccess,
			hasUnsavedChanges,
			leaveConfirmOpen
		}),
		setFields: (patch) => {
			if ('fullName' in patch) fullName = patch.fullName;
			if ('phone' in patch) phone = patch.phone;
			if ('emergencyFullName' in patch) emergencyFullName = patch.emergencyFullName;
			if ('emergencyPhone' in patch) emergencyPhone = patch.emergencyPhone;
			if ('emergencyNameOverridden' in patch) emergencyNameOverridden = patch.emergencyNameOverridden;
			if ('emergencyPhoneOverridden' in patch) emergencyPhoneOverridden = patch.emergencyPhoneOverridden;
			if ('emergencyContacts' in patch) emergencyContacts = patch.emergencyContacts;
			if ('newContact' in patch) newContact = patch.newContact;
		},
		saveProfile,
		handleStageNewContact,
		handleRemoveStagedContact,
		handleIssueDigitalCode,
		handleClaimBracelet,
		handleUnlinkBracelet,
		unsavedNavigationGuard
	};`;

	/** @type {Array<(navigation: any) => void>} */
	const beforeNavigateCallbacks = [];
	/** @type {string[]} */
	const navigatedTargets = [];
	const sandbox = vm.createContext({
		console,
		URL,
		URLSearchParams,
		Blob,
		FormData,
		page: { url: new URL('https://3fp.org/profile') },
		afterNavigate: () => {},
		beforeNavigate: (/** @type {(navigation: any) => void} */ cb) => {
			beforeNavigateCallbacks.push(cb);
		},
		goto: async (/** @type {string} */ target) => {
			navigatedTargets.push(target);
			for (const cb of beforeNavigateCallbacks) {
				cb({
					type: 'goto',
					shallow: false,
					willUnload: false,
					from: { url: new URL('https://3fp.org/profile#road-id') },
					to: { url: new URL(`https://3fp.org${target}`) },
					cancel: () => {
						throw new Error('resumed profile navigation should not be cancelled');
					}
				});
			}
		},
		createUnsavedNavigationGuard,
		onMount: () => {},
		onDestroy: () => {},
		flushSync: (/** @type {() => void} */ fn) => fn(),
		untrack: (/** @type {() => any} */ fn) => fn(),
		tick: () => Promise.resolve(),
		CustomEvent: class CustomEvent {
			/**
			 * @param {string} type
			 * @param {any} [init]
			 */
			constructor(type, init) {
				this.type = type;
				this.detail = init?.detail;
			}
		},
		window: {
			location: { href: 'https://3fp.org/profile', pathname: '/profile', search: '', hash: '' },
			history: { state: null, replaceState() {} },
			dispatchEvent() {},
			addEventListener() {},
			removeEventListener() {}
		},
		fetch: fetchImpl,
		focusScrollTarget: () => {},
		formatPhoneNumber,
		normalizePhoneNumber,
		renderPrintableQrSheetSvg: () => '<svg></svg>',
		renderQrSvg: () => '<svg></svg>',
		ALLERGY_OPTIONS,
		BLOOD_TYPE_OPTIONS,
		MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
		MEDICATION_OPTIONS,
		isDigitalRoadIdCode,
		normalizeMedicationItem,
		splitCommaItems,
		...profileHydration,
		NONE_KNOWN_LABEL,
		addCustomMedicalItems,
		cloneProfileWorkspaceDraft,
		computeProfileReadiness,
		inspectContactDraft,
		partitionPresetAndCustomItems,
		reconcileProfileSaveResponse,
		removeMedicalItem,
		resolveEmergencyIdentityState,
		sanitizeAccountDisplayName,
		serializeProfileWorkspaceDraft,
		shouldEnableSeparateSmsPhone,
		toggleMedicalNoneKnown,
		toggleMedicalPreset,
		validateUnifiedProfileForm,
		IconUsers: {},
		IconBike: {},
		IconHandHeart: {},
		IconQrCode: {},
		__props: propsHolder,
		__state: (/** @type {any} */ v) => v,
		__effect: (/** @type {() => void} */ fn) => {
			effects.push(fn);
		}
	});

	const cleanScript = `
		Object.defineProperty(globalThis, 'data', {
			get() { return __props.data; },
			configurable: true
		});
		${scriptBody}
	`;

	vm.runInContext(cleanScript, sandbox);
	const flushEffects = () => {
		for (const fn of effects) fn();
	};
	flushEffects();

	return {
		api: /** @type {any} */ (sandbox).__harnessApi,
		triggerBeforeNavigate(/** @type {any} */ navigation) {
			for (const cb of beforeNavigateCallbacks) cb(navigation);
		},
		updateData(/** @type {Record<string, any>} */ nextData) {
			propsHolder.data = nextData;
			flushEffects();
		},
		mutateData(/** @type {(draft: Record<string, any>) => void} */ mutator) {
			mutator(propsHolder.data);
			flushEffects();
		}
	};
}

test('/profile/+page.svelte and +layout.svelte enforce blank magic-link names, inline contact DELETE, draft validation, override flags, and sign-out clearing', async () => {
	const profileSource = readSource('../../routes/profile/+page.svelte');
	const layoutSource = readSource('../../routes/+layout.svelte');

	// Verify both Svelte components compile cleanly
	assert.doesNotThrow(() => compile(profileSource, { generate: 'client' }));
	assert.doesNotThrow(() => compile(layoutSource, { generate: 'client' }));

	// Verify +layout.svelte calls await refreshPageData() on sign-out and /profile derives currentUser reactively
	assert.match(
		layoutSource,
		/import\s*\{\s*refreshPageData\s*\}\s*from\s*['"]#lib\/client\/navigation['"]/
	);
	assert.match(
		layoutSource,
		/async function doLogout\(\)[\s\S]*?await syncSessionCookie\(null\);[\s\S]*?await refreshPageData\(\);/
	);
	assert.match(profileSource, /const currentUser = \$derived\(data\?\.currentUser \?\? null\);/);
	assert.doesNotMatch(profileSource, /defaultAccountName \|\| currentUser\?\.email/);

	// 1. Magic-link user with email metadata renders blank fullName and earns 0 completion points until named
	const magicHarness = createProfilePageHarness(
		{
			currentUser: {
				id: 'user-magic',
				email: 'magic@3fp.org',
				user_metadata: { full_name: 'magic@3fp.org' }
			},
			profile: { full_name: 'magic@3fp.org', phone: null, avatar_url: '', bio: '' },
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null
		},
		async () => new Response('{}', { status: 200 })
	);

	const initialMagicState = magicHarness.api.getState();
	assert.equal(initialMagicState.fullName, '');
	assert.equal(initialMagicState.emergencyFullName, '');
	assert.equal(initialMagicState.completionScore, 0);

	magicHarness.api.setFields({ fullName: 'Maya Chen' });
	assert.equal(magicHarness.api.getState().completionScore, 11);

	// 1b. Named account without an existing road_id_profiles row starts with emergencyNameOverridden === false
	const unsetRoadHarness = createProfilePageHarness(
		{
			currentUser: { id: 'user-unset', email: 'maya@3fp.org', user_metadata: {} },
			profile: { full_name: 'Maya Chen', phone: '+14805550101', avatar_url: '', bio: '' },
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null
		},
		async () => new Response('{}', { status: 200 })
	);
	assert.equal(unsetRoadHarness.api.getState().emergencyFullName, 'Maya Chen');
	assert.equal(unsetRoadHarness.api.getState().emergencyNameOverridden, false);
	assert.equal(unsetRoadHarness.api.getState().emergencyPhoneOverridden, false);

	// 2. Partial newContact draft and partial inline contacts are rejected, cleared inline contacts delete cleanly, and override flags stay synced
	/** @type {{ method: string, url: string, body: any }[]} */
	const requests = [];
	const editHarness = createProfilePageHarness(
		{
			currentUser: { id: 'user-edit', email: 'maya@3fp.org', user_metadata: {} },
			profile: { full_name: 'Maya Nickname', phone: '+14805550101', avatar_url: '', bio: '' },
			roadIdProfile: {
				user_id: 'user-edit',
				full_name: 'Maya Legal',
				phone: '+14805559999',
				has_explicit_name: true,
				has_explicit_phone: true,
				blood_type: 'O+',
				allergies: 'Latex',
				medication: 'Aspirin'
			},
			emergencyContacts: [
				{
					id: 77,
					contact_name: 'Obsolete Contact',
					contact_phone: '+14805550199',
					contact_relationship: 'Friend'
				},
				{
					id: 88,
					contact_name: 'Inline Row Contact',
					contact_phone: '+14805550188',
					contact_relationship: 'Sibling'
				}
			],
			claimedCodes: ['3feetpls'],
			linkedCodes: [{ code: '3feetpls', created_at: null }],
			claimedCode: '3feetpls'
		},
		async (url, options = {}) => {
			const method = options.method || 'GET';
			const parsed = options.body ? JSON.parse(String(options.body)) : null;
			requests.push({ method, url: String(url), body: parsed });
			if (url === '/api/profile' && method === 'PATCH') {
				return new Response(
					JSON.stringify({
						profile: {
							user_id: 'user-edit',
							full_name: 'Maya Nickname',
							phone: '+14805550101',
							emergency_contact_name: parsed.emergency_contact_name || null,
							emergency_contact_phone: parsed.emergency_contact_phone || null
						}
					}),
					{ status: 200 }
				);
			}
			if (url === '/api/profile' && method === 'PUT') {
				const retainedContacts = (parsed.safety?.emergency_contacts ?? []).filter(
					(/** @type {any} */ c) =>
						String(c.contact_name ?? '').trim() ||
						String(c.contact_phone ?? '').trim() ||
						String(c.contact_relationship ?? '').trim()
				);
				return new Response(
					JSON.stringify({
						profile: {
							user_id: 'user-edit',
							full_name: parsed.full_name,
							phone: '+14805550101'
						},
						roadIdProfile: {
							user_id: 'user-edit',
							full_name:
								parsed.safety && 'full_name' in parsed.safety ? parsed.safety.full_name : null,
							phone: parsed.safety && 'phone' in parsed.safety ? parsed.safety.phone : null,
							has_explicit_name: Boolean(parsed.safety && 'full_name' in parsed.safety),
							has_explicit_phone: Boolean(parsed.safety && 'phone' in parsed.safety),
							blood_type: parsed.safety.blood_type,
							allergies: parsed.safety.allergies,
							medication: parsed.safety.medication
						},
						safetyProfile: {
							blood_type: parsed.safety.blood_type,
							allergies: parsed.safety.allergies,
							medication: parsed.safety.medication
						},
						emergencyContacts: retainedContacts
					}),
					{ status: 200 }
				);
			}
			return new Response('{}', { status: 200 });
		}
	);

	// Partial draft contact is rejected before making any network calls
	editHarness.api.setFields({
		newContact: { contact_name: 'Partial Contact', contact_phone: '', contact_relationship: '' }
	});
	await editHarness.api.saveProfile();
	assert.match(editHarness.api.getState().saveError, /phone number/i);
	assert.equal(requests.length, 0);

	// Removing staged row #88 stages deletion locally until unified Save changes commits
	editHarness.api.setFields({
		newContact: { contact_name: '', contact_phone: '', contact_relationship: '' }
	});
	editHarness.api.handleRemoveStagedContact(1);
	assert.equal(requests.length, 0);
	assert.equal(editHarness.api.getState().emergencyContacts.length, 1);

	// Clear remaining contact #77 inline, clear Emergency ID overrides to "", and submit unified saveProfile
	requests.length = 0;
	editHarness.api.setFields({
		emergencyFullName: '',
		emergencyPhone: '',
		emergencyNameOverridden: true,
		emergencyPhoneOverridden: true,
		emergencyContacts: [{ id: 77, contact_name: '', contact_phone: '', contact_relationship: '' }]
	});
	await editHarness.api.saveProfile();

	assert.equal(editHarness.api.getState().saveError, '');
	assert.deepEqual(
		requests.map((r) => `${r.method} ${r.url}`),
		['PUT /api/profile']
	);
	assert.equal(requests[0].body.safety.full_name, '');
	assert.equal(requests[0].body.safety.phone, '');
	assert.equal(editHarness.api.getState().emergencyContacts.length, 0);
	assert.equal(editHarness.api.getState().emergencyNameOverridden, true);
	assert.equal(editHarness.api.getState().emergencyPhoneOverridden, true);

	// Subsequent unified Save changes continues honoring cleared overrides ("") instead of copying Maya Nickname
	requests.length = 0;
	await editHarness.api.saveProfile();
	assert.equal(requests[0].method, 'PUT');
	assert.equal(requests[0].url, '/api/profile');
	assert.equal(requests[0].body.safety.full_name, '');
	assert.equal(requests[0].body.safety.phone, '');

	// 3. Sign-out refresh transitions data.currentUser to null and clears medical state immediately
	editHarness.updateData({
		currentUser: null,
		profile: null,
		roadIdProfile: null,
		safetyProfile: { blood_type: '', allergies: '', medication: '' },
		emergencyContacts: [],
		claimedCodes: [],
		linkedCodes: [],
		claimedCode: null
	});
	const afterLogout = editHarness.api.getState();
	assert.equal(afterLogout.currentUser, null);
	assert.equal(afterLogout.emergencyBloodType, '');
	assert.equal(afterLogout.emergencyAllergies, '');
	assert.equal(afterLogout.emergencyMedication, '');
	assert.equal(afterLogout.emergencyContacts.length, 0);
	assert.equal(afterLogout.linkedCodes.length, 0);
	assert.equal(afterLogout.claimedNoticeCode, null);

	// 4. Legacy whitespace-only overrides ("   ", "\t") stay explicit clears through initial load,
	//    session rehydration (null -> user), and unified saveProfile without submitting inherited identity
	/** @type {{ method: string, url: string, body: any }[]} */
	const wsRequests = [];
	const wsFetch = async (/** @type {string} */ url, /** @type {RequestInit} */ options = {}) => {
		const method = options.method || 'GET';
		const parsed = options.body ? JSON.parse(String(options.body)) : null;
		wsRequests.push({ method, url: String(url), body: parsed });
		return new Response(
			JSON.stringify({
				profile: {
					user_id: 'user-ws',
					full_name: parsed?.full_name ?? 'Maya Chen',
					phone: '+14805550101'
				},
				roadIdProfile: {
					user_id: 'user-ws',
					full_name:
						parsed?.safety && 'full_name' in parsed.safety ? parsed.safety.full_name : null,
					phone: parsed?.safety && 'phone' in parsed.safety ? parsed.safety.phone : null,
					has_explicit_name: Boolean(parsed?.safety && 'full_name' in parsed.safety),
					has_explicit_phone: Boolean(parsed?.safety && 'phone' in parsed.safety),
					blood_type: 'A+',
					allergies: '',
					medication: ''
				},
				safetyProfile: { blood_type: 'A+', allergies: '', medication: '' },
				emergencyContacts: []
			}),
			{ status: 200 }
		);
	};

	const initialWhitespaceHarness = createProfilePageHarness(
		{
			currentUser: {
				id: 'user-ws',
				email: 'maya@3fp.org',
				user_metadata: { full_name: 'Maya Chen' }
			},
			profile: { full_name: 'Maya Chen', phone: '+14805550101', avatar_url: '', bio: '' },
			roadIdProfile: {
				user_id: 'user-ws',
				full_name: '   ',
				phone: ' \t\n ',
				has_explicit_name: true,
				has_explicit_phone: true,
				blood_type: 'A+',
				allergies: '',
				medication: ''
			},
			emergencyContacts: [],
			claimedCodes: ['WSBAND01'],
			linkedCodes: [{ code: 'WSBAND01', created_at: null }],
			claimedCode: null
		},
		wsFetch
	);
	assert.equal(initialWhitespaceHarness.api.getState().fullName, 'Maya Chen');
	assert.equal(initialWhitespaceHarness.api.getState().emergencyFullName, '');
	assert.equal(initialWhitespaceHarness.api.getState().emergencyPhone, '');
	assert.equal(initialWhitespaceHarness.api.getState().emergencyNameOverridden, true);
	assert.equal(initialWhitespaceHarness.api.getState().emergencyPhoneOverridden, true);

	await initialWhitespaceHarness.api.saveProfile();
	assert.equal(wsRequests.length, 1);
	assert.equal(wsRequests[0].body.full_name, 'Maya Chen');
	assert.equal(wsRequests[0].body.safety.full_name, '');
	assert.equal(wsRequests[0].body.safety.phone, '');

	// Session rehydration from signed-out initial state -> signed-in with raw legacy whitespace-only overrides
	// (plus partial whitespace-only name override + unset null phone)
	wsRequests.length = 0;
	const rehydratedWhitespaceHarness = createProfilePageHarness(
		{
			currentUser: null,
			profile: null,
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null
		},
		wsFetch
	);
	rehydratedWhitespaceHarness.updateData({
		currentUser: {
			id: 'user-ws',
			email: 'maya@3fp.org',
			user_metadata: { full_name: 'Maya Chen' }
		},
		profile: { full_name: 'Maya Chen', phone: '+14805550101', avatar_url: '', bio: '' },
		roadIdProfile: {
			user_id: 'user-ws',
			full_name: '   ',
			phone: '   ',
			blood_type: 'A+',
			allergies: '',
			medication: ''
		},
		emergencyContacts: [],
		claimedCodes: ['WSBAND01'],
		linkedCodes: [{ code: 'WSBAND01', created_at: null }],
		claimedCode: null
	});
	const rehydratedState = rehydratedWhitespaceHarness.api.getState();
	assert.equal(rehydratedState.fullName, 'Maya Chen');
	assert.equal(rehydratedState.emergencyFullName, '');
	assert.equal(rehydratedState.emergencyPhone, '');
	assert.equal(rehydratedState.emergencyNameOverridden, true);
	assert.equal(rehydratedState.emergencyPhoneOverridden, true);

	await rehydratedWhitespaceHarness.api.saveProfile();
	assert.equal(wsRequests.length, 1);
	assert.equal(wsRequests[0].body.safety.full_name, '');
	assert.equal(wsRequests[0].body.safety.phone, '');

	// Partial legacy whitespace override (full_name: '   ', phone: null) rehydrates with name overridden ("")
	// and phone unset (inheriting account phone and omitting safety.phone on saveProfile)
	wsRequests.length = 0;
	rehydratedWhitespaceHarness.updateData({
		currentUser: {
			id: 'user-ws-partial',
			email: 'alex@3fp.org',
			user_metadata: { full_name: 'Alex Diaz' }
		},
		profile: { full_name: 'Alex Diaz', phone: '+16025550177', avatar_url: '', bio: '' },
		roadIdProfile: {
			user_id: 'user-ws-partial',
			full_name: '   ',
			phone: null,
			has_explicit_name: true,
			has_explicit_phone: false,
			blood_type: 'B+',
			allergies: '',
			medication: ''
		},
		emergencyContacts: [],
		claimedCodes: [],
		linkedCodes: [],
		claimedCode: null
	});
	const partialRehydrated = rehydratedWhitespaceHarness.api.getState();
	assert.equal(partialRehydrated.emergencyFullName, '');
	assert.equal(partialRehydrated.emergencyNameOverridden, true);
	assert.equal(partialRehydrated.emergencyPhone, '(602) 555-0177');
	assert.equal(partialRehydrated.emergencyPhoneOverridden, false);

	await rehydratedWhitespaceHarness.api.saveProfile();
	assert.equal(wsRequests.length, 1);
	assert.equal(wsRequests[0].body.safety.full_name, '');
	assert.equal('phone' in wsRequests[0].body.safety, false);

	// In-place reactive mutation on the same `data` reference (same currentUser.id) also preserves
	// legacy whitespace-only explicit clears instead of submitting inherited account identity
	wsRequests.length = 0;
	rehydratedWhitespaceHarness.mutateData((draft) => {
		draft.profile = { full_name: 'Alex Updated', phone: '+16025550177', avatar_url: '', bio: '' };
		draft.roadIdProfile = {
			user_id: 'user-ws-partial',
			full_name: '\t  ',
			phone: ' \r\n ',
			blood_type: 'O-',
			allergies: '',
			medication: ''
		};
	});
	const inPlaceRehydrated = rehydratedWhitespaceHarness.api.getState();
	assert.equal(inPlaceRehydrated.fullName, 'Alex Updated');
	assert.equal(inPlaceRehydrated.emergencyFullName, '');
	assert.equal(inPlaceRehydrated.emergencyPhone, '');
	assert.equal(inPlaceRehydrated.emergencyNameOverridden, true);
	assert.equal(inPlaceRehydrated.emergencyPhoneOverridden, true);

	await rehydratedWhitespaceHarness.api.saveProfile();
	assert.equal(wsRequests.length, 1);
	assert.equal(wsRequests[0].body.full_name, 'Alex Updated');
	assert.equal(wsRequests[0].body.safety.full_name, '');
	assert.equal(wsRequests[0].body.safety.phone, '');

	// 5. Digital QR issuance stays gated when digitalIssuanceAvailable is false and preserves intentional
	//    blank ("") responder overrides + scrubs @-containing names when digitalIssuanceAvailable is true
	/** @type {{ method: string, url: string, body: any }[]} */
	const issueRequests = [];
	const profileSaveRequests = [];
	const issueHarness = createProfilePageHarness(
		{
			currentUser: {
				id: 'user-issue-blank',
				email: 'rider@3fp.org',
				user_metadata: { full_name: 'rider@3fp.org' }
			},
			profile: { full_name: 'Maya Chen', phone: '+14805550101', avatar_url: '', bio: '' },
			roadIdProfile: {
				user_id: 'user-issue-blank',
				full_name: '',
				phone: '',
				has_explicit_name: true,
				has_explicit_phone: true,
				blood_type: 'O+',
				allergies: '',
				medication: ''
			},
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null,
			digitalIssuanceAvailable: false
		},
		async (url, options = {}) => {
			const method = options.method || 'GET';
			const request = {
				method,
				url: String(url),
				body: options.body ? JSON.parse(String(options.body)) : null
			};
			if (request.url === '/api/profile' && method === 'PUT') {
				profileSaveRequests.push(request);
				return new Response(
					JSON.stringify({
						profile: {
							full_name: 'Maya Draft',
							phone: '+16025550199',
							avatar_url: '',
							bio: ''
						},
						roadIdProfile: {
							user_id: 'user-issue-blank',
							full_name: '',
							phone: '',
							has_explicit_name: true,
							has_explicit_phone: true,
							blood_type: 'O+',
							allergies: '',
							medication: ''
						},
						safetyProfile: { blood_type: 'O+', allergies: '', medication: '' },
						emergencyContacts: [
							{
								id: 101,
								contact_name: 'Draft Contact',
								contact_phone: '+16025550102',
								contact_relationship: 'Partner'
							},
							{
								id: 102,
								contact_name: 'New Draft Contact',
								contact_phone: '+16025550103',
								contact_relationship: 'Friend'
							}
						],
						linkedCodes: [{ code: 'qr-23456789abcdefgh', created_at: null }],
						context: {
							location: '',
							home_location: { label: '' },
							interests: [],
							recommendation_focus: []
						},
						hasSmsSubscription: false,
						smsPreferences: {
							phone: '',
							status: 'paused',
							ride_reminders: false,
							volunteer_reminders: false,
							admin_messages: false,
							bike_valet_messages: false
						}
					}),
					{ status: 200 }
				);
			}
			issueRequests.push(request);
			return new Response(
				JSON.stringify({
					ok: true,
					status: 'issued',
					code: 'qr-23456789abcdefgh',
					profile: {
						user_id: 'user-issue-blank',
						full_name: 'Maya Chen',
						phone: '+14805550101',
						blood_type: 'O+',
						allergies: '',
						medication: ''
					},
					codes: [{ code: 'qr-23456789abcdefgh', created_at: null }]
				}),
				{ status: 201 }
			);
		}
	);
	assert.equal(issueHarness.api.getState().digitalIssuanceAvailable, false);
	assert.equal(issueHarness.api.getState().digitalIssuanceDisabled, true);
	await issueHarness.api.handleIssueDigitalCode();
	assert.equal(issueRequests.length, 0);

	issueHarness.mutateData((draft) => {
		draft.digitalIssuanceAvailable = true;
	});
	assert.equal(issueHarness.api.getState().digitalIssuanceAvailable, true);
	assert.equal(issueHarness.api.getState().digitalIssuanceDisabled, false);

	await issueHarness.api.handleIssueDigitalCode();
	assert.equal(issueRequests.length, 1);
	assert.deepEqual(issueRequests[0], {
		method: 'POST',
		url: '/api/v1/road-id-profile/codes',
		body: { action: 'issue' }
	});
	const afterBlankIssue = issueHarness.api.getState();
	assert.equal(afterBlankIssue.activeDigitalCodeCount, 1);
	assert.equal(afterBlankIssue.emergencyFullName, '');
	assert.equal(afterBlankIssue.emergencyPhone, '');
	assert.equal(afterBlankIssue.emergencyNameOverridden, true);
	assert.equal(afterBlankIssue.emergencyPhoneOverridden, true);
	assert.equal(afterBlankIssue.hasUnsavedChanges, false);

	// Issuance updates only the persisted code-list baseline while preserving dirty
	// identity, explicit blank overrides, and staged emergency-contact edits.
	const stagedContact = {
		id: null,
		contact_name: 'Draft Contact',
		contact_phone: '(602) 555-0102',
		contact_relationship: 'Partner'
	};
	const stagedNewContact = {
		contact_name: 'New Draft Contact',
		contact_phone: '(602) 555-0103',
		contact_relationship: 'Friend'
	};
	issueHarness.api.setFields({
		fullName: 'Maya Draft',
		phone: '(602) 555-0199',
		emergencyContacts: [stagedContact],
		newContact: stagedNewContact
	});
	assert.equal(issueHarness.api.getState().hasUnsavedChanges, true);
	await issueHarness.api.handleIssueDigitalCode();
	assert.equal(issueRequests.length, 2);
	const afterDraftIssue = issueHarness.api.getState();
	assert.equal(afterDraftIssue.fullName, 'Maya Draft');
	assert.equal(afterDraftIssue.phone, '(602) 555-0199');
	assert.deepEqual(afterDraftIssue.emergencyContacts, [stagedContact]);
	assert.deepEqual(afterDraftIssue.newContact, stagedNewContact);
	assert.equal(afterDraftIssue.emergencyNameOverridden, true);
	assert.equal(afterDraftIssue.emergencyPhoneOverridden, true);
	assert.equal(afterDraftIssue.hasUnsavedChanges, true);

	await issueHarness.api.saveProfile();
	assert.equal(profileSaveRequests.length, 1);
	const savedDraftBody = profileSaveRequests[0].body;
	assert.equal(savedDraftBody.full_name, 'Maya Draft');
	assert.equal(savedDraftBody.phone, '(602) 555-0199');
	assert.equal(savedDraftBody.safety.full_name, '');
	assert.equal(savedDraftBody.safety.phone, '');
	assert.deepEqual(
		savedDraftBody.safety.emergency_contacts.map((contact) => contact.contact_name),
		['Draft Contact', 'New Draft Contact']
	);
	assert.equal(issueHarness.api.getState().hasUnsavedChanges, false);

	// 6. Issuing when roadIdProfile starts as null (inheriting Section 01) while identity and
	//    contacts have unsaved edits reconciles linkedCodes AND syncs server has_explicit_* flags
	//    so saving afterwards sends clear_emergency_name/phone instead of retaining pre-save values.
	/** @type {{ method: string, url: string, body: any }[]} */
	const nullProfileIssueSaveRequests = [];
	const nullProfileHarness = createProfilePageHarness(
		{
			currentUser: {
				id: 'user-issue-null-roadid',
				email: 'sam@3fp.org',
				user_metadata: { full_name: 'Sam PreSave' }
			},
			profile: {
				full_name: 'Sam PreSave',
				phone: '480-555-0199 ext 7',
				avatar_url: '',
				bio: ''
			},
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null,
			digitalIssuanceAvailable: true
		},
		async (url, options = {}) => {
			const method = options.method || 'GET';
			const request = {
				method,
				url: String(url),
				body: options.body ? JSON.parse(String(options.body)) : null
			};
			if (request.url === '/api/profile' && method === 'PUT') {
				nullProfileIssueSaveRequests.push(request);
				return new Response(
					JSON.stringify({
						profile: {
							full_name: 'Sam Edited',
							phone: '+16025550144',
							avatar_url: '',
							bio: ''
						},
						roadIdProfile: {
							user_id: 'user-issue-null-roadid',
							full_name: '',
							phone: '',
							has_explicit_name: false,
							has_explicit_phone: false,
							blood_type: '',
							allergies: '',
							medication: ''
						},
						safetyProfile: { blood_type: '', allergies: '', medication: '' },
						emergencyContacts: [
							{
								id: 201,
								contact_name: 'Robin Contact',
								contact_phone: '+16025550155',
								contact_relationship: 'Sibling'
							}
						],
						linkedCodes: [{ code: 'qr-9abcdefghjkmnpqr', created_at: null }],
						context: {
							location: '',
							home_location: { label: '' },
							interests: [],
							recommendation_focus: []
						},
						hasSmsSubscription: false,
						smsPreferences: {
							phone: '',
							status: 'paused',
							ride_reminders: false,
							volunteer_reminders: false,
							admin_messages: false,
							bike_valet_messages: false
						}
					}),
					{ status: 200 }
				);
			}
			return new Response(
				JSON.stringify({
					ok: true,
					status: 'issued',
					code: 'qr-9abcdefghjkmnpqr',
					profile: {
						user_id: 'user-issue-null-roadid',
						full_name: 'Sam PreSave',
						phone: '',
						has_explicit_name: true,
						has_explicit_phone: false,
						blood_type: '',
						allergies: '',
						medication: ''
					},
					codes: [{ code: 'qr-9abcdefghjkmnpqr', created_at: null }]
				}),
				{ status: 201 }
			);
		}
	);

	// Edit display name and stage an emergency contact while legacy telephone is still in Section 01:
	// issuance succeeds without touching the dirty fields or requiring a valid phone first
	nullProfileHarness.api.setFields({
		fullName: 'Sam Edited',
		emergencyFullName: 'Sam Edited',
		newContact: {
			contact_name: 'Robin Contact',
			contact_phone: '(602) 555-0155',
			contact_relationship: 'Sibling'
		}
	});
	assert.equal(nullProfileHarness.api.getState().hasUnsavedChanges, true);
	await nullProfileHarness.api.handleIssueDigitalCode();

	const afterNullProfileIssue = nullProfileHarness.api.getState();
	assert.equal(afterNullProfileIssue.activeDigitalCodeCount, 1);
	assert.equal(afterNullProfileIssue.fullName, 'Sam Edited');
	assert.equal(afterNullProfileIssue.phone, '480-555-0199 ext 7');
	assert.equal(afterNullProfileIssue.emergencyNameOverridden, false);
	assert.equal(afterNullProfileIssue.emergencyPhoneOverridden, false);
	assert.equal(afterNullProfileIssue.hasUnsavedChanges, true);

	// Correct the Section 01 phone and save via the single explicit save flow
	nullProfileHarness.api.setFields({
		phone: '(602) 555-0144',
		emergencyPhone: '(602) 555-0144'
	});
	await nullProfileHarness.api.saveProfile();
	assert.equal(nullProfileIssueSaveRequests.length, 1);
	const savedFromNullRoadIdBody = nullProfileIssueSaveRequests[0].body;
	assert.equal(savedFromNullRoadIdBody.full_name, 'Sam Edited');
	assert.equal(savedFromNullRoadIdBody.phone, '(602) 555-0144');
	assert.equal(
		savedFromNullRoadIdBody.safety.clear_emergency_name,
		true,
		'Server-seeded pre-save Ride Tag name must be cleared on save so Emergency ID inherits Section 01'
	);
	assert.equal(nullProfileHarness.api.getState().hasUnsavedChanges, false);
});

test('/profile guards dirty client exits via beforeNavigate and shows amber save cue and Unsaved Draft preview tag', async () => {
	const profileSource = readSource('../../routes/profile/+page.svelte');
	assert.match(
		profileSource,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		profileSource,
		/import\s*\{\s*createUnsavedNavigationGuard\s*\}\s*from\s*'#lib\/client\/navigationCore\.js'/
	);
	assert.match(
		profileSource,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
	);
	assert.match(profileSource, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(profileSource, /\bwindow\.confirm\(/);
	assert.doesNotMatch(profileSource, /\bglobalThis\.confirm\b/);
	assert.match(profileSource, /data-testid="emergency-id-unsaved-banner"/);
	assert.match(profileSource, /Unsaved Emergency ID draft:/);
	assert.match(
		profileSource,
		/data-testid="emergency-id-unsaved-banner"[\s\S]*?onclick=\{saveProfile\}[\s\S]*?disabled=\{saving\}[\s\S]*?Save now/
	);
	assert.doesNotMatch(profileSource, /Jump to Save/);
	assert.match(profileSource, /<RoadIdResponderCard[\s\S]*?dirty=\{hasUnsavedChanges\}/);

	const harness = createProfilePageHarness(
		{
			currentUser: { id: 'user-guard-1', email: 'maya@3fp.org' },
			profile: { full_name: 'Maya Chen', phone: '+14805550101', bio: '', avatar_url: '' },
			roadIdProfile: {
				user_id: 'user-guard-1',
				full_name: 'Maya Chen',
				phone: '+14805550101',
				blood_type: 'O+',
				allergies: 'Penicillin',
				medication: 'Albuterol'
			},
			emergencyContacts: [
				{
					id: 1,
					contact_name: 'Alex Rivera',
					contact_phone: '+447700900077',
					contact_relationship: 'Partner'
				}
			],
			linkedCodes: [{ code: 'qr-9x4m2k7p', created_at: '2026-12-01T00:00:00Z' }],
			context: { location: '', interests: [], recommendation_focus: [] },
			smsPreferences: {
				phone: '',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			}
		},
		async () => new Response('{}', { status: 200 })
	);

	// Clean state does not open ConfirmDialog when opening Responder View
	let cancelled = false;
	harness.triggerBeforeNavigate({
		shallow: false,
		willUnload: false,
		from: { url: new URL('https://3fp.org/profile#road-id') },
		to: { url: new URL('https://3fp.org/roadid/qr-9x4m2k7p') },
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(harness.api.getState().leaveConfirmOpen, false);
	assert.equal(cancelled, false);

	// Make an unsaved edit
	harness.api.setFields({ fullName: 'Maya Chen Edited' });
	assert.equal(harness.api.getState().hasUnsavedChanges, true);

	// Same-pathname /profile hash jump does not open ConfirmDialog
	harness.triggerBeforeNavigate({
		shallow: false,
		willUnload: false,
		from: { url: new URL('https://3fp.org/profile#road-id') },
		to: { url: new URL('https://3fp.org/profile#sms') },
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(harness.api.getState().leaveConfirmOpen, false);
	assert.equal(cancelled, false);

	// willUnload defers to window.onbeforeunload without opening ConfirmDialog
	harness.triggerBeforeNavigate({
		shallow: false,
		willUnload: true,
		from: { url: new URL('https://3fp.org/profile#road-id') },
		to: { url: new URL('https://external.example/') },
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(harness.api.getState().leaveConfirmOpen, false);
	assert.equal(cancelled, false);

	// Navigating to /roadid/qr-9x4m2k7p cancels and opens ConfirmDialog
	harness.triggerBeforeNavigate({
		shallow: false,
		willUnload: false,
		from: { url: new URL('https://3fp.org/profile#road-id') },
		to: { url: new URL('https://3fp.org/roadid/qr-9x4m2k7p') },
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(cancelled, true);
	assert.equal(harness.api.getState().leaveConfirmOpen, true);
	assert.equal(harness.api.unsavedNavigationGuard.getPendingTarget(), '/roadid/qr-9x4m2k7p');

	// Staying closes dialog without navigating
	harness.api.unsavedNavigationGuard.cancelLeave();
	assert.equal(harness.api.getState().leaveConfirmOpen, false);
	assert.equal(harness.api.unsavedNavigationGuard.getPendingTarget(), null);

	// Confirming leave resumes navigation via goto once and closes dialog
	cancelled = false;
	harness.triggerBeforeNavigate({
		shallow: false,
		willUnload: false,
		from: { url: new URL('https://3fp.org/profile#road-id') },
		to: { url: new URL('https://3fp.org/roadid/qr-9x4m2k7p') },
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(cancelled, true);
	assert.equal(harness.api.getState().leaveConfirmOpen, true);
	assert.equal(await harness.api.unsavedNavigationGuard.confirmLeave(), true);
	assert.equal(harness.api.getState().leaveConfirmOpen, false);
});

test('RoadIdResponderCard renders RFC 3966 global tel:+ links, domestic fallbacks, and preview Unsaved Draft tag', async () => {
	const cardSource = readSource('../components/RoadIdResponderCard.svelte');
	const compiled = compile(cardSource, {
		filename: 'RoadIdResponderCard.svelte',
		generate: 'server'
	});
	const rewritten = compiled.js.code
		.replace(
			/from 'svelte\/internal\/server';/,
			`from '${import.meta.resolve('svelte/internal/server')}';`
		)
		.replace(
			/import IconPhone from '@lucide\/svelte\/icons\/phone';/,
			'const IconPhone = () => {};'
		)
		.replace(
			/from '#lib\/utils\/phone';/,
			`from '${new URL('../utils/phone.js', import.meta.url).href}';`
		)
		.replace(
			/from '#lib\/utils\/roadId';/,
			`from '${new URL('../utils/roadId.js', import.meta.url).href}';`
		);
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
	);
	const RoadIdResponderCard = mod.default;

	// Preview mode with dirty=true renders Unsaved Draft badge and preserves global tel:+ links
	const dirtyPreview = renderSvelteComponent(RoadIdResponderCard, {
		props: {
			preview: true,
			dirty: true,
			code: 'qr-9x4m2k7p',
			profile: {
				full_name: 'Maya Chen',
				phone: '+49 30 123456',
				blood_type: 'O+',
				allergies: 'Penicillin',
				medication: 'Albuterol'
			},
			contacts: [
				{
					id: 1,
					contact_name: 'Alex Rivera',
					contact_phone: '+447700900077',
					contact_relationship: 'Partner'
				},
				{
					id: 2,
					contact_name: 'Sam Local',
					contact_phone: '(480) 555-0199',
					contact_relationship: 'Friend'
				},
				{
					id: 3,
					contact_name: 'Bad Prefix',
					contact_phone: '+0123456789',
					contact_relationship: 'Invalid'
				}
			]
		}
	});
	assert.match(dirtyPreview.body, /Unsaved Draft/);
	assert.match(dirtyPreview.body, /Code:\s*qr-9x4m2k7p/);
	assert.match(dirtyPreview.body, /href="tel:\+4930123456"/);
	assert.match(dirtyPreview.body, /href="tel:\+447700900077"/);
	assert.match(dirtyPreview.body, /href="tel:4805550199"/);
	assert.doesNotMatch(dirtyPreview.body, /href="tel:\+0123456789"/);
	assert.match(dirtyPreview.body, /\+0123456789/);

	// Preview mode with dirty=false omits Unsaved Draft badge
	const cleanPreview = renderSvelteComponent(RoadIdResponderCard, {
		props: {
			preview: true,
			dirty: false,
			code: 'qr-9x4m2k7p',
			profile: { full_name: 'Maya Chen', phone: '+14805550101', blood_type: 'O+' },
			contacts: []
		}
	});
	assert.doesNotMatch(cleanPreview.body, /Unsaved Draft/);
	assert.match(cleanPreview.body, /href="tel:\+14805550101"/);

	// Public responder card (preview=false) omits preview banner and Unsaved Draft even if dirty is passed
	const publicCard = renderSvelteComponent(RoadIdResponderCard, {
		props: {
			preview: false,
			dirty: true,
			code: '3feetpls',
			profile: { full_name: 'Maya Chen', phone: '555-0123', blood_type: 'O+' },
			contacts: [
				{
					id: 1,
					contact_name: 'Alex Rivera',
					contact_phone: '+44 20 7946 0958',
					contact_relationship: 'Partner'
				}
			]
		}
	});
	assert.doesNotMatch(publicCard.body, /Unsaved Draft/);
	assert.doesNotMatch(publicCard.body, /Responder View Preview/);
	assert.match(publicCard.body, /href="tel:5550123"/);
	assert.match(publicCard.body, /href="tel:\+442079460958"/);
});

test('RoadIdResponderCard validates headingLevel prop and defaults to h2 with intact heading typography', async () => {
	const cardSource = readSource('../components/RoadIdResponderCard.svelte');
	const compiled = compile(cardSource, {
		filename: 'RoadIdResponderCard.svelte',
		generate: 'server'
	});
	const rewritten = compiled.js.code
		.replace(
			/from 'svelte\/internal\/server';/,
			`from '${import.meta.resolve('svelte/internal/server')}';`
		)
		.replace(
			/import IconPhone from '@lucide\/svelte\/icons\/phone';/,
			'const IconPhone = () => {};'
		)
		.replace(
			/from '#lib\/utils\/phone';/,
			`from '${new URL('../utils/phone.js', import.meta.url).href}';`
		)
		.replace(
			/from '#lib\/utils\/roadId';/,
			`from '${new URL('../utils/roadId.js', import.meta.url).href}';`
		);
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
	);
	const RoadIdResponderCard = mod.default;
	const baseProps = {
		code: '3feetpls',
		profile: { full_name: 'Maya Chen', phone: '+14805550101', blood_type: 'O+' },
		contacts: []
	};

	const defaultCard = renderSvelteComponent(RoadIdResponderCard, { props: baseProps });
	assert.match(
		defaultCard.body,
		/<h2[^>]*class="[^"]*text-surface-50![^"]*text-lg[^"]*font-black[^"]*uppercase[^"]*sm:text-2xl[^"]*"[^>]*>\s*Emergency Information(?:<!---->)?\s*<\/h2>/
	);
	assert.match(
		defaultCard.body,
		/<h2[^>]*class="[^"]*text-surface-50![^"]*text-lg[^"]*font-black[^"]*uppercase[^"]*sm:text-2xl[^"]*"[^>]*>\s*Emergency Contacts(?:<!---->)?\s*<\/h2>/
	);
	assert.doesNotMatch(
		defaultCard.body,
		/<h3[^>]*>\s*Emergency (?:Information|Contacts)(?:<!---->)?\s*<\/h3>/
	);

	for (const level of ['h2', 'h3', 'h4']) {
		const rendered = renderSvelteComponent(RoadIdResponderCard, {
			props: { ...baseProps, headingLevel: level }
		});
		assert.match(
			rendered.body,
			new RegExp(`<${level}[^>]*>\\s*Emergency Information(?:<!---->)?\\s*</${level}>`)
		);
		assert.match(
			rendered.body,
			new RegExp(`<${level}[^>]*>\\s*Emergency Contacts(?:<!---->)?\\s*</${level}>`)
		);
	}

	for (const invalidLevel of ['h1', 'h5', 'div', 'script', '', null]) {
		const rendered = renderSvelteComponent(RoadIdResponderCard, {
			props: { ...baseProps, headingLevel: invalidLevel }
		});
		assert.match(rendered.body, /<h2[^>]*>\s*Emergency Information(?:<!---->)?\s*<\/h2>/);
		assert.match(rendered.body, /<h2[^>]*>\s*Emergency Contacts(?:<!---->)?\s*<\/h2>/);
		if (invalidLevel) {
			assert.doesNotMatch(
				rendered.body,
				new RegExp(
					`<${invalidLevel}[^>]*>\\s*Emergency (?:Information|Contacts)(?:<!---->)?\\s*</${invalidLevel}>`
				)
			);
		}
	}
});

test('/roadid/[code] and /profile wire heading hierarchy, owner login disclosure + focus handoff, and polite confirmation live regions', () => {
	const codePage = readSource('../../routes/roadid/[code]/+page.svelte');
	const profilePage = readSource('../../routes/profile/+page.svelte');

	// /roadid/[code] renders h1#roadid-heading above default-h2 RoadIdResponderCard
	const h1Idx = codePage.indexOf('id="roadid-heading"');
	const cardIdx = codePage.indexOf('<RoadIdResponderCard {profile} {code} />');
	assert.ok(h1Idx >= 0 && cardIdx > h1Idx);

	// /profile renders RoadIdResponderCard with headingLevel="h4" under <h3>Live Responder Preview</h3>
	assert.match(
		profilePage,
		/<h3[^>]*>\s*Live Responder Preview\s*<\/h3>[\s\S]{0,600}<RoadIdResponderCard[\s\S]*?headingLevel="h4"[\s\S]*?\/>/
	);

	// Owner login toggle wires aria-expanded, conditional aria-controls, form id, and tick() focus handoff to #owner-email
	assert.match(codePage, /import\s*\{\s*tick\s*\}\s*from\s*'svelte';/);
	assert.match(
		codePage,
		/<button[\s\S]*?aria-expanded=\{showLogin\}[\s\S]*?aria-controls=\{showLogin \? 'owner-login-form' : undefined\}[\s\S]*?onclick=\{handleToggleOwnerLogin\}[\s\S]*?>\s*Owner\? Edit Emergency ID\s*<\/button>/
	);
	assert.match(
		codePage,
		/const handleToggleOwnerLogin = async \(\) => \{[\s\S]*?await tick\(\);[\s\S]*?ownerEmailInput\?\.focus\(\);[\s\S]*?\};/
	);
	assert.match(codePage, /<form[\s\S]*?id="owner-login-form"/);
	assert.match(codePage, /<input[\s\S]*?bind:this=\{ownerEmailInput\}[\s\S]*?id="owner-email"/);

	// Both submissionSuccess confirmation banners expose role="status" and aria-live="polite"
	const successBanners = [
		...codePage.matchAll(/\{:else if submissionSuccess\}\s*<div([\s\S]*?)>/g)
	];
	assert.equal(successBanners.length, 2);
	for (const [, attrs] of successBanners) {
		assert.match(attrs, /\brole="status"/);
		assert.match(attrs, /\baria-live="polite"/);
	}
});

test('lookupRoadIdCode returns HTTP 404 on PGRST116 and HTTP 503 on database or network errors without running lowercase fallback on DB failures', async () => {
	// 1. PGRST116 missing row returns HTTP 404
	let queriedCodes = [];
	const missingStub = {
		from() {
			let codeArg = '';
			return {
				select() {
					return this;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					if (col === 'code') codeArg = String(val);
					return this;
				},
				single() {
					queriedCodes.push(codeArg);
					return Promise.resolve({
						data: null,
						error: { code: 'PGRST116', message: 'The result contains 0 rows' }
					});
				}
			};
		}
	};

	const missingRes = await lookupRoadIdCode({
		serviceSupabase: missingStub,
		rawCode: 'MISSING01'
	});
	assert.equal(missingRes.ok, false);
	assert.equal(missingRes.status, 404);
	assert.deepEqual(queriedCodes, ['MISSING01']);

	// 2. Non-PGRST116 database error on uppercase qr- code returns HTTP 503 and skips lowercase fallback
	queriedCodes = [];
	const dbErrorStub = {
		from() {
			let codeArg = '';
			return {
				select() {
					return this;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					if (col === 'code') codeArg = String(val);
					return this;
				},
				single() {
					queriedCodes.push(codeArg);
					return Promise.resolve({
						data: null,
						error: { code: '57014', message: 'canceling statement due to statement timeout' }
					});
				}
			};
		}
	};

	const dbErrorRes = await lookupRoadIdCode({
		serviceSupabase: dbErrorStub,
		rawCode: 'QR-23456789ABCDEFGH'
	});
	assert.equal(dbErrorRes.ok, false);
	assert.equal(dbErrorRes.status, 503);
	assert.doesNotMatch(dbErrorRes.error || '', /57014|statement timeout/i);
	assert.deepEqual(queriedCodes, ['QR-23456789ABCDEFGH']);

	// 3. Lowercase fallback still runs on PGRST116 for uppercase qr- code, and returns 503 if fallback errors
	queriedCodes = [];
	const fallbackDbErrorStub = {
		from() {
			let codeArg = '';
			return {
				select() {
					return this;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					if (col === 'code') codeArg = String(val);
					return this;
				},
				single() {
					queriedCodes.push(codeArg);
					if (codeArg === 'QR-23456789ABCDEFGH') {
						return Promise.resolve({
							data: null,
							error: { code: 'PGRST116', message: 'Row not found' }
						});
					}
					return Promise.resolve({
						data: null,
						error: { code: '08006', message: 'connection failure' }
					});
				}
			};
		}
	};

	const fallbackErrorRes = await lookupRoadIdCode({
		serviceSupabase: fallbackDbErrorStub,
		rawCode: 'QR-23456789ABCDEFGH'
	});
	assert.equal(fallbackErrorRes.ok, false);
	assert.equal(fallbackErrorRes.status, 503);
	assert.deepEqual(queriedCodes, ['QR-23456789ABCDEFGH', 'qr-23456789abcdefgh']);

	// 4. Thrown network/transport error returns HTTP 503
	const throwingStub = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				single() {
					return Promise.reject(new Error('ECONNRESET'));
				}
			};
		}
	};

	const thrownRes = await lookupRoadIdCode({
		serviceSupabase: throwingStub,
		rawCode: '3feetpls'
	});
	assert.equal(thrownRes.ok, false);
	assert.equal(thrownRes.status, 503);
	assert.doesNotMatch(thrownRes.error || '', /ECONNRESET/i);
});

test('GET /api/v1/code/[code] preserves 404, 500, and 503 status codes and attaches cache-control: no-store to error responses', async () => {
	ensureRoadIdRouteHooks();
	const { GET } = await import('../../routes/api/v1/code/[code]/+server.js');
	const makeEvent = (/** @type {string} */ code, /** @type {string} */ ip) =>
		/** @type {any} */ ({
			params: { code },
			cookies: {},
			request: new Request(`https://3fp.org/api/v1/code/${encodeURIComponent(code)}`),
			getClientAddress: () => ip
		});

	// Invalid format -> 404 + no-store
	/** @type {any} */ (globalThis).__roadIdCodeEndpointCtx = {
		supabase: null,
		session: { user: null }
	};
	const invalidRes = await GET(makeEvent('bad', '203.0.113.10'));
	assert.equal(invalidRes.status, 404);
	assert.equal(invalidRes.headers.get('cache-control'), 'no-store');

	// Missing service client -> 500 + no-store
	const missingClientRes = await GET(makeEvent('3feetpls', '203.0.113.11'));
	assert.equal(missingClientRes.status, 500);
	assert.equal(missingClientRes.headers.get('cache-control'), 'no-store');

	// Database outage -> 503 + no-store
	/** @type {any} */ (globalThis).__roadIdCodeEndpointCtx = {
		supabase: {
			from() {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					single() {
						return Promise.resolve({
							data: null,
							error: { code: '57014', message: 'timeout' }
						});
					}
				};
			}
		},
		session: { user: null }
	};
	const outageRes = await GET(makeEvent('3feetpls', '203.0.113.12'));
	assert.equal(outageRes.status, 503);
	assert.equal(outageRes.headers.get('cache-control'), 'no-store');
});

test('/roadid/[code]/+page.server.js maps 404, 429, 500, 503, invalid JSON, and network failures to typed lookupStatus values', async () => {
	const { load } = await import('../../routes/roadid/[code]/+page.server.js');
	const cookies = /** @type {any} */ ({ get: () => undefined });
	/** @param {string} code @param {any} fetchFn */
	const runLoad = (code, fetchFn) =>
		load(/** @type {any} */ ({ params: { code }, cookies, fetch: fetchFn }));

	// HTTP 404 -> not_found
	const notFoundData = await runLoad(
		'missing99',
		async () =>
			new Response(JSON.stringify({ error: 'Profile not found.' }), {
				status: 404,
				headers: { 'content-type': 'application/json' }
			})
	);
	assert.equal(notFoundData.lookupStatus, 'not_found');
	assert.equal(notFoundData.notFound, true);
	assert.equal(notFoundData.retryAfterSeconds, null);
	assert.equal(notFoundData.code, 'missing99');

	// HTTP 429 with numeric Retry-After -> rate_limited + parsed retryAfterSeconds
	const rateLimitedData = await runLoad(
		'3feetpls',
		async () =>
			new Response(JSON.stringify({ error: 'Too many requests.' }), {
				status: 429,
				headers: { 'content-type': 'application/json', 'retry-after': '45' }
			})
	);
	assert.equal(rateLimitedData.lookupStatus, 'rate_limited');
	assert.equal(rateLimitedData.notFound, false);
	assert.equal(rateLimitedData.retryAfterSeconds, 45);

	// HTTP 500 -> unavailable
	const serverErrorData = await runLoad(
		'3feetpls',
		async () =>
			new Response(JSON.stringify({ error: 'Service client is unavailable.' }), {
				status: 500,
				headers: { 'content-type': 'application/json' }
			})
	);
	assert.equal(serverErrorData.lookupStatus, 'unavailable');
	assert.equal(serverErrorData.notFound, false);
	assert.equal(serverErrorData.retryAfterSeconds, null);

	// HTTP 503 -> unavailable
	const unavailableData = await runLoad(
		'3feetpls',
		async () =>
			new Response(JSON.stringify({ error: 'Temporarily unavailable.' }), {
				status: 503,
				headers: { 'content-type': 'application/json' }
			})
	);
	assert.equal(unavailableData.lookupStatus, 'unavailable');
	assert.equal(unavailableData.notFound, false);

	// Invalid JSON on HTTP 200 -> unavailable
	const badJsonData = await runLoad(
		'3feetpls',
		async () => new Response('<html>502 Bad Gateway</html>', { status: 200 })
	);
	assert.equal(badJsonData.lookupStatus, 'unavailable');
	assert.equal(badJsonData.notFound, false);

	// Rejected fetch (network failure) -> unavailable
	const networkErrorData = await runLoad('3feetpls', async () => {
		throw new TypeError('fetch failed');
	});
	assert.equal(networkErrorData.lookupStatus, 'unavailable');
	assert.equal(networkErrorData.notFound, false);

	// HTTP 200 valid payload -> ok
	const okData = await runLoad(
		'3feetpls',
		async () =>
			new Response(
				JSON.stringify({
					code: '3feetpls',
					profile: { full_name: 'Maya Chen', claimed: true, is_owner: false }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
	);
	assert.equal(okData.lookupStatus, 'ok');
	assert.equal(okData.notFound, false);
	assert.equal(okData.qrData?.profile?.full_name, 'Maya Chen');
});
