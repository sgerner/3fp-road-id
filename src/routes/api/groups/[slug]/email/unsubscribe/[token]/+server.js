import {
	MEMBER_UNSUBSCRIBE_TOKEN_PREFIX,
	applyMemberGroupCampaignOptOut,
	verifyMemberCampaignUnsubscribeToken
} from '#lib/server/emailUnsubscribeTokens';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

const SUBSCRIBER_UUID_REGEX = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function unsubscribePage(title, body, status = 200) {
	return new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font-family:system-ui;padding:3rem;max-width:40rem;margin:auto"><h1>${title}</h1>${body}</body></html>`,
		{
			status,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'private, no-store',
				'referrer-policy': 'no-referrer'
			}
		}
	);
}

export function GET({ params }) {
	const token = String(params.token || '');
	const isMemberToken = token.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX);
	if (isMemberToken) {
		const verified = verifyMemberCampaignUnsubscribeToken(token, {
			expectedGroupSlug: params.slug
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

	if (!SUBSCRIBER_UUID_REGEX.test(token)) {
		return unsubscribePage(
			'Invalid unsubscribe link',
			'<p>This link is invalid or expired.</p>',
			404
		);
	}

	return unsubscribePage(
		'Unsubscribe from group emails',
		'<p>Confirm that you want to stop receiving newsletter emails from this group.</p><form method="post"><button type="submit">Unsubscribe</button></form>'
	);
}

export async function POST({ params }) {
	const token = String(params.token || '');
	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
	}

	if (token.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX)) {
		const verified = verifyMemberCampaignUnsubscribeToken(token, {
			expectedGroupSlug: params.slug
		});
		if (!verified.valid || !verified.groupId) {
			return unsubscribePage(
				'Invalid unsubscribe link',
				'<p>This link is invalid or expired.</p>',
				404
			);
		}

		const { data: group, error: groupError } = await serviceSupabase
			.from('groups')
			.select('id,slug')
			.eq('id', verified.groupId)
			.eq('slug', params.slug)
			.maybeSingle();
		if (groupError) {
			return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
		}
		if (!group?.id) {
			return unsubscribePage(
				'Invalid unsubscribe link',
				'<p>This link is invalid or expired.</p>',
				404
			);
		}

		if (verified.userId) {
			const { data: profile, error: profileError } = await serviceSupabase
				.from('profiles')
				.select('user_id,metadata')
				.eq('user_id', verified.userId)
				.maybeSingle();
			if (profileError) {
				return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
			}
			const metadata = applyMemberGroupCampaignOptOut(profile?.metadata, group.id);
			const { error: upsertError } = await serviceSupabase.from('profiles').upsert(
				{
					user_id: verified.userId,
					metadata
				},
				{ onConflict: 'user_id' }
			);
			if (upsertError) {
				return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
			}
		}

		if (verified.email) {
			const now = new Date().toISOString();
			await serviceSupabase
				.from('group_email_subscribers')
				.update({ status: 'unsubscribed', unsubscribed_at: now, updated_at: now })
				.eq('group_id', group.id)
				.eq('email', verified.email);
		}

		return unsubscribePage(
			'You’re unsubscribed',
			'<p>You will no longer receive newsletter and campaign emails from this group.</p>'
		);
	}

	if (!SUBSCRIBER_UUID_REGEX.test(token)) {
		return unsubscribePage(
			'Invalid unsubscribe link',
			'<p>This link is invalid or expired.</p>',
			404
		);
	}

	const now = new Date().toISOString();
	const { data, error: updateError } = await serviceSupabase
		.from('group_email_subscribers')
		.update({ status: 'unsubscribed', unsubscribed_at: now, updated_at: now })
		.eq('unsubscribe_token', token)
		.select('id')
		.maybeSingle();
	if (updateError) {
		return unsubscribePage('Unsubscribe is unavailable', '<p>Please try again later.</p>', 503);
	}
	if (!data) {
		return unsubscribePage(
			'Invalid unsubscribe link',
			'<p>This link is invalid or expired.</p>',
			404
		);
	}
	return unsubscribePage(
		'You’re unsubscribed',
		'<p>You will no longer receive newsletter emails from this group.</p>'
	);
}
