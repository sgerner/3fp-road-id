import { json } from '@sveltejs/kit';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import { getCronSecretVerifier } from '#lib/server/activities';
import { getGroupNewsServiceClient, processQueuedGroupUpdateEmails } from '#lib/server/groupNews';

export async function POST(event) {
	const providedSecret =
		event.request.headers.get('x-cron-secret') ||
		event.request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		'';
	const verified = await getCronSecretVerifier('group_update_emails', providedSecret);
	if (!verified) return json({ error: 'Unauthorized cron request' }, { status: 401 });

	const supabase = getGroupNewsServiceClient();
	if (!supabase) {
		return json({ error: 'Service client unavailable' }, { status: 500 });
	}

	try {
		const data = await processQueuedGroupUpdateEmails(supabase, {
			sendEmail,
			fetch: event.fetch
		});
		return json({ data });
	} catch (campaignError) {
		console.error('Unable to process queued group update emails', campaignError);
		return json(
			{ error: campaignError?.message || 'Unable to process queued group update emails.' },
			{ status: 500 }
		);
	}
}
