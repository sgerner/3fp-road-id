import { formatPhoneNumber, normalizeE164PhoneNumber, normalizePhoneNumber } from './phone.js';

/**
 * @param {any} value
 * @returns {string}
 */
function canonicalizeComparablePhone(value) {
	const raw = value === null || value === undefined ? '' : String(value).trim();
	if (!raw) return '';
	return normalizeE164PhoneNumber(raw) || normalizePhoneNumber(raw) || raw;
}

/**
 * @param {any} primaryPhone
 * @param {any} smsPhone
 * @returns {boolean}
 */
function hasDistinctSmsPhone(primaryPhone, smsPhone) {
	const candidate = canonicalizeComparablePhone(smsPhone);
	if (!candidate) return false;
	const primary = canonicalizeComparablePhone(primaryPhone);
	return candidate !== primary;
}

/**
 * @param {any} contacts
 * @returns {Array<{ id: any, contact_name: string, contact_phone: string, contact_relationship: string }>}
 */
function cloneContacts(contacts) {
	if (!Array.isArray(contacts)) return [];
	return contacts.map((contact) => ({
		id: contact?.id ?? null,
		contact_name: String(contact?.contact_name ?? ''),
		contact_phone: formatPhoneNumber(String(contact?.contact_phone ?? '')),
		contact_relationship: String(contact?.contact_relationship ?? '')
	}));
}

/**
 * @param {any} contacts
 * @returns {Array<{ id: any, contact_name: string, contact_phone: string, contact_relationship: string }>}
 */
function cloneLiveContacts(contacts) {
	if (!Array.isArray(contacts)) return [];
	return contacts.map((contact) => ({
		id: contact?.id ?? null,
		contact_name: String(contact?.contact_name ?? ''),
		contact_phone: String(contact?.contact_phone ?? ''),
		contact_relationship: String(contact?.contact_relationship ?? '')
	}));
}

/**
 * @param {any} codes
 * @returns {Array<Record<string, any>>}
 */
function cloneLinkedCodes(codes) {
	if (!Array.isArray(codes)) return [];
	return codes.map((code) => ({ ...code }));
}

/**
 * @returns {Record<string, any>}
 */
export function createEmptyProfileSeed() {
	return {
		userId: null,
		fullName: '',
		phone: '',
		avatarUrl: '',
		bio: '',
		hasSmsSubscription: false,
		smsPhone: '',
		smsStatus: 'paused',
		smsPhoneOverridden: false,
		customSmsPhone: '',
		smsConsent: false,
		smsRideReminders: false,
		smsVolunteerReminders: false,
		smsAdminMessages: false,
		smsBikeValetMessages: false,
		baselineSmsCategories: {
			ride_reminders: false,
			volunteer_reminders: false,
			admin_messages: false,
			bike_valet_messages: false
		},
		location: '',
		locationConfirmation: '',
		interests: [],
		recommendationFocus: [],
		customInterest: '',
		emergencyFullName: '',
		emergencyPhone: '',
		emergencyNameOverridden: false,
		emergencyPhoneOverridden: false,
		hasExplicitSavedName: false,
		hasExplicitSavedPhone: false,
		emergencyBloodType: '',
		emergencyAllergies: '',
		emergencyMedication: '',
		customAllergyInput: '',
		customMedicationInput: '',
		emergencyContacts: [],
		newContact: {
			contact_name: '',
			contact_phone: '',
			contact_relationship: ''
		},
		linkedCodes: [],
		claimedNoticeCode: null
	};
}

/**
 * @param {Record<string, any> | null | undefined} seed
 * @returns {Record<string, any>}
 */
