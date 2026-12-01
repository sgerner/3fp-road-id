import { formatPhoneNumber, normalizeE164PhoneNumber, normalizePhoneNumber } from './phone.js';
import { normalizeMedicationItem, splitCommaItems } from './roadId.js';

export const NONE_KNOWN_LABEL = 'None known';

const NONE_KNOWN_TOKENS = new Set([
	'none',
	'none known',
	'no known',
	'no known allergies',
	'no known medications',
	'nka',
	'nkda'
]);

/**
 * @param {any} value
 * @returns {string}
 */
export function canonicalizeComparablePhone(value) {
	const raw = value === null || value === undefined ? '' : String(value).trim();
	if (!raw) return '';
	return normalizeE164PhoneNumber(raw) || normalizePhoneNumber(raw) || raw;
}

/**
 * Returns true only when `candidateValue` is non-empty and differs from `primaryValue`.
 * @param {any} primaryValue
 * @param {any} candidateValue
 * @param {{ isPhone?: boolean }} [options]
 * @returns {boolean}
 */
export function hasDistinctOverrideValue(primaryValue, candidateValue, { isPhone = false } = {}) {
	if (isPhone) {
		const candidate = canonicalizeComparablePhone(candidateValue);
		if (!candidate) return false;
		const primary = canonicalizeComparablePhone(primaryValue);
		return candidate !== primary;
	}
	const candidate = String(candidateValue ?? '').trim();
	if (!candidate) return false;
	const primary = String(primaryValue ?? '').trim();
	return candidate !== primary;
}

/**
 * @param {{
 *   primaryName?: any,
 *   primaryPhone?: any,
 *   roadIdName?: any,
 *   roadIdPhone?: any
 * }} [params]
 * @returns {boolean}
 */
export function shouldEnableEmergencyIdentityOverride({
	primaryName = '',
	primaryPhone = '',
	roadIdName = '',
	roadIdPhone = ''
} = {}) {
	return (
		hasDistinctOverrideValue(primaryName, roadIdName, { isPhone: false }) ||
		hasDistinctOverrideValue(primaryPhone, roadIdPhone, { isPhone: true })
	);
}

/**
 * @param {{
 *   primaryPhone?: any,
 *   smsPhone?: any
 * }} [params]
 * @returns {boolean}
 */
