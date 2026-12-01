import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import {
	recoverOrRefundDomainOrder,
	resolveDomainRouteErrorStatus
} from '#lib/server/groupSiteDomains';
import { readJsonBody } from '#lib/server/security';

export async function POST({ cookies, params, request, fetch }) {
	const auth = await requireGroupSiteManager({ cookies, groupSlug: params.slug || '' });
	if (!auth.ok) return json({ error: auth.error }, { status: auth.status });

	const orderId = String(params.orderId || '').trim();
	if (!orderId) {
		return json({ error: 'orderId is required.' }, { status: 400 });
	}

	const bodyResult = await readJsonBody(request, { maxBytes: 32 * 1024 });
	if (!bodyResult.ok) return json({ error: bodyResult.error }, { status: bodyResult.status });
	const payload = bodyResult.value && typeof bodyResult.value === 'object' ? bodyResult.value : {};
	const requestedAction = String(payload?.action ?? payload?.mode ?? 'auto')
		.trim()
		.toLowerCase();
	if (!['auto', 'retry', 'refund'].includes(requestedAction)) {
		return json({ error: 'action must be one of auto, retry, or refund.' }, { status: 400 });
	}

	try {
		const result = await recoverOrRefundDomainOrder({
			serviceSupabase: auth.serviceSupabase,
			groupId: auth.group.id,
			orderId,
			mode: /** @type {'auto' | 'retry' | 'refund'} */ (requestedAction),
			refundReason: String(payload?.reason || '')
				.trim()
				.slice(0, 500),
			initiatedByUserId: auth.userId || null,
			fetch
		});

		if (result?.reason === 'forbidden_group') {
			return json(
				{ error: result.error || 'You are not allowed to manage this domain order.' },
				{ status: 403 }
			);
		}
		if (result?.reason === 'order_not_found') {
			return json({ error: result.error || 'Domain order not found.' }, { status: 404 });
		}
		if (!result?.ok) {
			return json(
				{ error: result?.error || 'Unable to recover or refund domain order.', data: result },
				{ status: result?.status || 500 }
			);
		}

		return json({ data: result });
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to recover or refund domain order.' },
			{ status: resolveDomainRouteErrorStatus(error, 500) }
		);
	}
}
