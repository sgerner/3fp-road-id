import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'svelte/compiler';
import { formatPhoneNumber, normalizePhoneNumber } from '#lib/utils/phone.js';
import * as profileHydration from '../utils/profileHydration.js';
import {
	ALLERGY_OPTIONS,
	BLOOD_TYPE_OPTIONS,
	MEDICATION_OPTIONS,
	normalizeMedicationItem,
	splitCommaItems
} from '#lib/utils/roadId.js';

const {
	buildProfileServerSeed,
	reconcileHydratedAvatar,
	reconcileHydratedContacts,
	reconcileHydratedLinkedCodes,
	reconcileHydratedSave,
	reconcileProfileServerRefresh
} = profileHydration;

/**
 * @param {any} value
 * @param {any} [email]
 */
function sanitizeDisplayName(value, email = '') {
	const trimmed = String(value ?? '').trim();
	if (!trimmed) return '';
	const normalizedEmail = String(email ?? '')
		.trim()
		.toLowerCase();
	if ((normalizedEmail && trimmed.toLowerCase() === normalizedEmail) || trimmed.includes('@')) {
		return '';
	}
	return trimmed;
}

/**
 * Mirrors unified workspace emergency identity resolution (including explicit blank overrides
 * and distinct override detection) so coordination with #197 and #161 is verified directly.
 * @param {Record<string, any> | null | undefined} roadId
 * @param {Record<string, any> | null | undefined} accountProfile
 * @param {Record<string, any> | null | undefined} [userObj]
 */
function resolveWorkspaceEmergencyIdentity(roadId, accountProfile, userObj = null) {
	const accountName = sanitizeDisplayName(
		accountProfile?.full_name ?? userObj?.user_metadata?.full_name ?? '',
		userObj?.email
	);
	const rawRoadName = roadId?.full_name;
	const hasExplicitName =
		roadId != null &&
		(typeof roadId.has_explicit_name === 'boolean'
			? roadId.has_explicit_name
			: typeof rawRoadName === 'string' && !rawRoadName.includes('@'));
	const sanitizedRoadName = sanitizeDisplayName(rawRoadName, userObj?.email);
	const isExplicitBlankName =
		hasExplicitName && typeof rawRoadName === 'string' && rawRoadName.trim() === '';
	const nameOverridden =
		isExplicitBlankName || Boolean(sanitizedRoadName && sanitizedRoadName !== accountName);
	const resolvedName = isExplicitBlankName ? '' : sanitizedRoadName || accountName;

	const rawRoadPhone = roadId?.phone;
	const trimmedRoadPhone = typeof rawRoadPhone === 'string' ? rawRoadPhone.trim() : '';
	const hasExplicitPhone =
		roadId != null &&
		(typeof roadId.has_explicit_phone === 'boolean'
			? roadId.has_explicit_phone
			: typeof rawRoadPhone === 'string');
	const isExplicitBlankPhone = hasExplicitPhone && trimmedRoadPhone === '';
	const formattedAccountPhone = formatPhoneNumber(accountProfile?.phone ?? '');
	const formattedRoadPhone = formatPhoneNumber(trimmedRoadPhone);
	const phoneOverridden =
		isExplicitBlankPhone ||
		Boolean(
			formattedRoadPhone &&
			normalizePhoneNumber(formattedRoadPhone) !== normalizePhoneNumber(formattedAccountPhone)
		);
	const resolvedPhone = isExplicitBlankPhone
		? ''
		: formatPhoneNumber(trimmedRoadPhone || accountProfile?.phone || '');

	return {
		accountName,
		emergencyFullName: resolvedName,
		emergencyPhone: resolvedPhone,
		emergencyNameOverridden: nameOverridden,
		emergencyPhoneOverridden: phoneOverridden,
		hasExplicitSavedName: hasExplicitName,
		hasExplicitSavedPhone: hasExplicitPhone
	};
}

/**
 * Mirrors `#197`'s `serializeProfileWorkspaceDraft` snapshot contract to verify dirty-bar
 * (`hasUnsavedChanges`) coordination across same-user refreshes and `#161` digital QR issuance.
 * @param {Record<string, any>} state
 */
