import { json } from '@sveltejs/kit';
import { enforceRateLimit } from '#lib/server/security';

function handleRetiredVercelWebhook(event) {
	const limited = enforceRateLimit(event, {
		name: 'vercel-webhook',
		limit: 120,
		windowMs: 60_000
	});
	if (limited) return limited;

	return json(
		{
			ok: false,
			retired: true,
			error:
				'Vercel domain webhook has been retired; domain status is reconciled by scheduled polling.'
		},
		{ status: 410 }
	);
}

export const GET = handleRetiredVercelWebhook;
export const POST = handleRetiredVercelWebhook;
