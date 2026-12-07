import * as env from '$app/env/private';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { formatPhoneNumber, normalizeE164PhoneNumber } from '#lib/utils/phone';
import { sanitizeAccountDisplayName } from '#lib/utils/profileWorkspace';
import {
	SMS_CATEGORY_CANCEL_SPECS,
	SMS_MAX_BODY_LENGTH,
	SMS_MAX_SEGMENTS,
	SMS_STOP_FOOTER,
	buildSmsContextKey,
	classifySmsKeyword,
	formatSmsRejectionReason,
	measureSmsBudget,
	resolveSmsThreadReplyEligibility,
	resolveSmsThreadReplyKind,
	shouldApplySmsStatus,
	smsSegmentCount,
	smsProviderMessageId,
	smsProviderStatus,
	subscriptionAllowsSms,
	validateSmsBody
} from '#lib/utils/sms';

export {
	SMS_CATEGORY_CANCEL_SPECS,
	SMS_MAX_BODY_LENGTH,
	SMS_MAX_SEGMENTS,
	SMS_STOP_FOOTER,
	buildSmsContextKey,
	classifySmsKeyword,
	formatSmsRejectionReason,
	measureSmsBudget,
	resolveSmsThreadReplyEligibility,
	resolveSmsThreadReplyKind,
	shouldApplySmsStatus,
	smsSegmentCount,
	smsProviderMessageId,
	smsProviderStatus,
	subscriptionAllowsSms,
	validateSmsBody
} from '#lib/utils/sms';

export const SMS_CONSENT_VERSION = '2026-09-23';
export const SMS_CONSENT_TEXT =
	'By checking the SMS consent box or selecting “Agree & enable SMS,” I agree to receive recurring 3 Feet Please SMS messages about the categories I select. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help.';
export const SMS_DAILY_LIMIT = 12;

const MANAGER_ROLES = ['owner', 'admin'];
function cleanText(value, maxLength = 2000) {
	if (value === null || value === undefined) return '';
	return String(value).split('\u0000').join('').trim().slice(0, maxLength);
}

function asId(value) {
	const result = cleanText(value, 100);
	return result || null;
}

function asArray(value) {
	return Array.isArray(value) ? value : [];
}

function uniqueIds(values) {
	return Array.from(new Set(asArray(values).map(asId).filter(Boolean)));
}

const SMS_QUERY_CHUNK_SIZE = 200;

/**
 * Splits an array into bounded chunks so PostgREST `.in(...)` queries never
 * exceed URL length limits (HTTP 414).
 * @template T
 * @param {T[]} items
 * @param {number} [chunkSize]
 * @returns {T[][]}
 */
function chunkArray(items, chunkSize = SMS_QUERY_CHUNK_SIZE) {
	/** @type {T[][]} */
	const chunks = [];
	for (let index = 0; index < items.length; index += chunkSize) {
		chunks.push(items.slice(index, index + chunkSize));
	}
	return chunks;
}

function normalizeSpaceUrl(value) {
	const raw = cleanText(value, 300).replace(/\/+$/, '');
	if (!raw) return '';
	return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

export function getSignalWireConfig() {
	const spaceUrl = normalizeSpaceUrl(env.SIGNALWIRE_SPACE_URL || env.SIGNALWIRE_SPACE);
	const projectId = cleanText(env.SIGNALWIRE_PROJECT_ID || env.SIGNALWIRE_PROJECT, 200);
	const apiToken = cleanText(
		env.SIGNALWIRE_API_TOKEN || env.SIGNALWIRE_API_KEY || env.SIGNALWIRE_TOKEN,
		500
	);
	const fromNumber = normalizeE164PhoneNumber(
		env.SIGNALWIRE_FROM_NUMBER || env.SIGNALWIRE_PHONE_NUMBER || ''
	);
	return {
		spaceUrl,
		projectId,
		apiToken,
		fromNumber,
		configured: Boolean(spaceUrl && projectId && apiToken && fromNumber)
	};
}

export function normalizeSmsPhone(value) {
	return normalizeE164PhoneNumber(value);
}

function contextPayload(context = {}) {
	return {
		activity_event_id: asId(context.activityEventId),
		activity_occurrence_id: asId(context.activityOccurrenceId),
		volunteer_event_id: asId(context.volunteerEventId),
		volunteer_signup_id: asId(context.volunteerSignupId),
		bike_valet_reference: cleanText(context.bikeValetReference, 120) || null,
		subject: cleanText(context.subject, 200) || '3FP SMS conversation',
		context_key: buildSmsContextKey(context)
	};
}

export function getSmsServiceClient() {
	return createServiceSupabaseClient();
}

async function getGlobalSmsAdminIds(supabase) {
	const { data, error } = await supabase
		.from('profiles')
		.select('user_id')
		.eq('admin', true)
		.limit(100);
	if (error) throw error;
	return uniqueIds(asArray(data).map((row) => row.user_id));
}

export async function getSmsManagerIds(supabase, context = {}) {
	const managerIds = new Set(await getGlobalSmsAdminIds(supabase));
	const activityEventId = asId(context.activityEventId);
	const volunteerEventId = asId(context.volunteerEventId);

	if (activityEventId) {
		const { data: activity, error: activityError } = await supabase
			.from('activity_events')
			.select('host_user_id,host_group_id')
			.eq('id', activityEventId)
			.maybeSingle();
		if (activityError) throw activityError;
		if (activity?.host_user_id) managerIds.add(String(activity.host_user_id));

		const { data: hosts, error: hostsError } = await supabase
			.from('activity_hosts')
			.select('user_id')
			.eq('activity_event_id', activityEventId);
		if (hostsError) throw hostsError;
		for (const host of asArray(hosts)) if (host.user_id) managerIds.add(String(host.user_id));

		if (activity?.host_group_id) {
			const { data: members, error: membersError } = await supabase
				.from('group_members')
				.select('user_id')
				.eq('group_id', activity.host_group_id)
				.in('role', MANAGER_ROLES);
			if (membersError) throw membersError;
			for (const member of asArray(members))
				if (member.user_id) managerIds.add(String(member.user_id));
		}
	}

	if (volunteerEventId) {
		const { data: event, error: eventError } = await supabase
			.from('volunteer_events')
			.select('host_user_id,host_group_id')
			.eq('id', volunteerEventId)
			.maybeSingle();
		if (eventError) throw eventError;
		if (event?.host_user_id) managerIds.add(String(event.host_user_id));

		const { data: hosts, error: hostsError } = await supabase
			.from('volunteer_event_hosts')
			.select('user_id')
			.eq('event_id', volunteerEventId);
		if (hostsError) throw hostsError;
		for (const host of asArray(hosts)) if (host.user_id) managerIds.add(String(host.user_id));

		if (event?.host_group_id) {
			const { data: members, error: membersError } = await supabase
				.from('group_members')
				.select('user_id')
				.eq('group_id', event.host_group_id)
				.in('role', MANAGER_ROLES);
			if (membersError) throw membersError;
			for (const member of asArray(members))
				if (member.user_id) managerIds.add(String(member.user_id));
		}
	}

	for (const id of uniqueIds(context.managerUserIds)) managerIds.add(id);
	return Array.from(managerIds);
}

/**
 * @param {any} supabase
 * @param {{ userId?: string | null, phoneE164?: string | null }} [options]
 */
async function loadSubscription(supabase, { userId, phoneE164 } = {}) {
	let query = supabase.from('sms_subscriptions').select('*');
	if (userId) query = query.eq('user_id', userId);
	if (phoneE164)
		query = query.eq('phone_e164', phoneE164).order('updated_at', { ascending: false });
	if (!userId && !phoneE164) return null;
	const { data, error } = await query.limit(1).maybeSingle();
	if (error) throw error;
	return data ?? null;
}

export async function cancelSmsOutboxForPhone(
	supabase,
	phoneE164,
	reason = 'SMS subscription inactive.'
) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	if (!normalizedPhone) return 0;
	const result = await supabase
		.from('sms_outbox')
		.update({
			status: 'cancelled',
			locked_at: null,
			last_error: cleanText(reason, 500),
			updated_at: new Date().toISOString()
		})
		.eq('phone_e164', normalizedPhone)
		.in('status', ['queued', 'sending'])
		.select('id');
	if (result.error) throw result.error;
	return asArray(result.data).length;
}

