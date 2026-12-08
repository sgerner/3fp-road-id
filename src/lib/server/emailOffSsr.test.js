import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path, { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = ""; export const SUPABASE_SERVICE_ROLE_KEY = ""; export const TRUST_PROXY = ""; export const TRUST_PROXY_PLATFORM = "";'
			};
		}
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false;'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file:')
		) {
			return nextResolve(`${specifier}.js`, context);
		}
		return nextResolve(specifier, context);
	}
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const appHtmlPath = resolve(repoRoot, 'src/app.html');
const appHtmlTemplate = readFileSync(appHtmlPath, 'utf8');

const { handle: serverHandle } = await import('../../hooks.server.js');

/**
 * Renders `src/app.html` with the given head and body fragments, mirroring SvelteKit's template substitution.
 *
 * @param {string} bodyHtml
 * @param {string} [headHtml]
 * @returns {string}
 */
function renderAppTemplate(bodyHtml, headHtml = '<title>3 Feet Please</title>') {
	return appHtmlTemplate
		.replaceAll('%sveltekit.assets%', '')
		.replace('%sveltekit.head%', headHtml)
		.replace('%sveltekit.body%', bodyHtml);
}

/**
 * Builds a minimal RequestEvent for exercising `src/hooks.server.js`.
 *
 * @param {string} urlString
 * @param {string} routeId
 * @returns {any}
 */
function createSsrEvent(urlString, routeId) {
	const url = new URL(urlString);
	const request = new Request(urlString, {
		method: 'GET',
		headers: {
			host: url.host,
			'x-forwarded-proto': url.protocol.replace(/:$/, '')
		}
	});
	return {
		url,
		request,
		route: { id: routeId },
		locals: {},
		getClientAddress: () => '127.0.0.1'
	};
}

test('src/app.html wraps the SvelteKit body mount element in Cloudflare email_off comments while preserving hover preloading', () => {
	assert.match(
		appHtmlTemplate,
		/<body[^>]*\bdata-sveltekit-preload-data="hover"[^>]*>/,
		'Expected <body> to keep data-sveltekit-preload-data="hover"'
	);
	assert.match(
		appHtmlTemplate,
		/<!--email_off-->\s*<div style="display: contents"[^>]*>%sveltekit\.body%<\/div>\s*<!--\/email_off-->/,
		'Expected <!--email_off--> and <!--/email_off--> to wrap <div style="display: contents"> outside %sveltekit.body%'
	);
});

test('hooks.server.js emits SSR HTML wrapped in email_off markers without altering status codes or security headers', async () => {
	const testCases = [
		{
			url: 'https://3fp.org/',
			routeId: '/',
			bodyHtml: '<a href="mailto:hi@3fp.org" aria-label="Email 3 Feet Please">Email</a>',
			expectedEmailHref: 'mailto:hi@3fp.org',
			expectedCacheControl: null
		},
		{
			url: 'https://3fp.org/learn/safe-passing-laws',
			routeId: '/learn/safe-passing-laws',
			bodyHtml:
				'<a href="mailto:hi@3fp.org?subject=Safe-Passing%20Law%20Directory%20Update">Report a statute update</a>',
			expectedEmailHref: 'mailto:hi@3fp.org?subject=Safe-Passing%20Law%20Directory%20Update',
			expectedCacheControl: null
		},
		{
			url: 'https://3fp.org/privacy',
			routeId: '/privacy',
			bodyHtml: '<a href="mailto:hi@3fp.org">hi@3fp.org</a>',
			expectedEmailHref: 'mailto:hi@3fp.org',
			expectedCacheControl: null
		},
		{
			url: 'https://3fp.org/biketempe/join',
			routeId: '/[siteSlug]/join',
			bodyHtml: '<a href="mailto:info@biketempe.org"><span>info@biketempe.org</span></a>',
			expectedEmailHref: 'mailto:info@biketempe.org',
			expectedCacheControl: 'private, no-store'
		}
	];

	for (const tc of testCases) {
		const event = createSsrEvent(tc.url, tc.routeId);
		const response = await serverHandle({
			event,
			resolve: async () =>
				new Response(renderAppTemplate(tc.bodyHtml), {
					status: 200,
					headers: { 'content-type': 'text/html; charset=utf-8' }
				})
		});

		assert.equal(response.status, 200, `Expected HTTP 200 for ${tc.url}`);
		assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
		assert.match(
			String(response.headers.get('content-security-policy') || ''),
			/frame-ancestors 'self'/
		);
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
		assert.ok(
			response.headers.get('permissions-policy'),
			`Expected permissions-policy header on ${tc.url}`
		);
		assert.ok(
			response.headers.get('strict-transport-security'),
			`Expected HSTS header on HTTPS ${tc.url}`
		);
		if (tc.expectedCacheControl) {
			assert.equal(response.headers.get('cache-control'), tc.expectedCacheControl);
		}

		const html = await response.text();
		const openMarkerIndex = html.indexOf('<!--email_off-->');
		const mountDivIndex = html.indexOf('<div style="display: contents"');
		const emailIndex = html.indexOf(tc.expectedEmailHref);
		const closeMarkerIndex = html.indexOf('<!--/email_off-->');

		assert.ok(openMarkerIndex !== -1, `Expected <!--email_off--> in SSR HTML for ${tc.url}`);
		assert.ok(
			mountDivIndex > openMarkerIndex,
			`Expected mount div after <!--email_off--> for ${tc.url}`
		);
		assert.ok(
			emailIndex > mountDivIndex,
			`Expected intact mailto link inside mount div for ${tc.url}`
		);
		assert.ok(
			closeMarkerIndex > emailIndex,
			`Expected <!--/email_off--> after mount div for ${tc.url}`
		);
		assert.ok(
			!html.includes('/cdn-cgi/l/email-protection'),
			`Expected zero /cdn-cgi/l/email-protection paths for ${tc.url}`
		);
		assert.ok(!html.includes('__cf_email__'), `Expected zero __cf_email__ spans for ${tc.url}`);
	}
});