export function cloneProfileSeed(seed) {
	const base = seed ?? createEmptyProfileSeed();
	return {
		userId: base.userId ?? null,
		fullName: String(base.fullName ?? ''),
		phone: String(base.phone ?? ''),
		avatarUrl: String(base.avatarUrl ?? ''),
		bio: String(base.bio ?? ''),
		hasSmsSubscription: Boolean(base.hasSmsSubscription),
		smsPhone: String(base.smsPhone ?? ''),
		smsStatus: String(base.smsStatus ?? 'paused'),
		smsPhoneOverridden: Boolean(base.smsPhoneOverridden),
		customSmsPhone: String(base.customSmsPhone ?? ''),
		smsConsent: Boolean(base.smsConsent),
		smsRideReminders: Boolean(base.smsRideReminders),
		smsVolunteerReminders: Boolean(base.smsVolunteerReminders),
		smsAdminMessages: Boolean(base.smsAdminMessages),
		smsBikeValetMessages: Boolean(base.smsBikeValetMessages),
		baselineSmsCategories: {
			ride_reminders: Boolean(base.baselineSmsCategories?.ride_reminders),
			volunteer_reminders: Boolean(base.baselineSmsCategories?.volunteer_reminders),
			admin_messages: Boolean(base.baselineSmsCategories?.admin_messages),
			bike_valet_messages: Boolean(base.baselineSmsCategories?.bike_valet_messages)
		},
		location: String(base.location ?? ''),
		locationConfirmation: String(base.locationConfirmation ?? ''),
		interests: Array.isArray(base.interests) ? [...base.interests] : [],
		recommendationFocus: Array.isArray(base.recommendationFocus)
			? [...base.recommendationFocus]
			: [],
		customInterest: String(base.customInterest ?? ''),
		emergencyFullName: String(base.emergencyFullName ?? ''),
		emergencyPhone: String(base.emergencyPhone ?? ''),
		emergencyNameOverridden: Boolean(base.emergencyNameOverridden),
		emergencyPhoneOverridden: Boolean(base.emergencyPhoneOverridden),
		hasExplicitSavedName: Boolean(base.hasExplicitSavedName),
		hasExplicitSavedPhone: Boolean(base.hasExplicitSavedPhone),
		emergencyBloodType: String(base.emergencyBloodType ?? ''),
		emergencyAllergies: String(base.emergencyAllergies ?? ''),
		emergencyMedication: String(base.emergencyMedication ?? ''),
		customAllergyInput: String(base.customAllergyInput ?? ''),
		customMedicationInput: String(base.customMedicationInput ?? ''),
		emergencyContacts: cloneLiveContacts(base.emergencyContacts),
		newContact: {
			contact_name: String(base.newContact?.contact_name ?? ''),
			contact_phone: String(base.newContact?.contact_phone ?? ''),
			contact_relationship: String(base.newContact?.contact_relationship ?? '')
		},
		linkedCodes: cloneLinkedCodes(base.linkedCodes),
		claimedNoticeCode: base.claimedNoticeCode ?? null
	};
}

/**
 * Extracts a normalized server baseline seed from `/profile` load data, supporting
 * both current `main` fields and the unified `/profile` workspace + digital QR issue flow.
 * @param {Record<string, any> | null | undefined} sourceData
 * @param {{
 *   resolveEmergencyIdentity: (
 *     roadId: Record<string, any> | null | undefined,
 *     accountProfile: Record<string, any> | null | undefined,
 *     userObj: Record<string, any> | null | undefined
 *   ) => {
 *     accountName: string,
 *     emergencyFullName: string,
 *     emergencyPhone: string,
 *     emergencyNameOverridden: boolean,
 *     emergencyPhoneOverridden: boolean,
 *     hasExplicitSavedName?: boolean,
 *     hasExplicitSavedPhone?: boolean
 *   }
 * }} options
 * @returns {Record<string, any>}
 */