export async function cancelQueuedSmsOutboxForKind(
	supabase,
	phoneE164,
	kind,
	reason = 'SMS category disabled.'
) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	const normalizedKind = cleanText(kind, 80);
	if (!normalizedPhone || !normalizedKind) return 0;
	const result = await supabase
		.from('sms_outbox')
		.update({
			status: 'cancelled',
			locked_at: null,
			last_error: cleanText(reason, 500),
			updated_at: new Date().toISOString()
		})
		.eq('phone_e164', normalizedPhone)
		.eq('kind', normalizedKind)
		.eq('status', 'queued')
		.select('id');
	if (result.error) throw result.error;
	return asArray(result.data).length;
}

export async function cancelSmsVerificationOutboxForPhone(
	supabase,
	phoneE164,
	reason = 'SMS phone verification is no longer required.'
) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	if (!normalizedPhone) return 0;
	const result = await supabase
		.from('sms_outbox')
		.update({
			status: 'cancelled',
			locked_at: null,
			last_error: cleanText(reason, 500),
			updated_at: new Date().toISOString()
		})
		.eq('phone_e164', normalizedPhone)
		.in('status', ['queued', 'sending'])
		.contains('metadata', { purpose: 'sms_verification' })
		.select('id');
	if (result.error) throw result.error;
	return asArray(result.data).length;
}

export async function closeSmsThreadsForPhone(supabase, userId, phoneE164) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	const id = asId(userId);
	if (!normalizedPhone || !id) return 0;
	const result = await supabase
		.from('sms_threads')
		.update({
			status: 'closed',
			updated_at: new Date().toISOString()
		})
		.eq('user_id', id)
		.eq('phone_e164', normalizedPhone)
		.eq('status', 'open')
		.select('id');
	if (result.error) throw result.error;
	return asArray(result.data).length;
}

export async function closeAllOpenSmsThreadsForPhone(supabase, phoneE164) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	if (!normalizedPhone) return 0;
	const result = await supabase
		.from('sms_threads')
		.update({
			status: 'closed',
			updated_at: new Date().toISOString()
		})
		.eq('phone_e164', normalizedPhone)
		.eq('status', 'open')
		.select('id');
	if (result.error) throw result.error;
	return asArray(result.data).length;
}

/**
 * @param {any} supabase
 * @param {{ userId?: string | null, phoneE164?: string | null, context?: Record<string, any>, managerUserIds?: Array<string | null> }} options
 */
async function ensureSmsThread(supabase, { userId, phoneE164, context = {}, managerUserIds = [] }) {
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	if (!normalizedPhone) throw new Error('A valid SMS phone number is required.');
	const payload = contextPayload(context);
	let { data: thread, error } = await supabase
		.from('sms_threads')
		.select('*')
		.eq('phone_e164', normalizedPhone)
		.eq('context_key', payload.context_key)
		.eq('status', 'open')
		.maybeSingle();
	if (error) throw error;

	if (!thread) {
		const result = await supabase
			.from('sms_threads')
			.insert({
				...payload,
				phone_e164: normalizedPhone,
				user_id: asId(userId),
				last_message_at: new Date().toISOString()
			})
			.select('*')
			.single();
		if (result.error?.code === '23505') {
			const existing = await supabase
				.from('sms_threads')
				.select('*')
				.eq('phone_e164', normalizedPhone)
				.eq('context_key', payload.context_key)
				.eq('status', 'open')
				.single();
			if (existing.error) throw existing.error;
			thread = existing.data;
		} else {
			if (result.error) throw result.error;
			thread = result.data;
		}
	} else if (!thread.user_id && userId) {
		const result = await supabase
			.from('sms_threads')
			.update({ user_id: asId(userId), updated_at: new Date().toISOString() })
			.eq('id', thread.id)
			.select('*')
			.single();
		if (result.error) throw result.error;
		thread = result.data;
	}

	const ids = uniqueIds(managerUserIds);
	if (ids.length) {
		const members = ids.map((managerId) => ({ thread_id: thread.id, user_id: managerId }));
		const result = await supabase
			.from('sms_thread_members')
			.upsert(members, { onConflict: 'thread_id,user_id', ignoreDuplicates: true });
		if (result.error) throw result.error;
	}
	return thread;
}

/**
 * @param {{
 *   supabase?: any,
 *   userId?: string | null,
 *   phoneE164?: string | null,
 *   kind?: string,
 *   body?: string,
 *   dedupeKey?: string,
 *   context?: Record<string, any>,
 *   managerUserIds?: Array<string | null>,
 *   createdByUserId?: string | null,
 *   metadata?: Record<string, any>,
 *   requireSubscription?: boolean
 * }} [options]
 */
