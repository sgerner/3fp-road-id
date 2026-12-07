export const SMS_MAX_BODY_LENGTH = 480;
export const SMS_MAX_SEGMENTS = 3;
export const SMS_STOP_FOOTER = ' Reply STOP to opt out.';
export const SMS_CATEGORY_BY_KIND = Object.freeze({
	ride_reminder: 'ride_reminders',
	volunteer_reminder: 'volunteer_reminders',
	admin: 'admin_messages',
	bike_valet: 'bike_valet_messages'
});
export const SMS_CATEGORY_CANCEL_SPECS = Object.freeze([
	Object.freeze({
		category: 'ride_reminders',
		kind: 'ride_reminder',
		reason: 'Cancelled because ride reminders were turned off.'
	}),
	Object.freeze({
		category: 'volunteer_reminders',
		kind: 'volunteer_reminder',
		reason: 'Cancelled because volunteer reminders were turned off.'
	}),
	Object.freeze({
		category: 'admin_messages',
		kind: 'admin',
		reason: 'Cancelled because admin messages were turned off.'
	}),
	Object.freeze({
		category: 'bike_valet_messages',
		kind: 'bike_valet',
		reason: 'Cancelled because bike valet messages were turned off.'
	})
]);

const STOP_KEYWORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'arret']);
const HELP_KEYWORDS = new Set(['help', 'info', 'support']);
const START_KEYWORDS = new Set(['start', 'unstop', 'subscribe']);
const REPLY_STOP_PATTERN = /\breply\s+stop\b/i;
const GSM7_BASIC = new Set(
	Array.from(
		'@\u00a3$\u00a5\u00e8\u00e9\u00f9\u00ec\u00f2\u00c7\n\u00d8\u00f8\r\u00c5\u00e5\u0394_\u03a6\u0393\u039b\u03a9\u03a0\u03a8\u03a3\u0398\u039e\u00c6\u00e6\u00df\u00c9 !"#\u00a4%&\'()*+,-./0123456789:;<=>?\u00a1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00c4\u00d6\u00d1\u00dc\u00a7\u00bfabcdefghijklmnopqrstuvwxyz\u00e4\u00f6\u00f1\u00fc\u00e0'
	)
);
const GSM7_EXTENSION = new Set(['\f', '^', '{', '}', '\\', '[', '~', ']', '|', '\u20ac']);
const LINK_LIKE_PATTERN =
	/(?:https?:\/\/|www\.)[^\s<]+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{2,5})?(?:\/[^\s<]*)?/gi;
const SMS_STATUS_RANK = Object.freeze({
	queued: 0,
	initiated: 1,
	sending: 1,
	sent: 2,
	failed: 3,
	undelivered: 3,
	canceled: 3,
	cancelled: 3,
	delivered: 4
});
function cleanText(value, maxLength = 2000) {
	if (value === null || value === undefined) return '';
	return String(value).split('\u0000').join('').trim().slice(0, maxLength);
}

function gsm7UnitCount(value) {
	let units = 0;
	for (const character of value) {
		if (GSM7_BASIC.has(character)) units += 1;
		else if (GSM7_EXTENSION.has(character)) units += 2;
		else return null;
	}
	return units;
}

function normalizeSmsBodyText(value) {
	return String(value ?? '')
		.replace(/\r\n?/g, '\n')
		.replace(/[ \t]+\n/g, '\n')
		.trim();
}

export function smsSegmentCount(body) {
	const normalized = String(body ?? '');
	if (!normalized) return 0;
	const gsm7Units = gsm7UnitCount(normalized);
	if (gsm7Units !== null) {
		return gsm7Units <= 160 ? 1 : Math.ceil(gsm7Units / 153);
	}
	// JavaScript string length is the UTF-16 code-unit count used by UCS-2
	// segmentation, so astral characters such as emoji correctly consume two.
	return normalized.length <= 70 ? 1 : Math.ceil(normalized.length / 67);
}

export function resolveSmsThreadReplyKind(thread) {
	const bikeValetReference = cleanText(
		thread?.bike_valet_reference ?? thread?.bikeValetReference,
		120
	);
	return bikeValetReference ? 'bike_valet' : 'admin';
}

