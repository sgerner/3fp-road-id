import {
	SMS_CATEGORY_CANCEL_SPECS,
	SMS_CONSENT_TEXT,
	SMS_CONSENT_VERSION,
	cancelQueuedSmsOutboxForKind,
	cancelSmsOutboxForPhone,
	cancelSmsVerificationOutboxForPhone,
	closeSmsThreadsForPhone,
	enqueueSms,
	normalizeSmsPhone
} from '#lib/server/sms.js';

export const SMS_CATEGORY_KEYS = [
	'ride_reminders',
	'volunteer_reminders',
	'admin_messages',
	'bike_valet_messages'
];

/**
 * Cancels queued `sms_outbox` rows for any SMS category that transitioned from
 * enabled (`true`) to disabled (`false`) while the subscription stays active.
 * @param {{
 *   serviceSupabase: any,
 *   phoneForSubscription: string,
 *   existingSubscription: Record<string, any> | null | undefined,
 *   categories: Record<string, boolean> | null | undefined
 * }} params
 * @returns {Promise<number>}
 */
export async function cancelDisabledSmsCategoryOutbox({
	serviceSupabase,
	phoneForSubscription,
	existingSubscription,
	categories
}) {
	if (!serviceSupabase || !phoneForSubscription || !existingSubscription || !categories) {
		return 0;
	}
	let cancelled = 0;
	for (const spec of SMS_CATEGORY_CANCEL_SPECS) {
		if (existingSubscription[spec.category] === true && !categories[spec.category]) {
			cancelled += await cancelQueuedSmsOutboxForKind(
				serviceSupabase,
				phoneForSubscription,
				spec.kind,
				spec.reason
			);
		}
	}
	return cancelled;
}

const CONSENT_SOURCES = new Set([
	'profile',
	'ride-rsvp',
	'ride-rsvp-admin-messages',
	'volunteer-signup',
	'volunteer-signup-admin-messages',
	'volunteer-management'
]);

/**
 * @param {any} value
 * @param {boolean} [fallback]
 */
export function asSmsBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'string') return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
	return fallback;
}

/**
 * @param {any} subscription
 * @param {string} [phone]
 */
export function smsPreferenceShape(subscription, phone) {
	return {
		phone: phone === undefined ? subscription?.phone_e164 || '' : phone,
		status: subscription?.status || 'paused',
		ride_reminders: subscription?.ride_reminders === true,
		volunteer_reminders: subscription?.volunteer_reminders === true,
		admin_messages: subscription?.admin_messages === true,
		bike_valet_messages: subscription?.bike_valet_messages === true,
		consent_version: subscription?.consent_version || null,
		opted_in_at: subscription?.opted_in_at || null,
		opted_out_at: subscription?.opted_out_at || null
	};
}

/**
 * Determines whether a unified `/profile` save payload requires validating/updating
 * `sms_subscriptions`.
 * @param {{
 *   smsBody?: Record<string, any> | null,
 *   existingSubscription?: Record<string, any> | null,
 *   effectivePhone?: string,
 *   hasPhoneInput?: boolean
 * }} [params]
 * @returns {boolean}
 */
export function shouldProcessUnifiedSmsPayload({
	smsBody,
	existingSubscription,
	effectivePhone,
	hasPhoneInput = false
} = {}) {
	if (!smsBody || typeof smsBody !== 'object' || Array.isArray(smsBody)) {
		return false;
	}
	const hasConsent = asSmsBoolean(smsBody.sms_consent ?? smsBody.smsConsent, false);
	const hasCategory = SMS_CATEGORY_KEYS.some((key) => asSmsBoolean(smsBody[key], false));
	if (hasConsent || hasCategory) return true;

	const useSeparatePhone = asSmsBoolean(
		smsBody.use_separate_phone ?? smsBody.useSeparatePhone,
		false
	);
	if (!existingSubscription) {
		return useSeparatePhone;
	}
	if (existingSubscription.status === 'active') {
		return true;
	}

	let phoneProvided = false;
	let rawPhone = '';
	if (useSeparatePhone) {
		phoneProvided = true;
		rawPhone = String(smsBody.phone ?? '').trim();
	} else if (effectivePhone !== undefined) {
		if (hasPhoneInput || Boolean(effectivePhone)) {
			phoneProvided = true;
			rawPhone = String(effectivePhone ?? '').trim();
		} else if (smsBody.phone !== undefined) {
			phoneProvided = true;
			rawPhone = String(smsBody.phone ?? '').trim();
		}
	} else if (smsBody.phone !== undefined) {
		phoneProvided = true;
		rawPhone = String(smsBody.phone ?? '').trim();
	}

	if (!phoneProvided) {
		return false;
	}
	const existingPhone = normalizeSmsPhone(existingSubscription.phone_e164 || '');
	if (!rawPhone) {
		return Boolean(existingPhone);
	}
	const normalizedSubmitted = normalizeSmsPhone(rawPhone);
	if (!normalizedSubmitted) {
		return true;
	}
	return normalizedSubmitted !== existingPhone;
}