export async function enqueueSms({
	supabase = getSmsServiceClient(),
	userId = null,
	phoneE164,
	kind = 'system',
	body,
	dedupeKey,
	context = {},
	managerUserIds = [],
	createdByUserId = null,
	metadata = {},
	requireSubscription = true
} = {}) {
	if (!supabase) throw new Error('SMS service client is unavailable.');
	const normalizedPhone = normalizeSmsPhone(phoneE164);
	if (!normalizedPhone) return { queued: false, reason: 'invalid_phone' };

	const subscription = await loadSubscription(supabase, {
		userId: asId(userId),
		phoneE164: normalizedPhone
	});
	if (requireSubscription) {
		if (!subscription || subscription.status !== 'active') {
			return { queued: false, reason: 'not_subscribed' };
		}
		if (!subscriptionAllowsSms(subscription, { kind, phoneE164: normalizedPhone })) {
			return { queued: false, reason: 'category_disabled' };
		}
	}

	const { body: safeBody, segments } = validateSmsBody(body, {
		appendStopFooter: ['ride_reminder', 'volunteer_reminder', 'admin', 'bike_valet'].includes(kind)
	});
	if (!cleanText(dedupeKey, 240)) throw new Error('SMS dedupe key is required.');

	const resolvedManagers = managerUserIds.length
		? uniqueIds(managerUserIds)
		: await getSmsManagerIds(supabase, context);
	const thread = await ensureSmsThread(supabase, {
		userId: asId(userId) || subscription?.user_id || null,
		phoneE164: normalizedPhone,
		context,
		managerUserIds: resolvedManagers
	});

	const insert = await supabase
		.rpc('enqueue_sms_outbox', {
			p_subscription_id: subscription?.id ?? null,
			p_thread_id: thread.id,
			p_user_id: asId(userId) || subscription?.user_id || null,
			p_phone_e164: normalizedPhone,
			p_kind: kind,
			p_body: safeBody,
			p_dedupe_key: cleanText(dedupeKey, 240),
			p_created_by_user_id: asId(createdByUserId),
			p_metadata: { ...metadata, segments }
		})
		.single();

	if (insert.error) {
		if (insert.error.message?.includes('sms_daily_limit')) {
			return { queued: false, reason: 'daily_limit' };
		}
		if (insert.error.code === '23505') {
			const existing = await supabase
				.from('sms_outbox')
				.select('*')
				.eq('dedupe_key', cleanText(dedupeKey, 240))
				.maybeSingle();
			if (!existing.error && existing.data?.status === 'failed' && kind === 'opt_in') {
				const retry = await supabase
					.from('sms_outbox')
					.update({
						status: 'queued',
						scheduled_at: new Date().toISOString(),
						attempts: 0,
						locked_at: null,
						sent_at: null,
						provider_message_id: null,
						provider_status: null,
						last_error: null,
						updated_at: new Date().toISOString()
					})
					.eq('id', existing.data.id)
					.eq('status', 'failed')
					.select('*')
					.maybeSingle();
				if (retry.error) throw retry.error;
				if (retry.data) return { queued: true, retry: true, outbox: retry.data, thread };
			}
			if (!existing.error && existing.data)
				return { queued: false, duplicate: true, outbox: existing.data, thread };
		}
		throw insert.error;
	}
	return { queued: true, outbox: insert.data, thread };
}

export async function sendSignalWireMessage({ to, body }) {
	const config = getSignalWireConfig();
	if (!config.configured) {
		throw new Error(
			'SignalWire is not configured. Set SIGNALWIRE_SPACE_URL, SIGNALWIRE_PROJECT_ID, SIGNALWIRE_API_TOKEN, and SIGNALWIRE_FROM_NUMBER.'
		);
	}
	const destination = normalizeSmsPhone(to);
	const validated = validateSmsBody(body);
	if (!destination) throw new Error('SignalWire destination is not a valid E.164 number.');

	const callbackUrl = `${getConfiguredPublicOrigin()}/api/webhooks/signalwire/status`;
	const auth = Buffer.from(`${config.projectId}:${config.apiToken}`).toString('base64');
	const response = await fetch(`${config.spaceUrl}/api/messaging/messages`, {
		method: 'POST',
		headers: {
			Authorization: `Basic ${auth}`,
			'Content-Type': 'application/json',
			Accept: 'application/json'
		},
		body: JSON.stringify({
			from: config.fromNumber,
			to: destination,
			body: validated.body,
			status_callback_url: callbackUrl
		})
	});
	const raw = await response.text().catch(() => '');
	let payload = {};
	try {
		payload = raw ? JSON.parse(raw) : {};
	} catch {
		payload = { raw };
	}
	if (!response.ok) {
		/** @type {Error & { status?: number, providerPayload?: any }} */
		const error = new Error(
			payload?.message || payload?.error_message || 'SignalWire rejected the SMS.'
		);
		error.status = response.status;
		error.providerPayload = payload;
		throw error;
	}
	return {
		providerMessageId: cleanText(payload?.id || payload?.sid || payload?.message_id, 240) || null,
		providerStatus: cleanText(payload?.status || 'queued', 80),
		payload
	};
}

/**
 * @param {any} supabase
 * @param {{
 *   threadId: any,
 *   direction: string,
 *   kind?: string,
 *   fromPhone?: string | null,
 *   toPhone?: string | null,
 *   body: string,
 *   providerMessageId?: string | null,
 *   providerStatus?: string | null,
 *   mediaCount?: number,
 *   segments?: number,
 *   metadata?: Record<string, any>,
 *   sentAt?: string | null,
 *   validateOutbound?: boolean
 * }} options
 */
