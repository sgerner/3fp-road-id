import { createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { json } from '@sveltejs/kit';
export { isSafeInternalPath } from '../security/navigation.js';

const rateLimitBuckets = new Map();
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
let nextRateLimitSweepAt = 0;

/**
 * Cloudflare's published IPv4 and IPv6 reverse-proxy ranges, matching Farin's
 * host Caddy `trusted_proxies` configuration.
 */
export const CLOUDFLARE_PROXY_CIDRS = Object.freeze([
	'173.245.48.0/20',
	'103.21.244.0/22',
	'103.22.200.0/22',
	'103.31.4.0/22',
	'141.101.64.0/18',
	'108.162.192.0/18',
	'190.93.240.0/20',
	'188.114.96.0/20',
	'197.234.240.0/22',
	'198.41.128.0/17',
	'162.158.0.0/15',
	'104.16.0.0/13',
	'104.24.0.0/14',
	'172.64.0.0/13',
	'131.0.72.0/22',
	'2400:cb00::/32',
	'2606:4700::/32',
	'2803:f800::/32',
	'2405:b500::/32',
	'2405:8100::/32',
	'2a06:98c0::/29',
	'2c0f:f248::/32'
]);

const customProxyBlockListCache = new Map();
const MAX_PROXY_BLOCKLIST_CACHE = 16;
let defaultTrustedProxyBlockList = null;

function cleanText(value) {
	return value === null || value === undefined ? '' : String(value).trim();
}

/**
 * Normalize an IPv4 or IPv6 address (including IPv4-mapped IPv6 forms) into a
 * canonical string for rate-limit buckets and geolocation checks.
 *
 * @param {any} value
 * @returns {string}
 */
export function normalizeIpAddress(value) {
	let candidate = cleanText(value);
	if (!candidate) return '';

	if (candidate.startsWith('[')) {
		const bracketMatch = candidate.match(/^\[([^\]]+)\](?::\d+)?$/);
		if (!bracketMatch) return '';
		candidate = bracketMatch[1];
	} else {
		const ipv4PortMatch = candidate.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
		if (ipv4PortMatch) {
			candidate = ipv4PortMatch[1];
		}
	}

	const zoneIndex = candidate.indexOf('%');
	if (zoneIndex !== -1) {
		candidate = candidate.slice(0, zoneIndex);
	}

	const family = isIP(candidate);
	if (family === 4) {
		return candidate;
	}
	if (family !== 6) {
		return '';
	}

	const lower = candidate.toLowerCase();
	const dottedMapped = lower.match(/(?:^|:)ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (dottedMapped && isIP(dottedMapped[1]) === 4) {
		const prefix = lower.slice(0, lower.lastIndexOf('ffff:')).split(':').filter(Boolean);
		if (prefix.length <= 5 && prefix.every((part) => /^0+$/.test(part))) {
			return dottedMapped[1];
		}
	}

	let canonical = lower;
	try {
		canonical = new URL(`http://[${lower}]/`).hostname.slice(1, -1).toLowerCase();
	} catch {
		canonical = lower;
	}

	const hexMapped = canonical.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (hexMapped) {
		const high = Number.parseInt(hexMapped[1], 16);
		const low = Number.parseInt(hexMapped[2], 16);
		return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
	}

	return canonical;
}

function parseXffDepth(value) {
	const parsed = Number.parseInt(cleanText(value), 10);
	return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function readEventHeader(event, name) {
	const fromRequest = event?.request?.headers?.get?.(name);
	if (fromRequest !== null && fromRequest !== undefined && cleanText(fromRequest)) {
		return cleanText(fromRequest);
	}
	const rawHeaders = event?.platform?.req?.headers;
	if (!rawHeaders || typeof rawHeaders !== 'object') return '';
	const rawValue = rawHeaders[name.toLowerCase()];
	if (Array.isArray(rawValue)) {
		return cleanText(rawValue.join(', '));
	}
	return cleanText(rawValue);
}

function splitForwardedHeader(headerValue) {
	const raw = cleanText(headerValue);
	if (!raw) return [];
	return raw
		.split(',')
		.map((part) => cleanText(part))
		.filter(Boolean);
}

function extractForwardedIp(headerValue, depth) {
	const parts = splitForwardedHeader(headerValue);
	if (!parts.length) return '';
	const startIndex = parts.length >= depth ? parts.length - depth : parts.length - 1;
	for (let index = startIndex; index < parts.length; index += 1) {
		const normalized = normalizeIpAddress(parts[index]);
		if (normalized) return normalized;
	}
	return '';
}

function buildTrustedProxyBlockList(entries) {
	const blockList = new BlockList();
	for (const rawEntry of entries) {
		const entry = cleanText(rawEntry);
		if (!entry) continue;
		const slashIndex = entry.indexOf('/');
		if (slashIndex === -1) {
			const normalized = normalizeIpAddress(entry);
			const family = isIP(normalized);
			if (family === 4 || family === 6) {
				blockList.addAddress(normalized, family === 4 ? 'ipv4' : 'ipv6');
			}
			continue;
		}
		const network = normalizeIpAddress(entry.slice(0, slashIndex));
		const prefix = Number.parseInt(entry.slice(slashIndex + 1), 10);
		const family = isIP(network);
		const maxPrefix = family === 4 ? 32 : family === 6 ? 128 : -1;
		if (maxPrefix > 0 && Number.isInteger(prefix) && prefix >= 0 && prefix <= maxPrefix) {
			blockList.addSubnet(network, prefix, family === 4 ? 'ipv4' : 'ipv6');
		}
	}
	return blockList;
}

function resolveTrustedProxyBlockList(options = {}) {
	const customSource = options?.trustedProxyCidrs ?? process.env.TRUSTED_PROXY_CIDRS;
	const customTokens = Array.isArray(customSource)
		? customSource.map((entry) => cleanText(entry)).filter(Boolean)
		: cleanText(customSource)
				.split(/[\s,]+/)
				.map((entry) => entry.trim())
				.filter(Boolean);

	if (!customTokens.length && !options?.replaceDefaultTrustedProxies) {
		if (!defaultTrustedProxyBlockList) {
			defaultTrustedProxyBlockList = buildTrustedProxyBlockList(CLOUDFLARE_PROXY_CIDRS);
		}
		return defaultTrustedProxyBlockList;
	}

	const replaceDefaults = Boolean(options?.replaceDefaultTrustedProxies);
	const cacheKey = `${replaceDefaults ? 'replace' : 'extend'}:${customTokens.join(',')}`;
	const cached = customProxyBlockListCache.get(cacheKey);
	if (cached) {
		customProxyBlockListCache.delete(cacheKey);
		customProxyBlockListCache.set(cacheKey, cached);
		return cached;
	}

	const combined = replaceDefaults ? customTokens : [...CLOUDFLARE_PROXY_CIDRS, ...customTokens];
	const built = buildTrustedProxyBlockList(combined);
	customProxyBlockListCache.set(cacheKey, built);
	while (customProxyBlockListCache.size > MAX_PROXY_BLOCKLIST_CACHE) {
		const oldestKey = customProxyBlockListCache.keys().next().value;
		if (oldestKey === undefined) break;
		customProxyBlockListCache.delete(oldestKey);
	}
	return built;
}

/**
 * Check whether an IP belongs to a trusted proxy hop (a private/internal proxy
 * or Cloudflare's published reverse-proxy ranges, plus any configured
 * `TRUSTED_PROXY_CIDRS`).
 *
 * @param {any} address
 * @param {{ trustedProxyCidrs?: string | string[], replaceDefaultTrustedProxies?: boolean }} [options]
 * @returns {boolean}
 */
export function isTrustedProxyIp(address, options = {}) {
	const normalized = normalizeIpAddress(address);
	if (!normalized) return false;
	if (isPrivateIp(normalized)) return true;
	const family = isIP(normalized);
	if (family !== 4 && family !== 6) return false;
	const blockList = resolveTrustedProxyBlockList(options);
	return blockList.check(normalized, family === 4 ? 'ipv4' : 'ipv6');
}

function extractValidatedForwardedIp(xffParts, depth, options = {}) {
	if (!xffParts.length) return '';
	let index = xffParts.length - 1;
	let current = normalizeIpAddress(xffParts[index]);
	if (!current) {
		return extractForwardedIp(xffParts.join(', '), 1);
	}
	const maxStepsLeft = Math.max(0, depth - 1);
	let stepsTaken = 0;
	while (stepsTaken < maxStepsLeft && index > 0) {
		if (!isTrustedProxyIp(current, options)) {
			break;
		}
		const previous = normalizeIpAddress(xffParts[index - 1]);
		if (!previous) {
			break;
		}
		index -= 1;
		current = previous;
		stepsTaken += 1;
	}
	return current;
}

function readSocketAddress(event) {
	const req = event?.platform?.req;
	if (!req || typeof req !== 'object') return '';
	return normalizeIpAddress(
		req.socket?.remoteAddress ||
			req.connection?.remoteAddress ||
			req.connection?.socket?.remoteAddress ||
			req.info?.remoteAddress
	);
}

/**
 * Determine whether edge geolocation/proxy headers (`cf-*`, `x-vercel-ip-*`,
 * `x-region-code`, etc.) came through a trusted proxy chain rather than a
 * direct public socket peer or a direct-to-Caddy caller bypassing Cloudflare.
 *
 * @param {any} event
 * @param {{ trustedProxyCidrs?: string | string[], replaceDefaultTrustedProxies?: boolean }} [options]
 * @returns {boolean}
 */
export function hasTrustedProxyHeaders(event, options = {}) {
	const hasNodeReq = Boolean(event?.platform?.req && typeof event.platform.req === 'object');
	if (!hasNodeReq) {
		return true;
	}
	const socketIp = readSocketAddress(event);
	if (socketIp && !isPrivateIp(socketIp)) {
		return false;
	}
	const xffParts = splitForwardedHeader(readEventHeader(event, 'x-forwarded-for'));
	if (xffParts.length > 0) {
		const lastHop = normalizeIpAddress(xffParts[xffParts.length - 1]);
		if (!lastHop || !isTrustedProxyIp(lastHop, options)) {
			return false;
		}
	}
	return true;
}

/**
 * Resolve and normalize a client IP address. Proxy headers (`cf-connecting-ip`,
 * `x-real-ip`, `x-forwarded-for`) are only read when the direct socket peer is
 * a verified private IP address, and multi-hop `x-forwarded-for` traversal only
 * steps left across verified trusted proxy hops (`isTrustedProxyIp`).
 *
 * @param {any} event
 * @param {{ xffDepth?: number | string, trustedProxyCidrs?: string | string[], replaceDefaultTrustedProxies?: boolean }} [options]
 * @returns {string}
 */
export function resolveClientAddress(event, options = {}) {
	const configuredDepth = options?.xffDepth ?? process.env.XFF_DEPTH;
	const xffDepth = parseXffDepth(configuredDepth);
	const hasNodeReq = Boolean(event?.platform?.req && typeof event.platform.req === 'object');
	const socketIp = hasNodeReq ? readSocketAddress(event) : '';

	if (socketIp && !isPrivateIp(socketIp)) {
		return socketIp;
	}

	if (socketIp) {
		const rawXff = readEventHeader(event, 'x-forwarded-for');
		const xffParts = splitForwardedHeader(rawXff);
		if (xffParts.length > 0) {
			const lastHop = normalizeIpAddress(xffParts[xffParts.length - 1]);
			if (!lastHop) {
				return socketIp;
			}
			if (!isTrustedProxyIp(lastHop, options)) {
				return lastHop;
			}
			if (xffDepth >= 2) {
				const xffResolved = extractValidatedForwardedIp(xffParts, xffDepth, options);
				if (xffResolved) return xffResolved;
			}
			try {
				const adapterAddress = cleanText(event?.getClientAddress?.());
				const normalizedAdapterIp = adapterAddress.includes(',')
					? extractForwardedIp(adapterAddress, xffDepth)
					: normalizeIpAddress(adapterAddress);
				if (
					normalizedAdapterIp &&
					normalizedAdapterIp !== socketIp &&
					normalizedAdapterIp !== lastHop
				) {
					return normalizedAdapterIp;
				}
			} catch {
				// Fall through when XFF_DEPTH exceeds hop count.
			}
			if (xffParts.length >= 2) {
				const cfConnectingIp = normalizeIpAddress(readEventHeader(event, 'cf-connecting-ip'));
				if (cfConnectingIp) return cfConnectingIp;
			}
			const realIp = normalizeIpAddress(readEventHeader(event, 'x-real-ip'));
			if (realIp) return realIp;
			const forwardedIp = extractValidatedForwardedIp(xffParts, xffDepth, options);
			if (forwardedIp) return forwardedIp;
			return socketIp;
		}

		try {
			const adapterAddress = cleanText(event?.getClientAddress?.());
			const normalizedAdapterIp = adapterAddress.includes(',')
				? extractForwardedIp(adapterAddress, xffDepth)
				: normalizeIpAddress(adapterAddress);
			if (normalizedAdapterIp && normalizedAdapterIp !== socketIp) {
				return normalizedAdapterIp;
			}
		} catch {
			// Fall through to proxy-header and socket peer resolution when XFF_DEPTH
			// exceeds the hop count (e.g. loopback probes without X-Forwarded-For).
		}

		const realIp = normalizeIpAddress(readEventHeader(event, 'x-real-ip'));
		if (realIp) return realIp;

		const cfConnectingIp = normalizeIpAddress(readEventHeader(event, 'cf-connecting-ip'));
		if (cfConnectingIp) return cfConnectingIp;

		return socketIp;
	}

	try {
		const address = cleanText(event?.getClientAddress?.());
		if (address) {
			const normalized = address.includes(',')
				? extractForwardedIp(address, xffDepth)
				: normalizeIpAddress(address);
			if (normalized) return normalized;
		}
	} catch {
		// Fall through to a shared bucket when the adapter cannot expose the
		// socket address. Forwarded headers are client-controlled on deployments
		// that do not explicitly strip them at the edge.
	}
	return 'unknown';
}

function evictExpiredRateLimitBuckets(now) {
	if (now >= nextRateLimitSweepAt) {
		nextRateLimitSweepAt = now + 30_000;
		for (const [key, bucket] of rateLimitBuckets) {
			if (bucket.resetAt <= now) rateLimitBuckets.delete(key);
		}
	}
	while (rateLimitBuckets.size > MAX_RATE_LIMIT_BUCKETS) {
		const oldestKey = rateLimitBuckets.keys().next().value;
		if (oldestKey === undefined) break;
		rateLimitBuckets.delete(oldestKey);
	}
}

/**
 * Best-effort per-instance rate limiting for public endpoints. Production
 * deployments should also enforce a distributed limit at the edge, but this
 * prevents a single instance from being trivially exhausted.
 *
 * @param {any} event
 * @param {{ name?: string, limit?: number, windowMs?: number, key?: string }} [options]
 */
export function enforceRateLimit(
	event,
	{ name = 'request', limit = 30, windowMs = 60_000, key = '' } = {}
) {
	const now = Date.now();
	const identifier = `${name}:${key || resolveClientAddress(event)}`;
	const current = rateLimitBuckets.get(identifier);
	const bucket =
		current && current.resetAt > now
			? current
			: { count: 0, resetAt: now + Math.max(1_000, windowMs) };
	bucket.count += 1;
	if (current) rateLimitBuckets.delete(identifier);
	rateLimitBuckets.set(identifier, bucket);
	evictExpiredRateLimitBuckets(now);

	if (bucket.count <= Math.max(1, limit)) return null;

	const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
	return json(
		{ error: 'Too many requests. Please try again later.' },
		{
			status: 429,
			headers: {
				'cache-control': 'no-store',
				'retry-after': String(retryAfter)
			}
		}
	);
}

/** @returns {Promise<{ok: true, value: Buffer} | {ok: false, status: number, error: string}>} */
export async function readRequestBytes(request, maxBytes) {
	const declaredLength = Number(request?.headers?.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		return { ok: false, status: 413, error: 'Request body is too large.' };
	}

	const readerFactory = request?.body?.getReader;
	if (typeof readerFactory === 'function') {
		const reader = request.body.getReader();
		const chunks = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = Buffer.from(value || []);
				total += chunk.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					return { ok: false, status: 413, error: 'Request body is too large.' };
				}
				chunks.push(chunk);
			}
			return { ok: true, value: Buffer.concat(chunks, total) };
		} catch {
			return { ok: false, status: 400, error: 'Unable to read request body.' };
		} finally {
			reader.releaseLock?.();
		}
	}

	let buffer;
	try {
		buffer = Buffer.from(await request.arrayBuffer());
	} catch {
		return { ok: false, status: 400, error: 'Unable to read request body.' };
	}
	if (buffer.byteLength > maxBytes) {
		return { ok: false, status: 413, error: 'Request body is too large.' };
	}
	return { ok: true, value: buffer };
}

