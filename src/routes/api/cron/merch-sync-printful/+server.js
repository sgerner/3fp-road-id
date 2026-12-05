import { json } from '@sveltejs/kit';
import { getCronSecretVerifier } from '#lib/server/activities';
import {
	rotatePrintfulTokensForStore,
	runScheduledPrintfulSync,
	syncPrintfulCatalogForStore
} from '#lib/server/merch';

async function isAuthorized(request) {
	const providedSecret =
		request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		request.headers.get('x-cron-secret') ||
		request.headers.get('x-vercel-cron-secret') ||
		'';
	if (!providedSecret) return false;
	return getCronSecretVerifier('merch_sync_printful', providedSecret);
}

/**
 * @param {Request} request
 */
async function parseOptionalJsonBody(request) {
	const contentType = request.headers.get('content-type') || '';
	if (!contentType.toLowerCase().includes('application/json')) return {};
	try {
		const raw = await request.text();
		if (!raw.trim()) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export async function POST({ request, fetch }) {
	if (!(await isAuthorized(request))) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const payload = await parseOptionalJsonBody(request);
	const storeId = typeof payload.storeId === 'string' ? payload.storeId.trim() : '';
	const storeSlug = typeof payload.storeSlug === 'string' ? payload.storeSlug.trim() : '';

	try {
		const summary = await runScheduledPrintfulSync({
			storeId: storeId || null,
			storeSlug: storeSlug || null,
			fetchImpl: fetch
		});
		return json(summary, { status: summary.ok ? 200 : 502 });
	} catch (error) {
		return json(
			{
				ok: false,
				error: error?.message || 'Unable to run scheduled Printful sync.'
			},
			{ status: 500 }
		);
	}
}

export { rotatePrintfulTokensForStore as _rotatePrintfulTokensForStore };
export { syncPrintfulCatalogForStore as _syncPrintfulCatalogForStore };
