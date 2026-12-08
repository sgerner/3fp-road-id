import { sendServerEmail as sendEmail } from '#lib/server/email';
import { resolveVerifiedSession } from '#lib/server/session';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { getStripeClient, resolvePublicBaseUrl } from '#lib/server/stripe';
import { getGroupEmailSenderConfig, sendGroupManagedEmail } from '#lib/server/groupEmailDomains';
import {
	createSafeEmailHtmlContext,
	escapeEmailHtmlValue,
	safeEmailHref
} from '#lib/server/emailTemplate';
import {
	claimEmailCampaign,
	recoverStaleEmailCampaignClaims,
	renewEmailCampaignClaim,
	resolveEmailCampaignFinalStatus
} from '#lib/server/emailCampaignState';
import { PUBLIC_URL_BASE } from '$app/env/public';
import { MAX_EMAIL_HTML_LENGTH, injectCampaignRecipientFooter } from '#lib/groups/emailEditor';
import {
	createMemberCampaignUnsubscribeToken,
	isMemberOptedOutOfGroupCampaigns
} from '#lib/server/emailUnsubscribeTokens';
import { getGroupStripeBillingGuard } from '#lib/server/groupStripeConnection';
import { compareIsoTimestamps, resolveEarliestFutureOccurrence } from '#lib/server/rideDirectory';
import {
	buildViewerStripeConnection,
	getPublicMembershipProgram,
	resolveMembershipProgramForViewer
} from '#lib/server/groupMembershipPublic';
import {
	buildTierCreatePayload,
	buildTierUpdatePayload,
	ensureUserGlobalProfileDefaults,
	executeUnifiedProgramAndTiersSave,
	extractScopedContactColumns,
	insertWithScopedContactFallback,
	isMissingScopedContactColumnError,
	mergeScopedMemberContact,
	normalizeFormFieldOptions,
	stripScopedContactColumns,
	syncProgramDefaultTier,
	updateExistingMembershipContactWithFallback
} from '#lib/server/membershipProgramAndContacts.js';
import {
	buildMembershipTierTemplateKey,
	DEFAULT_MEMBERSHIP_TIER_TEMPLATES
} from '#lib/groups/membershipTemplates.js';
import { DEFAULT_MEMBERSHIP_POLICY_MARKDOWN } from '#lib/groups/membershipFlowModel.js';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots';
import { getGroupClaimStatus } from '#lib/server/groupClaimStatus';
import {
	claimMembershipPaymentTransition,
	completeMembershipPaymentTransition,
	deriveMembershipPaymentKey,
	finalizeZeroMembershipTransition,
	hasActiveWinnerSupersedingSubscription,
	hasWinnerSupersedingSubscription,
	loadExistingMembershipPaymentTransition,
	loadLatestCompletedWinnerTransition,
	loadMembershipPredecessorSnapshot,
	parseOptionalSequence,
	reconcileLosingMembershipPayment,
	releaseZeroMembershipTransition,
	reserveZeroMembershipTransition
} from '#lib/server/membershipPaymentTransitions.js';

const MANAGER_ROLES = ['owner', 'admin'];
const DEFAULT_POLICY_MARKDOWN = DEFAULT_MEMBERSHIP_POLICY_MARKDOWN;

const DEFAULT_PROGRAM = {
	enabled: false,
	access_mode: 'public',
	cta_label: 'Follow',
	contribution_mode: 'donation',
	policy_markdown: DEFAULT_POLICY_MARKDOWN,
	policy_version: 1,
	policy_updated_at: null,
	default_tier_id: null
};

const PROGRAM_CONTRIBUTION_MODES = new Set(['paid', 'donation']);
const INTERVAL_UNITS = new Set(['month', 'year']);
const APPLICATION_STATUSES = new Set([
	'submitted',
	'under_review',
	'approved',
	'rejected',
	'withdrawn',
	'payment_pending',
	'completed'
]);
const MEMBERSHIP_STATUSES = new Set(['active', 'past_due', 'cancelled', 'expired', 'paused']);
const DEFAULT_APPLICATION_FIELDS = [
	{
		field_type: 'textarea',
		label: 'What got you interested in joining us?',
		help_text: 'Optional, but helpful for organizers.',
		required: false,
		sort_order: 10
	}
];

function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

function cleanNullableText(value, maxLength = 0) {
	const cleaned = cleanText(value, maxLength);
	return cleaned || null;
}

function normalizeBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (value === 'true' || value === '1' || value === 1) return true;
	if (value === 'false' || value === '0' || value === 0) return false;
	return fallback;
}

/**
 * @template [T=null]
 * @param {any} value
 * @param {T} [fallback]
 * @returns {number | T}
 */