export function buildProfileServerSeed(sourceData, { resolveEmergencyIdentity }) {
	const d = sourceData ?? {};
	const user = d.currentUser ?? null;
	const userId = user?.id ?? null;
	if (!userId) {
		return createEmptyProfileSeed();
	}

	const profile = d.profile ?? null;
	const roadId = d.roadIdProfile ?? null;
	const context = d.context ?? {
		location: '',
		interests: [],
		recommendation_focus: []
	};
	const emergencyIdentity = resolveEmergencyIdentity(roadId, profile, user);
	const accountPhone = formatPhoneNumber(profile?.phone ?? '');
	const rawSmsPhone = String(d.smsPreferences?.phone ?? '');
	const formattedSmsPhone = formatPhoneNumber(rawSmsPhone);
	const smsPhoneOverridden = hasDistinctSmsPhone(accountPhone, formattedSmsPhone);
	const smsRideReminders = d.smsPreferences?.ride_reminders === true;
	const smsVolunteerReminders = d.smsPreferences?.volunteer_reminders === true;
	const smsAdminMessages = d.smsPreferences?.admin_messages === true;
	const smsBikeValetMessages = d.smsPreferences?.bike_valet_messages === true;
	const linkedCodes =
		Array.isArray(d.linkedCodes) && d.linkedCodes.length
			? cloneLinkedCodes(d.linkedCodes)
			: (d.claimedCodes ?? []).map((/** @type {any} */ code) => ({ code, created_at: null }));

	return {
		userId,
		fullName: emergencyIdentity.accountName,
		phone: accountPhone,
		avatarUrl: profile?.avatar_url ?? '',
		bio: profile?.bio ?? '',
		hasSmsSubscription: d.hasSmsSubscription === true,
		smsPhone: rawSmsPhone,
		smsStatus: d.smsPreferences?.status ?? 'paused',
		smsPhoneOverridden,
		customSmsPhone: smsPhoneOverridden ? formattedSmsPhone : '',
		smsConsent: d.smsPreferences?.status === 'active',
		smsRideReminders,
		smsVolunteerReminders,
		smsAdminMessages,
		smsBikeValetMessages,
		baselineSmsCategories: {
			ride_reminders: smsRideReminders,
			volunteer_reminders: smsVolunteerReminders,
			admin_messages: smsAdminMessages,
			bike_valet_messages: smsBikeValetMessages
		},
		location: context?.location ?? '',
		locationConfirmation: context?.home_location?.label ?? '',
		interests: [...(context?.interests ?? [])],
		recommendationFocus: [...(context?.recommendation_focus ?? [])],
		customInterest: '',
		emergencyFullName: emergencyIdentity.emergencyFullName,
		emergencyPhone: emergencyIdentity.emergencyPhone,
		emergencyNameOverridden: Boolean(emergencyIdentity.emergencyNameOverridden),
		emergencyPhoneOverridden: Boolean(emergencyIdentity.emergencyPhoneOverridden),
		hasExplicitSavedName:
			typeof emergencyIdentity.hasExplicitSavedName === 'boolean'
				? emergencyIdentity.hasExplicitSavedName
				: roadId != null &&
					(typeof roadId.has_explicit_name === 'boolean'
						? roadId.has_explicit_name
						: typeof roadId.full_name === 'string' && !roadId.full_name.includes('@')),
		hasExplicitSavedPhone:
			typeof emergencyIdentity.hasExplicitSavedPhone === 'boolean'
				? emergencyIdentity.hasExplicitSavedPhone
				: roadId != null &&
					(typeof roadId.has_explicit_phone === 'boolean'
						? roadId.has_explicit_phone
						: typeof roadId.phone === 'string'),
		emergencyBloodType: roadId?.blood_type ?? '',
		emergencyAllergies: roadId?.allergies ?? '',
		emergencyMedication: roadId?.medication ?? '',
		customAllergyInput: '',
		customMedicationInput: '',
		emergencyContacts: cloneContacts(d.emergencyContacts),
		newContact: {
			contact_name: '',
			contact_phone: '',
			contact_relationship: ''
		},
		linkedCodes,
		claimedNoticeCode: d.claimedCode ?? null
	};
}

/**
 * Reconciles incoming server `/profile` load data against the previous server baseline
 * and current live form state. Preserves dirty fields across same-user refreshes while
 * updating clean fields, and resets all fields on identity changes.
 * @param {{
 *   previousSeed?: Record<string, any> | null,
 *   nextSeed: Record<string, any>,
 *   liveState?: Record<string, any>
 * }} params
 */
