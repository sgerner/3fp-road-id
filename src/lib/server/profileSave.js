import { searchGeocode } from '#lib/server/geocoding';
import {
	loadRiderSafetyState,
	reconcileRiderSafetyData,
	saveUnifiedRiderSafety,
	upsertOwnProfileRow,
	validateSafetyPayload
} from '#lib/server/roadIdProfile';
import {
	executeSmsPreferencesMutation,
	shouldProcessUnifiedSmsPayload,
	smsPreferenceShape,
	validateSmsPreferencesMutation
} from '#lib/server/smsPreferences';
import { normalizeE164PhoneNumber } from '#lib/utils/phone';

export const MAX_FULL_NAME_LENGTH = 120;
export const MAX_BIO_LENGTH = 600;
export const MAX_LOCATION_LENGTH = 120;
export const MAX_INTERESTS = 12;
export const MAX_INTEREST_LENGTH = 40;
const ALLOWED_FOCUS = new Set(['groups', 'rides', 'volunteer']);

export const PROFILE_SELECT_COLUMNS =
	'id,user_id,full_name,avatar_url,bio,email,phone,emergency_contact_name,emergency_contact_phone,admin,metadata,updated_at,created_at';

export function safeProfileText(value, maxLength) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

export function safeProfileUrl(value) {
	const candidate = safeProfileText(value, 2000);
	if (!candidate) return '';
	return /^https?:\/\//i.test(candidate) ? candidate : '';
}

export function normalizeProfileStringArray(
	values,
	limit = MAX_INTERESTS,
	itemMaxLength = MAX_INTEREST_LENGTH
) {
	if (!Array.isArray(values)) return [];
	const next = [];
	for (const value of values) {
		const cleaned = safeProfileText(value, itemMaxLength);
		if (!cleaned) continue;
		if (next.some((item) => item.toLowerCase() === cleaned.toLowerCase())) continue;
		next.push(cleaned);
		if (next.length >= limit) break;
	}
	return next;
}

export function normalizeProfileFocus(values) {
	const normalized = normalizeProfileStringArray(values, 3, 20)
		.map((value) => value.toLowerCase())
		.filter((value) => ALLOWED_FOCUS.has(value));
	return Array.from(new Set(normalized));
}

export function normalizeMetadataObject(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
	return value;
}

export function normalizeHomeLocation(value) {
	const source = normalizeMetadataObject(value);
	const latitude = Number(source.latitude);
	const longitude = Number(source.longitude);
	return {
		label: safeProfileText(source.label, MAX_LOCATION_LENGTH),
		latitude: Number.isFinite(latitude) ? latitude : null,
		longitude: Number.isFinite(longitude) ? longitude : null
	};
}

export function extractRecommendationContext(metadata) {
	const contextRaw = normalizeMetadataObject(metadata?.recommendation_context);
	return {
		location: safeProfileText(contextRaw.location, MAX_LOCATION_LENGTH),
		home_location: normalizeHomeLocation(contextRaw.home_location),
		interests: normalizeProfileStringArray(contextRaw.interests),
		recommendation_focus: normalizeProfileFocus(contextRaw.recommendation_focus)
	};
}

/**
 * @param {Record<string, any> | null | undefined} profileRow
 * @param {Record<string, any> | null} [reconciled]
 */
export function normalizeProfileShape(profileRow, reconciled = null) {
	if (!profileRow && !reconciled) return null;
	return {
		id: profileRow?.id ?? null,
		user_id: profileRow?.user_id ?? null,
		full_name: (reconciled?.full_name || profileRow?.full_name) ?? null,
		avatar_url: profileRow?.avatar_url ?? null,
		bio: profileRow?.bio ?? null,
		email: profileRow?.email ?? null,
		phone: (reconciled?.phone || profileRow?.phone) ?? null,
		emergency_contact_name:
			(reconciled?.primary_emergency_contact?.contact_name || profileRow?.emergency_contact_name) ??
			null,
		emergency_contact_phone:
			(reconciled?.primary_emergency_contact?.contact_phone ||
				profileRow?.emergency_contact_phone) ??
			null,
		admin: profileRow?.admin === true,
		metadata: normalizeMetadataObject(profileRow?.metadata),
		updated_at: profileRow?.updated_at ?? null,
		created_at: profileRow?.created_at ?? null
	};
}

