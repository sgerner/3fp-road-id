import { error, fail } from '@sveltejs/kit';
import {
	executeGroupNewsletterUnsubscribe,
	validateGroupNewsletterUnsubscribe
} from '#lib/server/groupEmailUnsubscribe';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

const NO_STORE_HEADERS = {
	'cache-control': 'private, no-store',
	'referrer-policy': 'same-origin'
};

export const load = async ({ params, setHeaders }) => {
	setHeaders(NO_STORE_HEADERS);

	const result = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: createServiceSupabaseClient(),
		slug: params.slug,
		token: params.token
	});

	if (!result.ok) {
		throw error(result.status, result.error);
	}

	return {
		group: result.group,
		alreadyUnsubscribed: result.subscriber.alreadyUnsubscribed,
		returnHref: result.returnHref,
		returnLabel: result.returnLabel
	};
};

export const actions = {
	default: async ({ params }) => {
		const result = await executeGroupNewsletterUnsubscribe({
			serviceSupabase: createServiceSupabaseClient(),
			slug: params.slug,
			token: params.token
		});

		if (!result.ok) {
			return fail(result.status, {
				notFound: result.status === 404,
				error: result.error
			});
		}

		return {
			unsubscribed: true,
			group: result.group,
			returnHref: result.returnHref,
			returnLabel: result.returnLabel
		};
	}
};
