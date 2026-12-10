import { randomBytes } from 'node:crypto';
import {
	DIGITAL_ROAD_ID_ALPHABET,
	DIGITAL_ROAD_ID_PREFIX,
	DIGITAL_ROAD_ID_RANDOM_LENGTH,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	ROAD_ID_CODE_PATTERN,
	isDigitalRoadIdCode,
	normalizeRoadIdCodeInput,
	resolveConfirmRedirectDestination
} from '#lib/utils/roadId.js';
import {
	isValidSafetyPhoneInput,
	normalizeContactPhoneInput,
	reconcileRiderSafetyData
} from './roadIdProfile.js';

export {
	ROAD_ID_CODE_PATTERN,
	isDigitalRoadIdCode,
	normalizeRoadIdCodeInput,
	resolveConfirmRedirectDestination
};

function generateDigitalRoadIdCode() {
	const bytes = randomBytes(DIGITAL_ROAD_ID_RANDOM_LENGTH);
	let suffix = '';
	for (let i = 0; i < DIGITAL_ROAD_ID_RANDOM_LENGTH; i += 1) {
		suffix += DIGITAL_ROAD_ID_ALPHABET[bytes[i] & 31];
	}
	return `${DIGITAL_ROAD_ID_PREFIX}${suffix}`;
}

/**
 * @param {any} error
 */
function isMissingIssueDigitalRpcError(error) {
	const code = String(error?.code || '');
	const message = String(error?.message || '');
	return (
		code === 'PGRST202' ||
		code === '42883' ||
		/Could not find the function.*issue_digital_road_id_code|function.*issue_digital_road_id_code.*does not exist/i.test(
			message
		)
	);
}

/**
 * Confirms that the deployed `public.issue_digital_road_id_code` RPC is present,
 * executable by `service_role`, and revoked from `PUBLIC`/`anon`/`authenticated`
 * before enabling digital QR code issuance. Uses a zero-lock, zero-write validation
 * probe (`target_code: ''`, `owner_user_id: null`) and returns `false` when
 * `serviceSupabase` is unconfigured, the migration has not yet been applied
 * (`PGRST202` / `42883`), or `pg_proc` grants are misconfigured (`misconfigured_acl`).
 *
 * @param {any} serviceSupabase
 * @returns {Promise<boolean>}
 */
export async function isDigitalRoadIdIssuanceAvailable(serviceSupabase) {
	if (!serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
		return false;
	}
	try {
		const { data, error } = await serviceSupabase.rpc('issue_digital_road_id_code', {
			target_code: '',
			owner_user_id: null
		});
		if (error) {
			if (!isMissingIssueDigitalRpcError(error)) {
				console.warn('Digital Ride Tag issuance RPC check failed:', error);
			}
			return false;
		}
		const row = Array.isArray(data) ? data[0] : data;
		if (row?.status === 'misconfigured_acl') {
			console.warn(
				'Digital Ride Tag issuance RPC ACL check failed: EXECUTE must be limited to service_role.'
			);
			return false;
		}
		return row?.status === 'invalid';
	} catch (err) {
		console.warn('Digital Ride Tag issuance RPC check threw:', err);
		return false;
	}
}

const ROAD_ID_PROFILE_FIELDS = {
	full_name: 200,
	phone: 64,
	blood_type: 64,
	allergies: 2_000,
	medication: 2_000
};

export function pickRoadIdProfileFields(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const result = {};
	for (const [field, maxLength] of Object.entries(ROAD_ID_PROFILE_FIELDS)) {
		if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
		if (value[field] === null) {
			result[field] = '';
			continue;
		}
		if (typeof value[field] !== 'string' || value[field].length > maxLength) return null;
		result[field] = value[field].trim();
	}
	return Object.keys(result).length ? result : null;
}

/**
 * @param {any} value
 * @returns {string}
 */
function maskEmailFullName(value) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!trimmed || trimmed.includes('@')) return '';
	return trimmed;
}