export function measureSmsBudget(
	value,
	{ appendStopFooter = true, maxSegments = SMS_MAX_SEGMENTS } = {}
) {
	const normalized = normalizeSmsBodyText(value);
	const footerIncluded = Boolean(appendStopFooter) && !REPLY_STOP_PATTERN.test(normalized);
	const outboundBody = normalized
		? footerIncluded
			? `${normalized}${SMS_STOP_FOOTER}`
			: normalized
		: '';
	const messageGsm7Units = gsm7UnitCount(normalized);
	const encoding = messageGsm7Units !== null ? 'GSM-7' : 'UCS-2';
	const singleSegmentUnits = encoding === 'GSM-7' ? 160 : 70;
	const multiSegmentUnits = encoding === 'GSM-7' ? 153 : 67;
	const maxUnits = Math.min(
		maxSegments <= 1 ? singleSegmentUnits : maxSegments * multiSegmentUnits,
		SMS_MAX_BODY_LENGTH
	);
	const footerUnits = footerIncluded ? SMS_STOP_FOOTER.length : 0;
	const messageUnits = messageGsm7Units !== null ? messageGsm7Units : normalized.length;
	const totalUnits = normalized ? messageUnits + footerUnits : 0;
	const maxMessageUnits = Math.max(0, maxUnits - footerUnits);
	const remainingUnits = maxMessageUnits - messageUnits;
	const segments = outboundBody ? smsSegmentCount(outboundBody) : 0;
	const overLimit =
		Boolean(normalized) &&
		(remainingUnits < 0 || outboundBody.length > SMS_MAX_BODY_LENGTH || segments > maxSegments);

	return {
		encoding,
		messageUnits,
		footerUnits,
		totalUnits,
		maxUnits,
		maxMessageUnits,
		remainingUnits,
		segments,
		maxSegments,
		footerIncluded,
		overLimit
	};
}

function assertAllowedLinks(body) {
	const urls = Array.from(String(body).matchAll(LINK_LIKE_PATTERN)).map((match) => match[0]);
	for (const rawUrl of urls) {
		try {
			const cleaned = rawUrl.replace(/[),.!?;:]+$/, '');
			const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
			const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
			if (hostname !== '3fp.org' && !hostname.endsWith('.3fp.org')) {
				throw new Error('SMS messages may only include links to 3fp.org.');
			}
		} catch (error) {
			if (error?.message?.includes('only include links')) throw error;
			throw new Error('SMS messages contain an invalid link.');
		}
	}
}

export function validateSmsBody(value, { appendStopFooter = false } = {}) {
	let body = normalizeSmsBodyText(value);
	if (!body) throw new Error('SMS message cannot be empty.');
	if (body.length > SMS_MAX_BODY_LENGTH) {
		throw new Error(`SMS messages are limited to ${SMS_MAX_BODY_LENGTH} characters.`);
	}
	if (appendStopFooter && !REPLY_STOP_PATTERN.test(body)) {
		body = `${body}${SMS_STOP_FOOTER}`;
	}
	if (body.length > SMS_MAX_BODY_LENGTH) {
		throw new Error(`SMS messages are limited to ${SMS_MAX_BODY_LENGTH} characters.`);
	}
	assertAllowedLinks(body);
	const segments = smsSegmentCount(body);
	if (segments > SMS_MAX_SEGMENTS) {
		throw new Error(`SMS messages are limited to ${SMS_MAX_SEGMENTS} segments.`);
	}
	return { body, segments };
}

/**
 * @param {Record<string, any> | null | undefined} subscription
 * @param {{ kind?: string, phoneE164?: string }} [options]
 */
export function subscriptionAllowsSms(subscription, { kind, phoneE164 } = {}) {
	if (!subscription || subscription.status !== 'active') return false;
	if (phoneE164 && subscription.phone_e164 !== phoneE164) return false;
	const category = kind ? SMS_CATEGORY_BY_KIND[kind] : undefined;
	return !category || subscription[category] === true;
}

/**
 * Computes reply eligibility for a managed SMS thread from its status and
 * latest matching `sms_subscriptions` row.
 * @param {Record<string, any> | null | undefined} thread
 * @param {Record<string, any> | null | undefined} subscription
 * @returns {{
 *   can_reply: boolean,
 *   reason: 'eligible' | 'unsubscribed' | 'paused' | 'blocked' | 'category_disabled' | 'thread_closed' | 'not_subscribed',
 *   subscription_status: string | null,
 *   required_category: string
 * }}
 */