function serializeWorkspaceSnapshot(state = {}) {
	return JSON.stringify({
		fullName: String(state.fullName ?? '').trim(),
		phone: formatPhoneNumber(String(state.phone ?? '').trim()),
		location: String(state.location ?? '').trim(),
		bio: String(state.bio ?? '').trim(),
		interests: (state.interests ?? [])
			.map((/** @type {any} */ i) => String(i ?? '').trim())
			.filter(Boolean),
		recommendationFocus: (state.recommendationFocus ?? [])
			.map((/** @type {any} */ f) =>
				String(f ?? '')
					.trim()
					.toLowerCase()
			)
			.filter(Boolean),
		smsPhoneOverridden: Boolean(state.smsPhoneOverridden),
		customSmsPhone: state.smsPhoneOverridden
			? formatPhoneNumber(String(state.customSmsPhone ?? '').trim())
			: '',
		smsConsent: Boolean(state.smsConsent),
		smsRideReminders: Boolean(state.smsRideReminders),
		smsVolunteerReminders: Boolean(state.smsVolunteerReminders),
		smsAdminMessages: Boolean(state.smsAdminMessages),
		smsBikeValetMessages: Boolean(state.smsBikeValetMessages),
		emergencyNameOverridden: Boolean(state.emergencyNameOverridden),
		emergencyPhoneOverridden: Boolean(state.emergencyPhoneOverridden),
		emergencyIdentityOverridden: Boolean(
			state.emergencyNameOverridden || state.emergencyPhoneOverridden
		),
		overrideEmergencyName: state.emergencyNameOverridden
			? String(state.emergencyFullName ?? '').trim()
			: '',
		overrideEmergencyPhone: state.emergencyPhoneOverridden
			? formatPhoneNumber(String(state.emergencyPhone ?? '').trim())
			: '',
		emergencyBloodType: String(state.emergencyBloodType ?? '').trim(),
		emergencyAllergies: splitCommaItems(state.emergencyAllergies ?? '').join(', '),
		emergencyMedication: splitCommaItems(
			state.emergencyMedication ?? '',
			normalizeMedicationItem
		).join(', '),
		customInterest: String(state.customInterest ?? '').trim(),
		customAllergyInput: String(state.customAllergyInput ?? '').trim(),
		customMedicationInput: String(state.customMedicationInput ?? '').trim(),
		emergencyContacts: (state.emergencyContacts ?? []).map((/** @type {any} */ c) => ({
			id: c?.id ?? null,
			contact_name: String(c?.contact_name ?? '').trim(),
			contact_phone: formatPhoneNumber(String(c?.contact_phone ?? '').trim()),
			contact_relationship: String(c?.contact_relationship ?? '').trim()
		})),
		newContact: {
			contact_name: String(state.newContact?.contact_name ?? '').trim(),
			contact_phone: String(state.newContact?.contact_phone ?? '').trim(),
			contact_relationship: String(state.newContact?.contact_relationship ?? '').trim()
		}
	});
}

/**
 * Evaluates `/profile/+page.svelte` instance script with Svelte 5 rune shims.
 * @param {Record<string, any>} initialData
 * @param {(url: string, options?: RequestInit) => Promise<Response>} fetchImpl
 */
function createProfileRouteHarness(initialData, fetchImpl) {
	const source = fs.readFileSync(
		new URL('../../routes/profile/+page.svelte', import.meta.url),
		'utf8'
	);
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
			bio,
			location,
			interests,
			recommendationFocus,
			customInterest,
			smsPhone,
			smsConsent,
			smsRideReminders,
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
			claimCodeInput,
			activeTab
		}),
		setFields: (patch) => {
			if ('fullName' in patch) fullName = patch.fullName;
			if ('phone' in patch) phone = patch.phone;
			if ('bio' in patch) bio = patch.bio;
			if ('location' in patch) location = patch.location;
			if ('customInterest' in patch) customInterest = patch.customInterest;
			if ('emergencyFullName' in patch) emergencyFullName = patch.emergencyFullName;
			if ('emergencyPhone' in patch) emergencyPhone = patch.emergencyPhone;
			if ('emergencyNameOverridden' in patch) emergencyNameOverridden = patch.emergencyNameOverridden;
			if ('emergencyPhoneOverridden' in patch) emergencyPhoneOverridden = patch.emergencyPhoneOverridden;
			if ('emergencyBloodType' in patch) emergencyBloodType = patch.emergencyBloodType;
			if ('emergencyAllergies' in patch) emergencyAllergies = patch.emergencyAllergies;
			if ('emergencyMedication' in patch) emergencyMedication = patch.emergencyMedication;
			if ('emergencyContacts' in patch) emergencyContacts = patch.emergencyContacts;
			if ('newContact' in patch) newContact = patch.newContact;
			if ('claimCodeInput' in patch) claimCodeInput = patch.claimCodeInput;
		},
		saveProfile,
		handleClaimBracelet,
		handleUnlinkBracelet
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
		focusScrollTarget: () => {},
		formatPhoneNumber,
		normalizePhoneNumber,
		renderPrintableQrSheetSvg: () => '<svg></svg>',
		renderQrSvg: () => '<svg></svg>',
		ALLERGY_OPTIONS,
		BLOOD_TYPE_OPTIONS,
		MEDICATION_OPTIONS,
		normalizeMedicationItem,
		splitCommaItems,
		...profileHydration,
		IconUsers: {},
		IconBike: {},
		IconHandHeart: {},
		__props: propsHolder,
		__state: (/** @type {any} */ v) => v,
		__effect: (/** @type {() => void} */ fn) => {
			effects.push(fn);
		}
	});

	vm.runInContext(
		`
		Object.defineProperty(globalThis, 'data', {
			get() { return __props.data; },
			configurable: true
		});
		${scriptBody}
	`,
		sandbox
	);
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