function normalizeInteger(value, fallback = /** @type {any} */ (null)) {
	if (value === null || value === undefined || value === '') return fallback;
	const parsed = Number.parseInt(String(value), 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * @template [T=null]
 * @param {any} value
 * @param {T} [fallback]
 * @returns {string | T}
 */
function normalizeTimestamp(value, fallback = /** @type {any} */ (null)) {
	if (!value) return fallback;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return fallback;
	return date.toISOString();
}

function normalizeCurrency(value) {
	const cleaned = cleanText(value || 'usd', 10).toLowerCase();
	return cleaned || 'usd';
}

function normalizeContributionMode(value, fallback = 'donation') {
	const cleaned = cleanText(value || '', 32).toLowerCase();
	if (cleaned === 'none') return 'donation';
	if (cleaned === 'required_fee') return 'paid';
	if (PROGRAM_CONTRIBUTION_MODES.has(cleaned)) return cleaned;
	return fallback;
}

function normalizeAmountCents(value, fallback = 0) {
	const parsed = Number.parseInt(String(value ?? fallback), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return parsed;
}

function normalizeNullableAmountCents(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number.parseInt(String(value), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return null;
	return parsed;
}

/**
 * @param {any} tier
 * @param {string | null} [requestedInterval]
 */
function resolveTierBillingInterval(tier, requestedInterval = null) {
	const normalizedRequested = cleanText(requestedInterval || '', 16).toLowerCase();
	const monthlyAmount = normalizeNullableAmountCents(
		tier?.monthly_amount_cents ?? tier?.amount_cents
	);
	const annualAmount = normalizeNullableAmountCents(tier?.annual_amount_cents);
	const monthlyAvailable = monthlyAmount !== null || tier?.allow_custom_amount === true;
	const annualAvailable = annualAmount !== null || tier?.allow_custom_amount === true;

	if (normalizedRequested === 'year' && annualAvailable) return 'year';
	if (normalizedRequested === 'month' && monthlyAvailable) return 'month';
	if (monthlyAvailable) return 'month';
	if (annualAvailable) return 'year';
	return null;
}

function resolveTierAmountByInterval(tier, intervalUnit) {
	if (intervalUnit === 'year') return normalizeNullableAmountCents(tier?.annual_amount_cents);
	if (intervalUnit === 'month')
		return normalizeNullableAmountCents(tier?.monthly_amount_cents ?? tier?.amount_cents);
	return null;
}

function normalizeCustomAmountCents(value, minimumCents = 0) {
	const parsed = Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(parsed)) return null;
	if (parsed < minimumCents) return null;
	return parsed;
}

function plusInterval(fromDate, intervalUnit, intervalCount) {
	const base = new Date(fromDate);
	const safeCount = Number.isFinite(intervalCount) && intervalCount > 0 ? intervalCount : 1;
	if (intervalUnit === 'week') {
		base.setUTCDate(base.getUTCDate() + 7 * safeCount);
		return base;
	}
	if (intervalUnit === 'year') {
		base.setUTCFullYear(base.getUTCFullYear() + safeCount);
		return base;
	}
	base.setUTCMonth(base.getUTCMonth() + safeCount);
	return base;
}

function calculateRenewalDate(tier, fromDate = new Date()) {
	if (!tier || tier.billing_type !== 'recurring') return null;
	if (!INTERVAL_UNITS.has(tier.interval_unit || '')) return null;
	const count = normalizeInteger(tier.interval_count, 1) || 1;
	return plusInterval(fromDate, tier.interval_unit, count).toISOString();
}

function firstNameFromProfile(profile) {
	const full = cleanText(profile?.full_name || '', 120);
	if (!full) return 'Member';
	const [first] = full.split(/\s+/);
	return first || 'Member';
}

function sanitizeEmail(value) {
	const cleaned = cleanText(value, 320).toLowerCase();
	if (!cleaned) return '';
	return /^\S+@\S+\.\S+$/.test(cleaned) ? cleaned : '';
}

function formatDate(value) {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	return new Intl.DateTimeFormat('en-US', {
		year: 'numeric',
		month: 'short',
		day: 'numeric'
	}).format(date);
}

function stripHtml(input) {
	if (!input) return '';
	return String(input)
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function renderTemplate(input, context) {
	if (!input) return '';
	let rendered = String(input);
	for (const [key, value] of Object.entries(context || {})) {
		const token = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi');
		rendered = rendered.replace(token, value ?? '');
	}
	return rendered;
}

function toIsoNow() {
	return new Date().toISOString();
}

function resolveAbsoluteUrl(path, requestUrl = null) {
	const base = String(
		PUBLIC_URL_BASE || process.env.PUBLIC_URL_BASE || resolvePublicBaseUrl(requestUrl) || ''
	)
		.trim()
		.replace(/\/+$/, '');
	const route = `/${String(path || '').replace(/^\/+/, '')}`;
	return base ? `${base}${route}` : route;
}

function normalizeProfileMetadata(existing) {
	if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return {};
	return { ...existing };
}

export function isOwnerPaymentEmailsEnabled(metadata, groupId) {
	const prefs =
		metadata &&
		typeof metadata === 'object' &&
		metadata.notification_preferences &&
		typeof metadata.notification_preferences === 'object'
			? metadata.notification_preferences
			: null;
	if (!prefs) return true;
	const paymentPrefs =
		prefs.membership_owner_payment_emails &&
		typeof prefs.membership_owner_payment_emails === 'object'
			? prefs.membership_owner_payment_emails
			: null;
	if (!paymentPrefs) return true;
	const groupPref = paymentPrefs[groupId];
	if (groupPref === false) return false;
	return true;
}

function ownerPaymentEmailsEnabled(metadata, groupId) {
	return isOwnerPaymentEmailsEnabled(metadata, groupId);
}

/**
 * @param {{
 *   cookies: any,
 *   groupSlug: string,
 *   serviceSupabase?: any,
 *   resolveSessionImpl?: typeof resolveVerifiedSession
 * }} options
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | {
 *       ok: true,
 *       data: {
 *         group: { id: string, slug: string, name: string },
 *         isAuthenticated: boolean,
 *         isOwner: boolean,
 *         paymentEmailsEnabled: boolean | null,
 *         studioHref: string
 *       }
 *     }
 * >}
 */
export async function loadGroupOwnerPaymentEmailStatus({
	cookies,
	groupSlug,
	serviceSupabase = undefined,
	resolveSessionImpl = resolveVerifiedSession
}) {
	const resolvedService =
		serviceSupabase !== undefined ? serviceSupabase : createServiceSupabaseClient();
	if (!resolvedService) {
		return {
			ok: false,
			status: 503,
			error: 'Email preferences are temporarily unavailable.'
		};
	}

	const slug = cleanText(groupSlug, 120);
	if (!slug) {
		return { ok: false, status: 404, error: 'Group not found.' };
	}

	const { data: group, error: groupError } = await resolvedService
		.from('groups')
		.select('id,slug,name')
		.eq('slug', slug)
		.maybeSingle();
	if (groupError) {
		return {
			ok: false,
			status: 503,
			error: 'Email preferences are temporarily unavailable.'
		};
	}
	if (!group?.id) {
		return { ok: false, status: 404, error: 'Group not found.' };
	}

	const studioHref = `/groups/${encodeURIComponent(group.slug)}/manage/membership?view=program`;
	const { accessToken, user } = await resolveSessionImpl(cookies);
	if (!accessToken || !user?.id) {
		return {
			ok: true,
			data: {
				group: { id: group.id, slug: group.slug, name: group.name },
				isAuthenticated: false,
				isOwner: false,
				paymentEmailsEnabled: null,
				studioHref
			}
		};
	}

	const { data: membership, error: memberError } = await resolvedService
		.from('group_members')
		.select('user_id,role')
		.eq('group_id', group.id)
		.eq('user_id', user.id)
		.eq('role', 'owner')
		.maybeSingle();
	if (memberError) {
		return {
			ok: false,
			status: 503,
			error: 'Email preferences are temporarily unavailable.'
		};
	}

	const isOwner = Boolean(membership?.user_id);
	if (!isOwner) {
		return {
			ok: true,
			data: {
				group: { id: group.id, slug: group.slug, name: group.name },
				isAuthenticated: true,
				isOwner: false,
				paymentEmailsEnabled: null,
				studioHref
			}
		};
	}

	const { data: profile, error: profileError } = await resolvedService
		.from('profiles')
		.select('user_id,metadata')
		.eq('user_id', user.id)
		.maybeSingle();
	if (profileError) {
		return {
			ok: false,
			status: 503,
			error: 'Email preferences are temporarily unavailable.'
		};
	}

	return {
		ok: true,
		data: {
			group: { id: group.id, slug: group.slug, name: group.name },
			isAuthenticated: true,
			isOwner: true,
			paymentEmailsEnabled: isOwnerPaymentEmailsEnabled(profile?.metadata, group.id),
			studioHref
		}
	};
}

/**
 * @param {{
 *   cookies: any,
 *   groupSlug: string,
 *   enabled?: boolean | null,
 *   serviceSupabase?: any,
 *   resolveSessionImpl?: typeof resolveVerifiedSession
 * }} options
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | {
 *       ok: true,
 *       data: {
 *         group: { id: string, slug: string, name: string },
 *         enabled: boolean,
 *         paymentEmailsEnabled: boolean,
 *         owner_payment_emails_enabled: boolean,
 *         unsubscribed: boolean
 *       }
 *     }
 * >}
 */
export async function setGroupOwnerPaymentEmailsPreference({
	cookies,
	groupSlug,
	enabled = null,
	serviceSupabase = undefined,
	resolveSessionImpl = resolveVerifiedSession
}) {
	const { accessToken, user } = await resolveSessionImpl(cookies);
	if (!accessToken || !user?.id) {
		return { ok: false, status: 401, error: 'Sign in to change your email preferences.' };
	}

	const resolvedService =
		serviceSupabase !== undefined ? serviceSupabase : createServiceSupabaseClient();
	if (!resolvedService) {
		return { ok: false, status: 503, error: 'Email preferences are temporarily unavailable.' };
	}

	const slug = cleanText(groupSlug, 120);
	if (!slug) {
		return { ok: false, status: 404, error: 'Group not found.' };
	}

	const { data: group, error: groupError } = await resolvedService
		.from('groups')
		.select('id,slug,name')
		.eq('slug', slug)
		.maybeSingle();
	if (groupError) {
		return { ok: false, status: 503, error: 'Email preferences are temporarily unavailable.' };
	}
	if (!group?.id) {
		return { ok: false, status: 404, error: 'Group not found.' };
	}

	const { data: membership, error: memberError } = await resolvedService
		.from('group_members')
		.select('user_id,role')
		.eq('group_id', group.id)
		.eq('user_id', user.id)
		.eq('role', 'owner')
		.maybeSingle();
	if (memberError) {
		return { ok: false, status: 503, error: 'Email preferences are temporarily unavailable.' };
	}
	if (!membership?.user_id) {
		return { ok: false, status: 403, error: 'Only group owners can change this email preference.' };
	}

	const { data: profile, error: profileError } = await resolvedService
		.from('profiles')
		.select('user_id,metadata')
		.eq('user_id', user.id)
		.maybeSingle();
	if (profileError) {
		return { ok: false, status: 503, error: 'Email preferences are temporarily unavailable.' };
	}

	const currentEnabled = isOwnerPaymentEmailsEnabled(profile?.metadata, group.id);
	const nextEnabled = typeof enabled === 'boolean' ? enabled : !currentEnabled;

	const metadata = normalizeProfileMetadata(profile?.metadata);
	if (!metadata.notification_preferences || typeof metadata.notification_preferences !== 'object') {
		metadata.notification_preferences = {};
	}
	const notificationPrefs = metadata.notification_preferences;
	if (
		!notificationPrefs.membership_owner_payment_emails ||
		typeof notificationPrefs.membership_owner_payment_emails !== 'object'
	) {
		notificationPrefs.membership_owner_payment_emails = {};
	}
	notificationPrefs.membership_owner_payment_emails[group.id] = nextEnabled;

	const { error: updateError } = await resolvedService.from('profiles').upsert(
		{
			user_id: user.id,
			metadata
		},
		{ onConflict: 'user_id' }
	);
	if (updateError) {
		return { ok: false, status: 503, error: 'Unable to update your email preferences.' };
	}

	return {
		ok: true,
		data: {
			group: { id: group.id, slug: group.slug, name: group.name },
			enabled: nextEnabled,
			paymentEmailsEnabled: nextEnabled,
			owner_payment_emails_enabled: nextEnabled,
			unsubscribed: !nextEnabled
		}
	};
}

function isPaymentOwnerNotice(tags) {
	const list = Array.isArray(tags) ? tags : [];
	return list.some(
		(tag) =>
			tag &&
			typeof tag === 'object' &&
			String(tag.Name || '').toLowerCase() === 'context' &&
			String(tag.Value || '')
				.toLowerCase()
				.includes('membership-payment')
	);
}

function isMembershipMetadata(metadata) {
	if (!metadata || typeof metadata !== 'object') return false;
	return Boolean(metadata.membership_group_id && metadata.membership_user_id);
}

async function getServiceSupabase() {
	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
	}
	return serviceSupabase;
}

async function getAuthContext(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (!accessToken || !user?.id) return null;

	const requestSupabase = createRequestSupabaseClient(accessToken);
	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
	}

	const { data: profile } = await requestSupabase
		.from('profiles')
		.select('admin,email,full_name')
		.eq('user_id', user.id)
		.maybeSingle();

	return {
		accessToken,
		user,
		userId: user.id,
		userEmail: profile?.email || user.email || null,
		userName: profile?.full_name || null,
		isAdmin: profile?.admin === true,
		requestSupabase,
		serviceSupabase
	};
}

async function getViewerContext(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	const requestSupabase = createRequestSupabaseClient(accessToken || null);
	let isAdmin = false;
	if (accessToken && user?.id) {
		const { data: profile } = await requestSupabase
			.from('profiles')
			.select('admin,email,full_name')
			.eq('user_id', user.id)
			.maybeSingle();
		isAdmin = profile?.admin === true;
		return {
			accessToken,
			user,
			userId: user.id,
			userEmail: profile?.email || user.email || null,
			userName: profile?.full_name || null,
			isAdmin,
			requestSupabase
		};
	}
	return {
		accessToken: null,
		user: null,
		userId: null,
		userEmail: null,
		userName: null,
		isAdmin: false,
		requestSupabase
	};
}

async function loadGroupBySlug(supabase, groupSlug) {
	const slug = cleanText(groupSlug, 120);
	if (!slug) return null;
	const { data, error } = await supabase
		.from('groups')
		.select('id,slug,name,website_url,social_links,public_contact_email,membership_info')
		.eq('slug', slug)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function isGroupManager(requestSupabase, groupId, userId, isAdmin) {
	if (!groupId || !userId) return false;
	if (isAdmin) return true;
	const { data, error } = await requestSupabase
		.from('group_members')
		.select('user_id')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.in('role', MANAGER_ROLES)
		.limit(1);
	if (error) throw new Error(error.message);
	return Array.isArray(data) && data.length > 0;
}

async function resolveOwnerEmails(serviceSupabase, groupId, { paymentOnly = false } = {}) {
	const { data: ownerRows } = await serviceSupabase
		.from('group_members')
		.select('user_id')
		.eq('group_id', groupId)
		.eq('role', 'owner');

	const ownerIds = (ownerRows || []).map((row) => row.user_id).filter(Boolean);
	if (!ownerIds.length) return [];

	const { data: profiles } = await serviceSupabase
		.from('profiles')
		.select('user_id,email,metadata')
		.in('user_id', ownerIds);

	return Array.from(
		new Set(
			(profiles || [])
				.filter((row) => (paymentOnly ? ownerPaymentEmailsEnabled(row?.metadata, groupId) : true))
				.map((row) => sanitizeEmail(row.email))
				.filter(Boolean)
		)
	);
}

async function sendOwnerNotification({
	serviceSupabase,
	group,
	subject,
	html,
	text,
	tags,
	fetchImpl
}) {
	try {
		const paymentNotice = isPaymentOwnerNotice(tags);
		const emails = await resolveOwnerEmails(serviceSupabase, group.id, {
			paymentOnly: paymentNotice
		});
		if (!emails.length) return;
		await sendEmail(
			{
				to: emails,
				subject,
				html,
				text,
				tags: tags || [{ Name: 'context', Value: 'membership-owner-notice' }],
				branding: {
					category: 'Membership',
					recipientReason: `You manage ${group.name} memberships.`,
					actionUrl: paymentNotice
						? resolveAbsoluteUrl(
								`/groups/${group.slug}/manage/membership/unsubscribe-owner-payments`
							)
						: undefined,
					actionLabel: paymentNotice ? 'Unsubscribe from payment alerts' : undefined
				}
			},
			{ fetch: fetchImpl }
		);
	} catch (error) {
		console.error('Failed to send owner membership notification', error);
	}
}

async function sendUserNotification({ to, subject, html, text, tags, fetchImpl }) {
	const email = sanitizeEmail(to);
	if (!email) return;
	try {
		await sendEmail(
			{
				to: email,
				subject,
				html,
				text,
				tags: tags || [{ Name: 'context', Value: 'membership-user-notice' }],
				branding: {
					category: 'Membership'
				}
			},
			{ fetch: fetchImpl }
		);
	} catch (error) {
		console.error('Failed to send membership user notification', error);
	}
}

function formatMoneyFromCents(cents, currency = 'usd') {
	const amount = Number(cents || 0);
	if (!Number.isFinite(amount) || amount <= 0) return 'Free';
	try {
		return new Intl.NumberFormat('en-US', {
			style: 'currency',
			currency: String(currency || 'usd').toUpperCase()
		}).format(amount / 100);
	} catch {
		return `$${(amount / 100).toFixed(2)}`;
	}
}

function intervalLabel(intervalUnit) {
	return intervalUnit === 'year' ? 'year' : intervalUnit === 'month' ? 'month' : 'period';
}

function escapeHtml(value) {
	return String(value ?? '')
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

function getMembershipAmountSummary(amountCents, intervalUnit, currency = 'usd') {
	const amount = normalizeAmountCents(amountCents, 0);
	if (amount <= 0) return 'Free';
	return `${formatMoneyFromCents(amount, currency)}/${intervalLabel(intervalUnit)}`;
}

async function sendMembershipPaymentSuccessNotifications({
	serviceSupabase,
	group,
	membership,
	userId,
	metadata,
	fetchImpl
}) {
	const tierId = cleanNullableText(metadata?.membership_tier_id, 64) || membership?.tier_id || null;
	const tier = tierId ? await loadTierById(serviceSupabase, tierId) : null;
	const profileMap = await resolveProfileMapByUserIds(serviceSupabase, [userId]);
	const memberProfile = mergeScopedMemberContact(membership, profileMap.get(userId) || null);
	const memberName =
		cleanText(metadata?.membership_contact_name || memberProfile?.full_name || '', 120) || 'Member';
	const memberEmail = sanitizeEmail(
		metadata?.membership_contact_email || memberProfile?.email || ''
	);
	const amountCents = normalizeAmountCents(metadata?.membership_amount_cents, 0);
	const paidAmount = formatMoneyFromCents(amountCents, tier?.currency || 'usd');
	const billingInterval =
		cleanNullableText(metadata?.membership_interval_unit, 16) || membership?.interval_unit || null;
	const isOneTimePayment =
		cleanText(metadata?.membership_billing_type || '', 32).toLowerCase() === 'one_time' ||
		(!billingInterval && tier?.billing_type === 'one_time');
	const contribution =
		amountCents > 0
			? isOneTimePayment
				? `${paidAmount} one-time`
				: `${paidAmount}/${intervalLabel(billingInterval)}`
			: 'Free';
	const tierName = cleanText(tier?.name || 'Membership', 120);
	const renewsAt = membership?.renews_at ? formatDate(membership.renews_at) : '';
	const memberMembershipUrl = resolveAbsoluteUrl(
		`/groups/${encodeURIComponent(group.slug)}/membership`
	);
	const groupPageUrl = resolveAbsoluteUrl(`/groups/${encodeURIComponent(group.slug)}`);

	await sendUserNotification({
		to: memberEmail,
		subject: `You're all set in ${group.name}`,
		html: `<p>Hi ${memberName},</p>
<p>Thanks for supporting <strong>${group.name}</strong>. Your membership payment was successful.</p>
<p><strong>Tier:</strong> ${tierName}<br />
<strong>Contribution:</strong> ${contribution}${renewsAt ? `<br /><strong>Next renewal:</strong> ${renewsAt}` : ''}</p>
<p>We're glad you're here. You can view upcoming activities and manage your membership anytime.</p>
<p><a href="${memberMembershipUrl}">View Membership</a> · <a href="${groupPageUrl}">Visit Group Page</a></p>`,
		text: `Hi ${memberName},

Thanks for supporting ${group.name}. Your membership payment was successful.

Tier: ${tierName}
Contribution: ${contribution}${renewsAt ? `\nNext renewal: ${renewsAt}` : ''}

You can manage your membership anytime: ${memberMembershipUrl}
Visit group page: ${groupPageUrl}`,
		tags: [{ Name: 'context', Value: 'membership-payment-success-member' }],
		fetchImpl
	});

	await sendOwnerNotification({
		serviceSupabase,
		group,
		subject: `${group.name} has a successful membership payment`,
		html: `<p><strong>${group.name}</strong> has a successful membership payment.</p>
<p><strong>Member:</strong> ${memberName}${memberEmail ? ` (${memberEmail})` : ''}<br />
<strong>Tier:</strong> ${tierName}<br />
<strong>Contribution:</strong> ${contribution}${renewsAt ? `<br /><strong>Next renewal:</strong> ${renewsAt}` : ''}</p>`,
		text: `${group.name} has a successful membership payment.

Member: ${memberName}${memberEmail ? ` (${memberEmail})` : ''}
Tier: ${tierName}
Contribution: ${contribution}${renewsAt ? `\nNext renewal: ${renewsAt}` : ''}`,
		tags: [{ Name: 'context', Value: 'membership-payment-success-owner' }],
		fetchImpl
	});
}

async function sendMembershipPaymentFailureNotifications({
	serviceSupabase,
	group,
	userId,
	metadata,
	reason,
	fetchImpl
}) {
	const tierId = cleanNullableText(metadata?.membership_tier_id, 64) || null;
	const tier = tierId ? await loadTierById(serviceSupabase, tierId) : null;
	const profileMap = await resolveProfileMapByUserIds(serviceSupabase, [userId]);
	const memberProfile = profileMap.get(userId) || null;
	const memberName =
		cleanText(metadata?.membership_contact_name || memberProfile?.full_name || '', 120) || 'Member';
	const memberEmail = sanitizeEmail(
		metadata?.membership_contact_email || memberProfile?.email || ''
	);
	const amountCents = normalizeAmountCents(metadata?.membership_amount_cents, 0);
	const billedAmount = formatMoneyFromCents(amountCents, tier?.currency || 'usd');
	const billingInterval = cleanNullableText(metadata?.membership_interval_unit, 16) || null;
	const isOneTimePayment =
		cleanText(metadata?.membership_billing_type || '', 32).toLowerCase() === 'one_time' ||
		(!billingInterval && tier?.billing_type === 'one_time');
	const contribution =
		amountCents > 0
			? isOneTimePayment
				? `${billedAmount} one-time`
				: `${billedAmount}/${intervalLabel(billingInterval)}`
			: billedAmount;
	const tierName = cleanText(tier?.name || 'Membership', 120);
	const memberMembershipUrl = resolveAbsoluteUrl(
		`/groups/${encodeURIComponent(group.slug)}/membership`
	);

	await sendUserNotification({
		to: memberEmail,
		subject: `Payment update for ${group.name}`,
		html: `<p>Hi ${memberName},</p>
<p>We couldn't process your membership payment for <strong>${group.name}</strong>.</p>
<p><strong>Tier:</strong> ${tierName}<br />
<strong>Amount:</strong> ${contribution}<br />
<strong>Status:</strong> ${cleanText(reason || 'Payment failed', 200)}</p>
<p>Please update your payment details to keep your membership active.</p>
<p><a href="${memberMembershipUrl}">Manage Membership</a></p>`,
		text: `Hi ${memberName},

We couldn't process your membership payment for ${group.name}.

Tier: ${tierName}
Amount: ${contribution}
Status: ${cleanText(reason || 'Payment failed', 200)}

Please update your payment details here: ${memberMembershipUrl}`,
		tags: [{ Name: 'context', Value: 'membership-payment-failed-member' }],
		fetchImpl
	});

	await sendOwnerNotification({
		serviceSupabase,
		group,
		subject: `Membership payment issue: ${group.name}`,
		html: `<p>A membership payment issue occurred in <strong>${group.name}</strong>.</p>
<p><strong>Member:</strong> ${memberName}${memberEmail ? ` (${memberEmail})` : ''}<br />
<strong>Tier:</strong> ${tierName}<br />
<strong>Amount:</strong> ${contribution}<br />
<strong>Status:</strong> ${cleanText(reason || 'Payment failed', 200)}</p>`,
		text: `A membership payment issue occurred in ${group.name}.

Member: ${memberName}${memberEmail ? ` (${memberEmail})` : ''}
Tier: ${tierName}
Amount: ${contribution}
Status: ${cleanText(reason || 'Payment failed', 200)}`,
		tags: [{ Name: 'context', Value: 'membership-payment-failed-owner' }],
		fetchImpl
	});
}

async function resolveAuthUserIdByEmail(serviceSupabase, email) {
	const target = sanitizeEmail(email);
	if (!target) return null;
	let page = 1;
	while (page <= 20) {
		const { data, error } = await serviceSupabase.auth.admin.listUsers({
			page,
			perPage: 200
		});
		if (error) return null;
		const users = data?.users || [];
		const match = users.find((user) => sanitizeEmail(user?.email || '') === target);
		if (match?.id) return match.id;
		if (users.length < 200) break;
		page += 1;
	}
	return null;
}

async function writeAuditLog(serviceSupabase, payload) {
	try {
		await serviceSupabase.from('group_membership_audit_log').insert({
			group_id: payload.group_id,
			actor_user_id: payload.actor_user_id || null,
			action: payload.action,
			entity_type: payload.entity_type,
			entity_id: payload.entity_id || null,
			before_snapshot: payload.before_snapshot || null,
			after_snapshot: payload.after_snapshot || null
		});
	} catch (error) {
		console.error('Failed to write membership audit log', error);
	}
}

async function loadProgram(serviceSupabase, groupId) {
	const { data, error } = await serviceSupabase
		.from('group_membership_programs')
		.select('*')
		.eq('group_id', groupId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function ensureProgram(serviceSupabase, groupId) {
	let program = await loadProgram(serviceSupabase, groupId);
	if (program) {
		await ensureDefaultApplicationFields(serviceSupabase, program.id);
		return program;
	}
	const { data, error } = await serviceSupabase
		.from('group_membership_programs')
		.insert({
			group_id: groupId,
			...DEFAULT_PROGRAM,
			created_at: toIsoNow(),
			updated_at: toIsoNow()
		})
		.select('*')
		.single();
	if (error) throw new Error(error.message);
	program = data;
	await ensureDefaultApplicationFields(serviceSupabase, program.id);
	return program;
}

async function ensureDefaultApplicationFields(serviceSupabase, programId) {
	if (!programId) return;
	const { data: existing, error: existingError } = await serviceSupabase
		.from('group_membership_form_fields')
		.select('id')
		.eq('program_id', programId)
		.limit(1);
	if (existingError) throw new Error(existingError.message);
	if (Array.isArray(existing) && existing.length > 0) return;

	const now = toIsoNow();
	const rows = DEFAULT_APPLICATION_FIELDS.map((field) => ({
		program_id: programId,
		field_type: field.field_type,
		label: field.label,
		help_text: field.help_text || null,
		required: field.required === true,
		options_json: Array.isArray(field.options_json) ? field.options_json : [],
		sort_order: field.sort_order || 0,
		active: true,
		created_at: now,
		updated_at: now
	}));
	const { error } = await serviceSupabase.from('group_membership_form_fields').insert(rows);
	if (error) throw new Error(error.message);
}

async function loadProgramBundle(supabase, programId, { includeInactive = false } = {}) {
	const [tiersRes, fieldsRes] = await Promise.all([
		supabase
			.from('group_membership_tiers')
			.select('*')
			.eq('program_id', programId)
			.order('sort_order', { ascending: true })
			.order('created_at', { ascending: true }),
		supabase
			.from('group_membership_form_fields')
			.select('*')
			.eq('program_id', programId)
			.order('sort_order', { ascending: true })
			.order('created_at', { ascending: true })
	]);
	if (tiersRes.error) throw new Error(tiersRes.error.message);
	if (fieldsRes.error) throw new Error(fieldsRes.error.message);

	let tiers = tiersRes.data || [];
	let fields = fieldsRes.data || [];
	if (!includeInactive) {
		tiers = tiers.filter((tier) => tier.is_active !== false);
		fields = fields.filter((field) => field.active !== false);
	}

	return { tiers, fields };
}

async function loadTierById(serviceSupabase, tierId) {
	if (!tierId) return null;
	const { data, error } = await serviceSupabase
		.from('group_membership_tiers')
		.select('*')
		.eq('id', tierId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function loadDonationAccountForGroup(serviceSupabase, groupId) {
	const { data, error } = await serviceSupabase
		.from('donation_accounts')
		.select(
			'id,stripe_account_id,stripe_account_email,charges_enabled,payouts_enabled,connected_at'
		)
		.eq('group_id', groupId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function buildGroupStripeConnection(serviceSupabase, group, { canManage = false } = {}) {
	if (!canManage) {
		const donationAccount = await loadDonationAccountForGroup(serviceSupabase, group.id);
		return buildViewerStripeConnection(donationAccount, { canManage: false });
	}

	const [donationAccount, billingGuard] = await Promise.all([
		loadDonationAccountForGroup(serviceSupabase, group.id),
		getGroupStripeBillingGuard(serviceSupabase, group.id, group.slug)
	]);
	return {
		...buildViewerStripeConnection(donationAccount, { canManage: true }),
		payouts_enabled: donationAccount?.payouts_enabled === true,
		stripe_account_email: donationAccount?.stripe_account_email || null,
		connected_at: donationAccount?.connected_at || null,
		...(billingGuard ? billingGuard : {})
	};
}

async function stripeAccountMatchesMembershipGroup(serviceSupabase, groupId, stripeAccountId) {
	if (!stripeAccountId) return false;
	const account = await loadDonationAccountForGroup(serviceSupabase, groupId);
	return account?.stripe_account_id === stripeAccountId;
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   program: any,
 *   tier: any,
 *   billingInterval?: string | null,
 *   userId: string,
 *   userEmail?: string | null,
 *   contactProfile?: any,
 *   applicationId?: string | null,
 *   requestUrl: any,
 *   customAmountCents?: number | null
 * }} options
 * @returns {Promise<{ ok: false, status: number, error: string } | { ok: true, checkoutUrl: string, sessionId: string, connectedAccountId: string }>}
 */
async function createCheckoutSession({
	serviceSupabase,
	group,
	program,
	tier,
	billingInterval = 'month',
	userId,
	userEmail,
	contactProfile = null,
	applicationId = null,
	requestUrl,
	customAmountCents = null
}) {
	const donationAccount = await loadDonationAccountForGroup(serviceSupabase, group.id);
	if (!donationAccount?.stripe_account_id || donationAccount?.charges_enabled !== true) {
		return {
			ok: false,
			status: 409,
			error: 'This group has not connected Stripe for memberships.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) {
		return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };
	}

	const isOneTimeTier = tier?.billing_type === 'one_time';
	const effectiveBillingInterval = isOneTimeTier ? null : billingInterval;
	const amountCents =
		customAmountCents !== null && customAmountCents !== undefined
			? customAmountCents
			: isOneTimeTier
				? normalizeAmountCents(tier?.amount_cents, 0)
				: normalizeAmountCents(resolveTierAmountByInterval(tier, effectiveBillingInterval), 0);

	const stripe = getStripeClient();
	const mode = !isOneTimeTier && effectiveBillingInterval ? 'subscription' : 'payment';
	const currency = normalizeCurrency(tier.currency);

	const lineItemPriceData = {
		currency,
		unit_amount: amountCents,
		product_data: {
			name: `${group.name} Membership: ${tier.name}`,
			description:
				cleanText(tier.description || `${program.cta_label || 'Membership'}`, 1000) || undefined
		}
	};
	if (mode === 'subscription') {
		lineItemPriceData.recurring = {
			interval: effectiveBillingInterval,
			interval_count: 1
		};
	}

	const predecessorSnapshot = await loadMembershipPredecessorSnapshot(
		serviceSupabase,
		group.id,
		userId
	);
	const supersedesSubscriptionId = predecessorSnapshot.subscriptionId;
	const scopedContact = extractScopedContactColumns(contactProfile, contactProfile);
	/** @type {Record<string, string>} */
	const metadata = {
		membership_flow: 'group_membership',
		membership_group_id: group.id,
		membership_group_slug: group.slug,
		membership_program_id: program.id,
		membership_tier_id: tier.id,
		membership_user_id: userId,
		membership_application_id: applicationId || '',
		membership_contribution_mode: program.contribution_mode,
		membership_billing_type: mode === 'subscription' ? 'recurring' : 'one_time',
		membership_interval_unit: effectiveBillingInterval || '',
		membership_amount_cents: String(amountCents),
		membership_predecessor_sub_id: supersedesSubscriptionId || 'none',
		membership_predecessor_seq: String(predecessorSnapshot.completedSeq),
		membership_contact_name: cleanText(scopedContact.contact_full_name || '', 120),
		membership_contact_email: sanitizeEmail(scopedContact.contact_email || ''),
		membership_contact_phone: cleanText(scopedContact.contact_phone || '', 40)
	};
	if (supersedesSubscriptionId) {
		metadata.membership_supersedes_sub_id = supersedesSubscriptionId;
	}

	const successUrl = `${baseUrl}/groups/${encodeURIComponent(group.slug)}?membership=success&session_id={CHECKOUT_SESSION_ID}`;
	const cancelUrl = `${baseUrl}/groups/${encodeURIComponent(group.slug)}?membership=cancelled`;

	let checkoutSession = null;
	try {
		checkoutSession = await stripe.checkout.sessions.create(
			{
				mode,
				customer_email: scopedContact.contact_email || userEmail || undefined,
				success_url: successUrl,
				cancel_url: cancelUrl,
				line_items: [
					{
						quantity: 1,
						price_data: lineItemPriceData
					}
				],
				metadata,
				payment_intent_data:
					mode === 'payment'
						? {
								metadata
							}
						: undefined,
				subscription_data:
					mode === 'subscription'
						? {
								metadata
							}
						: undefined
			},
			{ stripeAccount: donationAccount.stripe_account_id }
		);
	} catch (error) {
		return {
			ok: false,
			status: 502,
			error: error?.message || 'Unable to create checkout session.'
		};
	}

	if (!checkoutSession?.url) {
		return { ok: false, status: 502, error: 'Stripe did not return a checkout URL.' };
	}

	return {
		ok: true,
		checkoutUrl: checkoutSession.url,
		sessionId: checkoutSession.id,
		connectedAccountId: donationAccount.stripe_account_id
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId: string,
 *   userId: string,
 *   tierId: string,
 *   billingInterval?: string | null,
 *   contributionAmountCents?: number | null,
 *   applicationId?: string | null,
 *   contactProfile?: any,
 *   source?: string,
 *   createdByOwnerId?: string | null,
 *   status?: string
 * }} options
 */
async function findOrCreateMembership({
	serviceSupabase,
	groupId,
	userId,
	tierId,
	billingInterval = null,
	contributionAmountCents = null,
	applicationId = null,
	contactProfile = null,
	source = 'online',
	createdByOwnerId = null,
	status = 'active'
}) {
	const contactColumns = extractScopedContactColumns(contactProfile, contactProfile);
	const { data: existingRows, error: existingError } = await serviceSupabase
		.from('group_memberships')
		.select('*')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.in('status', ['active', 'past_due', 'paused'])
		.order('created_at', { ascending: false })
		.limit(1);
	if (existingError) throw new Error(existingError.message);
	if (existingRows?.length) {
		const existingRow = existingRows[0];
		const contactUpdates = {};
		if (
			contactColumns.contact_full_name &&
			contactColumns.contact_full_name !== existingRow.contact_full_name
		) {
			contactUpdates.contact_full_name = contactColumns.contact_full_name;
		}
		if (
			contactColumns.contact_email &&
			contactColumns.contact_email !== existingRow.contact_email
		) {
			contactUpdates.contact_email = contactColumns.contact_email;
		}
		if (
			contactColumns.contact_phone &&
			contactColumns.contact_phone !== existingRow.contact_phone
		) {
			contactUpdates.contact_phone = contactColumns.contact_phone;
		}
		if (Object.keys(contactUpdates).length > 0) {
			const { data: updatedExisting, error: updateExistingError } =
				await updateExistingMembershipContactWithFallback(
					serviceSupabase,
					existingRow,
					contactUpdates,
					toIsoNow()
				);
			if (updateExistingError) throw new Error(updateExistingError.message);
			return updatedExisting;
		}
		return existingRow;
	}

	const tier = await loadTierById(serviceSupabase, tierId);
	const isOneTime = tier?.billing_type === 'one_time';
	const now = new Date();
	const normalizedInterval =
		!isOneTime && billingInterval && INTERVAL_UNITS.has(billingInterval) ? billingInterval : null;
	const resolvedAmountCents =
		contributionAmountCents === null || contributionAmountCents === undefined
			? normalizeAmountCents(resolveTierAmountByInterval(tier, normalizedInterval || 'month'), 0)
			: normalizeAmountCents(contributionAmountCents, 0);
	const renewsAt = isOneTime
		? null
		: normalizedInterval
			? plusInterval(now, normalizedInterval, 1).toISOString()
			: calculateRenewalDate(tier, now);

	const { data, error } = await insertWithScopedContactFallback(
		serviceSupabase,
		'group_memberships',
		{
			group_id: groupId,
			user_id: userId,
			tier_id: tierId,
			status: MEMBERSHIP_STATUSES.has(status) ? status : 'active',
			source,
			started_at: now.toISOString(),
			renews_at: renewsAt,
			interval_unit: normalizedInterval,
			contribution_amount_cents: resolvedAmountCents,
			contact_full_name: contactColumns.contact_full_name,
			contact_email: contactColumns.contact_email,
			contact_phone: contactColumns.contact_phone,
			created_by_owner_id: createdByOwnerId,
			created_from_application_id: applicationId,
			created_at: now.toISOString(),
			updated_at: now.toISOString()
		}
	);
	if (error) throw new Error(error.message);
	return data;
}

async function upsertBillingForMembership({ serviceSupabase, membershipId, updates }) {
	const now = toIsoNow();
	const payload = {
		membership_id: membershipId,
		...updates,
		updated_at: now
	};
	if (!updates?.created_at) payload.created_at = now;

	const { data, error } = await serviceSupabase
		.from('group_membership_billing')
		.upsert(payload, { onConflict: 'membership_id' })
		.select('*')
		.single();
	if (error) throw new Error(error.message);
	return data;
}

/** @type {Map<string, Promise<{ canceled: boolean, alreadyCanceled: boolean, resourceMissing: boolean }>>} */
const inFlightSubscriptionCancels = new Map();

/**
 * @param {{
 *   stripe: any,
 *   subscriptionId: string | null,
 *   stripeAccountId: string | null
 * }} options
 */
async function cancelStripeSubscriptionSafely({ stripe, subscriptionId, stripeAccountId }) {
	if (!subscriptionId) {
		return { canceled: false, alreadyCanceled: false, resourceMissing: false };
	}
	if (!stripeAccountId) {
		throw new Error('Stripe account is required to cancel an existing subscription.');
	}
	const inFlightKey = `${stripeAccountId}:${subscriptionId}`;
	const existingPromise = inFlightSubscriptionCancels.get(inFlightKey);
	if (existingPromise) return existingPromise;

	const runCancel = async () => {
		const stripeOptions = { stripeAccount: stripeAccountId };
		try {
			const canceledSub = await stripe.subscriptions.cancel(subscriptionId, {}, stripeOptions);
			const status = cleanText(canceledSub?.status || '', 40);
			if (status && status !== 'canceled') {
				throw new Error(
					`Unexpected Stripe subscription status "${status}" when canceling subscription.`
				);
			}
			return { canceled: true, alreadyCanceled: false, resourceMissing: false };
		} catch (cancelError) {
			const err = /** @type {any} */ (cancelError);
			const errCode = err?.code || err?.raw?.code;
			if (errCode === 'resource_missing' || err?.statusCode === 404) {
				return { canceled: false, alreadyCanceled: true, resourceMissing: true };
			}
			if (typeof stripe?.subscriptions?.retrieve === 'function') {
				try {
					const existingSub = await stripe.subscriptions.retrieve(
						subscriptionId,
						{},
						stripeOptions
					);
					if (['canceled', 'incomplete_expired'].includes(existingSub?.status)) {
						return { canceled: false, alreadyCanceled: true, resourceMissing: false };
					}
				} catch (retrieveError) {
					const retErr = /** @type {any} */ (retrieveError);
					const retCode = retErr?.code || retErr?.raw?.code;
					if (retCode === 'resource_missing' || retErr?.statusCode === 404) {
						return { canceled: false, alreadyCanceled: true, resourceMissing: true };
					}
				}
			}
			throw cancelError;
		}
	};

	const cancelPromise = runCancel().finally(() => {
		inFlightSubscriptionCancels.delete(inFlightKey);
	});
	inFlightSubscriptionCancels.set(inFlightKey, cancelPromise);
	return cancelPromise;
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId: string,
 *   userId: string,
 *   tier: any,
 *   billingInterval?: string | null,
 *   applicationId?: string | null,
 *   contactProfile?: any,
 *   source?: string,
 *   status?: string
 * }} options
 */
export async function applyZeroPaymentMembership({
	serviceSupabase,
	groupId,
	userId,
	tier,
	billingInterval = null,
	applicationId = null,
	contactProfile = null,
	source = 'online',
	status = 'active'
}) {
	if (!tier?.id) {
		return { ok: false, status: 400, error: 'Select a membership tier.' };
	}
	const contactColumns = extractScopedContactColumns(contactProfile, contactProfile);
	const isOneTime = tier?.billing_type === 'one_time';
	const now = new Date();
	const normalizedInterval =
		!isOneTime && billingInterval && INTERVAL_UNITS.has(billingInterval)
			? billingInterval
			: !isOneTime && INTERVAL_UNITS.has(tier?.interval_unit || '')
				? tier.interval_unit
				: null;
	const targetStatus = MEMBERSHIP_STATUSES.has(status) ? status : 'active';
	const candidateRenewsAt = isOneTime
		? null
		: normalizedInterval
			? plusInterval(now, normalizedInterval, 1).toISOString()
			: calculateRenewalDate(tier, now);

	// Step 1: Reserve a serialized zero `winner_pending` transition under the per-(group, user)
	// replacement lock before canceling in Stripe or mutating billing/membership rows.
	const reservation = await reserveZeroMembershipTransition(serviceSupabase, {
		groupId,
		userId,
		tierId: tier.id,
		intervalUnit: normalizedInterval
	});
	if (!reservation?.ok) {
		if (reservation?.reason === 'predecessor_changed') {
			return {
				ok: false,
				status: 409,
				error:
					'Another paid membership update completed concurrently. Refresh and review your current tier.'
			};
		}
		return {
			ok: false,
			status: 409,
			error: 'Another membership payment update is currently finishing. Please retry in a moment.'
		};
	}

	const zeroPaymentKey = reservation.transition.payment_key;
	const previousSubscriptionId = cleanNullableText(reservation.observed_predecessor_sub_id, 255);

	// Step 2: If a predecessor Stripe subscription is attached, cancel it in Stripe first
	// (without an idempotency key so Stripe never caches transient 5xxs). On pre-cancel
	// failure, release the reservation cleanly without touching billing or membership rows.
	if (previousSubscriptionId) {
		const donationAccount = await loadDonationAccountForGroup(serviceSupabase, groupId);
		if (!donationAccount?.stripe_account_id) {
			await releaseZeroMembershipTransition(serviceSupabase, {
				groupId,
				userId,
				paymentKey: zeroPaymentKey
			}).catch((releaseError) => {
				console.error('Unable to release zero membership transition reservation', releaseError);
			});
			return {
				ok: false,
				status: 409,
				error:
					'Unable to cancel existing Stripe subscription because Stripe is not connected for this group.'
			};
		}

		try {
			await cancelStripeSubscriptionSafely({
				stripe: getStripeClient(),
				subscriptionId: previousSubscriptionId,
				stripeAccountId: donationAccount.stripe_account_id
			});
		} catch (cancelError) {
			console.error(
				'Unable to cancel existing membership Stripe subscription when switching to free tier',
				previousSubscriptionId,
				cancelError
			);
			await releaseZeroMembershipTransition(serviceSupabase, {
				groupId,
				userId,
				paymentKey: zeroPaymentKey
			}).catch((releaseError) => {
				console.error('Unable to release zero membership transition reservation', releaseError);
			});
			return {
				ok: false,
				status: 502,
				error: 'Unable to cancel your existing Stripe subscription. Please try again.'
			};
		}
	}

	// Step 3: Atomically finalize billing clear, pending tier-change cancellation, membership
	// insert/update, application completion, and `winner_completed` transition under lock.
	const finalized = await finalizeZeroMembershipTransition(serviceSupabase, {
		groupId,
		userId,
		paymentKey: zeroPaymentKey,
		tierId: tier.id,
		isOneTime,
		intervalUnit: normalizedInterval,
		renewsAt: candidateRenewsAt,
		targetStatus,
		source,
		applicationId,
		contactColumns
	});
	if (!finalized?.ok) {
		return {
			ok: false,
			status: 409,
			error:
				'Another paid membership update completed concurrently. Refresh and review your current tier.'
		};
	}

	return {
		ok: true,
		action: finalized.action,
		membership: finalized.membership,
		superseded_subscription_id: finalized.superseded_subscription_id ?? previousSubscriptionId
	};
}

async function resolveProfileMapByUserIds(serviceSupabase, userIds) {
	const ids = Array.from(new Set((userIds || []).filter(Boolean)));
	if (!ids.length) return new Map();
	let { data, error } = await serviceSupabase
		.from('profiles')
		.select('user_id,email,full_name,phone,avatar_url,metadata')
		.in('user_id', ids);
	if (error && (error.code === '42703' || error.code === 'PGRST204')) {
		({ data, error } = await serviceSupabase
			.from('profiles')
			.select('user_id,email,full_name,phone,avatar_url')
			.in('user_id', ids));
	}
	if (error) throw new Error(error.message);
	return new Map((data || []).map((row) => [row.user_id, row]));
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string | null} [tierId]
 */
async function resolveGroupProgramAndTier(serviceSupabase, groupId, tierId = null) {
	const program = await ensureProgram(serviceSupabase, groupId);
	const bundle = await loadProgramBundle(serviceSupabase, program.id, { includeInactive: true });

	let tier = null;
	if (tierId) {
		tier = bundle.tiers.find((entry) => entry.id === tierId && entry.is_active !== false) || null;
	} else {
		tier =
			bundle.tiers.find(
				(entry) => entry.id === program.default_tier_id && entry.is_active !== false
			) ||
			bundle.tiers.find((entry) => entry.is_default === true && entry.is_active !== false) ||
			bundle.tiers.find((entry) => entry.is_active !== false) ||
			null;
	}

	return { program, tier, tiers: bundle.tiers, fields: bundle.fields };
}

async function resolveApplicationContext(serviceSupabase, applicationId) {
	const { data, error } = await serviceSupabase
		.from('group_membership_applications')
		.select('*')
		.eq('id', applicationId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

function normalizeApplicationStatus(value, fallback = 'submitted') {
	const cleaned = cleanText(value, 40).toLowerCase();
	return APPLICATION_STATUSES.has(cleaned) ? cleaned : fallback;
}

function normalizeMembershipStatus(value, fallback = 'active') {
	const cleaned = cleanText(value, 40).toLowerCase();
	return MEMBERSHIP_STATUSES.has(cleaned) ? cleaned : fallback;
}

export function membershipTierRequiresPayment(program, tier) {
	return (
		normalizeContributionMode(program.contribution_mode) === 'paid' ||
		tier.amount_cents > 0 ||
		tier.monthly_amount_cents > 0 ||
		tier.annual_amount_cents > 0
	);
}

/**
 * @param {{ serviceSupabase: any, membership: any, stripeAccountId?: string | null, invoice?: any }} options
 */
async function applyPendingTierChange({ serviceSupabase, membership, stripeAccountId, invoice }) {
	if (!membership?.id) return { applied: false };
	const { data: pending, error } = await serviceSupabase
		.from('group_membership_tier_change_requests')
		.select('*')
		.eq('membership_id', membership.id)
		.eq('status', 'pending')
		.order('created_at', { ascending: true })
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!pending) return { applied: false };

	const requestedTier = await loadTierById(serviceSupabase, pending.requested_tier_id);
	const { data: program, error: programError } = await serviceSupabase
		.from('group_membership_programs')
		.select('id,enabled,contribution_mode')
		.eq('group_id', membership.group_id)
		.maybeSingle();
	if (programError) throw new Error(programError.message);
	if (
		!program?.enabled ||
		requestedTier?.program_id !== program.id ||
		requestedTier.is_active === false
	) {
		await serviceSupabase
			.from('group_membership_tier_change_requests')
			.update({ status: 'cancelled', updated_at: toIsoNow() })
			.eq('id', pending.id);
		return { applied: false };
	}

	const { data: billing } = await serviceSupabase
		.from('group_membership_billing')
		.select('*')
		.eq('membership_id', membership.id)
		.maybeSingle();

	const now = toIsoNow();
	const nextIntervalUnit = INTERVAL_UNITS.has(membership?.interval_unit || '')
		? membership.interval_unit
		: 'month';
	const nextContributionAmount = normalizeAmountCents(
		resolveTierAmountByInterval(requestedTier, nextIntervalUnit),
		0
	);

	const nextStripePriceId =
		(nextIntervalUnit === 'year'
			? requestedTier.stripe_annual_price_id
			: requestedTier.stripe_monthly_price_id) || null;
	if (membershipTierRequiresPayment(program, requestedTier)) {
		const invoiceHasTierPrice = invoice?.lines?.data?.some((line) => {
			const price = line.pricing?.price_details?.price ?? line.price?.id;
			const subscriptionDetails = line.parent?.subscription_item_details;
			const invoiceSubscriptionId = extractSubscriptionIdFromInvoice(invoice);
			const lineSubscriptionId = extractStripeObjectId(
				subscriptionDetails?.subscription ?? line.subscription
			);
			return (
				Boolean(invoiceSubscriptionId) &&
				(!lineSubscriptionId || lineSubscriptionId === invoiceSubscriptionId) &&
				price === nextStripePriceId &&
				line.amount > 0 &&
				(line.type === 'subscription' || line.parent?.type === 'subscription_item_details') &&
				line.proration !== true &&
				subscriptionDetails?.proration !== true
			);
		});
		if (
			requestedTier.billing_type !== 'recurring' ||
			requestedTier.allow_custom_amount ||
			nextContributionAmount <= 0 ||
			!nextStripePriceId ||
			!stripeAccountId ||
			requestedTier.stripe_account_id !== stripeAccountId ||
			!invoiceHasTierPrice
		) {
			return { applied: false };
		}
	}

	await serviceSupabase
		.from('group_memberships')
		.update({
			tier_id: requestedTier.id,
			contribution_amount_cents: nextContributionAmount,
			updated_at: now
		})
		.eq('id', membership.id);

	await serviceSupabase
		.from('group_membership_tier_change_requests')
		.update({ status: 'applied', applied_at: now, updated_at: now })
		.eq('id', pending.id);

	await serviceSupabase
		.from('group_membership_billing')
		.update({
			stripe_price_id: nextStripePriceId || billing?.stripe_price_id || null,
			updated_at: now
		})
		.eq('membership_id', membership.id);

	return { applied: true, tier: requestedTier };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   tier: any,
 *   stripeAccountId: string,
 *   intervalUnit?: string | null,
 *   amountCents?: number | null
 * }} options
 */
async function ensureStripeCatalogForMembershipTier({
	serviceSupabase,
	group,
	tier,
	stripeAccountId,
	intervalUnit,
	amountCents = null
}) {
	if (!tier?.id || !stripeAccountId) {
		return { productId: null, priceId: null, monthlyPriceId: null, annualPriceId: null };
	}

	const accountMatches =
		cleanNullableText(tier?.stripe_account_id, 255) === cleanNullableText(stripeAccountId, 255);
	let productId = accountMatches ? cleanNullableText(tier?.stripe_product_id, 255) : null;
	let monthlyPriceId = accountMatches
		? cleanNullableText(tier?.stripe_monthly_price_id, 255)
		: null;
	let annualPriceId = accountMatches ? cleanNullableText(tier?.stripe_annual_price_id, 255) : null;
	const stripe = getStripeClient();
	const stripeOptions = { stripeAccount: stripeAccountId };

	if (!productId) {
		const product = await stripe.products.create(
			{
				name: `${group?.name || 'Group'} Membership: ${tier.name}`,
				description:
					cleanNullableText(tier?.description || '', 1000) ||
					`${group?.name || 'Group'} membership tier`
			},
			stripeOptions
		);
		productId = cleanNullableText(product?.id, 255);
	} else {
		await stripe.products.update(
			productId,
			{
				name: `${group?.name || 'Group'} Membership: ${tier.name}`,
				description:
					cleanNullableText(tier?.description || '', 1000) ||
					`${group?.name || 'Group'} membership tier`
			},
			stripeOptions
		);
	}

	if (tier.allow_custom_amount !== true) {
		if (
			!monthlyPriceId &&
			tier.monthly_amount_cents !== null &&
			tier.monthly_amount_cents !== undefined
		) {
			const monthlyPrice = await stripe.prices.create(
				{
					product: productId,
					currency: normalizeCurrency(tier.currency),
					unit_amount: normalizeAmountCents(tier.monthly_amount_cents, 0),
					recurring: {
						interval: 'month',
						interval_count: 1
					},
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: group?.id || '',
						membership_tier_id: tier.id,
						membership_interval_unit: 'month',
						membership_amount_cents: String(normalizeAmountCents(tier.monthly_amount_cents, 0))
					}
				},
				stripeOptions
			);
			monthlyPriceId = cleanNullableText(monthlyPrice?.id, 255);
		}

		if (
			!annualPriceId &&
			tier.annual_amount_cents !== null &&
			tier.annual_amount_cents !== undefined
		) {
			const annualPrice = await stripe.prices.create(
				{
					product: productId,
					currency: normalizeCurrency(tier.currency),
					unit_amount: normalizeAmountCents(tier.annual_amount_cents, 0),
					recurring: {
						interval: 'year',
						interval_count: 1
					},
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: group?.id || '',
						membership_tier_id: tier.id,
						membership_interval_unit: 'year',
						membership_amount_cents: String(normalizeAmountCents(tier.annual_amount_cents, 0))
					}
				},
				stripeOptions
			);
			annualPriceId = cleanNullableText(annualPrice?.id, 255);
		}
	}

	let priceId =
		intervalUnit === 'year'
			? annualPriceId || monthlyPriceId || null
			: monthlyPriceId || annualPriceId || null;

	if (tier.allow_custom_amount === true) {
		const dynamicAmount = normalizeAmountCents(amountCents, 0);
		const dynamicPrice = await stripe.prices.create(
			{
				product: productId,
				currency: normalizeCurrency(tier.currency),
				unit_amount: dynamicAmount,
				recurring: {
					interval: intervalUnit === 'year' ? 'year' : 'month',
					interval_count: 1
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: group?.id || '',
					membership_tier_id: tier.id,
					membership_interval_unit: intervalUnit === 'year' ? 'year' : 'month',
					membership_amount_cents: String(dynamicAmount)
				}
			},
			stripeOptions
		);
		priceId = cleanNullableText(dynamicPrice?.id, 255);
	}

	await serviceSupabase
		.from('group_membership_tiers')
		.update({
			stripe_product_id: productId,
			stripe_monthly_price_id: monthlyPriceId,
			stripe_annual_price_id: annualPriceId,
			stripe_account_id: stripeAccountId,
			stripe_price_id: monthlyPriceId || annualPriceId || null,
			updated_at: toIsoNow()
		})
		.eq('id', tier.id);

	return { productId, priceId, monthlyPriceId, annualPriceId };
}

async function updateStripeSubscriptionPriceForTierChange({
	serviceSupabase,
	membership,
	requestedTier,
	stripeAccountId
}) {
	if (!membership?.id || !requestedTier || !stripeAccountId) return null;
	if (requestedTier.billing_type !== 'recurring') return null;

	const { data: billing, error: billingError } = await serviceSupabase
		.from('group_membership_billing')
		.select('*')
		.eq('membership_id', membership.id)
		.maybeSingle();
	if (billingError) throw new Error(billingError.message);
	if (!billing?.stripe_subscription_id) return null;

	const intervalUnit = INTERVAL_UNITS.has(membership?.interval_unit || '')
		? membership.interval_unit
		: 'month';
	const group = await loadGroupById(serviceSupabase, membership.group_id);
	const amountCents = normalizeAmountCents(
		resolveTierAmountByInterval(requestedTier, intervalUnit),
		0
	);
	const { priceId: nextStripePriceId } = await ensureStripeCatalogForMembershipTier({
		serviceSupabase,
		group,
		tier: requestedTier,
		stripeAccountId,
		intervalUnit,
		amountCents
	});
	if (!nextStripePriceId) throw new Error('Unable to create Stripe price for tier change.');

	const stripe = getStripeClient();
	const subscription = await stripe.subscriptions.retrieve(
		billing.stripe_subscription_id,
		{},
		{ stripeAccount: stripeAccountId }
	);
	const item = subscription?.items?.data?.[0];
	if (!item?.id) throw new Error('Stripe subscription item not found.');

	await stripe.subscriptions.update(
		billing.stripe_subscription_id,
		{
			items: [
				{
					id: item.id,
					price: nextStripePriceId
				}
			],
			proration_behavior: 'none'
		},
		{ stripeAccount: stripeAccountId }
	);

	await serviceSupabase
		.from('group_membership_billing')
		.update({
			stripe_price_id: nextStripePriceId,
			updated_at: toIsoNow()
		})
		.eq('membership_id', membership.id);

	return nextStripePriceId;
}

async function loadMembershipById(serviceSupabase, membershipId) {
	const { data, error } = await serviceSupabase
		.from('group_memberships')
		.select('*')
		.eq('id', membershipId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function loadBillingBySubscriptionId(serviceSupabase, subscriptionId) {
	if (!subscriptionId) return null;
	const { data, error } = await serviceSupabase
		.from('group_membership_billing')
		.select('*')
		.eq('stripe_subscription_id', subscriptionId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function loadGroupById(serviceSupabase, groupId) {
	if (!groupId) return null;
	const { data, error } = await serviceSupabase
		.from('groups')
		.select('id,slug,name,website_url,social_links,public_contact_email')
		.eq('id', groupId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

function buildPolicyLink(baseUrl, groupSlug, policyVersion) {
	const suffix = `/groups/${encodeURIComponent(groupSlug)}/membership?policy=v${policyVersion || 1}`;
	if (!baseUrl) return suffix;
	return `${baseUrl}${suffix}`;
}

/**
 * @param {{ serviceSupabase: any, groupId: string, audienceFilters?: Record<string, any> }} options
 */
export async function resolveEmailAudience({ serviceSupabase, groupId, audienceFilters = {} }) {
	const statuses = Array.isArray(audienceFilters.statuses)
		? audienceFilters.statuses.map((value) => cleanText(value, 40)).filter(Boolean)
		: ['active'];
	const tierIds = Array.isArray(audienceFilters.tier_ids)
		? audienceFilters.tier_ids.map((value) => cleanText(value, 64)).filter(Boolean)
		: [];

	let memberships = [];
	if (statuses.length) {
		let query = serviceSupabase
			.from('group_memberships')
			.select('*')
			.eq('group_id', groupId)
			.in('status', statuses)
			.order('created_at', { ascending: false })
			.limit(2001);
		if (tierIds.length) query = query.in('tier_id', tierIds);
		const result = await query;
		if (result.error) throw new Error(result.error.message);
		memberships = result.data || [];
	}
	if ((memberships || []).length > 2000) {
		throw new Error(
			'This audience has more than 2,000 members. Narrow the audience before sending.'
		);
	}

	const seenUserIds = new Set();
	const memberRows = (memberships || []).filter((row) => {
		if (!row.user_id || seenUserIds.has(row.user_id)) return false;
		seenUserIds.add(row.user_id);
		return true;
	});
	const profileMap = await resolveProfileMapByUserIds(
		serviceSupabase,
		memberRows.map((row) => row.user_id)
	);

	const tierIdsToLoad = Array.from(new Set(memberRows.map((row) => row.tier_id).filter(Boolean)));
	let tierMap = new Map();
	if (tierIdsToLoad.length) {
		const { data: tiers } = await serviceSupabase
			.from('group_membership_tiers')
			.select('id,name')
			.in('id', tierIdsToLoad);
		tierMap = new Map((tiers || []).map((tier) => [tier.id, tier]));
	}

	const recipients = memberRows
		.map((membership) => {
			const rawProfile = profileMap.get(membership.user_id) || null;
			if (isMemberOptedOutOfGroupCampaigns(rawProfile, groupId)) {
				return null;
			}
			const profile = mergeScopedMemberContact(membership, rawProfile);
			const recipientEmail = sanitizeEmail(profile?.email);
			if (!recipientEmail) return null;
			return {
				kind: 'membership',
				membership,
				profile,
				tier: tierMap.get(membership.tier_id) || null,
				email: recipientEmail
			};
		})
		.filter(Boolean);

	if (audienceFilters.subscribers === true) {
		const { data: subscribers, error: subscriberError } = await serviceSupabase
			.from('group_email_subscribers')
			.select('*')
			.eq('group_id', groupId)
			.eq('status', 'subscribed')
			.order('created_at', { ascending: false })
			.limit(2001);
		if (subscriberError) throw new Error(subscriberError.message);
		const seenEmails = new Set(recipients.map((recipient) => recipient.email.toLowerCase()));
		for (const subscriber of subscribers || []) {
			const email = sanitizeEmail(subscriber.email);
			if (!email || seenEmails.has(email.toLowerCase())) continue;
			seenEmails.add(email.toLowerCase());
			recipients.push({
				kind: 'subscriber',
				subscriber,
				membership: null,
				profile: { first_name: subscriber.first_name || '', email },
				tier: null,
				email
			});
		}
	}

	if (recipients.length > 2000) {
		throw new Error('This audience has more than 2,000 people. Narrow it before sending.');
	}
	return recipients;
}

export async function loadUpcomingRideRows(serviceSupabase, groupId, { nowIso = toIsoNow() } = {}) {
	const { data } = await serviceSupabase
		.from('activity_events')
		.select(
			'id,slug,title,next_occurrence_start,next_occurrence_end,start_location_name,start_location_address,upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)'
		)
		.eq('activity_type', 'ride')
		.eq('status', 'published')
		.eq('host_group_id', groupId)
		.eq('upcoming_occurrences.status', 'scheduled')
		.gte('upcoming_occurrences.starts_at', nowIso)
		.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
		.limit(1, { referencedTable: 'upcoming_occurrences' })
		.limit(200);

	return (data || [])
		.map((ride) => {
			const embeddedOccurrences = ride.upcoming_occurrences ?? ride.activity_occurrences;
			const earliest = resolveEarliestFutureOccurrence(embeddedOccurrences, nowIso);
			if (!earliest) return null;
			return {
				...ride,
				next_occurrence_start: earliest.starts_at,
				next_occurrence_end: earliest.ends_at ?? null,
				nextOccurrenceStart: earliest.starts_at,
				nextOccurrenceEnd: earliest.ends_at ?? null
			};
		})
		.filter(Boolean)
		.sort(
			(left, right) =>
				compareIsoTimestamps(left.next_occurrence_start, right.next_occurrence_start) ||
				String(left.id).localeCompare(String(right.id))
		)
		.slice(0, 4);
}

async function loadUpcomingVolunteerRows(serviceSupabase, groupId) {
	const nowIso = toIsoNow();
	const { data } = await serviceSupabase
		.from('volunteer_events')
		.select('id,slug,title,event_start,location_name,location_address,status')
		.eq('host_group_id', groupId)
		.eq('status', 'published')
		.gte('event_start', nowIso)
		.order('event_start', { ascending: true })
		.limit(4);
	return data || [];
}

function renderRidesBlock(rides, baseUrl) {
	if (!rides.length)
		return { html: '<p>No upcoming rides scheduled.</p>', text: 'No upcoming rides.' };
	const htmlItems = rides
		.map((ride) => {
			const when = formatDate(ride.next_occurrence_start);
			const href = safeEmailHref(
				baseUrl
					? `${baseUrl}/ride/${encodeURIComponent(ride.slug)}`
					: `/ride/${encodeURIComponent(ride.slug)}`
			);
			const location = cleanText(ride.start_location_name || ride.start_location_address, 200);
			return `<li><a href="${escapeEmailHtmlValue(href)}">${escapeEmailHtmlValue(ride.title)}</a>${when ? ` - ${escapeEmailHtmlValue(when)}` : ''}${
				location ? ` (${escapeEmailHtmlValue(location)})` : ''
			}</li>`;
		})
		.join('');
	const textItems = rides
		.map((ride) => {
			const when = formatDate(ride.next_occurrence_start);
			const location = cleanText(ride.start_location_name || ride.start_location_address, 200);
			return `- ${ride.title}${when ? ` (${when})` : ''}${location ? ` @ ${location}` : ''}`;
		})
		.join('\n');
	return {
		html: `<h3>Upcoming Rides</h3><ul>${htmlItems}</ul>`,
		text: `Upcoming Rides\n${textItems}`
	};
}

function renderVolunteerBlock(events, baseUrl) {
	if (!events.length)
		return { html: '<p>No upcoming volunteer events.</p>', text: 'No upcoming volunteer events.' };
	const htmlItems = events
		.map((event) => {
			const when = formatDate(event.event_start);
			const href = safeEmailHref(
				baseUrl
					? `${baseUrl}/volunteer/${encodeURIComponent(event.slug)}`
					: `/volunteer/${encodeURIComponent(event.slug)}`
			);
			const location = cleanText(event.location_name || event.location_address, 200);
			return `<li><a href="${escapeEmailHtmlValue(href)}">${escapeEmailHtmlValue(event.title)}</a>${when ? ` - ${escapeEmailHtmlValue(when)}` : ''}${
				location ? ` (${escapeEmailHtmlValue(location)})` : ''
			}</li>`;
		})
		.join('');
	const textItems = events
		.map((event) => {
			const when = formatDate(event.event_start);
			const location = cleanText(event.location_name || event.location_address, 200);
			return `- ${event.title}${when ? ` (${when})` : ''}${location ? ` @ ${location}` : ''}`;
		})
		.join('\n');
	return {
		html: `<h3>Upcoming Volunteer Events</h3><ul>${htmlItems}</ul>`,
		text: `Upcoming Volunteer Events\n${textItems}`
	};
}

function renderGroupLinksBlock(group, baseUrl) {
	const links = [];
	if (group?.website_url) {
		links.push({ label: 'Group Website', href: group.website_url });
	}
	if (group?.slug) {
		links.push({
			label: 'Volunteer Page',
			href: `${baseUrl || ''}/volunteer/groups/${encodeURIComponent(group.slug)}`
		});
		links.push({
			label: 'Membership Page',
			href: `${baseUrl || ''}/groups/${encodeURIComponent(group.slug)}/membership`
		});
		links.push({
			label: 'Donation Page',
			href: `${baseUrl || ''}/groups/${encodeURIComponent(group.slug)}/donate`
		});
	}

	let socials = [];
	if (group?.social_links && typeof group.social_links === 'object') {
		socials = Object.entries(group.social_links)
			.filter(
				([platform, href]) =>
					platform !== 'cover_photo_alt' &&
					platform !== 'instagram_posts' &&
					typeof href === 'string' &&
					Boolean(href)
			)
			.slice(0, 6)
			.map(([platform, href]) => ({
				label: platform,
				href
			}));
	}

	const merged = [...links, ...socials]
		.map((entry) => ({ ...entry, href: safeEmailHref(entry.href) }))
		.filter((entry) => entry.href);
	if (!merged.length) {
		return { html: '<p>No group links configured yet.</p>', text: 'No group links configured.' };
	}

	return {
		html: `<h3>Group Links</h3><ul>${merged
			.map(
				(entry) =>
					`<li><a href="${escapeEmailHtmlValue(entry.href)}">${escapeEmailHtmlValue(entry.label)}</a></li>`
			)
			.join('')}</ul>`,
		text: `Group Links\n${merged.map((entry) => `- ${entry.label}: ${entry.href}`).join('\n')}`
	};
}

function extractStripeObjectId(value) {
	if (!value) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'object') return value.id || null;
	return null;
}

function extractSubscriptionIdFromInvoice(invoice) {
	return extractStripeObjectId(
		invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription
	);
}

function extractCurrentPeriodEndFromSubscription(subscription) {
	if (!subscription) return null;
	const value =
		subscription.items?.data?.[0]?.current_period_end ?? subscription.current_period_end;
	if (!value) return null;
	if (typeof value === 'number') return new Date(value * 1000).toISOString();
	const asDate = new Date(value);
	if (Number.isNaN(asDate.getTime())) return null;
	return asDate.toISOString();
}

function extractInvoiceNextBillingAt(invoice) {
	const nextAttempt = invoice?.next_payment_attempt;
	if (typeof nextAttempt === 'number') return new Date(nextAttempt * 1000).toISOString();
	const lines = invoice?.lines?.data;
	if (Array.isArray(lines) && lines.length > 0) {
		const periodEnd = lines[0]?.period?.end;
		if (typeof periodEnd === 'number') return new Date(periodEnd * 1000).toISOString();
	}
	return null;
}

/**
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, accessToken: string, user: any, userId: string, userEmail: string | null, userName: string | null, isAdmin: boolean, requestSupabase: any, serviceSupabase: any, group: any, canManage: true }
 * >}
 */
async function requireMembershipManager(cookies, groupSlug) {
	const auth = await getAuthContext(cookies);
	if (!auth) return { ok: false, status: 401, error: 'Authentication required.' };

	const group = await loadGroupBySlug(auth.requestSupabase, groupSlug);
	if (!group) return { ok: false, status: 404, error: 'Group not found.' };

	const canManage = await isGroupManager(auth.requestSupabase, group.id, auth.userId, auth.isAdmin);
	if (!canManage) {
		return {
			ok: false,
			status: 403,
			error: 'You do not have permission to manage this membership program.'
		};
	}

	return {
		ok: true,
		...auth,
		group,
		canManage
	};
}

/**
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, accessToken: string, user: any, userId: string, userEmail: string | null, userName: string | null, isAdmin: boolean, requestSupabase: any, serviceSupabase: any, group: any, canManage: boolean }
 * >}
 */
export async function requireMembershipUser(cookies, groupSlug) {
	const auth = await getAuthContext(cookies);
	if (!auth) return { ok: false, status: 401, error: 'Authentication required.' };

	const group = await loadGroupBySlug(auth.requestSupabase, groupSlug);
	if (!group) return { ok: false, status: 404, error: 'Group not found.' };

	const canManage = await isGroupManager(auth.requestSupabase, group.id, auth.userId, auth.isAdmin);
	return {
		ok: true,
		...auth,
		group,
		canManage
	};
}

async function ensureClaimedGroupForEnrollment(serviceSupabase, groupId) {
	const isClaimed = await getGroupClaimStatus(serviceSupabase, groupId);
	if (isClaimed !== true) {
		return {
			ok: false,
			status: 409,
			error: 'Online membership is unavailable until this group has been claimed by an organizer.'
		};
	}
	return { ok: true };
}

/**
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | {
 *       ok: true,
 *       data: {
 *         group: any,
 *         program: any,
 *         tiers: any[],
 *         form_fields: any[],
 *         stripe_connection: any,
 *         can_manage: boolean,
 *         is_owner?: boolean,
 *         owner_payment_emails_enabled?: boolean | null
 *       }
 *     }
 * >}
 */
export async function getMembershipProgramForViewer({
	cookies,
	groupSlug,
	includeInactive = false
}) {
	const viewer = await getViewerContext(cookies);
	const serviceSupabase = await getServiceSupabase();

	if (!viewer.userId) {
		return getPublicMembershipProgram(serviceSupabase, groupSlug);
	}

	const result = await resolveMembershipProgramForViewer({
		viewer,
		serviceSupabase,
		groupSlug,
		includeInactive,
		getGroupClaimStatusFn: getGroupClaimStatus,
		loadGroupBySlugFn: loadGroupBySlug,
		isGroupManagerFn: isGroupManager,
		loadDonationAccountFn: loadDonationAccountForGroup,
		buildStripeConnectionFn: buildGroupStripeConnection,
		ensureProgramFn: ensureProgram,
		loadProgramFn: loadProgram,
		ensureDefaultApplicationFieldsFn: ensureDefaultApplicationFields,
		loadProgramBundleFn: loadProgramBundle
	});

	if (result.ok && result.data?.can_manage && result.data?.group?.id) {
		const { data: ownerRow } = await serviceSupabase
			.from('group_members')
			.select('user_id')
			.eq('group_id', result.data.group.id)
			.eq('user_id', viewer.userId)
			.eq('role', 'owner')
			.maybeSingle();
		const viewerIsOwner = Boolean(ownerRow?.user_id);
		let ownerPaymentPref = true;
		if (viewerIsOwner) {
			const { data: ownerProfile } = await serviceSupabase
				.from('profiles')
				.select('metadata')
				.eq('user_id', viewer.userId)
				.maybeSingle();
			ownerPaymentPref = isOwnerPaymentEmailsEnabled(ownerProfile?.metadata, result.data.group.id);
		}
		return {
			...result,
			data: {
				...result.data,
				is_owner: viewerIsOwner,
				owner_payment_emails_enabled: viewerIsOwner ? ownerPaymentPref : null
			}
		};
	}

	return result;
}

export async function updateMembershipProgram({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const before = await ensureProgram(serviceSupabase, auth.group.id);
	const now = toIsoNow();
	const { tiers: existingTiers, fields: existingFields } = await loadProgramBundle(
		serviceSupabase,
		before.id,
		{
			includeInactive: true
		}
	);

	const saveResult = await executeUnifiedProgramAndTiersSave({
		serviceSupabase,
		before,
		existingTiers,
		existingFields,
		payload,
		now,
		onTierCreated: async (createdTier) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'tier.created',
				entity_type: 'group_membership_tier',
				entity_id: createdTier.id,
				after_snapshot: createdTier
			});
		},
		onTierUpdated: async (beforeTier, updatedTier) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'tier.updated',
				entity_type: 'group_membership_tier',
				entity_id: updatedTier.id,
				before_snapshot: beforeTier,
				after_snapshot: updatedTier
			});
		},
		onTierDeleted: async (deletedTier) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'tier.deleted',
				entity_type: 'group_membership_tier',
				entity_id: deletedTier.id,
				before_snapshot: deletedTier
			});
		},
		onFieldCreated: async (createdField) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'form_field.created',
				entity_type: 'group_membership_form_field',
				entity_id: createdField.id,
				after_snapshot: createdField
			});
		},
		onFieldUpdated: async (beforeField, updatedField) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'form_field.updated',
				entity_type: 'group_membership_form_field',
				entity_id: updatedField.id,
				before_snapshot: beforeField,
				after_snapshot: updatedField
			});
		},
		onFieldDeleted: async (deletedField) => {
			await writeAuditLog(serviceSupabase, {
				group_id: auth.group.id,
				actor_user_id: auth.userId,
				action: 'form_field.deleted',
				entity_type: 'group_membership_form_field',
				entity_id: deletedField.id,
				before_snapshot: deletedField
			});
		}
	});
	if (!saveResult.ok) return saveResult;
	const finalProgram = saveResult.program;
	const { hasPolicyMarkdown, policyChanged, shouldBumpPolicyVersion } = saveResult;

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'program.updated',
		entity_type: 'group_membership_program',
		entity_id: finalProgram.id,
		before_snapshot: before,
		after_snapshot: finalProgram
	});

	if (hasPolicyMarkdown && (policyChanged || shouldBumpPolicyVersion)) {
		await writeAuditLog(serviceSupabase, {
			group_id: auth.group.id,
			actor_user_id: auth.userId,
			action: 'policy.updated',
			entity_type: 'group_membership_program',
			entity_id: finalProgram.id,
			before_snapshot: {
				policy_markdown: before.policy_markdown,
				policy_version: before.policy_version
			},
			after_snapshot: {
				policy_markdown: finalProgram.policy_markdown,
				policy_version: finalProgram.policy_version
			}
		});
	}

	const [{ tiers, fields }, stripeConnection] = await Promise.all([
		loadProgramBundle(serviceSupabase, before.id, { includeInactive: true }),
		buildGroupStripeConnection(serviceSupabase, auth.group, { canManage: true })
	]);

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });

	return {
		ok: true,
		data: {
			...finalProgram,
			program: finalProgram,
			tiers,
			form_fields: fields,
			stripe_connection: stripeConnection
		}
	};
}

