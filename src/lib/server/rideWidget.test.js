import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	DEFAULT_RIDE_WIDGET_HEIGHT,
	DEFAULT_RIDE_WIDGET_RADIUS_MILES,
	aggregateUpcomingRideOrganizations,
	buildRideWidgetSearchParams,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';
import {
	applySecurityAndFramingHeaders,
	isEmbeddableWidgetFramePath,
	loadRideWidgetBuilderData,
	loadRideWidgetFrameData,
	resolveRadiusState
} from './rideWidgetServer.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('Caddyfile.fragment exempts /ride/widget/frame from global security_headers while keeping security_headers on other routes', () => {
	const caddyfile = fs.readFileSync(path.join(repoRoot, 'ops/farin/Caddyfile.fragment'), 'utf8');

	assert.match(
		caddyfile,
		/@widget_frame\s+path\s+\/ride\/widget\/frame\s+\/ride\/widget\/frame\/\*/
	);
	const widgetBlockMatch = caddyfile.match(/handle\s+@widget_frame\s*\{([\s\S]*?)\n\t\}/);
	assert.ok(widgetBlockMatch, 'Expected handle @widget_frame block in Caddyfile.fragment');
	const widgetBlock = widgetBlockMatch[1];

	assert.doesNotMatch(widgetBlock, /import\s+security_headers/);
	assert.match(widgetBlock, /-X-Frame-Options/);
	assert.match(widgetBlock, /reverse_proxy\s+3fp-web:3000/);

	const fallbackBlockMatch = caddyfile.match(/\thandle\s*\{([\s\S]*?)\n\t\}/);
	assert.ok(fallbackBlockMatch, 'Expected fallback handle block for non-widget routes');
	assert.match(fallbackBlockMatch[1], /import\s+security_headers/);
	assert.match(fallbackBlockMatch[1], /reverse_proxy\s+3fp-web:3000/);
});

test('applySecurityAndFramingHeaders omits framing restrictions only on /ride/widget/frame and enforces them elsewhere', () => {
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/frame'), true);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/frame/sub'), true);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget'), false);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/framework'), false);
	assert.equal(isEmbeddableWidgetFramePath('/'), false);

	const frameHeaders = new Headers();
	applySecurityAndFramingHeaders(frameHeaders, '/ride/widget/frame', { protocol: 'https:' });
	assert.equal(frameHeaders.get('x-frame-options'), null);
	assert.equal(frameHeaders.get('content-security-policy'), null);
	assert.equal(frameHeaders.get('x-content-type-options'), 'nosniff');
	assert.equal(frameHeaders.get('strict-transport-security'), 'max-age=31536000');

	for (const nonFramePath of ['/', '/ride', '/ride/widget', '/ride/widget/framework']) {
		const headers = new Headers();
		applySecurityAndFramingHeaders(headers, nonFramePath, { protocol: 'https:' });
		assert.equal(
			headers.get('x-frame-options'),
			'SAMEORIGIN',
			`Expected SAMEORIGIN on ${nonFramePath}`
		);
		assert.equal(
			headers.get('content-security-policy'),
			"frame-ancestors 'self'",
			`Expected frame-ancestors 'self' on ${nonFramePath}`
		);
	}
});

test('aggregateUpcomingRideOrganizations returns only active host groups with accurate ride counts', () => {
	assert.deepEqual(
		aggregateUpcomingRideOrganizations([
			{ id: '1', title: 'Independent Morning Loop', group: null },
			{ id: '2', title: 'Solo Gravel', group: {} }
		]),
		[]
	);

	const aggregated = aggregateUpcomingRideOrganizations([
		{
			id: '1',
			group: {
				slug: 'Tempe-Bicycle-Action-Group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ'
			}
		},
		{
			id: '2',
			group: {
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ'
			}
		},
		{
			id: '3',
			group: [
				{
					slug: ' desert-spokes ',
					name: 'Desert Spokes',
					city: 'Phoenix',
					state_region: 'AZ'
				}
			]
		},
		{ id: '4', group: null }
	]);

	assert.deepEqual(aggregated, [
		{
			slug: 'desert-spokes',
			name: 'Desert Spokes',
			city: 'Phoenix',
			state: 'AZ',
			rideCount: 1
		},
		{
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state: 'AZ',
			rideCount: 2
		}
	]);
});