export function reconcileProfileServerRefresh({ previousSeed = null, nextSeed, liveState = {} }) {
	const prev = cloneProfileSeed(previousSeed);
	const next = cloneProfileSeed(nextSeed);
	const identityChanged = next.userId !== prev.userId;

	if (identityChanged || !next.userId) {
		return {
			identityChanged,
			baselineSeed: cloneProfileSeed(next),
			nextState: {
				...cloneProfileSeed(next),
				claimCodeInput: '',
				confirmUnlinkCode: ''
			},
			claimedNoticeActivated: Boolean(identityChanged && next.claimedNoticeCode)
		};
	}

	const wasFullNameClean = liveState.fullName === prev.fullName;
	const wasPhoneClean = liveState.phone === prev.phone;
	const nextFullName = wasFullNameClean ? next.fullName : String(liveState.fullName ?? '');
	const nextPhone = wasPhoneClean ? next.phone : String(liveState.phone ?? '');

	const wasEmergencyNameClean =
		liveState.emergencyNameOverridden === prev.emergencyNameOverridden &&
		(!liveState.emergencyNameOverridden || liveState.emergencyFullName === prev.emergencyFullName);
	const nextEmergencyNameOverridden = wasEmergencyNameClean
		? next.emergencyNameOverridden
		: Boolean(liveState.emergencyNameOverridden);
	const nextEmergencyFullName = nextEmergencyNameOverridden
		? wasEmergencyNameClean
			? next.emergencyFullName
			: String(liveState.emergencyFullName ?? '')
		: wasFullNameClean && wasEmergencyNameClean
			? next.emergencyFullName
			: nextFullName;

	const wasEmergencyPhoneClean =
		liveState.emergencyPhoneOverridden === prev.emergencyPhoneOverridden &&
		(!liveState.emergencyPhoneOverridden || liveState.emergencyPhone === prev.emergencyPhone);
	const nextEmergencyPhoneOverridden = wasEmergencyPhoneClean
		? next.emergencyPhoneOverridden
		: Boolean(liveState.emergencyPhoneOverridden);
	const nextEmergencyPhone = nextEmergencyPhoneOverridden
		? wasEmergencyPhoneClean
			? next.emergencyPhone
			: String(liveState.emergencyPhone ?? '')
		: wasPhoneClean && wasEmergencyPhoneClean
			? next.emergencyPhone
			: nextPhone;

	const liveSmsOverridden =
		typeof liveState.smsPhoneOverridden === 'boolean'
			? liveState.smsPhoneOverridden
			: prev.smsPhoneOverridden;
	const liveCustomSmsPhone =
		liveState.customSmsPhone !== undefined
			? String(liveState.customSmsPhone ?? '')
			: prev.customSmsPhone;
	const wasSmsOverrideClean =
		liveSmsOverridden === prev.smsPhoneOverridden && liveCustomSmsPhone === prev.customSmsPhone;

	const liveSmsPhone =
		liveState.smsPhone !== undefined ? String(liveState.smsPhone ?? '') : prev.smsPhone;
	const liveSmsStatus =
		liveState.smsStatus !== undefined ? String(liveState.smsStatus ?? 'paused') : prev.smsStatus;

	const wasLocationClean = liveState.location === prev.location;
	const wasInterestsClean =
		JSON.stringify(liveState.interests ?? []) === JSON.stringify(prev.interests);
	const wasFocusClean =
		JSON.stringify(liveState.recommendationFocus ?? []) ===
		JSON.stringify(prev.recommendationFocus);
	const wasContactsClean =
		JSON.stringify(liveState.emergencyContacts ?? []) === JSON.stringify(prev.emergencyContacts);
	const wasNewContactClean =
		JSON.stringify(liveState.newContact ?? prev.newContact) === JSON.stringify(prev.newContact);
	const wasCodesClean =
		JSON.stringify(liveState.linkedCodes ?? []) === JSON.stringify(prev.linkedCodes);
	const wasClaimedNoticeClean = liveState.claimedNoticeCode === prev.claimedNoticeCode;
	const nextClaimedNoticeCode = wasClaimedNoticeClean
		? next.claimedNoticeCode
		: (liveState.claimedNoticeCode ?? null);

	return {
		identityChanged: false,
		baselineSeed: cloneProfileSeed(next),
		nextState: {
			userId: next.userId,
			fullName: nextFullName,
			phone: nextPhone,
			avatarUrl:
				liveState.avatarUrl === prev.avatarUrl ? next.avatarUrl : String(liveState.avatarUrl ?? ''),
			bio: liveState.bio === prev.bio ? next.bio : String(liveState.bio ?? ''),
			hasSmsSubscription:
				liveState.hasSmsSubscription === prev.hasSmsSubscription
					? next.hasSmsSubscription
					: Boolean(liveState.hasSmsSubscription),
			smsPhone: liveSmsPhone === prev.smsPhone ? next.smsPhone : liveSmsPhone,
			smsStatus: liveSmsStatus === prev.smsStatus ? next.smsStatus : liveSmsStatus,
			smsPhoneOverridden: wasSmsOverrideClean ? next.smsPhoneOverridden : liveSmsOverridden,
			customSmsPhone: wasSmsOverrideClean ? next.customSmsPhone : liveCustomSmsPhone,
			smsConsent:
				liveState.smsConsent === prev.smsConsent ? next.smsConsent : Boolean(liveState.smsConsent),
			smsRideReminders:
				liveState.smsRideReminders === prev.smsRideReminders
					? next.smsRideReminders
					: Boolean(liveState.smsRideReminders),
			smsVolunteerReminders:
				liveState.smsVolunteerReminders === prev.smsVolunteerReminders
					? next.smsVolunteerReminders
					: Boolean(liveState.smsVolunteerReminders),
			smsAdminMessages:
				liveState.smsAdminMessages === prev.smsAdminMessages
					? next.smsAdminMessages
					: Boolean(liveState.smsAdminMessages),
			smsBikeValetMessages:
				liveState.smsBikeValetMessages === prev.smsBikeValetMessages
					? next.smsBikeValetMessages
					: Boolean(liveState.smsBikeValetMessages),
			baselineSmsCategories: { ...next.baselineSmsCategories },
			location: wasLocationClean ? next.location : String(liveState.location ?? ''),
			locationConfirmation: wasLocationClean
				? next.locationConfirmation
				: String(liveState.locationConfirmation ?? ''),
			interests: wasInterestsClean
				? [...next.interests]
				: Array.isArray(liveState.interests)
					? [...liveState.interests]
					: [],
			recommendationFocus: wasFocusClean
				? [...next.recommendationFocus]
				: Array.isArray(liveState.recommendationFocus)
					? [...liveState.recommendationFocus]
					: [],
			customInterest: String(liveState.customInterest ?? ''),
			emergencyFullName: nextEmergencyFullName,
			emergencyPhone: nextEmergencyPhone,
			emergencyNameOverridden: nextEmergencyNameOverridden,
			emergencyPhoneOverridden: nextEmergencyPhoneOverridden,
			hasExplicitSavedName: next.hasExplicitSavedName,
			hasExplicitSavedPhone: next.hasExplicitSavedPhone,
			emergencyBloodType:
				liveState.emergencyBloodType === prev.emergencyBloodType
					? next.emergencyBloodType
					: String(liveState.emergencyBloodType ?? ''),
			emergencyAllergies:
				liveState.emergencyAllergies === prev.emergencyAllergies
					? next.emergencyAllergies
					: String(liveState.emergencyAllergies ?? ''),
			emergencyMedication:
				liveState.emergencyMedication === prev.emergencyMedication
					? next.emergencyMedication
					: String(liveState.emergencyMedication ?? ''),
			customAllergyInput: String(liveState.customAllergyInput ?? ''),
			customMedicationInput: String(liveState.customMedicationInput ?? ''),
			emergencyContacts: wasContactsClean
				? cloneLiveContacts(next.emergencyContacts)
				: cloneLiveContacts(liveState.emergencyContacts),
			newContact: wasNewContactClean
				? { ...next.newContact }
				: {
						contact_name: String(liveState.newContact?.contact_name ?? ''),
						contact_phone: String(liveState.newContact?.contact_phone ?? ''),
						contact_relationship: String(liveState.newContact?.contact_relationship ?? '')
					},
			linkedCodes: wasCodesClean
				? cloneLinkedCodes(next.linkedCodes)
				: cloneLinkedCodes(liveState.linkedCodes),
			claimedNoticeCode: nextClaimedNoticeCode,
			claimCodeInput: String(liveState.claimCodeInput ?? ''),
			confirmUnlinkCode: String(liveState.confirmUnlinkCode ?? '')
		},
		claimedNoticeActivated: Boolean(
			wasClaimedNoticeClean &&
			next.claimedNoticeCode &&
			next.claimedNoticeCode !== prev.claimedNoticeCode
		)
	};
}

