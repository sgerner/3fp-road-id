import { verifyCronRequest } from '#lib/server/cronAuth';
import { json } from '@sveltejs/kit';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

const RETENTION_DAYS = 21;

async function handleCron(request) {
	const verified = await verifyCronRequest(request, 'storage_media_dedupe');
	if (!verified) {
		return json({ error: 'Unauthorized cron request' }, { status: 401 });
	}

	const supabase = createServiceSupabaseClient();
	if (!supabase) {
		return json({ error: 'Supabase service role is not configured.' }, { status: 500 });
	}

	const { data, error } = await supabase.rpc('cleanup_storage_unreferenced_objects', {
		retention_days: RETENTION_DAYS,
		dry_run: false
	});

	if (error) {
		throw error;
	}

	return json({
		data: data || {
			dry_run: false,
			candidate_objects: 0,
			deleted_objects: 0,
			deleted_asset_rows: 0,
			reclaimed_bytes: 0,
			retention_days: RETENTION_DAYS
		}
	});
}

export async function GET({ request }) {
	return handleCron(request);
}

export async function POST({ request }) {
	return handleCron(request);
}