export async function recordSmsMessage(
	supabase,
	{
		threadId,
		direction,
		kind = 'system',
		fromPhone,
		toPhone,
		body,
		providerMessageId = null,
		providerStatus = null,
		mediaCount = 0,
		segments = 1,
		metadata = {},
		sentAt = null,
		validateOutbound = direction !== 'inbound'
	}
) {
	const safeBody = validateOutbound
		? validateSmsBody(body).body
		: cleanText(body, SMS_MAX_BODY_LENGTH) || '[Empty message]';
	const result = await supabase
		.from('sms_messages')
		.insert({
			thread_id: threadId,
			direction,
			kind,
			from_phone: fromPhone ? normalizeSmsPhone(fromPhone) : null,
			to_phone: toPhone ? normalizeSmsPhone(toPhone) : null,
			body: safeBody,
			provider_message_id: cleanText(providerMessageId, 240) || null,
			provider_status: cleanText(providerStatus, 80) || null,
			media_count: Math.max(0, Number(mediaCount) || 0),
			segments: Math.max(1, Number(segments) || 1),
			metadata,
			sent_at: sentAt
		})
		.select('*')
		.single();
	if (result.error?.code === '23505' && providerMessageId) {
		const existing = await supabase
			.from('sms_messages')
			.select('*')
			.eq('provider_message_id', cleanText(providerMessageId, 240))
			.single();
		if (existing.error) throw existing.error;
		return existing.data;
	}
	if (result.error) throw result.error;
	await supabase
		.from('sms_threads')
		.update({ last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() })
		.eq('id', threadId);
	return result.data;
}

function xmlEscape(value) {
	return String(value ?? '')
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;');
}

