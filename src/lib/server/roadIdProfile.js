import { normalizeE164PhoneNumber, normalizePhoneNumber } from '#lib/utils/phone.js';
import { isDigitalRoadIdCode } from '#lib/utils/roadId.js';

export const BLOOD_TYPE_OPTIONS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
export const ALLOWED_BLOOD_TYPES = new Set(['', ...BLOOD_TYPE_OPTIONS]);
export const ROAD_ID_CODE_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;

const MAX_NAME_LENGTH = 200;
const MAX_PHONE_LENGTH = 64;
const MAX_BLOOD_TYPE_LENGTH = 64;
const MAX_MEDICAL_TEXT_LENGTH = 2_000;
const MAX_RELATIONSHIP_LENGTH = 120;
const MAX_EMERGENCY_CONTACTS = 10;

export function isValidRoadIdCode(code) {
	return typeof code === 'string' && ROAD_ID_CODE_PATTERN.test(code);
}

function cleanText(value, maxLength) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

/**
 * Masks email-valued strings so private addresses never surface as rider display
 * or responder names.
 * @param {any} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizePublicRiderName(value, maxLength = MAX_NAME_LENGTH) {
	const cleaned = cleanText(value, maxLength);
	if (!cleaned || cleaned.includes('@')) return '';
	return cleaned;
}

export function normalizeMedicationToken(value) {
	const trimmed = String(value ?? '').trim();
	if (!trimmed) return '';
	return trimmed.toLowerCase() === 'asprin' ? 'Aspirin' : trimmed;
}

export function formatMedicationList(value) {
	const raw = cleanText(value, MAX_MEDICAL_TEXT_LENGTH);
	if (!raw) return '';
	return raw
		.split(',')
		.map(normalizeMedicationToken)
		.filter(Boolean)
		.join(', ')
		.slice(0, MAX_MEDICAL_TEXT_LENGTH);
}

export function normalizeContactPhoneInput(value) {
	const raw = cleanText(value, MAX_PHONE_LENGTH);
	if (!raw) return '';
	return normalizeE164PhoneNumber(raw) || raw;
}

const SAFETY_PHONE_CHAR_PATTERN = /^[+0-9().\-\s]+$/;

export function isValidSafetyPhoneInput(value) {
	if (typeof value !== 'string') return false;
	const raw = value.trim();
	if (!raw || raw.length > MAX_PHONE_LENGTH) return false;
	if (!SAFETY_PHONE_CHAR_PATTERN.test(raw) || raw.slice(1).includes('+')) return false;
	const digits = normalizePhoneNumber(raw);
	if (digits.length < 7 || digits.length > 15) return false;
	if (raw.startsWith('+') && !normalizeE164PhoneNumber(raw)) return false;
	return true;
}

/**
 * Validates that a phone input contains at least seven dialable digits (unless
 * `allowEmpty` is enabled and the input is blank) and returns the normalized value.
 * @param {any} value
 * @param {{ allowEmpty?: boolean, errorMessage?: string }} [options]
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validateDialablePhoneInput(
	value,
	{ allowEmpty = false, errorMessage = 'Enter a valid phone number.' } = {}
) {
	if (value === null || value === undefined) {
		return allowEmpty ? { ok: true, value: '' } : { ok: false, error: errorMessage };
	}
	if (typeof value !== 'string') {
		return { ok: false, error: errorMessage };
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return allowEmpty ? { ok: true, value: '' } : { ok: false, error: errorMessage };
	}
	if (trimmed.length > MAX_PHONE_LENGTH) {
		return { ok: false, error: 'Phone number is too long.' };
	}
	if (normalizePhoneNumber(trimmed).length < 7) {
		return { ok: false, error: errorMessage };
	}
	return { ok: true, value: normalizeContactPhoneInput(trimmed) };
}

export function sortEmergencyContacts(contacts) {
	if (!Array.isArray(contacts)) return [];
	return contacts
		.map((entry, index) => ({ entry, index }))
		.filter(({ entry }) => entry && typeof entry === 'object')
		.sort((a, b) => {
			const aId = a.entry.id;
			const bId = b.entry.id;
			const aHasId = aId !== null && aId !== undefined && aId !== '';
			const bHasId = bId !== null && bId !== undefined && bId !== '';
			if (aHasId && !bHasId) return -1;
			if (!aHasId && bHasId) return 1;
			if (aHasId && bHasId) {
				const aNum = Number(aId);
				const bNum = Number(bId);
				if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
					return aNum - bNum;
				}
				const cmp = String(aId).localeCompare(String(bId));
				if (cmp !== 0) return cmp;
			}
			return a.index - b.index;
		})
		.map(({ entry }) => ({
			id: entry.id ?? null,
			contact_name: cleanText(entry.contact_name, MAX_NAME_LENGTH),
			contact_phone: cleanText(entry.contact_phone, MAX_PHONE_LENGTH),
			contact_relationship: cleanText(entry.contact_relationship, MAX_RELATIONSHIP_LENGTH)
		}))
		.filter((c) => c.contact_name || c.contact_phone || c.contact_relationship);
}

/**
 * Reconciles identity, medical notes, and emergency contacts between public.profiles,
 * public.road_id_profiles, and public.emergency_contacts without overwriting non-empty
 * medical records or contact records with blank values.
 * @param {{
 *   profileRow?: Record<string, any> | null,
 *   roadIdRow?: Record<string, any> | null,
 *   emergencyContacts?: Record<string, any>[],
 *   preferRoadIdIdentity?: boolean
 * }} [options]
 */
