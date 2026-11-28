import {
	SMS_CONSENT_TEXT,
	SMS_CONSENT_VERSION,
	cancelSmsOutboxForPhone,
	cancelSmsVerificationOutboxForPhone,
	closeSmsThreadsForPhone,
	enqueueSms,
	normalizeSmsPhone
} from '#lib/server/sms';

export const SMS_CATEGORY_KEYS = [
	'ride_reminders',
	'volunteer_reminders',
	'admin_messages',
	'bike_valet_messages'
];

const CONSENT_SOURCES = new Set([
	'profile',
	'ride-rsvp',
	'ride-rsvp-admin-messages',
	'volunteer-signup',
	'volunteer-signup-admin-messages',
	'volunteer-management'
]);

export function asSmsBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'string') return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
	return fallback;
}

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
 *   existingSubscription?: Record<string, any> | null
 * }} [params]
 * @returns {boolean}
 */
export function shouldProcessUnifiedSmsPayload({ smsBody, existingSubscription } = {}) {
	if (!smsBody || typeof smsBody !== 'object' || Array.isArray(smsBody)) {
		return false;
	}
	if (existingSubscription) return true;
	if (asSmsBoolean(smsBody.sms_consent ?? smsBody.smsConsent, false)) return true;
	if (SMS_CATEGORY_KEYS.some((key) => asSmsBoolean(smsBody[key], false))) return true;
	const useSeparatePhone = asSmsBoolean(
		smsBody.use_separate_phone ?? smsBody.useSeparatePhone,
		false
	);
	if (useSeparatePhone) return true;
	return false;
}

/**
 * Validates SMS preference changes and phone ownership BEFORE any DB write runs.
 * Performs zero mutations.
 * @param {{
 *   body?: Record<string, any>,
 *   profilePhone?: string | null,
 *   existingSubscription?: Record<string, any> | null,
 *   serviceSupabase?: any,
 *   profileWriteClient?: any,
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
	profileWriteClient = null,
	userId,
	requireConsentForNewCategories = false
}) {
	const preserveProfilePhone = asSmsBoolean(
		body.preserve_profile_phone ?? body.preserveProfilePhone,
		false
	);
	const useSeparatePhone = asSmsBoolean(body.use_separate_phone ?? body.useSeparatePhone, false);
	const phoneProvided = body.phone !== undefined;
	const rawSubmittedPhone = phoneProvided ? String(body.phone ?? '').trim() : '';
	const submittedPhone = !phoneProvided
		? normalizeSmsPhone(profilePhone || existingSubscription?.phone_e164 || '')
		: normalizeSmsPhone(body.phone);

	if (rawSubmittedPhone && !submittedPhone) {
		return { ok: false, status: 400, error: 'Enter a valid mobile number.' };
	}

	const categories = Object.fromEntries(
		SMS_CATEGORY_KEYS.map((key) => [
			key,
			asSmsBoolean(body[key], existingSubscription?.[key] === true)
		])
	);
	const hasCategory = Object.values(categories).some(Boolean);
	const hasNewlyEnabledCategory = SMS_CATEGORY_KEYS.some(
		(key) => categories[key] === true && existingSubscription?.[key] !== true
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

	const requiresPhone = requireConsentForNewCategories
		? smsConsent || hasNewlyEnabledCategory
		: hasCategory || smsConsent;
	if (requiresPhone && !submittedPhone) {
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
	if (!preserveProfilePhone && !profileWriteClient) {
		return { ok: false, status: 503, error: 'Profile service is temporarily unavailable.' };
	}

	const requestedSource = String(body.source || 'profile')
		.trim()
		.toLowerCase();
	const consentSource = CONSENT_SOURCES.has(requestedSource) ? requestedSource : 'profile';
	const activeRequested = Boolean(submittedPhone && smsConsent && hasCategory);
	const isRemovingPhone = Boolean(phoneProvided && !rawSubmittedPhone && existingSubscription);
	const phoneForSubscription = isRemovingPhone
		? ''
		: submittedPhone || existingSubscription?.phone_e164 || '';

	if (!isRemovingPhone && phoneForSubscription && submittedPhone) {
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
			preserveProfilePhone,
			phoneProvided,
			rawSubmittedPhone,
			submittedPhone,
			categories,
			smsConsent,
			consentSource,
			activeRequested,
			isRemovingPhone,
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
 *   profileWriteClient?: any
 * }} params
 */
export async function executeSmsPreferencesMutation({
	plan,
	serviceSupabase,
	profileWriteClient = null
}) {
	const {
		userId,
		preserveProfilePhone,
		phoneProvided,
		submittedPhone,
		categories,
		consentSource,
		activeRequested,
		isRemovingPhone,
		phoneForSubscription,
		existing
	} = plan;

	if (isRemovingPhone && existing) {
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
		if (!preserveProfilePhone && profileWriteClient) {
			const profileUpdate = await profileWriteClient
				.from('profiles')
				.update({ phone: null, updated_at: now })
				.eq('user_id', userId);
			if (profileUpdate.error) throw profileUpdate.error;
		}
		return {
			preferences: smsPreferenceShape(null, ''),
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
			existing?.status === 'blocked' ? 'blocked' : activeRequested ? 'active' : 'paused';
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
			await serviceSupabase.from('sms_consent_events').insert({
				subscription_id: subscriptionResult.data.id,
				user_id: userId,
				phone_e164: phoneForSubscription,
				event_type: activeRequested ? 'web_opt_in' : 'web_pause',
				status: nextStatus,
				consent_version: SMS_CONSENT_VERSION,
				consent_text: SMS_CONSENT_TEXT,
				source: activeRequested ? consentSource : existing?.consent_source || 'profile'
			});
		}

		if (activeRequested) {
			await cancelSmsVerificationOutboxForPhone(serviceSupabase, phoneForSubscription);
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
			const result = await enqueueSms({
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
		}

		if (!preserveProfilePhone && profileWriteClient) {
			const profileUpdate = await profileWriteClient
				.from('profiles')
				.update({ phone: submittedPhone || null, updated_at: new Date().toISOString() })
				.eq('user_id', userId);
			if (profileUpdate.error) throw profileUpdate.error;
		}

		return {
			preferences: smsPreferenceShape(
				subscriptionResult.data,
				phoneProvided ? submittedPhone : undefined
			),
			hasSmsSubscription: true,
			consentText: SMS_CONSENT_TEXT,
			consentVersion: SMS_CONSENT_VERSION,
			welcomeQueued,
			verificationRequired: false,
			verificationQueued: false,
			verificationExpiresAt: null
		};
	}

	if (!preserveProfilePhone && existing && profileWriteClient) {
		const profileUpdate = await profileWriteClient
			.from('profiles')
			.update({ phone: null, updated_at: new Date().toISOString() })
			.eq('user_id', userId);
		if (profileUpdate.error) throw profileUpdate.error;
	}

	return {
		preferences: smsPreferenceShape(existing, ''),
		hasSmsSubscription: Boolean(existing),
		consentText: SMS_CONSENT_TEXT,
		consentVersion: SMS_CONSENT_VERSION,
		welcomeQueued: false
	};
}
