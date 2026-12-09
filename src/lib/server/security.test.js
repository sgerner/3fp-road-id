import assert from 'node:assert/strict';
import test from 'node:test';
import { forwardedAddress } from '@sveltejs/adapter-server/runtime';
import { GET as getHealth } from '../../routes/api/health/+server.js';
import {
	enforceRateLimit,
	fetchPublicHttp,
	hasTrustedProxyHeaders,
	isPrivateIp,
	isPublicHttpUrl,
	isTrustedProxyIp,
	normalizeIpAddress,
	readFormData,
	readResponseBuffer,
	resolveClientAddress
} from './security.js';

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
	const allowedLegacyErrorResponses = await readResponseBuffer(
		new Response(payload, { status: 502, headers: { 'Content-Type': 'application/json' } }),
		1024,
		{ allowErrorResponses: true }
	);
	assert.equal(allowedLegacyErrorResponses?.toString('utf8'), payload);
	const oversizedErrorBody = await readResponseBuffer(
		new Response(payload, { status: 502, headers: { 'Content-Type': 'application/json' } }),
		8,
		{ allowErrorBody: true }
	);
	assert.equal(oversizedErrorBody, null);
});

test('health endpoint returns non-cacheable service identity for localhost and public origins', async () => {
	for (const healthUrl of ['http://127.0.0.1:3000/api/health', 'https://3fp.org/api/health']) {
		const response = await getHealth(/** @type {any} */ ({ url: new URL(healthUrl) }));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.match(response.headers.get('content-type') || '', /^application\/json/i);
		const body = await response.json();
		assert.equal(body.ok, true);
		assert.equal(body.service, '3fp-road-id');
		assert.equal(body.origin, new URL(healthUrl).origin);
	}
});

test('health endpoint exposes the deployed revision only when GIT_COMMIT is a full SHA', async () => {
	const previous = process.env.GIT_COMMIT;
	const readRevision = async () => {
		const response = await getHealth(
			/** @type {any} */ ({ url: new URL('https://3fp.org/api/health') })
		);
		return (await response.json()).revision;
	};
	try {
		const sha = 'a'.repeat(40);
		process.env.GIT_COMMIT = sha;
		assert.equal(await readRevision(), sha);
		process.env.GIT_COMMIT = 'unknown';
		assert.equal(await readRevision(), null);
		process.env.GIT_COMMIT = 'not-a-sha; secret';
		assert.equal(await readRevision(), null);
		delete process.env.GIT_COMMIT;
		assert.equal(await readRevision(), null);
	} finally {
		if (previous === undefined) {
			delete process.env.GIT_COMMIT;
		} else {
			process.env.GIT_COMMIT = previous;
		}
	}
});

