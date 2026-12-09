import { json } from '@sveltejs/kit';
import { getCronSecretVerifier } from '#lib/server/activities';
import { syncPrintfulCatalogForStore } from '#lib/server/merch';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

async function verifyCronRequest(request) {
	const providedSecret =
		request.headers.get('x-cron-secret') ||
		request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		request.headers.get('x-vercel-secret') ||
		'';
	if (!providedSecret) return false;
	return getCronSecretVerifier('merch_sync_printful', providedSecret);
}

async function handleCron(request) {
	const verified = await verifyCronRequest(request);
	if (!verified) {
		return json({ error: 'Unauthorized cron request' }, { status: 401 });
	}

	const supabase = createServiceSupabaseClient();
	if (!supabase) {
		return json({ error: 'Supabase service role is not configured.' }, { status: 500 });
	}

	const { data: stores, error } = await supabase
		.from('merch_stores')
		.select('id, slug, printful_store_id')
		.eq('printful_sync_enabled', true)
		.not('printful_store_id', 'is', null);

	if (error) {
		return json({ error: error.message || 'Unable to load Printful stores.' }, { status: 500 });
	}

	const results = [];
	for (const store of stores ?? []) {
		try {
			const synced = await syncPrintfulCatalogForStore({ storeId: store.id });
			results.push({ storeId: store.id, slug: store.slug, ok: true, synced });
		} catch (syncError) {
			results.push({
				storeId: store.id,
				slug: store.slug,
				ok: false,
				error: syncError?.message || 'Printful sync failed.'
			});
		}
	}

	return json({
		ok: results.every((entry) => entry.ok),
		syncedStores: results.length,
		results
	});
}

export async function GET({ request }) {
	return handleCron(request);
}

export async function POST({ request }) {
	return handleCron(request);
}
