import { verifyCronRequest } from '#lib/server/cronAuth';
import { json } from '@sveltejs/kit';
import { runScheduledPrintfulSync } from '#lib/server/merch';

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
	if (!(await verifyCronRequest(request, 'merch_sync_printful'))) {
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
