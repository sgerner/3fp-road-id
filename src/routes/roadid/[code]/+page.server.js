/**
 * Parses an HTTP Retry-After header (seconds or HTTP-date) into positive integer seconds.
 *
 * @param {string | null | undefined} value
 * @returns {number | null}
 */
function parseRetryAfterSeconds(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number.parseInt(trimmed, 10);
		return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
	}
	const timestamp = Date.parse(trimmed);
	if (!Number.isFinite(timestamp)) return null;
	const deltaSeconds = Math.ceil((timestamp - Date.now()) / 1000);
	return deltaSeconds > 0 ? deltaSeconds : 1;
}

export async function load({ params, fetch, cookies }) {
	// Ensure SvelteKit forwards the verified session cookie to the internal lookup endpoint on SSR.
	cookies.get('sb_session');

	const { code } = params;
	let response;
	try {
		response = await fetch(`/api/v1/code/${encodeURIComponent(code)}`);
	} catch {
		return {
			lookupStatus: 'unavailable',
			notFound: false,
			retryAfterSeconds: null,
			qrData: null,
			code
		};
	}

	if (response.status === 404) {
		return {
			lookupStatus: 'not_found',
			notFound: true,
			retryAfterSeconds: null,
			qrData: null,
			code
		};
	}

	if (response.status === 429) {
		return {
			lookupStatus: 'rate_limited',
			notFound: false,
			retryAfterSeconds: parseRetryAfterSeconds(response.headers?.get('retry-after')),
			qrData: null,
			code
		};
	}

	if (!response.ok) {
		return {
			lookupStatus: 'unavailable',
			notFound: false,
			retryAfterSeconds: null,
			qrData: null,
			code
		};
	}

	let res;
	try {
		res = await response.json();
	} catch {
		return {
			lookupStatus: 'unavailable',
			notFound: false,
			retryAfterSeconds: null,
			qrData: null,
			code
		};
	}

	if (!res || typeof res !== 'object' || res.error) {
		return {
			lookupStatus: 'unavailable',
			notFound: false,
			retryAfterSeconds: null,
			qrData: null,
			code
		};
	}

	return {
		lookupStatus: 'ok',
		notFound: false,
		retryAfterSeconds: null,
		qrData: res,
		code
	};
}
