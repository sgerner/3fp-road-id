import { verifyCronRequest } from '#lib/server/cronAuth';
import { json } from '@sveltejs/kit';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import { getGroupNewsServiceClient, processQueuedGroupUpdateEmails } from '#lib/server/groupNews';

export async function POST(event) {
	const verified = await verifyCronRequest(event.request, 'group_update_emails');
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