export async function updateMembershipPolicy({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const before = await ensureProgram(serviceSupabase, auth.group.id);
	const markdown = cleanText(payload?.policy_markdown ?? '', 50000);
	const bumpVersion = normalizeBoolean(payload?.bump_version, true);

	const updates = {
		policy_markdown: markdown,
		policy_updated_at: toIsoNow(),
		updated_at: toIsoNow(),
		policy_version: bumpVersion
			? (normalizeInteger(before.policy_version, 1) || 1) + 1
			: before.policy_version
	};

	const { data, error } = await serviceSupabase
		.from('group_membership_programs')
		.update(updates)
		.eq('id', before.id)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'policy.updated',
		entity_type: 'group_membership_program',
		entity_id: data.id,
		before_snapshot: {
			policy_markdown: before.policy_markdown,
			policy_version: before.policy_version
		},
		after_snapshot: { policy_markdown: data.policy_markdown, policy_version: data.policy_version }
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data };
}

export async function listMembershipTiers({ cookies, groupSlug, includeInactive = false }) {
	const viewerResult = await getMembershipProgramForViewer({
		cookies,
		groupSlug,
		includeInactive
	});
	if (!viewerResult.ok) return viewerResult;
	return {
		ok: true,
		data: {
			group: viewerResult.data.group,
			program: viewerResult.data.program,
			tiers: viewerResult.data.tiers,
			can_manage: viewerResult.data.can_manage
		}
	};
}

export async function seedDefaultMembershipTiers({ cookies, groupSlug }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const program = await ensureProgram(serviceSupabase, auth.group.id);
	const { tiers: existingTiers } = await loadProgramBundle(serviceSupabase, program.id, {
		includeInactive: true
	});

	const now = toIsoNow();
	const templateByKey = new Map(
		DEFAULT_MEMBERSHIP_TIER_TEMPLATES.map((template) => [
			buildMembershipTierTemplateKey(template),
			template
		])
	);
	const existingByKey = new Map(
		(existingTiers || []).map((tier) => [buildMembershipTierTemplateKey(tier), tier])
	);

	const created = [];
	const updated = [];
	let desiredDefaultTierId = null;
	for (const [key, template] of templateByKey.entries()) {
		const existing = existingByKey.get(key);
		const payload = {
			name: template.name,
			description: template.description,
			amount_cents: template.amount_cents,
			monthly_amount_cents:
				template.billing_type === 'one_time'
					? null
					: normalizeNullableAmountCents(template.monthly_amount_cents ?? template.amount_cents),
			annual_amount_cents: normalizeNullableAmountCents(template.annual_amount_cents),
			currency: template.currency,
			billing_type: template.billing_type,
			interval_unit: template.billing_type === 'recurring' ? template.interval_unit : null,
			interval_count: template.billing_type === 'recurring' ? template.interval_count : null,
			// Set default in a second pass to avoid unique-index collisions.
			is_default: false,
			is_active: template.is_active !== false,
			allow_custom_amount: template.allow_custom_amount === true,
			min_amount_cents:
				template.allow_custom_amount === true
					? normalizeInteger(template.min_amount_cents, 0) || 0
					: null
		};

		if (existing) {
			const updatePayload = {
				...payload,
				sort_order: template.is_default
					? 0
					: DEFAULT_MEMBERSHIP_TIER_TEMPLATES.indexOf(template) + 1,
				updated_at: now
			};
			const { data: nextTier, error: updateError } = await serviceSupabase
				.from('group_membership_tiers')
				.update(updatePayload)
				.eq('id', existing.id)
				.select('*')
				.single();
			if (updateError) return { ok: false, status: 400, error: updateError.message };
			updated.push(nextTier);
			if (template.is_default === true) {
				desiredDefaultTierId = nextTier.id;
			}
			continue;
		}

		const insertPayload = {
			program_id: program.id,
			...payload,
			sort_order: template.is_default ? 0 : DEFAULT_MEMBERSHIP_TIER_TEMPLATES.indexOf(template) + 1,
			stripe_price_id: null,
			stripe_product_id: null,
			stripe_monthly_price_id: null,
			stripe_annual_price_id: null,
			stripe_account_id: null,
			created_at: now,
			updated_at: now
		};
		const { data: createdTier, error: createError } = await serviceSupabase
			.from('group_membership_tiers')
			.insert(insertPayload)
			.select('*')
			.single();
		if (createError) return { ok: false, status: 400, error: createError.message };
		created.push(createdTier);
		if (template.is_default === true) {
			desiredDefaultTierId = createdTier.id;
		}
	}

	if (desiredDefaultTierId) {
		const syncResult = await syncProgramDefaultTier(
			serviceSupabase,
			program.id,
			desiredDefaultTierId,
			now
		);
		if (!syncResult.ok) return syncResult;
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'tiers.seeded_default_catalog',
		entity_type: 'group_membership_program',
		entity_id: program.id,
		after_snapshot: {
			created_count: created.length,
			updated_count: updated.length,
			total_templates: DEFAULT_MEMBERSHIP_TIER_TEMPLATES.length
		}
	});

	const { tiers } = await loadProgramBundle(serviceSupabase, program.id, { includeInactive: true });
	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return {
		ok: true,
		data: {
			created_count: created.length,
			updated_count: updated.length,
			tiers
		}
	};
}

