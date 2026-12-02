import { isSafeInternalPath } from '#lib/security/navigation.js';

export const MEMBERSHIP_CONTACT_HANDOFF_TTL_MS = 30 * 60 * 1000;
export const MEMBERSHIP_HANDOFF_QUERY_PARAM = 'membership_handoff';
const MEMBERSHIP_CONTACT_STORAGE_PREFIX = '3fp:membership_handoff_contact:';
const MEMBERSHIP_AUTO_JOIN_STORAGE_PREFIX = '3fp:membership_handoff_auto_join:';
const AUTO_JOIN_EMAIL_DIGEST_CONTEXT = '3fp:membership-auto-join:v1:';

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

/**
 * @typedef {{
 *   getItem: (key: string) => string | null;
 *   setItem: (key: string, value: string) => void;
 *   removeItem: (key: string) => void;
 * }} StorageLike
 */

/**
 * Pure-JS SHA-256 hex digest so browser-stored `auto_join` markers bind the
 * verified email address without persisting plaintext PII in `localStorage`.
 *
 * @param {string} input
 * @returns {string}
 */
function sha256Hex(input) {
	const bytes = new TextEncoder().encode(input);
	const bitLen = bytes.length * 8;
	const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6) >>> 0;
	const padded = new Uint8Array(paddedLen);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i += 1) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i += 1) {
			const x15 = w[i - 15];
			const s0 = ((x15 >>> 7) | (x15 << 25)) ^ ((x15 >>> 18) | (x15 << 14)) ^ (x15 >>> 3);
			const x2 = w[i - 2];
			const s1 = ((x2 >>> 17) | (x2 << 15)) ^ ((x2 >>> 19) | (x2 << 13)) ^ (x2 >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i += 1) {
			const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (s0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7]
		.map((word) => word.toString(16).padStart(8, '0'))
		.join('');
}

/**
 * @param {string} cleanSlug
 * @param {string} normalizedEmail
 * @returns {string}
 */
function buildAutoJoinEmailDigest(cleanSlug, normalizedEmail) {
	if (!cleanSlug || !normalizedEmail) return '';
	return `sha256:${sha256Hex(`${AUTO_JOIN_EMAIL_DIGEST_CONTEXT}${cleanSlug}:${normalizedEmail}`)}`;
}

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeParamText(value, maxLength = 120) {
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
 * Resolves tab-scoped `window.sessionStorage` when no explicit storage override
 * is supplied. Origin-wide `window.localStorage` is never used for membership
 * contact details so typed PII cannot leak across browser tabs or sessions.
 * Cross-tab/device contact restoration uses server-sealed `mh1.*` tokens.
 *
 * @param {StorageLike | null | undefined} [storageOverride]
 * @returns {StorageLike | null}
 */
function resolveContactStorage(storageOverride) {
	if (storageOverride !== undefined) return storageOverride || null;
	if (typeof window === 'undefined') return null;
	try {
		return window.sessionStorage || null;
	} catch {
		return null;
	}
}

/**
 * Best-effort removal of any legacy origin-wide `localStorage` entry under `key`.
 * Membership contact handoff never reads from or writes to `localStorage`.
 *
 * @param {StorageLike | null | undefined} storageOverride
 * @param {string} key
 */
function purgeLegacyLocalStorageContact(storageOverride, key) {
	if (storageOverride !== undefined || !key || typeof window === 'undefined') return;
	try {
		window.localStorage?.removeItem(key);
	} catch {
		// Ignore blocked localStorage environments.
	}
}

/**
 * Resolves browser storage buckets for non-PII `auto_join` markers.
 * When `storageOverride` is omitted, uses `localStorage` + `sessionStorage` so
 * magic links opened in a new tab of the same browser can verify origin continuity
 * without storing plaintext PII.
 *
 * @param {StorageLike | null | undefined} [storageOverride]
 * @returns {StorageLike[]}
 */
function resolveAutoJoinStorages(storageOverride) {
	if (storageOverride !== undefined) {
		return storageOverride ? [storageOverride] : [];
	}
	if (typeof window === 'undefined') return [];
	/** @type {StorageLike[]} */
	const list = [];
	try {
		if (window.localStorage) list.push(window.localStorage);
	} catch {
		// Ignore restricted localStorage access.
	}
	try {
		if (window.sessionStorage && !list.includes(window.sessionStorage)) {
			list.push(window.sessionStorage);
		}
	} catch {
		// Ignore restricted sessionStorage access.
	}
	return list;
}

/**
 * @param {StorageLike[]} storages
 * @param {string} key
 */
function removeKeyFromStorages(storages, key) {
	for (const storage of storages) {
		try {
			storage.removeItem(key);
		} catch {
			// Ignore storage cleanup errors.
		}
	}
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
function buildMembershipContactStorageKey(slug) {
	const cleanSlug = sanitizeParamText(slug, 120);
	return cleanSlug ? `${MEMBERSHIP_CONTACT_STORAGE_PREFIX}${cleanSlug}` : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
function buildMembershipAutoJoinStorageKey(slug) {
	const cleanSlug = sanitizeParamText(slug, 120);
	return cleanSlug ? `${MEMBERSHIP_AUTO_JOIN_STORAGE_PREFIX}${cleanSlug}` : '';
}

/**
 * @param {unknown} slug
 * @param {{
 *   fullName?: unknown;
 *   full_name?: unknown;
 *   email?: unknown;
 *   phone?: unknown;
 *   authEmail?: unknown;
 *   auth_email?: unknown;
 * }} [contact]
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [options]
 * @returns {boolean}
 */
export function stashMembershipContactHandoff(slug, contact = {}, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	purgeLegacyLocalStorageContact(options.storage, key);
	const storage = resolveContactStorage(options.storage);
	if (!key || !storage) return false;

	const full_name = sanitizeParamText(contact?.fullName ?? contact?.full_name ?? '', 120);
	const email = sanitizeParamText(contact?.email ?? '', 254).toLowerCase();
	const phone = sanitizeParamText(contact?.phone ?? '', 40);
	const auth_email = sanitizeParamText(
		contact?.authEmail ?? contact?.auth_email ?? '',
		254
	).toLowerCase();

	try {
		if (!full_name && !email && !phone) {
			storage.removeItem(key);
			return false;
		}
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const ttlMs =
			Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
				? Number(options.ttlMs)
				: MEMBERSHIP_CONTACT_HANDOFF_TTL_MS;
		storage.setItem(
			key,
			JSON.stringify({
				full_name,
				email,
				phone,
				...(auth_email ? { auth_email } : {}),
				expires_at: now + ttlMs
			})
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {unknown} slug
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   consume?: boolean;
 *   verifiedEmail?: unknown;
 *   expectedEmail?: unknown;
 *   clearOnMismatch?: boolean;
 * }} [options]
 * @returns {{ full_name: string; email: string; phone: string } | null}
 */
export function consumeMembershipContactHandoff(slug, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	purgeLegacyLocalStorageContact(options.storage, key);
	const storage = resolveContactStorage(options.storage);
	if (!key || !storage) return null;

	try {
		const raw = storage.getItem(key);
		if (!raw) return null;

		const parsed = JSON.parse(raw);
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const expiresAt = Number(parsed?.expires_at || 0);
		if (!parsed || typeof parsed !== 'object' || !Number.isFinite(expiresAt) || expiresAt <= now) {
			storage.removeItem(key);
			return null;
		}

		const full_name = sanitizeParamText(parsed.full_name, 120);
		const email = sanitizeParamText(parsed.email, 254).toLowerCase();
		const phone = sanitizeParamText(parsed.phone, 40);
		const boundEmail = sanitizeParamText(parsed.auth_email || parsed.email, 254).toLowerCase();

		if (options.verifiedEmail !== undefined) {
			const expectedEmail = sanitizeParamText(options.verifiedEmail, 254).toLowerCase();
			if (!expectedEmail || !boundEmail || boundEmail !== expectedEmail) {
				if (options.clearOnMismatch === true || options.consume !== false) {
					storage.removeItem(key);
				}
				return null;
			}
		} else if (options.expectedEmail !== undefined) {
			const expectedEmail = sanitizeParamText(options.expectedEmail ?? '', 254).toLowerCase();
			if (boundEmail && (!expectedEmail || expectedEmail !== boundEmail)) {
				if (options.clearOnMismatch === true) {
					storage.removeItem(key);
				}
				return null;
			}
		}

		if (options.consume !== false) {
			storage.removeItem(key);
		}

		if (!full_name && !email && !phone) return null;

		return { full_name, email, phone };
	} catch {
		try {
			storage.removeItem(key);
		} catch {
			// Ignore storage cleanup errors.
		}
		return null;
	}
}

/**
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
function clearMembershipContactHandoff(slug, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	purgeLegacyLocalStorageContact(options.storage, key);
	const storage = resolveContactStorage(options.storage);
	if (!key || !storage) return;
	try {
		storage.removeItem(key);
	} catch {
		// Ignore storage cleanup errors.
	}
}

/**
 * Determines whether a program and tier qualify for automatic free public membership activation
 * after magic-link verification, modeled on `groupSnapshots.js` auto-follow rules.
 *
 * @param {Record<string, any> | null | undefined} program
 * @param {Record<string, any> | null | undefined} tier
 * @returns {boolean}
 */
export function canAutoJoinFreeMembershipTier(program, tier) {
	if (!program || program.enabled !== true) return false;
	if (program.access_mode === 'private_request') return false;
	const normalizedContributionMode =
		program.contribution_mode === 'required_fee'
			? 'paid'
			: String(program.contribution_mode || 'donation')
					.trim()
					.toLowerCase();
	if (normalizedContributionMode === 'paid') return false;
	if (!tier || tier.is_active === false) return false;
	if (tier.allow_custom_amount === true) return false;

	const monthlyAmount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
	const annualAmount = Number(tier.annual_amount_cents ?? 0);
	return monthlyAmount <= 0 && annualAmount <= 0;
}

/**
 * Returns true when a tier is a one-time or zero-dollar non-custom tier that should be
 * labeled `Free` without `/month` or `Monthly` copy.
 *
 * @param {Record<string, any> | null | undefined} tier
 * @returns {boolean}
 */
export function isFreeOrOneTimeMembershipTier(tier) {
	if (!tier || tier.allow_custom_amount === true) return false;
	if (tier.billing_type === 'one_time') {
		const amount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
		const annual = Number(tier.annual_amount_cents ?? 0);
		return amount <= 0 && annual <= 0;
	}
	const monthlyAmount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
	const annualAmount = Number(tier.annual_amount_cents ?? 0);
	return monthlyAmount <= 0 && annualAmount <= 0;
}

/**
 * Stashes a short-lived non-PII `auto_join` intent record in browser storage
 * (binding the normalized email via a domain-separated SHA-256 digest rather than
 * plaintext PII) so returning from a magic link in the same browser can verify
 * origin continuity and complete a free public join.
 *
 * @param {unknown} slug
 * @param {{
 *   tierId?: unknown;
 *   tier_id?: unknown;
 *   email?: unknown;
 * }} [intent]
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [options]
 * @returns {boolean}
 */
export function stashMembershipAutoJoinHandoff(slug, intent = {}, options = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const key = buildMembershipAutoJoinStorageKey(cleanSlug);
	const storages = resolveAutoJoinStorages(options.storage);
	if (!key || !storages.length) return false;

	const tier_id = sanitizeParamText(intent?.tierId ?? intent?.tier_id ?? '', 64);
	const email = sanitizeParamText(intent?.email ?? '', 254).toLowerCase();
	if (!tier_id) {
		removeKeyFromStorages(storages, key);
		return false;
	}

	const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
	const ttlMs =
		Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
			? Number(options.ttlMs)
			: MEMBERSHIP_CONTACT_HANDOFF_TTL_MS;
	const email_digest = buildAutoJoinEmailDigest(cleanSlug, email);
	const serialized = JSON.stringify({
		auto_join: true,
		slug: cleanSlug,
		tier_id,
		...(email_digest ? { email_digest } : {}),
		expires_at: now + ttlMs
	});

	let wrote = false;
	for (const storage of storages) {
		try {
			storage.setItem(key, serialized);
			wrote = true;
		} catch {
			// Try remaining storage candidates.
		}
	}
	return wrote;
}

/**
 * Consumes and validates a stashed `auto_join` record for `slug`.
 *
 * @param {unknown} slug
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   consume?: boolean;
 *   clearOnMismatch?: boolean;
 *   expectedTierId?: unknown;
 *   expectedEmail?: unknown;
 *   verifiedEmail?: unknown;
 * }} [options]
 * @returns {{ tier_id: string; email: string } | null}
 */
export function consumeMembershipAutoJoinHandoff(slug, options = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const key = buildMembershipAutoJoinStorageKey(cleanSlug);
	const storages = resolveAutoJoinStorages(options.storage);
	if (!key || !storages.length) return null;

	try {
		let raw = null;
		for (const storage of storages) {
			try {
				raw = storage.getItem(key);
				if (raw) break;
			} catch {
				// Try next storage candidate.
			}
		}
		if (!raw) return null;

		const parsed = JSON.parse(raw);
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const expiresAt = Number(parsed?.expires_at || 0);
		if (
			!parsed ||
			typeof parsed !== 'object' ||
			parsed.auto_join !== true ||
			!Number.isFinite(expiresAt) ||
			expiresAt <= now
		) {
			removeKeyFromStorages(storages, key);
			return null;
		}

		const storedSlug = sanitizeParamText(parsed.slug, 120);
		const tier_id = sanitizeParamText(parsed.tier_id, 64);
		const storedDigest = sanitizeParamText(parsed.email_digest, 128).toLowerCase();
		const legacyEmail = sanitizeParamText(parsed.email, 254).toLowerCase();
		if (!tier_id || (storedSlug && storedSlug !== cleanSlug)) {
			removeKeyFromStorages(storages, key);
			return null;
		}

		const expectedTierId = sanitizeParamText(options.expectedTierId ?? '', 64);
		if (expectedTierId && expectedTierId !== tier_id) {
			if (options.clearOnMismatch === true) {
				removeKeyFromStorages(storages, key);
			}
			return null;
		}

		const expectedEmail = sanitizeParamText(
			options.expectedEmail ?? options.verifiedEmail ?? '',
			254
		).toLowerCase();
		if (storedDigest) {
			const candidateDigest = buildAutoJoinEmailDigest(cleanSlug, expectedEmail);
			if (!expectedEmail || candidateDigest !== storedDigest) {
				if (options.clearOnMismatch === true) {
					removeKeyFromStorages(storages, key);
				}
				return null;
			}
		} else if (legacyEmail && (!expectedEmail || expectedEmail !== legacyEmail)) {
			if (options.clearOnMismatch === true) {
				removeKeyFromStorages(storages, key);
			}
			return null;
		}

		if (options.consume !== false) {
			removeKeyFromStorages(storages, key);
		}

		return {
			tier_id,
			email: expectedEmail || legacyEmail
		};
	} catch {
		removeKeyFromStorages(storages, key);
		return null;
	}
}

/**
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
export function clearMembershipAutoJoinHandoff(slug, options = {}) {
	const key = buildMembershipAutoJoinStorageKey(slug);
	const storages = resolveAutoJoinStorages(options.storage);
	if (!key || !storages.length) return;
	removeKeyFromStorages(storages, key);
}

/**
 * Disposes both stashed contact PII and `auto_join` handoff entries for `slug`.
 *
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
export function clearMembershipHandoff(slug, options = {}) {
	clearMembershipContactHandoff(slug, options);
	clearMembershipAutoJoinHandoff(slug, options);
}

/**
 * Extracts the normalized group slug when `returnPath` points at `/groups/[slug]/membership`.
 *
 * @param {unknown} returnPath
 * @returns {string}
 */
export function extractMembershipReturnGroupSlug(returnPath) {
	if (typeof returnPath !== 'string' || !isSafeInternalPath(returnPath)) return '';
	try {
		const parsed = new URL(returnPath, 'https://internal.invalid');
		const match = /^\/groups\/([^/]+)\/membership\/?$/.exec(parsed.pathname);
		if (!match?.[1]) return '';
		const decoded = decodeURIComponent(match[1]);
		if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/')) return '';
		return sanitizeParamText(decoded, 120);
	} catch {
		return '';
	}
}

/**
 * Extracts `<slug>` when `path` targets `/groups/<slug>/membership` (with optional query/hash).
 *
 * @param {unknown} path
 * @returns {string}
 */
export function extractMembershipSlugFromPath(path) {
	return extractMembershipReturnGroupSlug(path);
}

/**
 * Removes any encrypted `membership_handoff` query token from a relative path or URL
 * while preserving selection parameters (`tier`, `interval`, `amount`, `auto_join`) and hash fragments.
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
export function stripMembershipHandoffTokenFromPath(rawPath) {
	if (typeof rawPath !== 'string' || !isSafeInternalPath(rawPath)) return '';
	try {
		const parsed = new URL(rawPath, 'https://internal.invalid');
		parsed.searchParams.delete(MEMBERSHIP_HANDOFF_QUERY_PARAM);
		const candidate = `${parsed.pathname}${parsed.search}${parsed.hash}`;
		return isSafeInternalPath(candidate) ? candidate : parsed.pathname;
	} catch {
		return '';
	}
}

/**
 * Resolves club-scoped contact fields with restored handoff inputs taking
 * priority ahead of existing club-scoped records and global profile defaults.
 *
 * @param {{
 *   handoffContact?: Record<string, any> | null;
 *   stashedContact?: Record<string, any> | null;
 *   scopedContact?: Record<string, any> | null;
 *   globalProfile?: Record<string, any> | null;
 *   fallbackEmail?: unknown;
 * }} [sources]
 * @returns {{ full_name: string | null; email: string | null; phone: string | null }}
 */
export function resolveRestoredMembershipContact({
	handoffContact = null,
	stashedContact = null,
	scopedContact = null,
	globalProfile = null,
	fallbackEmail = null
} = {}) {
	const fullName =
		sanitizeParamText(handoffContact?.full_name ?? handoffContact?.fullName, 120) ||
		sanitizeParamText(stashedContact?.full_name ?? stashedContact?.fullName, 120) ||
		sanitizeParamText(scopedContact?.contact_full_name ?? scopedContact?.full_name, 120) ||
		sanitizeParamText(globalProfile?.full_name, 120) ||
		null;

	const email =
		sanitizeParamText(handoffContact?.email, 254).toLowerCase() ||
		sanitizeParamText(stashedContact?.email, 254).toLowerCase() ||
		sanitizeParamText(scopedContact?.contact_email ?? scopedContact?.email, 254).toLowerCase() ||
		sanitizeParamText(globalProfile?.email, 254).toLowerCase() ||
		sanitizeParamText(fallbackEmail, 254).toLowerCase() ||
		null;

	const phone =
		sanitizeParamText(handoffContact?.phone, 40) ||
		sanitizeParamText(stashedContact?.phone, 40) ||
		sanitizeParamText(scopedContact?.contact_phone ?? scopedContact?.phone, 40) ||
		sanitizeParamText(globalProfile?.phone, 40) ||
		null;

	return {
		full_name: fullName,
		email,
		phone
	};
}

/**
 * Submits the guest magic-link login request (sealing contact PII in the server-encrypted
 * `mh1.*` handoff token) and stashes tab-scoped `sessionStorage` contact + non-PII `auto_join`
 * state ONLY after `/api/v1/auth/login` succeeds. Any validation, network, or HTTP failure
 * disposes previously stashed handoff records so failed submissions never retain PII.
 *
 * @param {{
 *   slug?: unknown;
 *   tierId?: unknown;
 *   billingInterval?: unknown;
 *   customAmount?: unknown;
 *   autoJoin?: boolean;
 *   contact?: {
 *     full_name?: unknown;
 *     fullName?: unknown;
 *     email?: unknown;
 *     phone?: unknown;
 *   };
 *   honeypot?: string;
 *   turnstileToken?: string;
 *   fetchImpl?: typeof fetch;
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [params]
 * @returns {Promise<{ ok: true; email: string; returnTo: string } | { ok: false; error: string }>}
 */
export async function submitMembershipMagicLinkHandoff({
	slug = '',
	tierId = '',
	billingInterval = '',
	customAmount = '',
	autoJoin = false,
	contact = {},
	honeypot = '',
	turnstileToken = '',
	fetchImpl = typeof fetch === 'function' ? fetch : undefined,
	storage,
	now,
	ttlMs
} = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const storageOptions = storage !== undefined ? { storage } : {};
	const normalizedEmail = sanitizeParamText(contact?.email ?? '', 254).toLowerCase();
	if (!cleanSlug || !normalizedEmail || !/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
		if (cleanSlug) clearMembershipHandoff(cleanSlug, storageOptions);
		return { ok: false, error: 'Enter a valid email address.' };
	}

	const returnTo = buildMembershipReturnPath({
		slug: cleanSlug,
		tierId,
		billingInterval,
		customAmount,
		autoJoin
	});
	if (!isSafeInternalPath(returnTo) || returnTo === '/') {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return {
			ok: false,
			error: 'Unable to prepare return link. Please reload and try again.'
		};
	}

	if (typeof fetchImpl !== 'function') {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return { ok: false, error: 'Unable to send magic link right now.' };
	}

	const full_name = sanitizeParamText(contact?.fullName ?? contact?.full_name ?? '', 120);
	const phone = sanitizeParamText(contact?.phone ?? '', 40);

	try {
		const response = await fetchImpl('/api/v1/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				email: normalizedEmail,
				createProfile: true,
				returnTo,
				membershipContact: {
					full_name,
					email: normalizedEmail,
					phone
				},
				honeypot,
				turnstileToken
			})
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			clearMembershipHandoff(cleanSlug, storageOptions);
			return {
				ok: false,
				error: payload?.error || 'Unable to send magic link.'
			};
		}

		stashMembershipContactHandoff(
			cleanSlug,
			{
				fullName: full_name,
				email: normalizedEmail,
				phone,
				authEmail: normalizedEmail
			},
			{
				...(storage !== undefined ? { storage } : {}),
				...(now !== undefined ? { now } : {}),
				...(ttlMs !== undefined ? { ttlMs } : {})
			}
		);
		if (autoJoin) {
			stashMembershipAutoJoinHandoff(
				cleanSlug,
				{
					tierId,
					email: normalizedEmail
				},
				{
					...(storage !== undefined ? { storage } : {}),
					...(now !== undefined ? { now } : {}),
					...(ttlMs !== undefined ? { ttlMs } : {})
				}
			);
		} else {
			clearMembershipAutoJoinHandoff(cleanSlug, storageOptions);
		}

		return {
			ok: true,
			email: normalizedEmail,
			returnTo
		};
	} catch (/** @type {any} */ err) {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return {
			ok: false,
			error: err?.message || 'Unable to send magic link right now.'
		};
	}
}

/**
 * @param {unknown} value
 * @returns {'' | 'month' | 'year'}
 */
function normalizeHandoffInterval(value) {
	const raw = sanitizeParamText(value, 16).toLowerCase();
	if (raw === 'year' || raw === 'annual' || raw === 'yearly') return 'year';
	if (raw === 'month' || raw === 'monthly') return 'month';
	return '';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeHandoffAmount(value) {
	if (value === null || value === undefined) return '';
	const raw = sanitizeParamText(value, 24);
	if (!raw) return '';
	if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(raw)) return '';
	const parsed = Number.parseFloat(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return '';
	return raw;
}

/**
 * Builds the magic-link / sign-in return URL for a club membership page.
 * Intentionally includes ONLY non-PII selection params (`tier`, `interval`, `amount`, `auto_join`);
 * contact details (`name`, `email`, `phone`) must never be placed in URL query strings.
 *
 * @param {{
 *   slug?: unknown;
 *   tierId?: unknown;
 *   billingInterval?: unknown;
 *   customAmount?: unknown;
 *   autoJoin?: unknown;
 * }} [options]
 * @returns {string}
 */
export function buildMembershipReturnPath({
	slug = '',
	tierId = '',
	billingInterval = '',
	customAmount = '',
	autoJoin = false
} = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	if (!cleanSlug) return '/';

	const basePath = `/groups/${encodeURIComponent(cleanSlug)}/membership`;
	if (!isSafeInternalPath(basePath)) return '/';

	const params = new URLSearchParams();
	const cleanTier = sanitizeParamText(tierId, 64);
	const cleanInterval = normalizeHandoffInterval(billingInterval);
	const cleanAmount = normalizeHandoffAmount(customAmount);
	const shouldAutoJoin = autoJoin === true || autoJoin === '1' || autoJoin === 1;

	if (cleanTier) params.set('tier', cleanTier);
	if (cleanInterval) params.set('interval', cleanInterval);
	if (cleanAmount) params.set('amount', cleanAmount);
	if (shouldAutoJoin) params.set('auto_join', '1');

	const query = params.toString();
	const candidate = query ? `${basePath}?${query}` : basePath;
	return isSafeInternalPath(candidate) ? candidate : basePath;
}

/**
 * @param {unknown} input
 * @returns {{ get: (key: string) => string | null } | null}
 */
function coerceSearchParamsLike(input) {
	if (input instanceof URLSearchParams) {
		return input;
	}
	if (typeof input === 'string') {
		const trimmed = input.trim();
		const queryIndex = trimmed.indexOf('?');
		const query = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : trimmed;
		return new URLSearchParams(query);
	}
	if (input && typeof input === 'object' && 'get' in input && typeof input.get === 'function') {
		return /** @type {{ get: (key: string) => string | null }} */ (input);
	}
	return null;
}

/**
 * @param {unknown} input
 * @returns {boolean}
 */
export function hasMembershipAutoJoinParam(input) {
	const params = coerceSearchParamsLike(input);
	if (!params) return false;
	const raw = sanitizeParamText(params.get('auto_join') || '', 8).toLowerCase();
	return raw === '1' || raw === 'true';
}

/**
 * Parses non-PII membership selection query parameters (`tier`, `interval`, `amount`, and optional `auto_join`).
 *
 * @param {unknown} input
 * @returns {{ tier: string; interval: '' | 'month' | 'year'; amount: string; auto_join?: true }}
 */
export function parseMembershipHandoffParams(input) {
	const params = coerceSearchParamsLike(input);
	if (!params) {
		return {
			tier: '',
			interval: '',
			amount: ''
		};
	}

	/** @type {{ tier: string; interval: '' | 'month' | 'year'; amount: string; auto_join?: true }} */
	const parsed = {
		tier: sanitizeParamText(params.get('tier') || '', 64),
		interval: normalizeHandoffInterval(params.get('interval') || ''),
		amount: normalizeHandoffAmount(params.get('amount') ?? params.get('custom_amount') ?? '')
	};
	if (hasMembershipAutoJoinParam(params)) {
		parsed.auto_join = true;
	}
	return parsed;
}

/**
 * @param {unknown} value
 * @returns {'' | 'program' | 'members'}
 */
export function normalizeMembershipManageViewParam(value) {
	const raw = sanitizeParamText(value, 32).toLowerCase();
	if (raw === 'program' || raw === 'setup' || raw === 'tiers' || raw === 'program-and-tiers') {
		return 'program';
	}
	if (raw === 'members' || raw === 'roster') {
		return 'members';
	}
	return '';
}

/**
 * @param {{ requestedView?: unknown; tiers?: Array<Record<string, any>> }} [options]
 * @returns {'program' | 'members'}
 */
export function resolveInitialMembershipManageView({ requestedView = '', tiers = [] } = {}) {
	const explicit = normalizeMembershipManageViewParam(requestedView);
	if (explicit) return explicit;
	const activeTiers = (Array.isArray(tiers) ? tiers : []).filter(
		(tier) => tier && tier.is_active !== false
	);
	return activeTiers.length === 0 ? 'program' : 'members';
}