/**
 * Advances the hydrated baseline seed after a successful `saveProfile` persistence call.
 * @param {Record<string, any> | null | undefined} baselineSeed
 * @param {Record<string, any>} savedState
 * @returns {Record<string, any>}
 */
export function reconcileHydratedSave(baselineSeed, savedState = {}) {
	const base = cloneProfileSeed(baselineSeed);
	const formattedPhone =
		savedState.phone !== undefined ? String(savedState.phone ?? '') : base.phone;
	const smsPhone =
		savedState.smsPhone !== undefined ? String(savedState.smsPhone ?? '') : base.smsPhone;
	const smsPhoneOverridden =
		typeof savedState.smsPhoneOverridden === 'boolean'
			? savedState.smsPhoneOverridden
			: hasDistinctSmsPhone(formattedPhone, smsPhone);
	const customSmsPhone =
		savedState.customSmsPhone !== undefined
			? String(savedState.customSmsPhone ?? '')
			: smsPhoneOverridden
				? formatPhoneNumber(smsPhone)
				: '';

	return cloneProfileSeed({
		...base,
		...savedState,
		phone: formattedPhone,
		smsPhone,
		smsPhoneOverridden,
		customSmsPhone,
		customInterest: '',
		customAllergyInput: '',
		customMedicationInput: '',
		newContact: {
			contact_name: '',
			contact_phone: '',
			contact_relationship: ''
		}
	});
}

