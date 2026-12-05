import { json } from '@sveltejs/kit';
import { isCoreHostname } from '#lib/microsites/host';
import {
	executeGroupNewsletterUnsubscribe,
	parseRfc8058OneClickRequest
} from '#lib/server/groupEmailUnsubscribe';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

const NO_STORE_HEADERS = {
	'cache-control': 'private, no-store',
	'referrer-policy': 'no-referrer'
};

export function GET({ params, url }) {
	const slug = encodeURIComponent(String(params?.slug ?? ''));
	const token = encodeURIComponent(String(params?.token ?? ''));
	const targetPath = `/groups/${slug}/email/unsubscribe/${token}`;
	const location = isCoreHostname(url?.hostname)
		? targetPath
		: `${getConfiguredPublicOrigin()}${targetPath}`;

	return new Response(null, {
		status: 303,
		headers: {
			location,
			...NO_STORE_HEADERS
		}
	});
}

export async function POST({ params, request, url }) {
	const oneClick = await parseRfc8058OneClickRequest(request, url);
	if (!oneClick.ok) {
		return json(
			{ error: oneClick.error },
			{
				status: oneClick.status,
				headers: NO_STORE_HEADERS
			}
		);
	}

	const result = await executeGroupNewsletterUnsubscribe({
		serviceSupabase: createServiceSupabaseClient(),
		slug: params.slug,
		token: params.token
	});

	if (!result.ok) {
		return json(
			{ error: result.error },
			{
				status: result.status,
				headers: NO_STORE_HEADERS
			}
		);
	}

	return json(
		{
			ok: true,
			unsubscribed: true,
			group: {
				slug: result.group.slug,
				name: result.group.name
			}
		},
		{
			status: 200,
			headers: NO_STORE_HEADERS
		}
	);
}