/**
 * Validates profile, safety/contact drafts, and optional SMS preferences BEFORE
 * committing any changes across `sms_subscriptions`, `road_id_profiles`,
 * `emergency_contacts`, and `profiles`.
 * @param {{
 *   supabase: any,
 *   smsServiceClient?: any,
 *   userId: string,
 *   body: any,
 *   fetchImpl?: typeof fetch,
 *   geocodeFn?: typeof searchGeocode
 * }} params
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | {
 *       ok: true,
 *       status: number,
 *       profile: Record<string, any> | null,
 *       context: Record<string, any>,
 *       roadIdProfile: Record<string, any> | null,
 *       safetyProfile: { blood_type: any, allergies: any, medication: any },
 *       emergencyContacts: Array<Record<string, any>>,
 *       claimedCodes: string[],
 *       linkedCodes: Array<Record<string, any>>,
 *       smsPreferences?: Record<string, any>,
 *       hasSmsSubscription?: boolean
 *     }
 * >}
 */
export async function saveUnifiedProfileWorkspace({
	supabase,
	smsServiceClient = null,
	userId,
	body,
	fetchImpl = fetch,
	geocodeFn = searchGeocode
}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, status: 400, error: 'Invalid JSON payload.' };
	}

	const fullName = safeProfileText(body?.full_name ?? body?.fullName, MAX_FULL_NAME_LENGTH);
	const bio = safeProfileText(body?.bio, MAX_BIO_LENGTH);
	const avatarUrl = safeProfileUrl(body?.avatar_url ?? body?.avatarUrl);
	const location = safeProfileText(body?.location ?? body?.homeLocation, MAX_LOCATION_LENGTH);
	const interests = normalizeProfileStringArray(body?.interests);
	const recommendationFocus = normalizeProfileFocus(
		body?.recommendation_focus ?? body?.recommendationFocus
	);
	const hasPhoneInput = Object.prototype.hasOwnProperty.call(body, 'phone');
	const rawPhoneInput = hasPhoneInput ? safeProfileText(body.phone, 64) : '';
	const phone = hasPhoneInput && rawPhoneInput ? normalizeE164PhoneNumber(rawPhoneInput) : null;
	if (hasPhoneInput && rawPhoneInput && !phone) {
		return { ok: false, status: 400, error: 'Enter a valid phone number.' };
	}

	const validatedSafety = validateSafetyPayload(body);
	if (!validatedSafety.ok) {
		return { ok: false, status: 400, error: validatedSafety.error };
	}

	const hasSmsObject =
		Boolean(body?.sms) && typeof body.sms === 'object' && !Array.isArray(body.sms);

	let existingResult;
	let safetyState;
	/** @type {{ data: Record<string, any> | null, error: { message?: string } | null }} */
	let existingSmsResult = { data: null, error: null };
	try {
		[existingResult, safetyState, existingSmsResult] = await Promise.all([
			supabase
				.from('profiles')
				.select('id,email,phone,emergency_contact_name,emergency_contact_phone,metadata')
				.eq('user_id', userId)
				.maybeSingle(),
			loadRiderSafetyState(supabase, userId),
			hasSmsObject
				? supabase.from('sms_subscriptions').select('*').eq('user_id', userId).maybeSingle()
				: Promise.resolve({ data: null, error: null })
		]);
	} catch (err) {
		return { ok: false, status: 500, error: err?.message || 'Unable to read existing profile.' };
	}

	if (existingResult.error) {
		return {
			ok: false,
			status: 500,
			error: existingResult.error.message || 'Unable to read existing profile.'
		};
	}
	if (existingSmsResult?.error) {
		return {
			ok: false,
			status: 500,
			error: existingSmsResult.error.message || 'Unable to load SMS preferences.'
		};
	}

	const existingSms = existingSmsResult?.data ?? null;
	const effectivePhone = hasPhoneInput
		? phone || ''
		: (existingResult.data?.phone ?? safetyState.roadIdProfile?.phone ?? '');

	const shouldProcessSms =
		hasSmsObject &&
		shouldProcessUnifiedSmsPayload({
			smsBody: body.sms,
			existingSubscription: existingSms
		});

	/** @type {Record<string, any> | null} */
	let smsMutationPlan = null;
	if (shouldProcessSms) {
		const useSeparateSmsPhone = Boolean(body.sms.use_separate_phone ?? body.sms.useSeparatePhone);
		const smsValidationBody = {
			...body.sms,
			phone: useSeparateSmsPhone ? (body.sms.phone ?? '') : effectivePhone,
			preserve_profile_phone: true,
			source: body.sms.source || 'profile'
		};
		try {
			const smsValidation = await validateSmsPreferencesMutation({
				body: smsValidationBody,
				profilePhone: effectivePhone,
				existingSubscription: existingSms,
				serviceSupabase: smsServiceClient,
				userId,
				requireConsentForNewCategories: true
			});
			if (!smsValidation.ok) {
				return {
					ok: false,
					status: smsValidation.status,
					error: smsValidation.error
				};
			}
			smsMutationPlan = smsValidation.plan;
		} catch (err) {
			if (err?.code === '23505') {
				return {
					ok: false,
					status: 409,
					error: 'That mobile number is already associated with another account.'
				};
			}
			return {
				ok: false,
				status: 500,
				error: 'Unable to validate SMS preferences.'
			};
		}
	}

	// All validations succeeded. If SMS preferences need updating, apply SMS first with
	// preserveProfilePhone=true so any concurrent 23505 unique conflict aborts BEFORE
	// profile, medical, or contact tables are modified.
	let savedSmsResult = null;
	if (smsMutationPlan) {
		try {
			savedSmsResult = await executeSmsPreferencesMutation({
				plan: smsMutationPlan,
				serviceSupabase: smsServiceClient
			});
		} catch (err) {
			if (err?.code === '23505') {
				return {
					ok: false,
					status: 409,
					error: 'That mobile number is already associated with another account.'
				};
			}
			return {
				ok: false,
				status: 500,
				error: 'Unable to save SMS preferences.'
			};
		}
	}

	const existingMetadata = normalizeMetadataObject(existingResult.data?.metadata);
	const geocoded = location
		? await geocodeFn(location, { limit: 1, fetchImpl }).catch(() => [])
		: [];
	const match = geocoded[0] ?? null;
	const recommendationContext = {
		location,
		home_location: location
			? {
					label: match?.label || location,
					latitude: Number.isFinite(match?.latitude) ? match.latitude : null,
					longitude: Number.isFinite(match?.longitude) ? match.longitude : null
				}
			: null,
		interests,
		recommendation_focus: recommendationFocus,
		updated_at: new Date().toISOString()
	};

	const metadata = {
		...existingMetadata,
		recommendation_context: recommendationContext
	};

	const isUnifiedSafetySubmit =
		validatedSafety.value.hasMedicalFields || validatedSafety.value.hasContactsList;

	let savedSafety;
	try {
		savedSafety = await saveUnifiedRiderSafety(supabase, userId, {
			fullName,
			phone: effectivePhone,
			safety: validatedSafety.value,
			existingRoadId: safetyState.roadIdProfile,
			existingContacts: safetyState.emergencyContacts,
			allowBlankIdentity: isUnifiedSafetySubmit
		});
	} catch (err) {
		return { ok: false, status: 500, error: err?.message || 'Unable to save safety details.' };
	}

	const primaryContact = savedSafety.emergencyContacts[0] ?? null;
	/** @type {Record<string, any>} */
	const mutableProfilePayload = {
		full_name: fullName || null,
		avatar_url: avatarUrl || null,
		bio: bio || null,
		metadata
	};
	if (hasPhoneInput) {
		mutableProfilePayload.phone = phone || null;
	}
	if (validatedSafety.value.hasContactsList) {
		mutableProfilePayload.emergency_contact_name = primaryContact?.contact_name || null;
		mutableProfilePayload.emergency_contact_phone = primaryContact?.contact_phone || null;
	}

	const { data, error } = await upsertOwnProfileRow(
		supabase,
		userId,
		mutableProfilePayload,
		PROFILE_SELECT_COLUMNS
	);

	if (error) {
		return { ok: false, status: 500, error: error.message || 'Unable to save profile.' };
	}

	const reconciled = reconcileRiderSafetyData({
		profileRow: data,
		roadIdRow: savedSafety.roadIdProfile,
		emergencyContacts: savedSafety.emergencyContacts
	});
	const profile = normalizeProfileShape(data, reconciled);

	return {
		ok: true,
		status: 200,
		profile,
		context: extractRecommendationContext(profile?.metadata ?? {}),
		roadIdProfile: savedSafety.roadIdProfile,
		safetyProfile: {
			blood_type: reconciled.blood_type,
			allergies: reconciled.allergies,
			medication: reconciled.medication
		},
		emergencyContacts: reconciled.emergency_contacts,
		claimedCodes: safetyState.claimedCodes,
		linkedCodes: safetyState.linkedCodes,
		...(hasSmsObject
			? {
					smsPreferences: savedSmsResult
						? savedSmsResult.preferences
						: smsPreferenceShape(existingSms, existingSms?.phone_e164 || ''),
					hasSmsSubscription: savedSmsResult
						? savedSmsResult.hasSmsSubscription
						: Boolean(existingSms)
				}
			: {})
	};
}
