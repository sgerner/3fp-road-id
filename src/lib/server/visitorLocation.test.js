import assert from 'node:assert/strict';
import test from 'node:test';
import {
	buildGroupsDirectoryHref,
	expandRegionCandidates,
	normalizeCountryCode,
	normalizeRegionCode,
	parseProfileLocation,
	readNetworkLocation,
	resolveVisitorLocation,
	shouldSkipVisitorLocation
} from './visitorLocation.js';
import { resolveGroupsDirectoryScope, resolveRideDirectoryScope } from './proximity.js';

test('readNetworkLocation parses edge coordinates and region headers and excludes country-only headers from local scope', () => {
	const withCoords = readNetworkLocation(
		new Headers({
			'cf-ipcity': 'Council%20Bluffs',
			'cf-region-code': 'IA',
			'cf-ipcountry': 'US',
			'cf-iplatitude': '41.2619',
			'cf-iplongitude': '-95.8608'
		})
	);
	assert.equal(withCoords.city, 'Council Bluffs');
	assert.equal(withCoords.stateRegion, 'IA');
	assert.equal(withCoords.country, 'US');
	assert.equal(withCoords.latitude, 41.2619);
	assert.equal(withCoords.longitude, -95.8608);
	assert.equal(withCoords.hasCoordinates, true);
	assert.equal(withCoords.hasLocalScope, true);
	assert.equal(withCoords.source, 'approximate');
	assert.equal(withCoords.label, 'Council Bluffs, IA');

	const countryOnly = readNetworkLocation(
		new Headers({
			'cf-ipcountry': 'US'
		})
	);
	assert.equal(countryOnly.country, 'US');
	assert.equal(countryOnly.hasCoordinates, false);
	assert.equal(countryOnly.hasLocalScope, false);
	assert.equal(countryOnly.source, null);
	assert.equal(countryOnly.label, '');

	const invalidCountryAndCoords = readNetworkLocation(
		new Headers({
			'cf-ipcountry': 'XX',
			'cf-iplatitude': '195',
			'cf-iplongitude': '-95.8'
		})
	);
	assert.equal(invalidCountryAndCoords.country, '');
	assert.equal(invalidCountryAndCoords.latitude, null);
	assert.equal(invalidCountryAndCoords.longitude, null);
	assert.equal(invalidCountryAndCoords.hasLocalScope, false);
});

test('resolveVisitorLocation prioritizes saved profile preferences over edge headers and parses geocoded labels', async () => {
	const event = {
		request: new Request('https://3fp.org/groups', {
			headers: {
				'x-vercel-ip-city': 'Omaha',
				'x-vercel-ip-country-region': 'NE',
				'x-vercel-ip-country': 'US',
				'x-vercel-ip-latitude': '41.2565',
				'x-vercel-ip-longitude': '-95.9345'
			}
		}),
		cookies: { get: () => 'mock' }
	};

	const resolvedProfile = await resolveVisitorLocation(event, {
		loadUserProfile: async () => ({
			recommendation_context: {
				location: 'Phoenix, AZ',
				home_location: {
					label: 'Phoenix, Maricopa County, Arizona, United States',
					latitude: 33.4484,
					longitude: -112.074
				}
			}
		})
	});
	assert.equal(resolvedProfile.source, 'profile');
	assert.equal(resolvedProfile.city, 'Phoenix');
	assert.equal(resolvedProfile.stateRegion, 'AZ');
	assert.equal(resolvedProfile.country, 'US');
	assert.equal(resolvedProfile.latitude, 33.4484);
	assert.equal(resolvedProfile.longitude, -112.074);
	assert.equal(buildGroupsDirectoryHref(resolvedProfile), '/groups?country=US&state_region=AZ');

	const resolvedFallback = await resolveVisitorLocation(event, {
		loadUserProfile: async () => ({ recommendation_context: { location: '' } })
	});
	assert.equal(resolvedFallback.source, 'approximate');
	assert.equal(resolvedFallback.city, 'Omaha');
	assert.equal(resolvedFallback.stateRegion, 'NE');
	assert.equal(resolvedFallback.country, 'US');
});

test('parseProfileLocation handles Canadian and Australian subdivisions', () => {
	const ca = parseProfileLocation({
		recommendation_context: {
			location: 'Toronto, Ontario, Canada',
			home_location: { label: 'Toronto, Ontario, Canada', latitude: null, longitude: null }
		}
	});
	assert.equal(ca?.country, 'CA');
	assert.equal(ca?.stateRegion, 'ON');
	assert.equal(buildGroupsDirectoryHref(ca), '/groups?country=CA&state_region=ON');

	assert.equal(normalizeCountryCode('United Kingdom'), 'GB');
	assert.equal(normalizeRegionCode('US', 'US-IA'), 'IA');
	assert.deepEqual(expandRegionCandidates('US', 'ia'), ['IA', 'Iowa']);
});