export function reconcileRiderSafetyData({
	profileRow = null,
	roadIdRow = null,
	emergencyContacts = [],
	preferRoadIdIdentity = false
} = {}) {
	const profileName = sanitizePublicRiderName(profileRow?.full_name, MAX_NAME_LENGTH);
	const roadName = sanitizePublicRiderName(roadIdRow?.full_name, MAX_NAME_LENGTH);
	const hasExplicitBlankRoadName =
		typeof roadIdRow?.full_name === 'string' && roadIdRow.full_name.trim() === '';
	const fullName = preferRoadIdIdentity
		? hasExplicitBlankRoadName
			? ''
			: roadName || profileName
		: profileName || roadName;

	const profilePhone = cleanText(profileRow?.phone, MAX_PHONE_LENGTH);
	const roadPhone = cleanText(roadIdRow?.phone, MAX_PHONE_LENGTH);
	const hasExplicitBlankRoadPhone =
		typeof roadIdRow?.phone === 'string' && roadIdRow.phone.trim() === '';
	const phone = preferRoadIdIdentity
		? hasExplicitBlankRoadPhone
			? ''
			: roadPhone || profilePhone
		: profilePhone || roadPhone;

	const bloodType = cleanText(roadIdRow?.blood_type, MAX_BLOOD_TYPE_LENGTH);
	const allergies = cleanText(roadIdRow?.allergies, MAX_MEDICAL_TEXT_LENGTH);
	const medication = formatMedicationList(roadIdRow?.medication);

	let contacts = sortEmergencyContacts(emergencyContacts);
	if (contacts.length === 0) {
		const fallbackName = cleanText(profileRow?.emergency_contact_name, MAX_NAME_LENGTH);
		const fallbackPhone = cleanText(profileRow?.emergency_contact_phone, MAX_PHONE_LENGTH);
		if (fallbackName || fallbackPhone) {
			contacts = [
				{
					id: null,
					contact_name: fallbackName,
					contact_phone: fallbackPhone,
					contact_relationship: ''
				}
			];
		}
	}

	const primaryContact = contacts[0] ?? null;
	return {
		full_name: fullName,
		phone,
		blood_type: bloodType,
		allergies,
		medication,
		emergency_contacts: contacts,
		primary_emergency_contact: primaryContact
	};
}