/** @returns {Promise<{ok: true, value: string} | {ok: false, status: number, error: string}>} */
export async function readRawBody(request, { maxBytes = 256 * 1024 } = {}) {
	const result = await readRequestBytes(request, maxBytes);
	if (!result.ok) return result;
	return { ok: true, value: result.value.toString('utf8') };
}

/** @returns {Promise<{ok: true, value: any} | {ok: false, status: number, error: string}>} */
export async function readJsonBody(request, { maxBytes = 256 * 1024 } = {}) {
	const result = await readRawBody(request, { maxBytes });
	if (!result.ok) return result;

	try {
		return { ok: true, value: result.value ? JSON.parse(result.value) : null };
	} catch {
		return { ok: false, status: 400, error: 'Invalid JSON request body.' };
	}
}

/** @returns {Promise<{ok: true, value: FormData} | {ok: false, status: number, error: string}>} */
export async function readFormData(request, { maxBytes = 256 * 1024 } = {}) {
	const result = await readRequestBytes(request, maxBytes);
	if (!result.ok) return result;

	try {
		const headers = new Headers(request.headers);
		headers.delete('content-length');
		headers.delete('transfer-encoding');
		const boundedRequest = new Request(request.url, {
			method: request.method,
			headers,
			body: new Uint8Array(result.value)
		});
		return { ok: true, value: await boundedRequest.formData() };
	} catch {
		return { ok: false, status: 400, error: 'Invalid form data.' };
	}
}