function formatPublicResponderProfile(profile, isOwner = false) {
	if (!profile || typeof profile !== 'object') return null;
	return {
		full_name: maskEmailFullName(profile.full_name),
		phone: String(profile.phone ?? '').trim(),
		blood_type: profile.blood_type ?? '',
		allergies: profile.allergies ?? '',
		medication: profile.medication ?? '',
		emergency_contacts: Array.isArray(profile.emergency_contacts)
			? profile.emergency_contacts.map((contact) => ({
					id: contact.id,
					contact_name: contact.contact_name ?? '',
					contact_phone: contact.contact_phone ?? '',
					contact_relationship: contact.contact_relationship ?? ''
				}))
			: [],
		claimed: Boolean(profile.user_id),
		is_owner: Boolean(isOwner)
	};
}

export async function loadUserRoadIdBundle(supabase, userId) {
	if (!supabase || !userId) {
		return {
			roadIdProfile: null,
			emergencyContacts: [],
			linkedCodes: []
		};
	}

	const [profileRes, contactsRes, codesRes] = await Promise.all([
		supabase
			.from('road_id_profiles')
			.select('user_id,full_name,phone,blood_type,allergies,medication,created_at')
			.eq('user_id', userId)
			.maybeSingle(),
		supabase
			.from('emergency_contacts')
			.select('id,profile_id,contact_name,contact_phone,contact_relationship,created_at')
			.eq('profile_id', userId)
			.order('id', { ascending: true }),
		supabase
			.from('qr_codes')
			.select('code,profile_id,created_at')
			.eq('profile_id', userId)
			.order('created_at', { ascending: true })
			.order('code', { ascending: true })
	]);

	return {
		roadIdProfile: profileRes.data
			? {
					user_id: profileRes.data.user_id,
					full_name: maskEmailFullName(profileRes.data.full_name),
					phone: String(profileRes.data.phone ?? '').trim(),
					has_explicit_name:
						typeof profileRes.data.full_name === 'string' &&
						!profileRes.data.full_name.includes('@'),
					has_explicit_phone: typeof profileRes.data.phone === 'string',
					blood_type: profileRes.data.blood_type ?? '',
					allergies: profileRes.data.allergies ?? '',
					medication: profileRes.data.medication ?? '',
					created_at: profileRes.data.created_at ?? null
				}
			: null,
		emergencyContacts: Array.isArray(contactsRes.data)
			? contactsRes.data.map((row) => ({
					id: row.id,
					contact_name: row.contact_name ?? '',
					contact_phone: row.contact_phone ?? '',
					contact_relationship: row.contact_relationship ?? ''
				}))
			: [],
		linkedCodes: Array.isArray(codesRes.data)
			? codesRes.data.map((row) => ({
					code: row.code,
					created_at: row.created_at ?? null
				}))
			: []
	};
}

export async function ensureRoadIdProfileExists({
	client,
	userId,
	fallbackFullName = '',
	fallbackPhone = ''
}) {
	if (!client || !userId) return { ok: false, error: 'Database client unavailable.' };

	const { data: existing, error: existingErr } = await client
		.from('road_id_profiles')
		.select('user_id,full_name,phone,blood_type,allergies,medication')
		.eq('user_id', userId)
		.maybeSingle();

	if (existingErr) {
		return { ok: false, error: existingErr.message || 'Unable to check emergency profile.' };
	}
	if (existing) {
		return { ok: true, profile: existing };
	}

	let seedName = maskEmailFullName(fallbackFullName).slice(0, 200);
	const rawFallbackPhone = String(fallbackPhone || '').trim();
	let seedPhone = isValidSafetyPhoneInput(rawFallbackPhone)
		? normalizeContactPhoneInput(rawFallbackPhone)
		: '';
	if (!seedName || !seedPhone) {
		const { data: accountProfile } = await client
			.from('profiles')
			.select('full_name,phone')
			.eq('user_id', userId)
			.maybeSingle();
		if (!seedName && accountProfile?.full_name) {
			seedName = maskEmailFullName(accountProfile.full_name).slice(0, 200);
		}
		const accountPhone = String(accountProfile?.phone || '').trim();
		if (!seedPhone && isValidSafetyPhoneInput(accountPhone)) {
			seedPhone = normalizeContactPhoneInput(accountPhone);
		}
	}

	const { data: inserted, error: upsertErr } = await client
		.from('road_id_profiles')
		.upsert(
			{
				user_id: userId,
				full_name: seedName || null,
				phone: seedPhone || null
			},
			{ onConflict: 'user_id', ignoreDuplicates: true }
		)
		.select('user_id,full_name,phone,blood_type,allergies,medication')
		.single();

	if (upsertErr) {
		if (upsertErr.code === 'PGRST116') {
			const { data: concurrentProfile, error: refetchErr } = await client
				.from('road_id_profiles')
				.select('user_id,full_name,phone,blood_type,allergies,medication')
				.eq('user_id', userId)
				.maybeSingle();
			if (!refetchErr && concurrentProfile) {
				return { ok: true, profile: concurrentProfile };
			}
		}
		return { ok: false, error: upsertErr.message || 'Unable to initialize emergency profile.' };
	}
	return { ok: true, profile: inserted };
}