/**
 * @param {any} body
 * @returns {{
 *   ok: true,
 *   value: {
 *     hasEmergencyName: boolean,
 *     clearEmergencyName: boolean,
 *     emergency_full_name: string,
 *     hasEmergencyPhone: boolean,
 *     clearEmergencyPhone: boolean,
 *     emergency_phone: string,
 *     hasBloodType: boolean,
 *     hasAllergies: boolean,
 *     hasMedication: boolean,
 *     hasMedicalFields: boolean,
 *     blood_type: string,
 *     allergies: string,
 *     medication: string,
 *     hasContactsList: boolean,
 *     emergency_contacts: { id: any, contact_name: string, contact_phone: string, contact_relationship: string }[]
 *   }
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function validateSafetyPayload(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return {
			ok: true,
			value: {
				hasEmergencyName: false,
				clearEmergencyName: false,
				emergency_full_name: '',
				hasEmergencyPhone: false,
				clearEmergencyPhone: false,
				emergency_phone: '',
				hasBloodType: false,
				hasAllergies: false,
				hasMedication: false,
				hasMedicalFields: false,
				blood_type: '',
				allergies: '',
				medication: '',
				hasContactsList: false,
				emergency_contacts: []
			}
		};
	}

	if (
		body.safety !== undefined &&
		body.safety !== null &&
		(typeof body.safety !== 'object' || Array.isArray(body.safety))
	) {
		return { ok: false, error: 'Invalid safety payload.' };
	}

	const hasNestedSafety =
		Boolean(body.safety) && typeof body.safety === 'object' && !Array.isArray(body.safety);
	const safetySource = hasNestedSafety ? body.safety : body;

	const hasEmergencyName =
		hasNestedSafety &&
		Object.prototype.hasOwnProperty.call(safetySource, 'full_name') &&
		safetySource.full_name !== undefined;
	const clearEmergencyName = hasNestedSafety && safetySource.clear_emergency_name === true;
	const hasEmergencyPhone =
		hasNestedSafety &&
		Object.prototype.hasOwnProperty.call(safetySource, 'phone') &&
		safetySource.phone !== undefined;
	const clearEmergencyPhone = hasNestedSafety && safetySource.clear_emergency_phone === true;

	let emergencyFullName = '';
	if (hasEmergencyName) {
		if (
			safetySource.full_name !== null &&
			safetySource.full_name !== undefined &&
			typeof safetySource.full_name !== 'string'
		) {
			return { ok: false, error: 'Invalid emergency name.' };
		}
		const rawEmergencyName =
			safetySource.full_name === null || safetySource.full_name === undefined
				? ''
				: safetySource.full_name.trim();
		if (rawEmergencyName.length > MAX_NAME_LENGTH) {
			return { ok: false, error: 'Emergency name is too long.' };
		}
		emergencyFullName = rawEmergencyName.includes('@') ? '' : rawEmergencyName;
	}

	let emergencyPhone = '';
	if (hasEmergencyPhone) {
		if (
			safetySource.phone !== null &&
			safetySource.phone !== undefined &&
			typeof safetySource.phone !== 'string'
		) {
			return { ok: false, error: 'Enter a valid phone number for your Emergency ID card.' };
		}
		const rawEmergencyPhone =
			safetySource.phone === null || safetySource.phone === undefined
				? ''
				: safetySource.phone.trim();
		if (rawEmergencyPhone.length > MAX_PHONE_LENGTH) {
			return { ok: false, error: 'Emergency card phone number is too long.' };
		}
		if (rawEmergencyPhone && !isValidSafetyPhoneInput(rawEmergencyPhone)) {
			return { ok: false, error: 'Enter a valid phone number for your Emergency ID card.' };
		}
		emergencyPhone = rawEmergencyPhone ? normalizeContactPhoneInput(rawEmergencyPhone) : '';
	}

	const hasBloodType =
		Object.prototype.hasOwnProperty.call(safetySource, 'blood_type') &&
		safetySource.blood_type !== undefined;
	const hasAllergies =
		Object.prototype.hasOwnProperty.call(safetySource, 'allergies') &&
		safetySource.allergies !== undefined;
	const hasMedication =
		Object.prototype.hasOwnProperty.call(safetySource, 'medication') &&
		safetySource.medication !== undefined;
	const hasMedicalFields = hasBloodType || hasAllergies || hasMedication;

	let bloodType = '';
	if (hasBloodType) {
		if (
			safetySource.blood_type !== null &&
			safetySource.blood_type !== undefined &&
			typeof safetySource.blood_type !== 'string'
		) {
			return { ok: false, error: 'Select a valid blood type.' };
		}
		const rawBlood =
			safetySource.blood_type === null || safetySource.blood_type === undefined
				? ''
				: safetySource.blood_type.trim();
		if (!ALLOWED_BLOOD_TYPES.has(rawBlood)) {
			return { ok: false, error: 'Select a valid blood type.' };
		}
		bloodType = rawBlood;
	}

	if (
		hasAllergies &&
		safetySource.allergies !== null &&
		safetySource.allergies !== undefined &&
		typeof safetySource.allergies !== 'string'
	) {
		return { ok: false, error: 'Invalid allergies payload.' };
	}
	if (
		hasMedication &&
		safetySource.medication !== null &&
		safetySource.medication !== undefined &&
		typeof safetySource.medication !== 'string'
	) {
		return { ok: false, error: 'Invalid medication payload.' };
	}

	const allergies = hasAllergies ? cleanText(safetySource.allergies, MAX_MEDICAL_TEXT_LENGTH) : '';
	const medication = hasMedication ? formatMedicationList(safetySource.medication) : '';

	const contactsRaw = Array.isArray(safetySource.emergency_contacts)
		? safetySource.emergency_contacts
		: Array.isArray(body.emergency_contacts)
			? body.emergency_contacts
			: null;
	const hasContactsList = Array.isArray(contactsRaw);
	const validatedContacts = [];

	if (hasContactsList) {
		if (contactsRaw.length > MAX_EMERGENCY_CONTACTS) {
			return {
				ok: false,
				error: `You can save up to ${MAX_EMERGENCY_CONTACTS} emergency contacts.`
			};
		}

		for (const rawEntry of contactsRaw) {
			if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
				return { ok: false, error: 'Invalid emergency contact entry.' };
			}
			if (
				(rawEntry.contact_name !== null &&
					rawEntry.contact_name !== undefined &&
					typeof rawEntry.contact_name !== 'string') ||
				(rawEntry.contact_phone !== null &&
					rawEntry.contact_phone !== undefined &&
					typeof rawEntry.contact_phone !== 'string') ||
				(rawEntry.contact_relationship !== null &&
					rawEntry.contact_relationship !== undefined &&
					typeof rawEntry.contact_relationship !== 'string')
			) {
				return { ok: false, error: 'Invalid emergency contact entry.' };
			}
			const rawName =
				rawEntry.contact_name === null || rawEntry.contact_name === undefined
					? ''
					: rawEntry.contact_name.trim();
			const rawPhone =
				rawEntry.contact_phone === null || rawEntry.contact_phone === undefined
					? ''
					: rawEntry.contact_phone.trim();
			const rawRelationship =
				rawEntry.contact_relationship === null || rawEntry.contact_relationship === undefined
					? ''
					: rawEntry.contact_relationship.trim();

			if (!rawName && !rawPhone && !rawRelationship) {
				continue;
			}

			if (!rawName) {
				return { ok: false, error: 'Enter a name for each emergency contact.' };
			}
			if (rawName.length > MAX_NAME_LENGTH) {
				return { ok: false, error: 'Emergency contact name is too long.' };
			}
			if (rawPhone.length > MAX_PHONE_LENGTH) {
				return { ok: false, error: 'Emergency contact phone number is too long.' };
			}
			if (!rawPhone || !isValidSafetyPhoneInput(rawPhone)) {
				return { ok: false, error: 'Enter a valid phone number for each emergency contact.' };
			}
			if (rawRelationship.length > MAX_RELATIONSHIP_LENGTH) {
				return { ok: false, error: 'Emergency contact relationship is too long.' };
			}

			const contactId =
				rawEntry.id !== null && rawEntry.id !== undefined && String(rawEntry.id).trim() !== ''
					? rawEntry.id
					: null;

			validatedContacts.push({
				id: contactId,
				contact_name: rawName,
				contact_phone: normalizeContactPhoneInput(rawPhone),
				contact_relationship: rawRelationship
			});
		}
	}

	return {
		ok: true,
		value: {
			hasEmergencyName,
			clearEmergencyName,
			emergency_full_name: emergencyFullName,
			hasEmergencyPhone,
			clearEmergencyPhone,
			emergency_phone: emergencyPhone,
			hasBloodType,
			hasAllergies,
			hasMedication,
			hasMedicalFields,
			blood_type: bloodType,
			allergies,
			medication,
			hasContactsList,
			emergency_contacts: validatedContacts
		}
	};
}

/**
 * @param {any} supabase
 * @param {string | null | undefined} userId
 * @returns {Promise<{
 *   roadIdProfile: Record<string, any> | null,
 *   emergencyContacts: { id: any, contact_name: string, contact_phone: string, contact_relationship: string }[],
 *   claimedCodes: string[],
 *   linkedCodes: { code: string, created_at: any }[]
 * }>}
 */
export async function loadRiderSafetyState(supabase, userId) {
	if (!supabase || !userId) {
		return {
			roadIdProfile: null,
			emergencyContacts: [],
			claimedCodes: [],
			linkedCodes: []
		};
	}

	const [roadIdResult, contactsResult, codesResult] = await Promise.all([
		supabase
			.from('road_id_profiles')
			.select('user_id,full_name,phone,blood_type,allergies,medication,created_at')
			.eq('user_id', userId)
			.maybeSingle(),
		supabase
			.from('emergency_contacts')
			.select('id,profile_id,contact_name,contact_phone,contact_relationship')
			.eq('profile_id', userId)
			.order('id', { ascending: true }),
		supabase
			.from('qr_codes')
			.select('code,created_at')
			.eq('profile_id', userId)
			.order('code', { ascending: true })
	]);

	if (roadIdResult.error) throw roadIdResult.error;
	if (contactsResult.error) throw contactsResult.error;
	if (codesResult.error) throw codesResult.error;

	const linkedCodes = Array.isArray(codesResult.data)
		? codesResult.data
				.map((row) => ({
					code: cleanText(row?.code, 64),
					created_at: row?.created_at ?? null
				}))
				.filter((row) => Boolean(row.code))
				.sort((a, b) => {
					if (a.created_at && b.created_at && a.created_at !== b.created_at) {
						return String(a.created_at).localeCompare(String(b.created_at));
					}
					return a.code.localeCompare(b.code);
				})
		: [];
	const claimedCodes = linkedCodes.map((row) => row.code);

	return {
		roadIdProfile: roadIdResult.data ?? null,
		emergencyContacts: sortEmergencyContacts(contactsResult.data ?? []),
		claimedCodes,
		linkedCodes
	};
}