export function timingSafeStringEqual(left, right) {
	const a = Buffer.from(cleanText(left));
	const b = Buffer.from(cleanText(right));
	if (!a.length || a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function normalizeSignatureCandidates(value) {
	const raw = cleanText(value);
	if (!raw) return [];
	const candidates = new Set([raw]);
	for (const token of raw.split(/[\s,]+/)) {
		const cleaned = token.replace(/^(?:sha256|v1)=/i, '').trim();
		if (cleaned) candidates.add(cleaned);
	}
	return [...candidates];
}

/**
 * Supports a direct bearer/secret header and HMAC-SHA256 signatures. The
 * latter allows a webhook provider to sign the exact raw request body.
 *
 * @param {any} request
 * @param {any} rawBody
 * @param {any} secret
 * @param {{ directHeaders?: string[], signatureHeaders?: string[] }} [options]
 */
export function verifyWebhookRequest(
	request,
	rawBody,
	secret,
	{ directHeaders = [], signatureHeaders = [] } = {}
) {
	const configuredSecret = cleanText(secret);
	if (!configuredSecret) return false;

	const authorization = cleanText(request?.headers?.get('authorization'));
	const bearer = authorization.replace(/^Bearer\s+/i, '');
	if (bearer && timingSafeStringEqual(bearer, configuredSecret)) return true;

	for (const headerName of directHeaders) {
		const supplied = request?.headers?.get(headerName);
		if (supplied && timingSafeStringEqual(supplied, configuredSecret)) return true;
	}

	const body = Buffer.isBuffer(rawBody) ? rawBody : String(rawBody ?? '');
	const expected = createHmac('sha256', configuredSecret).update(body).digest();
	const expectedHex = expected.toString('hex');
	const expectedBase64 = expected.toString('base64');
	const expectedBase64Url = expected.toString('base64url');
	for (const headerName of signatureHeaders) {
		const supplied = request?.headers?.get(headerName);
		for (const candidate of normalizeSignatureCandidates(supplied)) {
			if (
				timingSafeStringEqual(candidate, expectedHex) ||
				timingSafeStringEqual(candidate, expectedBase64) ||
				timingSafeStringEqual(candidate, expectedBase64Url)
			) {
				return true;
			}
		}
	}

	return false;
}

export function verifyVercelWebhookRequest(request, rawBody, secret) {
	const configuredSecret = cleanText(secret);
	if (!configuredSecret) return false;
	const signature = request.headers.get('x-vercel-signature');
	if (signature) {
		const expected = createHmac('sha1', configuredSecret).update(rawBody).digest('hex');
		if (timingSafeStringEqual(signature, expected)) return true;
	}
	return verifyWebhookRequest(request, rawBody, configuredSecret, {
		directHeaders: ['x-vercel-webhook-secret'],
		signatureHeaders: ['x-vercel-signature', 'x-webhook-signature']
	});
}

function signalWireSignatureCandidates(digest) {
	return [digest.toString('hex'), digest.toString('base64'), digest.toString('base64url')];
}

function signatureHeaderMatches(supplied, expectedValues) {
	const candidates = normalizeSignatureCandidates(supplied).map((value) =>
		value.replace(/^sha(?:1|256)=/i, '')
	);
	return candidates.some((candidate) =>
		expectedValues.some((expected) => timingSafeStringEqual(candidate, expected))
	);
}

/**
 * Validate SignalWire platform callbacks with the project's signing key.
 *
 * SignalWire's native webhooks sign the full configured URL followed by the
 * raw request body. Compatibility callbacks use the Twilio-compatible
 * parameter signature. Keeping both forms here lets the application use the
 * current Messaging API for sends while still accepting classic phone-number
 * webhooks.
 */
/**
 * @param {any} request
 * @param {any} rawBody
 * @param {any} signingKey
 * @param {{ publicUrl?: string, formPayload?: Record<string, any> | null }} [options]
 */
export function verifySignalWireWebhookRequest(
	request,
	rawBody,
	signingKey,
	{ publicUrl = '', formPayload = null } = {}
) {
	const key = cleanText(signingKey);
	if (!key) return false;

	const url = cleanText(publicUrl) || cleanText(request?.url);
	if (!url) return false;
	const body = typeof rawBody === 'string' ? rawBody : String(rawBody ?? '');

	const signalWireSignature = request?.headers?.get('x-signalwire-signature');
	const compatibilitySignature = request?.headers?.get('x-twilio-signature');
	const rawBodySignature = signalWireSignature || compatibilitySignature;
	if (rawBodySignature) {
		const signedValue = `${url}${body}`;
		const sha1 = createHmac('sha1', key).update(signedValue).digest();
		const sha256 = createHmac('sha256', key).update(signedValue).digest();
		if (signatureHeaderMatches(rawBodySignature, signalWireSignatureCandidates(sha1))) {
			return true;
		}
		if (
			request?.headers?.get('x-signalwire-sha256-signature') &&
			signatureHeaderMatches(
				request.headers.get('x-signalwire-sha256-signature'),
				signalWireSignatureCandidates(sha256)
			)
		) {
			return true;
		}
	}

	const sha256Signature = request?.headers?.get('x-signalwire-sha256-signature');
	if (sha256Signature) {
		const sha256 = createHmac('sha256', key).update(`${url}${body}`).digest();
		if (signatureHeaderMatches(sha256Signature, signalWireSignatureCandidates(sha256))) {
			return true;
		}
	}

	if (!compatibilitySignature) return false;
	let params = formPayload;
	if (!params) {
		try {
			params = Object.fromEntries(new URLSearchParams(body));
		} catch {
			params = null;
		}
	}
	if (!params || typeof params !== 'object') return false;
	const canonical = Object.keys(params)
		.sort()
		.map((name) => `${name}${Array.isArray(params[name]) ? params[name].join('') : params[name]}`)
		.join('');
	const expected = createHmac('sha1', key).update(`${url}${canonical}`).digest();
	return signatureHeaderMatches(compatibilitySignature, signalWireSignatureCandidates(expected));
}

function parseSignalWireWebhookPayload(rawBody, contentType) {
	if (/application\/json/i.test(contentType || '')) {
		try {
			const parsed = rawBody ? JSON.parse(rawBody) : {};
			return parsed && typeof parsed === 'object' ? parsed : {};
		} catch {
			return null;
		}
	}
	return Object.fromEntries(new URLSearchParams(rawBody));
}

/** @returns {Promise<{ok: true, payload: Record<string, any>} | {ok: false, status: number, error: string}>} */
export async function readAuthenticatedSignalWirePayload(request, signingKey) {
	const rawResult = await readRawBody(request, { maxBytes: 64 * 1024 });
	if (!rawResult.ok) return rawResult;

	const rawBody = rawResult.value;
	if (
		!verifySignalWireWebhookRequest(request, rawBody, signingKey, {
			publicUrl: request?.url
		})
	) {
		return { ok: false, status: 401, error: 'Webhook authentication failed.' };
	}

	const payload = parseSignalWireWebhookPayload(rawBody, request.headers.get('content-type'));
	if (!payload) return { ok: false, status: 400, error: 'Invalid webhook payload.' };
	return { ok: true, payload };
}

function isPrivateIpv4(address) {
	const octets = address.split('.').map((value) => Number.parseInt(value, 10));
	if (
		octets.length !== 4 ||
		octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
	) {
		return true;
	}
	const [first, second] = octets;
	return (
		first === 0 ||
		first === 10 ||
		(first === 100 && second >= 64 && second <= 127) ||
		first === 127 ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 0 && octets[2] === 0) ||
		(first === 192 && second === 168) ||
		(first === 192 && second === 88 && octets[2] === 99) ||
		(first === 198 && second >= 18 && second <= 19) ||
		first >= 224
	);
}

export function isPrivateIp(address) {
	const normalized = normalizeIpAddress(address);
	if (!normalized) return true;
	if (isIP(normalized) === 4) {
		return isPrivateIpv4(normalized);
	}
	if (isIP(normalized) === 6) {
		const [firstGroup = '', secondGroup = ''] = normalized.split(':');
		const first = Number.parseInt(firstGroup, 16);
		const second = Number.parseInt(secondGroup || '0', 16);
		const isGlobalUnicastPrefix = first >= 0x2000 && first <= 0x3fff;
		const isSpecialUse =
			(first === 0x2001 && (second <= 0x01ff || second === 0x0db8)) ||
			first === 0x2002 ||
			(first === 0x3fff && second <= 0x0fff);
		return (
			normalized === '::' ||
			normalized === '::1' ||
			!isGlobalUnicastPrefix ||
			isSpecialUse ||
			normalized.startsWith('fc') ||
			normalized.startsWith('fd') ||
			normalized.startsWith('fe8') ||
			normalized.startsWith('fe9') ||
			normalized.startsWith('fea') ||
			normalized.startsWith('feb')
		);
	}
	return true;
}

function hostnameIsBlocked(hostname) {
	const normalized = cleanText(hostname).toLowerCase().replace(/\.$/, '');
	return (
		!normalized ||
		normalized === 'localhost' ||
		normalized.endsWith('.localhost') ||
		normalized.endsWith('.local') ||
		normalized.endsWith('.internal') ||
		normalized.endsWith('.home.arpa')
	);
}

/**
 * @param {any} value
 * @param {{ allowedHosts?: string[] | ((hostname: string, url: URL) => boolean) | null }} [options]
 */
async function resolvePublicHttpTarget(value, { allowedHosts = null } = {}) {
	let parsed;
	try {
		parsed = new URL(String(value || ''));
	} catch {
		return null;
	}

	if (!['http:', 'https:'].includes(parsed.protocol)) return null;
	const expectedPort = parsed.protocol === 'https:' ? '443' : '80';
	if (parsed.username || parsed.password || (parsed.port && parsed.port !== expectedPort)) {
		return null;
	}
	const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (hostnameIsBlocked(hostname)) return null;
	if (typeof allowedHosts === 'function' && !allowedHosts(hostname, parsed)) return null;
	if (Array.isArray(allowedHosts) && !allowedHosts.includes(hostname)) return null;

	const family = isIP(hostname);
	if (family && isPrivateIp(hostname)) return null;
	let addresses;
	try {
		addresses = family
			? [{ address: hostname, family }]
			: await lookup(hostname, { all: true, verbatim: true });
	} catch {
		return null;
	}
	if (!addresses.length || addresses.some(({ address }) => isPrivateIp(address))) return null;
	return { url: parsed, hostname, addresses };
}

export async function isPublicHttpUrl(value, options = {}) {
	return Boolean(await resolvePublicHttpTarget(value, options));
}

function toNodeHeaders(input) {
	const headers = new Headers(input || {});
	for (const name of [
		'authorization',
		'connection',
		'content-length',
		'cookie',
		'cookie2',
		'host',
		'proxy-authorization',
		'transfer-encoding'
	]) {
		headers.delete(name);
	}
	return Object.fromEntries(headers.entries());
}

function requestPinnedPublicTarget(target, options, signal) {
	return new Promise((resolve, reject) => {
		const addressLookup = (_hostname, lookupOptions, callback) => {
			const family = Number(lookupOptions?.family) || 0;
			const matching = family
				? target.addresses.filter((entry) => entry.family === family)
				: target.addresses;
			if (!matching.length) {
				callback(new Error('No public address matches the requested IP family.'));
				return;
			}
			if (lookupOptions?.all) {
				callback(null, matching);
				return;
			}
			callback(null, matching[0].address, matching[0].family);
		};
		const method = String(options.method || 'GET').toUpperCase();
		const requestOptions = {
			method,
			headers: toNodeHeaders(options.headers),
			signal,
			lookup: addressLookup,
			...(target.url.protocol === 'https:' && isIP(target.hostname) === 0
				? { servername: target.hostname }
				: {})
		};
		const transport = target.url.protocol === 'https:' ? https : http;
		const request = transport.request(target.url, requestOptions, (upstream) => {
			const headers = new Headers();
			for (const [name, value] of Object.entries(upstream.headers)) {
				if (value === undefined || name === 'set-cookie') continue;
				headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
			}
			const status = Number(upstream.statusCode) || 502;
			const noBody = method === 'HEAD' || [204, 205, 304].includes(status);
			const body = noBody
				? null
				: /** @type {BodyInit} */ (/** @type {unknown} */ (Readable.toWeb(upstream)));
			try {
				resolve(
					new Response(body, {
						status,
						statusText: upstream.statusMessage,
						headers
					})
				);
			} catch (error) {
				upstream.destroy();
				reject(error);
			}
		});

		request.once('error', reject);
		const body = options.body;
		if (body === undefined || body === null) {
			request.end();
		} else if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
			request.end(body);
		} else if (body instanceof URLSearchParams) {
			request.end(body.toString());
		} else {
			request.destroy(new Error('Unsupported request body type.'));
		}
	});
}