/**
 * Mints a random `qr-` digital sticker code for an authenticated rider via
 * `serviceSupabase`, enforcing the per-rider active digital code cap
 * transactionally via `public.issue_digital_road_id_code`. Fails closed with
 * HTTP 503 if `serviceSupabase` or the deployed `issue_digital_road_id_code`
 * RPC is unavailable so issuance never runs without cross-instance cap enforcement.
 *
 * @param {{
 *   serviceSupabase: any,
 *   userId: string | null | undefined,
 *   seedFullName?: string | null,
 *   seedPhone?: string | null,
 *   maxDigitalCodes?: number
 * }} options
 */
export async function issueDigitalRoadIdCodeForUser({
	serviceSupabase,
	userId,
	seedFullName = null,
	seedPhone = null,
	maxDigitalCodes = MAX_DIGITAL_ROAD_ID_CODES_PER_USER
}) {
	if (!userId) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
		return {
			ok: false,
			status: 503,
			error: 'Digital QR code issuance is temporarily unavailable.'
		};
	}

	const cap = Math.max(
		1,
		Math.trunc(Number(maxDigitalCodes) || MAX_DIGITAL_ROAD_ID_CODES_PER_USER)
	);
	const capExceededError = `You can have up to ${cap} active digital QR codes. Unlink an unused qr- sticker code before generating another.`;

	const safeSeedName = maskEmailFullName(seedFullName).slice(0, 200) || null;
	const rawSeedPhone = seedPhone ? String(seedPhone).trim() : '';
	const safeSeedPhone = isValidSafetyPhoneInput(rawSeedPhone)
		? normalizeContactPhoneInput(rawSeedPhone)
		: null;

	/** @type {any} */
	let rpcFailure = null;

	for (let attempt = 0; attempt < 5; attempt += 1) {
		const candidate = generateDigitalRoadIdCode();
		const { data: rpcData, error: rpcError } = await serviceSupabase.rpc(
			'issue_digital_road_id_code',
			{
				target_code: candidate,
				owner_user_id: userId,
				seed_full_name: safeSeedName,
				seed_phone: safeSeedPhone,
				max_digital_codes: cap
			}
		);

		if (rpcError) {
			if (isMissingIssueDigitalRpcError(rpcError)) {
				console.error('Digital Ride Tag QR issuance RPC unavailable:', rpcError);
				return {
					ok: false,
					status: 503,
					error: 'Digital QR code issuance is temporarily unavailable.'
				};
			}
			rpcFailure = rpcError;
			if (String(rpcError?.code || '') === '40001') {
				continue;
			}
			break;
		}

		const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
		const outcome = row?.status || 'invalid';
		if (outcome === 'misconfigured_acl') {
			console.error(
				'Digital Ride Tag QR issuance RPC ACL is misconfigured (EXECUTE must be limited to service_role).'
			);
			return {
				ok: false,
				status: 503,
				error: 'Digital QR code issuance is temporarily unavailable.'
			};
		}
		if (outcome === 'limit_reached') {
			return { ok: false, status: 409, error: capExceededError };
		}
		if (outcome === 'code_conflict') {
			rpcFailure = { code: '23505', message: 'Duplicate digital QR code candidate.' };
			continue;
		}
		if (outcome === 'issued') {
			const issuedCode = row?.code || candidate;
			const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
			return {
				ok: true,
				status: 201,
				claimStatus: 'issued',
				code: issuedCode,
				profile: bundle.roadIdProfile,
				codes: bundle.linkedCodes
			};
		}

		rpcFailure = { message: `Unexpected RPC issuance status: ${outcome}` };
		break;
	}

	console.error('Digital Ride Tag QR issuance failed:', rpcFailure);
	return { ok: false, status: 500, error: 'Unable to generate digital QR code.' };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   userId: string | null | undefined,
 *   rawCode: any,
 *   seedFullName?: string | null,
 *   seedPhone?: string | null,
 *   allowAlreadyOwned?: boolean
 * }} options
 */