/**
 * Validates SMS preference changes and phone ownership BEFORE any DB write runs.
 * Performs zero mutations and never reads or writes `profiles`.
 * @param {{
 *   body?: Record<string, any>,
 *   profilePhone?: string | null,
 *   existingSubscription?: Record<string, any> | null,
 *   serviceSupabase?: any,
 *   userId: string,
 *   requireConsentForNewCategories?: boolean
 * }} params
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, plan: Record<string, any> }
 * >}
 */
export async function validateSmsPreferencesMutation({
	body = {},
	profilePhone = '',
	existingSubscription = null,
	serviceSupabase = null,
	userId,
	requireConsentForNewCategories = false
}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, status: 400, error: 'Invalid JSON payload.' };
	}
	if (!userId) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (body.user_id !== undefined && body.user_id !== null && String(body.user_id) !== userId) {
		return { ok: false, status: 403, error: 'You can only update your own SMS preferences.' };
	}
	if (body.phone !== undefined && body.phone !== null && typeof body.phone !== 'string') {
		return { ok: false, status: 400, error: 'Enter a valid mobile number.' };
	}
	if (body.source !== undefined && body.source !== null && typeof body.source !== 'string') {
		return { ok: false, status: 400, error: 'Invalid SMS consent source.' };
	}

	const useSeparatePhone = asSmsBoolean(body.use_separate_phone ?? body.useSeparatePhone, false);
	const phoneProvided = body.phone !== undefined;
	const rawSubmittedPhone = phoneProvided ? String(body.phone ?? '').trim() : '';
	const submittedPhone = !phoneProvided
		? normalizeSmsPhone(profilePhone || existingSubscription?.phone_e164 || '')
		: normalizeSmsPhone(body.phone);

	if (rawSubmittedPhone && !submittedPhone) {
		return { ok: false, status: 400, error: 'Enter a valid mobile number.' };
	}

	const explicitSmsConsent =
		body.sms_consent !== undefined || body.smsConsent !== undefined
			? asSmsBoolean(body.sms_consent ?? body.smsConsent, false)
			: null;
	const rejoiningFromInactive =
		existingSubscription?.status !== 'active' && explicitSmsConsent === true;
	const categories = Object.fromEntries(
		SMS_CATEGORY_KEYS.map((key) => [
			key,
			asSmsBoolean(body[key], rejoiningFromInactive ? false : existingSubscription?.[key] === true)
		])
	);
	const hasCategory = Object.values(categories).some(Boolean);
	const hasNewlyEnabledCategory = SMS_CATEGORY_KEYS.some(
		(key) =>
			body[key] !== undefined &&
			categories[key] === true &&
			!(existingSubscription?.status === 'active' && existingSubscription?.[key] === true)
	);

	const requestedSource = String(body.source ?? '')
		.trim()
		.toLowerCase();
	if (requestedSource && !CONSENT_SOURCES.has(requestedSource)) {
		return { ok: false, status: 400, error: 'Invalid SMS consent source.' };
	}
	const isProfileSource =
		body.source === undefined || requestedSource === '' || requestedSource === 'profile';
	const consentSource = requestedSource || 'profile';
	const isExplicitProfilePhoneClear = Boolean(
		existingSubscription && phoneProvided && !rawSubmittedPhone && isProfileSource && !hasCategory
	);
	const smsConsent = asSmsBoolean(
		body.sms_consent ?? body.smsConsent,
		existingSubscription?.status === 'active' && hasCategory
	);

	if (
		useSeparatePhone &&
		!rawSubmittedPhone &&
		!existingSubscription &&
		!hasCategory &&
		!smsConsent
	) {
		return {
			ok: false,
			status: 400,
			error: 'Enter a separate SMS mobile number or turn off the separate SMS number switch.'
		};
	}

	if (smsConsent && !hasCategory) {
		return {
			ok: false,
			status: 400,
			error: 'Select at least one SMS category before enabling SMS updates.'
		};
	}

	if (!isExplicitProfilePhoneClear && (hasCategory || smsConsent) && !submittedPhone) {
		return {
			ok: false,
			status: 400,
			error: 'Enter a valid mobile number before enabling SMS updates.'
		};
	}

	if (requireConsentForNewCategories && hasNewlyEnabledCategory && !smsConsent) {
		return {
			ok: false,
			status: 400,
			error: 'Check the SMS consent box before enabling SMS updates.'
		};
	}

	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'SMS service is temporarily unavailable.' };
	}

	const activeRequested = Boolean(submittedPhone && smsConsent && hasCategory);
	const categoriesForPlan =
		!activeRequested && existingSubscription && existingSubscription.status !== 'active'
			? Object.fromEntries(
					SMS_CATEGORY_KEYS.map((key) => [key, existingSubscription[key] === true])
				)
			: categories;
	const phoneForSubscription = isExplicitProfilePhoneClear
		? ''
		: submittedPhone || existingSubscription?.phone_e164 || '';

	if (!isExplicitProfilePhoneClear && phoneForSubscription && submittedPhone) {
		const phoneOwner = await serviceSupabase
			.from('sms_subscriptions')
			.select('user_id')
			.eq('phone_e164', submittedPhone)
			.neq('user_id', userId)
			.limit(1)
			.maybeSingle();
		if (phoneOwner.error) throw phoneOwner.error;
		if (phoneOwner.data) {
			return {
				ok: false,
				status: 409,
				error: 'That mobile number is already associated with another account.'
			};
		}
	}

	return {
		ok: true,
		plan: {
			userId,
			phoneProvided,
			rawSubmittedPhone,
			submittedPhone,
			categories: categoriesForPlan,
			smsConsent,
			consentSource,
			sourceProvided: body.source !== undefined,
			activeRequested,
			isExplicitProfilePhoneClear,
			phoneForSubscription,
			existing: existingSubscription
		}
	};
}

