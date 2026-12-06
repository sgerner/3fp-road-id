import { MEMBERSHIP_HANDOFF_QUERY_PARAM } from '#lib/groups/membershipHandoff';
import {
	shouldSkipMicrositeRouting,
	extractMicrositeSlugFromHostname,
	normalizeHostname
} from '#lib/microsites/host';
import { lookupCustomDomainMicrositeSlug } from '#lib/server/micrositeRouting';
import { applySecurityAndFramingHeaders } from '#lib/server/securityHeaders.js';
import { resolveVisitorLocation, shouldSkipVisitorLocation } from '#lib/server/visitorLocation';

const redirectCodes = new Set([
	'1NOS2hP3',
	'3feetpls',
	'49y051AL',
	'7TdxihGT',
	'87EzrSTD',
	'8mXja9Bi',
	'brbWc9Wt',
	'cgebSvLJ',
	'cIiYtomM',
	'f4nA6gQ9',
	'GoLFpbz7',
	'GykzHI7g',
	'hw87evAy',
	'J6p2LDn0',
	'kb1DlLij',
	'L3UROZDC',
	'LBsLxXfT',
	'LIiNAkPh',
	'LIKdWjDp',
	'mhEWnzsw',
	'mlzSKnFF',
	'mSlveUhE',
	'N3q1WvT7',
	'OzwFh9wJ',
	'qM540UyA',
	'R9PnlNMv',
	'RoIwoKOp',
	't04XPKxh',
	't2vz0k3w',
	'v7FbGYwz',
	'YdXQh5Ho',
	'YpIDE3Lz',
	'ZCwL6ysl'
]);

const MUTATING_FORM_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FORM_CONTENT_TYPES = [
	'application/x-www-form-urlencoded',
	'multipart/form-data',
	'text/plain'
];

function isFormContentType(contentType) {
	const type = String(contentType || '')
		.split(';', 1)[0]
		.trim()
		.toLowerCase();
	return FORM_CONTENT_TYPES.includes(type);
}

function isOriginlessFormWebhookAllowed(event, pathname) {
	if (event.request.method !== 'POST') return false;
	const requestOrigin = event.request.headers.get('origin');
	if (requestOrigin && requestOrigin !== event.url.origin) return false;
	if (event.route.id === '/api/groups/[slug]/email/unsubscribe/[token]') return true;
	if (/^\/api\/groups\/[^/]+\/email\/unsubscribe\/[^/]+\/?$/.test(pathname)) return true;
	if (pathname.startsWith('/api/webhooks/signalwire')) return true;
	return false;
}

function firstHeaderValue(value) {
	return String(value || '')
		.split(',')[0]
		?.trim();
}

function resolveRequestHostname(event) {
	const headers = event.request.headers;
	const requestUrlHostname = normalizeHostname(event.url.hostname);
	if (requestUrlHostname) return requestUrlHostname;

	const hostHeader = normalizeHostname(firstHeaderValue(headers.get('host')));
	if (hostHeader) return hostHeader;

	return normalizeHostname(event.url.hostname);
}

export const handle = async ({ event, resolve }) => {
	const pathname = event.url.pathname || '/';
	const forwardedProto = firstHeaderValue(event.request.headers?.get('x-forwarded-proto'));
	const isProductionRuntime = Boolean(
		import.meta.env?.PROD || process.env.NODE_ENV === 'production'
	);

	if (isProductionRuntime && MUTATING_FORM_METHODS.has(event.request.method)) {
		const contentType = event.request.headers.get('content-type');
		const requestOrigin = event.request.headers.get('origin');
		if (
			(!contentType || isFormContentType(contentType)) &&
			requestOrigin !== event.url.origin &&
			!isOriginlessFormWebhookAllowed(event, pathname)
		) {
			const message = `Cross-site ${event.request.method} form submissions are forbidden`;
			const csrfResponse =
				event.request.headers.get('accept') === 'application/json'
					? Response.json({ message }, { status: 403 })
					: new Response(message, {
							status: 403,
							headers: { 'content-type': 'text/plain; charset=utf-8' }
						});
			applySecurityAndFramingHeaders(csrfResponse.headers, pathname, {
				protocol: event.url.protocol,
				forwardedProto
			});
			return csrfResponse;
		}
	}

	const path = pathname.slice(1); // remove leading slash
	if (redirectCodes.has(path)) {
		const redirectResponse = new Response(null, {
			status: 301,
			headers: { location: `/roadid/${path}` }
		});
		applySecurityAndFramingHeaders(redirectResponse.headers, pathname, {
			protocol: event.url.protocol,
			forwardedProto
		});
		return redirectResponse;
	}

	const normalizedHost = resolveRequestHostname(event);
	const skipMicrositeRouting = shouldSkipMicrositeRouting(pathname);
	const slugFromSubdomain = skipMicrositeRouting
		? ''
		: extractMicrositeSlugFromHostname(normalizedHost);
	const slugFromCustomDomain =
		!slugFromSubdomain && !skipMicrositeRouting
			? await lookupCustomDomainMicrositeSlug(normalizedHost)
			: '';
	const micrositeSlug = slugFromSubdomain || slugFromCustomDomain;

	if (micrositeSlug) {
		event.locals.micrositeSlug = micrositeSlug;
		event.locals.micrositePublicPathname = pathname;
		event.locals.visitorLocation = null;
	} else if (!shouldSkipVisitorLocation(event, { micrositeSlug })) {
		event.locals.visitorLocation = await resolveVisitorLocation(event);
	} else {
		event.locals.visitorLocation = null;
	}

	const response = await resolve(event);
	const routeId = event.route.id;
	const hasMembershipHandoff = event.url.searchParams.has(MEMBERSHIP_HANDOFF_QUERY_PARAM);
	const isMicrositeJoinPath =
		Boolean(micrositeSlug) && (pathname === '/join' || pathname.startsWith('/join/'));
	const isMembershipPath = /^\/(?:api\/)?groups\/[^/]+\/membership(?:\/|$)/.test(pathname);
	if (
		routeId === '/auth/confirm' ||
		routeId === '/profile' ||
		routeId === '/roadid/[code]' ||
		routeId === '/api/v1/code/[code]' ||
		routeId === '/api/v1/code/[code]/claim' ||
		routeId?.startsWith('/api/v1/road-id-profile') ||
		routeId === '/api/groups/[slug]/email/unsubscribe/[token]' ||
		hasMembershipHandoff
	) {
		response.headers.set('cache-control', 'private, no-store');
		response.headers.set('referrer-policy', 'no-referrer');
	}
	if (
		routeId === '/groups/[slug]/email/unsubscribe/[token]' ||
		routeId === '/groups/[slug]/manage/membership/unsubscribe-owner-payments'
	) {
		response.headers.set('cache-control', 'private, no-store');
		response.headers.set('referrer-policy', 'same-origin');
	}
	if (
		routeId === '/api/auth/session' ||
		routeId === '/api/v1/auth/login' ||
		routeId === '/groups/[slug]/membership' ||
		routeId === '/[siteSlug]/join' ||
		routeId?.startsWith('/api/groups/[slug]/membership') ||
		isMembershipPath ||
		isMicrositeJoinPath
	) {
		response.headers.set('cache-control', 'private, no-store');
	}
	applySecurityAndFramingHeaders(response.headers, pathname, {
		protocol: event.url.protocol,
		forwardedProto
	});

	return response;
};