function limitResponseBody(response, maxBytes, onDone) {
	if (!response.body) {
		onDone();
		return response;
	}
	const reader = response.body.getReader();
	let total = 0;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		onDone();
	};
	const body = new ReadableStream({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					finish();
					return;
				}
				total += value.byteLength;
				if (total > maxBytes) {
					const error = new Error('Response body is too large.');
					await reader.cancel(error).catch(() => {});
					controller.error(error);
					finish();
					return;
				}
				controller.enqueue(value);
			} catch (error) {
				controller.error(error);
				finish();
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason);
			} finally {
				finish();
			}
		}
	});
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});
}

/**
 * @param {any} value
 * @param {RequestInit & { headers?: any, body?: any }} [options]
 * @param {{ timeoutMs?: number, maxRedirects?: number, maxResponseBytes?: number, allowedHosts?: string[] | ((hostname: string, url: URL) => boolean) | null }} [limits]
 */
export async function fetchPublicHttp(
	value,
	options = {},
	{
		timeoutMs = 8_000,
		maxRedirects = 3,
		maxResponseBytes = 16 * 1024 * 1024,
		allowedHosts = null
	} = {}
) {
	const controller = new AbortController();
	let timer;
	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		if (timer) clearTimeout(timer);
		options.signal?.removeEventListener('abort', abortFromCaller);
	};
	const abortFromCaller = () => controller.abort(options.signal?.reason);
	if (options.signal?.aborted) return null;
	options.signal?.addEventListener('abort', abortFromCaller, { once: true });
	timer = setTimeout(
		() => {
			controller.abort(new Error('Request timed out.'));
			cleanup();
		},
		Math.max(1_000, timeoutMs)
	);
	let current = String(value || '');
	let responseBodyPending = false;
	try {
		for (let attempt = 0; attempt <= maxRedirects; attempt += 1) {
			if (controller.signal.aborted) return null;
			const target = await resolvePublicHttpTarget(current, { allowedHosts });
			if (!target || controller.signal.aborted) return null;
			const response = await requestPinnedPublicTarget(target, options, controller.signal);
			if (!REDIRECT_STATUSES.has(response.status)) {
				const responseLimit = Number.isFinite(Number(maxResponseBytes))
					? Math.min(64 * 1024 * 1024, Math.max(1024, Number(maxResponseBytes)))
					: 16 * 1024 * 1024;
				const limitedResponse = limitResponseBody(response, responseLimit, cleanup);
				responseBodyPending = Boolean(limitedResponse.body);
				return limitedResponse;
			}
			const location = response.headers.get('location');
			if (!location || attempt >= maxRedirects) {
				await response.body?.cancel().catch(() => {});
				return null;
			}
			await response.body?.cancel().catch(() => {});
			current = new URL(location, current).toString();
		}
	} catch {
		return null;
	} finally {
		if (!responseBodyPending) cleanup();
	}
	return null;
}