test('/profile/+page.svelte preserves dirty profile and Road ID fields across same-user refreshes, updates clean fields, and resets on identity changes', async () => {
	const harness = createProfileRouteHarness(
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
				full_name: 'Alex Legal v1',
				phone: '+14805559999',
				has_explicit_name: true,
				has_explicit_phone: true,
				blood_type: 'A+',
				allergies: 'Latex',
				medication: 'Albuterol'
			},
			context: {
				location: 'Tempe, AZ',
				home_location: { label: 'Tempe, AZ' },
				interests: ['Gravel'],
				recommendation_focus: ['rides']
			},
			smsPreferences: {
				phone: '+14805550101',
				status: 'paused',
				ride_reminders: false,
				volunteer_reminders: false,
				admin_messages: false,
				bike_valet_messages: false
			},
			emergencyContacts: [
				{
					id: 1,
					contact_name: 'Sam v1',
					contact_phone: '+14805550111',
					contact_relationship: 'Partner'
				}
			],
			linkedCodes: [{ code: 'CODE0001', created_at: null }],
			claimedCode: null
		},
		async (url) => {
			if (url.endsWith('/api/v1/road-id-profile/codes')) {
				return new Response(
					JSON.stringify({
						code: 'BAND7777',
						codes: [
							{ code: 'CODE0001', created_at: null },
							{ code: 'BAND7777', created_at: null }
						]
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
	);

	// Dirty fullName, emergencyAllergies, emergencyName, newContact draft, and customInterest;
	// leave phone, bio, location, emergencyBloodType, emergencyMedication, and emergencyContacts clean.
	harness.api.setFields({
		fullName: 'Alex Unsaved Draft',
		customInterest: 'Cargo bikes',
		emergencyFullName: 'Alex Legal Unsaved',
		emergencyAllergies: 'Latex, Bee stings',
		newContact: {
			contact_name: 'Draft Contact',
			contact_phone: '480-555-0199',
			contact_relationship: 'Friend'
		}
	});

	// Claim a bracelet independently while fields are dirty, then deliver a same-user server refresh
	harness.api.setFields({ claimCodeInput: 'BAND7777' });
	await harness.api.handleClaimBracelet();
	assert.deepEqual(
		harness.api.getState().linkedCodes.map((/** @type {any} */ c) => c.code),
		['CODE0001', 'BAND7777']
	);

	harness.updateData({
		currentUser: { id: 'user-dirty-1', email: 'alex@3fp.org', user_metadata: {} },
		profile: {
			full_name: 'Alex Server v2',
			phone: '+14805550202',
			avatar_url: '',
			bio: 'Bio v2'
		},
		roadIdProfile: {
			user_id: 'user-dirty-1',
			full_name: 'Alex Legal v2',
			phone: '+14805558888',
			has_explicit_name: true,
			has_explicit_phone: true,
			blood_type: 'O-',
			allergies: 'Penicillin',
			medication: 'EpiPen'
		},
		context: {
			location: 'Phoenix, AZ',
			home_location: { label: 'Phoenix, AZ' },
			interests: ['Gravel', 'Commuting'],
			recommendation_focus: ['rides', 'volunteer']
		},
		smsPreferences: {
			phone: '+14805550202',
			status: 'active',
			ride_reminders: true,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		emergencyContacts: [
			{
				id: 1,
				contact_name: 'Sam v2',
				contact_phone: '+14805550111',
				contact_relationship: 'Spouse'
			}
		],
		linkedCodes: [
			{ code: 'CODE0001', created_at: null },
			{ code: 'BAND7777', created_at: null }
		],
		claimedCode: 'BAND7777'
	});

	const afterSameUserRefresh = harness.api.getState();
	// Dirty fields stay preserved
	assert.equal(afterSameUserRefresh.fullName, 'Alex Unsaved Draft');
	assert.equal(afterSameUserRefresh.customInterest, 'Cargo bikes');
	assert.equal(afterSameUserRefresh.emergencyFullName, 'Alex Legal Unsaved');
	assert.equal(afterSameUserRefresh.emergencyAllergies, 'Latex, Bee stings');
	assert.deepEqual(afterSameUserRefresh.newContact, {
		contact_name: 'Draft Contact',
		contact_phone: '480-555-0199',
		contact_relationship: 'Friend'
	});
	// Clean fields advance to the refreshed server payload
	assert.equal(afterSameUserRefresh.phone, '(480) 555-0202');
	assert.equal(afterSameUserRefresh.bio, 'Bio v2');
	assert.equal(afterSameUserRefresh.location, 'Phoenix, AZ');
	assert.deepEqual(afterSameUserRefresh.interests, ['Gravel', 'Commuting']);
	assert.deepEqual(afterSameUserRefresh.recommendationFocus, ['rides', 'volunteer']);
	assert.equal(afterSameUserRefresh.smsConsent, true);
	assert.equal(afterSameUserRefresh.smsRideReminders, true);
	assert.equal(afterSameUserRefresh.emergencyPhone, '(480) 555-8888');
	assert.equal(afterSameUserRefresh.emergencyBloodType, 'O-');
	assert.equal(afterSameUserRefresh.emergencyMedication, 'EpiPen');
	assert.equal(afterSameUserRefresh.emergencyContacts[0]?.contact_name, 'Sam v2');
	assert.equal(afterSameUserRefresh.claimedNoticeCode, 'BAND7777');
	assert.equal(afterSameUserRefresh.activeTab, 'road-id');

	// Identity change (user-dirty-1 -> user-other-2) resets all fields including previously dirty ones
	harness.updateData({
		currentUser: { id: 'user-other-2', email: 'jordan@3fp.org', user_metadata: {} },
		profile: {
			full_name: 'Jordan Fresh',
			phone: '+16025550333',
			avatar_url: '',
			bio: ''
		},
		roadIdProfile: {
			user_id: 'user-other-2',
			full_name: null,
			phone: null,
			has_explicit_name: false,
			has_explicit_phone: false,
			blood_type: 'B+',
			allergies: '',
			medication: ''
		},
		emergencyContacts: [],
		linkedCodes: [],
		claimedCode: null
	});
	const afterUserSwitch = harness.api.getState();
	assert.equal(afterUserSwitch.fullName, 'Jordan Fresh');
	assert.equal(afterUserSwitch.customInterest, '');
	assert.equal(afterUserSwitch.emergencyFullName, 'Jordan Fresh');
	assert.equal(afterUserSwitch.emergencyNameOverridden, false);
	assert.equal(afterUserSwitch.emergencyAllergies, '');
	assert.equal(afterUserSwitch.emergencyBloodType, 'B+');
	assert.deepEqual(afterUserSwitch.newContact, {
		contact_name: '',
		contact_phone: '',
		contact_relationship: ''
	});

	// Sign-out (user-other-2 -> null) clears all state
	harness.updateData({
		currentUser: null,
		profile: null,
		roadIdProfile: null,
		emergencyContacts: [],
		linkedCodes: [],
		claimedCode: null
	});
	assert.equal(harness.api.getState().fullName, '');
	assert.equal(harness.api.getState().emergencyBloodType, '');
});

test('profileHydration coordinates cleanly with #197 unified workspace snapshots and #161 digital QR code issuance across same-user refreshes', () => {
	const initialData = {
		currentUser: { id: 'user-unified-1', email: 'maya@3fp.org', user_metadata: {} },
		profile: {
			full_name: 'Maya Chen',
			phone: '+14805550100',
			avatar_url: 'https://cdn.3fp.org/a1.webp',
			bio: 'Desert gravel rider'
		},
		roadIdProfile: {
			user_id: 'user-unified-1',
			full_name: null,
			phone: null,
			has_explicit_name: false,
			has_explicit_phone: false,
			blood_type: 'O+',
			allergies: 'None known',
			medication: 'None known'
		},
		context: {
			location: 'Tempe, AZ',
			home_location: { label: 'Tempe, AZ' },
			interests: ['Gravel'],
			recommendation_focus: ['rides']
		},
		hasSmsSubscription: true,
		smsPreferences: {
			phone: '+14805550100',
			status: 'active',
			ride_reminders: true,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		emergencyContacts: [
			{
				id: 10,
				contact_name: 'Jordan Chen',
				contact_phone: '+14805550155',
				contact_relationship: 'Spouse'
			}
		],
		linkedCodes: [{ code: 'BAND0001', created_at: '2026-11-01T00:00:00Z' }],
		claimedCode: null
	};

	let hydratedSeed = buildProfileServerSeed(initialData, {
		resolveEmergencyIdentity: resolveWorkspaceEmergencyIdentity
	});
	let liveState = { ...hydratedSeed };
	let savedSnapshot = serializeWorkspaceSnapshot(hydratedSeed);
	assert.equal(serializeWorkspaceSnapshot(liveState), savedSnapshot);
	assert.equal(liveState.smsPhoneOverridden, false);

	// 1. User edits unified workspace fields (fullName, separate SMS phone, custom allergy input, and staged newContact)
	liveState = {
		...liveState,
		fullName: 'Maya Chen-Edited',
		emergencyFullName: 'Maya Chen-Edited', // mirrors fullName when emergencyNameOverridden is false
		smsPhoneOverridden: true,
		customSmsPhone: '(602) 555-0199',
		customAllergyInput: 'Wasp venom',
		newContact: {
			contact_name: 'Casey Backup',
			contact_phone: '(480) 555-0177',
			contact_relationship: 'Sibling'
		}
	};
	assert.notEqual(
		serializeWorkspaceSnapshot(liveState),
		savedSnapshot,
		'Workspace should be dirty'
	);

	// 2. #161 digital QR issuance persists a new digital code + explicit blank flags independently while workspace fields remain dirty
	const issuedCodes = [
		{ code: 'BAND0001', created_at: '2026-11-01T00:00:00Z' },
		{ code: 'qr-80bitdigital0001', created_at: '2026-12-02T16:00:00Z' }
	];
	liveState = { ...liveState, linkedCodes: issuedCodes, hasExplicitSavedName: true };
	hydratedSeed = reconcileHydratedLinkedCodes(hydratedSeed, issuedCodes, {
		roadIdProfile: {
			full_name: '',
			has_explicit_name: true,
			phone: null,
			has_explicit_phone: false
		}
	});
	assert.equal(hydratedSeed.hasExplicitSavedName, true);
	assert.equal(hydratedSeed.hasExplicitSavedPhone, false);
	assert.notEqual(
		serializeWorkspaceSnapshot(liveState),
		savedSnapshot,
		'Issuing a digital QR code must keep unsaved workspace edits dirty'
	);

	// 3. Same-user server refresh arrives with updated bio, location, SMS volunteer_reminders, and explicit server Road ID phone
	const refreshedServerSeed = buildProfileServerSeed(
		{
			...initialData,
			profile: {
				...initialData.profile,
				full_name: 'Maya Server Name',
				bio: 'Updated server bio'
			},
			roadIdProfile: {
				...initialData.roadIdProfile,
				phone: '+14805559000',
				has_explicit_phone: true
			},
			context: {
				location: 'Scottsdale, AZ',
				home_location: { label: 'Scottsdale, AZ' },
				interests: ['Gravel', 'Bikepacking'],
				recommendation_focus: ['rides', 'groups']
			},
			smsPreferences: {
				...initialData.smsPreferences,
				volunteer_reminders: true
			},
			linkedCodes: issuedCodes
		},
		{ resolveEmergencyIdentity: resolveWorkspaceEmergencyIdentity }
	);

	const reconciled = reconcileProfileServerRefresh({
		previousSeed: hydratedSeed,
		nextSeed: refreshedServerSeed,
		liveState
	});
	assert.equal(reconciled.identityChanged, false);
	hydratedSeed = reconciled.baselineSeed;
	liveState = reconciled.nextState;
	savedSnapshot = serializeWorkspaceSnapshot(hydratedSeed);

	// Dirty workspace fields & #161 issued digital code remain intact
	assert.equal(liveState.fullName, 'Maya Chen-Edited');
	assert.equal(liveState.emergencyNameOverridden, false);
	assert.equal(liveState.emergencyFullName, 'Maya Chen-Edited');
	assert.equal(liveState.smsPhoneOverridden, true);
	assert.equal(liveState.customSmsPhone, '(602) 555-0199');
	assert.equal(liveState.customAllergyInput, 'Wasp venom');
	assert.deepEqual(liveState.newContact, {
		contact_name: 'Casey Backup',
		contact_phone: '(480) 555-0177',
		contact_relationship: 'Sibling'
	});
	assert.deepEqual(
		liveState.linkedCodes.map((/** @type {any} */ c) => c.code),
		['BAND0001', 'qr-80bitdigital0001']
	);

	// Clean fields & server metadata updated cleanly
	assert.equal(liveState.bio, 'Updated server bio');
	assert.equal(liveState.location, 'Scottsdale, AZ');
	assert.equal(liveState.locationConfirmation, 'Scottsdale, AZ');
	assert.deepEqual(liveState.interests, ['Gravel', 'Bikepacking']);
	assert.equal(liveState.smsVolunteerReminders, true);
	assert.equal(liveState.baselineSmsCategories.volunteer_reminders, true);
	assert.equal(liveState.emergencyPhoneOverridden, true);
	assert.equal(liveState.emergencyPhone, '(480) 555-9000');
	assert.equal(liveState.hasExplicitSavedPhone, true);

	// Sticky save bar remains dirty because user's unsaved edits differ from refreshed server baseline
	assert.notEqual(serializeWorkspaceSnapshot(liveState), savedSnapshot);

	// 4. Subsequent avatar / contact / unified save helpers advance only their respective slices,
	//    including preserving mid-flight edits typed during #197's unified PUT /api/profile save
	hydratedSeed = reconcileHydratedAvatar(hydratedSeed, 'https://cdn.3fp.org/a2.webp');
	assert.equal(hydratedSeed.avatarUrl, 'https://cdn.3fp.org/a2.webp');
	hydratedSeed = reconcileHydratedContacts(hydratedSeed, [
		...liveState.emergencyContacts,
		{ id: 11, ...liveState.newContact }
	]);
	assert.equal(hydratedSeed.emergencyContacts.length, 2);

	const savedState = {
		...liveState,
		customAllergyInput: '',
		emergencyAllergies: 'Wasp venom',
		emergencyContacts: hydratedSeed.emergencyContacts,
		newContact: { contact_name: '', contact_phone: '', contact_relationship: '' }
	};
	hydratedSeed = reconcileHydratedSave(hydratedSeed, savedState);
	// Suppose the user typed a mid-flight bio edit while PUT /api/profile was completing
	liveState = { ...savedState, bio: 'Mid-flight bio draft' };
	savedSnapshot = serializeWorkspaceSnapshot(hydratedSeed);
	assert.notEqual(
		serializeWorkspaceSnapshot(liveState),
		savedSnapshot,
		'Mid-flight edit typed during unified save must remain dirty'
	);

	const postSaveRefresh = reconcileProfileServerRefresh({
		previousSeed: hydratedSeed,
		nextSeed: { ...hydratedSeed, location: 'Flagstaff, AZ', locationConfirmation: 'Flagstaff, AZ' },
		liveState
	});
	assert.equal(postSaveRefresh.nextState.bio, 'Mid-flight bio draft');
	assert.equal(postSaveRefresh.nextState.location, 'Flagstaff, AZ');

	hydratedSeed = reconcileHydratedSave(postSaveRefresh.baselineSeed, postSaveRefresh.nextState);
	liveState = { ...postSaveRefresh.nextState };
	savedSnapshot = serializeWorkspaceSnapshot(hydratedSeed);
	assert.equal(
		serializeWorkspaceSnapshot(liveState),
		savedSnapshot,
		'Workspace should be clean after unified save advances baseline'
	);
});