export async function claimRoadIdCodeForUser({
	serviceSupabase,
	userId,
	rawCode,
	seedFullName = null,
	seedPhone = null,
	allowAlreadyOwned = false
}) {
	if (!userId) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	const code = normalizeRoadIdCodeInput(rawCode);
	if (!code) {
		return {
			ok: false,
			status: 400,
			error: 'Enter a valid bracelet code (4–64 letters, numbers, hyphens, or underscores).'
		};
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Bracelet claiming is temporarily unavailable.' };
	}

	if (isDigitalRoadIdCode(code)) {
		let { data: existingQr, error: qrErr } = await serviceSupabase
			.from('qr_codes')
			.select('code,profile_id')
			.eq('code', code)
			.maybeSingle();
		if (!qrErr && !existingQr && code !== code.toLowerCase()) {
			({ data: existingQr, error: qrErr } = await serviceSupabase
				.from('qr_codes')
				.select('code,profile_id')
				.eq('code', code.toLowerCase())
				.maybeSingle());
		}
		if (qrErr) {
			return { ok: false, status: 500, error: 'Unable to verify bracelet code.' };
		}
		if (existingQr?.profile_id === userId) {
			if (!allowAlreadyOwned) {
				return {
					ok: false,
					status: 409,
					error: 'This digital QR code is already linked to your Emergency ID.'
				};
			}
			const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
			return {
				ok: true,
				status: 200,
				claimStatus: 'already_owned',
				code: existingQr.code,
				profile: bundle.roadIdProfile,
				codes: bundle.linkedCodes
			};
		}
		return {
			ok: false,
			status: 404,
			error: `Bracelet code "${code}" was not found. Check the code printed on your band.`
		};
	}

	const safeClaimSeedName = maskEmailFullName(seedFullName).slice(0, 200) || null;
	const rawClaimSeedPhone = seedPhone ? String(seedPhone).trim() : '';
	const safeClaimSeedPhone = isValidSafetyPhoneInput(rawClaimSeedPhone)
		? normalizeContactPhoneInput(rawClaimSeedPhone)
		: null;

	const { data: rpcData, error: rpcError } = await serviceSupabase.rpc('claim_road_id_code', {
		target_code: code,
		claimant_user_id: userId,
		seed_full_name: safeClaimSeedName,
		seed_phone: safeClaimSeedPhone
	});

	if (rpcError) {
		console.error('Atomic Ride Tag claim failed:', rpcError);
		return { ok: false, status: 400, error: 'Unable to claim bracelet code.' };
	}

	const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
	const outcome = row?.status || 'invalid';

	if (outcome === 'invalid') {
		return { ok: false, status: 400, error: 'Enter a valid bracelet code.' };
	}
	if (outcome === 'not_found') {
		return {
			ok: false,
			status: 404,
			error: `Bracelet code "${code}" was not found. Check the code printed on your band.`
		};
	}
	if (outcome === 'conflict') {
		return {
			ok: false,
			status: 409,
			error: 'This bracelet code is already claimed by another rider.'
		};
	}
	if (outcome === 'already_owned' && !allowAlreadyOwned) {
		return {
			ok: false,
			status: 409,
			error: 'This bracelet code is already linked to your Emergency ID.'
		};
	}
	if (outcome !== 'claimed' && outcome !== 'already_owned') {
		return { ok: false, status: 400, error: 'Unable to claim bracelet code.' };
	}

	const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
	return {
		ok: true,
		status: 200,
		claimStatus: outcome,
		code: row?.code || code,
		profile: bundle.roadIdProfile,
		codes: bundle.linkedCodes
	};
}