/**
 * @param {Response | null | undefined} response
 * @param {number} maxBytes
 * @param {{ timeoutMs?: number, allowErrorBody?: boolean, allowErrorResponses?: boolean }} [options]
 */
export async function readResponseBuffer(
	response,
	maxBytes,
	{ timeoutMs = 15_000, allowErrorBody = false, allowErrorResponses = false } = {}
) {
	const shouldAllowErrorBody = Boolean(allowErrorBody || allowErrorResponses);
	if (!response || (!shouldAllowErrorBody && !response.ok)) return null;
	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return null;

	/** @type {any} */
	let reader = null;
	let timer = null;
	let timedOut = false;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(
			() => {
				timedOut = true;
				reader?.cancel().catch(() => {});
				reject(new Error('Response body timed out.'));
			},
			Math.max(1_000, timeoutMs)
		);
	});

	const readBody = async () => {
		if (!response.body?.getReader) {
			const buffer = Buffer.from(await response.arrayBuffer());
			return buffer.byteLength <= maxBytes ? buffer : null;
		}

		const activeReader = response.body.getReader();
		reader = activeReader;
		const chunks = [];
		let total = 0;
		while (true) {
			const { done, value } = await activeReader.read();
			if (done) break;
			const chunk = Buffer.from(value);
			total += chunk.byteLength;
			if (total > maxBytes) {
				await activeReader.cancel();
				return null;
			}
			chunks.push(chunk);
		}
		return Buffer.concat(chunks, total);
	};

	try {
		return await Promise.race([readBody().catch(() => null), timeout]);
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
		if (timedOut) reader?.cancel().catch(() => {});
		reader?.releaseLock?.();
	}
}