export async function createMembershipTier({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const program = await ensureProgram(serviceSupabase, auth.group.id);

	const now = toIsoNow();
	const isDefault = normalizeBoolean(payload?.is_default, false);
	const insertPayload = buildTierCreatePayload(program.id, payload, now);

	if (!insertPayload.name) {
		return { ok: false, status: 400, error: 'Tier name is required.' };
	}

	const { data: insertedTier, error } = await serviceSupabase
		.from('group_membership_tiers')
		.insert({
			...insertPayload,
			is_default: false
		})
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	let data = insertedTier;
	if (isDefault && insertPayload.is_active !== false) {
		const syncResult = await syncProgramDefaultTier(
			serviceSupabase,
			program.id,
			insertedTier.id,
			insertPayload.updated_at
		);
		if (!syncResult.ok) return syncResult;
		data = { ...insertedTier, is_default: true };
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'tier.created',
		entity_type: 'group_membership_tier',
		entity_id: data.id,
		after_snapshot: data
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data };
}

export async function updateMembershipTier({ cookies, groupSlug, tierId, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const before = await loadTierById(serviceSupabase, tierId);
	if (!before) return { ok: false, status: 404, error: 'Tier not found.' };

	const program = await ensureProgram(serviceSupabase, auth.group.id);
	if (before.program_id !== program.id) {
		return { ok: false, status: 403, error: 'Tier does not belong to this group.' };
	}

	const updates = buildTierUpdatePayload(before, payload);

	if (!updates.name) return { ok: false, status: 400, error: 'Tier name is required.' };

	const wantsDefault = updates.is_default === true && updates.is_active !== false;
	const { data: updatedTier, error } = await serviceSupabase
		.from('group_membership_tiers')
		.update({
			...updates,
			is_default: before.is_default
		})
		.eq('id', before.id)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	let data = updatedTier;
	if (wantsDefault) {
		const syncResult = await syncProgramDefaultTier(
			serviceSupabase,
			program.id,
			before.id,
			updates.updated_at
		);
		if (!syncResult.ok) return syncResult;
		data = { ...updatedTier, is_default: true };
	} else if (
		(before.is_default === true || program.default_tier_id === before.id) &&
		(updates.is_default === false || updates.is_active === false)
	) {
		const syncResult = await syncProgramDefaultTier(
			serviceSupabase,
			program.id,
			null,
			updates.updated_at
		);
		if (!syncResult.ok) return syncResult;
		data = { ...updatedTier, is_default: false };
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'tier.updated',
		entity_type: 'group_membership_tier',
		entity_id: data.id,
		before_snapshot: before,
		after_snapshot: data
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data };
}

export async function deleteMembershipTier({ cookies, groupSlug, tierId }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const before = await loadTierById(serviceSupabase, tierId);
	if (!before) return { ok: false, status: 404, error: 'Tier not found.' };

	const program = await ensureProgram(serviceSupabase, auth.group.id);
	if (before.program_id !== program.id) {
		return { ok: false, status: 403, error: 'Tier does not belong to this group.' };
	}

	const [
		{ data: referencedMemberships, error: referencedError },
		{ data: referencedApplications, error: referencedApplicationsError },
		{ data: referencedTierChanges, error: referencedTierChangesError },
		{ data: referencedPaymentTransitions, error: referencedTransitionsError }
	] = await Promise.all([
		serviceSupabase.from('group_memberships').select('id,status').eq('tier_id', tierId),
		serviceSupabase
			.from('group_membership_applications')
			.select('id')
			.eq('selected_tier_id', tierId)
			.limit(1),
		serviceSupabase
			.from('group_membership_tier_change_requests')
			.select('id')
			.eq('requested_tier_id', tierId)
			.limit(1),
		serviceSupabase
			.from('group_membership_payment_transitions')
			.select('id')
			.eq('tier_id', tierId)
			.limit(1)
	]);
	if (referencedError) return { ok: false, status: 400, error: referencedError.message };
	if (referencedApplicationsError) {
		return { ok: false, status: 400, error: referencedApplicationsError.message };
	}
	if (referencedTierChangesError) {
		return { ok: false, status: 400, error: referencedTierChangesError.message };
	}
	if (
		referencedTransitionsError &&
		!['42P01', 'PGRST205'].includes(String(referencedTransitionsError.code || '').toUpperCase())
	) {
		return { ok: false, status: 503, error: referencedTransitionsError.message };
	}
	const liveStatuses = new Set(['active', 'past_due', 'paused']);
	if (
		(referencedMemberships || []).some((row) =>
			liveStatuses.has(String(row?.status || '').toLowerCase())
		)
	) {
		return {
			ok: false,
			status: 409,
			error:
				'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
		};
	}

	const now = new Date().toISOString();
	const hasHistoricalReferences =
		(referencedMemberships || []).length > 0 ||
		(referencedApplications || []).length > 0 ||
		(referencedTierChanges || []).length > 0 ||
		(referencedPaymentTransitions || []).length > 0;
	if (hasHistoricalReferences) {
		const { error: softError } = await serviceSupabase
			.from('group_membership_tiers')
			.update({ is_active: false, is_default: false, updated_at: now })
			.eq('id', tierId);
		if (softError) return { ok: false, status: 400, error: softError.message };
	} else {
		const { error } = await serviceSupabase
			.from('group_membership_tiers')
			.delete()
			.eq('id', tierId);
		if (error) {
			if (String(error.code || '') === '23503') {
				const { error: fallbackError } = await serviceSupabase
					.from('group_membership_tiers')
					.update({ is_active: false, is_default: false, updated_at: now })
					.eq('id', tierId);
				if (fallbackError) return { ok: false, status: 400, error: fallbackError.message };
			} else {
				return { ok: false, status: 400, error: error.message };
			}
		}
	}

	if (program.default_tier_id === tierId || before.is_default === true) {
		await syncProgramDefaultTier(serviceSupabase, program.id, null);
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'tier.deleted',
		entity_type: 'group_membership_tier',
		entity_id: tierId,
		before_snapshot: before
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data: { id: tierId } };
}

export async function listMembershipFormFields({ cookies, groupSlug, includeInactive = false }) {
	const viewerResult = await getMembershipProgramForViewer({
		cookies,
		groupSlug,
		includeInactive
	});
	if (!viewerResult.ok) return viewerResult;
	return {
		ok: true,
		data: {
			group: viewerResult.data.group,
			program: viewerResult.data.program,
			form_fields: viewerResult.data.form_fields,
			can_manage: viewerResult.data.can_manage
		}
	};
}

export async function createMembershipFormField({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;
	const program = await ensureProgram(serviceSupabase, auth.group.id);

	const fieldType = cleanText(payload?.field_type, 32).toLowerCase();
	const allowedTypes = new Set([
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
	if (!allowedTypes.has(fieldType)) {
		return { ok: false, status: 400, error: 'Unsupported field_type.' };
	}

	const options = Array.isArray(payload?.options_json)
		? payload.options_json
		: typeof payload?.options_json === 'string' && payload.options_json
			? payload.options_json
			: [];

	const insertPayload = {
		program_id: program.id,
		field_type: fieldType,
		label: cleanText(payload?.label || '', 120),
		help_text: cleanNullableText(payload?.help_text, 1000),
		required: normalizeBoolean(payload?.required, false),
		options_json: options,
		sort_order: normalizeInteger(payload?.sort_order, 0) || 0,
		active: normalizeBoolean(payload?.active, true),
		created_at: toIsoNow(),
		updated_at: toIsoNow()
	};

	if (!insertPayload.label) {
		return { ok: false, status: 400, error: 'Field label is required.' };
	}

	const { data, error } = await serviceSupabase
		.from('group_membership_form_fields')
		.insert(insertPayload)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'form_field.created',
		entity_type: 'group_membership_form_field',
		entity_id: data.id,
		after_snapshot: data
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data };
}

export async function updateMembershipFormField({ cookies, groupSlug, fieldId, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_form_fields')
		.select('*')
		.eq('id', fieldId)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before) return { ok: false, status: 404, error: 'Form field not found.' };

	const program = await ensureProgram(serviceSupabase, auth.group.id);
	if (before.program_id !== program.id) {
		return { ok: false, status: 403, error: 'Field does not belong to this group.' };
	}

	const allowedTypes = new Set([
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
	const nextFieldType =
		payload?.field_type !== undefined
			? cleanText(payload.field_type, 32).toLowerCase()
			: before.field_type;
	if (!allowedTypes.has(nextFieldType)) {
		return { ok: false, status: 400, error: 'Unsupported field_type.' };
	}

	const updates = {
		field_type: nextFieldType,
		label: payload?.label !== undefined ? cleanText(payload.label, 120) : before.label,
		help_text:
			payload?.help_text !== undefined
				? cleanNullableText(payload.help_text, 1000)
				: before.help_text,
		required:
			payload?.required !== undefined
				? normalizeBoolean(payload.required, before.required === true)
				: before.required,
		options_json:
			payload?.options_json !== undefined
				? normalizeFormFieldOptions(payload.options_json)
				: before.options_json || [],
		sort_order:
			payload?.sort_order !== undefined
				? normalizeInteger(payload.sort_order, before.sort_order || 0)
				: before.sort_order,
		active:
			payload?.active !== undefined
				? normalizeBoolean(payload.active, before.active !== false)
				: before.active,
		updated_at: toIsoNow()
	};

	if (!updates.label) {
		return { ok: false, status: 400, error: 'Field label is required.' };
	}

	const { data, error } = await serviceSupabase
		.from('group_membership_form_fields')
		.update(updates)
		.eq('id', fieldId)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'form_field.updated',
		entity_type: 'group_membership_form_field',
		entity_id: data.id,
		before_snapshot: before,
		after_snapshot: data
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data };
}

export async function deleteMembershipFormField({ cookies, groupSlug, fieldId }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_form_fields')
		.select('*')
		.eq('id', fieldId)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before) return { ok: false, status: 404, error: 'Form field not found.' };

	const program = await ensureProgram(serviceSupabase, auth.group.id);
	if (before.program_id !== program.id) {
		return { ok: false, status: 403, error: 'Field does not belong to this group.' };
	}

	const { data: referencedAnswers, error: referencedAnswersError } = await serviceSupabase
		.from('group_membership_application_answers')
		.select('id')
		.eq('field_id', fieldId)
		.limit(1);
	if (referencedAnswersError) {
		return { ok: false, status: 400, error: referencedAnswersError.message };
	}

	const now = toIsoNow();
	let softDeleted = false;
	if ((referencedAnswers || []).length > 0) {
		const { error: deactivateError } = await serviceSupabase
			.from('group_membership_form_fields')
			.update({ active: false, required: false, updated_at: now })
			.eq('id', fieldId)
			.eq('program_id', program.id);
		if (deactivateError) return { ok: false, status: 400, error: deactivateError.message };
		softDeleted = true;
	} else {
		const { error } = await serviceSupabase
			.from('group_membership_form_fields')
			.delete()
			.eq('id', fieldId)
			.eq('program_id', program.id);
		if (error) {
			if (String(error.code || '') === '23503') {
				const { error: fallbackError } = await serviceSupabase
					.from('group_membership_form_fields')
					.update({ active: false, required: false, updated_at: now })
					.eq('id', fieldId)
					.eq('program_id', program.id);
				if (fallbackError) return { ok: false, status: 400, error: fallbackError.message };
				softDeleted = true;
			} else {
				return { ok: false, status: 400, error: error.message };
			}
		}
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'form_field.deleted',
		entity_type: 'group_membership_form_field',
		entity_id: fieldId,
		before_snapshot: before
	});

	invalidateGroupSnapshotCache({ groupId: auth.group.id, slug: auth.group.slug || groupSlug });
	return { ok: true, data: { id: fieldId, deactivated: softDeleted } };
}

export async function applyForMembership({ cookies, groupSlug, payload, fetchImpl }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
	if (!claimGuard.ok) return claimGuard;
	await ensureUserGlobalProfileDefaults({
		serviceSupabase,
		userId: auth.userId,
		currentEmail: auth.userEmail,
		profilePayload: payload?.profile
	});
	const scopedContact = extractScopedContactColumns(payload?.profile, {
		contact_full_name: auth.userName,
		contact_email: auth.userEmail
	});
	const { program, tier, fields } = await resolveGroupProgramAndTier(
		serviceSupabase,
		auth.group.id,
		cleanNullableText(payload?.selected_tier_id, 64)
	);

	if (!program || program.enabled === false) {
		return { ok: false, status: 409, error: 'Membership is not currently enabled for this group.' };
	}

	// Intentional: existing active members already passed admission review and manage/upgrade
	// their tier directly rather than queuing duplicate membership applications.
	const { data: activeMembershipRows, error: activeMembershipError } = await serviceSupabase
		.from('group_memberships')
		.select('id,status')
		.eq('group_id', auth.group.id)
		.eq('user_id', auth.userId)
		.eq('status', 'active')
		.order('created_at', { ascending: false })
		.limit(1);
	if (activeMembershipError) throw new Error(activeMembershipError.message);
	if (activeMembershipRows?.length) {
		return {
			ok: false,
			status: 409,
			error:
				'You already have an active membership in this group. Manage or upgrade your tier from your membership page.'
		};
	}

	const { data: openApplicationRows, error: openApplicationError } = await serviceSupabase
		.from('group_membership_applications')
		.select('id,status')
		.eq('group_id', auth.group.id)
		.eq('user_id', auth.userId)
		.in('status', ['submitted', 'under_review', 'approved', 'payment_pending'])
		.order('submitted_at', { ascending: false })
		.limit(1);
	if (openApplicationError) throw new Error(openApplicationError.message);
	if (openApplicationRows?.length) {
		return {
			ok: false,
			status: 409,
			error: 'You already have an open membership application for this group.'
		};
	}

	const contributionMode = normalizeContributionMode(program.contribution_mode, 'donation');
	if (contributionMode === 'paid' && !tier) {
		return {
			ok: false,
			status: 400,
			error: 'Select a membership tier.'
		};
	}
	const isOneTimeTier = tier?.billing_type === 'one_time';
	const requestedInterval = cleanNullableText(payload?.billing_interval, 16);
	const billingInterval =
		tier && !isOneTimeTier ? resolveTierBillingInterval(tier, requestedInterval || 'month') : null;
	const customAmountCents = tier?.allow_custom_amount
		? normalizeCustomAmountCents(payload?.custom_amount_cents, tier.min_amount_cents || 0)
		: null;
	if (
		tier?.allow_custom_amount &&
		payload?.custom_amount_cents !== undefined &&
		payload?.custom_amount_cents !== null &&
		customAmountCents === null
	) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(tier.min_amount_cents || 0)}.`
		};
	}
	if (contributionMode === 'paid' && tier) {
		if (!isOneTimeTier && !billingInterval) {
			return {
				ok: false,
				status: 400,
				error: 'This tier does not have a monthly or annual rate configured.'
			};
		}
		if (tier.allow_custom_amount && customAmountCents === null) {
			return {
				ok: false,
				status: 400,
				error: `Enter an amount of at least ${formatMoneyFromCents(Math.max(1, tier.min_amount_cents || 0))}.`
			};
		}
		const tierAmountCents = isOneTimeTier
			? normalizeAmountCents(tier.amount_cents, 0)
			: normalizeAmountCents(resolveTierAmountByInterval(tier, billingInterval), 0);
		const finalAmountCents = customAmountCents ?? tierAmountCents;
		if (finalAmountCents <= 0) {
			return {
				ok: false,
				status: 400,
				error:
					'Paid mode requires selecting a tier with a non-zero monthly, annual, or one-time amount.'
			};
		}
	}

	const selectedTierId = tier?.id || null;
	const submittedAt = toIsoNow();
	const answers = Array.isArray(payload?.answers) ? payload.answers : [];
	const answerByFieldId = new Map(
		answers.map((answer) => [cleanText(answer?.field_id, 64), answer?.value_json ?? null])
	);
	for (const field of fields.filter((entry) => entry.active !== false && entry.required === true)) {
		const value = answerByFieldId.get(field.id);
		const hasValue = Array.isArray(value)
			? value.length > 0
			: typeof value === 'boolean'
				? value === true
				: cleanText(value ?? '', 1000).length > 0;
		if (!hasValue) {
			return { ok: false, status: 400, error: `${field.label} is required.` };
		}
	}
	const applicationPayload = {
		group_id: auth.group.id,
		user_id: auth.userId,
		status: 'submitted',
		selected_tier_id: selectedTierId,
		billing_interval: billingInterval,
		custom_amount_cents: customAmountCents,
		policy_version_accepted: normalizeInteger(program.policy_version, 1) || 1,
		contact_full_name: scopedContact.contact_full_name,
		contact_email: scopedContact.contact_email,
		contact_phone: scopedContact.contact_phone,
		submitted_at: submittedAt,
		created_at: submittedAt,
		updated_at: submittedAt
	};

	const { data: application, error: appError } = await insertWithScopedContactFallback(
		serviceSupabase,
		'group_membership_applications',
		applicationPayload
	);
	if (appError) return { ok: false, status: 400, error: appError.message };

	if (answers.length && fields.length) {
		const validFieldIds = new Set(
			fields.filter((field) => field.active !== false).map((field) => field.id)
		);
		const insertAnswers = answers
			.map((answer) => ({
				application_id: application.id,
				field_id: cleanText(answer?.field_id, 64),
				value_json: answer?.value_json ?? null,
				created_at: submittedAt,
				updated_at: submittedAt
			}))
			.filter((answer) => answer.field_id && validFieldIds.has(answer.field_id));
		if (insertAnswers.length) {
			await serviceSupabase.from('group_membership_application_answers').insert(insertAnswers);
		}
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'application.submitted',
		entity_type: 'group_membership_application',
		entity_id: application.id,
		after_snapshot: application
	});

	await sendOwnerNotification({
		serviceSupabase,
		group: auth.group,
		subject: `New membership application: ${auth.group.name}`,
		html: `<p>A new membership application was submitted for <strong>${auth.group.name}</strong>.</p><p>Application ID: ${application.id}</p>`,
		text: `A new membership application was submitted for ${auth.group.name}.\nApplication ID: ${application.id}`,
		tags: [{ Name: 'context', Value: 'membership-application-submitted' }],
		fetchImpl
	});

	return { ok: true, data: application };
}

export async function joinMembership({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
	if (!claimGuard.ok) return claimGuard;
	await ensureUserGlobalProfileDefaults({
		serviceSupabase,
		userId: auth.userId,
		currentEmail: auth.userEmail,
		profilePayload: payload?.profile
	});
	const scopedContact = extractScopedContactColumns(payload?.profile, {
		contact_full_name: auth.userName,
		contact_email: auth.userEmail
	});
	const requestedTierId = cleanNullableText(payload?.tier_id, 64);
	const requestedInterval = cleanNullableText(payload?.billing_interval, 16);
	const { program, tier } = await resolveGroupProgramAndTier(
		serviceSupabase,
		auth.group.id,
		requestedTierId
	);

	if (!program || program.enabled === false) {
		return { ok: false, status: 409, error: 'Membership is not currently enabled for this group.' };
	}
	// Intentional: only existing active members in private_request programs bypass
	// the application gate because they were already admitted and are in good standing.
	if (program.access_mode === 'private_request') {
		const { data: activeRows, error: activeError } = await serviceSupabase
			.from('group_memberships')
			.select('id,status')
			.eq('group_id', auth.group.id)
			.eq('user_id', auth.userId)
			.eq('status', 'active')
			.order('created_at', { ascending: false })
			.limit(1);
		if (activeError) throw new Error(activeError.message);
		if (!activeRows?.length) {
			return {
				ok: false,
				status: 403,
				error: 'This group requires an approved application before joining.'
			};
		}
	}
	if (!tier) {
		return { ok: false, status: 400, error: 'Select a membership tier.' };
	}

	const billingInterval = resolveTierBillingInterval(tier, requestedInterval);
	const amountCents = normalizeAmountCents(resolveTierAmountByInterval(tier, billingInterval), 0);
	const customAmountCents = tier.allow_custom_amount
		? normalizeCustomAmountCents(payload?.custom_amount_cents, tier.min_amount_cents || 0)
		: null;
	const finalAmountCents = customAmountCents ?? amountCents;
	const contributionMode = normalizeContributionMode(program.contribution_mode, 'donation');
	const requiresCheckout =
		contributionMode === 'paid' ? true : Boolean(billingInterval) && finalAmountCents > 0;
	if (tier.allow_custom_amount && contributionMode === 'paid' && customAmountCents === null) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(tier.min_amount_cents || 0)}.`
		};
	}
	if (contributionMode === 'paid' && finalAmountCents <= 0) {
		return { ok: false, status: 400, error: 'Paid mode requires a tier with a non-zero amount.' };
	}
	if (requiresCheckout) {
		return {
			ok: true,
			data: {
				requires_checkout: true,
				billing_interval: billingInterval,
				custom_amount_cents: customAmountCents,
				tier,
				message: 'Complete checkout to activate this membership.'
			}
		};
	}

	const freeResult = await applyZeroPaymentMembership({
		serviceSupabase,
		groupId: auth.group.id,
		userId: auth.userId,
		tier,
		billingInterval: tier.billing_type === 'one_time' ? null : billingInterval,
		contactProfile: scopedContact,
		source: 'online',
		status: 'active'
	});
	if (!freeResult.ok) return { ok: false, status: freeResult.status, error: freeResult.error };
	const membership = freeResult.membership;

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: freeResult.action === 'joined' ? 'membership.joined' : 'membership.tier_changed',
		entity_type: 'group_membership',
		entity_id: membership.id,
		after_snapshot: membership
	});

	return { ok: true, data: { membership, requires_checkout: false } };
}

export async function createMembershipCheckout({ cookies, groupSlug, payload, requestUrl }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
	if (!claimGuard.ok) return claimGuard;
	await ensureUserGlobalProfileDefaults({
		serviceSupabase,
		userId: auth.userId,
		currentEmail: auth.userEmail,
		profilePayload: payload?.profile
	});
	const requestedTierId = cleanNullableText(payload?.tier_id, 64);
	const requestedInterval = cleanNullableText(payload?.billing_interval, 16);
	const applicationId = cleanNullableText(payload?.application_id, 64);
	const {
		program,
		tier: initialTier,
		tiers
	} = await resolveGroupProgramAndTier(serviceSupabase, auth.group.id, requestedTierId);

	if (!program || program.enabled === false) {
		return { ok: false, status: 409, error: 'Membership is not currently enabled for this group.' };
	}

	// Intentional: only existing active members in private_request programs bypass
	// the application gate because they were already admitted and are in good standing.
	let existingMembership = null;
	if (program.access_mode === 'private_request') {
		const { data: existingRows, error: existingMembershipError } = await serviceSupabase
			.from('group_memberships')
			.select('id,status,tier_id')
			.eq('group_id', auth.group.id)
			.eq('user_id', auth.userId)
			.eq('status', 'active')
			.order('created_at', { ascending: false })
			.limit(1);
		if (existingMembershipError) throw new Error(existingMembershipError.message);
		existingMembership = existingRows?.[0] || null;
	}

	let application = null;
	if (program.access_mode === 'private_request' && !existingMembership) {
		if (!applicationId) {
			return {
				ok: false,
				status: 400,
				error: 'Application ID is required before payment for private memberships.'
			};
		}
		application = await resolveApplicationContext(serviceSupabase, applicationId);
		if (
			!application ||
			application.group_id !== auth.group.id ||
			application.user_id !== auth.userId
		) {
			return { ok: false, status: 404, error: 'Application not found.' };
		}
		if (!['approved', 'payment_pending'].includes(application.status)) {
			return {
				ok: false,
				status: 409,
				error: 'Application must be approved before checkout is available.'
			};
		}
	} else if (existingMembership && applicationId) {
		// If an active member explicitly references an open approved/payment_pending
		// application (e.g. legacy admin-approved upgrade), attach it so completion
		// closes the row cleanly while ignoring historical completed applications.
		const candidateApp = await resolveApplicationContext(serviceSupabase, applicationId);
		if (
			candidateApp &&
			candidateApp.group_id === auth.group.id &&
			candidateApp.user_id === auth.userId &&
			['approved', 'payment_pending'].includes(candidateApp.status)
		) {
			application = candidateApp;
		}
	}

	let tier = initialTier;
	if (application?.selected_tier_id) {
		if (requestedTierId && requestedTierId !== application.selected_tier_id) {
			return {
				ok: false,
				status: 403,
				error: 'You can only complete payment for your approved membership tier.'
			};
		}
		tier =
			tiers.find(
				(entry) => entry.id === application.selected_tier_id && entry.is_active !== false
			) || null;
	}
	if (!tier) return { ok: false, status: 400, error: 'Select a membership tier.' };

	const isOneTimeTier = tier.billing_type === 'one_time';
	const savedApplicationInterval = cleanNullableText(application?.billing_interval, 16);
	const effectiveRequestedInterval = savedApplicationInterval || requestedInterval;
	const billingInterval = isOneTimeTier
		? null
		: resolveTierBillingInterval(tier, effectiveRequestedInterval);
	const contributionMode = normalizeContributionMode(program.contribution_mode, 'donation');
	if (!isOneTimeTier && !billingInterval) {
		return {
			ok: false,
			status: 400,
			error: 'This tier does not have a monthly or annual rate configured.'
		};
	}
	const tierAmount = isOneTimeTier
		? normalizeAmountCents(tier.amount_cents, 0)
		: normalizeAmountCents(resolveTierAmountByInterval(tier, billingInterval), 0);
	const hasSavedCustomAmount =
		tier.allow_custom_amount &&
		application &&
		application.custom_amount_cents !== null &&
		application.custom_amount_cents !== undefined;
	const customAmountCents = tier.allow_custom_amount
		? hasSavedCustomAmount
			? normalizeCustomAmountCents(application.custom_amount_cents, tier.min_amount_cents || 0)
			: normalizeCustomAmountCents(payload?.custom_amount_cents, tier.min_amount_cents || 0)
		: null;
	if (
		tier.allow_custom_amount &&
		!hasSavedCustomAmount &&
		payload?.custom_amount_cents !== undefined &&
		payload?.custom_amount_cents !== null &&
		customAmountCents === null
	) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(tier.min_amount_cents || 0)}.`
		};
	}
	if (tier.allow_custom_amount && contributionMode === 'paid' && customAmountCents === null) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(Math.max(1, tier.min_amount_cents || 0))}.`
		};
	}
	const finalAmount = customAmountCents ?? tierAmount;

	const scopedContact = extractScopedContactColumns(payload?.profile, {
		contact_full_name: application?.contact_full_name || auth.userName,
		contact_email: application?.contact_email || auth.userEmail,
		contact_phone: application?.contact_phone || null
	});

	if (contributionMode === 'donation' && finalAmount <= 0) {
		const freeResult = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: auth.group.id,
			userId: auth.userId,
			tier,
			billingInterval: tier.billing_type === 'one_time' ? null : billingInterval,
			contactProfile: scopedContact,
			applicationId: application?.id || null,
			source: 'online',
			status: 'active'
		});
		if (!freeResult.ok) {
			return { ok: false, status: freeResult.status, error: freeResult.error };
		}
		await writeAuditLog(serviceSupabase, {
			group_id: auth.group.id,
			actor_user_id: auth.userId,
			action: freeResult.action === 'joined' ? 'membership.joined' : 'membership.tier_changed',
			entity_type: 'group_membership',
			entity_id: freeResult.membership.id,
			after_snapshot: freeResult.membership
		});
		return { ok: true, data: { requires_checkout: false, membership: freeResult.membership } };
	}

	if (contributionMode === 'paid' && finalAmount <= 0) {
		return { ok: false, status: 400, error: 'Paid mode requires a tier with a non-zero amount.' };
	}

	const checkout = await createCheckoutSession({
		serviceSupabase,
		group: auth.group,
		program,
		tier,
		billingInterval,
		userId: auth.userId,
		userEmail: scopedContact.contact_email || auth.userEmail,
		contactProfile: scopedContact,
		applicationId: application?.id || null,
		requestUrl,
		customAmountCents: customAmountCents ?? null
	});
	if (!checkout.ok) return checkout;

	if (application?.id) {
		await serviceSupabase
			.from('group_membership_applications')
			.update({
				status: 'payment_pending',
				payment_link_expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
				updated_at: toIsoNow()
			})
			.eq('id', application.id);
	}

	return {
		ok: true,
		data: {
			requires_checkout: true,
			checkout_url: checkout.checkoutUrl,
			session_id: checkout.sessionId,
			connected_account_id: checkout.connectedAccountId
		}
	};
}