test('13 distinct visitor IPs behind one private proxy socket pass a 12-request limit while a 13th request from one IP returns HTTP 429', async () => {
	const proxySocketIp = '172.18.0.5';
	const cloudflareEdgeIp = '172.70.42.10';
	const bucketFromXff = `donation-payment-create-xff-${Date.now()}`;

	for (let index = 1; index <= 13; index += 1) {
		const visitorIp = `203.0.113.${index}`;
		const xff = `${visitorIp}, ${cloudflareEdgeIp}`;
		const request = new Request('https://3fp.org/api/donations/create-payment-intent', {
			method: 'POST',
			headers: { 'x-forwarded-for': xff }
		});
		const event = {
			request,
			platform: {
				req: {
					socket: { remoteAddress: proxySocketIp },
					headers: { 'x-forwarded-for': xff }
				}
			},
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: xff,
					depth: 2,
					envPrefix: ''
				})
		};

		assert.equal(resolveClientAddress(event, { xffDepth: 2 }), visitorIp);
		assert.equal(
			enforceRateLimit(event, { name: bucketFromXff, limit: 12, windowMs: 600_000 }),
			null
		);
	}

	const repeatedVisitorIp = '203.0.113.1';
	const repeatedXff = `${repeatedVisitorIp}, ${cloudflareEdgeIp}`;
	const repeatedEvent = {
		request: new Request('https://3fp.org/api/donations/create-payment-intent', {
			method: 'POST',
			headers: { 'x-forwarded-for': repeatedXff }
		}),
		platform: {
			req: {
				socket: { remoteAddress: proxySocketIp },
				headers: { 'x-forwarded-for': repeatedXff }
			}
		},
		getClientAddress: () =>
			forwardedAddress({
				header: 'x-forwarded-for',
				value: repeatedXff,
				depth: 2,
				envPrefix: ''
			})
	};

	for (let count = 2; count <= 12; count += 1) {
		assert.equal(
			enforceRateLimit(repeatedEvent, { name: bucketFromXff, limit: 12, windowMs: 600_000 }),
			null
		);
	}
	const thirteenth = enforceRateLimit(repeatedEvent, {
		name: bucketFromXff,
		limit: 12,
		windowMs: 600_000
	});
	assert.ok(thirteenth);
	assert.equal(thirteenth.status, 429);

	// Also verify isolation before host Caddy reload / when getClientAddress only sees the private proxy IP
	const bucketFromHeaders = `donation-payment-create-headers-${Date.now()}`;
	for (let index = 1; index <= 13; index += 1) {
		const visitorIp = `198.51.100.${index}`;
		const event = {
			request: new Request('https://3fp.org/api/ai/assistant', {
				method: 'POST',
				headers: {
					'cf-connecting-ip': visitorIp,
					'x-forwarded-for': `${visitorIp}, ${cloudflareEdgeIp}`
				}
			}),
			platform: {
				req: { socket: { remoteAddress: `::ffff:${proxySocketIp}` } }
			},
			getClientAddress: () => `::ffff:${proxySocketIp}`
		};
		assert.equal(
			enforceRateLimit(event, { name: bucketFromHeaders, limit: 12, windowMs: 600_000 }),
			null
		);
	}
});

test('spoofed leftmost X-Forwarded-For values and spoofed headers from public socket peers cannot bypass enforceRateLimit', () => {
	const previousDepth = process.env.XFF_DEPTH;
	process.env.XFF_DEPTH = '2';
	try {
		const spoofedXffBucket = `spoofed-xff-${Date.now()}`;
		const realVisitorIp = '203.0.113.99';
		const cloudflareEdgeIp = '172.70.42.11';

		for (let attempt = 1; attempt <= 12; attempt += 1) {
			const spoofedHeader = `198.51.100.${attempt}, 192.0.2.${attempt}, ${realVisitorIp}, ${cloudflareEdgeIp}`;
			const event = {
				request: new Request('https://3fp.org/api/v1/auth/login', {
					method: 'POST',
					headers: {
						'x-forwarded-for': spoofedHeader,
						'x-real-ip': `198.51.100.${attempt}`
					}
				}),
				platform: {
					req: { socket: { remoteAddress: '172.18.0.5' } }
				},
				getClientAddress: () => '172.18.0.5'
			};
			assert.equal(resolveClientAddress(event), realVisitorIp);
			assert.equal(
				enforceRateLimit(event, { name: spoofedXffBucket, limit: 12, windowMs: 600_000 }),
				null
			);
		}

		const blockedXffEvent = {
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: {
					'x-forwarded-for': `198.51.100.250, ${realVisitorIp}, ${cloudflareEdgeIp}`,
					'x-real-ip': '198.51.100.250'
				}
			}),
			platform: {
				req: { socket: { remoteAddress: '172.18.0.5' } }
			},
			getClientAddress: () => '172.18.0.5'
		};
		const blockedXff = enforceRateLimit(blockedXffEvent, {
			name: spoofedXffBucket,
			limit: 12,
			windowMs: 600_000
		});
		assert.ok(blockedXff);
		assert.equal(blockedXff.status, 429);
	} finally {
		if (previousDepth === undefined) {
			delete process.env.XFF_DEPTH;
		} else {
			process.env.XFF_DEPTH = previousDepth;
		}
	}

	// Direct public TCP socket peer must ignore cf-connecting-ip, x-real-ip, and x-forwarded-for
	const publicPeerIp = '198.51.100.200';
	const publicSocketBucket = `public-socket-${Date.now()}`;
	for (let attempt = 1; attempt <= 12; attempt += 1) {
		const event = {
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: {
					'cf-connecting-ip': `203.0.113.${attempt}`,
					'x-real-ip': `192.0.2.${attempt}`,
					'x-forwarded-for': `198.51.100.${attempt}, 172.70.1.1`
				}
			}),
			platform: {
				req: { socket: { remoteAddress: publicPeerIp } }
			},
			getClientAddress: () => `198.51.100.${attempt}`
		};
		assert.equal(resolveClientAddress(event), publicPeerIp);
		assert.equal(
			enforceRateLimit(event, { name: publicSocketBucket, limit: 12, windowMs: 600_000 }),
			null
		);
	}

	const blockedPublicPeer = enforceRateLimit(
		{
			request: new Request('https://3fp.org/api/v1/auth/login', {
				method: 'POST',
				headers: {
					'cf-connecting-ip': '203.0.113.200',
					'x-real-ip': '192.0.2.200',
					'x-forwarded-for': '198.51.100.201, 172.70.1.1'
				}
			}),
			platform: {
				req: { socket: { remoteAddress: `::ffff:${publicPeerIp}` } }
			},
			getClientAddress: () => '198.51.100.201'
		},
		{ name: publicSocketBucket, limit: 12, windowMs: 600_000 }
	);
	assert.ok(blockedPublicPeer);
	assert.equal(blockedPublicPeer.status, 429);
});