/**
 * Advances only the avatar URL on the hydrated baseline seed after immediate photo upload/removal.
 * @param {Record<string, any> | null | undefined} baselineSeed
 * @param {string} avatarUrl
 * @returns {Record<string, any>}
 */
export function reconcileHydratedAvatar(baselineSeed, avatarUrl) {
	return cloneProfileSeed({
		...cloneProfileSeed(baselineSeed),
		avatarUrl: String(avatarUrl ?? '')
	});
}

/**
 * Advances only the emergency contacts slice on the hydrated baseline seed.
 * @param {Record<string, any> | null | undefined} baselineSeed
 * @param {any[]} contacts
 * @returns {Record<string, any>}
 */
export function reconcileHydratedContacts(baselineSeed, contacts) {
	return cloneProfileSeed({
		...cloneProfileSeed(baselineSeed),
		emergencyContacts: cloneLiveContacts(contacts)
	});
}

/**
 * Advances the linked codes slice (and optional server-persisted defaults from bracelet claim/unlink
 * or digital QR code issuance) on the hydrated baseline seed without touching dirty form fields.
 * @param {Record<string, any> | null | undefined} baselineSeed
 * @param {any[]} codes
 * @param {Record<string, any>} [persistedPatch]
 * @returns {Record<string, any>}
 */
export function reconcileHydratedLinkedCodes(baselineSeed, codes, persistedPatch = undefined) {
	const base = cloneProfileSeed(baselineSeed);
	const { roadIdProfile, ...restPatch } = persistedPatch ?? {};
	/** @type {Record<string, any>} */
	const explicitFlags = {};
	if (roadIdProfile && typeof roadIdProfile === 'object') {
		if (typeof roadIdProfile.has_explicit_name === 'boolean') {
			explicitFlags.hasExplicitSavedName = roadIdProfile.has_explicit_name;
		} else if (typeof roadIdProfile.full_name === 'string') {
			explicitFlags.hasExplicitSavedName = !roadIdProfile.full_name.includes('@');
		}
		if (typeof roadIdProfile.has_explicit_phone === 'boolean') {
			explicitFlags.hasExplicitSavedPhone = roadIdProfile.has_explicit_phone;
		} else if (typeof roadIdProfile.phone === 'string') {
			explicitFlags.hasExplicitSavedPhone = true;
		}
	}
	return cloneProfileSeed({
		...base,
		...explicitFlags,
		...restPatch,
		linkedCodes: cloneLinkedCodes(codes)
	});
}
