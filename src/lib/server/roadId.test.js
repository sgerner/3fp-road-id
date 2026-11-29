import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { compile, parse } from 'svelte/compiler';
import {
	claimRoadIdCodeForUser,
	ensureRoadIdProfileExists,
	formatPublicResponderProfile,
	normalizeRoadIdCodeInput,
	pickRoadIdProfileFields,
	resolveConfirmRedirectDestination,
	unlinkRoadIdCodeForUser
} from './roadId.js';
import { formatPhoneNumber, normalizePhoneNumber } from '#lib/utils/phone.js';
import { encodeQrMatrix, renderPrintableQrSheetSvg, renderQrSvg } from '../utils/qr.js';
import {
	ALLERGY_OPTIONS,
	BLOOD_TYPE_OPTIONS,
	MEDICATION_OPTIONS,
	ROAD_ID_STRING_FIELDS,
	hasBloodTypeChanged,
	isValidRoadIdEmail,
	normalizeMedicationItem,
	normalizeRoadIdProfile,
	splitCommaItems
} from '#lib/utils/roadId.js';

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

test('formatPublicResponderProfile, seed helpers, and GET /api/v1/code/[code] never expose @-containing full_name emails', async () => {
	const emailProfile = {
		user_id: 'user-email-1',
		full_name: 'private.rider+magic@3fp.org',
		phone: '+14805550101',
		blood_type: 'O+',
		allergies: 'Bees',
		medication: 'Albuterol',
		emergency_contacts: []
	};

	assert.equal(formatPublicResponderProfile(emailProfile, false)?.full_name, '');
	assert.equal(formatPublicResponderProfile(emailProfile, true)?.full_name, '');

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
});

/**
 * Evaluates `/profile/+page.svelte` instance script with lightweight Svelte 5 rune shims
 * so unit tests can exercise mount state, saveEmergencyProfile, saveProfile, and sign-out effects.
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
			claimedNoticeCode,
			completionScore,
			emergencySaveError,
			emergencySaveSuccess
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
		saveEmergencyProfile,
		saveProfile
	};`;

	const sandbox = vm.createContext({
		console,
		URL,
		Blob,
		FormData,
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
		window: { dispatchEvent() {} },
		fetch: fetchImpl,
		formatPhoneNumber,
		normalizePhoneNumber,
		renderPrintableQrSheetSvg: () => '<svg></svg>',
		renderQrSvg: () => '<svg></svg>',
		ALLERGY_OPTIONS,
		BLOOD_TYPE_OPTIONS,
		MEDICATION_OPTIONS,
		normalizeMedicationItem,
		splitCommaItems,
		IconUsers: {},
		IconBike: {},
		IconHandHeart: {},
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
		updateData(/** @type {Record<string, any>} */ nextData) {
			propsHolder.data = nextData;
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
	assert.equal(magicHarness.api.getState().completionScore, 17);

	// 2. Partial newContact draft is rejected, inline cleared contact triggers DELETE, and override flags stay synced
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
			if (url === '/api/v1/road-id-profile') {
				return new Response(
					JSON.stringify({
						profile: {
							user_id: 'user-edit',
							full_name: parsed.full_name,
							phone: parsed.phone,
							blood_type: parsed.blood_type,
							allergies: parsed.allergies,
							medication: parsed.medication
						}
					}),
					{ status: 200 }
				);
			}
			if (String(url).startsWith('/api/v1/emergency-contacts/') && method === 'DELETE') {
				return new Response(JSON.stringify({ message: 'Contact deleted successfully' }), {
					status: 200
				});
			}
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
				return new Response(
					JSON.stringify({
						profile: {
							user_id: 'user-edit',
							full_name: parsed.full_name,
							phone: '+14805550101'
						},
						roadIdProfile: {
							user_id: 'user-edit',
							full_name: parsed.safety.full_name,
							phone: parsed.safety.phone,
							blood_type: parsed.safety.blood_type,
							allergies: parsed.safety.allergies,
							medication: parsed.safety.medication
						},
						safetyProfile: {
							blood_type: parsed.safety.blood_type,
							allergies: parsed.safety.allergies,
							medication: parsed.safety.medication
						},
						emergencyContacts: []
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
	await editHarness.api.saveEmergencyProfile();
	assert.match(editHarness.api.getState().emergencySaveError, /name and phone/i);
	assert.equal(requests.length, 0);

	// Clear the draft, clear existing contact #77 inline, and clear Emergency ID overrides to ""
	editHarness.api.setFields({
		newContact: { contact_name: '', contact_phone: '', contact_relationship: '' },
		emergencyFullName: '',
		emergencyPhone: '',
		emergencyNameOverridden: true,
		emergencyPhoneOverridden: true,
		emergencyContacts: [{ id: 77, contact_name: '', contact_phone: '', contact_relationship: '' }]
	});
	await editHarness.api.saveEmergencyProfile();

	assert.equal(editHarness.api.getState().emergencySaveError, '');
	assert.deepEqual(
		requests.map((r) => `${r.method} ${r.url}`),
		['PUT /api/v1/road-id-profile', 'DELETE /api/v1/emergency-contacts/77', 'PATCH /api/profile']
	);
	assert.equal(requests[0].body.full_name, '');
	assert.equal(requests[0].body.phone, '');
	assert.equal(editHarness.api.getState().emergencyContacts.length, 0);
	assert.equal(editHarness.api.getState().emergencyNameOverridden, true);
	assert.equal(editHarness.api.getState().emergencyPhoneOverridden, true);

	// Saving Emergency ID again without contact mutations skips unconditional PATCH /api/profile
	requests.length = 0;
	await editHarness.api.saveEmergencyProfile();
	assert.deepEqual(
		requests.map((r) => `${r.method} ${r.url}`),
		['PUT /api/v1/road-id-profile']
	);

	// Subsequent general Save profile honors cleared overrides ("") instead of copying Maya Nickname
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
});
