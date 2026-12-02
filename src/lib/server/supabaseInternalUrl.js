function normalizeOrigin(rawUrl) {
	const value = String(rawUrl || '').trim();
	if (!value) return '';
	try {
		return new URL(value).origin;
	} catch {
		return '';
	}
}

export function rewriteSupabaseRequestUrl(rawUrl, publicUrl, internalUrl) {
	const publicOrigin = normalizeOrigin(publicUrl);
	const internalOrigin = normalizeOrigin(internalUrl);
	if (!publicOrigin || !internalOrigin || publicOrigin === internalOrigin) {
		return rawUrl;
	}

	try {
		const parsed = new URL(String(rawUrl));
		if (parsed.origin !== publicOrigin) return rawUrl;
		return `${internalOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch {
		return rawUrl;
	}
}

/**
 * @param {{ publicUrl?: string, internalUrl?: string, baseFetch?: typeof fetch }} [options]
 */
export function createInternalSupabaseFetch({ publicUrl, internalUrl, baseFetch = fetch } = {}) {
	const publicOrigin = normalizeOrigin(publicUrl);
	const internalOrigin = normalizeOrigin(internalUrl);
	if (!publicOrigin || !internalOrigin || publicOrigin === internalOrigin) {
		return undefined;
	}

	return (input, init) => {
		if (typeof input === 'string' || input instanceof URL) {
			const rewritten = rewriteSupabaseRequestUrl(String(input), publicOrigin, internalOrigin);
			return baseFetch(rewritten, init);
		}
		if (input instanceof Request) {
			const rewritten = rewriteSupabaseRequestUrl(input.url, publicOrigin, internalOrigin);
			if (rewritten !== input.url) {
				return baseFetch(new Request(rewritten, input), init);
			}
		}
		return baseFetch(input, init);
	};
}
