const DEFAULT_CAPTION_EXCERPT_MAX_LENGTH = 80;

/**
 * Collapse consecutive whitespace and trim a string value.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeText(value) {
	return String(value ?? '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Truncate text to a maximum length, appending an ellipsis when trimmed.
 * @param {string} text
 * @param {number} [maxLength]
 * @returns {string}
 */
function truncateExcerpt(text, maxLength = DEFAULT_CAPTION_EXCERPT_MAX_LENGTH) {
	if (!text || text.length <= maxLength) return text;
	const limit = Math.max(1, maxLength - 1);
	const sliced = text.slice(0, limit).trimEnd();
	return `${sliced}…`;
}

/**
 * Resolve a clean group name from either a group object or raw string.
 * @param {string | Record<string, any> | null | undefined} groupOrName
 * @param {string} [fallback]
 * @returns {string}
 */
export function resolveGroupActionName(groupOrName, fallback = 'Untitled group') {
	const rawName = typeof groupOrName === 'string' ? groupOrName : groupOrName?.name;
	const normalized = normalizeText(rawName);
	return normalized || fallback;
}

/**
 * Build an accessible label for a group card action control that starts with its visible text.
 * Examples:
 * - buildGroupActionLabel('View', { name: 'Tempe Bicycle Action Group' }) -> 'View Tempe Bicycle Action Group'
 * - buildGroupActionLabel('Manage', { name: 'Tempe Bicycle Action Group' }) -> 'Manage Tempe Bicycle Action Group'
 * - buildGroupActionLabel('Republish Group', { name: 'Hidden Spokes' }) -> 'Republish Group: Hidden Spokes'
 *
 * @param {string} actionText
 * @param {string | Record<string, any> | null | undefined} groupOrName
 * @returns {string}
 */
export function buildGroupActionLabel(actionText, groupOrName) {
	const cleanAction = normalizeText(actionText) || 'Open';
	const groupName = resolveGroupActionName(groupOrName);
	if (/\bgroup$/i.test(cleanAction)) {
		return `${cleanAction}: ${groupName}`;
	}
	return `${cleanAction} ${groupName}`;
}

/**
 * Format an Instagram post timestamp deterministically in UTC for accessible labels.
 * @param {Record<string, any> | null | undefined} post
 * @returns {string}
 */
export function formatInstagramPostDate(post) {
	const raw = post?.timestamp ?? post?.date ?? '';
	if (!raw) return '';
	const date = raw instanceof Date ? raw : new Date(raw);
	if (Number.isNaN(date.getTime())) return '';
	return new Intl.DateTimeFormat('en-US', {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		timeZone: 'UTC'
	}).format(date);
}

/**
 * Build a unique accessible label for an Instagram post card or embed.
 * Uses a trimmed caption excerpt when available, falling back to the formatted post date
 * and 1-based card index when a caption is missing.
 *
 * @param {Record<string, any> | null | undefined} post
 * @param {number} [index]
 * @param {{ maxCaptionLength?: number }} [options]
 * @returns {string}
 */
export function buildInstagramPostLabel(
	post,
	index = 0,
	{ maxCaptionLength = DEFAULT_CAPTION_EXCERPT_MAX_LENGTH } = {}
) {
	const position = Number.isInteger(index) && index >= 0 ? index + 1 : 1;
	const caption = normalizeText(post?.caption);
	if (caption && caption.toLowerCase() !== 'instagram post') {
		return `Instagram post: ${truncateExcerpt(caption, maxCaptionLength)}`;
	}
	const formattedDate = formatInstagramPostDate(post);
	if (formattedDate) {
		return `Instagram post ${position} from ${formattedDate}`;
	}
	return `Instagram post ${position}`;
}

/**
 * Build an accessible link label for an Instagram post action that begins with the visible link text.
 *
 * @param {string} actionText
 * @param {Record<string, any> | null | undefined} post
 * @param {number} [index]
 * @param {{ maxCaptionLength?: number }} [options]
 * @returns {string}
 */
export function buildInstagramPostLinkLabel(actionText, post, index = 0, options = {}) {
	const cleanAction = normalizeText(actionText);
	const postLabel = buildInstagramPostLabel(post, index, options);
	if (!cleanAction) return postLabel;
	if (/instagram/i.test(cleanAction)) {
		const detail = postLabel.replace(/^Instagram\s+/i, '');
		const trimmedDetail = detail.replace(/^post:\s*/i, '');
		return `${cleanAction}: ${trimmedDetail}`;
	}
	return `${cleanAction} ${postLabel}`;
}