export function resolveSmsThreadReplyEligibility(thread, subscription) {
	const replyKind = resolveSmsThreadReplyKind(thread);
	const requiredCategory = SMS_CATEGORY_BY_KIND[replyKind] || 'admin_messages';
	const threadStatus = cleanText(thread?.status, 40).toLowerCase() || 'open';
	const phoneE164 = cleanText(thread?.phone_e164, 64);
	const rawSubStatus = cleanText(subscription?.status, 40).toLowerCase();
	const subscriptionStatus = rawSubStatus || null;

	if (
		!subscription ||
		(phoneE164 && subscription.phone_e164 && subscription.phone_e164 !== phoneE164)
	) {
		return {
			can_reply: false,
			reason: threadStatus !== 'open' ? 'thread_closed' : 'not_subscribed',
			subscription_status: null,
			required_category: requiredCategory
		};
	}

	if (subscriptionStatus === 'unsubscribed') {
		return {
			can_reply: false,
			reason: 'unsubscribed',
			subscription_status: 'unsubscribed',
			required_category: requiredCategory
		};
	}

	if (subscriptionStatus === 'paused') {
		return {
			can_reply: false,
			reason: 'paused',
			subscription_status: 'paused',
			required_category: requiredCategory
		};
	}

	if (subscriptionStatus === 'blocked') {
		return {
			can_reply: false,
			reason: 'blocked',
			subscription_status: 'blocked',
			required_category: requiredCategory
		};
	}

	if (subscriptionStatus !== 'active') {
		return {
			can_reply: false,
			reason: 'not_subscribed',
			subscription_status: subscriptionStatus,
			required_category: requiredCategory
		};
	}

	if (!subscriptionAllowsSms(subscription, { kind: replyKind, phoneE164 })) {
		return {
			can_reply: false,
			reason: 'category_disabled',
			subscription_status: 'active',
			required_category: requiredCategory
		};
	}

	if (threadStatus !== 'open') {
		return {
			can_reply: false,
			reason: 'thread_closed',
			subscription_status: 'active',
			required_category: requiredCategory
		};
	}

	return {
		can_reply: true,
		reason: 'eligible',
		subscription_status: 'active',
		required_category: requiredCategory
	};
}

/**
 * Maps internal `enqueueSms` rejection codes to plain-language sentences without
 * exposing raw snake_case tokens.
 * @param {string | null | undefined} reason
 * @param {{ kind?: string }} [options]
 * @returns {string}
 */
export function formatSmsRejectionReason(reason, { kind = 'admin' } = {}) {
	const normalized = cleanText(reason, 80).toLowerCase();
	if (normalized === 'not_subscribed') {
		return 'This recipient is not subscribed to 3FP SMS updates. Replies stay disabled until they text START or re-enable SMS updates at 3fp.org/profile#sms.';
	}
	if (normalized === 'category_disabled') {
		const categoryLabel = kind === 'bike_valet' ? 'bike valet SMS messages' : 'admin SMS messages';
		return `This recipient has turned off ${categoryLabel}. They can re-enable that category at 3fp.org/profile#sms.`;
	}
	if (normalized === 'daily_limit') {
		return 'This recipient has reached the daily SMS limit. Try again tomorrow.';
	}
	if (normalized === 'invalid_phone') {
		return 'This conversation does not have a valid mobile number for SMS replies.';
	}
	return 'This SMS reply could not be queued right now.';
}

export function shouldApplySmsStatus(currentStatus, nextStatus) {
	const current = String(currentStatus || '').toLowerCase();
	const next = String(nextStatus || '').toLowerCase();
	if (!next) return false;
	if (!current) return true;
	const currentRank = SMS_STATUS_RANK[current];
	const nextRank = SMS_STATUS_RANK[next];
	if (nextRank === undefined) return currentRank === undefined;
	if (currentRank === undefined) return true;
	return nextRank >= currentRank;
}

export function smsProviderMessageId(payload = {}) {
	return String(
		payload?.id ||
			payload?.message_id ||
			payload?.MessageSid ||
			payload?.message_sid ||
			payload?.sid ||
			''
	)
		.trim()
		.slice(0, 240);
}

export function smsProviderStatus(payload = {}) {
	return String(payload?.status || payload?.MessageStatus || payload?.message_status || '')
		.trim()
		.toLowerCase()
		.slice(0, 80);
}

export function classifySmsKeyword(value) {
	const normalized = cleanText(value, 160).toLowerCase();
	const words = normalized.match(/[a-z]+/g) || [];
	if (words.some((word) => STOP_KEYWORDS.has(word))) return 'stop';
	const keyword = words.join('');
	if (HELP_KEYWORDS.has(keyword) && words.length === 1) return 'help';
	if (START_KEYWORDS.has(keyword) && words.length === 1) return 'start';
	return null;
}

/**
 * @param {{
 *   activityEventId?: string | null,
 *   activityOccurrenceId?: string | null,
 *   volunteerEventId?: string | null,
 *   volunteerSignupId?: string | null,
 *   bikeValetReference?: string | null,
 *   contextKey?: string | null
 * }} [options]
 */
export function buildSmsContextKey({
	activityEventId,
	activityOccurrenceId,
	volunteerEventId,
	volunteerSignupId,
	bikeValetReference,
	contextKey
} = {}) {
	if (contextKey) return cleanText(contextKey, 240);
	if (activityEventId) {
		return `ride:${activityEventId}:${activityOccurrenceId || 'general'}`;
	}
	if (volunteerEventId) {
		return `volunteer:${volunteerEventId}:${volunteerSignupId || 'general'}`;
	}
	if (bikeValetReference) return `bike-valet:${cleanText(bikeValetReference, 120)}`;
	return 'general';
}
