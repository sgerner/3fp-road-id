import { isOwnerPaymentEmailsEnabled } from '#lib/server/memberships';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

async function safeJson(fetchPromise, fallback) {
	try {
		const response = await fetchPromise;
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			return fallback;
		}
		return payload?.data ?? fallback;
	} catch {
		return fallback;
	}
}

export const load = async ({ params, fetch, url, parent }) => {
	const slug = params.slug;
	/** @type {Record<string, any>} */
	const parentData = typeof parent === 'function' ? await parent().catch(() => ({})) : {};

	const [programData, applications, members] = await Promise.all([
		safeJson(fetch(`/api/groups/${slug}/membership/program?include_inactive=true`), null),
		safeJson(fetch(`/api/groups/${slug}/membership/applications`), []),
		safeJson(fetch(`/api/groups/${slug}/membership/members`), [])
	]);

	let ownerPaymentEmailsEnabled =
		typeof programData?.owner_payment_emails_enabled === 'boolean'
			? programData.owner_payment_emails_enabled
			: null;
	if (
		ownerPaymentEmailsEnabled === null &&
		parentData?.is_owner &&
		parentData?.group?.id &&
		parentData?.session_user_id
	) {
		const serviceSupabase = createServiceSupabaseClient();
		if (serviceSupabase) {
			const { data: profile } = await serviceSupabase
				.from('profiles')
				.select('metadata')
				.eq('user_id', parentData.session_user_id)
				.maybeSingle();
			ownerPaymentEmailsEnabled = isOwnerPaymentEmailsEnabled(
				profile?.metadata,
				parentData.group.id
			);
		}
	}

	return {
		slug,
		program_data: programData,
		applications,
		members,
		owner_payment_emails_enabled: ownerPaymentEmailsEnabled,
		initial_view: url.searchParams.get('view') || url.searchParams.get('tab') || '',
		stripe_status: url.searchParams.get('stripe') || '',
		stripe_reason: url.searchParams.get('reason') || ''
	};
};
