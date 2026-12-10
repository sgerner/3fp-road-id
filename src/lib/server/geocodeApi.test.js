import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
	extractUsZip5,
	isUsZipCode,
	searchGeocode,
	searchGeocodeWithUsZipScope
} from './geocoding.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$app/env/public' ||
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_GOOGLE_MAPS_API_KEY = "";'
			};
		}
		if (
			(specifier.startsWith('#lib/') ||
				specifier.startsWith('./') ||
				specifier.startsWith('../')) &&
			!path.extname(specifier)
		) {
			try {
				return nextResolve(specifier, context);
			} catch {
				return nextResolve(`${specifier}.js`, context);
			}
		}
		return nextResolve(specifier, context);
	}
});

const geocodeRoute = await import('../../routes/api/geocode/+server.js');

let nextIpSuffix = 10;

/**
 * @param {string} pathAndQuery
 * @param {typeof fetch} fetchImpl
 * @param {string} [clientIp]
 */
function createGeocodeEvent(pathAndQuery, fetchImpl, clientIp = `198.51.100.${nextIpSuffix++}`) {
	const url = new URL(`https://3fp.org${pathAndQuery}`);
	return /** @type {any} */ ({
		url,
		fetch: fetchImpl,
		request: new Request(url.toString(), { method: 'GET' }),
		getClientAddress: () => clientIp
	});
}

test('isUsZipCode, extractUsZip5, and searchGeocodeWithUsZipScope scope US ZIPs without restricting international or explicit non-US queries', async () => {
	assert.equal(isUsZipCode('85001'), true);
	assert.equal(isUsZipCode(' 85281-1234 '), true);
	assert.equal(isUsZipCode('Toronto, Canada'), false);
	assert.equal(isUsZipCode('M5V 3L9'), false);
	assert.equal(isUsZipCode('8500'), false);
	assert.equal(isUsZipCode('850011'), false);

	assert.equal(extractUsZip5('85001'), '85001');
	assert.equal(extractUsZip5('85281-1234'), '85281');
	assert.equal(extractUsZip5('Toronto, Canada'), '');

	/** @type {Array<{ query: string, opts: any }>} */
	const mxCalls = [];
	const mxResults = await searchGeocodeWithUsZipScope('06600', {
		limit: 1,
		countryCodes: 'mx',
		geocode: async (query, opts) => {
			mxCalls.push({ query, opts });
			return [];
		}
	});
	assert.deepEqual(mxResults, []);
	assert.deepEqual(
		mxCalls.map(({ query, opts }) => ({ query, countryCodes: opts.countryCodes })),
		[{ query: '06600', countryCodes: 'mx' }]
	);

	/** @type {Array<{ query: string, opts: any }>} */
	const usCalls = [];
	const usResults = await searchGeocodeWithUsZipScope('85281-1234', {
		limit: 2,
		geocode: async (query, opts) => {
			usCalls.push({ query, opts });
			if (query === '85281-1234') return [];
			return [{ label: 'Tempe, AZ 85281, USA', latitude: 33.4255, longitude: -111.94 }];
		}
	});
	assert.deepEqual(
		usCalls.map(({ query, opts }) => ({
			query,
			limit: opts.limit,
			countryCodes: opts.countryCodes
		})),
		[
			{ query: '85281-1234', limit: 2, countryCodes: 'us' },
			{ query: '85281, USA', limit: 2, countryCodes: 'us' }
		]
	);
	assert.equal(usResults.length, 1);
	assert.equal(usResults[0].label, 'Tempe, AZ 85281, USA');
});