test('loadRideWidgetBuilderData derives organizations from upcoming rides without 400-row group slice and resolves URL preselection', async () => {
	const builderServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/+page.server.js'),
		'utf8'
	);
	assert.doesNotMatch(builderServerSource, /\.limit\(\s*400\s*\)/);

	const zeroGroupResult = await loadRideWidgetBuilderData({
		url: new URL('https://3fp.org/ride/widget'),
		fetchImpl: /** @type {any} */ (
			async (input) => {
				assert.equal(String(input), '/api/rides');
				return new Response(
					JSON.stringify({
						data: [
							{ id: 'r1', slug: 'solo-ride-1', group: null },
							{ id: 'r2', slug: 'solo-ride-2', group: null }
						]
					}),
					{ status: 200 }
				);
			}
		)
	});

	assert.deepEqual(zeroGroupResult.organizations, []);
	assert.equal(zeroGroupResult.preselectedOrganization, null);
	assert.equal(zeroGroupResult.totalUpcomingRides, 2);

	const preselectedZeroRideResult = await loadRideWidgetBuilderData({
		url: new URL('https://3fp.org/ride/widget?org=tbag'),
		fetchImpl: /** @type {any} */ (
			async () =>
				new Response(JSON.stringify({ data: [{ id: 'r1', slug: 'solo-ride-1', group: null }] }), {
					status: 200
				})
		),
		lookupPreselectedGroup: async (slug) => ({
			slug,
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ'
		})
	});

	assert.deepEqual(preselectedZeroRideResult.organizations, []);
	assert.deepEqual(preselectedZeroRideResult.preselectedOrganization, {
		slug: 'tbag',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state: 'AZ',
		rideCount: 0
	});
});

test('widgetConfig encodes custom iframeHeight in stateless query URLs while keeping default microsite URLs clean', () => {
	const defaults = normalizeRideWidgetConfig({});
	assert.equal(defaults.iframeHeight, DEFAULT_RIDE_WIDGET_HEIGHT);
	assert.equal(defaults.radiusMiles, null);
	assert.equal(buildRideWidgetSearchParams(defaults).toString(), '');

	// Custom height round-trips through search params without manual saving
	const custom = normalizeRideWidgetConfig({
		near: '85281',
		iframeHeight: 720,
		theme: 'dark',
		defaultTab: 'calendar'
	});
	// near without explicit radius pairs automatically to 25 miles
	assert.equal(custom.radiusMiles, DEFAULT_RIDE_WIDGET_RADIUS_MILES);
	assert.equal(custom.iframeHeight, 720);

	const params = buildRideWidgetSearchParams(custom);
	assert.equal(params.get('near'), '85281');
	assert.equal(params.get('radius'), '25');
	assert.equal(params.get('height'), '720');
	assert.equal(params.get('theme'), 'dark');
	assert.equal(params.get('tab'), 'calendar');

	const parsed = parseRideWidgetConfigFromSearchParams(params);
	assert.deepEqual(parsed, custom);

	// Legacy city/state and coordinate params still resolve
	const legacyCityState = parseRideWidgetConfigFromSearchParams(
		new URLSearchParams('city=Tempe&state=AZ&h=640')
	);
	assert.equal(legacyCityState.city, 'Tempe');
	assert.equal(legacyCityState.state, 'AZ');
	assert.equal(legacyCityState.location, 'Tempe AZ');
	assert.equal(legacyCityState.radiusMiles, null);
	assert.equal(legacyCityState.iframeHeight, 640);

	const legacyCoords = parseRideWidgetConfigFromSearchParams(
		new URLSearchParams('lat=33.4255&lng=-111.94')
	);
	assert.equal(legacyCoords.latitude, 33.4255);
	assert.equal(legacyCoords.longitude, -111.94);
	assert.equal(legacyCoords.radiusMiles, 25);
});

