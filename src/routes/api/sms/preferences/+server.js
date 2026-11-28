import { json } from '@sveltejs/kit';
import { getActivityClient } from '#lib/server/activities';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { enforceRateLimit, readJsonBody } from '#lib/server/security';
import {
	SMS_CONSENT_TEXT,
	SMS_CONSENT_VERSION,
	getSmsServiceClient,
	normalizeSmsPhone
} from '#lib/server/sms';
import {
	executeSmsPreferencesMutation,
	smsPreferenceShape,
	validateSmsPreferencesMutation
} from '#lib/server/smsPreferences';

async function loadProfileAndSubscription(supabase, userId) {
	const [profileResult, subscriptionResult] = await Promise.all([
		supabase.from('profiles').select('phone').eq('user_id', userId).maybeSingle(),
		supabase.from('sms_subscriptions').select('*').eq('user_id', userId).maybeSingle()
	]);
	if (profileResult.error) throw profileResult.error;
	if (subscriptionResult.error) throw subscriptionResult.error;
	return {
		profile: profileResult.data,
		subscription: subscriptionResult.data
	};
}

export async function GET({ cookies }) {
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) return json({ error: 'Authentication required.' }, { status: 401 });

	try {
		const { profile, subscription } = await loadProfileAndSubscription(supabase, user.id);
		return json({
			preferences: smsPreferenceShape(subscription, normalizeSmsPhone(profile?.phone || '')),
			consentText: SMS_CONSENT_TEXT,
			consentVersion: SMS_CONSENT_VERSION
		});
	} catch (error) {
		console.error('Unable to load SMS preferences', error);
		return json({ error: 'Unable to load SMS preferences.' }, { status: 500 });
	}
}

export async function PUT(event) {
	const { cookies, request } = event;
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) return json({ error: 'Authentication required.' }, { status: 401 });

	const limited = enforceRateLimit(event, { name: 'sms-preferences', limit: 20, key: user.id });
	if (limited) return limited;

	const parsed = await readJsonBody(request, { maxBytes: 32 * 1024 });
	if (!parsed.ok) return json({ error: parsed.error }, { status: parsed.status });
	const body = parsed.value && typeof parsed.value === 'object' ? parsed.value : {};

	try {
		const { profile, subscription: existing } = await loadProfileAndSubscription(supabase, user.id);
		const service = getSmsServiceClient();
		const profileWriteClient = createServiceSupabaseClient();

		const validated = await validateSmsPreferencesMutation({
			body,
			profilePhone: profile?.phone || '',
			existingSubscription: existing,
			serviceSupabase: service,
			profileWriteClient,
			userId: user.id,
			requireConsentForNewCategories: false
		});
		if (!validated.ok) {
			return json({ error: validated.error }, { status: validated.status });
		}

		const result = await executeSmsPreferencesMutation({
			plan: validated.plan,
			serviceSupabase: service,
			profileWriteClient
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