export async function upsertOwnProfileRow(
	supabase,
	userId,
	mutablePayload,
	selectColumns = 'id,user_id,full_name,avatar_url,bio,email,phone,emergency_contact_name,emergency_contact_phone,admin,metadata,updated_at,created_at'
) {
	const cleaned = { ...mutablePayload };
	delete cleaned.user_id;
	delete cleaned.id;
	delete cleaned.email;
	delete cleaned.admin;

	let result = await supabase
		.from('profiles')
		.update(cleaned)
		.eq('user_id', userId)
		.select(selectColumns)
		.maybeSingle();

	if (!result.error && !result.data) {
		result = await supabase
			.from('profiles')
			.insert({ user_id: userId, ...cleaned })
			.select(selectColumns)
			.single();
	}

	return result;
}

/**
 * Saves road_id_profiles and emergency_contacts using the authenticated user's
 * RLS-bound Supabase client. Always ensures road_id_profiles exists first so
 * emergency_contacts RLS policies pass even when zero bracelets are claimed.
 * @param {any} supabase
 * @param {string} userId
 * @param {{
 *   fullName?: any,
 *   phone?: any,
 *   safety?: any,
 *   existingRoadId?: Record<string, any> | null,
 *   existingContacts?: Record<string, any>[],
 *   allowBlankIdentity?: boolean
 * }} [options]
 */
export async function saveUnifiedRiderSafety(
	supabase,
	userId,
	{ safety, existingRoadId = undefined, existingContacts = undefined } = {}
) {
	let currentRoadId = existingRoadId;
	let currentContacts = existingContacts;

	const hasSafetyObject = Boolean(safety) && typeof safety === 'object' && !Array.isArray(safety);
	const hasContactsList =
		typeof safety?.hasContactsList === 'boolean'
			? safety.hasContactsList
			: hasSafetyObject && Array.isArray(safety.emergency_contacts);

	if (currentRoadId === undefined || (hasContactsList && currentContacts === undefined)) {
		const loaded = await loadRiderSafetyState(supabase, userId);
		if (currentRoadId === undefined) currentRoadId = loaded.roadIdProfile;
		if (currentContacts === undefined) currentContacts = loaded.emergencyContacts;
	}

	const hasEmergencyName =
		typeof safety?.hasEmergencyName === 'boolean'
			? safety.hasEmergencyName
			: hasSafetyObject &&
				Object.prototype.hasOwnProperty.call(safety, 'full_name') &&
				safety.full_name !== undefined;
	const rawEmergencyName =
		hasSafetyObject && Object.prototype.hasOwnProperty.call(safety, 'emergency_full_name')
			? safety.emergency_full_name
			: safety?.full_name;

	const hasEmergencyPhone =
		typeof safety?.hasEmergencyPhone === 'boolean'
			? safety.hasEmergencyPhone
			: hasSafetyObject &&
				Object.prototype.hasOwnProperty.call(safety, 'phone') &&
				safety.phone !== undefined;
	const rawEmergencyPhone =
		hasSafetyObject && Object.prototype.hasOwnProperty.call(safety, 'emergency_phone')
			? safety.emergency_phone
			: safety?.phone;

	const hasBloodType =
		typeof safety?.hasBloodType === 'boolean'
			? safety.hasBloodType
			: Boolean(safety?.hasMedicalFields) ||
				(hasSafetyObject &&
					Object.prototype.hasOwnProperty.call(safety, 'blood_type') &&
					safety.blood_type !== undefined);
	const hasAllergies =
		typeof safety?.hasAllergies === 'boolean'
			? safety.hasAllergies
			: Boolean(safety?.hasMedicalFields) ||
				(hasSafetyObject &&
					Object.prototype.hasOwnProperty.call(safety, 'allergies') &&
					safety.allergies !== undefined);
	const hasMedication =
		typeof safety?.hasMedication === 'boolean'
			? safety.hasMedication
			: Boolean(safety?.hasMedicalFields) ||
				(hasSafetyObject &&
					Object.prototype.hasOwnProperty.call(safety, 'medication') &&
					safety.medication !== undefined);

	/** @type {Record<string, any>} */
	const roadIdColumns = {};
	if (hasEmergencyName) {
		roadIdColumns.full_name = sanitizePublicRiderName(rawEmergencyName, MAX_NAME_LENGTH);
	}
	if (hasEmergencyPhone) {
		roadIdColumns.phone = normalizeContactPhoneInput(rawEmergencyPhone);
	}
	if (hasBloodType) {
		roadIdColumns.blood_type = cleanText(safety.blood_type, MAX_BLOOD_TYPE_LENGTH);
	}
	if (hasAllergies) {
		roadIdColumns.allergies = cleanText(safety.allergies, MAX_MEDICAL_TEXT_LENGTH);
	}
	if (hasMedication) {
		roadIdColumns.medication = formatMedicationList(safety.medication);
	}

	const hasRoadIdColumnUpdates = Object.keys(roadIdColumns).length > 0;
	const needsParentRoadIdRow =
		!currentRoadId &&
		hasContactsList &&
		Array.isArray(safety?.emergency_contacts) &&
		safety.emergency_contacts.length > 0;

	let savedRoadId = currentRoadId ?? null;
	if (hasRoadIdColumnUpdates) {
		const roadIdResult = await supabase
			.from('road_id_profiles')
			.upsert({ user_id: userId, ...roadIdColumns }, { onConflict: 'user_id' })
			.select('user_id,full_name,phone,blood_type,allergies,medication')
			.single();
		if (roadIdResult.error) throw roadIdResult.error;
		savedRoadId = roadIdResult.data;
	} else if (needsParentRoadIdRow) {
		const initResult = await supabase
			.from('road_id_profiles')
			.upsert({ user_id: userId }, { onConflict: 'user_id', ignoreDuplicates: true })
			.select('user_id,full_name,phone,blood_type,allergies,medication')
			.single();
		if (initResult.error) {
			if (initResult.error.code === 'PGRST116') {
				const existingRes = await supabase
					.from('road_id_profiles')
					.select('user_id,full_name,phone,blood_type,allergies,medication')
					.eq('user_id', userId)
					.maybeSingle();
				if (existingRes.error) throw existingRes.error;
				savedRoadId = existingRes.data ?? null;
			} else {
				throw initResult.error;
			}
		} else {
			savedRoadId = initResult.data;
		}
	}

	let savedContacts = sortEmergencyContacts(currentContacts ?? []);
	if (hasContactsList) {
		const ownedById = new Map(
			(currentContacts ?? [])
				.filter((row) => row?.id !== null && row?.id !== undefined)
				.map((row) => [String(row.id), row])
		);

		const retainedIds = new Set();
		for (const item of safety.emergency_contacts) {
			if (item.id !== null && item.id !== undefined && ownedById.has(String(item.id))) {
				retainedIds.add(String(item.id));
			}
		}

		const idsToDelete = [...ownedById.keys()].filter((idKey) => !retainedIds.has(idKey));
		for (const idKey of idsToDelete) {
			const target = ownedById.get(idKey);
			if (!target) continue;
			const deleteRes = await supabase
				.from('emergency_contacts')
				.delete()
				.eq('id', target.id)
				.eq('profile_id', userId);
			if (deleteRes.error) throw deleteRes.error;
		}

		const finalContacts = [];
		for (const item of safety.emergency_contacts) {
			const idKey = item.id !== null && item.id !== undefined ? String(item.id) : null;
			const contactFields = {
				contact_name: item.contact_name,
				contact_phone: item.contact_phone,
				contact_relationship: item.contact_relationship
			};
			const target = idKey ? ownedById.get(idKey) : undefined;
			if (idKey && target) {
				const updateRes = await supabase
					.from('emergency_contacts')
					.update(contactFields)
					.eq('id', target.id)
					.eq('profile_id', userId)
					.select('id,profile_id,contact_name,contact_phone,contact_relationship')
					.single();
				if (updateRes.error) throw updateRes.error;
				finalContacts.push(updateRes.data);
			} else {
				const insertRes = await supabase
					.from('emergency_contacts')
					.insert({
						profile_id: userId,
						...contactFields
					})
					.select('id,profile_id,contact_name,contact_phone,contact_relationship')
					.single();
				if (insertRes.error) throw insertRes.error;
				finalContacts.push(insertRes.data);
			}
		}
		savedContacts = sortEmergencyContacts(finalContacts);
	}

	return {
		roadIdProfile: savedRoadId,
		emergencyContacts: savedContacts
	};
}