export function shouldEnableSeparateSmsPhone({ primaryPhone = '', smsPhone = '' } = {}) {
	return hasDistinctOverrideValue(primaryPhone, smsPhone, { isPhone: true });
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function isNoneKnownItem(value) {
	const normalized = String(value ?? '')
		.trim()
		.replace(/\s+/g, ' ')
		.toLowerCase();
	return NONE_KNOWN_TOKENS.has(normalized);
}

/**
 * @param {readonly string[]} items
 * @param {readonly string[]} presetOptions
 * @param {{ excludeNoneKnown?: boolean }} [options]
 * @returns {{ activePresets: string[], customItems: string[], noneKnownSelected: boolean }}
 */
export function partitionPresetAndCustomItems(
	items = [],
	presetOptions = [],
	{ excludeNoneKnown = false } = {}
) {
	const presetLowerMap = new Map(
		presetOptions.map((preset) => [String(preset).trim().toLowerCase(), String(preset).trim()])
	);
	/** @type {string[]} */
	const activePresets = [];
	/** @type {string[]} */
	const customItems = [];
	let noneKnownSelected = false;

	for (const rawItem of items) {
		const cleaned = String(rawItem ?? '').trim();
		if (!cleaned) continue;
		if (excludeNoneKnown && isNoneKnownItem(cleaned)) {
			noneKnownSelected = true;
			continue;
		}
		const lower = cleaned.toLowerCase();
		if (presetLowerMap.has(lower)) {
			const canonicalPreset = /** @type {string} */ (presetLowerMap.get(lower));
			if (!activePresets.includes(canonicalPreset)) {
				activePresets.push(canonicalPreset);
			}
		} else if (!customItems.some((existing) => existing.toLowerCase() === lower)) {
			customItems.push(cleaned);
		}
	}

	return {
		activePresets,
		customItems,
		noneKnownSelected
	};
}

/**
 * @param {string} currentRaw
 * @param {string} option
 * @param {{ normalizer?: (item: string) => string }} [options]
 * @returns {string}
 */
export function toggleMedicalPreset(
	currentRaw,
	option,
	{ normalizer = (item) => String(item ?? '').trim() } = {}
) {
	const target = normalizer(option);
	if (!target) return currentRaw;
	const current = splitCommaItems(currentRaw, normalizer).filter((item) => !isNoneKnownItem(item));
	if (current.some((item) => item.toLowerCase() === target.toLowerCase())) {
		return current.filter((item) => item.toLowerCase() !== target.toLowerCase()).join(', ');
	}
	return [...current, target].join(', ');
}

/**
 * @param {string} currentRaw
 * @param {{ normalizer?: (item: string) => string }} [options]
 * @returns {string}
 */
export function toggleMedicalNoneKnown(
	currentRaw,
	{ normalizer = (item) => String(item ?? '').trim() } = {}
) {
	const current = splitCommaItems(currentRaw, normalizer);
	if (current.some((item) => isNoneKnownItem(item))) {
		return '';
	}
	return NONE_KNOWN_LABEL;
}

/**
 * @param {string} currentRaw
 * @param {string} rawAddition
 * @param {{ normalizer?: (item: string) => string, presetOptions?: readonly string[] }} [options]
 * @returns {string}
 */
export function addCustomMedicalItems(
	currentRaw,
	rawAddition,
	{ normalizer = (item) => String(item ?? '').trim(), presetOptions = [] } = {}
) {
	const incoming = splitCommaItems(rawAddition, normalizer);
	if (!incoming.length) return currentRaw;
	if (incoming.some((item) => isNoneKnownItem(item)) && incoming.length === 1) {
		return NONE_KNOWN_LABEL;
	}

	const presetMap = new Map(
		presetOptions.map((preset) => [String(preset).trim().toLowerCase(), String(preset).trim()])
	);
	const next = splitCommaItems(currentRaw, normalizer).filter((item) => !isNoneKnownItem(item));

	for (const rawItem of incoming) {
		if (isNoneKnownItem(rawItem)) continue;
		const canonical = presetMap.get(rawItem.toLowerCase()) ?? rawItem;
		if (!next.some((existing) => existing.toLowerCase() === canonical.toLowerCase())) {
			next.push(canonical);
		}
	}

	return next.join(', ').slice(0, 2000);
}

/**
 * @param {string} currentRaw
 * @param {string} itemToRemove
 * @param {{ normalizer?: (item: string) => string }} [options]
 * @returns {string}
 */
export function removeMedicalItem(
	currentRaw,
	itemToRemove,
	{ normalizer = (item) => String(item ?? '').trim() } = {}
) {
	const targetLower = String(itemToRemove ?? '')
		.trim()
		.toLowerCase();
	if (!targetLower) return currentRaw;
	return splitCommaItems(currentRaw, normalizer)
		.filter((item) => item.toLowerCase() !== targetLower)
		.join(', ');
}

/**
 * @param {{ contact_name?: any, contact_phone?: any, contact_relationship?: any } | null | undefined} draft
 * @returns {{ hasAnyContent: boolean, isComplete: boolean, error: string }}
 */
export function inspectContactDraft(draft) {
	const name = String(draft?.contact_name ?? '').trim();
	const phone = String(draft?.contact_phone ?? '').trim();
	const relationship = String(draft?.contact_relationship ?? '').trim();
	const hasAnyContent = Boolean(name || phone || relationship);

	if (!hasAnyContent) {
		return { hasAnyContent: false, isComplete: false, error: '' };
	}
	if (!name && !phone) {
		return {
			hasAnyContent: true,
			isComplete: false,
			error:
				'Enter both a name and phone number for your new emergency contact draft, or clear the relationship field.'
		};
	}
	if (!name) {
		return {
			hasAnyContent: true,
			isComplete: false,
			error: 'Enter a name for your new emergency contact draft before saving.'
		};
	}
	if (!phone || normalizePhoneNumber(phone).length < 7) {
		return {
			hasAnyContent: true,
			isComplete: false,
			error: 'Enter a valid phone number for your new emergency contact draft before saving.'
		};
	}
	return { hasAnyContent: true, isComplete: true, error: '' };
}

/**
 * Validates the unified `/profile` workspace client-side before sending a network request.
 * @param {{
 *   phone?: string,
 *   smsPhoneOverridden?: boolean,
 *   customSmsPhone?: string,
 *   hasSmsSubscription?: boolean,
 *   smsConsent?: boolean,
 *   smsCategories?: {
 *     ride_reminders?: boolean,
 *     volunteer_reminders?: boolean,
 *     admin_messages?: boolean,
 *     bike_valet_messages?: boolean
 *   },
 *   baselineSmsCategories?: {
 *     ride_reminders?: boolean,
 *     volunteer_reminders?: boolean,
 *     admin_messages?: boolean,
 *     bike_valet_messages?: boolean
 *   },
 *   emergencyIdentityOverridden?: boolean,
 *   overrideEmergencyName?: string,
 *   overrideEmergencyPhone?: string,
 *   emergencyContacts?: Array<{ id?: any, contact_name?: string, contact_phone?: string, contact_relationship?: string }>,
 *   newContact?: { contact_name?: string, contact_phone?: string, contact_relationship?: string }
 * }} state
 * @returns {{ ok: true } | { ok: false, error: string, contactError?: string, targetTab?: 'profile' | 'sms' | 'road-id' }}
 */
export function validateUnifiedProfileForm(state = {}) {
	const rawPrimaryPhone = String(state.phone ?? '').trim();
	if (rawPrimaryPhone && !normalizeE164PhoneNumber(rawPrimaryPhone)) {
		return {
			ok: false,
			error: 'Enter a valid phone number in Essentials (Section 01).',
			targetTab: 'profile'
		};
	}

	const smsOverridden = state.smsPhoneOverridden === true;
	const rawCustomSmsPhone = String(state.customSmsPhone ?? '').trim();
	const effectiveSmsPhoneRaw = smsOverridden ? rawCustomSmsPhone : rawPrimaryPhone;
	const normalizedSmsPhone = effectiveSmsPhoneRaw
		? normalizeE164PhoneNumber(effectiveSmsPhoneRaw)
		: '';

	if (smsOverridden && rawCustomSmsPhone && !normalizedSmsPhone) {
		return { ok: false, error: 'Enter a valid SMS mobile number.', targetTab: 'sms' };
	}

	const categories = state.smsCategories ?? {};
	const baselineCategories = state.baselineSmsCategories ?? {};
	const categoryKeys = /** @type {const} */ ([
		'ride_reminders',
		'volunteer_reminders',
		'admin_messages',
		'bike_valet_messages'
	]);
	const hasAnyCategory = categoryKeys.some((key) => categories[key] === true);
	const hasNewlyEnabledCategory = categoryKeys.some(
		(key) => categories[key] === true && baselineCategories[key] !== true
	);

	if (
		smsOverridden &&
		!rawCustomSmsPhone &&
		!state.hasSmsSubscription &&
		!hasAnyCategory &&
		!state.smsConsent
	) {
		return {
			ok: false,
			error: 'Enter a separate SMS mobile number or turn off the separate SMS number switch.',
			targetTab: 'sms'
		};
	}

	if ((state.smsConsent || hasAnyCategory) && !normalizedSmsPhone) {
		return {
			ok: false,
			error: 'Enter a valid mobile number before enabling SMS updates.',
			targetTab: 'sms'
		};
	}

	if (hasNewlyEnabledCategory && !state.smsConsent) {
		return {
			ok: false,
			error: 'Check the SMS consent box before enabling SMS updates.',
			targetTab: 'sms'
		};
	}

	if (state.emergencyIdentityOverridden) {
		const rawOverridePhone = String(state.overrideEmergencyPhone ?? '').trim();
		if (rawOverridePhone && normalizePhoneNumber(rawOverridePhone).length < 7) {
			return {
				ok: false,
				error: 'Enter a valid phone number for your Emergency ID card.',
				targetTab: 'road-id'
			};
		}
	}

	const contacts = Array.isArray(state.emergencyContacts) ? state.emergencyContacts : [];
	for (let i = 0; i < contacts.length; i += 1) {
		const entry = contacts[i];
		const cName = String(entry?.contact_name ?? '').trim();
		const cPhone = String(entry?.contact_phone ?? '').trim();
		if (!cName) {
			const msg = `Enter a name for Emergency Contact #${i + 1}, or remove that contact.`;
			return { ok: false, error: msg, contactError: msg, targetTab: 'road-id' };
		}
		if (!cPhone || normalizePhoneNumber(cPhone).length < 7) {
			const msg = `Enter a valid phone number for Emergency Contact #${i + 1} (${cName}).`;
			return { ok: false, error: msg, contactError: msg, targetTab: 'road-id' };
		}
	}

	const draftCheck = inspectContactDraft(state.newContact);
	if (draftCheck.hasAnyContent && !draftCheck.isComplete) {
		return {
			ok: false,
			error: draftCheck.error,
			contactError: draftCheck.error,
			targetTab: 'road-id'
		};
	}

	if (contacts.length + (draftCheck.isComplete ? 1 : 0) > 10) {
		const msg = 'You can save up to 10 emergency contacts.';
		return { ok: false, error: msg, contactError: msg, targetTab: 'road-id' };
	}

	return { ok: true };
}

/**
 * Computes hero readiness across community discovery fields, medical details,
 * emergency contacts, and linked bracelets.
 * @param {{
 *   avatarUrl?: string,
 *   fullName?: string,
 *   location?: string,
 *   interests?: readonly string[],
 *   recommendationFocus?: readonly string[],
 *   allergies?: string,
 *   medication?: string,
 *   bloodType?: string,
 *   emergencyContacts?: ReadonlyArray<{ contact_name?: string, contact_phone?: string }>,
 *   linkedCodes?: ReadonlyArray<any>
 * }} state
 */
export function computeProfileReadiness(state = {}) {
	const hasPhoto = Boolean(String(state.avatarUrl ?? '').trim());
	const hasName = Boolean(String(state.fullName ?? '').trim());
	const hasLocation = Boolean(String(state.location ?? '').trim());
	const hasInterests = Array.isArray(state.interests) && state.interests.length > 0;
	const hasFocus = Array.isArray(state.recommendationFocus) && state.recommendationFocus.length > 0;

	const discoveryCompleted =
		Number(hasPhoto) +
		Number(hasName) +
		Number(hasLocation) +
		Number(hasInterests) +
		Number(hasFocus);
	const discoveryTotal = 5;

	const allergyItems = splitCommaItems(state.allergies ?? '');
	const medicationItems = splitCommaItems(state.medication ?? '', normalizeMedicationItem);
	const allergiesReviewed = allergyItems.length > 0;
	const medicationsReviewed = medicationItems.length > 0;
	const hasBloodType = Boolean(String(state.bloodType ?? '').trim());
	const medicalCompleted = Number(allergiesReviewed) + Number(medicationsReviewed);
	const medicalTotal = 2;
	const medicalReviewed = allergiesReviewed && medicationsReviewed;

	const validContacts = (
		Array.isArray(state.emergencyContacts) ? state.emergencyContacts : []
	).filter(
		(contact) =>
			Boolean(String(contact?.contact_name ?? '').trim()) &&
			normalizePhoneNumber(String(contact?.contact_phone ?? '')).length >= 7
	);
	const hasEmergencyContact = validContacts.length > 0;

	const braceletCount = Array.isArray(state.linkedCodes) ? state.linkedCodes.length : 0;
	const hasLinkedBracelet = braceletCount > 0;

	const totalChecks = discoveryTotal + medicalTotal + 2; // 9 checks
	const completedChecks =
		discoveryCompleted + medicalCompleted + Number(hasEmergencyContact) + Number(hasLinkedBracelet);
	const score = Math.round((completedChecks / totalChecks) * 100);

	let summary = '';
	if (score === 100) {
		summary = 'Profile, medical details, emergency contacts, and linked bracelet are complete.';
	} else if (!hasEmergencyContact) {
		summary = 'Add an emergency contact so volunteer signups and your Emergency ID are ready.';
	} else if (!medicalReviewed) {
		summary =
			'Review allergies and medications (or select None known) to complete your Emergency ID.';
	} else if (!hasLinkedBracelet) {
		summary = 'Profile and medical details are set. Link an In Case bracelet when you have one.';
	} else {
		summary = 'Finish your photo, location, or riding preferences to sharpen local suggestions.';
	}

	return {
		score,
		completedChecks,
		totalChecks,
		summary,
		discoveryCompleted,
		discoveryTotal,
		allergiesReviewed,
		medicationsReviewed,
		hasBloodType,
		medicalReviewed,
		validContactCount: validContacts.length,
		hasEmergencyContact,
		braceletCount,
		hasLinkedBracelet,
		pillars: [
			{
				key: 'discovery',
				label: 'Discovery',
				ready: discoveryCompleted === discoveryTotal,
				status: `${discoveryCompleted}/${discoveryTotal} set`
			},
			{
				key: 'medical',
				label: 'Medical',
				ready: medicalReviewed,
				status: medicalReviewed
					? 'Reviewed'
					: medicalCompleted > 0 || hasBloodType
						? 'Partial'
						: 'Unreviewed'
			},
			{
				key: 'contacts',
				label: 'Contacts',
				ready: hasEmergencyContact,
				status: hasEmergencyContact ? `${validContacts.length} saved` : 'None yet'
			},
			{
				key: 'bracelets',
				label: 'Bracelets',
				ready: hasLinkedBracelet,
				status: hasLinkedBracelet ? `${braceletCount} linked` : 'Unlinked'
			}
		]
	};
}

/**
 * Produces a deterministic JSON snapshot of editable `/profile` form fields
 * so the sticky bar can track unsaved changes accurately.
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function serializeProfileWorkspaceDraft(state = {}) {
	const normalizedInterests = Array.isArray(state.interests)
		? state.interests.map((item) => String(item ?? '').trim()).filter(Boolean)
		: [];
	const normalizedFocus = Array.isArray(state.recommendationFocus)
		? state.recommendationFocus
				.map((item) =>
					String(item ?? '')
						.trim()
						.toLowerCase()
				)
				.filter(Boolean)
		: [];
	const normalizedContacts = Array.isArray(state.emergencyContacts)
		? state.emergencyContacts.map((c) => ({
				id: c?.id ?? null,
				contact_name: String(c?.contact_name ?? '').trim(),
				contact_phone: formatPhoneNumber(String(c?.contact_phone ?? '').trim()),
				contact_relationship: String(c?.contact_relationship ?? '').trim()
			}))
		: [];
	const draft = {
		contact_name: String(state.newContact?.contact_name ?? '').trim(),
		contact_phone: String(state.newContact?.contact_phone ?? '').trim(),
		contact_relationship: String(state.newContact?.contact_relationship ?? '').trim()
	};

	return JSON.stringify({
		fullName: String(state.fullName ?? '').trim(),
		phone: formatPhoneNumber(String(state.phone ?? '').trim()),
		location: String(state.location ?? '').trim(),
		bio: String(state.bio ?? '').trim(),
		interests: normalizedInterests,
		recommendationFocus: normalizedFocus,
		smsPhoneOverridden: Boolean(state.smsPhoneOverridden),
		customSmsPhone: state.smsPhoneOverridden
			? formatPhoneNumber(String(state.customSmsPhone ?? '').trim())
			: '',
		smsConsent: Boolean(state.smsConsent),
		smsRideReminders: Boolean(state.smsRideReminders),
		smsVolunteerReminders: Boolean(state.smsVolunteerReminders),
		smsAdminMessages: Boolean(state.smsAdminMessages),
		smsBikeValetMessages: Boolean(state.smsBikeValetMessages),
		emergencyIdentityOverridden: Boolean(state.emergencyIdentityOverridden),
		overrideEmergencyName: state.emergencyIdentityOverridden
			? String(state.overrideEmergencyName ?? '').trim()
			: '',
		overrideEmergencyPhone: state.emergencyIdentityOverridden
			? formatPhoneNumber(String(state.overrideEmergencyPhone ?? '').trim())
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
		emergencyContacts: normalizedContacts,
		newContact: draft
	});
}

/**
 * Deep-clones the editable `/profile` workspace state so mutations made while a
 * save request is in flight cannot mutate the submitted snapshot.
 * @param {Record<string, any>} [state]
 */
export function cloneProfileWorkspaceDraft(state = {}) {
	return {
		fullName: String(state.fullName ?? ''),
		phone: String(state.phone ?? ''),
		avatarUrl: String(state.avatarUrl ?? ''),
		bio: String(state.bio ?? ''),
		location: String(state.location ?? ''),
		locationConfirmation: String(state.locationConfirmation ?? ''),
		interests: Array.isArray(state.interests) ? [...state.interests] : [],
		recommendationFocus: Array.isArray(state.recommendationFocus)
			? [...state.recommendationFocus]
			: [],
		hasSmsSubscription: Boolean(state.hasSmsSubscription),
		smsStatus: String(state.smsStatus ?? 'paused'),
		smsPhoneOverridden: Boolean(state.smsPhoneOverridden),
		customSmsPhone: String(state.customSmsPhone ?? ''),
		smsConsent: Boolean(state.smsConsent),
		smsRideReminders: Boolean(state.smsRideReminders),
		smsVolunteerReminders: Boolean(state.smsVolunteerReminders),
		smsAdminMessages: Boolean(state.smsAdminMessages),
		smsBikeValetMessages: Boolean(state.smsBikeValetMessages),
		baselineSmsCategories: {
			ride_reminders: Boolean(state.baselineSmsCategories?.ride_reminders),
			volunteer_reminders: Boolean(state.baselineSmsCategories?.volunteer_reminders),
			admin_messages: Boolean(state.baselineSmsCategories?.admin_messages),
			bike_valet_messages: Boolean(state.baselineSmsCategories?.bike_valet_messages)
		},
		emergencyIdentityOverridden: Boolean(state.emergencyIdentityOverridden),
		overrideEmergencyName: String(state.overrideEmergencyName ?? ''),
		overrideEmergencyPhone: String(state.overrideEmergencyPhone ?? ''),
		emergencyBloodType: String(state.emergencyBloodType ?? ''),
		emergencyAllergies: String(state.emergencyAllergies ?? ''),
		emergencyMedication: String(state.emergencyMedication ?? ''),
		customInterest: String(state.customInterest ?? ''),
		customAllergyInput: String(state.customAllergyInput ?? ''),
		customMedicationInput: String(state.customMedicationInput ?? ''),
		emergencyContacts: Array.isArray(state.emergencyContacts)
			? state.emergencyContacts.map((contact) => ({
					id: contact?.id ?? null,
					contact_name: String(contact?.contact_name ?? ''),
					contact_phone: String(contact?.contact_phone ?? ''),
					contact_relationship: String(contact?.contact_relationship ?? '')
				}))
			: [],
		newContact: {
			contact_name: String(state.newContact?.contact_name ?? ''),
			contact_phone: String(state.newContact?.contact_phone ?? ''),
			contact_relationship: String(state.newContact?.contact_relationship ?? '')
		},
		linkedCodes: Array.isArray(state.linkedCodes)
			? state.linkedCodes.map((code) => ({ ...code }))
			: []
	};
}

/**
 * Reconciles the `/api/profile` PUT response against both the snapshot sent at submit
 * time (`submittedDraft`) and the current live form state (`liveDraft`) so edits typed
 * while the request was in flight are preserved and remain marked dirty.
 * @param {{
 *   submittedDraft?: Record<string, any>,
 *   liveDraft?: Record<string, any>,
 *   payload?: Record<string, any> | null
 * }} [params]
 */
export function reconcileProfileSaveResponse({
	submittedDraft = {},
	liveDraft = {},
	payload = null
} = {}) {
	const submitted = cloneProfileWorkspaceDraft(submittedDraft);
	const live = cloneProfileWorkspaceDraft(liveDraft);
	const savedProfile = payload?.profile ?? null;

	const savedFullName = savedProfile?.full_name ?? submitted.fullName;
	const savedPhone = savedProfile
		? formatPhoneNumber(savedProfile.phone ?? '')
		: formatPhoneNumber(submitted.phone);
	const savedAvatarUrl = savedProfile?.avatar_url ?? submitted.avatarUrl;
	const savedBio = savedProfile?.bio ?? submitted.bio;

	const hasRoadIdKey =
		Boolean(payload) && Object.prototype.hasOwnProperty.call(payload, 'roadIdProfile');
	let savedEmergencyOverridden = submitted.emergencyIdentityOverridden;
	let savedOverrideEmergencyName = submitted.overrideEmergencyName;
	let savedOverrideEmergencyPhone = submitted.overrideEmergencyPhone;
	if (payload?.roadIdProfile) {
		savedEmergencyOverridden = shouldEnableEmergencyIdentityOverride({
			primaryName: savedFullName,
			primaryPhone: savedPhone,
			roadIdName: payload.roadIdProfile.full_name ?? '',
			roadIdPhone: payload.roadIdProfile.phone ?? ''
		});
		savedOverrideEmergencyName = savedEmergencyOverridden
			? String(payload.roadIdProfile.full_name || savedFullName).trim()
			: '';
		savedOverrideEmergencyPhone = savedEmergencyOverridden
			? formatPhoneNumber(payload.roadIdProfile.phone || savedPhone)
			: '';
	} else if (hasRoadIdKey) {
		savedEmergencyOverridden = false;
		savedOverrideEmergencyName = '';
		savedOverrideEmergencyPhone = '';
	}

	const savedBloodType = payload?.safetyProfile
		? String(payload.safetyProfile.blood_type ?? '')
		: submitted.emergencyBloodType;
	const savedAllergies = payload?.safetyProfile
		? String(payload.safetyProfile.allergies ?? '')
		: submitted.emergencyAllergies;
	const savedMedication = payload?.safetyProfile
		? String(payload.safetyProfile.medication ?? '')
		: submitted.emergencyMedication;

	const submittedNewContactCheck = inspectContactDraft(submitted.newContact);
	const fallbackSavedContacts = [
		...submitted.emergencyContacts.map((contact) => ({
			id: contact.id ?? null,
			contact_name: contact.contact_name ?? '',
			contact_phone: formatPhoneNumber(contact.contact_phone ?? ''),
			contact_relationship: contact.contact_relationship ?? ''
		})),
		...(submittedNewContactCheck.isComplete
			? [
					{
						id: null,
						contact_name: submitted.newContact.contact_name.trim(),
						contact_phone: formatPhoneNumber(submitted.newContact.contact_phone.trim()),
						contact_relationship: submitted.newContact.contact_relationship.trim()
					}
				]
			: [])
	];
	const savedEmergencyContacts = Array.isArray(payload?.emergencyContacts)
		? payload.emergencyContacts.map((contact) => ({
				id: contact.id ?? null,
				contact_name: contact.contact_name ?? '',
				contact_phone: formatPhoneNumber(contact.contact_phone ?? ''),
				contact_relationship: contact.contact_relationship ?? ''
			}))
		: fallbackSavedContacts;
	const emptyNewContact = {
		contact_name: '',
		contact_phone: '',
		contact_relationship: ''
	};
	const savedLinkedCodes = Array.isArray(payload?.linkedCodes)
		? payload.linkedCodes.map((code) => ({ ...code }))
		: submitted.linkedCodes;

	const savedLocation = payload?.context?.location ?? submitted.location;
	const savedLocationConfirmation = payload?.context?.home_location?.label ?? savedLocation;
	const savedInterests = Array.isArray(payload?.context?.interests)
		? [...payload.context.interests]
		: [...submitted.interests];
	const savedRecommendationFocus = Array.isArray(payload?.context?.recommendation_focus)
		? [...payload.context.recommendation_focus]
		: [...submitted.recommendationFocus];

	let savedSmsPhoneOverridden = submitted.smsPhoneOverridden;
	let savedCustomSmsPhone = submitted.customSmsPhone;
	let savedSmsStatus = submitted.smsStatus;
	let savedSmsConsent = submitted.smsConsent;
	let savedSmsRideReminders = submitted.smsRideReminders;
	let savedSmsVolunteerReminders = submitted.smsVolunteerReminders;
	let savedSmsAdminMessages = submitted.smsAdminMessages;
	let savedSmsBikeValetMessages = submitted.smsBikeValetMessages;
	let savedBaselineSmsCategories = { ...submitted.baselineSmsCategories };
	let savedHasSmsSubscription = submitted.hasSmsSubscription;

	if (payload?.smsPreferences) {
		const savedSms = payload.smsPreferences;
		const formattedSavedSmsPhone = formatPhoneNumber(savedSms.phone ?? '');
		savedSmsPhoneOverridden = shouldEnableSeparateSmsPhone({
			primaryPhone: savedPhone,
			smsPhone: formattedSavedSmsPhone
		});
		savedCustomSmsPhone = savedSmsPhoneOverridden ? formattedSavedSmsPhone : '';
		savedSmsStatus = savedSms.status ?? 'paused';
		savedSmsConsent = savedSmsStatus === 'active';
		savedSmsRideReminders = savedSms.ride_reminders === true;
		savedSmsVolunteerReminders = savedSms.volunteer_reminders === true;
		savedSmsAdminMessages = savedSms.admin_messages === true;
		savedSmsBikeValetMessages = savedSms.bike_valet_messages === true;
		savedBaselineSmsCategories = {
			ride_reminders: savedSmsRideReminders,
			volunteer_reminders: savedSmsVolunteerReminders,
			admin_messages: savedSmsAdminMessages,
			bike_valet_messages: savedSmsBikeValetMessages
		};
		savedHasSmsSubscription =
			typeof payload.hasSmsSubscription === 'boolean'
				? payload.hasSmsSubscription
				: Boolean(savedSms.phone);
	}

	const savedDraft = {
		fullName: savedFullName,
		phone: savedPhone,
		avatarUrl: savedAvatarUrl,
		bio: savedBio,
		location: savedLocation,
		locationConfirmation: savedLocationConfirmation,
		interests: savedInterests,
		recommendationFocus: savedRecommendationFocus,
		hasSmsSubscription: savedHasSmsSubscription,
		smsStatus: savedSmsStatus,
		smsPhoneOverridden: savedSmsPhoneOverridden,
		customSmsPhone: savedCustomSmsPhone,
		smsConsent: savedSmsConsent,
		smsRideReminders: savedSmsRideReminders,
		smsVolunteerReminders: savedSmsVolunteerReminders,
		smsAdminMessages: savedSmsAdminMessages,
		smsBikeValetMessages: savedSmsBikeValetMessages,
		baselineSmsCategories: savedBaselineSmsCategories,
		emergencyIdentityOverridden: savedEmergencyOverridden,
		overrideEmergencyName: savedOverrideEmergencyName,
		overrideEmergencyPhone: savedOverrideEmergencyPhone,
		emergencyBloodType: savedBloodType,
		emergencyAllergies: savedAllergies,
		emergencyMedication: savedMedication,
		customInterest: submitted.customInterest,
		customAllergyInput: submitted.customAllergyInput,
		customMedicationInput: submitted.customMedicationInput,
		emergencyContacts: savedEmergencyContacts,
		newContact: emptyNewContact,
		linkedCodes: savedLinkedCodes
	};

	const emergencyIdentityUnchanged =
		live.emergencyIdentityOverridden === submitted.emergencyIdentityOverridden &&
		live.overrideEmergencyName === submitted.overrideEmergencyName &&
		live.overrideEmergencyPhone === submitted.overrideEmergencyPhone;
	const smsPhoneUnchanged =
		live.smsPhoneOverridden === submitted.smsPhoneOverridden &&
		live.customSmsPhone === submitted.customSmsPhone;
	const contactsUnchanged =
		JSON.stringify(live.emergencyContacts) === JSON.stringify(submitted.emergencyContacts);
	const newContactUnchanged =
		JSON.stringify(live.newContact) === JSON.stringify(submitted.newContact);

	let nextEmergencyContacts;
	let nextNewContact;
	if (contactsUnchanged && newContactUnchanged) {
		nextEmergencyContacts = savedDraft.emergencyContacts.map((contact) => ({ ...contact }));
		nextNewContact = { ...emptyNewContact };
	} else if (contactsUnchanged && !newContactUnchanged) {
		nextEmergencyContacts = savedDraft.emergencyContacts.map((contact) => ({ ...contact }));
		nextNewContact = { ...live.newContact };
	} else {
		const contactKey = (contact) =>
			`${String(contact?.contact_name ?? '').trim()}|${formatPhoneNumber(String(contact?.contact_phone ?? '').trim())}|${String(contact?.contact_relationship ?? '').trim()}`;
		const submittedById = new Map(
			submitted.emergencyContacts
				.filter((contact) => contact.id != null)
				.map((contact) => [contact.id, contact])
		);
		const savedById = new Map(
			savedDraft.emergencyContacts
				.filter((contact) => contact.id != null)
				.map((contact) => [contact.id, contact])
		);
		const remainingNewSaved = savedDraft.emergencyContacts
			.filter((contact) => contact.id == null || !submittedById.has(contact.id))
			.map((contact) => ({ ...contact }));

		nextEmergencyContacts = live.emergencyContacts.map((liveContact) => {
			if (liveContact.id != null) {
				const subContact = submittedById.get(liveContact.id);
				const savContact = savedById.get(liveContact.id);
				if (
					subContact &&
					savContact &&
					JSON.stringify(liveContact) === JSON.stringify(subContact)
				) {
					return { ...savContact };
				}
				return { ...liveContact };
			}
			const key = contactKey(liveContact);
			const matchIdx = remainingNewSaved.findIndex((candidate) => contactKey(candidate) === key);
			if (matchIdx !== -1) {
				const [matchedSaved] = remainingNewSaved.splice(matchIdx, 1);
				return { ...matchedSaved };
			}
			return { ...liveContact };
		});

		if (submittedNewContactCheck.isComplete) {
			const submittedNewKey = contactKey(submitted.newContact);
			const matchIdx = remainingNewSaved.findIndex(
				(candidate) => contactKey(candidate) === submittedNewKey
			);
			if (matchIdx !== -1) {
				nextEmergencyContacts.push({ ...remainingNewSaved[matchIdx] });
			}
		}
		nextNewContact = newContactUnchanged ? { ...emptyNewContact } : { ...live.newContact };
	}

	const nextDraft = {
		fullName: live.fullName === submitted.fullName ? savedDraft.fullName : live.fullName,
		phone: live.phone === submitted.phone ? savedDraft.phone : live.phone,
		avatarUrl: live.avatarUrl === submitted.avatarUrl ? savedDraft.avatarUrl : live.avatarUrl,
		bio: live.bio === submitted.bio ? savedDraft.bio : live.bio,
		location: live.location === submitted.location ? savedDraft.location : live.location,
		locationConfirmation:
			live.location === submitted.location
				? savedDraft.locationConfirmation
				: live.locationConfirmation,
		interests:
			JSON.stringify(live.interests) === JSON.stringify(submitted.interests)
				? [...savedDraft.interests]
				: [...live.interests],
		recommendationFocus:
			JSON.stringify(live.recommendationFocus) === JSON.stringify(submitted.recommendationFocus)
				? [...savedDraft.recommendationFocus]
				: [...live.recommendationFocus],
		hasSmsSubscription: savedDraft.hasSmsSubscription,
		smsStatus: savedDraft.smsStatus,
		smsPhoneOverridden: smsPhoneUnchanged ? savedDraft.smsPhoneOverridden : live.smsPhoneOverridden,
		customSmsPhone: smsPhoneUnchanged ? savedDraft.customSmsPhone : live.customSmsPhone,
		smsConsent: live.smsConsent === submitted.smsConsent ? savedDraft.smsConsent : live.smsConsent,
		smsRideReminders:
			live.smsRideReminders === submitted.smsRideReminders
				? savedDraft.smsRideReminders
				: live.smsRideReminders,
		smsVolunteerReminders:
			live.smsVolunteerReminders === submitted.smsVolunteerReminders
				? savedDraft.smsVolunteerReminders
				: live.smsVolunteerReminders,
		smsAdminMessages:
			live.smsAdminMessages === submitted.smsAdminMessages
				? savedDraft.smsAdminMessages
				: live.smsAdminMessages,
		smsBikeValetMessages:
			live.smsBikeValetMessages === submitted.smsBikeValetMessages
				? savedDraft.smsBikeValetMessages
				: live.smsBikeValetMessages,
		baselineSmsCategories: { ...savedDraft.baselineSmsCategories },
		emergencyIdentityOverridden: emergencyIdentityUnchanged
			? savedDraft.emergencyIdentityOverridden
			: live.emergencyIdentityOverridden,
		overrideEmergencyName: emergencyIdentityUnchanged
			? savedDraft.overrideEmergencyName
			: live.overrideEmergencyName,
		overrideEmergencyPhone: emergencyIdentityUnchanged
			? savedDraft.overrideEmergencyPhone
			: live.overrideEmergencyPhone,
		emergencyBloodType:
			live.emergencyBloodType === submitted.emergencyBloodType
				? savedDraft.emergencyBloodType
				: live.emergencyBloodType,
		emergencyAllergies:
			live.emergencyAllergies === submitted.emergencyAllergies
				? savedDraft.emergencyAllergies
				: live.emergencyAllergies,
		emergencyMedication:
			live.emergencyMedication === submitted.emergencyMedication
				? savedDraft.emergencyMedication
				: live.emergencyMedication,
		customInterest:
			live.customInterest === submitted.customInterest
				? savedDraft.customInterest
				: live.customInterest,
		customAllergyInput:
			live.customAllergyInput === submitted.customAllergyInput
				? savedDraft.customAllergyInput
				: live.customAllergyInput,
		customMedicationInput:
			live.customMedicationInput === submitted.customMedicationInput
				? savedDraft.customMedicationInput
				: live.customMedicationInput,
		emergencyContacts: nextEmergencyContacts,
		newContact: nextNewContact,
		linkedCodes:
			JSON.stringify(live.linkedCodes) === JSON.stringify(submitted.linkedCodes)
				? savedDraft.linkedCodes.map((code) => ({ ...code }))
				: live.linkedCodes.map((code) => ({ ...code }))
	};

	const savedSnapshot = serializeProfileWorkspaceDraft(savedDraft);
	const liveSnapshot = serializeProfileWorkspaceDraft(nextDraft);

	return {
		savedDraft,
		nextDraft,
		savedSnapshot,
		liveSnapshot,
		hasUnsavedChanges: liveSnapshot !== savedSnapshot
	};
}