export async function createMembershipPaymentIntent({ cookies, groupSlug, payload, requestUrl }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
	if (!claimGuard.ok) return claimGuard;
	await ensureUserGlobalProfileDefaults({
		serviceSupabase,
		userId: auth.userId,
		currentEmail: auth.userEmail,
		profilePayload: payload?.profile
	});
	const requestedTierId = cleanNullableText(payload?.tier_id, 64);
	const requestedInterval = cleanNullableText(payload?.billing_interval, 16);
	const applicationId = cleanNullableText(payload?.application_id, 64);
	const {
		program,
		tier: initialTier,
		tiers
	} = await resolveGroupProgramAndTier(serviceSupabase, auth.group.id, requestedTierId);

	if (!program || program.enabled === false) {
		return { ok: false, status: 409, error: 'Membership is not currently enabled for this group.' };
	}

	// Intentional: only existing active members in private_request programs bypass
	// the application gate because they were already admitted and are in good standing.
	let existingMembership = null;
	if (program.access_mode === 'private_request') {
		const { data: existingRows, error: existingMembershipError } = await serviceSupabase
			.from('group_memberships')
			.select('id,status,tier_id')
			.eq('group_id', auth.group.id)
			.eq('user_id', auth.userId)
			.eq('status', 'active')
			.order('created_at', { ascending: false })
			.limit(1);
		if (existingMembershipError) throw new Error(existingMembershipError.message);
		existingMembership = existingRows?.[0] || null;
	}

	let application = null;
	if (program.access_mode === 'private_request' && !existingMembership) {
		if (!applicationId) {
			return {
				ok: false,
				status: 400,
				error: 'Application ID is required before payment for private memberships.'
			};
		}
		application = await resolveApplicationContext(serviceSupabase, applicationId);
		if (
			!application ||
			application.group_id !== auth.group.id ||
			application.user_id !== auth.userId
		) {
			return { ok: false, status: 404, error: 'Application not found.' };
		}
		if (!['approved', 'payment_pending'].includes(application.status)) {
			return {
				ok: false,
				status: 409,
				error: 'Application must be approved before checkout is available.'
			};
		}
	} else if (existingMembership && applicationId) {
		// If an active member explicitly references an open approved/payment_pending
		// application (e.g. legacy admin-approved upgrade), attach it so completion
		// closes the row cleanly while ignoring historical completed applications.
		const candidateApp = await resolveApplicationContext(serviceSupabase, applicationId);
		if (
			candidateApp &&
			candidateApp.group_id === auth.group.id &&
			candidateApp.user_id === auth.userId &&
			['approved', 'payment_pending'].includes(candidateApp.status)
		) {
			application = candidateApp;
		}
	}

	let tier = initialTier;
	if (application?.selected_tier_id) {
		if (requestedTierId && requestedTierId !== application.selected_tier_id) {
			return {
				ok: false,
				status: 403,
				error: 'You can only complete payment for your approved membership tier.'
			};
		}
		tier =
			tiers.find(
				(entry) => entry.id === application.selected_tier_id && entry.is_active !== false
			) || null;
	}
	if (!tier) return { ok: false, status: 400, error: 'Select a membership tier.' };

	const isOneTimeTier = tier.billing_type === 'one_time';
	const savedApplicationInterval = cleanNullableText(application?.billing_interval, 16);
	const effectiveRequestedInterval = savedApplicationInterval || requestedInterval;
	const billingInterval = isOneTimeTier
		? null
		: resolveTierBillingInterval(tier, effectiveRequestedInterval);
	const contributionMode = normalizeContributionMode(program.contribution_mode, 'donation');
	if (!isOneTimeTier && !billingInterval) {
		return {
			ok: false,
			status: 400,
			error: 'This tier does not have a monthly or annual rate configured.'
		};
	}

	const tierAmount = isOneTimeTier
		? normalizeAmountCents(tier.amount_cents, 0)
		: normalizeAmountCents(resolveTierAmountByInterval(tier, billingInterval), 0);
	const hasSavedCustomAmount =
		tier.allow_custom_amount &&
		application &&
		application.custom_amount_cents !== null &&
		application.custom_amount_cents !== undefined;
	const customAmountCents = tier.allow_custom_amount
		? hasSavedCustomAmount
			? normalizeCustomAmountCents(application.custom_amount_cents, tier.min_amount_cents || 0)
			: normalizeCustomAmountCents(payload?.custom_amount_cents, tier.min_amount_cents || 0)
		: null;
	if (
		tier.allow_custom_amount &&
		!hasSavedCustomAmount &&
		payload?.custom_amount_cents !== undefined &&
		payload?.custom_amount_cents !== null &&
		customAmountCents === null
	) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(tier.min_amount_cents || 0)}.`
		};
	}
	if (tier.allow_custom_amount && contributionMode === 'paid' && customAmountCents === null) {
		return {
			ok: false,
			status: 400,
			error: `Enter an amount of at least ${formatMoneyFromCents(Math.max(1, tier.min_amount_cents || 0))}.`
		};
	}
	const finalAmount = customAmountCents ?? tierAmount;

	const scopedContact = extractScopedContactColumns(payload?.profile, {
		contact_full_name: application?.contact_full_name || auth.userName,
		contact_email: application?.contact_email || auth.userEmail,
		contact_phone: application?.contact_phone || null
	});

	if (contributionMode === 'donation' && finalAmount <= 0) {
		const freeResult = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: auth.group.id,
			userId: auth.userId,
			tier,
			billingInterval: tier.billing_type === 'one_time' ? null : billingInterval,
			contactProfile: scopedContact,
			applicationId: application?.id || null,
			source: 'online',
			status: 'active'
		});
		if (!freeResult.ok) {
			return { ok: false, status: freeResult.status, error: freeResult.error };
		}
		await writeAuditLog(serviceSupabase, {
			group_id: auth.group.id,
			actor_user_id: auth.userId,
			action: freeResult.action === 'joined' ? 'membership.joined' : 'membership.tier_changed',
			entity_type: 'group_membership',
			entity_id: freeResult.membership.id,
			after_snapshot: freeResult.membership
		});
		return { ok: true, data: { requires_payment: false, membership: freeResult.membership } };
	}

	if (contributionMode === 'paid' && finalAmount <= 0) {
		return { ok: false, status: 400, error: 'Paid mode requires a tier with a non-zero amount.' };
	}

	const donationAccount = await loadDonationAccountForGroup(serviceSupabase, auth.group.id);
	if (!donationAccount?.stripe_account_id || donationAccount?.charges_enabled !== true) {
		return {
			ok: false,
			status: 409,
			error: 'This group has not connected Stripe for memberships.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) {
		return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };
	}

	const stripe = getStripeClient();
	const currency = normalizeCurrency(tier.currency);
	const billingType = tier?.billing_type === 'one_time' ? 'one_time' : 'recurring';
	const paymentMode = billingType === 'one_time' ? 'payment' : 'subscription';
	const predecessorSnapshot = await loadMembershipPredecessorSnapshot(
		serviceSupabase,
		auth.group.id,
		auth.userId
	);
	const supersedesSubscriptionId = predecessorSnapshot.subscriptionId;
	/** @type {Record<string, string>} */
	const metadata = {
		membership_flow: 'group_membership',
		membership_group_id: auth.group.id,
		membership_group_slug: auth.group.slug,
		membership_program_id: program.id,
		membership_tier_id: tier.id,
		membership_user_id: auth.userId,
		membership_application_id: application?.id || '',
		membership_contribution_mode: contributionMode,
		membership_billing_type: billingType,
		membership_interval_unit: billingType === 'one_time' ? '' : billingInterval || '',
		membership_amount_cents: String(finalAmount),
		membership_predecessor_sub_id: supersedesSubscriptionId || 'none',
		membership_predecessor_seq: String(predecessorSnapshot.completedSeq),
		membership_contact_name: cleanText(scopedContact.contact_full_name || '', 120),
		membership_contact_email: sanitizeEmail(scopedContact.contact_email || ''),
		membership_contact_phone: cleanText(scopedContact.contact_phone || '', 40)
	};
	if (supersedesSubscriptionId) {
		metadata.membership_supersedes_sub_id = supersedesSubscriptionId;
	}

	let paymentIntent = null;
	let subscription = null;
	let latestInvoiceSnapshot = null;
	let clientSecret = '';
	let clientSecretSource = '';
	try {
		if (paymentMode === 'payment') {
			paymentIntent = await stripe.paymentIntents.create(
				{
					amount: finalAmount,
					currency,
					automatic_payment_methods: { enabled: true },
					receipt_email: scopedContact.contact_email || auth.userEmail || undefined,
					description: `${auth.group.name} Membership: ${tier.name}`,
					metadata
				},
				{ stripeAccount: donationAccount.stripe_account_id }
			);
			clientSecret = cleanText(paymentIntent?.client_secret || '', 2000);
			clientSecretSource = clientSecret ? 'payment_intent.create.client_secret' : '';
		} else {
			const customer = await stripe.customers.create(
				{
					email: scopedContact.contact_email || auth.userEmail || undefined,
					name: scopedContact.contact_full_name || undefined,
					metadata: {
						membership_group_id: auth.group.id,
						membership_user_id: auth.userId
					}
				},
				{ stripeAccount: donationAccount.stripe_account_id }
			);
			const { priceId: recurringPriceId } = await ensureStripeCatalogForMembershipTier({
				serviceSupabase,
				group: auth.group,
				tier,
				stripeAccountId: donationAccount.stripe_account_id,
				intervalUnit: billingInterval,
				amountCents: finalAmount
			});
			if (!recurringPriceId) {
				throw new Error('Unable to prepare Stripe price for this membership tier.');
			}
			metadata.membership_tier_price_id = recurringPriceId;
			subscription = await stripe.subscriptions.create(
				{
					customer: customer.id,
					collection_method: 'charge_automatically',
					payment_behavior: 'default_incomplete',
					payment_settings: {
						save_default_payment_method: 'on_subscription'
					},
					items: [
						{
							price: recurringPriceId
						}
					],
					metadata,
					expand: [
						'latest_invoice.confirmation_secret',
						'latest_invoice.payment_intent',
						'pending_setup_intent'
					]
				},
				{ stripeAccount: donationAccount.stripe_account_id }
			);
			latestInvoiceSnapshot =
				subscription?.latest_invoice && typeof subscription.latest_invoice === 'object'
					? subscription.latest_invoice
					: null;
			paymentIntent =
				subscription?.latest_invoice &&
				typeof subscription.latest_invoice === 'object' &&
				subscription.latest_invoice.payment_intent &&
				typeof subscription.latest_invoice.payment_intent === 'object'
					? subscription.latest_invoice.payment_intent
					: null;
			clientSecret = cleanText(
				subscription?.latest_invoice &&
					typeof subscription.latest_invoice === 'object' &&
					subscription.latest_invoice.confirmation_secret &&
					typeof subscription.latest_invoice.confirmation_secret === 'object'
					? subscription.latest_invoice.confirmation_secret.client_secret || ''
					: '',
				2000
			);
			clientSecretSource = clientSecret ? 'subscription.latest_invoice.confirmation_secret' : '';

			if (!paymentIntent && !clientSecret) {
				const latestInvoiceId =
					typeof subscription?.latest_invoice === 'string'
						? subscription.latest_invoice
						: subscription?.latest_invoice?.id || null;
				if (latestInvoiceId) {
					const latestInvoice = await stripe.invoices.retrieve(
						latestInvoiceId,
						{ expand: ['confirmation_secret'] },
						{ stripeAccount: donationAccount.stripe_account_id }
					);
					latestInvoiceSnapshot = latestInvoice || null;
					if (latestInvoice?.payment_intent) {
						paymentIntent = latestInvoice.payment_intent;
					}
					if (
						!clientSecret &&
						latestInvoice?.confirmation_secret &&
						typeof latestInvoice.confirmation_secret === 'object'
					) {
						clientSecret = cleanText(latestInvoice.confirmation_secret.client_secret || '', 2000);
						clientSecretSource = clientSecret
							? 'invoice.retrieve.confirmation_secret'
							: clientSecretSource;
					}
				}
			}

			let paymentIntentId =
				typeof paymentIntent === 'string'
					? paymentIntent
					: paymentIntent && typeof paymentIntent === 'object'
						? paymentIntent.id || null
						: null;

			const missingClientSecret =
				!paymentIntent ||
				typeof paymentIntent !== 'object' ||
				!cleanText(paymentIntent.client_secret || '', 2000);
			if (paymentIntentId && missingClientSecret) {
				const expandedIntent = await stripe.paymentIntents.retrieve(
					paymentIntentId,
					{},
					{ stripeAccount: donationAccount.stripe_account_id }
				);
				if (expandedIntent?.id) {
					paymentIntent = expandedIntent;
					paymentIntentId = expandedIntent.id;
					clientSecret = cleanText(expandedIntent.client_secret || '', 2000) || clientSecret;
					if (cleanText(expandedIntent.client_secret || '', 2000)) {
						clientSecretSource = 'payment_intent.retrieve.client_secret';
					}
				}
			}
		}
	} catch (error) {
		return {
			ok: false,
			status: 502,
			error: error?.message || 'Unable to prepare Stripe payment form.'
		};
	}

	const paymentIntentId =
		typeof paymentIntent === 'string'
			? paymentIntent
			: paymentIntent && typeof paymentIntent === 'object'
				? paymentIntent.id || null
				: null;
	const resolvedClientSecret =
		cleanText(
			typeof paymentIntent === 'object' && paymentIntent ? paymentIntent.client_secret || '' : '',
			2000
		) || clientSecret;
	if (!resolvedClientSecret) {
		const invoicePaid =
			latestInvoiceSnapshot?.paid === true || latestInvoiceSnapshot?.status === 'paid';
		if (subscription?.id && invoicePaid) {
			const activation = await activateMembershipFromMetadata({
				serviceSupabase,
				metadata,
				stripeSession: {
					payment_status: 'paid',
					status: 'succeeded',
					customer: subscription.customer || null,
					subscription: subscription.id,
					payment_intent: paymentIntentId,
					invoice: extractStripeObjectId(latestInvoiceSnapshot)
				},
				stripeAccountId: donationAccount.stripe_account_id,
				fetchImpl: null,
				retrievedSubscription: subscription
			});
			if (activation?.ok && activation?.superseded_loser) {
				return {
					ok: true,
					data: {
						requires_payment: false,
						superseded: true,
						reconciled: Boolean(activation.reconciled),
						membership_id: activation.membership_id || null,
						connected_account_id: donationAccount.stripe_account_id,
						payment_mode: paymentMode,
						return_url: `${baseUrl}/groups/${encodeURIComponent(auth.group.slug)}/membership`
					}
				};
			}
			if (activation?.ok) {
				return {
					ok: true,
					data: {
						requires_payment: false,
						membership_id: activation.membership_id || null,
						connected_account_id: donationAccount.stripe_account_id,
						payment_mode: paymentMode,
						return_url: `${baseUrl}/groups/${encodeURIComponent(auth.group.slug)}/membership`
					}
				};
			}
			return {
				ok: false,
				status: activation?.retryable ? 502 : 500,
				error: activation?.error || 'Unable to activate membership after payment confirmation.'
			};
		}
		return { ok: false, status: 502, error: 'Stripe did not return a usable payment intent.' };
	}

	if (application?.id) {
		await serviceSupabase
			.from('group_membership_applications')
			.update({
				status: 'payment_pending',
				payment_link_expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
				updated_at: toIsoNow()
			})
			.eq('id', application.id);
	}

	return {
		ok: true,
		data: {
			requires_payment: true,
			client_secret: resolvedClientSecret,
			payment_intent_id: paymentIntentId,
			subscription_id: subscription?.id || null,
			connected_account_id: donationAccount.stripe_account_id,
			payment_mode: paymentMode,
			return_url: `${baseUrl}/groups/${encodeURIComponent(auth.group.slug)}/membership`
		}
	};
}

export async function finalizeMembershipPaymentIntent({ cookies, groupSlug, payload, fetchImpl }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const paymentIntentId = cleanNullableText(payload?.payment_intent_id, 255);
	const subscriptionIdFromPayload = cleanNullableText(payload?.subscription_id, 255);
	if (!paymentIntentId && !subscriptionIdFromPayload) {
		return {
			ok: false,
			status: 400,
			error: 'payment_intent_id or subscription_id is required.'
		};
	}

	const donationAccount = await loadDonationAccountForGroup(auth.serviceSupabase, auth.group.id);
	if (!donationAccount?.stripe_account_id || donationAccount?.charges_enabled !== true) {
		return {
			ok: false,
			status: 409,
			error: 'This group has not connected Stripe for memberships.'
		};
	}

	const stripe = getStripeClient();
	const stripeOptions = { stripeAccount: donationAccount.stripe_account_id };
	let metadata;
	let customerId;
	let subscriptionId = subscriptionIdFromPayload;
	let retrievedSubscription = null;
	let latestChargeId = null;
	let resolvedInvoiceId = null;
	let paymentStatus;
	let actualPaymentStatus = null;
	try {
		if (!subscriptionId) {
			const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {}, stripeOptions);
			metadata = intent.metadata;
			customerId = extractStripeObjectId(intent.customer);
			latestChargeId = extractStripeObjectId(intent.latest_charge || intent.charge);
			paymentStatus = intent.status;
			actualPaymentStatus = intent.status || null;

			if (!isMembershipMetadata(metadata) || metadata.membership_billing_type === 'recurring') {
				// Current Stripe intents link to invoices through InvoicePayment. Older
				// responses can still carry an invoice directly.
				let invoice = intent.invoice;
				if (typeof invoice === 'string') {
					invoice = await stripe.invoices.retrieve(invoice, {}, stripeOptions);
				}
				if (!invoice) {
					const payments = await stripe.invoicePayments.list(
						{
							payment: { type: 'payment_intent', payment_intent: paymentIntentId },
							expand: ['data.invoice'],
							limit: 2
						},
						stripeOptions
					);
					if (payments.data.length === 1) invoice = payments.data[0].invoice;
				}
				resolvedInvoiceId = extractStripeObjectId(invoice);
				subscriptionId = extractSubscriptionIdFromInvoice(invoice);
				if (!subscriptionId) {
					return { ok: false, status: 409, error: 'This payment is not a membership payment.' };
				}
			}
		}

		if (subscriptionId) {
			const subscription = await stripe.subscriptions.retrieve(
				subscriptionId,
				{ expand: ['latest_invoice'] },
				stripeOptions
			);
			retrievedSubscription = subscription;
			metadata = subscription.metadata;
			customerId = extractStripeObjectId(subscription.customer);
			let invoice = subscription.latest_invoice;
			if (typeof invoice === 'string') {
				invoice = await stripe.invoices.retrieve(invoice, {}, stripeOptions);
			}
			resolvedInvoiceId = extractStripeObjectId(invoice) || resolvedInvoiceId;
			if (
				!isMembershipMetadata(metadata) ||
				metadata.membership_group_id !== auth.group.id ||
				metadata.membership_user_id !== auth.userId
			) {
				return {
					ok: false,
					status: 403,
					error: 'Payment does not belong to this membership context.'
				};
			}
			const invoicePaid = Boolean(invoice && (invoice.status === 'paid' || invoice.paid === true));
			const subscriptionPaid = ['active', 'trialing'].includes(subscription.status) && invoicePaid;
			if (
				!subscriptionPaid &&
				paymentIntentId &&
				!paymentStatus &&
				typeof stripe?.paymentIntents?.retrieve === 'function'
			) {
				const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {}, stripeOptions);
				paymentStatus = intent?.status;
				actualPaymentStatus = intent?.status || actualPaymentStatus;
				latestChargeId =
					latestChargeId || extractStripeObjectId(intent?.latest_charge || intent?.charge);
			}
			if (!actualPaymentStatus && invoicePaid) {
				actualPaymentStatus = 'paid';
			}
			const existingSubTransition = !subscriptionPaid
				? await loadExistingMembershipPaymentTransition(
						auth.serviceSupabase,
						auth.group.id,
						`sub:${subscription.id}`
					)
				: null;
			const hasExistingSubLoser = Boolean(
				existingSubTransition &&
				['loser_pending', 'loser_reconciled'].includes(existingSubTransition.resolution)
			);
			const intentFailedStatus =
				paymentStatus && ['failed', 'requires_payment_method', 'canceled'].includes(paymentStatus)
					? paymentStatus
					: null;
			const terminalSubscriptionFailure =
				['canceled', 'incomplete_expired'].includes(subscription?.status) ||
				['void', 'uncollectible'].includes(invoice?.status)
					? intentFailedStatus || 'failed'
					: null;
			if (!invoice && !hasExistingSubLoser) {
				return {
					ok: true,
					data: {
						completed: false,
						payment_status: intentFailedStatus || terminalSubscriptionFailure || 'processing'
					}
				};
			}
			if (invoice && extractSubscriptionIdFromInvoice(invoice) !== subscription.id) {
				return { ok: false, status: 409, error: 'Invoice does not belong to this subscription.' };
			}
			if (invoice && paymentIntentId) {
				const legacyIntentId = extractStripeObjectId(invoice.payment_intent);
				const payments = legacyIntentId
					? null
					: await stripe.invoicePayments.list(
							{
								invoice: invoice.id,
								payment: { type: 'payment_intent', payment_intent: paymentIntentId },
								limit: 1
							},
							stripeOptions
						);
				const invoicePayment = payments?.data[0];
				if (
					legacyIntentId
						? legacyIntentId !== paymentIntentId
						: extractStripeObjectId(invoicePayment?.invoice) !== invoice.id ||
							extractStripeObjectId(invoicePayment?.payment?.payment_intent) !== paymentIntentId
				) {
					return { ok: false, status: 409, error: 'Payment does not belong to this subscription.' };
				}
				if (invoicePayment && invoicePayment.status !== 'paid' && !hasExistingSubLoser) {
					const invoicePaymentFailure =
						invoicePayment.status === 'canceled' || invoicePayment.status === 'failed'
							? intentFailedStatus || 'failed'
							: null;
					return {
						ok: true,
						data: {
							completed: false,
							payment_status:
								intentFailedStatus ||
								invoicePaymentFailure ||
								terminalSubscriptionFailure ||
								'processing'
						}
					};
				}
			}
			paymentStatus = subscriptionPaid
				? 'succeeded'
				: intentFailedStatus || terminalSubscriptionFailure || 'processing';
			subscriptionId = subscription.id;
		}
	} catch {
		return { ok: false, status: 502, error: 'Unable to verify Stripe payment intent.' };
	}

	if (
		!isMembershipMetadata(metadata) ||
		metadata.membership_group_id !== auth.group.id ||
		metadata.membership_user_id !== auth.userId
	) {
		return { ok: false, status: 403, error: 'Payment does not belong to this membership context.' };
	}

	if (paymentStatus !== 'succeeded') {
		const isOneTimeFinalize = cleanText(metadata.membership_billing_type || '', 20) === 'one_time';
		const candidateKey = deriveMembershipPaymentKey({
			isOneTime: isOneTimeFinalize,
			subscriptionId,
			paymentIntentId,
			fallbackSeed: `${auth.userId}:${metadata.membership_tier_id || ''}`
		});
		const existingTransition = await loadExistingMembershipPaymentTransition(
			auth.serviceSupabase,
			auth.group.id,
			candidateKey
		);
		if (
			!existingTransition ||
			!['loser_pending', 'loser_reconciled'].includes(existingTransition.resolution)
		) {
			return { ok: true, data: { completed: false, payment_status: paymentStatus } };
		}
	}

	const sessionStatus = actualPaymentStatus || paymentStatus || 'succeeded';
	const sessionPaymentStatus =
		sessionStatus === 'succeeded' || sessionStatus === 'paid' ? 'paid' : sessionStatus;
	const finalizeProfilePayload =
		payload?.profile && typeof payload.profile === 'object' ? payload.profile : null;

	const activation = await activateMembershipFromMetadata({
		serviceSupabase: auth.serviceSupabase,
		metadata,
		stripeSession: {
			payment_status: sessionPaymentStatus,
			status: sessionStatus,
			customer: customerId,
			subscription: subscriptionId,
			payment_intent: paymentIntentId,
			latest_charge: latestChargeId,
			invoice: resolvedInvoiceId
		},
		stripeAccountId: donationAccount.stripe_account_id,
		fetchImpl,
		retrievedSubscription,
		contactProfileOverride: finalizeProfilePayload,
		currentEmail: auth.userEmail
	});

	if (!activation?.ok) {
		return {
			ok: false,
			status: activation?.retryable ? 502 : 500,
			error: activation?.error || 'Unable to activate membership after payment confirmation.'
		};
	}

	if (activation?.superseded_loser) {
		return {
			ok: true,
			data: {
				completed: false,
				superseded: true,
				reconciled: Boolean(activation.reconciled),
				membership_id: activation.membership_id || null,
				payment_status: 'canceled',
				reconciliation_action: activation.reconciliation_action || null,
				stripe_refund_id: activation.stripe_refund_id || null
			}
		};
	}

	if (finalizeProfilePayload) {
		await ensureUserGlobalProfileDefaults({
			serviceSupabase: auth.serviceSupabase,
			userId: auth.userId,
			currentEmail: auth.userEmail,
			profilePayload: finalizeProfilePayload
		});
		if (activation?.already_completed && activation?.membership_id) {
			const finalizedContact = extractScopedContactColumns(finalizeProfilePayload, null);
			/** @type {Record<string, any>} */
			const contactPatch = {};
			if (finalizedContact.contact_full_name) {
				contactPatch.contact_full_name = finalizedContact.contact_full_name;
			}
			if (finalizedContact.contact_email) {
				contactPatch.contact_email = finalizedContact.contact_email;
			}
			if (finalizedContact.contact_phone) {
				contactPatch.contact_phone = finalizedContact.contact_phone;
			}
			if (Object.keys(contactPatch).length > 0) {
				await updateExistingMembershipContactWithFallback(
					auth.serviceSupabase,
					{ id: activation.membership_id },
					contactPatch,
					toIsoNow()
				);
			}
		}
	}

	return {
		ok: true,
		data: {
			completed: true,
			membership_id: activation.membership_id || null,
			payment_status: paymentStatus
		}
	};
}

export async function requestMembershipTierChange({ cookies, groupSlug, payload }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	if (!auth.canManage) {
		const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
		if (!claimGuard.ok) return claimGuard;
	}
	const membershipId = cleanNullableText(payload?.membership_id, 64);
	const requestedTierId = cleanNullableText(payload?.requested_tier_id, 64);
	if (!requestedTierId) {
		return { ok: false, status: 400, error: 'requested_tier_id is required.' };
	}

	let membership = null;
	if (membershipId) {
		membership = await loadMembershipById(serviceSupabase, membershipId);
	} else {
		const { data } = await serviceSupabase
			.from('group_memberships')
			.select('*')
			.eq('group_id', auth.group.id)
			.eq('user_id', auth.userId)
			.in('status', ['active', 'past_due', 'paused'])
			.order('created_at', { ascending: false })
			.limit(1)
			.maybeSingle();
		membership = data || null;
	}

	if (!membership || membership.group_id !== auth.group.id) {
		return { ok: false, status: 404, error: 'Membership not found.' };
	}
	if (!auth.canManage && membership.user_id !== auth.userId) {
		return { ok: false, status: 403, error: 'You cannot change this membership.' };
	}

	const requestedTier = await loadTierById(serviceSupabase, requestedTierId);
	if (!requestedTier || requestedTier.is_active === false) {
		return { ok: false, status: 404, error: 'Requested tier not found.' };
	}
	if (requestedTier.allow_custom_amount === true) {
		return {
			ok: false,
			status: 400,
			error:
				'Changing to a pay-what-you-want tier is not supported yet. Join that tier separately with an amount.'
		};
	}

	const { data: program } = await serviceSupabase
		.from('group_membership_programs')
		.select('id,enabled,contribution_mode')
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (!program?.enabled || requestedTier.program_id !== program.id) {
		return { ok: false, status: 400, error: 'Requested tier does not belong to this group.' };
	}

	const requiresPayment = membershipTierRequiresPayment(program, requestedTier);
	const donationAccount = await loadDonationAccountForGroup(serviceSupabase, auth.group.id);
	if (requiresPayment) {
		const interval = INTERVAL_UNITS.has(membership.interval_unit)
			? membership.interval_unit
			: 'month';
		if (
			requestedTier.billing_type !== 'recurring' ||
			!donationAccount?.stripe_account_id ||
			!((resolveTierAmountByInterval(requestedTier, interval) ?? 0) > 0)
		) {
			return { ok: false, status: 409, error: 'Complete checkout to activate this tier.' };
		}

		const { data: billing, error: billingError } = await serviceSupabase
			.from('group_membership_billing')
			.select('stripe_subscription_id')
			.eq('membership_id', membership.id)
			.maybeSingle();
		if (billingError) throw new Error(billingError.message);
		if (!billing?.stripe_subscription_id) {
			return { ok: false, status: 409, error: 'Complete checkout to activate this tier.' };
		}
	}

	const now = toIsoNow();
	const { data: existingPending, error: existingPendingError } = await serviceSupabase
		.from('group_membership_tier_change_requests')
		.select('*')
		.eq('membership_id', membership.id)
		.eq('status', 'pending')
		.order('created_at', { ascending: false })
		.limit(1)
		.maybeSingle();
	if (existingPendingError) {
		return { ok: false, status: 400, error: existingPendingError.message };
	}

	let rollbackPending = null;
	let data = null;
	if (existingPending) {
		rollbackPending = {
			mode: 'update',
			record: {
				requested_tier_id: existingPending.requested_tier_id,
				effective_at_cycle_end: existingPending.effective_at_cycle_end,
				requested_by: existingPending.requested_by,
				updated_at: existingPending.updated_at
			}
		};
		const { data: updatedRequest, error: updateError } = await serviceSupabase
			.from('group_membership_tier_change_requests')
			.update({
				requested_tier_id: requestedTier.id,
				effective_at_cycle_end: true,
				requested_by: auth.userId,
				updated_at: now
			})
			.eq('id', existingPending.id)
			.select('*')
			.single();
		if (updateError) return { ok: false, status: 400, error: updateError.message };
		data = updatedRequest;
	} else {
		rollbackPending = { mode: 'delete' };
		const { data: insertedRequest, error: insertError } = await serviceSupabase
			.from('group_membership_tier_change_requests')
			.insert({
				membership_id: membership.id,
				requested_tier_id: requestedTier.id,
				effective_at_cycle_end: true,
				status: 'pending',
				requested_by: auth.userId,
				updated_at: now,
				created_at: now
			})
			.select('*')
			.single();
		if (insertError) return { ok: false, status: 400, error: insertError.message };
		data = insertedRequest;
	}

	try {
		if (donationAccount?.stripe_account_id && requestedTier.billing_type === 'recurring') {
			const priceId = await updateStripeSubscriptionPriceForTierChange({
				serviceSupabase,
				membership,
				requestedTier,
				stripeAccountId: donationAccount.stripe_account_id
			});
			if (requiresPayment && !priceId) throw new Error('Membership subscription is unavailable.');
		}
	} catch (error) {
		if (data?.id && rollbackPending?.mode === 'delete') {
			await serviceSupabase
				.from('group_membership_tier_change_requests')
				.delete()
				.eq('id', data.id);
		}
		if (data?.id && rollbackPending?.mode === 'update' && rollbackPending.record) {
			await serviceSupabase
				.from('group_membership_tier_change_requests')
				.update(rollbackPending.record)
				.eq('id', data.id);
		}
		return {
			ok: false,
			status: 502,
			error: error?.message || 'Unable to update the Stripe subscription for this tier change.'
		};
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'tier_change.requested',
		entity_type: 'group_membership_tier_change_request',
		entity_id: data.id,
		after_snapshot: data
	});

	return { ok: true, data };
}

export async function cancelMembership({ cookies, groupSlug, payload, fetchImpl }) {
	const auth = await requireMembershipUser(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const membershipId = cleanNullableText(payload?.membership_id, 64);
	const resumeRequested = normalizeBoolean(payload?.resume, false);
	if (!membershipId) return { ok: false, status: 400, error: 'membership_id is required.' };

	const membership = await loadMembershipById(serviceSupabase, membershipId);
	if (!membership || membership.group_id !== auth.group.id) {
		return { ok: false, status: 404, error: 'Membership not found.' };
	}
	if (!auth.canManage && membership.user_id !== auth.userId) {
		return { ok: false, status: 403, error: 'You cannot cancel this membership.' };
	}

	const { data: billing } = await serviceSupabase
		.from('group_membership_billing')
		.select('*')
		.eq('membership_id', membership.id)
		.maybeSingle();

	if (resumeRequested) {
		if (!auth.canManage) {
			const claimGuard = await ensureClaimedGroupForEnrollment(serviceSupabase, auth.group.id);
			if (!claimGuard.ok) return claimGuard;
		}
		if (!membership.cancel_at_period_end) {
			return { ok: false, status: 409, error: 'This membership is not pending cancellation.' };
		}
		if (billing?.stripe_subscription_id) {
			const donationAccount = await loadDonationAccountForGroup(serviceSupabase, auth.group.id);
			const stripeAccount = donationAccount?.stripe_account_id || null;
			try {
				const stripe = getStripeClient();
				await stripe.subscriptions.update(
					billing.stripe_subscription_id,
					{ cancel_at_period_end: false },
					stripeAccount ? { stripeAccount } : undefined
				);
			} catch (error) {
				return { ok: false, status: 502, error: error?.message || 'Unable to renew subscription.' };
			}
		}

		const { data, error } = await serviceSupabase
			.from('group_memberships')
			.update({
				cancel_at_period_end: false,
				status: 'active',
				ends_at: null,
				updated_at: toIsoNow()
			})
			.eq('id', membership.id)
			.select('*')
			.single();
		if (error) return { ok: false, status: 400, error: error.message };

		await writeAuditLog(serviceSupabase, {
			group_id: auth.group.id,
			actor_user_id: auth.userId,
			action: 'membership.renewed',
			entity_type: 'group_membership',
			entity_id: membership.id,
			before_snapshot: membership,
			after_snapshot: data
		});

		return { ok: true, data };
	}

	let updates = null;
	if (billing?.stripe_subscription_id) {
		const donationAccount = await loadDonationAccountForGroup(serviceSupabase, auth.group.id);
		const stripeAccount = donationAccount?.stripe_account_id || null;
		try {
			const stripe = getStripeClient();
			await stripe.subscriptions.update(
				billing.stripe_subscription_id,
				{ cancel_at_period_end: true },
				stripeAccount ? { stripeAccount } : undefined
			);
		} catch (error) {
			return { ok: false, status: 502, error: error?.message || 'Unable to cancel subscription.' };
		}

		updates = {
			cancel_at_period_end: true,
			updated_at: toIsoNow()
		};
	} else {
		updates = {
			status: 'cancelled',
			cancel_at_period_end: false,
			ends_at: toIsoNow(),
			updated_at: toIsoNow()
		};
	}

	const { data, error } = await serviceSupabase
		.from('group_memberships')
		.update(updates)
		.eq('id', membership.id)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'membership.cancelled',
		entity_type: 'group_membership',
		entity_id: membership.id,
		before_snapshot: membership,
		after_snapshot: data
	});

	const profileMap = await resolveProfileMapByUserIds(serviceSupabase, [membership.user_id]);
	const memberProfile = mergeScopedMemberContact(
		data || membership,
		profileMap.get(membership.user_id) || null
	);
	const tier = membership.tier_id ? await loadTierById(serviceSupabase, membership.tier_id) : null;
	const memberName = cleanText(memberProfile?.full_name || '', 120) || 'Member';
	const memberEmail = sanitizeEmail(memberProfile?.email || '');
	const tierName = cleanText(tier?.name || 'Membership', 120);
	const amountCents = normalizeAmountCents(
		data?.contribution_amount_cents ?? membership?.contribution_amount_cents,
		0
	);
	const billingInterval =
		cleanNullableText(data?.interval_unit || membership?.interval_unit, 16) || null;
	const contribution =
		amountCents > 0
			? `${formatMoneyFromCents(amountCents, tier?.currency || 'usd')}/${intervalLabel(billingInterval)}`
			: 'Free';
	const effectiveLabel =
		data?.cancel_at_period_end === true
			? data?.renews_at
				? `Cancels at the end of the current billing period on ${formatDate(data.renews_at)}.`
				: 'Cancels at the end of the current billing period.'
			: data?.ends_at
				? `Ended on ${formatDate(data.ends_at)}.`
				: 'Ended immediately.';
	const memberMembershipUrl = resolveAbsoluteUrl(`/groups/${auth.group.slug}/membership`);

	await sendOwnerNotification({
		serviceSupabase,
		group: auth.group,
		subject: `Membership cancelled: ${auth.group.name}`,
		html: `<p>A membership was cancelled in <strong>${auth.group.name}</strong>.</p>