export async function unlinkRoadIdCodeForUser({ serviceSupabase, userId, rawCode }) {
	if (!userId) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	const code = normalizeRoadIdCodeInput(rawCode);
	if (!code) {
		return { ok: false, status: 400, error: 'Invalid bracelet code.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Bracelet management is temporarily unavailable.' };
	}

	if (isDigitalRoadIdCode(code)) {
		let { data: deletedRows, error: deleteError } = await serviceSupabase
			.from('qr_codes')
			.delete()
			.eq('code', code)
			.eq('profile_id', userId)
			.select('code');
		let deletedCount = Array.isArray(deletedRows) ? deletedRows.length : deletedRows?.code ? 1 : 0;
		if (!deleteError && deletedCount === 0 && code !== code.toLowerCase()) {
			({ data: deletedRows, error: deleteError } = await serviceSupabase
				.from('qr_codes')
				.delete()
				.eq('code', code.toLowerCase())
				.eq('profile_id', userId)
				.select('code'));
			deletedCount = Array.isArray(deletedRows) ? deletedRows.length : deletedRows?.code ? 1 : 0;
		}

		if (deleteError) {
			console.error('Digital Ride Tag delete failed:', deleteError);
			return { ok: false, status: 400, error: 'Unable to delete digital QR code.' };
		}
		if (deletedCount === 0) {
			return { ok: false, status: 404, error: 'Linked QR code not found.' };
		}

		const unlinkedCode =
			(Array.isArray(deletedRows) ? deletedRows[0]?.code : deletedRows?.code) || code;
		const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
		return {
			ok: true,
			status: 200,
			deleted: true,
			unlinkedCode,
			codes: bundle.linkedCodes
		};
	}

	const { data: unlinked, error: rpcError } = await serviceSupabase.rpc('unlink_road_id_code', {
		target_code: code,
		owner_user_id: userId
	});

	if (rpcError) {
		console.error('Ride Tag unlink failed:', rpcError);
		return { ok: false, status: 400, error: 'Unable to unlink bracelet code.' };
	}
	if (unlinked !== true) {
		return { ok: false, status: 404, error: 'Linked bracelet code not found.' };
	}

	const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
	return {
		ok: true,
		status: 200,
		deleted: false,
		unlinkedCode: code,
		codes: bundle.linkedCodes
	};
}

/**
 * Resolves a Ride Tag code for public responder display via `serviceSupabase`,
 * preserving unclaimed physical wristband prompts (`profile: null`), legacy
 * wristband and legacy `qr-` responder cards, case-insensitive lookup for
 * lowercase-issued `qr-` codes, HTTP 404 on missing or orphaned `qr-` rows,
 * and HTTP 503 on database or network errors.
 *
 * @param {{
 *   serviceSupabase: any,
 *   rawCode: string | null | undefined,
 *   viewerUserId?: string | null,
 *   resolveViewerUserId?: (() => Promise<string | null>) | null
 * }} options
 */
