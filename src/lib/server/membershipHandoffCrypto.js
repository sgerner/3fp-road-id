import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
	extractMembershipReturnGroupSlug,
	MEMBERSHIP_CONTACT_HANDOFF_TTL_MS,
	MEMBERSHIP_HANDOFF_QUERY_PARAM,
	resolveRestoredMembershipContact
} from '#lib/groups/membershipHandoff.js';
import { isSafeInternalPath } from '#lib/security/navigation.js';
import { timingSafeStringEqual } from '#lib/server/security.js';

const HANDOFF_TOKEN_VERSION = 'mh1';
export const HANDOFF_DOMAIN_CONTEXT = '3fp:membership-contact-handoff:v1';
const HANDOFF_FINGERPRINT_CONTEXT = '3fp:membership-contact-handoff:fingerprint:v1';
const HANDOFF_AAD = Buffer.from(HANDOFF_DOMAIN_CONTEXT, 'utf8');
const HANDOFF_SECRET_ENV_KEYS = /** @type {const} */ ([
	'SOCIAL_TOKEN_ENCRYPTION_KEY',
	'OWNER_INVITE_SECRET',
	'SUPABASE_SERVICE_ROLE_KEY'
]);
const MAX_HANDOFF_TOKEN_LENGTH = 4_096;
const MAX_PLAINTEXT_BYTES = 3_072;

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	let cleaned = '';
	for (const ch of String(value)) {
		const code = ch.charCodeAt(0);
		if (ch === '\\' || code < 0x20 || code === 0x7f) continue;
		cleaned += ch;
	}
	cleaned = cleaned.trim();
	return maxLength > 0 ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Trims raw secret strings without stripping printable punctuation such as `\`,
 * matching `social/crypto.js` and `groupOwnerInvites.js`.
 *
 * @param {unknown} value
 * @returns {string}
 */
function cleanSecretValue(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeEmail(value) {
	const cleaned = sanitizeText(value, 254).toLowerCase();
	if (!cleaned) return '';
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : '';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeSlug(value) {
	return sanitizeText(value, 120).toLowerCase();
}

/**
 * @param {string} rawSecret
 * @returns {Buffer}
 */
function decodeSecretMaterial(rawSecret) {
	if (/^[A-Fa-f0-9]{64}$/.test(rawSecret)) {
		return Buffer.from(rawSecret, 'hex');
	}
	try {
		const decoded = Buffer.from(rawSecret, 'base64');
		if (decoded.length === 32) return decoded;
	} catch {
		// Use UTF-8 bytes below when secret is an arbitrary passphrase/JWT.
	}
	return Buffer.from(rawSecret, 'utf8');
}

/**
 * @param {Record<string, unknown> | null | undefined} primaryEnv
 * @param {string} key
 * @returns {string}
 */
function readEnvSecret(primaryEnv, key) {
	if (primaryEnv && typeof primaryEnv === 'object' && key in primaryEnv) {
		const fromPrimary = cleanSecretValue(primaryEnv[key]);
		if (fromPrimary) return fromPrimary;
	}
	if (primaryEnv !== undefined) {
		return '';
	}
	return cleanSecretValue(process.env?.[key]);
}

/**
 * @param {string} rawSecret
 * @returns {Buffer}
 */
function deriveHandoffKeyFromSecret(rawSecret) {
	const ikm = decodeSecretMaterial(rawSecret);
	return Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), HANDOFF_DOMAIN_CONTEXT, 32));
}

/**
 * Derives a non-secret 64-bit verification fingerprint from a purpose-derived handoff key
 * under a separate HKDF info context so operators can verify shared-key parity across
 * deployments without exposing secret or key bytes.
 *
 * @param {Buffer} derivedKey
 * @returns {string}
 */
export function computeMembershipHandoffKeyFingerprint(derivedKey) {
	const digest = Buffer.from(
		hkdfSync('sha256', derivedKey, Buffer.alloc(0), HANDOFF_FINGERPRINT_CONTEXT, 8)
	);
	return `mh1-fp:${digest.toString('hex')}`;
}

/**
 * Resolves all configured purpose-derived 32-byte AES-256-GCM keys in priority order
 * (`SOCIAL_TOKEN_ENCRYPTION_KEY` -> `OWNER_INVITE_SECRET` -> `SUPABASE_SERVICE_ROLE_KEY`),
 * de-duplicated by derived key bytes. Sealing uses the primary key (`entries[0]`) while
 * opening accepts any configured key in the ring so cross-instance handoffs succeed during
 * secret rotation or when one runtime falls back to the shared `SUPABASE_SERVICE_ROLE_KEY`.
 *
 * @param {{ env?: Record<string, unknown> | null }} [options]
 * @returns {Array<{ source: (typeof HANDOFF_SECRET_ENV_KEYS)[number]; key: Buffer; fingerprint: string }>}
 */
function resolveMembershipHandoffKeyEntries({ env } = {}) {
	/** @type {Array<{ source: (typeof HANDOFF_SECRET_ENV_KEYS)[number]; key: Buffer; fingerprint: string }>} */
	const entries = [];
	const seenHex = new Set();

	for (const envKey of HANDOFF_SECRET_ENV_KEYS) {
		const rawSecret = readEnvSecret(env, envKey);
		if (!rawSecret) continue;
		const key = deriveHandoffKeyFromSecret(rawSecret);
		const keyHex = key.toString('hex');
		if (seenHex.has(keyHex)) continue;
		seenHex.add(keyHex);
		entries.push({
			source: envKey,
			key,
			fingerprint: computeMembershipHandoffKeyFingerprint(key)
		});
	}

	return entries;
}

/**
 * @param {{ env?: Record<string, unknown> | null }} [options]
 * @returns {Buffer[]}
 */
export function resolveMembershipHandoffEncryptionKeys({ env } = {}) {
	return resolveMembershipHandoffKeyEntries({ env }).map((entry) => entry.key);
}

/**
 * Derives the primary domain-separated 32-byte AES-256-GCM key from `SOCIAL_TOKEN_ENCRYPTION_KEY`,
 * falling back to `OWNER_INVITE_SECRET` and `SUPABASE_SERVICE_ROLE_KEY`.
 * Returns `null` when no secret is configured so callers can degrade cleanly.
 *
 * @param {{ env?: Record<string, unknown> | null }} [options]
 * @returns {Buffer | null}
 */
export function resolveMembershipHandoffEncryptionKey({ env } = {}) {
	const keys = resolveMembershipHandoffEncryptionKeys({ env });
	return keys[0] ?? null;
}

/**
 * Returns non-secret metadata and HKDF fingerprints for verifying runtime shared-key
 * configuration parity across environments without exposing secret values.
 *
 * @param {{ env?: Record<string, unknown> | null }} [options]
 * @returns {{
 *   configured: boolean;
 *   domain_context: string;
 *   primary_source: string | null;
 *   primary_fingerprint: string | null;
 *   accepted_sources: string[];
 *   accepted_fingerprints: Array<{ source: string; fingerprint: string }>;
 * }}
 */
export function inspectMembershipHandoffKeyConfig({ env } = {}) {
	const entries = resolveMembershipHandoffKeyEntries({ env });
	return {
		configured: entries.length > 0,
		domain_context: HANDOFF_DOMAIN_CONTEXT,
		primary_source: entries[0]?.source ?? null,
		primary_fingerprint: entries[0]?.fingerprint ?? null,
		accepted_sources: entries.map((entry) => entry.source),
		accepted_fingerprints: entries.map(({ source, fingerprint }) => ({ source, fingerprint }))
	};
}

/**
 * Merges SvelteKit `$app/env/private` bindings with `process.env` fallbacks.
 *
 * @param {Record<string, unknown> | null | undefined} privateEnv
 * @returns {Record<string, unknown>}
 */
export function buildMembershipHandoffEnvSource(privateEnv) {
	return {
		SOCIAL_TOKEN_ENCRYPTION_KEY:
			cleanSecretValue(privateEnv?.SOCIAL_TOKEN_ENCRYPTION_KEY) ||
			cleanSecretValue(process.env?.SOCIAL_TOKEN_ENCRYPTION_KEY) ||
			'',
		OWNER_INVITE_SECRET:
			cleanSecretValue(privateEnv?.OWNER_INVITE_SECRET) ||
			cleanSecretValue(process.env?.OWNER_INVITE_SECRET) ||
			'',
		SUPABASE_SERVICE_ROLE_KEY:
			cleanSecretValue(privateEnv?.SUPABASE_SERVICE_ROLE_KEY) ||
			cleanSecretValue(process.env?.SUPABASE_SERVICE_ROLE_KEY) ||
			''
	};
}

/**
 * Seals guest membership contact inputs into a short-lived (30-minute) AES-256-GCM
 * token bound to `groupSlug` and `authEmail`. Returns `null` if no secret is configured
 * or no contact inputs are present.
 *
 * @param {{
 *   groupSlug?: unknown;
 *   authEmail?: unknown;
 *   contact?: Record<string, unknown> | null;
 *   now?: number;
 *   ttlMs?: number;
 *   env?: Record<string, unknown> | null;
 * }} [params]
 * @returns {string | null}
 */
export function sealMembershipContactHandoff({
	groupSlug = '',
	authEmail = '',
	contact = null,
	now = Date.now(),
	ttlMs = MEMBERSHIP_CONTACT_HANDOFF_TTL_MS,
	env
} = {}) {
	if (!contact || typeof contact !== 'object' || Array.isArray(contact)) return null;
	const slug = normalizeSlug(groupSlug);
	const normalizedAuthEmail = normalizeEmail(authEmail);
	if (!slug || !normalizedAuthEmail) return null;

	const full_name = sanitizeText(contact.full_name ?? contact.fullName ?? '', 120);
	const contactEmail = normalizeEmail(contact.email ?? '') || normalizedAuthEmail;
	const phone = sanitizeText(contact.phone ?? '', 40);
	if (!full_name && !phone && contactEmail === normalizedAuthEmail) return null;

	const key = resolveMembershipHandoffEncryptionKey({ env });
	if (!key || key.length !== 32) return null;

	const effectiveNow = Number.isFinite(now) ? Number(now) : Date.now();
	const effectiveTtlMs =
		Number.isFinite(ttlMs) && Number(ttlMs) > 0
			? Math.min(Number(ttlMs), MEMBERSHIP_CONTACT_HANDOFF_TTL_MS)
			: MEMBERSHIP_CONTACT_HANDOFF_TTL_MS;
	const iat = Math.floor(effectiveNow / 1000);
	const exp = Math.floor((effectiveNow + effectiveTtlMs) / 1000);

	const plainText = JSON.stringify({
		slug,
		auth_email: normalizedAuthEmail,
		full_name,
		email: contactEmail,
		phone,
		iat,
		exp
	});

	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(HANDOFF_AAD);
	const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();

	return [
		HANDOFF_TOKEN_VERSION,
		iv.toString('base64url'),
		tag.toString('base64url'),
		encrypted.toString('base64url')
	].join('.');
}

/**
 * Decrypts and validates a sealed membership contact handoff token, succeeding ONLY
 * when signature/tag, expiry, `groupSlug`, and `verifiedEmail` match.
 *
 * @param {unknown} token
 * @param {{
 *   groupSlug?: unknown;
 *   verifiedEmail?: unknown;
 *   now?: number;
 *   env?: Record<string, unknown> | null;
 * }} [options]
 * @returns {{ full_name: string; email: string; phone: string } | null}
 */
export function openMembershipContactHandoff(
	token,
	{ groupSlug = '', verifiedEmail = '', now = Date.now(), env } = {}
) {
	if (typeof token !== 'string' || token.length < 16 || token.length > MAX_HANDOFF_TOKEN_LENGTH) {
		return null;
	}

	const expectedSlug = normalizeSlug(groupSlug);
	const expectedEmail = normalizeEmail(verifiedEmail);
	if (!expectedSlug || !expectedEmail) return null;

	const candidateKeys = resolveMembershipHandoffEncryptionKeys({ env });
	if (!candidateKeys.length) return null;

	const parts = token.split('.');
	if (parts.length !== 4) return null;
	const [version, ivRaw, tagRaw, encryptedRaw] = parts;
	if (version !== HANDOFF_TOKEN_VERSION || !ivRaw || !tagRaw || !encryptedRaw) {
		return null;
	}

	let iv;
	let tag;
	let encrypted;
	try {
		iv = Buffer.from(ivRaw, 'base64url');
		tag = Buffer.from(tagRaw, 'base64url');
		encrypted = Buffer.from(encryptedRaw, 'base64url');
	} catch {
		return null;
	}
	if (
		iv.length !== 12 ||
		tag.length !== 16 ||
		encrypted.length === 0 ||
		encrypted.length > MAX_PLAINTEXT_BYTES
	) {
		return null;
	}

	let decryptedJson = '';
	for (const key of candidateKeys) {
		if (!key || key.length !== 32) continue;
		try {
			const decipher = createDecipheriv('aes-256-gcm', key, iv);
			decipher.setAAD(HANDOFF_AAD);
			decipher.setAuthTag(tag);
			const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
			decryptedJson = decrypted.toString('utf8');
			break;
		} catch {
			// Try next configured key in the purpose-derived handoff key ring.
		}
	}

	if (!decryptedJson || decryptedJson.length > MAX_PLAINTEXT_BYTES) return null;

	/** @type {Record<string, unknown> | null} */
	let payload = null;
	try {
		payload = JSON.parse(decryptedJson);
	} catch {
		return null;
	}
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

	const nowSeconds = Math.floor((Number.isFinite(now) ? Number(now) : Date.now()) / 1000);
	const issuedAt = Number(payload.iat);
	const expiresAt = Number(payload.exp);
	const maxTtlSeconds = Math.ceil(MEMBERSHIP_CONTACT_HANDOFF_TTL_MS / 1000) + 60;
	if (
		!Number.isSafeInteger(issuedAt) ||
		!Number.isSafeInteger(expiresAt) ||
		expiresAt <= nowSeconds ||
		issuedAt > nowSeconds + 60 ||
		expiresAt - issuedAt > maxTtlSeconds
	) {
		return null;
	}

	const payloadSlug = normalizeSlug(payload.slug);
	const payloadAuthEmail = normalizeEmail(payload.auth_email);
	if (
		!payloadSlug ||
		payloadSlug !== expectedSlug ||
		!payloadAuthEmail ||
		!timingSafeStringEqual(payloadAuthEmail, expectedEmail)
	) {
		return null;
	}

	const full_name = sanitizeText(payload.full_name, 120);
	const email = normalizeEmail(payload.email) || expectedEmail;
	const phone = sanitizeText(payload.phone, 40);
	if (!full_name && !phone && email === expectedEmail) return null;

	return {
		full_name,
		email,
		phone
	};
}

/**
 * Strips any caller-supplied `membership_handoff` token from `returnPath` and, when
 * `returnPath` targets `/groups/[slug]/membership` with optional guest `contact` inputs,
 * attaches a freshly sealed 30-minute handoff token. Never throws when secrets are unset.
 *
 * @param {{
 *   returnPath?: string;
 *   requestOrigin?: string;
 *   authEmail?: string;
 *   contact?: Record<string, unknown> | null;
 *   now?: number;
 *   env?: Record<string, unknown> | null;
 * }} [params]
 * @returns {string}
 */
export function sanitizeAndSealMembershipReturnPath({
	returnPath = '/',
	requestOrigin = 'https://3fp.org',
	authEmail = '',
	contact = null,
	now = Date.now(),
	env
} = {}) {
	if (!returnPath || returnPath === '/' || !isSafeInternalPath(returnPath)) {
		return '/';
	}

	const returnUrl = new URL(returnPath, requestOrigin);
	returnUrl.searchParams.delete(MEMBERSHIP_HANDOFF_QUERY_PARAM);
	const cleanedReturn = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
	if (!isSafeInternalPath(cleanedReturn)) return '/';

	const groupSlug = extractMembershipReturnGroupSlug(cleanedReturn);
	if (!groupSlug || !contact || typeof contact !== 'object' || Array.isArray(contact)) {
		return cleanedReturn;
	}

	const sealed = sealMembershipContactHandoff({
		groupSlug,
		authEmail,
		contact,
		now,
		env
	});
	if (!sealed) return cleanedReturn;

	returnUrl.searchParams.set(MEMBERSHIP_HANDOFF_QUERY_PARAM, sealed);
	const withHandoff = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
	return isSafeInternalPath(withHandoff) ? withHandoff : cleanedReturn;
}

/**
 * Resolves the membership page viewer profile and decrypted handoff contact for a
 * verified session, discarding invalid/expired/cross-group/mismatched-email tokens cleanly.
 *
 * @param {{
 *   groupSlug?: unknown;
 *   user?: { id?: string | null; email?: string | null } | null;
 *   memberships?: Array<Record<string, any>>;
 *   applications?: Array<Record<string, any>>;
 *   globalProfile?: Record<string, any> | null;
 *   handoffToken?: unknown;
 *   now?: number;
 *   env?: Record<string, unknown> | null;
 * }} [params]
 * @returns {{
 *   handoffContact: { full_name: string; email: string; phone: string } | null;
 *   currentUserProfile: { full_name: string | null; email: string | null; phone: string | null } | null;
 *   currentUserEmail: string | null;
 * }}
 */
export function resolveMembershipViewerContactState({
	groupSlug = '',
	user = null,
	memberships = [],
	applications = [],
	globalProfile = null,
	handoffToken = '',
	now = Date.now(),
	env
} = {}) {
	if (!user?.id) {
		return {
			handoffContact: null,
			currentUserProfile: null,
			currentUserEmail: null
		};
	}

	const verifiedEmail = normalizeEmail(user.email);
	const handoffContact = handoffToken
		? openMembershipContactHandoff(handoffToken, {
				groupSlug,
				verifiedEmail,
				now,
				env
			})
		: null;

	const safeMemberships = Array.isArray(memberships) ? memberships : [];
	const safeApplications = Array.isArray(applications) ? applications : [];
	const latestScoped =
		safeMemberships.find(
			(row) => row?.contact_full_name || row?.contact_email || row?.contact_phone
		) ||
		safeApplications.find(
			(row) => row?.contact_full_name || row?.contact_email || row?.contact_phone
		) ||
		null;

	const currentUserProfile = resolveRestoredMembershipContact({
		handoffContact,
		scopedContact: latestScoped,
		globalProfile,
		fallbackEmail: verifiedEmail || user.email || null
	});

	return {
		handoffContact,
		currentUserProfile,
		currentUserEmail: verifiedEmail || null
	};
}
