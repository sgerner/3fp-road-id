import assert from 'node:assert/strict';
import test from 'node:test';
import { forwardedAddress } from '@sveltejs/adapter-server/runtime';
import { GET as getLocationRegion } from '../../routes/api/location/region/+server.js';

/**
 * @param {{
 *   headers?: Record<string, string>,
 *   socketRemoteAddress?: string,
 *   clientAddress?: string | (() => string),
 *   includePlatform?: boolean,
 *   fetchImpl?: (url: any, options?: any) => Promise<Response>
 * }} [options]
 * @returns {any}
 */
function createRegionEvent({
	headers = {},
	socketRemoteAddress = '172.18.0.5',
	clientAddress = undefined,
	includePlatform = true,
	fetchImpl = async () => {
		throw new Error('Unexpected external fetch call');
	}
} = {}) {
	const request = new Request('https://3fp.org/api/location/region', { headers });
	return {
		request,
		fetch: fetchImpl,
		...(includePlatform
			? {
					platform: {
						req: {
							socket: { remoteAddress: socketRemoteAddress },
							headers: Object.fromEntries(request.headers.entries())
						}
					}
				}
			: {}),
		getClientAddress:
			typeof clientAddress === 'function'
				? clientAddress
				: () => (clientAddress !== undefined ? clientAddress : socketRemoteAddress)
	};
}

test('GET /api/location/region resolves US state from edge request headers without calling ipapi.co', async () => {
	let fetchCalls = 0;
	const response = await getLocationRegion(
		createRegionEvent({
			headers: {
				'cf-ipcountry': 'US',
				'cf-region-code': 'AZ',
				'x-real-ip': '198.51.100.11'
			},
			fetchImpl: async () => {
				fetchCalls += 1;
				return Response.json({});
			}
		})
	);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		stateCode: 'AZ',
		source: 'request_header'
	});
	assert.equal(fetchCalls, 0);
});

test('GET /api/location/region skips ipapi.co when client IP is private or cf-ipcountry is not US', async () => {
	let fetchCalls = 0;
	const countingFetch = async () => {
		fetchCalls += 1;
		return Response.json({ country_code: 'US', region_code: 'CA' });
	};

	// Private Docker / Caddy IP with no forwarded public visitor IP
	const privateIpResponse = await getLocationRegion(
		createRegionEvent({
			socketRemoteAddress: '172.18.0.5',
			clientAddress: '172.18.0.5',
			fetchImpl: countingFetch
		})
	);
	assert.deepEqual(await privateIpResponse.json(), { stateCode: null, source: null });
	assert.equal(fetchCalls, 0);

	// Loopback IP
	const loopbackResponse = await getLocationRegion(
		createRegionEvent({
			socketRemoteAddress: '127.0.0.1',
			clientAddress: '127.0.0.1',
			fetchImpl: countingFetch
		})
	);
	assert.deepEqual(await loopbackResponse.json(), { stateCode: null, source: null });
	assert.equal(fetchCalls, 0);

	// Non-US country headers (even with a colliding region code like WA for Western Australia)
	for (const country of ['CA', 'AU', 'DE', 'XX']) {
		const nonUsResponse = await getLocationRegion(
			createRegionEvent({
				headers: {
					'cf-ipcountry': country,
					'cf-region-code': 'WA',
					'x-real-ip': '203.0.113.40'
				},
				clientAddress: '203.0.113.40',
				fetchImpl: countingFetch
			})
		);
		assert.deepEqual(await nonUsResponse.json(), { stateCode: null, source: null });
	}
	assert.equal(fetchCalls, 0);

	// Unknown client address (e.g. adapter without socket or client IP)
	const unknownIpResponse = await getLocationRegion(
		createRegionEvent({
			includePlatform: false,
			clientAddress: () => {
				throw new Error('Unavailable');
			},
			fetchImpl: countingFetch
		})
	);
	assert.deepEqual(await unknownIpResponse.json(), { stateCode: null, source: null });
	assert.equal(fetchCalls, 0);
});