test('single-hop requests to Caddy when XFF_DEPTH equals 2 resolve the Caddy peer IP instead of sharing unknown', () => {
	const previousDepth = process.env.XFF_DEPTH;
	process.env.XFF_DEPTH = '2';
	try {
		// Single-hop caller -> Caddy (172.18.0.5) -> 3fp-web: X-Forwarded-For has 1 entry so forwardedAddress throws
		const singleHopXff = '198.51.100.42';
		const singleHopEvent = {
			request: new Request('https://3fp.org/get-involved', {
				method: 'POST',
				headers: {
					'x-forwarded-for': singleHopXff,
					'cf-connecting-ip': '203.0.113.123'
				}
			}),
			platform: {
				req: {
					socket: { remoteAddress: '172.18.0.5' },
					headers: { 'x-forwarded-for': singleHopXff }
				}
			},
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: singleHopXff,
					depth: 2,
					envPrefix: ''
				})
		};
		assert.equal(resolveClientAddress(singleHopEvent), '198.51.100.42');

		// Zero-hop internal/loopback request with no X-Forwarded-For resolves the direct socket peer IP
		const caddySocketOnlyEvent = {
			request: new Request('http://127.0.0.1:3000/api/health'),
			platform: {
				req: {
					socket: { remoteAddress: '::ffff:172.18.0.5' },
					headers: {}
				}
			},
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: undefined,
					depth: 2,
					envPrefix: ''
				})
		};
		assert.equal(resolveClientAddress(caddySocketOnlyEvent), '172.18.0.5');
	} finally {
		if (previousDepth === undefined) {
			delete process.env.XFF_DEPTH;
		} else {
			process.env.XFF_DEPTH = previousDepth;
		}
	}
});

