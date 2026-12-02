import { json } from '@sveltejs/kit';
import { getActivityClient } from '#lib/server/activities.js';
import { enforceRateLimit, readJsonBody } from '#lib/server/security.js';
import {
	SMS_CONSENT_TEXT,
	SMS_CONSENT_VERSION,
	enqueueSms,
	getSmsServiceClient
} from '#lib/server/sms.js';
import {
	executeSmsPreferencesMutation,
	smsPreferenceShape,
	validateSmsPreferencesMutation
} from '#lib/server/smsPreferences.js';

/**
 * @param {any} supabase
 * @param {string} userId
 */
async function loadSubscriptionForUser(supabase, userId) {
	const { data, error } = await supabase
		.from('sms_subscriptions')
		.select('*')
		.eq('user_id', userId)
		.maybeSingle();
	if (error) throw error;
	return data ?? null;
}

/**
 * @param {any} event
 * @param {{
 *   getActivityClient?: typeof getActivityClient
 * }} [dependencies]
 */
export async function GET(event, dependencies = {}) {
	const resolveActivityClient = dependencies.getActivityClient ?? getActivityClient;
	const { user, supabase } = await resolveActivityClient(event.cookies);
	if (!user?.id) return json({ error: 'Authentication required.' }, { status: 401 });

	try {
		const subscription = await loadSubscriptionForUser(supabase, user.id);
		return json({
			preferences: smsPreferenceShape(subscription),
			consentText: SMS_CONSENT_TEXT,
			consentVersion: SMS_CONSENT_VERSION
		});
	} catch (error) {
		console.error('Unable to load SMS preferences', error);
		return json({ error: 'Unable to load SMS preferences.' }, { status: 500 });
	}
}

/**
 * @param {any} event
 * @param {{
 *   getActivityClient?: typeof getActivityClient,
 *   getSmsServiceClient?: typeof getSmsServiceClient,
 *   enqueueSms?: typeof enqueueSms
 * }} [dependencies]
 */
export async function PUT(event, dependencies = {}) {
	const { cookies, request } = event;
	const resolveActivityClient = dependencies.getActivityClient ?? getActivityClient;
	const resolveSmsServiceClient = dependencies.getSmsServiceClient ?? getSmsServiceClient;
	const enqueueSmsMessage = dependencies.enqueueSms ?? enqueueSms;
	const { user, supabase } = await resolveActivityClient(cookies);
	if (!user?.id) return json({ error: 'Authentication required.' }, { status: 401 });

	const limited = enforceRateLimit(event, { name: 'sms-preferences', limit: 20, key: user.id });
	if (limited) return limited;

	const parsed = await readJsonBody(request, { maxBytes: 32 * 1024 });
	if (!parsed.ok) return json({ error: parsed.error }, { status: parsed.status });
	if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	const body = parsed.value;

	try {
		const existing = await loadSubscriptionForUser(supabase, user.id);
		const service = resolveSmsServiceClient();
		if (!service) {
			return json({ error: 'SMS service is temporarily unavailable.' }, { status: 503 });
		}

		const validated = await validateSmsPreferencesMutation({
			body,
			existingSubscription: existing,
			serviceSupabase: service,
			userId: user.id,
			requireConsentForNewCategories: false
		});
		if (!validated.ok) {
			return json({ error: validated.error }, { status: validated.status });
		}

		const result = await executeSmsPreferencesMutation({
			plan: validated.plan,
			serviceSupabase: service,
			enqueueSms: enqueueSmsMessage
		});

		const { hasSmsSubscription: _ignored, ...publicPayload } = result;
		void _ignored;
		return json(publicPayload);
	} catch (error) {
		console.error('Unable to save SMS preferences', error);
		if (error?.code === '23505') {
			return json(
				{ error: 'That mobile number is already associated with another account.' },
				{ status: 409 }
			);
		}
		return json({ error: 'Unable to save SMS preferences.' }, { status: 500 });
	}
}