test('shouldSkipVisitorLocation skips partner microsites, static assets, and API routes while keeping page and data loads', () => {
	assert.equal(
		shouldSkipVisitorLocation(
			{
				url: new URL('https://biketempe.3fp.bike/'),
				route: { id: '/' },
				request: new Request('https://biketempe.3fp.bike/')
			},
			{ micrositeSlug: 'biketempe' }
		),
		true
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/biketempe'),
			route: { id: '/[siteSlug]' },
			request: new Request('https://3fp.org/biketempe')
		}),
		true
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/_app/immutable/entry.js'),
			route: { id: null },
			request: new Request('https://3fp.org/_app/immutable/entry.js')
		}),
		true
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/images/default-ride.webp'),
			route: { id: null },
			request: new Request('https://3fp.org/images/default-ride.webp')
		}),
		true
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/api/rides'),
			route: { id: '/api/rides' },
			request: new Request('https://3fp.org/api/rides')
		}),
		true
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/groups'),
			route: { id: '/groups' },
			request: new Request('https://3fp.org/groups')
		}),
		false
	);
	assert.equal(
		shouldSkipVisitorLocation({
			url: new URL('https://3fp.org/groups/__data.json'),
			route: { id: '/groups' },
			request: new Request('https://3fp.org/groups/__data.json')
		}),
		false
	);
});