test('normalizeIpAddress canonicalizes IPv4/IPv6 variants and resolveClientAddress preserves adapter-vercel compatibility', () => {
	assert.equal(normalizeIpAddress('::ffff:203.0.113.10'), '203.0.113.10');
	assert.equal(normalizeIpAddress('::ffff:cb00:710a'), '203.0.113.10');
	assert.equal(normalizeIpAddress('2001:0DB8:0000:0000::0001'), '2001:db8::1');
	assert.equal(normalizeIpAddress('[2606:4700:4700::1111]:443'), '2606:4700:4700::1111');
	assert.equal(normalizeIpAddress('203.0.113.10:8443'), '203.0.113.10');
	assert.equal(isPrivateIp('::ffff:172.18.0.5'), true);
	assert.equal(isPrivateIp('203.0.113.10'), false);

	// @sveltejs/adapter-vercel: event.platform?.req is absent
	const vercelEvent = {
		request: new Request('https://3fp.org/api/learn/search', {
			headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.75' }
		}),
		getClientAddress: () => '198.51.100.1, 203.0.113.75'
	};
	assert.equal(resolveClientAddress(vercelEvent), '203.0.113.75');

	const missingAdapterAddressEvent = {
		request: new Request('https://3fp.org/api/learn/search', {
			headers: {
				'cf-connecting-ip': '203.0.113.75',
				'x-real-ip': '203.0.113.75',
				'x-forwarded-for': '203.0.113.75'
			}
		})
	};
	assert.equal(resolveClientAddress(missingAdapterAddressEvent), 'unknown');
});

