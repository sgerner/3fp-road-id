import { json } from '@sveltejs/kit';
import { enforceRateLimit } from '#lib/server/security.js';

const DEPRECATION_MESSAGE =
	'Database-saved widget IDs (?wid=) have been retired. Configure a stateless ?c= embed URL at /ride/widget instead.';

export async function GET(event) {
	const limited = enforceRateLimit(event, {
		name: 'ride-widget-read',
		limit: 120,
		windowMs: 60 * 1000
	});
	if (limited) return limited;

	return json(
		{
			error: DEPRECATION_MESSAGE,
			code: 'WIDGET_STORAGE_GONE',
			builderPath: '/ride/widget'
		},
		{ status: 410 }
	);
}
