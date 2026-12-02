const BASE_SECURITY_HEADERS = Object.freeze({
	'x-content-type-options': 'nosniff',
	'referrer-policy': 'strict-origin-when-cross-origin',
	'permissions-policy':
		'camera=(), geolocation=(), microphone=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()',
	'x-dns-prefetch-control': 'off',
	'x-permitted-cross-domain-policies': 'none'
});

/**
 * Check whether a request pathname belongs to the embeddable `/ride/widget/frame` route
 * (`/ride/widget/frame` or `/ride/widget/frame/*`), excluding sibling prefixes such as
 * `/ride/widget` or `/ride/widget/framework`.
 * @param {string | null | undefined} pathname
 */
export function isEmbeddableWidgetFramePath(pathname) {
	const normalized = String(pathname || '/').trim() || '/';
	return normalized === '/ride/widget/frame' || normalized.startsWith('/ride/widget/frame/');
}

/**
 * Apply shared response security headers and route-specific framing headers.
 * Coordinated across Farin Caddy (`ops/farin/Caddyfile.fragment`), #170, and #190 so
 * SvelteKit is the single owner of security and framing headers on `3fp.org` and `www.3fp.org`.
 * @param {Headers} headers
 * @param {string | null | undefined} pathname
 * @param {{ protocol?: string, forwardedProto?: string }} [options]
 */
export function applySecurityAndFramingHeaders(
	headers,
	pathname,
	{ protocol = '', forwardedProto = '' } = {}
) {
	for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) {
		if (!headers.has(name)) headers.set(name, value);
	}

	if (isEmbeddableWidgetFramePath(pathname)) {
		headers.delete('x-frame-options');
		const existingCsp = headers.get('content-security-policy');
		if (existingCsp) {
			const directives = existingCsp
				.split(';')
				.map((directive) => directive.trim())
				.filter((directive) => directive && !/^frame-ancestors\b/i.test(directive));
			directives.push('frame-ancestors *');
			headers.set('content-security-policy', directives.join('; '));
		} else {
			headers.set('content-security-policy', 'frame-ancestors *');
		}
	} else {
		if (!headers.has('x-frame-options')) {
			headers.set('x-frame-options', 'SAMEORIGIN');
		}
		const existingCsp = headers.get('content-security-policy');
		if (!existingCsp || !/(?:^|;)\s*frame-ancestors\b/i.test(existingCsp)) {
			headers.append('content-security-policy', "frame-ancestors 'self'");
		}
	}

	const normalizedForwardedProto = String(forwardedProto || '')
		.split(',')[0]
		?.trim()
		.toLowerCase();
	if (protocol === 'https:' || normalizedForwardedProto === 'https') {
		headers.set('strict-transport-security', 'max-age=31536000');
	}
}
