import crypto from 'node:crypto';
import * as env from '$app/env/private';

export const MEMBER_UNSUBSCRIBE_TOKEN_PREFIX = 'm_';

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function resolveUnsubscribeSecret(secretOverride = '') {
	const candidate =
		cleanText(secretOverride) ||
		cleanText(process.env.EMAIL_UNSUBSCRIBE_SECRET) ||
		cleanText(env.SUPABASE_SERVICE_ROLE_KEY) ||
		cleanText(env.CRON_SECRET) ||
		cleanText(env.MEMBERSHIP_EMAIL_CRON_SECRET);
	return candidate;
}

/**
 * Creates an HMAC-signed token allowing a group member to opt out of campaigns for a specific group via POST confirmation.
 * @param {{ groupId: string, groupSlug: string, userId?: string | null, email?: string | null }} payload
 * @param {{ secret?: string }} [options]
 */
export function createMemberCampaignUnsubscribeToken(
	{ groupId, groupSlug, userId = '', email = '' },
	{ secret = '' } = {}
) {
	const gid = cleanText(groupId);
	const slug = cleanText(groupSlug).toLowerCase();
	const uid = cleanText(userId);
	const em = cleanText(email).toLowerCase();
	const signingSecret = resolveUnsubscribeSecret(secret);
	if (!gid || !slug || (!uid && !em) || !signingSecret) {
		return '';
	}

	const claims = JSON.stringify({
		v: 1,
		gid,
		slug,
		...(uid ? { uid } : {}),
		...(em ? { em } : {})
	});
	const encodedPayload = Buffer.from(claims, 'utf8').toString('base64url');
	const signature = crypto
		.createHmac('sha256', signingSecret)
		.update(`member-campaign-unsub:${encodedPayload}`)
		.digest('base64url');

	return `${MEMBER_UNSUBSCRIBE_TOKEN_PREFIX}${encodedPayload}.${signature}`;
}

/**
 * Verifies an HMAC-signed member campaign unsubscribe token.
 * @param {string | null | undefined} token
 * @param {{ expectedGroupSlug?: string, secret?: string }} [options]
 */
export function verifyMemberCampaignUnsubscribeToken(
	token,
	{ expectedGroupSlug = '', secret = '' } = {}
) {
	const raw = cleanText(token);
	if (!raw.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX)) {
		return { valid: false };
	}

	const signingSecret = resolveUnsubscribeSecret(secret);
	if (!signingSecret) {
		return { valid: false };
	}

	const withoutPrefix = raw.slice(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX.length);
	const dotIndex = withoutPrefix.indexOf('.');
	if (dotIndex <= 0 || dotIndex !== withoutPrefix.lastIndexOf('.')) {
		return { valid: false };
	}

	const encodedPayload = withoutPrefix.slice(0, dotIndex);
	const providedSig = withoutPrefix.slice(dotIndex + 1);
	if (!encodedPayload || !providedSig) {
		return { valid: false };
	}

	const expectedSig = crypto
		.createHmac('sha256', signingSecret)
		.update(`member-campaign-unsub:${encodedPayload}`)
		.digest('base64url');

	const left = Buffer.from(providedSig, 'utf8');
	const right = Buffer.from(expectedSig, 'utf8');
	if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
		return { valid: false };
	}

	try {
		const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
		const groupId = cleanText(parsed?.gid);
		const groupSlug = cleanText(parsed?.slug).toLowerCase();
		const userId = cleanText(parsed?.uid);
		const email = cleanText(parsed?.em).toLowerCase();
		if (parsed?.v !== 1 || !groupId || !groupSlug || (!userId && !email)) {
			return { valid: false };
		}
		const normalizedExpectedSlug = cleanText(expectedGroupSlug).toLowerCase();
		if (normalizedExpectedSlug && groupSlug !== normalizedExpectedSlug) {
			return { valid: false };
		}
		return {
			valid: true,
			groupId,
			groupSlug,
			userId: userId || null,
			email: email || null
		};
	} catch {
		return { valid: false };
	}
}

/**
 * @param {any} profileRow
 * @param {string} groupId
 */
export function isMemberOptedOutOfGroupCampaigns(profileRow, groupId) {
	const gid = cleanText(groupId);
	if (!gid) return false;
	const prefs = profileRow?.metadata?.notification_preferences?.membership_campaign_emails;
	return Boolean(prefs && typeof prefs === 'object' && prefs[gid] === false);
}

/**
 * @param {any} existingMetadata
 * @param {string} groupId
 */
export function applyMemberGroupCampaignOptOut(existingMetadata, groupId) {
	const gid = cleanText(groupId);
	const metadata =
		existingMetadata && typeof existingMetadata === 'object' && !Array.isArray(existingMetadata)
			? { ...existingMetadata }
			: {};
	const notificationPrefs =
		metadata.notification_preferences &&
		typeof metadata.notification_preferences === 'object' &&
		!Array.isArray(metadata.notification_preferences)
			? { ...metadata.notification_preferences }
			: {};
	const campaignPrefs =
		notificationPrefs.membership_campaign_emails &&
		typeof notificationPrefs.membership_campaign_emails === 'object' &&
		!Array.isArray(notificationPrefs.membership_campaign_emails)
			? { ...notificationPrefs.membership_campaign_emails }
			: {};
	campaignPrefs[gid] = false;
	notificationPrefs.membership_campaign_emails = campaignPrefs;
	metadata.notification_preferences = notificationPrefs;
	return metadata;
}