/**
 * Syncs rider name, phone, and primary emergency contact from volunteer signup
 * back to public.profiles, public.road_id_profiles, and public.emergency_contacts
 * without overwriting medical fields or secondary emergency contacts.
 * @param {any} supabase
 * @param {string} userId
 * @param {{
 *   fullName?: any,
 *   phone?: any,
 *   emergencyContactName?: any,
 *   emergencyContactPhone?: any
 * }} [options]
 */
export async function syncVolunteerContactToProfile(
	supabase,
	userId,
	{ fullName, phone, emergencyContactName, emergencyContactPhone } = {}
) {
	const [profileRes, safetyState] = await Promise.all([
		supabase
			.from('profiles')
			.select(
				'id,user_id,full_name,avatar_url,bio,email,phone,emergency_contact_name,emergency_contact_phone,admin,metadata,updated_at,created_at'
			)
			.eq('user_id', userId)
			.maybeSingle(),
		loadRiderSafetyState(supabase, userId)
	]);
	if (profileRes.error) throw profileRes.error;

	const currentProfile = profileRes.data ?? null;
	const currentRoadId = safetyState.roadIdProfile;
	const currentContacts = safetyState.emergencyContacts;

	const nextFullName =
		fullName !== undefined
			? cleanText(fullName, MAX_NAME_LENGTH) ||
				cleanText(currentProfile?.full_name, MAX_NAME_LENGTH)
			: cleanText(currentProfile?.full_name, MAX_NAME_LENGTH);

	const rawPhone = phone !== undefined ? cleanText(phone, MAX_PHONE_LENGTH) : null;
	const normalizedPhone =
		rawPhone !== null
			? rawPhone
				? normalizeContactPhoneInput(rawPhone)
				: cleanText(currentProfile?.phone, MAX_PHONE_LENGTH)
			: cleanText(currentProfile?.phone, MAX_PHONE_LENGTH);

	const nextEmergencyName =
		emergencyContactName !== undefined
			? cleanText(emergencyContactName, MAX_NAME_LENGTH)
			: cleanText(currentProfile?.emergency_contact_name, MAX_NAME_LENGTH);

	const rawEmergencyPhone =
		emergencyContactPhone !== undefined ? cleanText(emergencyContactPhone, MAX_PHONE_LENGTH) : null;
	const nextEmergencyPhone =
		rawEmergencyPhone !== null
			? rawEmergencyPhone
				? normalizeContactPhoneInput(rawEmergencyPhone)
				: ''
			: cleanText(currentProfile?.emergency_contact_phone, MAX_PHONE_LENGTH);

	/** @type {Record<string, any>} */
	const profileUpdates = {};
	if (nextFullName !== (currentProfile?.full_name ?? '')) {
		profileUpdates.full_name = nextFullName || null;
	}
	if (normalizedPhone !== (currentProfile?.phone ?? '')) {
		profileUpdates.phone = normalizedPhone || null;
	}
	if (emergencyContactName !== undefined) {
		profileUpdates.emergency_contact_name = nextEmergencyName || null;
	}
	if (emergencyContactPhone !== undefined) {
		profileUpdates.emergency_contact_phone = nextEmergencyPhone || null;
	}

	let updatedProfile = currentProfile;
	if (!currentProfile || Object.keys(profileUpdates).length > 0) {
		const upserted = await upsertOwnProfileRow(
			supabase,
			userId,
			currentProfile
				? profileUpdates
				: {
						full_name: nextFullName || null,
						phone: normalizedPhone || null,
						emergency_contact_name:
							emergencyContactName !== undefined ? nextEmergencyName || null : null,
						emergency_contact_phone:
							emergencyContactPhone !== undefined ? nextEmergencyPhone || null : null
					}
		);
		if (upserted.error) throw upserted.error;
		updatedProfile = upserted.data;
	}

	const safeEmergencyContactPhone = isValidSafetyPhoneInput(nextEmergencyPhone)
		? normalizeContactPhoneInput(nextEmergencyPhone)
		: '';
	const safeSyncedPhone = isValidSafetyPhoneInput(normalizedPhone)
		? normalizeContactPhoneInput(normalizedPhone)
		: '';
	const safeRoadIdPhone = safeSyncedPhone || cleanText(currentRoadId?.phone, MAX_PHONE_LENGTH);
	const hasEmergencyData = Boolean(nextEmergencyName && safeEmergencyContactPhone);
	const shouldEnsureRoadId =
		Boolean(currentRoadId) || hasEmergencyData || Boolean(nextFullName) || Boolean(safeRoadIdPhone);

	let updatedRoadId = currentRoadId;
	if (shouldEnsureRoadId) {
		const preservedRoadName = currentRoadId
			? typeof currentRoadId.full_name === 'string'
				? sanitizePublicRiderName(currentRoadId.full_name, MAX_NAME_LENGTH)
				: sanitizePublicRiderName(nextFullName, MAX_NAME_LENGTH)
			: sanitizePublicRiderName(nextFullName, MAX_NAME_LENGTH);
		const preservedRoadPhone = currentRoadId
			? typeof currentRoadId.phone === 'string'
				? cleanText(currentRoadId.phone, MAX_PHONE_LENGTH)
				: safeSyncedPhone
			: safeSyncedPhone;
		const roadIdRes = await supabase
			.from('road_id_profiles')
			.upsert(
				{
					user_id: userId,
					full_name: preservedRoadName,
					phone: preservedRoadPhone,
					blood_type: cleanText(currentRoadId?.blood_type, MAX_BLOOD_TYPE_LENGTH),
					allergies: cleanText(currentRoadId?.allergies, MAX_MEDICAL_TEXT_LENGTH),
					medication: formatMedicationList(currentRoadId?.medication)
				},
				{ onConflict: 'user_id' }
			)
			.select('user_id,full_name,phone,blood_type,allergies,medication')
			.single();
		if (roadIdRes.error) throw roadIdRes.error;
		updatedRoadId = roadIdRes.data;
	}

	let updatedContacts = currentContacts;
	if (hasEmergencyData) {
		if (currentContacts.length > 0 && currentContacts[0]?.id !== null) {
			const primary = currentContacts[0];
			if (
				primary.contact_name !== nextEmergencyName ||
				primary.contact_phone !== safeEmergencyContactPhone
			) {
				const contactUpdate = await supabase
					.from('emergency_contacts')
					.update({
						contact_name: nextEmergencyName,
						contact_phone: safeEmergencyContactPhone,
						contact_relationship: primary.contact_relationship || 'Emergency contact'
					})
					.eq('id', primary.id)
					.eq('profile_id', userId)
					.select('id,profile_id,contact_name,contact_phone,contact_relationship')
					.single();
				if (contactUpdate.error) throw contactUpdate.error;
				updatedContacts = [contactUpdate.data, ...currentContacts.slice(1)];
			}
		} else if (currentContacts.length === 0) {
			const contactInsert = await supabase
				.from('emergency_contacts')
				.insert({
					profile_id: userId,
					contact_name: nextEmergencyName,
					contact_phone: safeEmergencyContactPhone,
					contact_relationship: 'Emergency contact'
				})
				.select('id,profile_id,contact_name,contact_phone,contact_relationship')
				.single();
			if (contactInsert.error) throw contactInsert.error;
			updatedContacts = [contactInsert.data];
		}
	}

	return {
		profile: updatedProfile,
		roadIdProfile: updatedRoadId,
		emergencyContacts: updatedContacts
	};
}

