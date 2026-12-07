import { json } from '@sveltejs/kit';
import { getActivityClient } from '#lib/server/activities';
import { searchGeocode } from '#lib/server/geocoding';
import {
	PROFILE_SELECT_COLUMNS,
	extractRecommendationContext,
	formatRoadIdProfileResponse,
	hasForeignUserTarget,
	normalizeProfileShape,
	saveUnifiedProfileWorkspace
} from '#lib/server/profileSave';
import {
	loadRiderSafetyState,
	reconcileRiderSafetyData,
	syncVolunteerContactToProfile,
	validateDialablePhoneInput
} from '#lib/server/roadIdProfile';
import { getSmsServiceClient, hasSmsInboxAccess } from '#lib/server/sms';

export async function GET({ cookies }) {
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	let profileResult;
	let safetyState;
	try {
		[profileResult, safetyState] = await Promise.all([
			supabase.from('profiles').select(PROFILE_SELECT_COLUMNS).eq('user_id', user.id).maybeSingle(),
			loadRiderSafetyState(supabase, user.id)
		]);
	} catch (err) {
		return json({ error: err?.message || 'Unable to load profile.' }, { status: 500 });
	}

	if (profileResult.error) {
		return json(
			{ error: profileResult.error.message || 'Unable to load profile.' },
			{ status: 500 }
		);
	}

	const reconciled = reconcileRiderSafetyData({
		profileRow: profileResult.data,
		roadIdRow: safetyState.roadIdProfile,
		emergencyContacts: safetyState.emergencyContacts
	});
	const profile = normalizeProfileShape(profileResult.data, reconciled);
	const smsAccessClient = getSmsServiceClient() ?? supabase;
	const canManageSms =
		profile?.admin === true ||
		(await hasSmsInboxAccess(smsAccessClient, user.id).catch((err) => {
			console.warn('Unable to resolve SMS inbox access for profile', err);
			return false;
		}));

	return json({
		profile,
		context: extractRecommendationContext(profile?.metadata ?? {}),
		canManageSms,
		roadIdProfile: formatRoadIdProfileResponse(safetyState.roadIdProfile, user.id),
		safetyProfile: {
			blood_type: reconciled.blood_type,
			allergies: reconciled.allergies,
			medication: reconciled.medication
		},
		emergencyContacts: reconciled.emergency_contacts,
		claimedCodes: safetyState.claimedCodes,
		linkedCodes: safetyState.linkedCodes
	});
}

/**
 * @param {any} event
 * @param {{
 *   getActivityClient?: (cookies: any) => Promise<{ user: any, supabase: any }>,
 *   getSmsServiceClient?: () => any,
 *   hasSmsInboxAccess?: (supabase: any, userId: string) => Promise<boolean>,
 *   geocodeFn?: any
 * }} [dependencies]
 */
export async function PUT(event, dependencies = {}) {
	const { cookies, fetch, request } = event;
	const resolveActivityClient = dependencies.getActivityClient ?? getActivityClient;
	const resolveSmsServiceClient = dependencies.getSmsServiceClient ?? getSmsServiceClient;
	const resolveSmsInboxAccess = dependencies.hasSmsInboxAccess ?? hasSmsInboxAccess;
	const { user, supabase } = await resolveActivityClient(cookies);
	if (!user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	if (hasForeignUserTarget(body, user.id)) {
		return json({ error: 'You can only update your own profile.' }, { status: 403 });
	}

	const smsServiceClient = resolveSmsServiceClient();
	const result = await saveUnifiedProfileWorkspace({
		supabase,
		serviceSupabase: smsServiceClient,
		smsServiceClient,
		userId: user.id,
		body,
		fetchImpl: fetch,
		geocodeFn: dependencies.geocodeFn ?? searchGeocode
	});

	if (!result.ok) {
		return json(
			{
				error: result.error,
				...(result.targetTab ? { targetTab: result.targetTab } : {})
			},
			{ status: result.status }
		);
	}

	const smsAccessClient = smsServiceClient ?? supabase;
	const canManageSms =
		result.profile?.admin === true ||
		(await resolveSmsInboxAccess(smsAccessClient, user.id).catch((err) => {
			console.warn('Unable to resolve SMS inbox access for profile update', err);
			return false;
		}));

	return json({
		profile: result.profile,
		context: result.context,
		canManageSms,
		roadIdProfile: result.roadIdProfile,
		safetyProfile: result.safetyProfile,
		emergencyContacts: result.emergencyContacts,
		claimedCodes: result.claimedCodes,
		linkedCodes: result.linkedCodes,
		...(result.smsPreferences !== undefined
			? {
					smsPreferences: result.smsPreferences,
					hasSmsSubscription: result.hasSmsSubscription
				}
			: {})
	});
}

export async function PATCH({ cookies, request }) {
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	if (hasForeignUserTarget(body, user.id)) {
		return json({ error: 'You can only update your own profile.' }, { status: 403 });
	}

	if (Object.prototype.hasOwnProperty.call(body, 'phone') && body.phone !== undefined) {
		const phoneCheck = validateDialablePhoneInput(body.phone, {
			allowEmpty: true,
			errorMessage: 'Enter a valid phone number.'
		});
		if (!phoneCheck.ok) {
			return json({ error: phoneCheck.error }, { status: 400 });
		}
	}
	const rawContactPhone = body?.emergency_contact_phone ?? body?.emergencyContactPhone;
	if (rawContactPhone !== undefined) {
		const contactPhoneCheck = validateDialablePhoneInput(rawContactPhone, {
			allowEmpty: true,
			errorMessage: 'Enter a valid phone number for each emergency contact.'
		});
		if (!contactPhoneCheck.ok) {
			return json({ error: contactPhoneCheck.error }, { status: 400 });
		}
	}

	try {
		const synced = await syncVolunteerContactToProfile(supabase, user.id, {
			fullName: body?.full_name ?? body?.fullName,
			phone: body?.phone,
			emergencyContactName: body?.emergency_contact_name ?? body?.emergencyContactName,
			emergencyContactPhone: rawContactPhone
		});
		const reconciled = reconcileRiderSafetyData({
			profileRow: synced.profile,
			roadIdRow: synced.roadIdProfile,
			emergencyContacts: synced.emergencyContacts
		});
		return json({
			profile: normalizeProfileShape(synced.profile, reconciled),
			roadIdProfile: formatRoadIdProfileResponse(synced.roadIdProfile, user.id),
			safetyProfile: {
				blood_type: reconciled.blood_type,
				allergies: reconciled.allergies,
				medication: reconciled.medication
			},
			emergencyContacts: reconciled.emergency_contacts
		});
	} catch (err) {
		return json({ error: err?.message || 'Unable to sync contact details.' }, { status: 500 });
	}
}
