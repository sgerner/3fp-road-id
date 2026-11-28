export const SPONSORSHIP_RECOVERY_TTL_MS = 30 * 60 * 1000;
const SPONSORSHIP_RECOVERY_STORAGE_PREFIX = '3fp:sponsorship_recovery:';
const MAX_WARNING_LENGTH = 500;
const MAX_NOTE_LENGTH = 1000;

/**
 * @typedef {{
 *   getItem: (key: string) => string | null;
 *   setItem: (key: string, value: string) => void;
 *   removeItem: (key: string) => void;
 * }} StorageLike
 */

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeText(value, maxLength = 1000) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	return maxLength > 0 ? trimmed.slice(0, maxLength) : trimmed;
}

/**
 * @param {StorageLike | null | undefined} [storageOverride]
 * @returns {StorageLike | null}
 */
function resolveSessionStorage(storageOverride) {
	if (storageOverride !== undefined) return storageOverride || null;
	if (typeof window === 'undefined') return null;
	try {
		return window.sessionStorage || null;
	} catch {
		return null;
	}
}

/**
 * @param {unknown} eventType
 * @param {unknown} slug
 * @returns {string}
 */
export function buildSponsorshipRecoveryStorageKey(eventType, slug) {
	const normalizedType = sanitizeText(eventType, 32).toLowerCase();
	const normalizedSlug = sanitizeText(slug, 160);
	if ((normalizedType !== 'ride' && normalizedType !== 'volunteer') || !normalizedSlug) {
		return '';
	}
	return `${SPONSORSHIP_RECOVERY_STORAGE_PREFIX}${normalizedType}:${normalizedSlug}`;
}

/**
 * @param {unknown} eventType
 * @param {unknown} slug
 * @param {{
 *   groupId?: unknown;
 *   message?: unknown;
 *   warning?: unknown;
 * }} [payload]
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [options]
 * @returns {boolean}
 */
export function stashSponsorshipRecoveryHandoff(eventType, slug, payload = {}, options = {}) {
	const key = buildSponsorshipRecoveryStorageKey(eventType, slug);
	const storage = resolveSessionStorage(options.storage);
	if (!key || !storage) return false;

	const groupId = sanitizeText(payload?.groupId, 128);
	const message = sanitizeText(payload?.message, MAX_NOTE_LENGTH);
	const warning =
		sanitizeText(payload?.warning, MAX_WARNING_LENGTH) ||
		'Unable to send sponsorship request right now.';

	try {
		if (!groupId) {
			storage.removeItem(key);
			return false;
		}
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const ttlMs =
			Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
				? Number(options.ttlMs)
				: SPONSORSHIP_RECOVERY_TTL_MS;
		storage.setItem(
			key,
			JSON.stringify({
				groupId,
				message,
				warning,
				expires_at: now + ttlMs
			})
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {unknown} eventType
 * @param {unknown} slug
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   consume?: boolean;
 * }} [options]
 * @returns {{ groupId: string; message: string; warning: string } | null}
 */
export function consumeSponsorshipRecoveryHandoff(eventType, slug, options = {}) {
	const key = buildSponsorshipRecoveryStorageKey(eventType, slug);
	const storage = resolveSessionStorage(options.storage);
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

		if (options.consume !== false) {
			storage.removeItem(key);
		}

		const groupId = sanitizeText(parsed.groupId, 128);
		if (!groupId) return null;

		const message = sanitizeText(parsed.message, MAX_NOTE_LENGTH);
		const warning =
			sanitizeText(parsed.warning, MAX_WARNING_LENGTH) ||
			'Unable to send sponsorship request right now.';

		return { groupId, message, warning };
	} catch {
		try {
			storage.removeItem(key);
		} catch {
			// Ignore storage cleanup errors.
		}
		return null;
	}
}
