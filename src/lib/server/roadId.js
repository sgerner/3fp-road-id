import { randomBytes } from 'node:crypto';
import {
	DIGITAL_ROAD_ID_ALPHABET,
	DIGITAL_ROAD_ID_CODE_PATTERN,
	DIGITAL_ROAD_ID_PREFIX,
	DIGITAL_ROAD_ID_RANDOM_LENGTH,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	QR_V3_M_MAX_BYTES,
	ROAD_ID_CODE_PATTERN,
	isDigitalRoadIdCode,
	normalizeRoadIdCodeInput,
	resolveConfirmRedirectDestination
} from '#lib/utils/roadId.js';

export {
	DIGITAL_ROAD_ID_ALPHABET,
	DIGITAL_ROAD_ID_CODE_PATTERN,
	DIGITAL_ROAD_ID_PREFIX,
	DIGITAL_ROAD_ID_RANDOM_LENGTH,
	MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
	QR_V3_M_MAX_BYTES,
	ROAD_ID_CODE_PATTERN,
	isDigitalRoadIdCode,
	normalizeRoadIdCodeInput,
	resolveConfirmRedirectDestination
};

export function generateDigitalRoadIdCode() {
	const bytes = randomBytes(DIGITAL_ROAD_ID_RANDOM_LENGTH);
	let suffix = '';
	for (let i = 0; i < DIGITAL_ROAD_ID_RANDOM_LENGTH; i += 1) {
		suffix += DIGITAL_ROAD_ID_ALPHABET[bytes[i] & 31];
	}
	return `${DIGITAL_ROAD_ID_PREFIX}${suffix}`;
}

/** @type {Map<string, Promise<void>>} */
const digitalIssuanceQueues = new Map();

/**
 * Serializes concurrent digital QR issuance attempts per rider within a server
 * process so read-then-insert fallbacks recheck live capacity sequentially.
 *
 * @template T
 * @param {string} userId
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withSerializedUserIssuance(userId, task) {
	const previous = digitalIssuanceQueues.get(userId) ?? Promise.resolve();
	/** @type {() => void} */
	let release = () => {};
	const gate = new Promise((resolve) => {
		release = /** @type {() => void} */ (resolve);
	});
	const tail = previous.then(() => gate);
	digitalIssuanceQueues.set(userId, tail);

	await previous;
	try {
		return await task();
	} finally {
		release();
		if (digitalIssuanceQueues.get(userId) === tail) {
			digitalIssuanceQueues.delete(userId);
		}
	}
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