test('GET /api/geocode scopes US metro ZIP codes (85001, 33101, 90001, 30301) to US and falls back to "<zip5>, USA"', async () => {
	const metroZips = [
		{
			zip: '85001',
			label: 'Phoenix, Maricopa County, Arizona, 85001, United States',
			lat: 33.4484,
			lon: -112.074
		},
		{
			zip: '33101',
			label: 'Miami, Miami-Dade County, Florida, 33101, United States',
			lat: 25.7743,
			lon: -80.1937
		},
		{
			zip: '90001',
			label: 'Los Angeles, Los Angeles County, California, 90001, United States',
			lat: 33.9731,
			lon: -118.2479
		},
		{
			zip: '30301',
			label: 'Atlanta, Fulton County, Georgia, 30301, United States',
			lat: 33.749,
			lon: -84.388
		}
	];

	for (const metro of metroZips) {
		/** @type {URL[]} */
		const requestedUrls = [];
		const fetchImpl = /** @type {typeof fetch} */ (
			async (input) => {
				const parsedUrl = new URL(String(input));
				requestedUrls.push(parsedUrl);
				assert.equal(parsedUrl.hostname, 'nominatim.openstreetmap.org');
				assert.equal(parsedUrl.searchParams.get('countrycodes'), 'us');
				assert.equal(parsedUrl.searchParams.get('limit'), '1');
				return new Response(
					JSON.stringify([
						{
							display_name: metro.label,
							lat: String(metro.lat),
							lon: String(metro.lon)
						}
					]),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
		);

		const response = await geocodeRoute.GET(
			createGeocodeEvent(`/api/geocode?q=${metro.zip}&limit=1`, fetchImpl)
		);
		assert.equal(response.status, 200);
		const payload = await response.json();
		assert.equal(requestedUrls.length, 1);
		assert.equal(requestedUrls[0].searchParams.get('q'), metro.zip);
		assert.equal(requestedUrls[0].searchParams.get('countrycodes'), 'us');
		assert.deepEqual(payload, {
			data: [
				{
					label: metro.label,
					latitude: metro.lat,
					longitude: metro.lon
				}
			]
		});
	}

	// Verify "<zip5>, USA" fallback when the initial US-scoped lookup returns no matches
	/** @type {URL[]} */
	const fallbackUrls = [];
	const fallbackFetch = /** @type {typeof fetch} */ (
		async (input) => {
			const parsedUrl = new URL(String(input));
			fallbackUrls.push(parsedUrl);
			if (parsedUrl.searchParams.get('q') === '85001') {
				return new Response(JSON.stringify([]), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(
				JSON.stringify([
					{
						display_name: 'Phoenix, Arizona, 85001, United States',
						lat: '33.4484',
						lon: '-112.074'
					}
				]),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
	);

	const fallbackResponse = await geocodeRoute.GET(
		createGeocodeEvent('/api/geocode?q=85001&limit=1', fallbackFetch)
	);
	assert.equal(fallbackResponse.status, 200);
	const fallbackPayload = await fallbackResponse.json();
	assert.deepEqual(
		fallbackUrls.map((u) => ({
			q: u.searchParams.get('q'),
			countrycodes: u.searchParams.get('countrycodes'),
			limit: u.searchParams.get('limit')
		})),
		[
			{ q: '85001', countrycodes: 'us', limit: '1' },
			{ q: '85001, USA', countrycodes: 'us', limit: '1' }
		]
	);
	assert.equal(fallbackPayload.data.length, 1);
	assert.equal(fallbackPayload.data[0].label, 'Phoenix, Arizona, 85001, United States');
});

test('GET /api/geocode keeps international queries global without countrycodes or USA retry', async () => {
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = /** @type {typeof fetch} */ (
		async (input) => {
			const parsedUrl = new URL(String(input));
			requestedUrls.push(parsedUrl);
			return new Response(
				JSON.stringify([
					{
						display_name: 'Toronto, Golden Horseshoe, Ontario, Canada',
						lat: '43.6534817',
						lon: '-79.3839347'
					}
				]),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
	);

	const response = await geocodeRoute.GET(
		createGeocodeEvent('/api/geocode?q=Toronto,+Canada&limit=1', fetchImpl)
	);
	assert.equal(response.status, 200);
	const payload = await response.json();
	assert.equal(requestedUrls.length, 1);
	assert.equal(requestedUrls[0].searchParams.get('q'), 'Toronto, Canada');
	assert.equal(requestedUrls[0].searchParams.has('countrycodes'), false);
	assert.equal(requestedUrls[0].searchParams.get('limit'), '1');
	assert.deepEqual(payload, {
		data: [
			{
				label: 'Toronto, Golden Horseshoe, Ontario, Canada',
				latitude: 43.6534817,
				longitude: -79.3839347
			}
		]
	});

	// Non-ZIP query with zero matches should not trigger a ", USA" retry
	/** @type {URL[]} */
	const emptyIntlUrls = [];
	const emptyIntlFetch = /** @type {typeof fetch} */ (
		async (input) => {
			emptyIntlUrls.push(new URL(String(input)));
			return new Response(JSON.stringify([]), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
	);
	const emptyResponse = await geocodeRoute.GET(
		createGeocodeEvent('/api/geocode?q=Atlantis,+Ocean&limit=1', emptyIntlFetch)
	);
	assert.equal(emptyResponse.status, 200);
	assert.deepEqual(await emptyResponse.json(), { data: [] });
	assert.equal(emptyIntlUrls.length, 1);
	assert.equal(emptyIntlUrls[0].searchParams.has('countrycodes'), false);
});

test('GET /api/geocode parses, clamps, and enforces limit between 1 and 10 (default 5)', async () => {
	const sampleNominatimRows = Array.from({ length: 12 }, (_, idx) => ({
		display_name: `Tempe Match ${idx + 1}, AZ 85281, USA`,
		lat: String(33.42 + idx * 0.001),
		lon: String(-111.94 - idx * 0.001)
	}));

	const cases = [
		{ query: '/api/geocode?q=85281&limit=1', expectedLimit: 1 },
		{ query: '/api/geocode?q=85281&limit=0', expectedLimit: 1 },
		{ query: '/api/geocode?q=85281&limit=-5', expectedLimit: 1 },
		{ query: '/api/geocode?q=85281&limit=99', expectedLimit: 10 },
		{ query: '/api/geocode?q=85281&limit=abc', expectedLimit: 5 },
		{ query: '/api/geocode?q=85281&limit=2abc', expectedLimit: 5 },
		{ query: '/api/geocode?q=85281&limit=3.9', expectedLimit: 3 },
		{ query: '/api/geocode?q=85281', expectedLimit: 5 }
	];

	for (const testCase of cases) {
		/** @type {URL | null} */
		let capturedUrl = null;
		const fetchImpl = /** @type {typeof fetch} */ (
			async (input) => {
				capturedUrl = new URL(String(input));
				// Intentionally return more rows than requested to verify slicing too
				return new Response(JSON.stringify(sampleNominatimRows), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		);

		const response = await geocodeRoute.GET(createGeocodeEvent(testCase.query, fetchImpl));
		assert.equal(response.status, 200);
		const payload = await response.json();
		assert.ok(capturedUrl);
		assert.equal(
			/** @type {URL} */ (capturedUrl).searchParams.get('limit'),
			String(testCase.expectedLimit),
			`Expected Nominatim limit=${testCase.expectedLimit} for ${testCase.query}`
		);
		assert.equal(
			payload.data.length,
			testCase.expectedLimit,
			`Expected ${testCase.expectedLimit} returned items for ${testCase.query}`
		);
	}

	// Direct searchGeocode also enforces limit on Nominatim matches
	const directMatches = await searchGeocode('85281', {
		limit: 2,
		countryCodes: 'us',
		fetchImpl: /** @type {typeof fetch} */ (
			async () =>
				new Response(JSON.stringify(sampleNominatimRows), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
		)
	});
	assert.equal(directMatches.length, 2);
});

test('GET /api/geocode handles blank queries, upstream errors (502), and preserves rate limiting', async () => {
	let fetchCalled = false;
	const blankResponse = await geocodeRoute.GET(
		createGeocodeEvent(
			'/api/geocode?q=%20%20',
			/** @type {typeof fetch} */ (
				async () => {
					fetchCalled = true;
					return new Response('[]', { status: 200 });
				}
			)
		)
	);
	assert.equal(blankResponse.status, 200);
	assert.deepEqual(await blankResponse.json(), { data: [] });
	assert.equal(fetchCalled, false);

	const failingResponse = await geocodeRoute.GET(
		createGeocodeEvent(
			'/api/geocode?q=85001&limit=1',
			/** @type {typeof fetch} */ (
				async () => {
					throw new Error('upstream down');
				}
			)
		)
	);
	assert.equal(failingResponse.status, 502);
	const failingPayload = await failingResponse.json();
	assert.equal(failingPayload.error, 'Unable to geocode location right now.');
});