<p><strong>Member:</strong> ${memberName}${memberEmail ? ` (${memberEmail})` : ''}<br />
<strong>Tier:</strong> ${tierName}<br />
<strong>Contribution:</strong> ${contribution}<br />
<strong>Status:</strong> ${effectiveLabel}</p>`,
		text: `A membership was cancelled in ${auth.group.name}.

Member: ${memberName}${memberEmail ? ` (${memberEmail})` : ''}
Tier: ${tierName}
Contribution: ${contribution}
Status: ${effectiveLabel}`,
		tags: [{ Name: 'context', Value: 'membership-cancelled' }],
		fetchImpl
	});

	await sendUserNotification({
		to: memberEmail,
		subject: `Membership update for ${auth.group.name}`,
		html: `<p>Hi ${memberName},</p>
<p>Your membership in <strong>${auth.group.name}</strong> has been cancelled.</p>
<p><strong>Tier:</strong> ${tierName}<br />
<strong>Contribution:</strong> ${contribution}<br />
<strong>Status:</strong> ${effectiveLabel}</p>
<p>You can revisit your membership anytime if you decide to join again.</p>
<p><a href="${memberMembershipUrl}">View Membership</a></p>`,
		text: `Hi ${memberName},

Your membership in ${auth.group.name} has been cancelled.

Tier: ${tierName}
Contribution: ${contribution}
Status: ${effectiveLabel}

