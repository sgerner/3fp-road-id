import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VIRTUAL_PUBLIC_ENV = 'virtual:geocoding-test-public-env';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/public') {
			return { url: VIRTUAL_PUBLIC_ENV, shortCircuit: true };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return { url: pathToFileURL(candidate).href, shortCircuit: true };
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === VIRTUAL_PUBLIC_ENV) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export let PUBLIC_GOOGLE_MAPS_API_KEY = '';
					export function __setGoogleMapsApiKey(value) {
						PUBLIC_GOOGLE_MAPS_API_KEY = value;
					}
				`
			};
		}
		return nextLoad(url, context);
	}
});

const publicEnv = /** @type {any} */ (await import('$app/env/public'));
const { searchGeocode } = await import('./geocoding.js');
const { GET } = await import('../../routes/api/geocode/+server.js');

function createJsonResponse(payload, status = 200) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

/** @returns {any} */
function createGeocodeEvent(search, fetchImpl, ip = '198.51.100.1') {
	const url = new URL(`https://3fp.org/api/geocode${search}`);
	return {
		url,
		fetch: fetchImpl,
		request: new Request(url),
		getClientAddress: () => ip
	};
}

test('searchGeocode biases 5-digit US ZIP codes to US when countryCodes is omitted', async () => {
	publicEnv.__setGoogleMapsApiKey('');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		return createJsonResponse([
			{
				display_name: 'Phoenix, Maricopa County, Arizona, 85001, United States',
				lat: '33.4484',
				lon: '-112.0740'
			}
		]);
	};

	const results = await searchGeocode('85001', { limit: 1, fetchImpl });

	assert.equal(requestedUrls.length, 1);
	assert.equal(requestedUrls[0].hostname, 'nominatim.openstreetmap.org');
	assert.equal(requestedUrls[0].searchParams.get('q'), '85001');
	assert.equal(requestedUrls[0].searchParams.get('countrycodes'), 'us');
	assert.equal(requestedUrls[0].searchParams.get('limit'), '1');
	assert.deepEqual(results, [
		{
			label: 'Phoenix, Maricopa County, Arizona, 85001, United States',
			latitude: 33.4484,
			longitude: -112.074,
			source: 'nominatim'
		}
	]);
});

test('searchGeocode retries ZIP+4 once with "<zip5>, USA" when primary lookup returns no matches', async () => {
	publicEnv.__setGoogleMapsApiKey('');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		if (url.searchParams.get('q') === '85001-1234') {
			return createJsonResponse([]);
		}
		return createJsonResponse([
			{
				display_name: 'Phoenix, Arizona, 85001, United States',
				lat: '33.4484',
				lon: '-112.0740'
			}
		]);
	};

	const results = await searchGeocode('85001-1234', { limit: 3, fetchImpl });

	assert.equal(requestedUrls.length, 2);
	assert.equal(requestedUrls[0].searchParams.get('q'), '85001-1234');
	assert.equal(requestedUrls[0].searchParams.get('countrycodes'), 'us');
	assert.equal(requestedUrls[1].searchParams.get('q'), '85001, USA');
	assert.equal(requestedUrls[1].searchParams.get('countrycodes'), 'us');
	assert.equal(requestedUrls[1].searchParams.get('limit'), '3');
	assert.equal(results.length, 1);
	assert.equal(results[0].latitude, 33.4484);
	assert.equal(results[0].longitude, -112.074);
});

test('searchGeocode fails closed with empty array when both US ZIP lookups return no matches', async () => {
	publicEnv.__setGoogleMapsApiKey('test-google-key');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		if (url.hostname === 'maps.googleapis.com') {
			return createJsonResponse({ status: 'ZERO_RESULTS', results: [] });
		}
		return createJsonResponse([]);
	};

	try {
		const results = await searchGeocode('00000', { limit: 2, fetchImpl });

		assert.deepEqual(results, []);
		assert.equal(requestedUrls.length, 4);
		assert.equal(requestedUrls[0].hostname, 'nominatim.openstreetmap.org');
		assert.equal(requestedUrls[0].searchParams.get('q'), '00000');
		assert.equal(requestedUrls[0].searchParams.get('countrycodes'), 'us');
		assert.equal(requestedUrls[1].hostname, 'maps.googleapis.com');
		assert.equal(requestedUrls[1].searchParams.get('address'), '00000');
		assert.equal(requestedUrls[1].searchParams.get('components'), 'country:US');
		assert.equal(requestedUrls[2].hostname, 'nominatim.openstreetmap.org');
		assert.equal(requestedUrls[2].searchParams.get('q'), '00000, USA');
		assert.equal(requestedUrls[2].searchParams.get('countrycodes'), 'us');
		assert.equal(requestedUrls[3].hostname, 'maps.googleapis.com');
		assert.equal(requestedUrls[3].searchParams.get('address'), '00000, USA');
		assert.equal(requestedUrls[3].searchParams.get('components'), 'country:US');
	} finally {
		publicEnv.__setGoogleMapsApiKey('');
	}
});