/**
 * Reconciles profiles, road_id_profiles, and emergency_contacts under RLS
 * during or after a bracelet claim without overwriting non-empty medical records,
 * custom responder overrides, or concurrent clears.
 * @param {any} userSupabase
 * @param {string} userId
 * @param {{
 *   checkWriteErrors?: boolean
 * }} [options]
 * @returns {Promise<
 *   | {
 *       ok: true,
 *       reconciled: ReturnType<typeof reconcileRiderSafetyData>
 *     }
 *   | {
 *       ok: false,
 *       status: 500,
 *       reason: 'profile_error' | 'road_id_upsert_error' | 'contact_seed_error',
 *       error: string
 *     }
 * >}
 */
async function reconcileClaimSafetyProfile(
	userSupabase,
	userId,
	{ checkWriteErrors = false } = {}
) {
	const [profileRes, safetyState] = await Promise.all([
		userSupabase
			.from('profiles')
			.select('id,user_id,full_name,phone,emergency_contact_name,emergency_contact_phone')
			.eq('user_id', userId)
			.maybeSingle(),
		loadRiderSafetyState(userSupabase, userId)
	]);
	if (profileRes.error) {
		return { ok: false, status: 500, reason: 'profile_error', error: 'Unable to load profile.' };
	}

	const profileRow = profileRes.data ?? null;
	const roadIdRow = safetyState.roadIdProfile;
	const contacts = safetyState.emergencyContacts;
	const reconciled = reconcileRiderSafetyData({
		profileRow,
		roadIdRow,
		emergencyContacts: contacts
	});

	const safeReconciledPhone = isValidSafetyPhoneInput(reconciled.phone)
		? normalizeContactPhoneInput(reconciled.phone)
		: '';

	if (roadIdRow === null) {
		// Insert initial road_id_profiles row with ON CONFLICT DO NOTHING so a concurrent
		// clear or custom override inserted after our read is never overwritten.
		const roadIdQuery = userSupabase.from('road_id_profiles').upsert(
			{
				user_id: userId,
				full_name: reconciled.full_name || null,
				phone: safeReconciledPhone || null,
				blood_type: reconciled.blood_type,
				allergies: reconciled.allergies,
				medication: reconciled.medication
			},
			{ onConflict: 'user_id', ignoreDuplicates: true }
		);
		const roadIdUpsert = checkWriteErrors
			? await roadIdQuery.select('user_id').single()
			: await roadIdQuery;

		if (checkWriteErrors && roadIdUpsert?.error && roadIdUpsert.error.code !== 'PGRST116') {
			return {
				ok: false,
				status: 500,
				reason: 'road_id_upsert_error',
				error: 'Unable to prepare safety profile.'
			};
		}
	} else {
		// Atomically populate only unset (NULL) or email-valued fields using compare-and-swap
		// predicates so concurrent clears ("") or custom edits are never overwritten.
		const roadNameUnset = roadIdRow.full_name === null || roadIdRow.full_name === undefined;
		const hasEmailRoadName =
			typeof roadIdRow.full_name === 'string' && roadIdRow.full_name.includes('@');
		const roadPhoneUnset = roadIdRow.phone === null || roadIdRow.phone === undefined;
		const needsMedicationNormalization =
			typeof roadIdRow.medication === 'string' && roadIdRow.medication !== reconciled.medication;

		if (roadNameUnset && reconciled.full_name) {
			const nameRes = await userSupabase
				.from('road_id_profiles')
				.update({ full_name: reconciled.full_name })
				.eq('user_id', userId)
				.is('full_name', null);
			if (checkWriteErrors && nameRes?.error) {
				return {
					ok: false,
					status: 500,
					reason: 'road_id_upsert_error',
					error: 'Unable to prepare safety profile.'
				};
			}
		} else if (hasEmailRoadName) {
			const scrubRes = await userSupabase
				.from('road_id_profiles')
				.update({ full_name: reconciled.full_name })
				.eq('user_id', userId)
				.eq('full_name', roadIdRow.full_name);
			if (checkWriteErrors && scrubRes?.error) {
				return {
					ok: false,
					status: 500,
					reason: 'road_id_upsert_error',
					error: 'Unable to prepare safety profile.'
				};
			}
		}

		if (roadPhoneUnset && safeReconciledPhone) {
			const phoneRes = await userSupabase
				.from('road_id_profiles')
				.update({ phone: safeReconciledPhone })
				.eq('user_id', userId)
				.is('phone', null);
			if (checkWriteErrors && phoneRes?.error) {
				return {
					ok: false,
					status: 500,
					reason: 'road_id_upsert_error',
					error: 'Unable to prepare safety profile.'
				};
			}
		}

		if (needsMedicationNormalization) {
			const medRes = await userSupabase
				.from('road_id_profiles')
				.update({ medication: reconciled.medication })
				.eq('user_id', userId)
				.eq('medication', roadIdRow.medication);
			if (checkWriteErrors && medRes?.error) {
				return {
					ok: false,
					status: 500,
					reason: 'road_id_upsert_error',
					error: 'Unable to prepare safety profile.'
				};
			}
		}
	}

	// Seed emergency_contacts from profiles if none exist in emergency_contacts yet
	if (
		contacts.length === 0 &&
		reconciled.primary_emergency_contact?.contact_name &&
		reconciled.primary_emergency_contact?.contact_phone &&
		isValidSafetyPhoneInput(reconciled.primary_emergency_contact.contact_phone)
	) {
		const seedContact = await userSupabase.from('emergency_contacts').insert({
			profile_id: userId,
			contact_name: reconciled.primary_emergency_contact.contact_name,
			contact_phone: normalizeContactPhoneInput(reconciled.primary_emergency_contact.contact_phone),
			contact_relationship:
				reconciled.primary_emergency_contact.contact_relationship || 'Emergency contact'
		});
		if (checkWriteErrors && seedContact?.error) {
			return {
				ok: false,
				status: 500,
				reason: 'contact_seed_error',
				error: 'Unable to sync emergency contact.'
			};
		}
	}

	// Backfill blank or email-derived profiles fields from existing road_id_profiles / emergency_contacts
	/** @type {Record<string, any>} */
	const profileBackfill = {};
	if (!sanitizePublicRiderName(profileRow?.full_name, MAX_NAME_LENGTH) && reconciled.full_name) {
		profileBackfill.full_name = reconciled.full_name;
	}
	if (!cleanText(profileRow?.phone, MAX_PHONE_LENGTH) && safeReconciledPhone) {
		profileBackfill.phone = safeReconciledPhone;
	}
	if (
		!cleanText(profileRow?.emergency_contact_name, MAX_NAME_LENGTH) &&
		reconciled.primary_emergency_contact?.contact_name
	) {
		profileBackfill.emergency_contact_name = reconciled.primary_emergency_contact.contact_name;
	}
	if (
		!cleanText(profileRow?.emergency_contact_phone, MAX_PHONE_LENGTH) &&
		reconciled.primary_emergency_contact?.contact_phone &&
		isValidSafetyPhoneInput(reconciled.primary_emergency_contact.contact_phone)
	) {
		profileBackfill.emergency_contact_phone = normalizeContactPhoneInput(
			reconciled.primary_emergency_contact.contact_phone
		);
	}
	if (Object.keys(profileBackfill).length > 0) {
		await upsertOwnProfileRow(userSupabase, userId, profileBackfill, 'id,user_id');
	}

	return { ok: true, reconciled };
}

