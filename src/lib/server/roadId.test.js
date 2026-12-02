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
		/emergencyNameOverridden =\s*emergencyNameOverridden \|\|\s*Boolean\(nextRoadName\)/
	);
	assert.match(
		profilePage,
		/emergencyPhoneOverridden =\s*emergencyPhoneOverridden \|\|\s*Boolean\(String\(payload\.roadIdProfile\.phone \?\? ''\)\.trim\(\)\)/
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
			claimedNoticeCode,
			completionScore,
			saveError,
			saveSuccess,
			contactError,
			contactSuccess
		}),
		setFields: (patch) => {
			if ('fullName' in patch) fullName = patch.fullName;
			if ('phone' in patch) phone = patch.phone;
			if ('emergencyFullName' in patch) emergencyFullName = patch.emergencyFullName;
			if ('emergencyPhone' in patch) emergencyPhone = patch.emergencyPhone;
			if ('emergencyNameOverridden' in patch) emergencyNameOverridden = patch.emergencyNameOverridden;
			if ('emergencyPhoneOverridden' in patch) emergencyPhoneOverridden = patch.emergencyPhoneOverridden;
			if ('emergencyBloodType' in patch) emergencyBloodType = patch.emergencyBloodType;
			if ('emergencyAllergies' in patch) emergencyAllergies = patch.emergencyAllergies;
			if ('emergencyMedication' in patch) emergencyMedication = patch.emergencyMedication;
			if ('emergencyContacts' in patch) emergencyContacts = patch.emergencyContacts;
			if ('newContact' in patch) newContact = patch.newContact;
		},
		saveProfile,
		handleSaveExistingContact,
		handleDeleteContact
	};`;

	const sandbox = vm.createContext({
		console,
		URL,
		URLSearchParams,
		Blob,
		FormData,
		page: { url: new URL('https://3fp.org/profile') },
		afterNavigate: () => {},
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
	assert.equal(magicHarness.api.getState().completionScore, 17);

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
	assert.match(editHarness.api.getState().saveError, /name and phone/i);
	assert.equal(requests.length, 0);

	// Clearing all fields on inline row #88 and clicking Save Contact issues DELETE + PATCH sync
	const contactsBeforeInlineDelete = editHarness.api.getState().emergencyContacts;
	contactsBeforeInlineDelete[1] = {
		id: 88,
		contact_name: '',
		contact_phone: '',
		contact_relationship: ''
	};
	editHarness.api.setFields({
		newContact: { contact_name: '', contact_phone: '', contact_relationship: '' },
		emergencyContacts: contactsBeforeInlineDelete
	});
	await editHarness.api.handleSaveExistingContact(contactsBeforeInlineDelete[1], 1);
	assert.deepEqual(
		requests.map((r) => `${r.method} ${r.url}`),
		['DELETE /api/v1/emergency-contacts/88', 'PATCH /api/profile']
	);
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
					full_name: '',
					phone: '',
					has_explicit_name: true,
					has_explicit_phone: true,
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

	// 5. Same-user refresh preserves locally dirty profile and Road ID fields even when server seed changes,
	//    updates locally clean fields, and resets all fields on identity changes
	const dirtyCleanHarness = createProfilePageHarness(
		{
			currentUser: { id: 'user-dirty-1', email: 'alex@3fp.org', user_metadata: {} },
			profile: {
				full_name: 'Alex Server v1',
				phone: '+14805550101',
				avatar_url: '',
				bio: 'Bio v1'
			},
			roadIdProfile: {
				user_id: 'user-dirty-1',
				full_name: 'Alex Responder v1',
				phone: '+14805559001',
				has_explicit_name: true,
				has_explicit_phone: true,
				blood_type: 'A+',
				allergies: 'Latex',
				medication: 'Albuterol'
			},
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: [],
			claimedCode: null
		},
		wsFetch
	);

	// User edits fullName and emergencyAllergies locally; phone and emergencyBloodType stay clean
	dirtyCleanHarness.api.setFields({
		fullName: 'Alex Local Draft',
		emergencyAllergies: 'Latex, Bee stings',
		newContact: {
			contact_name: 'Draft Contact',
			contact_phone: '4805550199',
			contact_relationship: 'Partner'
		}
	});

	// Same-user refresh arrives with updated server values for BOTH dirty and clean fields
	dirtyCleanHarness.updateData({
		currentUser: { id: 'user-dirty-1', email: 'alex@3fp.org', user_metadata: {} },
		profile: { full_name: 'Alex Server v2', phone: '+14805550222', avatar_url: '', bio: 'Bio v2' },
		roadIdProfile: {
			user_id: 'user-dirty-1',
			full_name: 'Alex Responder v2',
			phone: '+14805559002',
			has_explicit_name: true,
			has_explicit_phone: true,
			blood_type: 'O-',
			allergies: 'Penicillin',
			medication: 'EpiPen'
		},
		emergencyContacts: [],
		claimedCodes: [],
		linkedCodes: [],
		claimedCode: null
	});

	const afterSameUserRefresh = dirtyCleanHarness.api.getState();
	assert.equal(afterSameUserRefresh.fullName, 'Alex Local Draft');
	assert.equal(afterSameUserRefresh.emergencyAllergies, 'Latex, Bee stings');
	assert.equal(afterSameUserRefresh.newContact.contact_name, 'Draft Contact');
	assert.equal(afterSameUserRefresh.phone, '(480) 555-0222');
	assert.equal(afterSameUserRefresh.emergencyFullName, 'Alex Responder v2');
	assert.equal(afterSameUserRefresh.emergencyPhone, '(480) 555-9002');
	assert.equal(afterSameUserRefresh.emergencyBloodType, 'O-');
	assert.equal(afterSameUserRefresh.emergencyMedication, 'EpiPen');

	// Identity change (user-dirty-1 -> user-dirty-2) resets dirty fields and drafts to new identity seed
	dirtyCleanHarness.updateData({
		currentUser: { id: 'user-dirty-2', email: 'jordan@3fp.org', user_metadata: {} },
		profile: { full_name: 'Jordan Patel', phone: '+16025550333', avatar_url: '', bio: '' },
		roadIdProfile: {
			user_id: 'user-dirty-2',
			full_name: 'Jordan Legal',
			phone: '+16025550444',
			has_explicit_name: true,
			has_explicit_phone: true,
			blood_type: 'B-',
			allergies: 'None',
			medication: ''
		},
		emergencyContacts: [],
		claimedCodes: [],
		linkedCodes: [],
		claimedCode: null
	});
	const afterIdentitySwitch = dirtyCleanHarness.api.getState();
	assert.equal(afterIdentitySwitch.fullName, 'Jordan Patel');
	assert.equal(afterIdentitySwitch.phone, '(602) 555-0333');
	assert.equal(afterIdentitySwitch.emergencyFullName, 'Jordan Legal');
	assert.equal(afterIdentitySwitch.emergencyBloodType, 'B-');
	assert.equal(afterIdentitySwitch.emergencyAllergies, 'None');
	assert.equal(afterIdentitySwitch.newContact.contact_name, '');
});
