import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import { finalizeDomainOrderByPaymentIntentId } from '#lib/server/groupSiteDomains';

export async function POST({ cookies, params, request, fetch }) {
	const auth = await requireGroupSiteManager({ cookies, groupSlug: params.slug || '' });
	if (!auth.ok) return json({ error: auth.error }, { status: auth.status });

	const payload = await request.json().catch(() => ({}));
	const paymentIntentId = String(
		payload?.payment_intent_id ?? payload?.paymentIntentId ?? ''
	).trim();
	if (!paymentIntentId) {
		return json({ error: 'payment_intent_id is required.' }, { status: 400 });
	}

	try {
		const result = await finalizeDomainOrderByPaymentIntentId({
			serviceSupabase: auth.serviceSupabase,
			groupId: auth.group.id,
			paymentIntentId,
			fetch
		});

		if (result?.reason === 'forbidden_group') {
			return json(
				{ error: result.error || 'You are not allowed to finalize this domain order.' },
				{ status: 403 }
			);
		}
		if (result?.reason === 'missing_payment_intent_id') {
			return json({ error: 'payment_intent_id is required.' }, { status: 400 });
		}
		if (result?.reason === 'intent_amount_mismatch') {
			return json(
				{ error: result.error || 'Payment intent does not match domain order.' },
				{ status: 400 }
			);
		}
		if (!result?.matched) {
			return json({ error: 'Domain order not found.' }, { status: 404 });
		}

		return json({ data: result });
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to finalize domain payment intent.' },
			{ status: 500 }
		);
	}
}