View membership: ${memberMembershipUrl}`,
		tags: [{ Name: 'context', Value: 'membership-cancelled-member' }],
		fetchImpl
	});

	return { ok: true, data };
}

export async function listMembershipApplications({ cookies, groupSlug, status = null }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	let query = serviceSupabase
		.from('group_membership_applications')
		.select('*')
		.eq('group_id', auth.group.id)
		.order('submitted_at', { ascending: false })
		.limit(500);
	if (status) {
		query = query.eq('status', normalizeApplicationStatus(status, status));
	}

	const { data: applications, error } = await query;
	if (error) return { ok: false, status: 400, error: error.message };

	const rows = applications || [];
	const appIds = rows.map((row) => row.id);
	const userIds = rows.map((row) => row.user_id);
	const tierIds = rows.map((row) => row.selected_tier_id).filter(Boolean);

	const [answersRes, profileMap, tierRowsRes] = await Promise.all([
		appIds.length
			? serviceSupabase
					.from('group_membership_application_answers')
					.select('*')
					.in('application_id', appIds)
			: Promise.resolve({ data: [], error: null }),
		resolveProfileMapByUserIds(serviceSupabase, userIds),
		tierIds.length
			? serviceSupabase.from('group_membership_tiers').select('id,name').in('id', tierIds)
			: Promise.resolve({ data: [], error: null })
	]);
	if (answersRes.error) return { ok: false, status: 400, error: answersRes.error.message };
	if (tierRowsRes.error) return { ok: false, status: 400, error: tierRowsRes.error.message };

	const answerRows = answersRes.data || [];
	const answerFieldIds = Array.from(
		new Set(answerRows.map((answer) => answer?.field_id).filter(Boolean))
	);
	const fieldRowsRes = answerFieldIds.length
		? await serviceSupabase
				.from('group_membership_form_fields')
				.select('id,label,field_type,sort_order')
				.in('id', answerFieldIds)
		: { data: [], error: null };
	if (fieldRowsRes.error) return { ok: false, status: 400, error: fieldRowsRes.error.message };
	const fieldById = new Map((fieldRowsRes.data || []).map((field) => [field.id, field]));

	const answersByApp = new Map();
	for (const answer of answerRows) {
		if (!answersByApp.has(answer.application_id)) answersByApp.set(answer.application_id, []);
		const fieldMeta = fieldById.get(answer.field_id) || null;
		answersByApp.get(answer.application_id).push({
			...answer,
			field_label: fieldMeta?.label || null,
			field_type: fieldMeta?.field_type || null,
			field_sort_order: fieldMeta?.sort_order ?? null
		});
	}

	const tierMap = new Map((tierRowsRes.data || []).map((tier) => [tier.id, tier]));
	const merged = rows.map((application) => ({
		...application,
		applicant_profile: mergeScopedMemberContact(
			application,
			profileMap.get(application.user_id) || null
		),
		selected_tier: tierMap.get(application.selected_tier_id) || null,
		answers: answersByApp.get(application.id) || []
	}));

	return { ok: true, data: merged };
}

export async function approveMembershipApplication({
	cookies,
	groupSlug,
	applicationId,
	payload,
	requestUrl,
	fetchImpl
}) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const application = await resolveApplicationContext(serviceSupabase, applicationId);
	if (!application || application.group_id !== auth.group.id) {
		return { ok: false, status: 404, error: 'Application not found.' };
	}
	if (['rejected', 'completed', 'withdrawn'].includes(application.status)) {
		return { ok: false, status: 409, error: 'This application can no longer be approved.' };
	}

	const { program, tier } = await resolveGroupProgramAndTier(
		serviceSupabase,
		auth.group.id,
		application.selected_tier_id
	);
	if (!program) return { ok: false, status: 404, error: 'Membership program not found.' };
	if (!tier) return { ok: false, status: 400, error: 'Application must include a valid tier.' };

	const isOneTimeTier = tier.billing_type === 'one_time';
	const savedInterval = isOneTimeTier
		? null
		: resolveTierBillingInterval(
				tier,
				cleanNullableText(application.billing_interval, 16) || 'month'
			);
	const contributionMode = normalizeContributionMode(program.contribution_mode, 'donation');
	const tierAmount = isOneTimeTier
		? normalizeAmountCents(tier.amount_cents, 0)
		: normalizeAmountCents(resolveTierAmountByInterval(tier, savedInterval), 0);
	const savedCustomAmount = tier.allow_custom_amount
		? normalizeNullableAmountCents(application.custom_amount_cents)
		: null;
	const effectiveAmount = savedCustomAmount !== null ? savedCustomAmount : tierAmount;
	const needsPayment = contributionMode === 'paid' ? true : effectiveAmount > 0;
	if (contributionMode === 'paid') {
		if (!tier.allow_custom_amount && effectiveAmount <= 0) {
			return {
				ok: false,
				status: 400,
				error:
					'Paid mode requires the selected tier to have a non-zero monthly, annual, or one-time amount.'
			};
		}
		if (tier.allow_custom_amount && savedCustomAmount !== null && savedCustomAmount <= 0) {
			return {
				ok: false,
				status: 400,
				error:
					'Paid mode requires the selected tier to have a non-zero monthly, annual, or one-time amount.'
			};
		}
	}

	const reviewNotes = cleanNullableText(payload?.review_notes, 5000);
	const now = toIsoNow();
	const paymentLink = needsPayment
		? resolveAbsoluteUrl(`/groups/${encodeURIComponent(auth.group.slug)}/membership`, requestUrl)
		: null;

	let membership = null;
	if (!needsPayment) {
		// Intentional: approving a free-tier application transitions any existing membership
		// row in place via applyZeroPaymentMembership and cancels any prior paid Stripe
		// subscription so the member is not double-billed on a zero-payment tier.
		const freeResult = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: auth.group.id,
			userId: application.user_id,
			tier,
			billingInterval: isOneTimeTier ? null : savedInterval,
			applicationId: application.id,
			contactProfile: application,
			source: 'online',
			status: 'active'
		});
		if (!freeResult.ok) {
			return { ok: false, status: freeResult.status, error: freeResult.error };
		}
		membership = freeResult.membership;
	}

	const nextStatus = needsPayment ? 'approved' : 'completed';

	const { data: updatedApplication, error: updateError } = await serviceSupabase
		.from('group_membership_applications')
		.update({
			status: nextStatus,
			reviewed_by: auth.userId,
			reviewed_at: now,
			review_notes: reviewNotes,
			updated_at: now
		})
		.eq('id', application.id)
		.select('*')
		.single();
	if (updateError) return { ok: false, status: 400, error: updateError.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: needsPayment ? 'application.approved_payment_pending' : 'application.approved',
		entity_type: 'group_membership_application',
		entity_id: application.id,
		before_snapshot: application,
		after_snapshot: updatedApplication
	});

	const profileMap = await resolveProfileMapByUserIds(serviceSupabase, [application.user_id]);
	const applicantProfile = mergeScopedMemberContact(
		application,
		profileMap.get(application.user_id) || null
	);
	if (needsPayment) {
		await sendUserNotification({
			to: applicantProfile?.email,
			subject: `Application approved: ${auth.group.name}`,
			html: `<p>Your membership application for <strong>${auth.group.name}</strong> was approved.</p><p>Complete payment to activate your membership:</p><p><a href="${paymentLink}">Complete membership payment</a></p>`,
			text: `Your membership application for ${auth.group.name} was approved. Complete payment here: ${paymentLink}`,
			tags: [{ Name: 'context', Value: 'membership-application-approved-payment' }],
			fetchImpl
		});
	} else {
		await sendUserNotification({
			to: applicantProfile?.email,
			subject: `Application approved: ${auth.group.name}`,
			html: `<p>Your membership application for <strong>${auth.group.name}</strong> was approved and activated.</p>`,
			text: `Your membership application for ${auth.group.name} was approved and activated.`,
			tags: [{ Name: 'context', Value: 'membership-application-approved' }],
			fetchImpl
		});
	}

	return {
		ok: true,
		data: {
			application: updatedApplication,
			membership,
			requires_payment: needsPayment,
			payment_link: paymentLink
		}
	};
}

export async function rejectMembershipApplication({
	cookies,
	groupSlug,
	applicationId,
	payload,
	fetchImpl
}) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const application = await resolveApplicationContext(serviceSupabase, applicationId);
	if (!application || application.group_id !== auth.group.id) {
		return { ok: false, status: 404, error: 'Application not found.' };
	}
	if (['completed', 'withdrawn'].includes(application.status)) {
		return { ok: false, status: 409, error: 'This application can no longer be rejected.' };
	}

	const now = toIsoNow();
	const reviewNotes = cleanNullableText(payload?.review_notes, 5000);

	const { data, error } = await serviceSupabase
		.from('group_membership_applications')
		.update({
			status: 'rejected',
			reviewed_by: auth.userId,
			reviewed_at: now,
			review_notes: reviewNotes,
			updated_at: now
		})
		.eq('id', application.id)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'application.rejected',
		entity_type: 'group_membership_application',
		entity_id: application.id,
		before_snapshot: application,
		after_snapshot: data
	});

	const profileMap = await resolveProfileMapByUserIds(serviceSupabase, [application.user_id]);
	const applicantProfile = mergeScopedMemberContact(
		application,
		profileMap.get(application.user_id) || null
	);
	await sendUserNotification({
		to: applicantProfile?.email,
		subject: `Application update: ${auth.group.name}`,
		html: `<p>Your membership application for <strong>${auth.group.name}</strong> was not approved.</p>`,
		text: `Your membership application for ${auth.group.name} was not approved.`,
		tags: [{ Name: 'context', Value: 'membership-application-rejected' }],
		fetchImpl
	});

	return { ok: true, data };
}

/**
 * @param {{ cookies: any, groupSlug: string, filters?: Record<string, any> }} options
 */
export async function listMembershipMembers({ cookies, groupSlug, filters = {} }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	let query = serviceSupabase
		.from('group_memberships')
		.select('*')
		.eq('group_id', auth.group.id)
		.order('created_at', { ascending: false })
		.limit(2000);

	const status = cleanNullableText(filters?.status, 40);
	const normalizedStatus = status ? normalizeMembershipStatus(status, status) : null;

	const { data: memberships, error } = await query;
	if (error) return { ok: false, status: 400, error: error.message };

	const rows = memberships || [];
	const latestMembershipByUser = new Map();
	for (const row of rows) {
		if (!row?.user_id || latestMembershipByUser.has(row.user_id)) continue;
		latestMembershipByUser.set(row.user_id, row);
	}
	const latestRows = Array.from(latestMembershipByUser.values());
	const userIds = latestRows.map((row) => row.user_id);
	const tierIds = latestRows.map((row) => row.tier_id).filter(Boolean);
	const membershipIds = latestRows.map((row) => row.id);

	const [profileMap, tierRes, billingRes] = await Promise.all([
		resolveProfileMapByUserIds(serviceSupabase, userIds),
		tierIds.length
			? serviceSupabase.from('group_membership_tiers').select('id,name').in('id', tierIds)
			: Promise.resolve({ data: [], error: null }),
		membershipIds.length
			? serviceSupabase
					.from('group_membership_billing')
					.select('*')
					.in('membership_id', membershipIds)
			: Promise.resolve({ data: [], error: null })
	]);
	if (tierRes.error) return { ok: false, status: 400, error: tierRes.error.message };
	if (billingRes.error) return { ok: false, status: 400, error: billingRes.error.message };

	const tierMap = new Map((tierRes.data || []).map((tier) => [tier.id, tier]));
	const billingMap = new Map(
		(billingRes.data || []).map((billing) => [billing.membership_id, billing])
	);

	const queryText = cleanText(filters?.query || '', 120).toLowerCase();
	const mapped = latestRows
		.map((membership) => {
			const profile = mergeScopedMemberContact(
				membership,
				profileMap.get(membership.user_id) || null
			);
			const tier = tierMap.get(membership.tier_id) || null;
			const billing = billingMap.get(membership.id) || null;
			return {
				...membership,
				profile,
				tier,
				billing
			};
		})
		.filter((row) => {
			if (normalizedStatus && row.status !== normalizedStatus) return false;
			if (!queryText) return true;
			const haystack = [
				row.profile?.full_name || '',
				row.profile?.email || '',
				row.profile?.phone || '',
				row.tier?.name || ''
			]
				.join(' ')
				.toLowerCase();
			return haystack.includes(queryText);
		});

	return { ok: true, data: mapped };
}

export async function lookupMembershipUserByEmail({ cookies, groupSlug, email }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const normalizedEmail = sanitizeEmail(email);
	if (!normalizedEmail) {
		return { ok: false, status: 400, error: 'A valid email is required.' };
	}

	const { data: profile } = await serviceSupabase
		.from('profiles')
		.select('user_id,full_name,email')
		.eq('email', normalizedEmail)
		.maybeSingle();

	if (profile?.user_id) {
		return {
			ok: true,
			data: {
				found: true,
				user_id: profile.user_id,
				email: profile.email || normalizedEmail,
				full_name: profile.full_name || ''
			}
		};
	}

	const existingAuthUserId = await resolveAuthUserIdByEmail(serviceSupabase, normalizedEmail);
	if (existingAuthUserId) {
		return {
			ok: true,
			data: {
				found: true,
				user_id: existingAuthUserId,
				email: normalizedEmail,
				full_name: ''
			}
		};
	}

	return {
		ok: true,
		data: {
			found: false,
			user_id: null,
			email: normalizedEmail,
			full_name: ''
		}
	};
}

export async function createManualMembership({
	cookies,
	groupSlug,
	payload,
	fetchImpl,
	requestUrl
}) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const email = sanitizeEmail(payload?.user_email || payload?.email || '');
	const requestedFullName = cleanNullableText(payload?.full_name, 120);
	const tierId = cleanNullableText(payload?.tier_id, 64);
	if (!email || !tierId) {
		return { ok: false, status: 400, error: 'user_email and tier_id are required.' };
	}

	const tier = await loadTierById(serviceSupabase, tierId);
	if (!tier) return { ok: false, status: 404, error: 'Tier not found.' };
	const program = await ensureProgram(serviceSupabase, auth.group.id);
	if (tier.program_id !== program.id) {
		return { ok: false, status: 400, error: 'Tier does not belong to this group.' };
	}

	let userId = null;
	let inviteSent = false;

	const { data: existingProfile } = await serviceSupabase
		.from('profiles')
		.select('user_id,full_name,email')
		.eq('email', email)
		.maybeSingle();
	if (existingProfile?.user_id) {
		userId = existingProfile.user_id;
	}

	if (!userId) {
		if (!requestedFullName) {
			return {
				ok: false,
				status: 400,
				error: 'Full name is required when creating a new user from email.'
			};
		}

		const joinPath = `/groups/${encodeURIComponent(auth.group.slug)}/membership`;
		const baseUrl = resolvePublicBaseUrl(requestUrl);
		const redirectTo = baseUrl
			? `${baseUrl}/auth/confirm?return_to=${encodeURIComponent(joinPath)}`
			: undefined;
		const inviteResult = await serviceSupabase.auth.admin.inviteUserByEmail(email, {
			data: {
				full_name: requestedFullName
			},
			redirectTo
		});

		if (inviteResult.error) {
			const existingAuthUserId = await resolveAuthUserIdByEmail(serviceSupabase, email);
			if (!existingAuthUserId) {
				return { ok: false, status: 400, error: inviteResult.error.message };
			}
			userId = existingAuthUserId;
			inviteSent = false;
		} else {
			userId = inviteResult.data?.user?.id || null;
			inviteSent = true;
		}

		if (!userId) {
			return {
				ok: false,
				status: 500,
				error: 'Unable to resolve invited user account. Please retry.'
			};
		}
	}

	await ensureUserGlobalProfileDefaults({
		serviceSupabase,
		userId,
		currentEmail: email,
		profilePayload: {
			full_name: requestedFullName || '',
			email
		}
	});

	const status = normalizeMembershipStatus(payload?.status, 'active');
	const startedAt = normalizeTimestamp(payload?.started_at, toIsoNow()) || toIsoNow();
	const renewsAt = normalizeTimestamp(
		payload?.renews_at,
		calculateRenewalDate(tier, new Date(startedAt))
	);
	const endsAt = normalizeTimestamp(payload?.ends_at, null);
	const manualPaymentNotes = cleanNullableText(payload?.manual_payment_notes, 5000);
	const manualContactPhone = cleanNullableText(payload?.phone, 40);
	const manualIntervalUnit =
		tier?.billing_type === 'recurring' && INTERVAL_UNITS.has(tier?.interval_unit || '')
			? tier.interval_unit
			: tier?.billing_type === 'recurring'
				? 'month'
				: null;
	const manualContributionAmount = normalizeAmountCents(
		resolveTierAmountByInterval(tier, manualIntervalUnit),
		0
	);

	const { data, error } = await insertWithScopedContactFallback(
		serviceSupabase,
		'group_memberships',
		{
			group_id: auth.group.id,
			user_id: userId,
			tier_id: tier.id,
			status,
			source: 'manual_offline',
			started_at: startedAt,
			renews_at: renewsAt,
			ends_at: endsAt,
			interval_unit: manualIntervalUnit,
			contribution_amount_cents: manualContributionAmount,
			contact_full_name: requestedFullName || existingProfile?.full_name || null,
			contact_email: email,
			contact_phone: manualContactPhone,
			cancel_at_period_end: false,
			manual_payment_notes: manualPaymentNotes,
			created_by_owner_id: auth.userId,
			created_at: toIsoNow(),
			updated_at: toIsoNow()
		}
	);
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'membership.manual_created',
		entity_type: 'group_membership',
		entity_id: data.id,
		after_snapshot: data
	});

	await sendOwnerNotification({
		serviceSupabase,
		group: auth.group,
		subject: `Manual membership added: ${auth.group.name}`,
		html: `
			<p><strong>${auth.group.name}</strong> has a new manual member.</p>
			<p>Member: ${escapeHtml(requestedFullName || existingProfile?.full_name || email)} (${escapeHtml(email)})</p>
			<p>Tier: ${escapeHtml(tier.name || 'Member')}</p>
			<p>Contribution: ${escapeHtml(getMembershipAmountSummary(manualContributionAmount, manualIntervalUnit))}</p>
			<p>Status: ${escapeHtml(status)}</p>
		`,
		text:
			`${auth.group.name} has a new manual member.\n\n` +
			`Member: ${requestedFullName || existingProfile?.full_name || email} (${email})\n` +
			`Tier: ${tier.name || 'Member'}\n` +
			`Contribution: ${getMembershipAmountSummary(manualContributionAmount, manualIntervalUnit)}\n` +
			`Status: ${status}`,
		tags: [{ Name: 'context', Value: 'membership-manual-created' }],
		fetchImpl
	});

	return {
		ok: true,
		data: {
			membership: data,
			user_email: email,
			invite_sent: inviteSent
		}
	};
}

export async function updateMembershipStatus({ cookies, groupSlug, membershipId, payload }) {
	const auth = await requireMembershipManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const serviceSupabase = auth.serviceSupabase;
	const membership = await loadMembershipById(serviceSupabase, membershipId);
	if (!membership || membership.group_id !== auth.group.id) {
		return { ok: false, status: 404, error: 'Membership not found.' };
	}

	const updates = {
		status:
			payload?.status !== undefined
				? normalizeMembershipStatus(payload.status, membership.status)
				: membership.status,
		cancel_at_period_end:
			payload?.cancel_at_period_end !== undefined
				? normalizeBoolean(payload.cancel_at_period_end, membership.cancel_at_period_end === true)
				: membership.cancel_at_period_end,
		manual_payment_notes:
			payload?.manual_payment_notes !== undefined
				? cleanNullableText(payload.manual_payment_notes, 5000)
				: membership.manual_payment_notes,
		started_at:
			payload?.started_at !== undefined
				? normalizeTimestamp(payload.started_at, membership.started_at)
				: membership.started_at,
		renews_at:
			payload?.renews_at !== undefined
				? normalizeTimestamp(payload.renews_at, membership.renews_at)
				: membership.renews_at,
		ends_at:
			payload?.ends_at !== undefined
				? normalizeTimestamp(payload.ends_at, membership.ends_at)
				: membership.ends_at,
		updated_at: toIsoNow()
	};

	const { data, error } = await serviceSupabase
		.from('group_memberships')
		.update(updates)
		.eq('id', membership.id)
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'membership.status_updated',
		entity_type: 'group_membership',
		entity_id: membership.id,
		before_snapshot: membership,
		after_snapshot: data
	});

	return { ok: true, data };
}

/**
 * @returns {
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, data: { campaignName: string, subjectTemplate: string, bodyTemplate: string, audienceFilters: Record<string, any>, senderDomainId: string | null } }
 * }
 */
function normalizeMembershipEmailCampaignPayload(payload) {
	const campaignName = cleanText(payload?.campaign_name || '', 120) || 'Untitled campaign';
	const subjectTemplate = cleanText(payload?.subject_template || '', 300);
	const bodyTemplate = String(payload?.body_template || '').trim();
	if (bodyTemplate.length > MAX_EMAIL_HTML_LENGTH) {
		return {
			ok: false,
			status: 400,
			error: 'Email content is too large. Shorten the message before saving.'
		};
	}
	const audienceFilters =
		payload?.audience_filters && typeof payload.audience_filters === 'object'
			? payload.audience_filters
			: {};
	return {
		ok: true,
		data: {
			campaignName,
			subjectTemplate,
			bodyTemplate,
			audienceFilters,
			senderDomainId: cleanNullableText(audienceFilters?.sender_domain_id, 64)
		}
	};
}

/**
 * Validates that a draft campaign has a non-empty subject line and non-empty message content
 * before it can be scheduled or sent.
 * @param {any} campaign
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
function validateMembershipEmailCampaignReadyForSend(campaign) {
	const subjectTemplate = cleanText(campaign?.subject_template || '', 300);
	if (!subjectTemplate) {
		return {
			ok: false,
			status: 400,
			error: 'Add a subject line before sending or scheduling.'
		};
	}
	const bodyTemplate = String(campaign?.body_template || '').trim();
	const editorBlocks = campaign?.audience_filters?.editor?.blocks;
	const hasEmptyEditorBlocks = Array.isArray(editorBlocks) && editorBlocks.length === 0;
	if (!bodyTemplate || hasEmptyEditorBlocks) {
		return {
			ok: false,
			status: 400,
			error: 'Add message content before sending or scheduling.'
		};
	}
	if (bodyTemplate.length > MAX_EMAIL_HTML_LENGTH) {
		return {
			ok: false,
			status: 400,
			error: 'Email content is too large. Shorten the message before sending.'
		};
	}
	return { ok: true };
}

async function validateMembershipEmailSender({
	serviceSupabase,
	groupId,
	senderDomainId,
	requireVerified = false
}) {
	if (!senderDomainId) {
		return requireVerified
			? { ok: false, status: 400, error: 'Choose a verified sender before sending.' }
			: { ok: true, data: null };
	}
	const { data, error } = await serviceSupabase
		.from('group_email_sending_domains')
		.select('id,ses_verified_for_sending')
		.eq('group_id', groupId)
		.eq('id', senderDomainId)
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!data?.id) {
		return {
			ok: false,
			status: 400,
			error: 'Selected sender domain does not belong to this group.'
		};
	}
	if (requireVerified && data.ses_verified_for_sending !== true) {
		return { ok: false, status: 400, error: 'Selected sender domain is not verified yet.' };
	}
	return { ok: true, data };
}

export async function createMembershipEmailCampaign({
	cookies,
	groupSlug,
	payload,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;
	const normalized = normalizeMembershipEmailCampaignPayload(payload);
	if (!normalized.ok) return normalized;
	const { campaignName, subjectTemplate, bodyTemplate, audienceFilters, senderDomainId } =
		normalized.data;
	const senderValidation = await validateMembershipEmailSender({
		serviceSupabase,
		groupId: auth.group.id,
		senderDomainId
	});
	if (!senderValidation.ok) return senderValidation;

	const now = toIsoNow();
	const { data, error } = await serviceSupabase
		.from('group_membership_emails')
		.insert({
			group_id: auth.group.id,
			campaign_name: campaignName,
			audience_filters: audienceFilters,
			subject_template: subjectTemplate,
			body_template: bodyTemplate,
			status: 'draft',
			created_by: auth.userId,
			created_at: now,
			updated_at: now
		})
		.select('*')
		.single();
	if (error) return { ok: false, status: 400, error: error.message };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'email_campaign.created',
		entity_type: 'group_membership_email',
		entity_id: data.id,
		after_snapshot: data
	});
	return { ok: true, data };
}

function isGroupUpdateEmailCampaign(row) {
	return row?.audience_filters?.source === 'group_update';
}

export async function updateMembershipEmailCampaign({
	cookies,
	groupSlug,
	emailId,
	payload,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;
	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before || isGroupUpdateEmailCampaign(before)) {
		return { ok: false, status: 404, error: 'Email campaign not found.' };
	}
	if (before.status !== 'draft') {
		return { ok: false, status: 409, error: 'Only draft campaigns can be edited.' };
	}

	const normalized = normalizeMembershipEmailCampaignPayload(payload);
	if (!normalized.ok) return normalized;
	const { campaignName, subjectTemplate, bodyTemplate, audienceFilters, senderDomainId } =
		normalized.data;
	const senderValidation = await validateMembershipEmailSender({
		serviceSupabase,
		groupId: auth.group.id,
		senderDomainId
	});
	if (!senderValidation.ok) return senderValidation;

	const { data, error } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			campaign_name: campaignName,
			audience_filters: audienceFilters,
			subject_template: subjectTemplate,
			body_template: bodyTemplate,
			updated_at: toIsoNow()
		})
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.eq('status', 'draft')
		.select('*')
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!data) return { ok: false, status: 409, error: 'This campaign is no longer editable.' };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'email_campaign.updated',
		entity_type: 'group_membership_email',
		entity_id: emailId,
		before_snapshot: before,
		after_snapshot: data
	});
	return { ok: true, data };
}

export async function scheduleMembershipEmailCampaign({
	cookies,
	groupSlug,
	emailId,
	payload,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before || isGroupUpdateEmailCampaign(before)) {
		return { ok: false, status: 404, error: 'Email campaign not found.' };
	}
	if (before.status !== 'draft') {
		return { ok: false, status: 409, error: 'Only draft campaigns can be scheduled.' };
	}

	const contentValidation = validateMembershipEmailCampaignReadyForSend(before);
	if (!contentValidation.ok) return contentValidation;

	const scheduledAt = normalizeTimestamp(payload?.scheduled_at, null);
	if (!scheduledAt) return { ok: false, status: 400, error: 'scheduled_at is required.' };
	if (new Date(scheduledAt).getTime() <= Date.now() + 30_000) {
		return {
			ok: false,
			status: 400,
			error: 'scheduled_at must be at least 30 seconds in the future.'
		};
	}
	const senderValidation = await validateMembershipEmailSender({
		serviceSupabase,
		groupId: auth.group.id,
		senderDomainId: cleanNullableText(before?.audience_filters?.sender_domain_id, 64),
		requireVerified: true
	});
	if (!senderValidation.ok) return senderValidation;
	try {
		const recipients = await resolveEmailAudience({
			serviceSupabase,
			groupId: auth.group.id,
			audienceFilters: before.audience_filters || {}
		});
		if (!recipients.length) {
			return {
				ok: false,
				status: 400,
				error: 'Choose an audience with at least one deliverable email.'
			};
		}
	} catch (audienceError) {
		return {
			ok: false,
			status: 400,
			error: audienceError?.message || 'Unable to validate the audience.'
		};
	}

	const { data, error } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			status: 'scheduled',
			scheduled_at: scheduledAt,
			updated_at: toIsoNow()
		})
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.eq('status', 'draft')
		.select('*')
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!data) return { ok: false, status: 409, error: 'This campaign is no longer schedulable.' };

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'email_campaign.scheduled',
		entity_type: 'group_membership_email',
		entity_id: emailId,
		before_snapshot: before,
		after_snapshot: data
	});

	return { ok: true, data };
}

export async function unscheduleMembershipEmailCampaign({
	cookies,
	groupSlug,
	emailId,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before || isGroupUpdateEmailCampaign(before)) {
		return { ok: false, status: 404, error: 'Email campaign not found.' };
	}
	if (before.status !== 'scheduled') {
		return { ok: false, status: 409, error: 'Only scheduled campaigns can be returned to draft.' };
	}

	const { data, error } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			status: 'draft',
			scheduled_at: null,
			updated_at: toIsoNow()
		})
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.eq('status', 'scheduled')
		.select('*')
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!data) {
		return {
			ok: false,
			status: 409,
			error: 'This campaign is already sending or is no longer scheduled.'
		};
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'email_campaign.unscheduled',
		entity_type: 'group_membership_email',
		entity_id: emailId,
		before_snapshot: before,
		after_snapshot: data
	});

	return { ok: true, data };
}

export async function cancelMembershipEmailCampaign({
	cookies,
	groupSlug,
	emailId,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: before, error: beforeError } = await serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (beforeError) return { ok: false, status: 400, error: beforeError.message };
	if (!before || isGroupUpdateEmailCampaign(before)) {
		return { ok: false, status: 404, error: 'Email campaign not found.' };
	}
	if (before.status !== 'scheduled' && before.status !== 'draft') {
		return {
			ok: false,
			status: 409,
			error: 'Only draft or scheduled campaigns can be cancelled.'
		};
	}

	const { data, error } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			status: 'cancelled',
			scheduled_at: null,
			updated_at: toIsoNow()
		})
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.eq('status', before.status)
		.select('*')
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!data) {
		return {
			ok: false,
			status: 409,
			error: 'This campaign is already sending or can no longer be cancelled.'
		};
	}

	await writeAuditLog(serviceSupabase, {
		group_id: auth.group.id,
		actor_user_id: auth.userId,
		action: 'email_campaign.cancelled',
		entity_type: 'group_membership_email',
		entity_id: emailId,
		before_snapshot: before,
		after_snapshot: data
	});

	return { ok: true, data };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   emailCampaign: any,
 *   actorUserId?: string | null,
 *   fetchImpl?: any,
 *   originBaseUrl?: string | null
 * }} options
 */
async function sendMembershipCampaignNowInternal({
	serviceSupabase,
	group,
	emailCampaign,
	actorUserId,
	fetchImpl,
	originBaseUrl = null
}) {
	let campaignClaimed = false;
	try {
		const contentValidation = validateMembershipEmailCampaignReadyForSend(emailCampaign);
		if (!contentValidation.ok) {
			throw new Error(contentValidation.error);
		}
		const now = toIsoNow();
		const recipients = await resolveEmailAudience({
			serviceSupabase,
			groupId: group.id,
			audienceFilters: emailCampaign.audience_filters || {}
		});

		const program = await ensureProgram(serviceSupabase, group.id);
		const rides = await loadUpcomingRideRows(serviceSupabase, group.id);
		const volunteerEvents = await loadUpcomingVolunteerRows(serviceSupabase, group.id);
		const ridesBlock = renderRidesBlock(rides, originBaseUrl);
		const volunteerBlock = renderVolunteerBlock(volunteerEvents, originBaseUrl);
		const linksBlock = renderGroupLinksBlock(group, originBaseUrl);
		const policyLink = buildPolicyLink(originBaseUrl, group.slug, program.policy_version);
		const preferredSenderDomainId =
			emailCampaign?.audience_filters &&
			typeof emailCampaign.audience_filters === 'object' &&
			emailCampaign.audience_filters.sender_domain_id
				? String(emailCampaign.audience_filters.sender_domain_id)
				: null;
		const senderConfig = await getGroupEmailSenderConfig(serviceSupabase, group.id, {
			preferredDomainId: preferredSenderDomainId
		});
		if (preferredSenderDomainId && senderConfig?.selectionStatus !== 'verified') {
			if (senderConfig?.selectionStatus === 'unverified') {
				throw new Error('Selected sender domain is not verified yet. Verify it before sending.');
			}
			throw new Error('Selected sender domain could not be found for this group.');
		}
		if (!preferredSenderDomainId || !senderConfig?.fromEmailAddress) {
			throw new Error('Choose a verified sender before sending.');
		}
		if (!recipients.length) {
			throw new Error('The selected audience has no deliverable recipients.');
		}

		await claimEmailCampaign({
			serviceSupabase,
			campaignId: emailCampaign.id,
			groupId: group.id,
			expectedStatus: emailCampaign.status,
			updatedAt: now
		});
		campaignClaimed = true;

		const queuedMemberRows = recipients
			.filter((recipient) => recipient.kind === 'membership')
			.map((recipient) => ({
				email_id: emailCampaign.id,
				membership_id: recipient.membership.id,
				recipient_user_id: recipient.membership.user_id,
				recipient_email: recipient.email,
				send_state: 'pending',
				created_at: now,
				updated_at: now
			}));
		if (queuedMemberRows.length) {
			const { error: queueError } = await serviceSupabase
				.from('group_membership_email_sends')
				.upsert(queuedMemberRows, { onConflict: 'email_id,recipient_user_id' });
			if (queueError) throw new Error(queueError.message);
		}
		const queuedSubscriberRows = recipients
			.filter((recipient) => recipient.kind === 'subscriber')
			.map((recipient) => ({
				email_id: emailCampaign.id,
				subscriber_id: recipient.subscriber.id,
				recipient_email: recipient.email,
				send_state: 'pending',
				created_at: now,
				updated_at: now
			}));
		if (queuedSubscriberRows.length) {
			const { error: queueError } = await serviceSupabase
				.from('group_membership_email_sends')
				.upsert(queuedSubscriberRows, { onConflict: 'email_id,subscriber_id' });
			if (queueError) throw new Error(queueError.message);
		}

		let sentCount = 0;
		let failedCount = 0;
		let lastClaimRenewal = Date.now();

		for (const recipient of recipients) {
			if (Date.now() - lastClaimRenewal >= 60_000) {
				await renewEmailCampaignClaim({
					serviceSupabase,
					campaignId: emailCampaign.id,
					groupId: group.id,
					updatedAt: toIsoNow()
				});
				lastClaimRenewal = Date.now();
			}
			const tierName =
				recipient.tier?.name || (recipient.kind === 'subscriber' ? 'Subscriber' : 'Member');
			const context = {
				first_name: firstNameFromProfile(recipient.profile),
				membership_tier: tierName,
				renewal_date: formatDate(recipient.membership?.renews_at),
				group_name: group.name,
				policy_link: policyLink,
				'block.upcoming_rides': ridesBlock.html,
				'block.upcoming_volunteer_events': volunteerBlock.html,
				'block.group_links': linksBlock.html,
				'block_text.upcoming_rides': ridesBlock.text,
				'block_text.upcoming_volunteer_events': volunteerBlock.text,
				'block_text.group_links': linksBlock.text
			};
			const htmlContext = createSafeEmailHtmlContext(context, {
				trustedHtmlPrefixes: ['block.']
			});

			const subject = renderTemplate(emailCampaign.subject_template, context);
			let htmlBody = renderTemplate(emailCampaign.body_template, htmlContext);
			htmlBody = renderTemplate(htmlBody, {
				upcoming_rides_block: ridesBlock.html,
				upcoming_volunteer_events_block: volunteerBlock.html,
				group_links_block: linksBlock.html
			});

			let textBody = stripHtml(
				renderTemplate(
					renderTemplate(emailCampaign.body_template, {
						upcoming_rides_block: ridesBlock.text,
						upcoming_volunteer_events_block: volunteerBlock.text,
						group_links_block: linksBlock.text
					}),
					context
				)
			);
			const normalizedOrigin = cleanText(originBaseUrl || PUBLIC_URL_BASE, 2000).replace(
				/\/+$/,
				''
			);
			const headerOrigin = cleanText(
				originBaseUrl || PUBLIC_URL_BASE || 'https://3fp.org',
				2000
			).replace(/\/+$/, '');
			const recipientReason =
				recipient.kind === 'subscriber'
					? `You are receiving this email because you subscribed to email updates from ${group.name}.`
					: `You are receiving this email because you are a member of ${group.name}.`;
			let unsubscribePath = '';
			let subscriberUnsubscribeUrl = '';
			if (recipient.kind === 'subscriber' && recipient.subscriber?.unsubscribe_token) {
				unsubscribePath = `/api/groups/${encodeURIComponent(group.slug)}/email/unsubscribe/${encodeURIComponent(recipient.subscriber.unsubscribe_token)}`;
				subscriberUnsubscribeUrl = headerOrigin ? `${headerOrigin}${unsubscribePath}` : '';
			} else if (recipient.kind === 'membership') {
				const memberToken = createMemberCampaignUnsubscribeToken({
					groupId: group.id,
					groupSlug: group.slug,
					userId: recipient.membership?.user_id || '',
					email: recipient.email
				});
				if (memberToken) {
					unsubscribePath = `/api/groups/${encodeURIComponent(group.slug)}/email/unsubscribe/${encodeURIComponent(memberToken)}`;
				}
			}
			const unsubscribeUrl = unsubscribePath
				? normalizedOrigin
					? `${normalizedOrigin}${unsubscribePath}`
					: unsubscribePath
				: '';

			htmlBody = injectCampaignRecipientFooter(htmlBody, {
				groupName: group.name,
				recipientReason,
				unsubscribeUrl
			});
			textBody = textBody
				.replace(
					/\n*You are receiving this(?: email)? because you (?:are a member of|subscribed to email updates from|are a member of or subscribed to updates from)[^\n]*\.?\s*$/i,
					''
				)
				.trim();
			textBody += `\n\n${recipientReason}`;
			if (unsubscribeUrl) {
				textBody += `\nUnsubscribe: ${unsubscribeUrl}`;
			}

			let deliveryError = null;
			try {
				if (senderConfig?.fromEmailAddress) {
					await sendGroupManagedEmail({
						to: recipient.email,
						subject: subject || `${group.name} Membership Update`,
						html: htmlBody,
						text: textBody,
						fromAddress: senderConfig.fromEmailAddress,
						replyTo: senderConfig.replyToEmail || null,
						unsubscribeUrl: subscriberUnsubscribeUrl || undefined,
						originBaseUrl,
						branding: {
							wrap: false,
							category: 'membership',
							recipientReason
						},
						tags: [
							{ Name: 'context', Value: 'membership-campaign-send' },
							{ Name: 'membership_email_id', Value: String(emailCampaign.id) }
						]
					});
				} else {
					await sendEmail(
						{
							to: recipient.email,
							subject: subject || `${group.name} Membership Update`,
							html: htmlBody,
							text: textBody,
							unsubscribeUrl: subscriberUnsubscribeUrl || undefined,
							tags: [
								{ Name: 'context', Value: 'membership-campaign-send' },
								{ Name: 'membership_email_id', Value: String(emailCampaign.id) }
							]
						},
						{ fetch: fetchImpl }
					);
				}
			} catch (error) {
				deliveryError = error;
			}

			if (!deliveryError) {
				let trackingQuery = serviceSupabase
					.from('group_membership_email_sends')
					.update({
						send_state: 'sent',
						sent_at: toIsoNow(),
						updated_at: toIsoNow(),
						error_text: null
					})
					.eq('email_id', emailCampaign.id);
				trackingQuery =
					recipient.kind === 'subscriber'
						? trackingQuery.eq('subscriber_id', recipient.subscriber.id)
						: trackingQuery.eq('recipient_user_id', recipient.membership.user_id);
				const { error: trackingError } = await trackingQuery;
				if (trackingError) {
					throw new Error(`Email was delivered but tracking failed: ${trackingError.message}`);
				}
				sentCount += 1;
				continue;
			}

			failedCount += 1;
			let trackingQuery = serviceSupabase
				.from('group_membership_email_sends')
				.update({
					send_state: 'failed',
					error_text: cleanText(deliveryError?.message || 'Unable to send email', 2000),
					updated_at: toIsoNow()
				})
				.eq('email_id', emailCampaign.id);
			trackingQuery =
				recipient.kind === 'subscriber'
					? trackingQuery.eq('subscriber_id', recipient.subscriber.id)
					: trackingQuery.eq('recipient_user_id', recipient.membership.user_id);
			const { error: trackingError } = await trackingQuery;
			if (trackingError) {
				throw new Error(`Email delivery failed and tracking failed: ${trackingError.message}`);
			}
		}

		const finalStatus = resolveEmailCampaignFinalStatus({ sentCount, failedCount });
		const { data: updatedEmail, error: finalUpdateError } = await serviceSupabase
			.from('group_membership_emails')
			.update({
				status: finalStatus,
				sent_at: sentCount > 0 ? toIsoNow() : null,
				sent_count: sentCount,
				failed_count: failedCount,
				updated_at: toIsoNow()
			})
			.eq('id', emailCampaign.id)
			.eq('group_id', group.id)
			.eq('status', 'sending')
			.select('*')
			.maybeSingle();
		if (finalUpdateError) throw new Error(finalUpdateError.message);
		if (!updatedEmail) throw new Error('Campaign delivery status could not be finalized.');

		if (actorUserId) {
			await writeAuditLog(serviceSupabase, {
				group_id: group.id,
				actor_user_id: actorUserId,
				action: 'email_campaign.sent',
				entity_type: 'group_membership_email',
				entity_id: emailCampaign.id,
				after_snapshot: {
					sent_count: sentCount,
					failed_count: failedCount,
					status: finalStatus
				}
			});
		}

		return {
			email: updatedEmail,
			sent_count: sentCount,
			failed_count: failedCount,
			recipient_count: recipients.length,
			status: finalStatus
		};
	} catch (error) {
		error.campaignClaimed = campaignClaimed;
		throw error;
	}
}

export async function sendMembershipEmailCampaignNow({
	cookies,
	groupSlug,
	emailId,
	fetchImpl,
	originBaseUrl,
	authOverride = null
}) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	const { data: emailCampaign, error } = await serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('id', emailId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!emailCampaign || isGroupUpdateEmailCampaign(emailCampaign)) {
		return { ok: false, status: 404, error: 'Email campaign not found.' };
	}
	if (emailCampaign.status !== 'draft') {
		return { ok: false, status: 409, error: 'Only draft campaigns can be sent immediately.' };
	}
	const contentValidation = validateMembershipEmailCampaignReadyForSend(emailCampaign);
	if (!contentValidation.ok) return contentValidation;
	const senderValidation = await validateMembershipEmailSender({
		serviceSupabase,
		groupId: auth.group.id,
		senderDomainId: cleanNullableText(emailCampaign?.audience_filters?.sender_domain_id, 64),
		requireVerified: true
	});
	if (!senderValidation.ok) return senderValidation;
	try {
		const result = await sendMembershipCampaignNowInternal({
			serviceSupabase,
			group: auth.group,
			emailCampaign,
			actorUserId: auth.userId,
			fetchImpl,
			originBaseUrl
		});

		return { ok: true, data: result };
	} catch (sendError) {
		if (!sendError?.campaignNotClaimed) {
			await serviceSupabase
				.from('group_membership_emails')
				.update({ status: 'failed', updated_at: toIsoNow() })
				.eq('id', emailCampaign.id)
				.eq('status', 'sending');
		}
		return {
			ok: false,
			status: sendError?.campaignNotClaimed ? 409 : 400,
			error: cleanText(sendError?.message || 'Unable to send campaign.', 500)
		};
	}
}

export async function listMembershipEmailHistory({ cookies, groupSlug, authOverride = null }) {
	const auth = authOverride || (await requireMembershipManager(cookies, groupSlug));
	if (!auth.ok) return auth;
	const serviceSupabase = auth.serviceSupabase;

	let query = serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('group_id', auth.group.id);
	if (typeof query.or === 'function') {
		query = query.or(
			'audience_filters->>source.is.null,audience_filters->>source.neq.group_update'
		);
	}
	const { data, error } = await query.order('created_at', { ascending: false }).limit(500);
	if (error) return { ok: false, status: 400, error: error.message };
	return {
		ok: true,
		data: (data || []).filter((row) => !isGroupUpdateEmailCampaign(row))
	};
}

export async function processScheduledMembershipEmails({
	fetchImpl,
	maxCampaigns = 25,
	now = new Date(),
	serviceSupabase: serviceSupabaseOverride = null
}) {
	const serviceSupabase = serviceSupabaseOverride || (await getServiceSupabase());
	const nowIso = now.toISOString();
	const recoveredClaims = await recoverStaleEmailCampaignClaims({ serviceSupabase, now });
	let query = serviceSupabase
		.from('group_membership_emails')
		.select('*')
		.eq('status', 'scheduled')
		.lte('scheduled_at', nowIso);
	if (typeof query.or === 'function') {
		query = query.or(
			'audience_filters->>source.is.null,audience_filters->>source.neq.group_update'
		);
	}
	const { data: campaigns, error } = await query
		.order('scheduled_at', { ascending: true })
		.limit(maxCampaigns);
	if (error) throw new Error(error.message);

	const list = (campaigns || []).filter((row) => !isGroupUpdateEmailCampaign(row));
	const groupIds = Array.from(new Set(list.map((row) => row.group_id).filter(Boolean)));
	let groupMap = new Map();
	if (groupIds.length) {
		const { data: groups } = await serviceSupabase
			.from('groups')
			.select('id,slug,name,website_url,social_links,public_contact_email')
			.in('id', groupIds);
		groupMap = new Map((groups || []).map((group) => [group.id, group]));
	}

	const baseUrl = process.env.PUBLIC_URL_BASE || null;
	const results = [];
	for (const campaign of list) {
		const group = groupMap.get(campaign.group_id);
		if (!group) {
			results.push({ email_id: campaign.id, skipped: true, reason: 'group_not_found' });
			continue;
		}
		try {
			const sent = await sendMembershipCampaignNowInternal({
				serviceSupabase,
				group,
				emailCampaign: campaign,
				actorUserId: campaign.created_by,
				fetchImpl,
				originBaseUrl: baseUrl
			});
			results.push({ email_id: campaign.id, ...sent });
		} catch (sendError) {
			if (sendError?.campaignNotClaimed) {
				results.push({
					email_id: campaign.id,
					skipped: true,
					reason: 'already_processing'
				});
				continue;
			}
			const errorMessage = cleanText(
				sendError?.message || 'Unable to send scheduled campaign.',
				500
			);
			if (!sendError?.campaignNotClaimed) {
				await serviceSupabase
					.from('group_membership_emails')
					.update({
						status: 'failed',
						updated_at: toIsoNow()
					})
					.eq('id', campaign.id)
					.eq('status', sendError?.campaignClaimed ? 'sending' : 'scheduled');
			}
			results.push({
				email_id: campaign.id,
				status: 'failed',
				error: errorMessage
			});
		}
	}

	return { processed: list.length, recovered: recoveredClaims.length, results };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   metadata: any,
 *   stripeSession: any,
 *   stripeAccountId?: string | null,
 *   fetchImpl?: any,
 *   retrievedSubscription?: any,
 *   fromBootstrapOrReplay?: boolean,
 *   contactProfileOverride?: Record<string, any> | null,
 *   currentEmail?: string | null
 * }} options
 * @returns {Promise<
 *   | { ok: false, matched: boolean, retryable?: boolean, error: string }
 *   | {
 *       ok: true,
 *       matched: boolean,
 *       skipped?: boolean,
 *       already_completed?: boolean,
 *       superseded_loser?: boolean,
 *       reconciled?: boolean,
 *       reconciliation_action?: string | null,
 *       stripe_refund_id?: string | null,
 *       membership_id?: string
 *     }
 * >}
 */
async function activateMembershipFromMetadata({
	serviceSupabase,
	metadata,
	stripeSession,
	stripeAccountId = null,
	fetchImpl,
	retrievedSubscription = null,
	fromBootstrapOrReplay = false,
	contactProfileOverride = null,
	currentEmail = null
}) {
	if (!isMembershipMetadata(metadata)) {
		return { ok: false, matched: false, error: 'Not a membership payment metadata payload.' };
	}

	const groupId = cleanText(metadata.membership_group_id, 64);
	const userId = cleanText(metadata.membership_user_id, 64);
	const tierId = cleanText(metadata.membership_tier_id, 64);
	const applicationId = cleanNullableText(metadata.membership_application_id, 64);
	const billingInterval = cleanNullableText(metadata.membership_interval_unit, 16);
	const membershipAmountCents = normalizeNullableAmountCents(metadata.membership_amount_cents);
	const supersedesSubIdFromMetadata = cleanNullableText(
		metadata.membership_supersedes_sub_id || metadata.membership_supersedes_subscription_id || '',
		255
	);
	const expectedPredecessorSubRaw = cleanNullableText(
		metadata.membership_predecessor_sub_id || supersedesSubIdFromMetadata || '',
		255
	);
	const expectedPredecessorSeq = parseOptionalSequence(metadata.membership_predecessor_seq);

	if (!groupId || !userId || !tierId) {
		return {
			ok: false,
			matched: true,
			retryable: false,
			error: 'Missing required membership metadata fields.'
		};
	}

	if (!stripeAccountId) {
		return {
			ok: false,
			matched: true,
			retryable: true,
			error: 'Missing connected Stripe account for membership activation.'
		};
	}

	const donationAccount = await loadDonationAccountForGroup(serviceSupabase, groupId);
	if (!donationAccount?.stripe_account_id) {
		return {
			ok: false,
			matched: true,
			retryable: true,
			error: 'Group does not have a connected Stripe account configured.'
		};
	}
	if (donationAccount.stripe_account_id !== stripeAccountId) {
		return { ok: false, matched: false, error: 'Payment account does not match this group.' };
	}

	const group = await loadGroupById(serviceSupabase, groupId);
	if (!group) {
		return {
			ok: false,
			matched: true,
			retryable: true,
			error: 'Group not found for membership metadata.'
		};
	}

	const tier = await loadTierById(serviceSupabase, tierId);
	const isOneTime =
		tier?.billing_type === 'one_time' ||
		cleanText(metadata.membership_billing_type || '', 20) === 'one_time';
	const normalizedInterval =
		!isOneTime && INTERVAL_UNITS.has(billingInterval || '')
			? billingInterval
			: !isOneTime && INTERVAL_UNITS.has(tier?.interval_unit || '')
				? tier.interval_unit
				: null;

	const linkedApplication = applicationId
		? await resolveApplicationContext(serviceSupabase, applicationId)
		: null;
	const baseMetadataContact = extractScopedContactColumns(
		{
			full_name: metadata.membership_contact_name,
			email: metadata.membership_contact_email,
			phone: metadata.membership_contact_phone
		},
		linkedApplication
	);
	const metadataContact = contactProfileOverride
		? extractScopedContactColumns(contactProfileOverride, baseMetadataContact)
		: baseMetadataContact;
	if (contactProfileOverride && currentEmail !== undefined) {
		await ensureUserGlobalProfileDefaults({
			serviceSupabase,
			userId,
			currentEmail,
			profilePayload: contactProfileOverride
		});
	}

	const subscriptionId = isOneTime
		? null
		: typeof stripeSession?.subscription === 'string'
			? stripeSession.subscription
			: stripeSession?.subscription?.id || null;
	let paymentIntentId = extractStripeObjectId(stripeSession?.payment_intent);
	const chargeId = extractStripeObjectId(stripeSession?.latest_charge || stripeSession?.charge);
	const invoiceId = extractStripeObjectId(stripeSession?.invoice);
	const rawSessionId = extractStripeObjectId(stripeSession?.id);
	const checkoutSessionId = rawSessionId?.startsWith('cs_') ? rawSessionId : null;
	const stripe = getStripeClient();
	if (
		isOneTime &&
		!paymentIntentId &&
		checkoutSessionId &&
		typeof stripe?.checkout?.sessions?.retrieve === 'function'
	) {
		try {
			const fullSession = await stripe.checkout.sessions.retrieve(
				checkoutSessionId,
				{},
				{ stripeAccount: stripeAccountId }
			);
			paymentIntentId = extractStripeObjectId(fullSession?.payment_intent) || paymentIntentId;
		} catch (sessionRetrieveErr) {
			const err = /** @type {any} */ (sessionRetrieveErr);
			const errCode = err?.code || err?.raw?.code;
			if (errCode !== 'resource_missing' && err?.statusCode !== 404) {
				throw sessionRetrieveErr;
			}
		}
	}

	const paymentKey = deriveMembershipPaymentKey({
		isOneTime,
		subscriptionId,
		paymentIntentId,
		checkoutSessionId: checkoutSessionId || rawSessionId,
		fallbackSeed: `${userId}:${tierId}:${applicationId || ''}`
	});

	const existingTransition = await loadExistingMembershipPaymentTransition(
		serviceSupabase,
		groupId,
		paymentKey
	);
	const isExistingLoser = Boolean(
		existingTransition &&
		['loser_pending', 'loser_reconciled'].includes(existingTransition.resolution)
	);

	let verifiedSubscription =
		subscriptionId && retrievedSubscription?.id === subscriptionId ? retrievedSubscription : null;
	if (subscriptionId && !verifiedSubscription) {
		if (typeof stripe?.subscriptions?.retrieve !== 'function') {
			if (fromBootstrapOrReplay && !isExistingLoser) {
				return { ok: true, matched: false, skipped: true };
			}
		} else {
			try {
				verifiedSubscription = await stripe.subscriptions.retrieve(
					subscriptionId,
					{},
					{ stripeAccount: stripeAccountId }
				);
			} catch (retrieveErr) {
				const err = /** @type {any} */ (retrieveErr);
				const errCode = err?.code || err?.raw?.code;
				if (errCode === 'resource_missing' || err?.statusCode === 404) {
					if (!isExistingLoser) {
						return { ok: true, matched: false, skipped: true };
					}
				} else {
					throw retrieveErr;
				}
			}
		}
	}

	if (
		subscriptionId &&
		verifiedSubscription &&
		!isExistingLoser &&
		!['active', 'trialing'].includes(cleanText(verifiedSubscription?.status, 40))
	) {
		return { ok: true, matched: false, skipped: true };
	}

	const { data: existingRows, error: existingMembershipError } = await serviceSupabase
		.from('group_memberships')
		.select('*')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.in('status', ['active', 'past_due', 'paused'])
		.order('created_at', { ascending: false })
		.limit(1);
	if (existingMembershipError) throw new Error(existingMembershipError.message);
	const existingMembership = existingRows?.[0] || null;

	let existingBilling = null;
	if (existingMembership?.id) {
		const { data: billingRow, error: existingBillingError } = await serviceSupabase
			.from('group_membership_billing')
			.select('*')
			.eq('membership_id', existingMembership.id)
			.maybeSingle();
		if (existingBillingError) throw new Error(existingBillingError.message);
		existingBilling = billingRow || null;
	}

	const previousSubscriptionId = cleanNullableText(existingBilling?.stripe_subscription_id, 255);
	const hasDifferentStoredSub = Boolean(
		previousSubscriptionId && previousSubscriptionId !== subscriptionId
	);

	let forceLoser = false;
	if (!existingTransition && hasDifferentStoredSub && subscriptionId) {
		const supersededByLedger = await hasWinnerSupersedingSubscription(
			serviceSupabase,
			groupId,
			userId,
			subscriptionId
		);
		if (supersededByLedger) {
			return { ok: true, matched: false, skipped: true };
		}

		const explicitSupersedeMatch =
			Boolean(supersedesSubIdFromMetadata) &&
			supersedesSubIdFromMetadata === previousSubscriptionId;

		if (!explicitSupersedeMatch) {
			let previousSubscription = null;
			if (typeof stripe?.subscriptions?.retrieve === 'function') {
				try {
					previousSubscription = await stripe.subscriptions.retrieve(
						previousSubscriptionId,
						{},
						{ stripeAccount: stripeAccountId }
					);
				} catch (retrieveErr) {
					const err = /** @type {any} */ (retrieveErr);
					const errCode = err?.code || err?.raw?.code;
					if (errCode !== 'resource_missing' && err?.statusCode !== 404) {
						throw retrieveErr;
					}
				}
			}

			const previousIsLive =
				previousSubscription !== null
					? ['active', 'trialing'].includes(cleanText(previousSubscription?.status, 40))
					: fromBootstrapOrReplay;
			const previousSupersedesIncoming =
				cleanNullableText(
					previousSubscription?.metadata?.membership_supersedes_sub_id ||
						previousSubscription?.metadata?.membership_predecessor_sub_id ||
						'',
					255
				) === subscriptionId;
			const incomingOlderThanPrevious =
				Boolean(verifiedSubscription?.created) &&
				Boolean(previousSubscription?.created) &&
				Number(verifiedSubscription.created) < Number(previousSubscription.created);
			const latestCompletedWinner = await loadLatestCompletedWinnerTransition(
				serviceSupabase,
				groupId,
				userId
			);

			if (
				previousSupersedesIncoming ||
				(previousIsLive &&
					!latestCompletedWinner &&
					!expectedPredecessorSubRaw &&
					expectedPredecessorSeq === null &&
					(fromBootstrapOrReplay || incomingOlderThanPrevious))
			) {
				return { ok: true, matched: false, skipped: true };
			}

			if (
				previousIsLive &&
				latestCompletedWinner &&
				!expectedPredecessorSubRaw &&
				expectedPredecessorSeq === null &&
				verifiedSubscription?.created &&
				latestCompletedWinner.completed_at &&
				Number(verifiedSubscription.created) * 1000 <=
					Date.parse(latestCompletedWinner.completed_at)
			) {
				forceLoser = true;
			}
		}
	}

	const normalizedContributionAmountCents =
		membershipAmountCents === null ? null : normalizeAmountCents(membershipAmountCents, 0);

	const claimResult = await claimMembershipPaymentTransition(serviceSupabase, {
		groupId,
		userId,
		paymentKey,
		billingType: isOneTime ? 'one_time' : 'recurring',
		stripeSubscriptionId: subscriptionId,
		stripePaymentIntentId: paymentIntentId,
		stripeChargeId: chargeId,
		stripeInvoiceId: invoiceId,
		stripeCheckoutSessionId: checkoutSessionId,
		expectedPredecessorSubId: expectedPredecessorSubRaw,
		expectedPredecessorSeq,
		tierId,
		intervalUnit: normalizedInterval,
		amountCents: normalizedContributionAmountCents,
		forceLoser
	});

	if (claimResult.outcome === 'superseded_historical_winner') {
		return { ok: true, matched: false, skipped: true };
	}

	if (claimResult.outcome === 'already_completed_winner') {
		return {
			ok: true,
			matched: true,
			skipped: true,
			already_completed: true,
			membership_id:
				claimResult.membership_id ||
				claimResult.transition?.membership_id ||
				existingMembership?.id ||
				undefined
		};
	}

	if (claimResult.outcome === 'already_reconciled_loser') {
		return {
			ok: true,
			matched: true,
			skipped: true,
			superseded_loser: true,
			reconciled: true,
			reconciliation_action: claimResult.transition?.reconciliation_action || 'reconciled',
			stripe_refund_id: claimResult.transition?.stripe_refund_id || null,
			membership_id: claimResult.membership_id || existingMembership?.id || undefined
		};
	}

	if (claimResult.outcome === 'loser_pending') {
		const reconcileResult = await reconcileLosingMembershipPayment({
			stripe,
			stripeAccountId,
			serviceSupabase,
			cancelStripeSubscriptionSafely,
			groupId,
			userId,
			paymentKey,
			transition: claimResult.transition,
			subscriptionId,
			paymentIntentId,
			chargeId,
			invoiceId,
			checkoutSessionId,
			verifiedSubscription,
			stripeSession,
			amountCents: normalizedContributionAmountCents
		});
		if (!reconcileResult.ok) {
			return {
				ok: false,
				matched: true,
				retryable: true,
				error: reconcileResult.error
			};
		}

		await writeAuditLog(serviceSupabase, {
			group_id: groupId,
			actor_user_id: userId,
			action: 'payment.reconciled_duplicate',
			entity_type: 'group_membership',
			entity_id: claimResult.membership_id || existingMembership?.id || null,
			after_snapshot: {
				payment_key: paymentKey,
				tier_id: tierId,
				subscription_id: subscriptionId,
				payment_intent_id: paymentIntentId,
				reason: claimResult.reason || claimResult.transition?.reconciliation_action || null,
				reconciliation_action: reconcileResult.reconciliation_action,
				stripe_refund_id: reconcileResult.stripe_refund_id
			}
		});

		return {
			ok: true,
			matched: true,
			skipped: true,
			superseded_loser: true,
			reconciled: true,
			reconciliation_action: reconcileResult.reconciliation_action,
			stripe_refund_id: reconcileResult.stripe_refund_id,
			membership_id: claimResult.membership_id || existingMembership?.id || undefined
		};
	}

	const observedPredecessorSubId = cleanNullableText(
		claimResult.transition?.observed_predecessor_sub_id,
		255
	);
	const supersededSubscriptionId =
		observedPredecessorSubId && observedPredecessorSubId !== subscriptionId
			? observedPredecessorSubId
			: previousSubscriptionId && previousSubscriptionId !== subscriptionId
				? previousSubscriptionId
				: null;

	if (supersededSubscriptionId) {
		// Cancel the superseded subscription in Stripe first before writing the new pointer so a
		// crash in between never orphans the old subscription or loses observedPredecessorSubId.
		try {
			await cancelStripeSubscriptionSafely({
				stripe,
				subscriptionId: supersededSubscriptionId,
				stripeAccountId
			});
		} catch (cancelError) {
			console.error(
				'Unable to cancel superseded membership Stripe subscription',
				supersededSubscriptionId,
				cancelError
			);
			return {
				ok: false,
				matched: true,
				retryable: true,
				error: 'Unable to cancel previous Stripe subscription. Please retry payment confirmation.'
			};
		}
	}

	let membership = existingMembership;
	if (!membership && claimResult.transition?.membership_id) {
		const recoveredMembership = await loadMembershipById(
			serviceSupabase,
			claimResult.transition.membership_id
		);
		if (
			recoveredMembership &&
			recoveredMembership.group_id === groupId &&
			recoveredMembership.user_id === userId
		) {
			membership = recoveredMembership;
		}
	}
	if (!membership) {
		membership = await findOrCreateMembership({
			serviceSupabase,
			groupId,
			userId,
			tierId,
			billingInterval: normalizedInterval,
			applicationId,
			contactProfile: metadataContact,
			source: 'online',
			status: 'active'
		});
	}

	const customerId =
		extractStripeObjectId(stripeSession?.customer) ||
		extractStripeObjectId(verifiedSubscription?.customer) ||
		null;
	const paymentStatus = cleanNullableText(
		stripeSession?.payment_status || stripeSession?.status || 'paid',
		120
	);

	const billingUpdates = {
		stripe_customer_id: customerId ?? existingBilling?.stripe_customer_id ?? null,
		stripe_subscription_id: subscriptionId,
		stripe_price_id: isOneTime
			? null
			: cleanNullableText(metadata.membership_tier_price_id || '', 255),
		last_payment_status: paymentStatus,
		next_billing_at: null
	};

	await upsertBillingForMembership({
		serviceSupabase,
		membershipId: membership.id,
		updates: billingUpdates
	});

	const isTierChange = Boolean(membership?.tier_id && membership.tier_id !== tierId);
	const isContributionOrIntervalChange =
		membership.interval_unit !== normalizedInterval ||
		(normalizedContributionAmountCents !== null &&
			membership.contribution_amount_cents !== normalizedContributionAmountCents);
	const nowIso = toIsoNow();
	const nextRenewsAt = isOneTime
		? null
		: isTierChange ||
			  supersededSubscriptionId ||
			  isContributionOrIntervalChange ||
			  !membership.renews_at
			? normalizedInterval
				? plusInterval(new Date(), normalizedInterval, 1).toISOString()
				: calculateRenewalDate(tier, new Date())
			: membership.renews_at;

	/** @type {Record<string, any>} */
	const contactUpdates = {};
	if (
		metadataContact.contact_full_name &&
		metadataContact.contact_full_name !== membership.contact_full_name
	) {
		contactUpdates.contact_full_name = metadataContact.contact_full_name;
	}
	if (metadataContact.contact_email && metadataContact.contact_email !== membership.contact_email) {
		contactUpdates.contact_email = metadataContact.contact_email;
	}
	if (metadataContact.contact_phone && metadataContact.contact_phone !== membership.contact_phone) {
		contactUpdates.contact_phone = metadataContact.contact_phone;
	}

	const membershipUpdates = {
		...contactUpdates,
		tier_id: tierId,
		status: 'active',
		renews_at: nextRenewsAt,
		cancel_at_period_end: false,
		ends_at: null,
		interval_unit: normalizedInterval,
		contribution_amount_cents: normalizedContributionAmountCents,
		updated_at: nowIso
	};

	/** @type {Record<string, any>} */
	let appliedMembershipUpdates = membershipUpdates;
	let { error: membershipUpdateError } = await serviceSupabase
		.from('group_memberships')
		.update(membershipUpdates)
		.eq('id', membership.id);
	if (membershipUpdateError && isMissingScopedContactColumnError(membershipUpdateError)) {
		appliedMembershipUpdates = stripScopedContactColumns(membershipUpdates) || {};
		({ error: membershipUpdateError } = await serviceSupabase
			.from('group_memberships')
			.update(appliedMembershipUpdates)
			.eq('id', membership.id));
	}
	if (membershipUpdateError) throw new Error(membershipUpdateError.message);

	const updatedMembership = {
		...membership,
		...appliedMembershipUpdates
	};

	if (isTierChange || supersededSubscriptionId || isOneTime || isContributionOrIntervalChange) {
		await serviceSupabase
			.from('group_membership_tier_change_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('membership_id', membership.id)
			.eq('status', 'pending');
	}

	if (applicationId) {
		await serviceSupabase
			.from('group_membership_applications')
			.update({ status: 'completed', updated_at: toIsoNow() })
			.eq('id', applicationId)
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.in('status', ['approved', 'payment_pending']);
	}

	await completeMembershipPaymentTransition(serviceSupabase, {
		groupId,
		userId,
		paymentKey,
		membershipId: membership.id
	});

	await writeAuditLog(serviceSupabase, {
		group_id: groupId,
		actor_user_id: userId,
		action: 'payment.completed',
		entity_type: 'group_membership',
		entity_id: membership.id,
		after_snapshot: {
			membership_id: membership.id,
			tier_id: tierId,
			subscription_id: subscriptionId,
			superseded_subscription_id: supersededSubscriptionId,
			payment_status: paymentStatus
		}
	});

	if (!subscriptionId && isOneTime) {
		await sendMembershipPaymentSuccessNotifications({
			serviceSupabase,
			group,
			membership: updatedMembership,
			userId,
			metadata,
			fetchImpl
		});
	}

	if (subscriptionId && stripeAccountId && !isTierChange && !supersededSubscriptionId) {
		await applyPendingTierChange({
			serviceSupabase,
			membership: updatedMembership,
			stripeAccountId
		}).catch((error) => {
			console.error('Unable to apply pending membership tier change after activation', error);
		});
	}

	return { ok: true, matched: true, membership_id: membership.id };
}

/**
 * @param {any} event
 * @param {any} [fetchImpl]
 * @returns {Promise<{ ok: boolean, matched: boolean, retryable?: boolean, skipped?: boolean, error?: string, membership_id?: string }>}
 */
export async function handleMembershipStripeEvent(event, fetchImpl) {
	if (!event || !event.type) {
		return { ok: false, matched: false, error: 'Invalid Stripe event payload.' };
	}

	const stripeAccountId = cleanNullableText(event.account, 255);
	const eventType = event.type;
	const dataObject = event?.data?.object || null;

	if (
		eventType === 'checkout.session.completed' ||
		eventType === 'checkout.session.async_payment_succeeded' ||
		eventType === 'checkout.session.expired' ||
		eventType === 'payment_intent.succeeded' ||
		eventType === 'payment_intent.payment_failed' ||
		eventType === 'payment_intent.canceled'
	) {
		if (!isMembershipMetadata(dataObject?.metadata || {})) {
			return { ok: true, matched: false };
		}
	}

	const serviceSupabase = await getServiceSupabase();

	if (
		eventType === 'checkout.session.completed' ||
		eventType === 'checkout.session.async_payment_succeeded' ||
		eventType === 'checkout.session.expired'
	) {
		const metadata = dataObject?.metadata || {};

		if (eventType === 'checkout.session.expired' || dataObject?.payment_status === 'unpaid') {
			if (metadata.membership_application_id) {
				await serviceSupabase
					.from('group_membership_applications')
					.update({ status: 'approved', updated_at: toIsoNow() })
					.eq('id', metadata.membership_application_id)
					.eq('status', 'payment_pending');
			}

			const group = await loadGroupById(serviceSupabase, metadata.membership_group_id);
			if (group) {
				await sendMembershipPaymentFailureNotifications({
					serviceSupabase,
					group,
					userId: cleanText(metadata.membership_user_id, 64),
					metadata,
					reason: 'Checkout expired or remained unpaid',
					fetchImpl
				});
			}

			return { ok: true, matched: true, skipped: true };
		}

		return activateMembershipFromMetadata({
			serviceSupabase,
			metadata,
			stripeSession: dataObject,
			stripeAccountId,
			fetchImpl,
			fromBootstrapOrReplay: true
		});
	}

	if (eventType === 'payment_intent.succeeded') {
		const metadata = dataObject?.metadata || {};
		return activateMembershipFromMetadata({
			serviceSupabase,
			metadata,
			stripeSession: {
				payment_status: 'paid',
				status: 'succeeded',
				customer: dataObject?.customer,
				subscription: null,
				payment_intent: dataObject?.id,
				latest_charge: dataObject?.latest_charge || dataObject?.charge || null
			},
			stripeAccountId,
			fetchImpl,
			fromBootstrapOrReplay: true
		});
	}

	if (eventType === 'payment_intent.payment_failed' || eventType === 'payment_intent.canceled') {
		const metadata = dataObject?.metadata || {};
		if (!isMembershipMetadata(metadata)) return { ok: true, matched: false };

		if (metadata.membership_application_id) {
			await serviceSupabase
				.from('group_membership_applications')
				.update({ status: 'approved', updated_at: toIsoNow() })
				.eq('id', metadata.membership_application_id)
				.eq('status', 'payment_pending');
		}

		const group = await loadGroupById(serviceSupabase, metadata.membership_group_id);
		if (group) {
			await sendMembershipPaymentFailureNotifications({
				serviceSupabase,
				group,
				userId: cleanText(metadata.membership_user_id, 64),
				metadata,
				reason:
					eventType === 'payment_intent.canceled'
						? 'Payment was canceled before completion'
						: 'Payment could not be processed',
				fetchImpl
			});
		}

		return { ok: true, matched: true };
	}

	if (eventType === 'invoice.paid' || eventType === 'invoice.payment_failed') {
		const subscriptionId = extractSubscriptionIdFromInvoice(dataObject);
		if (!subscriptionId) return { ok: true, matched: false };

		let billing = await loadBillingBySubscriptionId(serviceSupabase, subscriptionId);
		let membership = billing
			? await loadMembershipById(serviceSupabase, billing.membership_id)
			: null;
		let pendingWinnerRecovery = false;
		if (eventType === 'invoice.paid' && membership?.group_id) {
			const existingSubTransition = await loadExistingMembershipPaymentTransition(
				serviceSupabase,
				membership.group_id,
				`sub:${subscriptionId}`
			);
			pendingWinnerRecovery = existingSubTransition?.resolution === 'winner_pending';
		}

		if ((!billing || !membership || pendingWinnerRecovery) && eventType === 'invoice.paid') {
			if (!stripeAccountId) {
				const invoiceSubMetadata =
					dataObject?.parent?.subscription_details?.metadata ||
					dataObject?.subscription_details?.metadata ||
					dataObject?.metadata ||
					{};
				if (isMembershipMetadata(invoiceSubMetadata)) {
					return {
						ok: false,
						matched: true,
						retryable: true,
						error: 'Missing connected Stripe account for membership invoice webhook.'
					};
				}
			} else {
				try {
					const stripe = getStripeClient();
					let subscription = null;
					try {
						subscription = await stripe.subscriptions.retrieve(
							subscriptionId,
							{},
							{ stripeAccount: stripeAccountId }
						);
					} catch (retrieveErr) {
						const err = /** @type {any} */ (retrieveErr);
						const errCode = err?.code || err?.raw?.code;
						if (errCode !== 'resource_missing' && err?.statusCode !== 404) {
							throw retrieveErr;
						}
					}
					const subscriptionStatus = cleanText(subscription?.status, 40);
					const metadata =
						subscription?.metadata ||
						dataObject?.parent?.subscription_details?.metadata ||
						dataObject?.subscription_details?.metadata ||
						dataObject?.metadata ||
						{};
					let hasExistingLoserTransition = false;
					if (isMembershipMetadata(metadata)) {
						const subGroupId = cleanText(metadata.membership_group_id, 64);
						if (subGroupId) {
							const existingTransition = await loadExistingMembershipPaymentTransition(
								serviceSupabase,
								subGroupId,
								`sub:${subscriptionId}`
							);
							hasExistingLoserTransition = Boolean(
								existingTransition &&
								['loser_pending', 'loser_reconciled'].includes(existingTransition.resolution)
							);
						}
					}
					if (
						isMembershipMetadata(metadata) &&
						((subscription && ['active', 'trialing'].includes(subscriptionStatus)) ||
							hasExistingLoserTransition)
					) {
						const activation = await activateMembershipFromMetadata({
							serviceSupabase,
							metadata,
							stripeSession: {
								payment_status: 'paid',
								status: 'paid',
								customer: subscription?.customer || dataObject?.customer || null,
								subscription: subscription?.id || subscriptionId,
								invoice: cleanNullableText(dataObject?.id, 255),
								payment_intent: extractStripeObjectId(dataObject?.payment_intent),
								charge: extractStripeObjectId(dataObject?.charge)
							},
							stripeAccountId,
							fetchImpl,
							retrievedSubscription: subscription,
							fromBootstrapOrReplay: true
						});
						if (!activation?.ok && activation?.matched) {
							return activation;
						}
						if (activation?.ok && activation?.superseded_loser) {
							return activation;
						}
						if (activation?.ok && !activation?.skipped) {
							billing = await loadBillingBySubscriptionId(serviceSupabase, subscriptionId);
							membership = billing
								? await loadMembershipById(serviceSupabase, billing.membership_id)
								: null;
						}
					}
				} catch (error) {
					console.error('Unable to bootstrap membership from invoice event', error);
					throw error;
				}
			}
		}

		if (!billing) return { ok: true, matched: false };
		if (!membership) return { ok: true, matched: false };

		if (!stripeAccountId) {
			return {
				ok: false,
				matched: true,
				retryable: true,
				error: 'Missing connected Stripe account for membership invoice webhook.'
			};
		}

		const donationAccount = await loadDonationAccountForGroup(serviceSupabase, membership.group_id);
		if (!donationAccount?.stripe_account_id) {
			return {
				ok: false,
				matched: true,
				retryable: true,
				error: 'Group does not have a connected Stripe account configured.'
			};
		}
		if (donationAccount.stripe_account_id !== stripeAccountId) {
			return { ok: true, matched: false };
		}

		const nextBillingAt = extractInvoiceNextBillingAt(dataObject);
		const isPaid = eventType === 'invoice.paid';
		const paymentStatus = isPaid ? 'paid' : 'failed';

		const { error: invoiceBillingUpdateError } = await serviceSupabase
			.from('group_membership_billing')
			.update({
				last_invoice_id: cleanNullableText(dataObject?.id, 255),
				last_payment_status: paymentStatus,
				next_billing_at: nextBillingAt,
				updated_at: toIsoNow()
			})
			.eq('membership_id', membership.id);
		if (invoiceBillingUpdateError) throw new Error(invoiceBillingUpdateError.message);

		const { error: invoiceMembershipUpdateError } = await serviceSupabase
			.from('group_memberships')
			.update({
				status: isPaid ? 'active' : 'past_due',
				renews_at: nextBillingAt || membership.renews_at,
				updated_at: toIsoNow()
			})
			.eq('id', membership.id);
		if (invoiceMembershipUpdateError) throw new Error(invoiceMembershipUpdateError.message);

		if (isPaid) {
			const group = await loadGroupById(serviceSupabase, membership.group_id);
			if (group) {
				const metadata = {
					membership_tier_id: membership.tier_id,
					membership_amount_cents: membership.contribution_amount_cents,
					membership_interval_unit: membership.interval_unit || 'month'
				};
				await sendMembershipPaymentSuccessNotifications({
					serviceSupabase,
					group,
					membership,
					userId: membership.user_id,
					metadata,
					fetchImpl
				});
			}
			await applyPendingTierChange({
				serviceSupabase,
				membership,
				stripeAccountId,
				invoice: dataObject
			}).catch((error) => {
				console.error('Unable to apply pending tier change after invoice payment', error);
			});
		} else {
			const group = await loadGroupById(serviceSupabase, membership.group_id);
			if (group) {
				const metadata = {
					membership_tier_id: membership.tier_id,
					membership_amount_cents: membership.contribution_amount_cents,
					membership_interval_unit: membership.interval_unit || 'month'
				};
				await sendMembershipPaymentFailureNotifications({
					serviceSupabase,
					group,
					userId: membership.user_id,
					metadata,
					reason: 'Recurring invoice payment failed',
					fetchImpl
				});
			}
		}

		return { ok: true, matched: true };
	}

	if (
		eventType === 'customer.subscription.updated' ||
		eventType === 'customer.subscription.deleted'
	) {
		const subscriptionId = cleanNullableText(dataObject?.id, 255);
		if (!subscriptionId) return { ok: true, matched: false };

		const billing = await loadBillingBySubscriptionId(serviceSupabase, subscriptionId);
		if (!billing) return { ok: true, matched: false };
		const membership = await loadMembershipById(serviceSupabase, billing.membership_id);
		if (!membership) return { ok: true, matched: false };

		if (
			!(await stripeAccountMatchesMembershipGroup(
				serviceSupabase,
				membership.group_id,
				stripeAccountId
			))
		) {
			return { ok: true, matched: false };
		}

		const subStatus = cleanText(dataObject?.status, 40);
		const isDeleted = eventType === 'customer.subscription.deleted';
		let membershipStatus = membership.status;
		if (['active', 'trialing'].includes(subStatus)) membershipStatus = 'active';
		if (subStatus === 'past_due' || subStatus === 'unpaid') membershipStatus = 'past_due';
		if (subStatus === 'paused') membershipStatus = 'paused';
		if (subStatus === 'canceled' || isDeleted) {
			membershipStatus = 'cancelled';
		}

		const renewsAt = isDeleted
			? null
			: extractCurrentPeriodEndFromSubscription(dataObject) || membership.renews_at;
		const billingPatch = isDeleted
			? {
					stripe_subscription_id: null,
					stripe_price_id: null,
					last_payment_status: subStatus || 'canceled',
					next_billing_at: null,
					updated_at: toIsoNow()
				}
			: {
					last_payment_status: subStatus || billing.last_payment_status,
					next_billing_at: renewsAt,
					stripe_price_id:
						cleanNullableText(dataObject?.items?.data?.[0]?.price?.id, 255) ||
						billing.stripe_price_id,
					updated_at: toIsoNow()
				};

		const { data: updatedBillingRows, error: billingUpdateError } = await serviceSupabase
			.from('group_membership_billing')
			.update(billingPatch)
			.eq('membership_id', membership.id)
			.eq('stripe_subscription_id', subscriptionId)
			.select('membership_id');
		if (billingUpdateError) throw new Error(billingUpdateError.message);
		if (!updatedBillingRows?.length) return { ok: true, matched: false };

		if (
			membershipStatus === 'cancelled' &&
			(await hasActiveWinnerSupersedingSubscription(
				serviceSupabase,
				membership.group_id,
				membership.user_id,
				subscriptionId
			))
		) {
			return { ok: true, matched: true };
		}

		const { data: latestBilling, error: latestBillingError } = await serviceSupabase
			.from('group_membership_billing')
			.select('stripe_subscription_id')
			.eq('membership_id', membership.id)
			.maybeSingle();
		if (latestBillingError) throw new Error(latestBillingError.message);
		const expectedStoredSubscriptionId = isDeleted ? null : subscriptionId;
		if ((latestBilling?.stripe_subscription_id ?? null) !== expectedStoredSubscriptionId) {
			return { ok: true, matched: true };
		}

		let membershipUpdateQuery = serviceSupabase
			.from('group_memberships')
			.update({
				status: membershipStatus,
				renews_at: isDeleted ? membership.renews_at : renewsAt,
				ends_at:
					membershipStatus === 'cancelled'
						? normalizeTimestamp(dataObject?.ended_at, toIsoNow())
						: membership.ends_at,
				updated_at: toIsoNow()
			})
			.eq('id', membership.id)
			.eq('status', membership.status);
		if (membership.tier_id) {
			membershipUpdateQuery = membershipUpdateQuery.eq('tier_id', membership.tier_id);
		}
		if (
			membership.contribution_amount_cents !== undefined &&
			membership.contribution_amount_cents !== null
		) {
			membershipUpdateQuery = membershipUpdateQuery.eq(
				'contribution_amount_cents',
				membership.contribution_amount_cents
			);
		}
		if (membership.updated_at) {
			membershipUpdateQuery = membershipUpdateQuery.eq('updated_at', membership.updated_at);
		}
		const { error: membershipUpdateError } = await membershipUpdateQuery;
		if (membershipUpdateError) throw new Error(membershipUpdateError.message);

		return { ok: true, matched: true };
	}

	return { ok: true, matched: false };
}
