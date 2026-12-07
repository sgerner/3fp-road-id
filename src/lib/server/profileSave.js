import { searchGeocode } from '#lib/server/geocoding';
import {
	loadRiderSafetyState,
	reconcileRiderSafetyData,
	sortEmergencyContacts,
	validateSafetyPayload
} from '#lib/server/roadIdProfile';
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION, validateSmsBody } from '#lib/server/sms';
import {
	cancelDisabledSmsCategoryOutbox,
	shouldProcessUnifiedSmsPayload,
	smsPreferenceShape,
	validateSmsPreferencesMutation
} from '#lib/server/smsPreferences';
import { normalizeE164PhoneNumber } from '#lib/utils/phone';

const OPT_IN_WELCOME_SMS_BODY =
	'3FP: You are subscribed to selected updates. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.';

const MAX_FULL_NAME_LENGTH = 120;
const MAX_BIO_LENGTH = 600;
const MAX_LOCATION_LENGTH = 120;
const MAX_INTERESTS = 12;
const MAX_INTEREST_LENGTH = 40;
const ALLOWED_FOCUS = new Set(['groups', 'rides', 'volunteer']);

export const PROFILE_SELECT_COLUMNS =
	'id,user_id,full_name,avatar_url,bio,email,phone,emergency_contact_name,emergency_contact_phone,admin,metadata,updated_at,created_at';

function safeProfileText(value, maxLength) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

export function safeProfileUrl(value) {
	const candidate = safeProfileText(value, 2000);
	if (!candidate) return '';
	return /^https?:\/\//i.test(candidate) ? candidate : '';
}

