import { json } from '@sveltejs/kit';
import { isCoreHostname } from '#lib/microsites/host';
import {
	MEMBER_UNSUBSCRIBE_TOKEN_PREFIX,
	verifyMemberCampaignUnsubscribeToken
} from '#lib/server/emailUnsubscribeTokens';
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

/**
 * @param {string} title
 * @param {string} body
 * @param {number} [status]
 */
function unsubscribePage(title, body, status = 200) {
	return new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font-family:system-ui;padding:3rem;max-width:40rem;margin:auto"><h1>${title}</h1>${body}</body></html>`,
		{
			status,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				...NO_STORE_HEADERS
			}
		}
	);
}

export function GET({ params, url }) {
	const rawToken = String(params?.token ?? '');
	if (rawToken.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX)) {
		const verified = verifyMemberCampaignUnsubscribeToken(rawToken, {
			expectedGroupSlug: params?.slug
		});
		if (!verified.valid) {
			return unsubscribePage(
				'Invalid unsubscribe link',
				'<p>This link is invalid or expired.</p>',
				404
			);
		}
		return unsubscribePage(
			'Unsubscribe from group campaign emails',
			'<p>Confirm that you want to stop receiving newsletter and campaign emails from this group. Essential membership billing notices will still be delivered.</p><form method="post"><button type="submit">Unsubscribe</button></form>'
		);
	}

	const slug = encodeURIComponent(String(params?.slug ?? ''));
	const token = encodeURIComponent(rawToken);
	const targetPath = `/groups/${slug}/email/unsubscribe/${token}`;
	const location =
		!url || isCoreHostname(url?.hostname)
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
	const rawToken = String(params?.token ?? '');
	if (rawToken.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX)) {
		const result = await executeGroupNewsletterUnsubscribe({
			serviceSupabase: createServiceSupabaseClient(),
			slug: params.slug,
			token: rawToken
		});
		if (!result.ok) {
			if (result.status === 503) {
				return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
			}
			return unsubscribePage(
				'Invalid unsubscribe link',
				'<p>This link is invalid or expired.</p>',
				404
			);
		}
		return unsubscribePage(
			'You’re unsubscribed',
			'<p>You will no longer receive newsletter and campaign emails from this group.</p>'
		);
	}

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
		token: rawToken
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
