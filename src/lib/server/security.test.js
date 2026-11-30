import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { forwardedAddress } from '@sveltejs/adapter-server/runtime';
import { GET as getHealth } from '../../routes/api/health/+server.js';
import {
	enforceRateLimit,
	fetchPublicHttp,
	isPublicHttpUrl,
	readFormData,
	readResponseBuffer,
	verifyVercelWebhookRequest
} from './security.js';

test('Vercel webhook verification uses the original bytes and preserves legacy signatures', () => {
	const secret = 'test-webhook-secret';
	const body = Buffer.from('{ "type": "domain.event", "name": "vélo" }\n');
	for (const algorithm of ['sha1', 'sha256']) {
		const signature = createHmac(algorithm, secret).update(body).digest('hex');
		const request = new Request('https://example.com/api/vercel/webhook', {
			headers: { 'x-vercel-signature': signature }
		});
		assert.equal(verifyVercelWebhookRequest(request, body, secret), true);
		assert.equal(verifyVercelWebhookRequest(request, body.subarray(0, -1), secret), false);
		assert.equal(verifyVercelWebhookRequest(request, body, ''), false);
	}
});

test('public HTTP validation blocks local, special-use, and nonstandard-port targets', async () => {
	assert.equal(await isPublicHttpUrl('http://127.0.0.1/'), false);
	assert.equal(await isPublicHttpUrl('http://10.0.0.1/'), false);
	assert.equal(await isPublicHttpUrl('http://169.254.169.254/'), false);
	assert.equal(await isPublicHttpUrl('http://100.64.0.1/'), false);
	assert.equal(await isPublicHttpUrl('https://[::1]/'), false);
	assert.equal(await isPublicHttpUrl('https://[::ffff:7f00:1]/'), false);
	assert.equal(await isPublicHttpUrl('https://[2001:db8::1]/'), false);
	assert.equal(await isPublicHttpUrl('http://192.0.0.1/'), false);
	assert.equal(await isPublicHttpUrl('http://192.0.77.2/'), true);
	assert.equal(await isPublicHttpUrl('http://example.com:8080/'), false);
	assert.equal(await isPublicHttpUrl('http://localhost/'), false);
});

test('public HTTP fetch refuses local targets without making a request', async () => {
	assert.equal(await fetchPublicHttp('http://127.0.0.1:80/'), null);
});

test('bounded form reader preserves multipart fields and rejects oversized bodies', async () => {
	const form = new FormData();
	form.set('name', 'Community ride');
	const request = new Request('https://example.test/groups/new', { method: 'POST', body: form });
	const parsed = await readFormData(request, { maxBytes: 4096 });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.value.get('name'), 'Community ride');

	const oversized = await readFormData(
		new Request('https://example.test/groups/new', { method: 'POST', body: 'too large' }),
		{ maxBytes: 4 }
	);
	assert.equal(oversized.ok, false);
	assert.equal(oversized.status, 413);
});

test('readResponseBuffer returns null on non-OK responses unless allowErrorBody is enabled', async () => {
	const payload = JSON.stringify({ error: { message: 'Upstream partner error' } });

	const blockedByDefault = await readResponseBuffer(
		new Response(payload, { status: 400, headers: { 'Content-Type': 'application/json' } }),
		1024
	);
	assert.equal(blockedByDefault, null);

	const allowedErrorBody = await readResponseBuffer(
		new Response(payload, { status: 502, headers: { 'Content-Type': 'application/json' } }),
		1024,
		{ allowErrorBody: true }
	);
	assert.equal(allowedErrorBody?.toString('utf8'), payload);

	const oversizedErrorBody = await readResponseBuffer(
		new Response(payload, { status: 502, headers: { 'Content-Type': 'application/json' } }),
		8,
		{ allowErrorBody: true }
	);
	assert.equal(oversizedErrorBody, null);
});