export async function lookupRoadIdCode({
	serviceSupabase,
	rawCode,
	viewerUserId = null,
	resolveViewerUserId = null
}) {
	const code = typeof rawCode === 'string' ? rawCode : '';
	if (!ROAD_ID_CODE_PATTERN.test(code)) {
		return { ok: false, status: 404, error: 'Profile not found.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 500, error: 'Service client is unavailable.' };
	}

	const selectColumns = `
				code,
				profile_id,
				profile:road_id_profiles (
					user_id,
					full_name,
					phone,
					blood_type,
					allergies,
					medication,
					emergency_contacts (
						id,
						contact_name,
						contact_phone,
						contact_relationship
					)
				)
			`;

	/** @param {any} err */
	const isNotFoundError = (err) => err?.code === 'PGRST116';

	let data = null;
	let error = null;
	let resolvedViewerId = null;
	try {
		[{ data, error }, resolvedViewerId] = await Promise.all([
			serviceSupabase.from('qr_codes').select(selectColumns).eq('code', code).single(),
			typeof resolveViewerUserId === 'function'
				? resolveViewerUserId()
				: Promise.resolve(viewerUserId)
		]);

		if (error && !isNotFoundError(error)) {
			console.error('Ride Tag code lookup failed:', error);
			return {
				ok: false,
				status: 503,
				error: 'Emergency profile lookup is temporarily unavailable.'
			};
		}

		if (
			(!data || isNotFoundError(error)) &&
			isDigitalRoadIdCode(code) &&
			code !== code.toLowerCase()
		) {
			({ data, error } = await serviceSupabase
				.from('qr_codes')
				.select(selectColumns)
				.eq('code', code.toLowerCase())
				.single());
			if (error && !isNotFoundError(error)) {
				console.error('Ride Tag code lookup failed:', error);
				return {
					ok: false,
					status: 503,
					error: 'Emergency profile lookup is temporarily unavailable.'
				};
			}
		}
	} catch (err) {
		console.error('Ride Tag code lookup threw an exception:', err);
		return {
			ok: false,
			status: 503,
			error: 'Emergency profile lookup is temporarily unavailable.'
		};
	}

	if (error || !data) {
		return { ok: false, status: 404, error: 'Profile not found.' };
	}

	const roadIdRow = data.profile || null;
	const ownerUserId = data.profile_id || roadIdRow?.user_id || null;
	const isOwner = Boolean(resolvedViewerId && ownerUserId && resolvedViewerId === ownerUserId);

	if (!ownerUserId) {
		if (isDigitalRoadIdCode(data.code)) {
			return { ok: false, status: 404, error: 'Profile not found.' };
		}
		return {
			ok: true,
			status: 200,
			code: data.code,
			profile: null
		};
	}

	/** @type {Record<string, any> | null} */
	let profileFallback = null;
	const hasExplicitUsableOrBlankRoadName =
		typeof roadIdRow?.full_name === 'string' && !roadIdRow.full_name.includes('@');
	const hasExplicitRoadPhone = typeof roadIdRow?.phone === 'string';
	const needsProfileFallback =
		!hasExplicitUsableOrBlankRoadName ||
		!hasExplicitRoadPhone ||
		!roadIdRow?.emergency_contacts?.length;
	if (needsProfileFallback) {
		try {
			const profileRes = await serviceSupabase
				.from('profiles')
				.select('full_name,phone,emergency_contact_name,emergency_contact_phone')
				.eq('user_id', ownerUserId)
				.maybeSingle();
			if (!profileRes.error) {
				profileFallback = profileRes.data ?? null;
			}
		} catch (err) {
			console.error('Ride Tag profile fallback lookup failed:', err);
		}
	}

	const reconciled = reconcileRiderSafetyData({
		profileRow: profileFallback,
		roadIdRow,
		emergencyContacts: roadIdRow?.emergency_contacts ?? [],
		preferRoadIdIdentity: true
	});

	return {
		ok: true,
		status: 200,
		code: data.code,
		profile: formatPublicResponderProfile(
			{
				user_id: ownerUserId,
				full_name: reconciled.full_name,
				phone: reconciled.phone,
				blood_type: reconciled.blood_type,
				allergies: reconciled.allergies,
				medication: reconciled.medication,
				emergency_contacts: reconciled.emergency_contacts
			},
			isOwner
		)
	};
}
