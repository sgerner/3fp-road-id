export const SOCIAL_PLATFORMS = ['facebook', 'instagram'];
export const SOCIAL_ACCOUNT_STATUSES = ['active', 'expired', 'revoked', 'error'];
export const SOCIAL_POST_STATUSES = [
	'draft',
	'scheduled',
	'queued',
	'publishing',
	'published',
	'failed',
	'cancelled'
];
export const SOCIAL_POST_TARGETS = ['page', 'story'];

export const SOCIAL_REPLY_STATUSES = ['draft', 'sending', 'sent', 'failed'];
export const SOCIAL_SCHEDULING_INTERVAL_MINUTES = 15;
export const SOCIAL_MAX_PUBLISH_ATTEMPTS = 3;

const PLATFORM_SET = new Set(SOCIAL_PLATFORMS);
const POST_STATUS_SET = new Set(SOCIAL_POST_STATUSES);
const POST_TARGET_SET = new Set(SOCIAL_POST_TARGETS);

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
export function cleanSocialText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const cleaned = String(value).trim();
	if (!maxLength) return cleaned;
	return cleaned.slice(0, maxLength);
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isSocialPublishDebugEnabled(env = process.env) {
	const value = cleanSocialText(env?.SOCIAL_PUBLISH_DEBUG, 20).toLowerCase();
	return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/**
 * @param {string} event
 * @param {Record<string, any>} [payload]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   logger?: (event: string, payload: Record<string, any>) => void
 * }} [options]
 */
export function logSocialPublishDebug(event, payload = {}, options = {}) {
	if (!isSocialPublishDebugEnabled(options?.env)) return;
	const logger = options?.logger ?? console.info;
	logger(event, payload);
}

export function normalizePlatform(value) {
	const cleaned = cleanSocialText(value).toLowerCase();
	return PLATFORM_SET.has(cleaned) ? cleaned : null;
}

export function normalizePlatforms(value) {
	if (!Array.isArray(value)) return [];
	const seen = new Set();
	/** @type {string[]} */
	const normalized = [];
	for (const entry of value) {
		const platform = normalizePlatform(entry);
		if (!platform || seen.has(platform)) continue;
		seen.add(platform);
		normalized.push(platform);
	}
	return normalized;
}

export function normalizePostStatus(value) {
	const cleaned = cleanSocialText(value).toLowerCase();
	return POST_STATUS_SET.has(cleaned) ? cleaned : null;
}

export function normalizePostTarget(value) {
	const cleaned = cleanSocialText(value).toLowerCase();
	return POST_TARGET_SET.has(cleaned) ? cleaned : 'page';
}

export function safeCaption(value, maxLength = 4000) {
	return cleanSocialText(value).slice(0, maxLength);
}

export function safePrompt(value, maxLength = 3000) {
	return cleanSocialText(value).slice(0, maxLength);
}

export function safeTitle(value, maxLength = 200) {
	const cleaned = cleanSocialText(value).slice(0, maxLength);
	return cleaned || null;
}

export function safeErrorMessage(value, maxLength = 1000) {
	const cleaned = cleanSocialText(value).slice(0, maxLength);
	return cleaned || null;
}