test('resolveRadiusState and loadRideWidgetFrameData prevent unfiltered leaks when geocoding finds no match', async () => {
	const sampleRides = [
		{
			id: 'tempe',
			slug: 'tempe-ride',
			title: 'Tempe Loop',
			startLatitude: 33.4255,
			startLongitude: -111.94,
			startLocationName: 'Tempe Beach Park',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			group: { id: '11111111-1111-4111-8111-111111111111', slug: 'tbag', name: 'TBAG' }
		},
		{
			id: 'tucson',
			slug: 'tucson-ride',
			title: 'Tucson Climb',
			startLatitude: 32.2226,
			startLongitude: -110.9747,
			startLocationName: 'Mercado',
			startLocationAddress: '100 S Avenida del Convento, Tucson, AZ 85745',
			group: null
		}
	];

	// Matched postal code filters within 25 miles
	const matchedConfig = normalizeRideWidgetConfig({ near: '85281' });
	const matchedRadius = await resolveRadiusState(matchedConfig, {
		geocode: async () => [{ label: 'Tempe, AZ 85281, USA', latitude: 33.4255, longitude: -111.94 }]
	});
	assert.equal(matchedRadius.geocodeUnmatched, false);
	assert.ok(matchedRadius.center);
	const nearbyRides = filterRidesForWidget(sampleRides, matchedConfig, {
		center: matchedRadius.center
	});
	assert.deepEqual(
		nearbyRides.map((r) => r.slug),
		['tempe-ride']
	);

	// Unmatched geocode sets geocodeUnmatched=true and returns 0 rides instead of all rides
	const frameData = await loadRideWidgetFrameData({
		url: new URL('https://3fp.org/ride/widget/frame?near=00000-invalid&radius=25'),
		fetchImpl: /** @type {any} */ (
			async () => new Response(JSON.stringify({ data: sampleRides }), { status: 200 })
		),
		geocode: async () => []
	});
	assert.equal(frameData.geocodeUnmatched, true);
	assert.equal(frameData.geocodeQuery, '00000-invalid');
	assert.equal(frameData.center, null);
	assert.deepEqual(frameData.rides, []);

	// Saved wid and selected_groups host_scope still resolve cleanly
	const wid = '22222222-2222-4222-8222-222222222222';
	const groupId = '11111111-1111-4111-8111-111111111111';
	const savedFrameData = await loadRideWidgetFrameData({
		url: new URL(
			`https://3fp.org/ride/widget/frame?wid=${wid}&host_scope=selected_groups&group_ids=${groupId}`
		),
		fetchImpl: /** @type {any} */ (
			async (input) => {
				const target = String(input);
				if (target === `/api/ride-widgets/${wid}`) {
					return new Response(
						JSON.stringify({
							data: {
								id: wid,
								config: { city: 'Tempe', state: 'AZ', iframeHeight: 740 }
							}
						}),
						{ status: 200 }
					);
				}
				return new Response(JSON.stringify({ data: sampleRides }), { status: 200 });
			}
		),
		geocode: async () => []
	});
	assert.equal(savedFrameData.widgetId, wid);
	assert.equal(savedFrameData.config.iframeHeight, 740);
	assert.deepEqual(
		savedFrameData.rides.map((r) => r.slug),
		['tempe-ride']
	);
});

test('widget builder and frame templates enforce single timezone badge, full filter reset, debounced preview, and single share panel', () => {
	const frameSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(frameSource, /tz-chip/);
	assert.match(frameSource, /<span class="tz-badge">\{tzBadge\}<\/span>/);
	assert.match(frameSource, /datePreset !== 'anytime'/);
	assert.match(frameSource, /customStartDate = ''/);
	assert.match(frameSource, /customEndDate = ''/);
	assert.match(frameSource, /data\?\.geocodeUnmatched/);

	const builderSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/+page.svelte'),
		'utf8'
	);
	assert.match(builderSource, /SearchableSelect/);
	assert.match(builderSource, /PREVIEW_DEBOUNCE_MS/);
	assert.match(builderSource, /src=\{debouncedPreviewPath\}/);
	assert.doesNotMatch(builderSource, /Save short URL/);
	assert.doesNotMatch(builderSource, /saveAsShortWidget/);
});