function normalizeProfileStringArray(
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

function normalizeProfileFocus(values) {
	const normalized = normalizeProfileStringArray(values, 3, 20)
		.map((value) => value.toLowerCase())
		.filter((value) => ALLOWED_FOCUS.has(value));
	return Array.from(new Set(normalized));
}

function normalizeMetadataObject(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
	return value;
}

function normalizeHomeLocation(value) {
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

function maskEmailName(value) {
	const cleaned = safeProfileText(value, MAX_FULL_NAME_LENGTH);
	if (!cleaned || cleaned.includes('@')) return '';
	return cleaned;
}

export function formatRoadIdProfileResponse(roadIdProfile, userId) {
	if (!roadIdProfile) return null;
	const hasExplicitName =
		typeof roadIdProfile.full_name === 'string' && !roadIdProfile.full_name.includes('@');
	const hasExplicitPhone = typeof roadIdProfile.phone === 'string';
	return {
		...roadIdProfile,
		user_id: roadIdProfile.user_id ?? userId,
		full_name: hasExplicitName ? safeProfileText(roadIdProfile.full_name, 200) : '',
		phone: hasExplicitPhone ? safeProfileText(roadIdProfile.phone, 64) : '',
		has_explicit_name: hasExplicitName,
		has_explicit_phone: hasExplicitPhone
	};
}

export function hasForeignUserTarget(body, userId) {
	if (!body || typeof body !== 'object') return false;
	if (body.user_id && String(body.user_id) !== userId) return true;
	if (body.profile_id && String(body.profile_id) !== userId) return true;
	if (
		body.safety &&
		typeof body.safety === 'object' &&
		!Array.isArray(body.safety) &&
		body.safety.user_id &&
		String(body.safety.user_id) !== userId
	) {
		return true;
	}
	const contactsList = Array.isArray(body.safety?.emergency_contacts)
		? body.safety.emergency_contacts
		: Array.isArray(body.emergency_contacts)
			? body.emergency_contacts
			: [];
	for (const entry of contactsList) {
		if (
			entry &&
			typeof entry === 'object' &&
			entry.profile_id &&
			String(entry.profile_id) !== userId
		) {
			return true;
		}
	}
	return false;
}

/**
 * @param {Record<string, any> | null | undefined} profileRow
 * @param {Record<string, any> | null} [reconciled]
 */
export function normalizeProfileShape(profileRow, reconciled = null) {
	if (!profileRow && !reconciled) return null;
	const safeFullName = reconciled
		? reconciled.full_name || null
		: maskEmailName(profileRow?.full_name) || null;
	return {
		id: profileRow?.id ?? null,
		user_id: profileRow?.user_id ?? null,
		full_name: safeFullName,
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
 * Maps PostgreSQL / PostgREST RPC errors from `public.save_unified_profile_workspace`
 * to deterministic HTTP status codes without leaking raw schema-cache internals.
 * @param {any} rpcError
 * @returns {{ ok: false, status: number, error: string, targetTab?: 'profile' | 'sms' | 'road-id' }}
 */
function mapProfileWorkspaceRpcError(rpcError) {
	const code = String(rpcError?.code ?? '').trim();
	if (code === '23505') {
		return {
			ok: false,
			status: 409,
			error: 'That mobile number is already associated with another account.',
			targetTab: 'sms'
		};
	}
	if (code === '22023' || code === '22P02') {
		const message = rpcError?.message || 'Invalid profile update.';
		/** @type {'profile' | 'sms' | 'road-id'} */
		const targetTab = /\bsms\b|mobile number/i.test(message)
			? 'sms'
			: /emergency|blood type|allerg|medicat|safety|contact/i.test(message)
				? 'road-id'
				: 'profile';
		return {
			ok: false,
			status: 400,
			error: message,
			targetTab
		};
	}
	if (code === '42501') {
		return {
			ok: false,
			status: 403,
			error: 'Not authorized to modify this profile.'
		};
	}
	if (code === 'PGRST202' || code === '42883') {
		console.error(
			'save_unified_profile_workspace RPC is unavailable; ensure Supabase migrations are deployed before the app:',
			rpcError
		);
		return {
			ok: false,
			status: 503,
			error: 'Profile save service is temporarily unavailable.'
		};
	}
	return {
		ok: false,
		status: 500,
		error: rpcError?.message || 'Unable to save profile.'
	};
}

/**
 * Validates profile, safety/contact drafts, and optional SMS preferences BEFORE
 * committing any changes across `sms_subscriptions`, `road_id_profiles`,
 * `emergency_contacts`, and `profiles`.
 * @param {{
 *   supabase: any,
 *   serviceSupabase?: any,
 *   smsServiceClient?: any,
 *   userId: string,
 *   body: any,
 *   fetchImpl?: typeof fetch,
 *   geocodeFn?: typeof searchGeocode
 * }} params
 * @returns {Promise<
 *   | { ok: false, status: number, error: string, targetTab?: 'profile' | 'sms' | 'road-id' }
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
	serviceSupabase = null,
	smsServiceClient = null,
	userId,
	body,
	fetchImpl = fetch,
	geocodeFn = searchGeocode
}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, status: 400, error: 'Invalid JSON payload.' };
	}
	if (!userId) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (hasForeignUserTarget(body, userId)) {
		return { ok: false, status: 403, error: 'You can only update your own profile.' };
	}

	const trustedServiceClient = serviceSupabase ?? smsServiceClient;
	const hasFullNameInput =
		Object.prototype.hasOwnProperty.call(body, 'full_name') ||
		Object.prototype.hasOwnProperty.call(body, 'fullName');
	const hasBioInput = Object.prototype.hasOwnProperty.call(body, 'bio');
	const hasAvatarInput =
		Object.prototype.hasOwnProperty.call(body, 'avatar_url') ||
		Object.prototype.hasOwnProperty.call(body, 'avatarUrl');
	const hasLocationInput =
		Object.prototype.hasOwnProperty.call(body, 'location') ||
		Object.prototype.hasOwnProperty.call(body, 'homeLocation');
	const hasInterestsInput = Object.prototype.hasOwnProperty.call(body, 'interests');
	const hasFocusInput =
		Object.prototype.hasOwnProperty.call(body, 'recommendation_focus') ||
		Object.prototype.hasOwnProperty.call(body, 'recommendationFocus');
	const hasRecommendationInput = hasLocationInput || hasInterestsInput || hasFocusInput;

	const fullName = maskEmailName(body?.full_name ?? body?.fullName);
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
		return { ok: false, status: 400, error: 'Enter a valid phone number.', targetTab: 'profile' };
	}

	const validatedSafety = validateSafetyPayload(body);
	if (!validatedSafety.ok) {
		return { ok: false, status: 400, error: validatedSafety.error, targetTab: 'road-id' };
	}

	const hasSmsObject =
		Boolean(body?.sms) && typeof body.sms === 'object' && !Array.isArray(body.sms);

	let existingResult;
	let safetyState;
	/** @type {{ data: Record<string, any> | null, error: { message?: string } | null }} */
	let existingSmsResult = { data: null, error: null };
	try {
		[existingResult, safetyState, existingSmsResult] = await Promise.all([
			supabase.from('profiles').select(PROFILE_SELECT_COLUMNS).eq('user_id', userId).maybeSingle(),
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
	const existingSanitizedName = maskEmailName(existingResult.data?.full_name ?? '');
	const effectiveName = hasFullNameInput ? fullName : existingSanitizedName;
	const fallbackExistingPhone =
		normalizeE164PhoneNumber(existingResult.data?.phone ?? '') ||
		normalizeE164PhoneNumber(safetyState.roadIdProfile?.phone ?? '') ||
		'';
	const effectivePhone = hasPhoneInput ? phone || '' : fallbackExistingPhone;

	const shouldProcessSms =
		hasSmsObject &&
		shouldProcessUnifiedSmsPayload({
			smsBody: body.sms,
			existingSubscription: existingSms,
			effectivePhone,
			hasPhoneInput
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
				serviceSupabase: trustedServiceClient,
				userId,
				requireConsentForNewCategories: true
			});
			if (!smsValidation.ok) {
				return {
					ok: false,
					status: smsValidation.status,
					error: smsValidation.error,
					...(smsValidation.status === 400 || smsValidation.status === 409
						? { targetTab: 'sms' }
						: {})
				};
			}
			smsMutationPlan = smsValidation.plan;
		} catch (err) {
			if (err?.code === '23505') {
				return {
					ok: false,
					status: 409,
					error: 'That mobile number is already associated with another account.',
					targetTab: 'sms'
				};
			}
			return {
				ok: false,
				status: 500,
				error: 'Unable to validate SMS preferences.'
			};
		}
	}

	if (!trustedServiceClient || typeof trustedServiceClient.rpc !== 'function') {
		return {
			ok: false,
			status: 503,
			error: 'Profile save service is temporarily unavailable.'
		};
	}

	// Resolve geocoding BEFORE opening the database transaction so external I/O never
	// runs mid-write, and execute all SMS + safety + contact + profile mutations inside
	// one atomic PostgreSQL RPC transaction (`public.save_unified_profile_workspace`).
	const existingMetadata = normalizeMetadataObject(existingResult.data?.metadata);
	const existingContext = extractRecommendationContext(existingMetadata);
	const nextLocation = hasLocationInput ? location : existingContext.location;
	const geocoded =
		hasLocationInput && nextLocation
			? await geocodeFn(nextLocation, { limit: 1, fetchImpl }).catch(() => [])
			: [];
	const match = geocoded[0] ?? null;
	const recommendationContext = {
		location: nextLocation,
		home_location: hasLocationInput
			? nextLocation
				? {
						label: safeProfileText(match?.label || nextLocation, MAX_LOCATION_LENGTH),
						latitude: Number.isFinite(match?.latitude) ? match.latitude : null,
						longitude: Number.isFinite(match?.longitude) ? match.longitude : null
					}
				: null
			: nextLocation
				? existingContext.home_location
				: null,
		interests: hasInterestsInput ? interests : existingContext.interests,
		recommendation_focus: hasFocusInput
			? recommendationFocus
			: existingContext.recommendation_focus,
		updated_at: new Date().toISOString()
	};

	const isUnifiedSafetySubmit =
		validatedSafety.value.hasMedicalFields || validatedSafety.value.hasContactsList;

	/** @type {Record<string, any> | null} */
	let smsRpcPayload = null;
	if (smsMutationPlan) {
		const welcomeSms = validateSmsBody(OPT_IN_WELCOME_SMS_BODY, { appendStopFooter: false });
		smsRpcPayload = {
			is_explicit_profile_phone_clear: Boolean(smsMutationPlan.isExplicitProfilePhoneClear),
			phone_for_subscription: smsMutationPlan.phoneForSubscription || '',
			active_requested: Boolean(smsMutationPlan.activeRequested),
			consent_source: smsMutationPlan.consentSource || 'profile',
			source_provided: Boolean(smsMutationPlan.sourceProvided),
			consent_version: SMS_CONSENT_VERSION,
			consent_text: SMS_CONSENT_TEXT,
			welcome_body: welcomeSms.body,
			welcome_segments: welcomeSms.segments,
			categories: smsMutationPlan.categories
		};
	}

	/** @type {Record<string, any>} */
	const rpcProfilePayload = {
		has_phone_input: hasPhoneInput,
		phone: phone || null
	};
	if (hasFullNameInput) {
		rpcProfilePayload.full_name = fullName || null;
	}
	if (hasAvatarInput) {
		rpcProfilePayload.avatar_url = avatarUrl || null;
	}
	if (hasBioInput) {
		rpcProfilePayload.bio = bio || null;
	}
	if (hasRecommendationInput || !existingResult.data) {
		rpcProfilePayload.recommendation_context = recommendationContext;
	}

	const rpcPayload = {
		profile: rpcProfilePayload,
		safety: {
			effective_name: effectiveName,
			effective_phone: effectivePhone,
			allow_blank_identity: isUnifiedSafetySubmit,
			has_emergency_name: validatedSafety.value.hasEmergencyName,
			clear_emergency_name: validatedSafety.value.clearEmergencyName,
			emergency_full_name: validatedSafety.value.emergency_full_name,
			has_emergency_phone: validatedSafety.value.hasEmergencyPhone,
			clear_emergency_phone: validatedSafety.value.clearEmergencyPhone,
			emergency_phone: validatedSafety.value.emergency_phone,
			has_blood_type: validatedSafety.value.hasBloodType,
			has_allergies: validatedSafety.value.hasAllergies,
			has_medication: validatedSafety.value.hasMedication,
			has_medical_fields: validatedSafety.value.hasMedicalFields,
			blood_type: validatedSafety.value.blood_type,
			allergies: validatedSafety.value.allergies,
			medication: validatedSafety.value.medication,
			has_contacts_list: validatedSafety.value.hasContactsList,
			emergency_contacts: validatedSafety.value.emergency_contacts
		},
		...(smsRpcPayload ? { sms: smsRpcPayload } : {})
	};

	let rpcResult;
	try {
		rpcResult = await trustedServiceClient.rpc('save_unified_profile_workspace', {
			p_user_id: userId,
			p_payload: rpcPayload
		});
	} catch (err) {
		return mapProfileWorkspaceRpcError(err);
	}

	if (rpcResult?.error) {
		return mapProfileWorkspaceRpcError(rpcResult.error);
	}

	// Enforce category-level queued outbox cancellation post-RPC as an idempotent
	// safety net during rolling deploy skew before the forward SQL migration lands.
	if (
		smsMutationPlan?.activeRequested &&
		smsMutationPlan.phoneForSubscription &&
		existingSms &&
		typeof trustedServiceClient.from === 'function'
	) {
		try {
			await cancelDisabledSmsCategoryOutbox({
				serviceSupabase: trustedServiceClient,
				phoneForSubscription: smsMutationPlan.phoneForSubscription,
				existingSubscription: existingSms,
				categories: smsMutationPlan.categories
			});
		} catch (cleanupError) {
			console.error('Unable to cancel disabled SMS category outbox rows post-RPC', cleanupError);
		}
	}

	const rpcData =
		rpcResult?.data && typeof rpcResult.data === 'object' && !Array.isArray(rpcResult.data)
			? rpcResult.data
			: {};
	const savedProfileRow = rpcData.profile ?? null;
	const savedRoadIdProfile = rpcData.road_id_profile ?? null;
	const savedEmergencyContacts = sortEmergencyContacts(
		Array.isArray(rpcData.emergency_contacts) ? rpcData.emergency_contacts : []
	);
	const linkedCodes = Array.isArray(rpcData.linked_codes)
		? rpcData.linked_codes
				.map((row) => ({
					code: safeProfileText(row?.code, 64),
					created_at: row?.created_at ?? null
				}))
				.filter((row) => Boolean(row.code))
		: safetyState.linkedCodes;
	const claimedCodes = linkedCodes.map((row) => row.code);

	const reconciled = reconcileRiderSafetyData({
		profileRow: savedProfileRow,
		roadIdRow: savedRoadIdProfile,
		emergencyContacts: savedEmergencyContacts
	});
	const profile = normalizeProfileShape(savedProfileRow, reconciled);

	return {
		ok: true,
		status: 200,
		profile,
		context: extractRecommendationContext(profile?.metadata ?? {}),
		roadIdProfile: formatRoadIdProfileResponse(savedRoadIdProfile, userId),
		safetyProfile: {
			blood_type: reconciled.blood_type,
			allergies: reconciled.allergies,
			medication: reconciled.medication
		},
		emergencyContacts: reconciled.emergency_contacts,
		claimedCodes,
		linkedCodes,
		...(hasSmsObject
			? {
					smsPreferences: smsRpcPayload
						? smsPreferenceShape(rpcData.sms_subscription ?? null)
						: smsPreferenceShape(existingSms, existingSms?.phone_e164 || ''),
					hasSmsSubscription: smsRpcPayload
						? Boolean(rpcData.has_sms_subscription)
						: Boolean(existingSms)
				}
			: {})
	};
}
