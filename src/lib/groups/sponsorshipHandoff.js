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
 * @typedef {{
 *   groupId: string;
 *   message: string;
 *   warning: string;
 *   expires_at: number;
 * }} SponsorshipRecoveryRecord
 */

/**
 * In-memory handoff fallback so client-side post-save redirects preserve
 * sponsorship warning and retry state even when `sessionStorage` is disabled,
 * inaccessible (`SecurityError`), or quota-blocked (`QuotaExceededError`).
 *
 * @type {Map<string, SponsorshipRecoveryRecord>}
 */
const memoryHandoffStore = new Map();

/**
 * Clear all in-memory sponsorship recovery entries.
 */
export function clearSponsorshipRecoveryHandoffs() {
	memoryHandoffStore.clear();
}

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
 * @param {StorageLike | null} storage
 * @param {string} key
 */
function safeRemoveStorageKey(storage, key) {
	if (!storage || !key) return;
	try {
		storage.removeItem(key);
	} catch {
		// Ignore storage cleanup errors when storage is disabled or restricted.
	}
}

/**
 * @param {unknown} rawRecord
 * @param {number} now
 * @returns {SponsorshipRecoveryRecord | null}
 */
function validateRecoveryRecord(rawRecord, now) {
	if (!rawRecord || typeof rawRecord !== 'object') return null;
	const record = /** @type {Record<string, unknown>} */ (rawRecord);
	const expiresAt = Number(record.expires_at || 0);
	if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;

	const groupId = sanitizeText(record.groupId, 128);
	const explicitWarning = sanitizeText(record.warning, MAX_WARNING_LENGTH);
	if (!groupId && !explicitWarning) return null;

	return {
		groupId,
		message: sanitizeText(record.message, MAX_NOTE_LENGTH),
		warning: explicitWarning || 'Unable to send sponsorship request right now.',
		expires_at: expiresAt
	};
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
	if (!key) return false;

	const storage = resolveSessionStorage(options.storage);
	const groupId = sanitizeText(payload?.groupId, 128);
	const message = sanitizeText(payload?.message, MAX_NOTE_LENGTH);
	const explicitWarning = sanitizeText(payload?.warning, MAX_WARNING_LENGTH);
	const warning = explicitWarning || 'Unable to send sponsorship request right now.';

	if (!groupId && !explicitWarning) {
		memoryHandoffStore.delete(key);
		safeRemoveStorageKey(storage, key);
		return false;
	}

	const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
	const ttlMs =
		Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
			? Number(options.ttlMs)
			: SPONSORSHIP_RECOVERY_TTL_MS;
	const entry = {
		groupId,
		message,
		warning,
		expires_at: now + ttlMs
	};

	memoryHandoffStore.set(key, entry);

	if (storage) {
		try {
			storage.setItem(key, JSON.stringify(entry));
		} catch {
			// Evict any stale entry if possible; in-memory handoff stays active.
			safeRemoveStorageKey(storage, key);
		}
	}

	return true;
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
	if (!key) return null;

	const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
	const shouldConsume = options.consume !== false;
	const storage = resolveSessionStorage(options.storage);

	const rawMemory = memoryHandoffStore.get(key) ?? null;
	const validMemory = validateRecoveryRecord(rawMemory, now);
	if (rawMemory && !validMemory) {
		memoryHandoffStore.delete(key);
	}

	/** @type {SponsorshipRecoveryRecord | null} */
	let validStorage = null;
	if (storage) {
		try {
			const raw = storage.getItem(key);
			if (raw) {
				validStorage = validateRecoveryRecord(JSON.parse(raw), now);
				if (!validStorage) {
					safeRemoveStorageKey(storage, key);
				}
			}
		} catch {
			validStorage = null;
			safeRemoveStorageKey(storage, key);
		}
	}

	const resolved =
		validMemory && validStorage
			? validMemory.expires_at >= validStorage.expires_at
				? validMemory
				: validStorage
			: validMemory || validStorage;

	if (!resolved) {
		return null;
	}

	if (shouldConsume) {
		memoryHandoffStore.delete(key);
		safeRemoveStorageKey(storage, key);
	}

	return {
		groupId: resolved.groupId,
		message: resolved.message,
		warning: resolved.warning
	};
}