/**
 * Executes a validated SMS preferences mutation plan.
 * @param {{
 *   plan: Record<string, any>,
 *   serviceSupabase: any,
 *   enqueueSms?: typeof enqueueSms
 * }} params
 */
export async function executeSmsPreferencesMutation({
	plan,
	serviceSupabase,
	enqueueSms: enqueueSmsMessage = enqueueSms
}) {
	const {
		userId,
		categories,
		consentSource,
		sourceProvided,
		activeRequested,
		isExplicitProfilePhoneClear,
		phoneForSubscription,
		existing
	} = plan;

	if (isExplicitProfilePhoneClear && existing) {
		const now = new Date().toISOString();
		await cancelSmsOutboxForPhone(
			serviceSupabase,
			existing.phone_e164,
			'Cancelled because the SMS phone number was removed.'
		);
		await closeSmsThreadsForPhone(serviceSupabase, userId, existing.phone_e164);
		const consentEvent = await serviceSupabase.from('sms_consent_events').insert({
			subscription_id: existing.id,
			user_id: userId,
			phone_e164: existing.phone_e164,
			event_type: 'web_pause',
			status: 'paused',
			consent_version: existing.consent_version || SMS_CONSENT_VERSION,
			consent_text: existing.consent_text || SMS_CONSENT_TEXT,
			source: consentSource,
			created_at: now
		});
		if (consentEvent.error) throw consentEvent.error;
		const deletion = await serviceSupabase.from('sms_subscriptions').delete().eq('id', existing.id);
		if (deletion.error) throw deletion.error;
		return {
			preferences: smsPreferenceShape(null),
			hasSmsSubscription: false,
			consentText: SMS_CONSENT_TEXT,
			consentVersion: SMS_CONSENT_VERSION,
			welcomeQueued: false,
			verificationRequired: false,
			verificationQueued: false,
			verificationExpiresAt: null
		};
	}

	if (phoneForSubscription) {
		const now = new Date().toISOString();
		const nextStatus =
			existing?.status === 'blocked'
				? 'blocked'
				: activeRequested
					? 'active'
					: existing?.status === 'unsubscribed' && existing.phone_e164 === phoneForSubscription
						? 'unsubscribed'
						: 'paused';
		const subscriptionPayload = {
			user_id: userId,
			phone_e164: phoneForSubscription,
			status: nextStatus,
			...categories,
			consent_version: activeRequested
				? SMS_CONSENT_VERSION
				: existing?.consent_version || SMS_CONSENT_VERSION,
			consent_text: activeRequested ? SMS_CONSENT_TEXT : existing?.consent_text || SMS_CONSENT_TEXT,
			consent_source: activeRequested ? consentSource : existing?.consent_source || 'profile',
			phone_verified_at: null,
			verification_code_hash: null,
			verification_expires_at: null,
			verification_attempts: 0,
			verification_last_sent_at: null,
			opted_in_at:
				activeRequested && nextStatus === 'active'
					? !existing ||
						existing.status !== 'active' ||
						existing.phone_e164 !== phoneForSubscription
						? now
						: existing.opted_in_at || now
					: existing?.opted_in_at || null,
			opted_out_at: activeRequested ? null : existing?.opted_out_at || now,
			updated_at: now
		};
		const subscriptionResult = await serviceSupabase
			.from('sms_subscriptions')
			.upsert(subscriptionPayload, { onConflict: 'user_id' })
			.select('*')
			.single();
		if (subscriptionResult.error) throw subscriptionResult.error;

		const changed =
			!existing ||
			existing.status !== nextStatus ||
			existing.phone_e164 !== phoneForSubscription ||
			SMS_CATEGORY_KEYS.some((key) => existing[key] !== categories[key]);
		if (changed) {
			const consentEvent = await serviceSupabase.from('sms_consent_events').insert({
				subscription_id: subscriptionResult.data.id,
				user_id: userId,
				phone_e164: phoneForSubscription,
				event_type: activeRequested ? 'web_opt_in' : 'web_pause',
				status: nextStatus,
				consent_version: SMS_CONSENT_VERSION,
				consent_text: SMS_CONSENT_TEXT,
				source:
					activeRequested || sourceProvided ? consentSource : existing?.consent_source || 'profile'
			});
			if (consentEvent.error) throw consentEvent.error;
		}

		if (activeRequested) {
			await cancelSmsVerificationOutboxForPhone(serviceSupabase, phoneForSubscription);
			await cancelDisabledSmsCategoryOutbox({
				serviceSupabase,
				phoneForSubscription,
				existingSubscription: existing,
				categories
			});
		}
		if (existing?.phone_e164 && existing.phone_e164 !== phoneForSubscription) {
			await cancelSmsOutboxForPhone(
				serviceSupabase,
				existing.phone_e164,
				'Cancelled because the SMS phone number changed.'
			);
			await closeSmsThreadsForPhone(serviceSupabase, userId, existing.phone_e164);
		}
		if (!activeRequested) {
			await cancelSmsOutboxForPhone(
				serviceSupabase,
				phoneForSubscription,
				'Cancelled from SMS preferences.'
			);
		}

		let welcomeQueued = false;
		if (
			activeRequested &&
			nextStatus === 'active' &&
			(!existing || existing.status !== 'active' || existing.phone_e164 !== phoneForSubscription)
		) {
			const result = await enqueueSmsMessage({
				supabase: serviceSupabase,
				userId,
				phoneE164: phoneForSubscription,
				kind: 'opt_in',
				body: '3FP: You are subscribed to selected updates. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.',
				dedupeKey: `sms-opt-in:${userId}:${phoneForSubscription}:${SMS_CONSENT_VERSION}`,
				context: { subject: 'SMS subscription' },
				createdByUserId: userId,
				requireSubscription: true
			});
			welcomeQueued = result.queued === true;
			const welcomeThread = result?.thread ?? null;
			if (welcomeThread?.id && welcomeThread.context_key === 'general') {
				const existingHistory = await serviceSupabase
					.from('sms_messages')
					.select('id')
					.eq('thread_id', welcomeThread.id)
					.neq('kind', 'opt_in')
					.limit(1);
				if (existingHistory?.error) throw existingHistory.error;
				if (!Array.isArray(existingHistory?.data) || existingHistory.data.length === 0) {
					const closeWelcome = await serviceSupabase
						.from('sms_threads')
						.update({
							status: 'closed',
							updated_at: new Date().toISOString()
						})
						.eq('id', welcomeThread.id)
						.eq('context_key', 'general');
					if (closeWelcome?.error) throw closeWelcome.error;
				}
			}
		}

		return {
			preferences: smsPreferenceShape(subscriptionResult.data),
			hasSmsSubscription: true,
			consentText: SMS_CONSENT_TEXT,
			consentVersion: SMS_CONSENT_VERSION,
			welcomeQueued,
			verificationRequired: false,
			verificationQueued: false,
			verificationExpiresAt: null
		};
	}

	return {
		preferences: smsPreferenceShape(existing),
		hasSmsSubscription: Boolean(existing),
		consentText: SMS_CONSENT_TEXT,
		consentVersion: SMS_CONSENT_VERSION,
		welcomeQueued: false
	};
}
