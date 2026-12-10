export const PROGRAM_CONTRIBUTION_MODES = new Set(['paid', 'donation']);

export const ALLOWED_FORM_FIELD_TYPES = new Set([
	'text',
	'textarea',
	'email',
	'phone',
	'number',
	'select',
	'multiselect',
	'checkbox',
	'date'
]);

export const ACTIVE_MEMBERSHIP_STATUSES = ['active', 'past_due', 'paused'];

export const ACTIVE_MEMBERSHIP_STATUS_SET = new Set(ACTIVE_MEMBERSHIP_STATUSES);

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
export function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string | null}
 */
export function cleanNullableText(value, maxLength = 0) {
	const cleaned = cleanText(value, maxLength);
	return cleaned || null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeEmail(value) {
	const cleaned = cleanText(value, 320).toLowerCase();
	if (!cleaned) return '';
	return /^\S+@\S+\.\S+$/.test(cleaned) ? cleaned : '';
}

/**
 * @param {unknown} value
 * @param {boolean} [fallback]
 * @returns {boolean}
 */
export function normalizeBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (value === 'true' || value === '1' || value === 1) return true;
	if (value === 'false' || value === '0' || value === 0) return false;
	return fallback;
}

/**
 * @template [T=null]
 * @param {unknown} value
 * @param {T} [fallback]
 * @returns {number | T}
 */
export function normalizeInteger(value, fallback = /** @type {any} */ (null)) {
	if (value === null || value === undefined || value === '') return fallback;
	const parsed = Number.parseInt(String(value), 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeNullableAmountCents(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number.parseInt(String(value), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return null;
	return parsed;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCurrency(value) {
	const cleaned = cleanText(value || 'usd', 10).toLowerCase();
	return cleaned || 'usd';
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function normalizeContributionMode(value, fallback = 'donation') {
	const cleaned = cleanText(value || '', 32).toLowerCase();
	if (cleaned === 'none') return 'donation';
	if (cleaned === 'required_fee') return 'paid';
	if (PROGRAM_CONTRIBUTION_MODES.has(cleaned)) return cleaned;
	return fallback;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function extractStripeObjectId(value) {
	if (!value) return null;
	if (typeof value === 'string') return cleanNullableText(value, 255);
	if (typeof value === 'object') {
		return cleanNullableText(/** @type {{ id?: unknown }} */ (value).id, 255);
	}
	return null;
}
