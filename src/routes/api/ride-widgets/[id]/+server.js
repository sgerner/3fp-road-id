import { json } from '@sveltejs/kit';
import { enforceRateLimit } from '#lib/server/security';

const RETIRED_MESSAGE =
	'Saved ride widget storage (?wid=) has been retired. Regenerate a stateless ?c= widget URL at /ride/widget.';

export async function GET(event) {
	const limited = enforceRateLimit(event, {
		name: 'ride-widget-read',
		limit: 120,
		windowMs: 60 * 1000
	});
	if (limited) return limited;

	return json(
		{
			error: RETIRED_MESSAGE,
			code: 'WIDGET_STORAGE_GONE',
			builderPath: '/ride/widget'
		},
		{ status: 410 }
	);
}