export function twimlMessage(body) {
	return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xmlEscape(body)}</Message></Response>`;
}

export function twimlEmpty() {
	return '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
}

async function loadInboundThread(supabase, phoneE164) {
	const { data, error } = await supabase
		.from('sms_threads')
		.select('*')
		.eq('phone_e164', phoneE164)
		.eq('status', 'open')
		.order('last_message_at', { ascending: false })
		.limit(1)
		.maybeSingle();
	if (error) throw error;
	return data ?? null;
}

async function resolveInboundContext(supabase, userId) {
	if (!userId) return { subject: 'General 3FP SMS conversation' };
	const now = Date.now();

	const { data: rsvps, error: rsvpError } = await supabase
		.from('activity_rsvps')
		.select('id,activity_event_id,activity_occurrence_id,updated_at')
		.eq('user_id', userId)
		.eq('status', 'going')
		.order('updated_at', { ascending: false })
		.limit(25);
	if (rsvpError) throw rsvpError;
	for (const rsvp of asArray(rsvps)) {
		const [activityResult, occurrenceResult] = await Promise.all([
			supabase
				.from('activity_events')
				.select('id,title,status')
				.eq('id', rsvp.activity_event_id)
				.maybeSingle(),
			supabase
				.from('activity_occurrences')
				.select('id,starts_at,status,title_override')
				.eq('id', rsvp.activity_occurrence_id)
				.maybeSingle()
		]);
		if (activityResult.error) throw activityResult.error;
		if (occurrenceResult.error) throw occurrenceResult.error;
		if (
			activityResult.data?.status === 'published' &&
			occurrenceResult.data?.status === 'scheduled' &&
			Date.parse(occurrenceResult.data.starts_at || '') > now
		) {
			return {
				activityEventId: activityResult.data.id,
				activityOccurrenceId: occurrenceResult.data.id,
				subject: `Ride: ${cleanText(occurrenceResult.data.title_override || activityResult.data.title, 120)}`
			};
		}
	}

	const { data: signups, error: signupError } = await supabase
		.from('volunteer_signups')
		.select('id,event_id')
		.eq('volunteer_user_id', userId)
		.limit(50);
	if (signupError) throw signupError;
	const signupIds = asArray(signups)
		.map((signup) => signup.id)
		.filter(Boolean);
	if (!signupIds.length) return { subject: 'General 3FP SMS conversation' };

	const { data: assignments, error: assignmentError } = await supabase
		.from('volunteer_signup_shifts')
		.select('id,signup_id,shift_id')
		.in('signup_id', signupIds)
		.in('status', ['registered', 'pending', 'approved', 'confirmed', 'checked_in'])
		.limit(50);
	if (assignmentError) throw assignmentError;
	for (const assignment of asArray(assignments)) {
		const { data: shift, error: shiftError } = await supabase
			.from('volunteer_opportunity_shifts')
			.select('id,starts_at,opportunity_id')
			.eq('id', assignment.shift_id)
			.maybeSingle();
		if (shiftError) throw shiftError;
		if (!shift || Date.parse(shift.starts_at || '') <= now) continue;
		const { data: opportunity, error: opportunityError } = await supabase
			.from('volunteer_opportunities')
			.select('id,title,event_id')
			.eq('id', shift.opportunity_id)
			.maybeSingle();
		if (opportunityError) throw opportunityError;
		const { data: volunteerEvent, error: eventError } = await supabase
			.from('volunteer_events')
			.select('id,title,status')
			.eq('id', opportunity?.event_id)
			.maybeSingle();
		if (eventError) throw eventError;
		if (volunteerEvent?.status === 'published') {
			return {
				volunteerEventId: volunteerEvent.id,
				volunteerSignupId: assignment.signup_id,
				subject: `Volunteer: ${cleanText(volunteerEvent.title, 120)}`
			};
		}
	}

	return { subject: 'General 3FP SMS conversation' };
}

/**
 * @param {{ supabase?: any, payload?: Record<string, any> }} [options]
 */
export async function handleSignalWireInbound({
	supabase = getSmsServiceClient(),
	payload = {}
} = {}) {
	if (!supabase) throw new Error('SMS service client is unavailable.');
	const fromPhone = normalizeSmsPhone(payload.From || payload.from || payload.source);
	const toPhone = normalizeSmsPhone(payload.To || payload.to || payload.destination);
	const body = cleanText(payload.Body || payload.body, SMS_MAX_BODY_LENGTH);
	const mediaCount = Math.max(
		0,
		Number(payload.NumMedia || payload.num_media || payload.media_count || 0) || 0
	);
	if (!fromPhone)
		return {
			responseBody: twimlMessage('3FP: We could not identify your phone number.'),
			ignored: true
		};

	const subscription = await loadSubscription(supabase, { phoneE164: fromPhone });
	let thread = await loadInboundThread(supabase, fromPhone);
	if (!thread || thread.context_key === 'general') {
		const resolvedUserId = subscription?.user_id || thread?.user_id || null;
		const context = await resolveInboundContext(supabase, resolvedUserId);
		if (!thread || buildSmsContextKey(context) !== 'general') {
			const managerUserIds = await getSmsManagerIds(supabase, context);
			thread = await ensureSmsThread(supabase, {
				userId: resolvedUserId,
				phoneE164: fromPhone,
				context,
				managerUserIds
			});
		} else if (!thread.user_id && resolvedUserId) {
			const updated = await supabase
				.from('sms_threads')
				.update({ user_id: asId(resolvedUserId), updated_at: new Date().toISOString() })
				.eq('id', thread.id)
				.select('*')
				.single();
			if (updated.error) throw updated.error;
			thread = updated.data;
		}
	}

	const keyword = classifySmsKeyword(body);
	const managerReplyAllowed = Boolean(
		subscription?.status === 'active' &&
		(thread.bike_valet_reference
			? subscription.bike_valet_messages === true
			: subscription.admin_messages === true)
	);
	let reply = '';
	let kind = 'system';
	if (keyword === 'stop') {
		kind = 'opt_out';
		reply =
			'3FP: You are unsubscribed and will receive no further messages. Reply START to rejoin.';
		const { data: subscriptions, error } = await supabase
			.from('sms_subscriptions')
			.select('*')
			.eq('phone_e164', fromPhone)
			.neq('status', 'blocked');
		if (error) throw error;
		for (const row of asArray(subscriptions)) {
			await supabase
				.from('sms_subscriptions')
				.update({
					status: 'unsubscribed',
					opted_out_at: new Date().toISOString(),
					updated_at: new Date().toISOString()
				})
				.eq('id', row.id);
			await supabase.from('sms_consent_events').insert({
				subscription_id: row.id,
				user_id: row.user_id,
				phone_e164: fromPhone,
				event_type: 'stop',
				status: 'unsubscribed',
				consent_version: row.consent_version,
				consent_text: row.consent_text,
				source: 'signalwire-inbound'
			});
		}
		await cancelSmsOutboxForPhone(supabase, fromPhone, 'Cancelled after STOP request.');
		await closeAllOpenSmsThreadsForPhone(supabase, fromPhone);
		if (thread?.status === 'open') {
			thread = { ...thread, status: 'closed' };
		}
	} else if (mediaCount > 0) {
		reply =
			'3FP: Text messages only are supported. Please use 3fp.org for photos or files. Reply STOP to opt out.';
	} else if (keyword === 'help') {
		kind = 'help';
		reply =
			'3FP help: Visit https://3fp.org/privacy or email hi@3fp.org. Msg & data rates may apply. Reply STOP to opt out.';
	} else if (keyword === 'start') {
		kind = 'opt_in';
		if (
			subscription &&
			subscription.status !== 'blocked' &&
			(subscription.ride_reminders ||
				subscription.volunteer_reminders ||
				subscription.admin_messages ||
				subscription.bike_valet_messages)
		) {
			await supabase
				.from('sms_subscriptions')
				.update({
					status: 'active',
					opted_in_at: new Date().toISOString(),
					opted_out_at: null,
					updated_at: new Date().toISOString()
				})
				.eq('id', subscription.id);
			await supabase.from('sms_consent_events').insert({
				subscription_id: subscription.id,
				user_id: subscription.user_id,
				phone_e164: fromPhone,
				event_type: 'start',
				status: 'active',
				consent_version: subscription.consent_version,
				consent_text: subscription.consent_text,
				source: 'signalwire-inbound'
			});
			reply =
				'3FP: You are re-subscribed to your selected updates. Msg frequency varies. Reply STOP to opt out.';
		} else {
			reply =
				'3FP: To subscribe, sign in at https://3fp.org/profile#sms and choose your SMS updates.';
		}
	} else if (!subscription || subscription.status !== 'active') {
		reply =
			'3FP: This number is not subscribed. Sign in at https://3fp.org/profile#sms to opt in. Reply HELP for help.';
	} else if (!managerReplyAllowed) {
		reply =
			'3FP: Message received, but admin SMS replies are not enabled. Sign in at https://3fp.org/profile#sms to enable admin messages. Reply STOP to opt out.';
	} else {
		reply =
			'3FP: Message received. A ride or volunteer admin will reply here. Reply STOP to opt out.';
	}

	if (subscription?.id) {
		await supabase
			.from('sms_subscriptions')
			.update({ last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() })
			.eq('id', subscription.id);
	}
	await recordSmsMessage(supabase, {
		threadId: thread.id,
		direction: 'inbound',
		kind:
			keyword === 'stop'
				? 'opt_out'
				: keyword === 'help'
					? 'help'
					: keyword === 'start'
						? 'opt_in'
						: 'system',
		fromPhone,
		toPhone,
		body: mediaCount > 0 ? '[Multimedia message blocked]' : body || '[Empty message]',
		providerMessageId:
			cleanText(
				payload.MessageSid || payload.message_sid || payload.id || payload.message_id,
				240
			) || null,
		providerStatus: 'received',
		mediaCount,
		metadata: {
			provider: 'signalwire',
			payload: { MessageSid: payload.MessageSid || payload.message_sid || null }
		},
		validateOutbound: false
	});

	let autoReplySuppressed = false;
	if (reply) {
		const complianceReply = keyword !== null && ['stop', 'help', 'start'].includes(keyword);
		if (!complianceReply) {
			const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
			const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
			const [recentReplies, dailyReplies] = await Promise.all([
				supabase
					.from('sms_messages')
					.select('id', { count: 'exact', head: true })
					.eq('thread_id', thread.id)
					.eq('direction', 'outbound')
					.eq('provider_status', 'auto_reply')
					.gte('created_at', hourAgo),
				supabase
					.from('sms_messages')
					.select('id', { count: 'exact', head: true })
					.eq('thread_id', thread.id)
					.eq('direction', 'outbound')
					.eq('provider_status', 'auto_reply')
					.gte('created_at', dayAgo)
			]);
			if (recentReplies.error) throw recentReplies.error;
			if (dailyReplies.error) throw dailyReplies.error;
			if ((recentReplies.count ?? 0) >= 5 || (dailyReplies.count ?? 0) >= SMS_DAILY_LIMIT) {
				autoReplySuppressed = true;
				reply = '';
			}
		}
		if (reply) {
			await recordSmsMessage(supabase, {
				threadId: thread.id,
				direction: 'outbound',
				kind,
				fromPhone: toPhone,
				toPhone: fromPhone,
				body: reply,
				providerStatus: 'auto_reply',
				metadata: { provider: 'signalwire', autoReply: true }
			});
		}
	}

	return {
		responseBody: reply ? twimlMessage(reply) : twimlEmpty(),
		thread,
		subscription,
		keyword,
		body,
		fromPhone,
		toPhone,
		managerReplyAllowed,
		autoReplySuppressed
	};
}

/**
 * @param {Record<string, any> | null | undefined} thread
 * @returns {'Rider' | 'Volunteer' | 'Valet guest' | 'Member'}
 */
export function resolveSmsParticipantRole(thread) {
	if (thread?.activity_event_id) return 'Rider';
	if (thread?.volunteer_event_id) return 'Volunteer';
	if (thread?.bike_valet_reference) return 'Valet guest';
	return 'Member';
}

/**
 * @param {string | null | undefined} value
 * @returns {string}
 */
function formatThreadTimestamp(value) {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	return new Intl.DateTimeFormat('en-US', {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit'
	}).format(date);
}

/**
 * Normalizes an `sms_outbox` record into a synthetic thread message item so
 * queued, sending, and failed replies render chronologically alongside `sms_messages`.
 * @param {Record<string, any> | null | undefined} outboxRow
 * @param {string | null} [fallbackThreadId]
 */
export function normalizeSmsOutboxThreadMessage(outboxRow, fallbackThreadId = null) {
	if (!outboxRow || typeof outboxRow !== 'object') return null;
	const outboxId = asId(outboxRow.id);
	const threadId = asId(outboxRow.thread_id) || asId(fallbackThreadId);
	const status = cleanText(outboxRow.status, 40).toLowerCase() || 'queued';
	const providerStatus = cleanText(outboxRow.provider_status, 40).toLowerCase() || status;
	const createdAt = outboxRow.created_at || new Date().toISOString();
	return {
		id: outboxId ? `outbox:${outboxId}` : `outbox:${crypto.randomUUID()}`,
		outbox_id: outboxId,
		thread_id: threadId,
		direction: 'outbound',
		kind: cleanText(outboxRow.kind, 40) || 'admin',
		from_phone: null,
		to_phone: normalizeSmsPhone(outboxRow.phone_e164) || null,
		body: String(outboxRow.body ?? ''),
		status,
		provider_message_id: cleanText(outboxRow.provider_message_id, 240) || null,
		provider_status:
			status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : providerStatus,
		last_error: cleanText(outboxRow.last_error, 500) || null,
		created_at: createdAt,
		sent_at: outboxRow.sent_at || null,
		updated_at: outboxRow.updated_at || createdAt,
		formatted_timestamp: formatThreadTimestamp(outboxRow.sent_at || createdAt),
		from_outbox: true,
		metadata: outboxRow.metadata && typeof outboxRow.metadata === 'object' ? outboxRow.metadata : {}
	};
}

/**
 * @param {any} supabase
 * @param {string | null | undefined} userId
 * @param {{ managementOnly?: boolean, managementClient?: any }} [options]
 */
export async function loadSmsThreadsForUser(
	supabase,
	userId,
	{ managementOnly = false, managementClient = null } = {}
) {
	const id = asId(userId);
	if (!id) return [];
	// The authenticated client's RLS policy evaluates current ride/volunteer
	// management permissions. Avoid narrowing by stale membership snapshots.
	const query = supabase
		.from('sms_threads')
		.select('*')
		.order('last_message_at', { ascending: false })
		.limit(100);
	const { data: threads, error } = await query;
	if (error) throw error;
	let rows = asArray(threads);
	if (!rows.length) return [];

	const serviceClient = managementClient || (managementOnly ? null : getSmsServiceClient());
	if (managementOnly && !serviceClient) {
		throw new Error('SMS management client is unavailable.');
	}

	/** @type {Set<string>} */
	const manageableThreadIds = new Set();
	if (serviceClient) {
		const access = await Promise.all(
			rows.map((thread) => canManageSmsThread(serviceClient, id, thread.id))
		);
		rows.forEach((thread, index) => {
			if (access[index]) manageableThreadIds.add(thread.id);
		});
		if (managementOnly) {
			rows = rows.filter((thread) => manageableThreadIds.has(thread.id));
		}
	}
	if (!rows.length) return [];

	const threadIds = rows.map((row) => row.id);
	const authorizedIds = rows.filter((row) => manageableThreadIds.has(row.id)).map((row) => row.id);

	const { data: messages, error: messagesError } = await supabase
		.from('sms_messages')
		.select('*')
		.in('thread_id', threadIds)
		.order('created_at', { ascending: true });
	if (messagesError) throw messagesError;

	/** @type {Array<Record<string, any>>} */
	let outboxRows = [];
	/** @type {Map<string, Record<string, any>>} */
	const profilesByUserId = new Map();
	/** @type {Map<string, Record<string, any>>} */
	const volunteerSignupsById = new Map();
	/** @type {Map<string, Record<string, any>>} */
	const activityEventsById = new Map();
	/** @type {Map<string, Record<string, any>>} */
	const volunteerEventsById = new Map();
	/** @type {Map<string, Array<Record<string, any>>>} */
	const subscriptionsByPhone = new Map();

	if (serviceClient && authorizedIds.length > 0) {
		const authorizedRows = rows.filter((row) => manageableThreadIds.has(row.id));
		const userIds = uniqueIds(authorizedRows.map((row) => row.user_id));
		const signupIds = uniqueIds(authorizedRows.map((row) => row.volunteer_signup_id));
		const activityIds = uniqueIds(authorizedRows.map((row) => row.activity_event_id));
		const volunteerEventIds = uniqueIds(authorizedRows.map((row) => row.volunteer_event_id));
		const phoneKeys = Array.from(
			new Set(authorizedRows.map((row) => normalizeSmsPhone(row.phone_e164)).filter(Boolean))
		);

		const loadSubscriptionsChunked = async () => {
			/** @type {Array<Record<string, any>>} */
			const allSubscriptions = [];
			for (const phoneChunk of chunkArray(phoneKeys, SMS_QUERY_CHUNK_SIZE)) {
				const { data: subChunk, error: subError } = await serviceClient
					.from('sms_subscriptions')
					.select(
						'id,user_id,phone_e164,status,ride_reminders,volunteer_reminders,admin_messages,bike_valet_messages,updated_at'
					)
					.in('phone_e164', phoneChunk)
					.order('updated_at', { ascending: false });
				if (subError) throw subError;
				allSubscriptions.push(...asArray(subChunk));
			}
			return allSubscriptions;
		};

		const [
			outboxResult,
			profilesResult,
			signupsResult,
			activitiesResult,
			volunteerEventsResult,
			subscriptionRows
		] = await Promise.all([
			serviceClient
				.from('sms_outbox')
				.select('*')
				.in('thread_id', authorizedIds)
				.in('status', ['queued', 'sending', 'failed', 'sent', 'cancelled'])
				.order('created_at', { ascending: true }),
			userIds.length
				? serviceClient.from('profiles').select('user_id,full_name,email').in('user_id', userIds)
				: Promise.resolve({ data: [], error: null }),
			signupIds.length
				? serviceClient
						.from('volunteer_signups')
						.select('id,volunteer_name,volunteer_email')
						.in('id', signupIds)
				: Promise.resolve({ data: [], error: null }),
			activityIds.length
				? serviceClient
						.from('activity_events')
						.select('id,title,slug,timezone')
						.in('id', activityIds)
				: Promise.resolve({ data: [], error: null }),
			volunteerEventIds.length
				? serviceClient
						.from('volunteer_events')
						.select('id,title,slug,timezone')
						.in('id', volunteerEventIds)
				: Promise.resolve({ data: [], error: null }),
			phoneKeys.length ? loadSubscriptionsChunked() : Promise.resolve([])
		]);

		if (outboxResult.error) throw outboxResult.error;
		if (profilesResult.error) throw profilesResult.error;
		if (signupsResult.error) throw signupsResult.error;
		if (activitiesResult.error) throw activitiesResult.error;
		if (volunteerEventsResult.error) throw volunteerEventsResult.error;

		outboxRows = asArray(outboxResult.data);
		for (const profile of asArray(profilesResult.data)) {
			if (profile?.user_id) profilesByUserId.set(profile.user_id, profile);
		}
		for (const signup of asArray(signupsResult.data)) {
			if (signup?.id) volunteerSignupsById.set(signup.id, signup);
		}
		for (const activity of asArray(activitiesResult.data)) {
			if (activity?.id) activityEventsById.set(activity.id, activity);
		}
		for (const event of asArray(volunteerEventsResult.data)) {
			if (event?.id) volunteerEventsById.set(event.id, event);
		}
		for (const subscription of asArray(subscriptionRows)) {
			const normalizedSubPhone = normalizeSmsPhone(subscription?.phone_e164);
			if (!normalizedSubPhone) continue;
			if (!subscriptionsByPhone.has(normalizedSubPhone)) {
				subscriptionsByPhone.set(normalizedSubPhone, []);
			}
			subscriptionsByPhone.get(normalizedSubPhone)?.push(subscription);
		}
	}

	/** @type {Map<string, Array<Record<string, any>>>} */
	const messagesByThread = new Map();
	for (const message of asArray(messages)) {
		if (!messagesByThread.has(message.thread_id)) messagesByThread.set(message.thread_id, []);
		messagesByThread.get(message.thread_id)?.push(message);
	}

	/** @type {Map<string, Array<Record<string, any>>>} */
	const outboxByThread = new Map();
	for (const item of outboxRows) {
		if (!item?.thread_id) continue;
		if (!outboxByThread.has(item.thread_id)) outboxByThread.set(item.thread_id, []);
		outboxByThread.get(item.thread_id)?.push(item);
	}

	const enrichedThreads = rows.map((thread) => {
		const rawMessages = messagesByThread.get(thread.id) ?? [];
		const threadOutbox = outboxByThread.get(thread.id) ?? [];
		const outboxById = new Map();
		const outboxByProviderId = new Map();
		for (const item of threadOutbox) {
			if (item?.id) outboxById.set(item.id, item);
			const providerId = cleanText(item?.provider_message_id, 240);
			if (providerId) outboxByProviderId.set(providerId, item);
		}

		const recordedOutboxIds = new Set();
		const recordedProviderIds = new Set();
		/** @type {Array<Record<string, any>>} */
		const mergedMessages = rawMessages.map((msg) => {
			const metaOutboxId = asId(msg?.metadata?.outboxId);
			const providerId = cleanText(msg?.provider_message_id, 240);
			if (metaOutboxId) recordedOutboxIds.add(metaOutboxId);
			if (providerId) recordedProviderIds.add(providerId);
			const matchedOutbox =
				(metaOutboxId ? outboxById.get(metaOutboxId) : null) ||
				(providerId ? outboxByProviderId.get(providerId) : null) ||
				null;
			const outboxFailed = matchedOutbox?.status === 'failed';
			const outboxCancelled = matchedOutbox?.status === 'cancelled';
			const resolvedStatus = outboxFailed
				? 'failed'
				: outboxCancelled
					? 'cancelled'
					: cleanText(msg.provider_status || matchedOutbox?.status, 40).toLowerCase() || msg.kind;
			return {
				...msg,
				outbox_id: metaOutboxId || matchedOutbox?.id || null,
				status: resolvedStatus,
				provider_status: outboxFailed
					? 'failed'
					: outboxCancelled
						? 'cancelled'
						: msg.provider_status,
				last_error: cleanText(matchedOutbox?.last_error, 500) || null,
				formatted_timestamp: formatThreadTimestamp(msg.created_at)
			};
		});

		for (const item of threadOutbox) {
			const itemId = asId(item?.id);
			const providerId = cleanText(item?.provider_message_id, 240);
			const alreadyRecorded =
				Boolean(itemId && recordedOutboxIds.has(itemId)) ||
				Boolean(providerId && recordedProviderIds.has(providerId));
			if (alreadyRecorded) continue;
			const normalizedItem = normalizeSmsOutboxThreadMessage(item, thread.id);
			if (normalizedItem) mergedMessages.push(normalizedItem);
		}

		mergedMessages.sort((left, right) => {
			const leftTime = Date.parse(left?.created_at || '') || 0;
			const rightTime = Date.parse(right?.created_at || '') || 0;
			return leftTime - rightTime;
		});

		const isAuthorizedForMeta = manageableThreadIds.has(thread.id);
		const normalizedThreadPhone = normalizeSmsPhone(thread.phone_e164);
		const phoneSubscriptions =
			isAuthorizedForMeta && normalizedThreadPhone
				? (subscriptionsByPhone.get(normalizedThreadPhone) ?? [])
				: [];
		const matchedSubscription = isAuthorizedForMeta
			? thread.user_id
				? (phoneSubscriptions.find((sub) => sub.user_id === thread.user_id) ?? null)
				: (phoneSubscriptions[0] ?? null)
			: null;
		const replyEligibility = isAuthorizedForMeta
			? resolveSmsThreadReplyEligibility(thread, matchedSubscription)
			: null;
		const profile =
			isAuthorizedForMeta && thread.user_id ? profilesByUserId.get(thread.user_id) : null;
		const signup =
			isAuthorizedForMeta && thread.volunteer_signup_id
				? volunteerSignupsById.get(thread.volunteer_signup_id)
				: null;
		const participantName =
			sanitizeAccountDisplayName(profile?.full_name, profile?.email) ||
			sanitizeAccountDisplayName(signup?.volunteer_name, signup?.volunteer_email) ||
			'';
		const participantRole = resolveSmsParticipantRole(thread);
		const formattedPhone =
			formatPhoneNumber(String(thread.phone_e164 ?? '')) || String(thread.phone_e164 ?? '');

		let contextTitle = '';
		/** @type {string | null} */
		let contextHref = null;
		/** @type {string | null} */
		let contextLinkLabel = null;

		if (thread.activity_event_id) {
			const activity = isAuthorizedForMeta
				? activityEventsById.get(thread.activity_event_id)
				: null;
			contextTitle =
				cleanText(activity?.title, 160) ||
				cleanText(String(thread.subject ?? '').replace(/^Ride:\s*/i, ''), 160) ||
				'Ride';
			if (activity?.slug) {
				contextHref = `/ride/${encodeURIComponent(activity.slug)}`;
				contextLinkLabel = 'Open ride';
			}
		} else if (thread.volunteer_event_id) {
			const volunteerEvent = isAuthorizedForMeta
				? volunteerEventsById.get(thread.volunteer_event_id)
				: null;
			contextTitle =
				cleanText(volunteerEvent?.title, 160) ||
				cleanText(String(thread.subject ?? '').replace(/^Volunteer:\s*/i, ''), 160) ||
				'Volunteer event';
			if (volunteerEvent?.slug) {
				contextHref = `/volunteer/${encodeURIComponent(volunteerEvent.slug)}/manage`;
				contextLinkLabel = 'Open volunteer event';
			}
		} else if (thread.bike_valet_reference) {
			contextTitle = `Claim ${thread.bike_valet_reference}`;
		} else {
			contextTitle = cleanText(thread.subject, 160) || 'General SMS';
		}

		let latestTimestampMs = Date.parse(thread.last_message_at || '') || 0;
		let latestTimestampIso = thread.last_message_at || '';
		for (const item of mergedMessages) {
			const candidate = item?.created_at || item?.updated_at || '';
			const candidateMs = Date.parse(candidate) || 0;
			if (candidateMs >= latestTimestampMs && candidate) {
				latestTimestampMs = candidateMs;
				latestTimestampIso = candidate;
			}
		}

		return {
			...thread,
			participant_name: participantName,
			participant_role: participantRole,
			formatted_phone: formattedPhone,
			context_title: contextTitle,
			context_href: contextHref,
			context_link_label: contextLinkLabel,
			...(replyEligibility ? { reply_eligibility: replyEligibility } : {}),
			last_activity_at: latestTimestampIso || thread.last_message_at || null,
			formatted_last_message_at: formatThreadTimestamp(
				latestTimestampIso || thread.last_message_at
			),
			messages: mergedMessages
		};
	});

	enrichedThreads.sort((left, right) => {
		const leftTime = Date.parse(left.last_activity_at || left.last_message_at || '') || 0;
		const rightTime = Date.parse(right.last_activity_at || right.last_message_at || '') || 0;
		return rightTime - leftTime;
	});

	return enrichedThreads;
}

export async function hasSmsInboxAccess(supabase, userId) {
	const id = asId(userId);
	if (!supabase || !id) return false;
	const { data: profile, error: profileError } = await supabase
		.from('profiles')
		.select('admin')
		.eq('user_id', id)
		.maybeSingle();
	if (profileError) throw profileError;
	if (profile?.admin === true) return true;

	const [
		groupMemberships,
		hostedActivities,
		cohostedActivities,
		hostedVolunteerEvents,
		cohostedVolunteerEvents,
		threadMemberships
	] = await Promise.all([
		supabase
			.from('group_members')
			.select('group_id')
			.eq('user_id', id)
			.in('role', MANAGER_ROLES)
			.limit(1),
		supabase.from('activity_events').select('id').eq('host_user_id', id).limit(1),
		supabase.from('activity_hosts').select('activity_event_id').eq('user_id', id).limit(1),
		supabase.from('volunteer_events').select('id').eq('host_user_id', id).limit(1),
		supabase.from('volunteer_event_hosts').select('event_id').eq('user_id', id).limit(1),
		supabase.from('sms_thread_members').select('thread_id').eq('user_id', id).limit(1)
	]);

	for (const result of [
		groupMemberships,
		hostedActivities,
		cohostedActivities,
		hostedVolunteerEvents,
		cohostedVolunteerEvents,
		threadMemberships
	]) {
		if (result.error) throw result.error;
		if (asArray(result.data).length > 0) return true;
	}
	return false;
}

export async function canManageSmsThread(supabase, userId, threadId) {
	const id = asId(userId);
	if (!id || !threadId) return false;
	const { data: profile, error: profileError } = await supabase
		.from('profiles')
		.select('admin')
		.eq('user_id', id)
		.maybeSingle();
	if (profileError) throw profileError;
	if (profile?.admin === true) return true;
	const { data: thread, error: threadError } = await supabase
		.from('sms_threads')
		.select(
			'id,activity_event_id,activity_occurrence_id,volunteer_event_id,volunteer_signup_id,bike_valet_reference'
		)
		.eq('id', threadId)
		.maybeSingle();
	if (threadError) throw threadError;
	if (!thread) return false;
	const managerIds = await getSmsManagerIds(supabase, {
		activityEventId: thread.activity_event_id,
		activityOccurrenceId: thread.activity_occurrence_id,
		volunteerEventId: thread.volunteer_event_id,
		volunteerSignupId: thread.volunteer_signup_id,
		bikeValetReference: thread.bike_valet_reference
	});
	if (managerIds.includes(id)) return true;
	if (thread.activity_event_id || thread.volunteer_event_id) return false;
	const { data: membership, error: membershipError } = await supabase
		.from('sms_thread_members')
		.select('thread_id')
		.eq('thread_id', threadId)
		.eq('user_id', id)
		.maybeSingle();
	if (membershipError) throw membershipError;
	return Boolean(membership);
}

export function formatSmsDateTime(value, timezone = 'UTC') {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	try {
		return new Intl.DateTimeFormat('en-US', {
			timeZone: timezone || 'UTC',
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		}).format(date);
	} catch {
		return new Intl.DateTimeFormat('en-US', {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		}).format(date);
	}
}

export function buildSmsUrl(path) {
	const origin = getConfiguredPublicOrigin().replace(/\/$/, '');
	return `${origin}/${String(path || '').replace(/^\//, '')}`;
}