/**
 * Atomically claims an unclaimed QR code on public.qr_codes via claim_road_id_code
 * (preserving custom and intentional blank responder overrides inside PostgreSQL)
 * and reconciles emergency contacts and blank account profile fields under RLS.
 */
export async function claimBraceletForUser({
	serviceSupabase,
	userSupabase,
	userId,
	code,
	seedFullName = null,
	seedPhone = null
}) {
	if (!isValidRoadIdCode(code)) {
		return { ok: false, status: 400, reason: 'invalid_code', error: 'Invalid bracelet code.' };
	}
	if (!serviceSupabase || !userSupabase || !userId) {
		return {
			ok: false,
			status: 503,
			reason: 'unavailable',
			error: 'Bracelet claim service is unavailable.'
		};
	}

	if (isDigitalRoadIdCode(code)) {
		let qrLookup = await serviceSupabase
			.from('qr_codes')
			.select('code,profile_id')
			.eq('code', code)
			.maybeSingle();
		if (!qrLookup.error && !qrLookup.data && code !== code.toLowerCase()) {
			qrLookup = await serviceSupabase
				.from('qr_codes')
				.select('code,profile_id')
				.eq('code', code.toLowerCase())
				.maybeSingle();
		}
		if (qrLookup.error) {
			return {
				ok: false,
				status: 500,
				reason: 'lookup_error',
				error: 'Unable to verify bracelet.'
			};
		}
		if (!qrLookup.data || qrLookup.data.profile_id !== userId) {
			return { ok: false, status: 404, reason: 'not_found', error: 'Bracelet code not found.' };
		}
		const safetySync = await reconcileClaimSafetyProfile(userSupabase, userId, {
			checkWriteErrors: true
		});
		if (!safetySync.ok) {
			return safetySync;
		}
		return { ok: true, code: qrLookup.data.code || code, alreadyOwned: true };
	}

	if (typeof serviceSupabase.rpc === 'function') {
		const cleanedSeedPhone = cleanText(seedPhone, MAX_PHONE_LENGTH);
		const safeSeedPhone = isValidSafetyPhoneInput(cleanedSeedPhone)
			? normalizeContactPhoneInput(cleanedSeedPhone)
			: null;
		const rpcRes = await serviceSupabase.rpc('claim_road_id_code', {
			target_code: code,
			claimant_user_id: userId,
			seed_full_name: sanitizePublicRiderName(seedFullName, MAX_NAME_LENGTH) || null,
			seed_phone: safeSeedPhone
		});
		if (!rpcRes.error) {
			const row = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
			const outcome = row?.status || '';
			if (outcome === 'claimed' || outcome === 'already_owned') {
				try {
					await reconcileClaimSafetyProfile(userSupabase, userId, {
						checkWriteErrors: false
					});
				} catch (err) {
					console.warn('Unable to reconcile rider safety data after bracelet claim:', err);
				}
				return {
					ok: true,
					code: row?.code || code,
					alreadyOwned: outcome === 'already_owned'
				};
			}
			if (outcome === 'conflict') {
				return {
					ok: false,
					status: 409,
					reason: 'already_claimed',
					error: 'This bracelet has already been claimed.'
				};
			}
			if (outcome === 'not_found') {
				return { ok: false, status: 404, reason: 'not_found', error: 'Bracelet code not found.' };
			}
			if (outcome === 'invalid') {
				return { ok: false, status: 400, reason: 'invalid_code', error: 'Invalid bracelet code.' };
			}
			return {
				ok: false,
				status: 500,
				reason: 'claim_error',
				error: 'Unable to claim bracelet.'
			};
		}
		const missingRpcFn = rpcRes.error?.code === 'PGRST202' || rpcRes.error?.code === '42883';
		if (!missingRpcFn) {
			return {
				ok: false,
				status: 500,
				reason: 'claim_error',
				error: 'Unable to claim bracelet.'
			};
		}
	}

	const qrLookup = await serviceSupabase
		.from('qr_codes')
		.select('code,profile_id')
		.eq('code', code)
		.maybeSingle();

	if (qrLookup.error) {
		return { ok: false, status: 500, reason: 'lookup_error', error: 'Unable to verify bracelet.' };
	}
	if (!qrLookup.data) {
		return { ok: false, status: 404, reason: 'not_found', error: 'Bracelet code not found.' };
	}
	if (qrLookup.data.profile_id && qrLookup.data.profile_id !== userId) {
		return {
			ok: false,
			status: 409,
			reason: 'already_claimed',
			error: 'This bracelet has already been claimed.'
		};
	}

	const safetySync = await reconcileClaimSafetyProfile(userSupabase, userId, {
		checkWriteErrors: true
	});
	if (!safetySync.ok) {
		return safetySync;
	}

	if (qrLookup.data.profile_id === userId) {
		return { ok: true, code: qrLookup.data.code || code, alreadyOwned: true };
	}

	const claimRes = await serviceSupabase
		.from('qr_codes')
		.update({ profile_id: userId })
		.eq('code', code)
		.is('profile_id', null)
		.select('code,profile_id')
		.maybeSingle();

	if (claimRes.error) {
		return { ok: false, status: 500, reason: 'claim_error', error: 'Unable to claim bracelet.' };
	}

	if (!claimRes.data) {
		const recheck = await serviceSupabase
			.from('qr_codes')
			.select('code,profile_id')
			.eq('code', code)
			.maybeSingle();
		if (recheck.data?.profile_id === userId) {
			return { ok: true, code, alreadyOwned: true };
		}
		return {
			ok: false,
			status: 409,
			reason: 'already_claimed',
			error: 'This bracelet has already been claimed.'
		};
	}

	return { ok: true, code, alreadyOwned: false };
}

/**
 * Reconciles profiles, road_id_profiles, and emergency_contacts under RLS after
 * an atomic RPC bracelet claim so existing profile/medical fields stay synced.
 */
export async function reconcileAfterBraceletClaim(userSupabase, userId) {
	if (!userSupabase || !userId) return;
	await reconcileClaimSafetyProfile(userSupabase, userId, {
		checkWriteErrors: false
	});
}
