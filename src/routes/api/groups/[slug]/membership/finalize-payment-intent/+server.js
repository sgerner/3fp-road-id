import { json } from '@sveltejs/kit';
import { finalizeMembershipPaymentIntent } from '#lib/server/memberships';

const PRIVATE_NO_STORE_HEADERS = { 'cache-control': 'private, no-store' };

export async function POST({ params, cookies, request, fetch }) {
	const payload = await request.json().catch(() => ({}));
	const result = await finalizeMembershipPaymentIntent({
		cookies,
		groupSlug: params.slug,
		payload,
		fetchImpl: fetch
	});
	if (!result?.ok) {
		return json(
			{ error: result?.error || 'Unable to finalize payment.' },
			{ status: result?.status || 500, headers: PRIVATE_NO_STORE_HEADERS }
		);
	}
	return json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS });
}
