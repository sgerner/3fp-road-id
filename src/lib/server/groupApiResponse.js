import { json } from '@sveltejs/kit';

const DEFAULT_GROUP_API_HEADERS = { 'cache-control': 'private, no-store' };

/**
 * @param {any} result
 * @param {number} [successStatus]
 * @param {HeadersInit} [headers]
 */
export function respond(result, successStatus = 200, headers = undefined) {
	const status = !result?.ok ? result?.status || 500 : successStatus;
	const mergedHeaders = new Headers(DEFAULT_GROUP_API_HEADERS);
	if (headers) {
		const extra = new Headers(headers);
		for (const [key, value] of extra.entries()) {
			mergedHeaders.set(key, value);
		}
	}
	const init = { status, headers: mergedHeaders };
	if (!result?.ok) {
		return json({ error: result?.error || 'Request failed.' }, init);
	}
	return json({ data: result.data }, init);
}