test('multi-hop X-Forwarded-For validation stops at untrusted direct-to-Caddy hops while traversing Cloudflare IPv4/IPv6 and custom proxy CIDRs', () => {
	assert.equal(isTrustedProxyIp('172.70.42.10'), true);
	assert.equal(isTrustedProxyIp('104.16.12.34'), true);
	assert.equal(isTrustedProxyIp('2606:4700::6810:1234'), true);
	assert.equal(isTrustedProxyIp('2a06:98c0::1'), true);
	assert.equal(isTrustedProxyIp('172.18.0.5'), true);
	assert.equal(isTrustedProxyIp('127.0.0.1'), true);
	assert.equal(isTrustedProxyIp('198.51.100.42'), false);
	assert.equal(isTrustedProxyIp('2001:4860:4860::8888'), false);
	assert.equal(isTrustedProxyIp('198.51.100.42', { trustedProxyCidrs: ['198.51.100.0/24'] }), true);

	const previousDepth = process.env.XFF_DEPTH;
	process.env.XFF_DEPTH = '2';
	try {
		// Direct-to-Caddy caller bypassing Cloudflare with rotating spoofed X-Forwarded-For:
		// adapter-node forwardedAddress(depth=2) returns the spoofed token, but resolveClientAddress
		// stops at the untrusted rightmost hop (198.51.100.42).
		const directBypassCallerIp = '198.51.100.42';
		const directBypassBucket = `direct-caddy-bypass-${Date.now()}`;
		for (let attempt = 1; attempt <= 12; attempt += 1) {
			const spoofedXff = `203.0.113.${attempt}, ${directBypassCallerIp}`;
			const event = {
				request: new Request('https://3fp.org/api/donations/create-payment-intent', {
					method: 'POST',
					headers: {
						'x-forwarded-for': spoofedXff,
						'x-real-ip': directBypassCallerIp,
						'cf-connecting-ip': `203.0.113.${attempt}`,
						'cf-ipcountry': 'US',
						'cf-region-code': 'CA'
					}
				}),
				platform: {
					req: {
						socket: { remoteAddress: '172.18.0.5' },
						headers: {
							'x-forwarded-for': spoofedXff,
							'x-real-ip': directBypassCallerIp,
							'cf-connecting-ip': `203.0.113.${attempt}`
						}
					}
				},
				getClientAddress: () =>
					forwardedAddress({
						header: 'x-forwarded-for',
						value: spoofedXff,
						depth: 2,
						envPrefix: ''
					})
			};

			assert.equal(hasTrustedProxyHeaders(event), false);
			assert.equal(resolveClientAddress(event), directBypassCallerIp);
			assert.equal(
				enforceRateLimit(event, { name: directBypassBucket, limit: 12, windowMs: 600_000 }),
				null
			);
		}

		const thirteenthSpoofedXff = `192.0.2.99, ${directBypassCallerIp}`;
		const blockedBypass = enforceRateLimit(
			{
				request: new Request('https://3fp.org/api/donations/create-payment-intent', {
					method: 'POST',
					headers: {
						'x-forwarded-for': thirteenthSpoofedXff,
						'x-real-ip': directBypassCallerIp,
						'cf-connecting-ip': '192.0.2.99'
					}
				}),
				platform: {
					req: {
						socket: { remoteAddress: '172.18.0.5' },
						headers: { 'x-forwarded-for': thirteenthSpoofedXff }
					}
				},
				getClientAddress: () =>
					forwardedAddress({
						header: 'x-forwarded-for',
						value: thirteenthSpoofedXff,
						depth: 2,
						envPrefix: ''
					})
			},
			{ name: directBypassBucket, limit: 12, windowMs: 600_000 }
		);
		assert.ok(blockedBypass);
		assert.equal(blockedBypass.status, 429);

		// Legitimate Cloudflare IPv6 edge hop resolves the IPv6 visitor address and trusts edge headers
		const ipv6Xff = '2001:4860:4860::8888, 2606:4700::6810:1234';
		const ipv6Event = {
			request: new Request('https://3fp.org/api/location/region', {
				headers: {
					'x-forwarded-for': ipv6Xff,
					'cf-ipcountry': 'US',
					'cf-region-code': 'WA'
				}
			}),
			platform: {
				req: {
					socket: { remoteAddress: '172.18.0.5' },
					headers: { 'x-forwarded-for': ipv6Xff }
				}
			},
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: ipv6Xff,
					depth: 2,
					envPrefix: ''
				})
		};
		assert.equal(hasTrustedProxyHeaders(ipv6Event), true);
		assert.equal(resolveClientAddress(ipv6Event), '2001:4860:4860::8888');

		// Even when xffDepth=1, an untrusted rightmost X-Forwarded-For hop prevents cf-connecting-ip and x-real-ip spoofing
		const depthOneBypassEvent = {
			request: new Request('https://3fp.org/api/donations/create-payment-intent', {
				method: 'POST',
				headers: {
					'x-forwarded-for': '203.0.113.99, 198.51.100.42',
					'x-real-ip': '203.0.113.99',
					'cf-connecting-ip': '203.0.113.99'
				}
			}),
			platform: {
				req: {
					socket: { remoteAddress: '172.18.0.5' },
					headers: {
						'x-forwarded-for': '203.0.113.99, 198.51.100.42',
						'x-real-ip': '203.0.113.99',
						'cf-connecting-ip': '203.0.113.99'
					}
				}
			},
			getClientAddress: () => '203.0.113.99'
		};
		assert.equal(hasTrustedProxyHeaders(depthOneBypassEvent), false);
		assert.equal(resolveClientAddress(depthOneBypassEvent, { xffDepth: 1 }), '198.51.100.42');
		assert.equal(resolveClientAddress(depthOneBypassEvent, { xffDepth: 2 }), '198.51.100.42');

		// Malformed rightmost X-Forwarded-For token falls back safely to socketIp without trusting forwardedAddress or spoofed headers
		const malformedRightmostEvent = {
			request: new Request('https://3fp.org/api/donations/create-payment-intent', {
				method: 'POST',
				headers: {
					'x-forwarded-for': '203.0.113.99, invalid-hop',
					'x-real-ip': '203.0.113.99',
					'cf-connecting-ip': '203.0.113.99'
				}
			}),
			platform: {
				req: {
					socket: { remoteAddress: '172.18.0.5' },
					headers: {
						'x-forwarded-for': '203.0.113.99, invalid-hop',
						'x-real-ip': '203.0.113.99',
						'cf-connecting-ip': '203.0.113.99'
					}
				}
			},
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: '203.0.113.99, invalid-hop',
					depth: 2,
					envPrefix: ''
				})
		};
		assert.equal(hasTrustedProxyHeaders(malformedRightmostEvent), false);
		assert.equal(resolveClientAddress(malformedRightmostEvent, { xffDepth: 2 }), '172.18.0.5');
	} finally {
		if (previousDepth === undefined) {
			delete process.env.XFF_DEPTH;
		} else {
			process.env.XFF_DEPTH = previousDepth;
		}
	}
});