export function formatPublicResponderProfile(profile, isOwner = false) {
	if (!profile || typeof profile !== 'object') return null;
	return {
		full_name: profile.full_name ?? '',
		phone: profile.phone ?? '',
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
					full_name: profileRes.data.full_name ?? '',
					phone: profileRes.data.phone ?? '',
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

	let seedName = String(fallbackFullName || '').trim();
	let seedPhone = String(fallbackPhone || '').trim();
	if (!seedName || !seedPhone) {
		const { data: accountProfile } = await client
			.from('profiles')
			.select('full_name,phone')
			.eq('user_id', userId)
			.maybeSingle();
		if (!seedName && accountProfile?.full_name) {
			seedName = String(accountProfile.full_name).trim();
		}
		if (!seedPhone && accountProfile?.phone) {
			seedPhone = String(accountProfile.phone).trim();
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
			{ onConflict: 'user_id' }
		)
		.select('user_id,full_name,phone,blood_type,allergies,medication')
		.single();

	if (upsertErr) {
		return { ok: false, error: upsertErr.message || 'Unable to initialize emergency profile.' };
	}
	return { ok: true, profile: inserted };
}

/**
 * Mints a random `qr-` digital sticker code for an authenticated rider via
 * `serviceSupabase`, enforcing the per-rider active digital code cap
 * transactionally via `public.issue_digital_road_id_code` (with a serialized
 * per-user fallback before `supabase db push`).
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
	if (!serviceSupabase) {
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

	return withSerializedUserIssuance(userId, async () => {
		if (typeof serviceSupabase.rpc === 'function') {
			/** @type {any} */
			let rpcFailure = null;
			let useLegacyFallback = false;

			for (let attempt = 0; attempt < 5; attempt += 1) {
				const candidate = generateDigitalRoadIdCode();
				const { data: rpcData, error: rpcError } = await serviceSupabase.rpc(
					'issue_digital_road_id_code',
					{
						target_code: candidate,
						owner_user_id: userId,
						seed_full_name: seedFullName || null,
						seed_phone: seedPhone || null,
						max_digital_codes: cap
					}
				);

				if (rpcError) {
					if (isMissingIssueDigitalRpcError(rpcError)) {
						useLegacyFallback = true;
						break;
					}
					rpcFailure = rpcError;
					if (String(rpcError?.code || '') === '40001') {
						continue;
					}
					break;
				}

				const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
				const outcome = row?.status || 'invalid';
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

			if (!useLegacyFallback) {
				console.error('Digital Road ID QR issuance failed:', rpcFailure);
				return { ok: false, status: 500, error: 'Unable to generate digital QR code.' };
			}
		}

		const { data: existingRows, error: existingErr } = await serviceSupabase
			.from('qr_codes')
			.select('code')
			.eq('profile_id', userId);

		if (existingErr) {
			console.error('Unable to inspect existing Road ID QR codes:', existingErr);
			return { ok: false, status: 500, error: 'Unable to check linked QR codes.' };
		}

		const activeDigitalCount = Array.isArray(existingRows)
			? existingRows.filter((row) => isDigitalRoadIdCode(row?.code)).length
			: 0;
		if (activeDigitalCount >= cap) {
			return {
				ok: false,
				status: 409,
				error: capExceededError
			};
		}

		const ensured = await ensureRoadIdProfileExists({
			client: serviceSupabase,
			userId,
			fallbackFullName: seedFullName || '',
			fallbackPhone: seedPhone || ''
		});
		if (!ensured.ok) {
			return {
				ok: false,
				status: 500,
				error: ensured.error || 'Unable to initialize emergency profile.'
			};
		}

		let issuedCode = '';
		/** @type {any} */
		let insertError = null;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const candidate = generateDigitalRoadIdCode();
			const { data: insertedRow, error } = await serviceSupabase
				.from('qr_codes')
				.insert({
					code: candidate,
					profile_id: userId
				})
				.select('code,profile_id,created_at')
				.single();

			if (!error && insertedRow?.code) {
				issuedCode = insertedRow.code;
				insertError = null;
				break;
			}

			insertError = error;
			const errCode = String(error?.code || '');
			const errMsg = String(error?.message || '');
			if (errCode !== '23505' && !/duplicate key|unique/i.test(errMsg)) {
				break;
			}
		}

		if (!issuedCode) {
			console.error('Digital Road ID QR issuance failed:', insertError);
			return { ok: false, status: 500, error: 'Unable to generate digital QR code.' };
		}

		const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
		const digitalCodes = bundle.linkedCodes.filter((row) => isDigitalRoadIdCode(row.code));
		if (
			digitalCodes.length > cap &&
			digitalCodes.slice(cap).some((row) => row.code === issuedCode)
		) {
			await serviceSupabase
				.from('qr_codes')
				.delete()
				.eq('code', issuedCode)
				.eq('profile_id', userId);
			return {
				ok: false,
				status: 409,
				error: capExceededError
			};
		}

		return {
			ok: true,
			status: 201,
			claimStatus: 'issued',
			code: issuedCode,
			profile: bundle.roadIdProfile,
			codes: bundle.linkedCodes
		};
	});
}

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
		const { data: existingQr, error: qrErr } = await serviceSupabase
			.from('qr_codes')
			.select('code,profile_id')
			.eq('code', code)
			.maybeSingle();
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

	const { data: rpcData, error: rpcError } = await serviceSupabase.rpc('claim_road_id_code', {
		target_code: code,
		claimant_user_id: userId,
		seed_full_name: seedFullName || null,
		seed_phone: seedPhone || null
	});

	if (rpcError) {
		console.error('Atomic Road ID claim failed:', rpcError);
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
		const { data: deletedRows, error: deleteError } = await serviceSupabase
			.from('qr_codes')
			.delete()
			.eq('code', code)
			.eq('profile_id', userId)
			.select('code');

		if (deleteError) {
			console.error('Digital Road ID delete failed:', deleteError);
			return { ok: false, status: 400, error: 'Unable to delete digital QR code.' };
		}
		const deletedCount = Array.isArray(deletedRows)
			? deletedRows.length
			: deletedRows?.code
				? 1
				: 0;
		if (deletedCount === 0) {
			return { ok: false, status: 404, error: 'Linked QR code not found.' };
		}

		const bundle = await loadUserRoadIdBundle(serviceSupabase, userId);
		return {
			ok: true,
			status: 200,
			deleted: true,
			unlinkedCode: code,
			codes: bundle.linkedCodes
		};
	}

	const { data: unlinked, error: rpcError } = await serviceSupabase.rpc('unlink_road_id_code', {
		target_code: code,
		owner_user_id: userId
	});

	if (rpcError) {
		console.error('Road ID unlink failed:', rpcError);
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