test('GET /api/location/region queries ipapi.co with validated public IP across two-hop proxy and caches brief lookups', async () => {
	const requestedUrls = [];
	const xffValue = '203.0.113.84, 172.70.42.9';
	const makeTwoHopEvent = () =>
		createRegionEvent({
			headers: {
				'cf-ipcountry': 'US',
				'x-forwarded-for': xffValue
			},
			socketRemoteAddress: '172.18.0.5',
			clientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: xffValue,
					depth: 2,
					envPrefix: ''
				}),
			fetchImpl: async (url) => {
				requestedUrls.push(String(url));
				return Response.json({
					country_code: 'US',
					region_code: 'CO',
					region: 'Colorado'
				});
			}
		});

	const first = await getLocationRegion(makeTwoHopEvent());
	assert.deepEqual(await first.json(), {
		stateCode: 'CO',
		source: 'ip_lookup'
	});
	assert.deepEqual(requestedUrls, ['https://ipapi.co/203.0.113.84/json/']);

	// Second request from the same public IP uses brief cache without calling ipapi.co again
	const second = await getLocationRegion(makeTwoHopEvent());
	assert.deepEqual(await second.json(), {
		stateCode: 'CO',
		source: 'ip_lookup'
	});
	assert.equal(requestedUrls.length, 1);
});

test('GET /api/location/region ignores spoofed headers from a direct public socket peer', async () => {
	const requestedUrls = [];
	const response = await getLocationRegion(
		createRegionEvent({
			socketRemoteAddress: '198.51.100.210',
			headers: {
				'cf-ipcountry': 'US',
				'cf-region-code': 'NY',
				'cf-connecting-ip': '203.0.113.1',
				'x-real-ip': '203.0.113.2',
				'x-forwarded-for': '203.0.113.3, 172.70.1.1'
			},
			clientAddress: '203.0.113.3',
			fetchImpl: async (url) => {
				requestedUrls.push(String(url));
				return Response.json({
					country_code: 'US',
					region_code: 'TX'
				});
			}
		})
	);

	assert.deepEqual(await response.json(), {
		stateCode: 'TX',
		source: 'ip_lookup'
	});
	assert.deepEqual(requestedUrls, ['https://ipapi.co/198.51.100.210/json/']);
});

test('GET /api/location/region ignores spoofed CF headers and spoofed leftmost X-Forwarded-For on direct-to-Caddy requests bypassing Cloudflare', async () => {
	const previousDepth = process.env.XFF_DEPTH;
	process.env.XFF_DEPTH = '2';
	try {
		const requestedUrls = [];
		const directBypassXff = '203.0.113.1, 198.51.100.211';
		const response = await getLocationRegion(
			createRegionEvent({
				socketRemoteAddress: '172.18.0.5',
				headers: {
					'cf-ipcountry': 'CA',
					'cf-region-code': 'NY',
					'cf-connecting-ip': '203.0.113.1',
					'x-real-ip': '198.51.100.211',
					'x-forwarded-for': directBypassXff
				},
				clientAddress: () =>
					forwardedAddress({
						header: 'x-forwarded-for',
						value: directBypassXff,
						depth: 2,
						envPrefix: ''
					}),
				fetchImpl: async (url) => {
					requestedUrls.push(String(url));
					return Response.json({
						country_code: 'US',
						region_code: 'OR'
					});
				}
			})
		);

		assert.deepEqual(await response.json(), {
			stateCode: 'OR',
			source: 'ip_lookup'
		});
		assert.deepEqual(requestedUrls, ['https://ipapi.co/198.51.100.211/json/']);
	} finally {
		if (previousDepth === undefined) {
			delete process.env.XFF_DEPTH;
		} else {
			process.env.XFF_DEPTH = previousDepth;
		}
	}
});
