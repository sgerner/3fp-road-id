import { json } from '@sveltejs/kit';

/**
 * @param {any} result
 * @param {number} [successStatus]
 * @param {HeadersInit} [headers]
 */
export function respond(result, successStatus = 200, headers = undefined) {
	const status = !result?.ok ? result?.status || 500 : successStatus;
	const init = headers ? { status, headers } : { status };
	if (!result?.ok) {
		return json({ error: result?.error || 'Request failed.' }, init);
	}
	return json({ data: result.data }, init);
}