test('direct and proxied client IP/hop handling, /api/health probes, and rate-limit buckets stay isolated and resilient', async () => {
	// 1. Direct socket client IP ignores spoofed X-Forwarded-For headers when ADDRESS_HEADER is unset
	const makeDirectEvent = (socketIp, spoofedXff) => ({
		request: new Request('https://3fp.org/api/merch/create-payment-intent', {
			method: 'POST',
			headers: { 'x-forwarded-for': spoofedXff }
		}),
		getClientAddress: () => socketIp
	});

	assert.equal(
		enforceRateLimit(makeDirectEvent('198.51.100.10', '203.0.113.1'), {
			name: 'direct-ip-test',
			limit: 2,
			windowMs: 60_000
		}),
		null
	);
	assert.equal(
		enforceRateLimit(makeDirectEvent('198.51.100.10', '203.0.113.2'), {
			name: 'direct-ip-test',
			limit: 2,
			windowMs: 60_000
		}),
		null
	);
	const directLimited = enforceRateLimit(makeDirectEvent('198.51.100.10', '203.0.113.3'), {
		name: 'direct-ip-test',
		limit: 2,
		windowMs: 60_000
	});
	assert.equal(directLimited?.status, 429);
	assert.equal(directLimited?.headers.get('cache-control'), 'no-store');
	assert.ok(Number(directLimited?.headers.get('retry-after')) >= 1);

	// 2. Proxied X-Forwarded-For hop extraction honors XFF_DEPTH=1 and XFF_DEPTH=2 and ignores leftmost spoofing
	const xffChainSingleProxy = '203.0.113.99, 198.51.100.42';
	assert.equal(
		forwardedAddress({
			header: 'x-forwarded-for',
			value: xffChainSingleProxy,
			depth: 1,
			envPrefix: ''
		}),
		'198.51.100.42'
	);

	const xffChainCloudflareCaddy = '203.0.113.99, 198.51.100.42, 172.18.0.5';
	assert.equal(
		forwardedAddress({
			header: 'x-forwarded-for',
			value: xffChainCloudflareCaddy,
			depth: 2,
			envPrefix: ''
		}),
		'198.51.100.42'
	);

	const makeProxiedEvent = (xffValue, depth = 2) => ({
		request: new Request('https://3fp.org/api/merch/create-payment-intent', {
			method: 'POST',
			headers: xffValue ? { 'x-forwarded-for': xffValue } : {}
		}),
		getClientAddress: () =>
			forwardedAddress({
				header: 'x-forwarded-for',
				value: xffValue,
				depth,
				envPrefix: ''
			})
	});

	assert.equal(
		enforceRateLimit(makeProxiedEvent('203.0.113.1, 198.51.100.42, 172.18.0.5', 2), {
			name: 'proxied-hop-test',
			limit: 1,
			windowMs: 60_000
		}),
		null
	);
	// Same visitor IP with different spoofed leftmost hop hits the same bucket (429)
	const proxiedSameVisitor = enforceRateLimit(
		makeProxiedEvent('203.0.113.2, 198.51.100.42, 172.18.0.5', 2),
		{
			name: 'proxied-hop-test',
			limit: 1,
			windowMs: 60_000
		}
	);
	assert.equal(proxiedSameVisitor?.status, 429);
	// Distinct visitor IP behind the same proxy hop has an independent bucket
	assert.equal(
		enforceRateLimit(makeProxiedEvent('198.51.100.43, 172.18.0.5', 2), {
			name: 'proxied-hop-test',
			limit: 1,
			windowMs: 60_000
		}),
		null
	);

	// 3. Direct or under-hop calls when ADDRESS_HEADER/XFF_DEPTH throws fall back to "unknown" instead of 500
	const unproxiedWhenHeaderRequired = makeProxiedEvent(undefined, 2);
	assert.throws(() => unproxiedWhenHeaderRequired.getClientAddress());
	assert.equal(
		enforceRateLimit(unproxiedWhenHeaderRequired, {
			name: 'fallback-unknown-test',
			limit: 1,
			windowMs: 60_000
		}),
		null
	);
	assert.equal(
		enforceRateLimit(makeProxiedEvent('127.0.0.1', 2), {
			name: 'fallback-unknown-test',
			limit: 1,
			windowMs: 60_000
		})?.status,
		429
	);

	// 4. /api/health succeeds on both direct loopback and proxied origins without calling getClientAddress
	for (const healthUrl of ['http://127.0.0.1:3000/api/health', 'https://3fp.org/api/health']) {
		const res = await getHealth(/** @type {any} */ ({ url: new URL(healthUrl) }));
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.match(res.headers.get('content-type') || '', /^application\/json/i);
		const body = await res.json();
		assert.equal(body.ok, true);
		assert.equal(body.service, '3fp-road-id');
		assert.equal(body.origin, new URL(healthUrl).origin);
	}
});