test('resolveGroupsDirectoryScope enforces private, no-store cache headers on implicit visitor proximity and yields to explicit URL params and Clear', () => {
	const visitorLocation = {
		city: 'Council Bluffs',
		region: 'IA',
		stateRegion: 'IA',
		country: 'US',
		label: 'Council Bluffs, IA',
		latitude: 41.2619,
		longitude: -95.8608,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	// Direct visit to /groups applies visitorLocation and sets private, no-store
	const directScope = resolveGroupsDirectoryScope({
		url: new URL('https://3fp.org/groups'),
		visitorLocation
	});
	assert.equal(directScope.proximityActive, true);
	assert.equal(directScope.sort, 'proximity');
	assert.equal(directScope.shouldSetPrivateNoStore, true);
	assert.equal(directScope.proximityLabel, 'Council Bluffs, IA');

	// Homepage CTA with explicit country & state_region overrides middleware default cleanly
	const filteredScope = resolveGroupsDirectoryScope({
		url: new URL('https://3fp.org/groups?country=US&state_region=IA'),
		visitorLocation
	});
	assert.equal(filteredScope.proximityActive, false);
	assert.equal(filteredScope.sort, 'name');
	assert.equal(filteredScope.shouldSetPrivateNoStore, false);
	assert.equal(filteredScope.country, 'US');
	assert.equal(filteredScope.state_region, 'IA');

	// Clear action (?sort=name) overrides middleware default cleanly
	const clearedScope = resolveGroupsDirectoryScope({
		url: new URL('https://3fp.org/groups?sort=name'),
		visitorLocation
	});
	assert.equal(clearedScope.proximityActive, false);
	assert.equal(clearedScope.sort, 'name');
	assert.equal(clearedScope.shouldSetPrivateNoStore, false);

	// Country-only visitor does not trigger local proximity sort or private cache header
	const countryOnlyScope = resolveGroupsDirectoryScope({
		url: new URL('https://3fp.org/groups'),
		visitorLocation: {
			city: '',
			region: '',
			stateRegion: '',
			country: 'US',
			label: '',
			latitude: null,
			longitude: null,
			source: null,
			hasCoordinates: false,
			hasLocalScope: false
		}
	});
	assert.equal(countryOnlyScope.proximityActive, false);
	assert.equal(countryOnlyScope.shouldSetPrivateNoStore, false);
});

test('resolveVisitorLocation ignores spoofed edge headers from public socket peers and untrusted direct-to-Caddy hops while honoring Cloudflare hops', async () => {
	const spoofedHeaders = {
		'cf-ipcity': 'Tempe',
		'cf-region-code': 'AZ',
		'cf-ipcountry': 'US',
		'cf-iplatitude': '33.4255',
		'cf-iplongitude': '-111.9400'
	};

	const fromPublicSocket = await resolveVisitorLocation(
		{
			request: new Request('https://3fp.org/groups', { headers: spoofedHeaders }),
			platform: { req: { socket: { remoteAddress: '198.51.100.210' } } },
			cookies: { get: () => '' }
		},
		{ loadUserProfile: async () => null }
	);
	assert.equal(fromPublicSocket.hasLocalScope, false);
	assert.equal(fromPublicSocket.source, null);
	assert.equal(fromPublicSocket.country, '');

	const fromUntrustedDirectCaddyHop = await resolveVisitorLocation(
		{
			request: new Request('https://3fp.org/groups', {
				headers: {
					...spoofedHeaders,
					'x-forwarded-for': '203.0.113.9, 198.51.100.211'
				}
			}),
			platform: { req: { socket: { remoteAddress: '172.18.0.5' } } },
			cookies: { get: () => '' }
		},
		{ loadUserProfile: async () => null }
	);
	assert.equal(fromUntrustedDirectCaddyHop.hasLocalScope, false);
	assert.equal(fromUntrustedDirectCaddyHop.source, null);
	assert.equal(fromUntrustedDirectCaddyHop.country, '');

	const fromTrustedCloudflareHop = await resolveVisitorLocation(
		{
			request: new Request('https://3fp.org/groups', {
				headers: {
					...spoofedHeaders,
					'x-forwarded-for': '203.0.113.9, 172.70.42.10'
				}
			}),
			platform: { req: { socket: { remoteAddress: '172.18.0.5' } } },
			cookies: { get: () => '' }
		},
		{ loadUserProfile: async () => null }
	);
	assert.equal(fromTrustedCloudflareHop.hasLocalScope, true);
	assert.equal(fromTrustedCloudflareHop.source, 'approximate');
	assert.equal(fromTrustedCloudflareHop.city, 'Tempe');
	assert.equal(fromTrustedCloudflareHop.stateRegion, 'AZ');
});

test('resolveRideDirectoryScope enforces private, no-store cache headers on implicit visitor proximity and yields to explicit location, club, and sort params', () => {
	const visitorLocation = {
		city: 'Tempe',
		region: 'AZ',
		stateRegion: 'AZ',
		country: 'US',
		label: 'Tempe, AZ',
		latitude: 33.4255,
		longitude: -111.94,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const directScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride'),
		visitorLocation
	});
	assert.equal(directScope.proximityActive, true);
	assert.equal(directScope.sort, 'proximity');
	assert.equal(directScope.shouldSetPrivateNoStore, true);
	assert.equal(directScope.proximityLabel, 'Tempe, AZ');
	assert.equal(directScope.visitorHasLocalScope, true);

	// Difficulty and view params keep local proximity active
	const casualMapScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?difficulty=Casual&view=map'),
		visitorLocation
	});
	assert.equal(casualMapScope.proximityActive, true);
	assert.equal(casualMapScope.shouldSetPrivateNoStore, true);

	// Explicit country/state_region/city overrides implicit proximity
	const locationScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?country=US&state_region=CO&city=Denver'),
		visitorLocation
	});
	assert.equal(locationScope.proximityActive, false);
	assert.equal(locationScope.sort, 'date');
	assert.equal(locationScope.shouldSetPrivateNoStore, false);

	// Explicit host_group_id overrides implicit proximity so all club rides appear
	const clubScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?host_group_id=club-42'),
		visitorLocation
	});
	assert.equal(clubScope.proximityActive, false);
	assert.equal(clubScope.sort, 'date');
	assert.equal(clubScope.shouldSetPrivateNoStore, false);

	// Explicit nationwide sort (?sort=date or ?sort=name) overrides implicit proximity
	const nationwideDateScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?sort=date'),
		visitorLocation
	});
	assert.equal(nationwideDateScope.proximityActive, false);
	assert.equal(nationwideDateScope.sort, 'date');
	assert.equal(nationwideDateScope.shouldSetPrivateNoStore, false);

	const alphaScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?sort=name'),
		visitorLocation
	});
	assert.equal(alphaScope.proximityActive, false);
	assert.equal(alphaScope.sort, 'name');
	assert.equal(alphaScope.shouldSetPrivateNoStore, false);

	// Explicit scope=global overrides implicit visitor proximity and omits private cache header
	const globalScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride?scope=global'),
		visitorLocation
	});
	assert.equal(globalScope.proximityActive, false);
	assert.equal(globalScope.sort, 'date');
	assert.equal(globalScope.shouldSetPrivateNoStore, false);

	// Country-only visitor does not trigger proximity or private cache header
	const countryOnlyScope = resolveRideDirectoryScope({
		url: new URL('https://3fp.org/ride'),
		visitorLocation: {
			city: '',
			region: '',
			stateRegion: '',
			country: 'US',
			label: '',
			latitude: null,
			longitude: null,
			source: null,
			hasCoordinates: false,
			hasLocalScope: false
		}
	});
	assert.equal(countryOnlyScope.proximityActive, false);
	assert.equal(countryOnlyScope.shouldSetPrivateNoStore, false);
	assert.equal(countryOnlyScope.visitorHasLocalScope, false);
});
