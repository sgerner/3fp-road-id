import { json } from '@sveltejs/kit';
import { enforceRateLimit } from '#lib/server/security';

const RETIRED_MESSAGE =
	'Saved ride widget storage has been retired. Ride widgets are stateless and encode configuration directly in /ride/widget/frame?c=<encoded>.';

export async function POST(event) {
	const limited = enforceRateLimit(event, {
		name: 'ride-widget-create',
		limit: 20,
		windowMs: 10 * 60 * 1000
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
