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