test('searchGeocode respects explicit countryCodes overrides without US bias or ", USA" retry', async () => {
	publicEnv.__setGoogleMapsApiKey('');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		return createJsonResponse([]);
	};

	const results = await searchGeocode('85001', { limit: 1, countryCodes: 'mx', fetchImpl });

	assert.deepEqual(results, []);
	assert.equal(requestedUrls.length, 1);
	assert.equal(requestedUrls[0].searchParams.get('q'), '85001');
	assert.equal(requestedUrls[0].searchParams.get('countrycodes'), 'mx');
});

test('searchGeocode keeps global behavior for non-ZIP queries when countryCodes is omitted', async () => {
	publicEnv.__setGoogleMapsApiKey('');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		return createJsonResponse([
			{
				display_name: 'Toronto, Golden Horseshoe, Ontario, Canada',
				lat: '43.6535',
				lon: '-79.3839'
			}
		]);
	};

	const results = await searchGeocode('Toronto, ON', { fetchImpl });

	assert.equal(requestedUrls.length, 1);
	assert.equal(requestedUrls[0].searchParams.get('q'), 'Toronto, ON');
	assert.equal(requestedUrls[0].searchParams.get('countrycodes'), null);
	assert.equal(requestedUrls[0].searchParams.get('limit'), '5');
	assert.equal(results[0].label, 'Toronto, Golden Horseshoe, Ontario, Canada');
});

test('/api/geocode clamps limit (1..10, default 5) and forwards optional ISO countryCodes', async () => {
	publicEnv.__setGoogleMapsApiKey('');
	/** @type {URL[]} */
	const requestedUrls = [];
	const fetchImpl = async (input) => {
		const url = new URL(String(input));
		requestedUrls.push(url);
		return createJsonResponse([
			{
				display_name: 'Phoenix, Arizona, 85001, United States',
				lat: '33.4484',
				lon: '-112.0740'
			}
		]);
	};

	const cases = [
		{ search: '?q=85001', expectedLimit: '5', expectedCountryCodes: 'us' },
		{ search: '?q=85001&limit=1', expectedLimit: '1', expectedCountryCodes: 'us' },
		{ search: '?q=85001&limit=0', expectedLimit: '1', expectedCountryCodes: 'us' },
		{ search: '?q=85001&limit=-10', expectedLimit: '1', expectedCountryCodes: 'us' },
		{ search: '?q=85001&limit=25', expectedLimit: '10', expectedCountryCodes: 'us' },
		{ search: '?q=85001&limit=not-a-number', expectedLimit: '5', expectedCountryCodes: 'us' },
		{
			search: '?q=85001&limit=2&countryCodes=MX',
			expectedLimit: '2',
			expectedCountryCodes: 'mx'
		},
		{
			search: '?q=Phoenix&limit=3&countryCodes=US,%20CA,%20invalid',
			expectedLimit: '3',
			expectedCountryCodes: 'us,ca'
		},
		{
			search: '?q=Phoenix&countryCodes=not-iso',
			expectedLimit: '5',
			expectedCountryCodes: null
		}
	];

	for (const [index, testCase] of cases.entries()) {
		requestedUrls.length = 0;
		const response = await GET(
			createGeocodeEvent(testCase.search, fetchImpl, `198.51.100.${index + 10}`)
		);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.data.length, 1);
		assert.equal(requestedUrls.length, 1);
		assert.equal(requestedUrls[0].searchParams.get('limit'), testCase.expectedLimit);
		assert.equal(requestedUrls[0].searchParams.get('countrycodes'), testCase.expectedCountryCodes);
	}
});
