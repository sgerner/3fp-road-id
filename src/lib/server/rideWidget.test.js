import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveRootLayoutWrapperMode } from '../microsites/host.js';
import {
	DEFAULT_RIDE_WIDGET_HEIGHT,
	DEFAULT_RIDE_WIDGET_RADIUS_MILES,
	MAX_COMPACT_WIDGET_CONFIG_BYTES,
	aggregateUpcomingRideOrganizations,
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	encodeRideWidgetConfig,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';
import {
	loadRideWidgetBuilderData,
	loadRideWidgetFrameData,
	resolveRadiusState
} from './rideWidgetServer.js';
import { applySecurityAndFramingHeaders, isEmbeddableWidgetFramePath } from './securityHeaders.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$app/env/public' ||
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_GOOGLE_MAPS_API_KEY = ""; export const PUBLIC_SUPABASE_URL = "https://ci-placeholder.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "ci-placeholder"; export const PUBLIC_URL_BASE = "https://3fp.org"; export const env = {};'
			};
		}
		if (
			specifier === '$app/env/private' ||
			specifier === '$env/static/private' ||
			specifier === '$env/dynamic/private'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const SUPABASE_SERVICE_ROLE_KEY = ""; export const env = {};'
			};
		}
		if (
			(specifier.startsWith('#lib/') ||
				specifier.startsWith('./') ||
				specifier.startsWith('../')) &&
			!path.extname(specifier)
		) {
			return nextResolve(`${specifier}.js`, context);
		}
		return nextResolve(specifier, context);
	}
});

const widgetBuilderRoute = await import('../../routes/ride/widget/+page.server.js');
const widgetFrameRoute = await import('../../routes/ride/widget/frame/+page.server.js');

test('Caddyfile.fragment and Farin README document SvelteKit header ownership, #170 coordination, Caddy validate/reload, and dual-host checks', () => {
	const caddyfile = fs.readFileSync(path.join(repoRoot, 'ops/farin/Caddyfile.fragment'), 'utf8');

	assert.match(caddyfile, /3fp\.org,\s*www\.3fp\.org\s*\{/);
	assert.doesNotMatch(caddyfile, /import\s+security_headers/);
	assert.doesNotMatch(caddyfile, /@widget_frame/);
	assert.doesNotMatch(caddyfile, /X-Frame-Options/i);
	assert.doesNotMatch(caddyfile, /frame-ancestors/i);
	assert.match(caddyfile, /reverse_proxy\s+3fp-web:3000/);

	const readme = fs.readFileSync(path.join(repoRoot, 'ops/farin/README.md'), 'utf8');
	assert.match(readme, /src\/lib\/server\/securityHeaders\.js/);
	assert.match(readme, /applySecurityAndFramingHeaders/);
	assert.match(readme, /#170/);
	assert.match(readme, /#190/);
	assert.match(readme, /application deploy does not apply `\/root\/wazi2\/ops\/Caddyfile` changes/);
	assert.match(readme, /caddy validate --config \/etc\/caddy\/Caddyfile/);
	assert.match(readme, /caddy reload --config \/etc\/caddy\/Caddyfile/);
	assert.match(
		readme,
		/ops\/farin\/verify-host-headers\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org/
	);

	const rideLayout = fs.readFileSync(path.join(repoRoot, 'src/routes/ride/+layout.svelte'), 'utf8');
	assert.match(
		rideLayout,
		/pathname === '\/ride\/widget\/frame' \|\| pathname\.startsWith\('\/ride\/widget\/frame\/'\)/
	);
});

test('applySecurityAndFramingHeaders grants frame-ancestors * only on /ride/widget/frame* and enforces SAMEORIGIN elsewhere', () => {
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/frame'), true);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/frame/sub'), true);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget'), false);
	assert.equal(isEmbeddableWidgetFramePath('/ride/widget/framework'), false);
	assert.equal(isEmbeddableWidgetFramePath('/'), false);

	assert.equal(
		resolveRootLayoutWrapperMode({ pathname: '/ride/widget/frame' }),
		'standalone-shell'
	);
	assert.equal(
		resolveRootLayoutWrapperMode({ pathname: '/ride/widget/frame/sub' }),
		'standalone-shell'
	);
	assert.equal(
		resolveRootLayoutWrapperMode({ pathname: '/ride/widget/frame/sub', hasError: true }),
		'standalone-main'
	);
	assert.equal(resolveRootLayoutWrapperMode({ pathname: '/ride/widget/framework' }), 'app-shell');

	const frameHeaders = new Headers({
		'x-frame-options': 'SAMEORIGIN',
		'content-security-policy': "default-src 'self'; frame-ancestors 'self'"
	});
	applySecurityAndFramingHeaders(frameHeaders, '/ride/widget/frame', { protocol: 'https:' });
	assert.equal(frameHeaders.get('x-frame-options'), null);
	assert.equal(
		frameHeaders.get('content-security-policy'),
		"default-src 'self'; frame-ancestors *"
	);
	assert.equal(frameHeaders.get('x-content-type-options'), 'nosniff');
	assert.equal(frameHeaders.get('strict-transport-security'), 'max-age=31536000');

	const forwardedFrameHeaders = new Headers();
	applySecurityAndFramingHeaders(forwardedFrameHeaders, '/ride/widget/frame/embed', {
		protocol: 'http:',
		forwardedProto: 'https'
	});
	assert.equal(forwardedFrameHeaders.get('x-frame-options'), null);
	assert.equal(forwardedFrameHeaders.get('content-security-policy'), 'frame-ancestors *');
	assert.equal(forwardedFrameHeaders.get('strict-transport-security'), 'max-age=31536000');

	for (const nonFramePath of [
		'/',
		'/api/health',
		'/ride',
		'/ride/widget',
		'/ride/widget/framework'
	]) {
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

test('verify-host-headers.sh validates widget-frame exception and ordinary protections across both 3fp.org and www.3fp.org and rejects unsynchronized proxy headers', async () => {
	const verifyScript = path.join(repoRoot, 'ops/farin/verify-host-headers.sh');
	/** @type {'clean' | 'duplicate-security-headers' | 'http-500' | 'wrong-redirect-location' | 'missing-redirect-location'} */
	let proxyMode = 'clean';
	/** @type {string[]} */
	const observedHosts = [];

	const server = http.createServer((req, res) => {
		const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');
		const hostHeader = String(req.headers.host || '');
		observedHosts.push(`${hostHeader}${rawUrl.pathname}`);

		const headers = new Headers();
		applySecurityAndFramingHeaders(headers, rawUrl.pathname, {
			protocol: 'http:',
			forwardedProto: String(req.headers['x-forwarded-proto'] || '')
		});

		const status =
			proxyMode === 'http-500'
				? 500
				: rawUrl.pathname === '/3feetpls'
					? 301
					: rawUrl.pathname === '/ride/widget/frame/subpath-check' ||
						  rawUrl.pathname === '/ride/widget/framework'
						? 404
						: 200;
		res.statusCode = status;
		if (status === 301 && proxyMode !== 'missing-redirect-location') {
			res.setHeader(
				'location',
				proxyMode === 'wrong-redirect-location' ? '/roadid/wrong' : '/roadid/3feetpls'
			);
		}
		for (const [name, value] of headers.entries()) {
			res.setHeader(name, value);
		}
		if (proxyMode === 'duplicate-security-headers') {
			// Simulate Farin's actual host (security_headers) snippet before Caddy reload:
			// duplicates x-content-type-options, referrer-policy, strict-transport-security, and forces
			// x-frame-options: SAMEORIGIN while leaving permissions-policy at 1 copy.
			res.setHeader('x-content-type-options', ['nosniff', 'nosniff']);
			res.setHeader('referrer-policy', [
				'strict-origin-when-cross-origin',
				'strict-origin-when-cross-origin'
			]);
			res.setHeader('strict-transport-security', ['max-age=31536000', 'max-age=31536000']);
			const existingXfo = headers.get('x-frame-options');
			res.setHeader('x-frame-options', existingXfo ? [existingXfo, 'SAMEORIGIN'] : 'SAMEORIGIN');
		}
		res.end(rawUrl.pathname === '/api/health' ? '{"ok":true}' : '<html></html>');
	});

	/**
	 * @param {string[]} args
	 * @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
	 */
	const runVerifyScript = (args) =>
		new Promise((resolve, reject) => {
			const child = spawn('bash', [verifyScript, ...args], {
				stdio: ['ignore', 'pipe', 'pipe']
			});
			let stdout = '';
			let stderr = '';
			child.stdout.setEncoding('utf8');
			child.stderr.setEncoding('utf8');
			child.stdout.on('data', (chunk) => {
				stdout += chunk;
			});
			child.stderr.on('data', (chunk) => {
				stderr += chunk;
			});
			child.once('error', reject);
			child.once('close', (status) => {
				resolve({ status, stdout, stderr });
			});
		});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
	try {
		const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
		const connectUrl = `http://127.0.0.1:${addr.port}`;

		const passRun = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(passRun.status, 0, passRun.stderr);
		assert.match(passRun.stdout, /\[PASS\] widget-frame\s+3fp\.org\/ride\/widget\/frame\b/);
		assert.match(passRun.stdout, /\[PASS\] widget-frame\s+www\.3fp\.org\/ride\/widget\/frame\b/);
		assert.match(
			passRun.stdout,
			/\[PASS\] widget-frame\s+3fp\.org\/ride\/widget\/frame\?c=eyJ0aCI6ImRhcmsifQ\b/
		);
		assert.match(
			passRun.stdout,
			/\[PASS\] widget-frame\s+www\.3fp\.org\/ride\/widget\/frame\?c=eyJ0aCI6ImRhcmsifQ\b/
		);
		assert.match(passRun.stdout, /\[PASS\] ordinary\s+3fp\.org\/ride\/widget\/framework\b/);
		assert.match(passRun.stdout, /\[PASS\] ordinary\s+www\.3fp\.org\/ride\/widget\/framework\b/);
		assert.match(
			passRun.stdout,
			/\[PASS\] ordinary\s+3fp\.org\/3feetpls\s+status=301 loc=1\(\/roadid\/3feetpls\)/
		);
		assert.match(
			passRun.stdout,
			/\[PASS\] ordinary\s+www\.3fp\.org\/3feetpls\s+status=301 loc=1\(\/roadid\/3feetpls\)/
		);
		assert.match(passRun.stdout, /3fp\.org,www\.3fp\.org/);
		assert.ok(observedHosts.includes('3fp.org/ride/widget/frame'));
		assert.ok(observedHosts.includes('www.3fp.org/ride/widget/frame'));
		assert.ok(observedHosts.includes('3fp.org/ride/widget/framework'));
		assert.ok(observedHosts.includes('www.3fp.org/ride/widget/framework'));
		assert.ok(observedHosts.includes('3fp.org/3feetpls'));
		assert.ok(observedHosts.includes('www.3fp.org/3feetpls'));

		proxyMode = 'duplicate-security-headers';
		const failRun = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(failRun.status, 1);
		assert.match(failRun.stdout, /\[FAIL\] widget-frame\s+3fp\.org\/ride\/widget\/frame\b/);
		assert.match(failRun.stdout, /\[FAIL\] widget-frame\s+www\.3fp\.org\/ride\/widget\/frame\b/);
		assert.match(failRun.stderr, /FAIL: 3fp\.org\/ride\/widget\/frame:/);
		assert.match(failRun.stderr, /FAIL: www\.3fp\.org\/ride\/widget\/frame:/);

		proxyMode = 'http-500';
		const http500Run = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(http500Run.status, 1);
		assert.doesNotMatch(http500Run.stdout, /\[PASS\]/);
		assert.match(
			http500Run.stdout,
			/\[FAIL\] widget-frame\s+3fp\.org\/ride\/widget\/frame\s+status=500\b/
		);
		assert.match(
			http500Run.stdout,
			/\[FAIL\] widget-frame\s+3fp\.org\/ride\/widget\/frame\/subpath-check\s+status=500\b/
		);
		assert.match(http500Run.stdout, /\[FAIL\] ordinary\s+3fp\.org\/\s+status=500\b/);
		assert.match(http500Run.stdout, /\[FAIL\] ordinary\s+3fp\.org\/ride\/widget\s+status=500\b/);
		assert.match(
			http500Run.stdout,
			/\[FAIL\] ordinary\s+3fp\.org\/ride\/widget\/framework\s+status=500\b/
		);
		assert.match(http500Run.stdout, /\[FAIL\] ordinary\s+3fp\.org\/3feetpls\s+status=500\b/);
		assert.match(http500Run.stderr, /FAIL: 3fp\.org\/: expected HTTP 200, got 500/);
		assert.match(http500Run.stderr, /FAIL: 3fp\.org\/ride\/widget: expected HTTP 200, got 500/);
		assert.match(
			http500Run.stderr,
			/FAIL: 3fp\.org\/ride\/widget\/frame\/subpath-check: expected HTTP 404, got 500/
		);
		assert.match(
			http500Run.stderr,
			/FAIL: 3fp\.org\/ride\/widget\/framework: expected HTTP 404, got 500/
		);
		assert.match(http500Run.stderr, /FAIL: 3fp\.org\/3feetpls: expected HTTP 301, got 500/);
		assert.match(http500Run.stderr, /FAIL: www\.3fp\.org\/3feetpls: expected HTTP 301, got 500/);

		proxyMode = 'wrong-redirect-location';
		const wrongLocationRun = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(wrongLocationRun.status, 1);
		assert.match(wrongLocationRun.stdout, /\[FAIL\] ordinary\s+3fp\.org\/3feetpls\b/);
		assert.match(
			wrongLocationRun.stderr,
			/FAIL: 3fp\.org\/3feetpls: expected location: \/roadid\/3feetpls, got '\/roadid\/wrong'/
		);
		assert.match(
			wrongLocationRun.stderr,
			/FAIL: www\.3fp\.org\/3feetpls: expected location: \/roadid\/3feetpls, got '\/roadid\/wrong'/
		);

		proxyMode = 'missing-redirect-location';
		const missingLocationRun = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(missingLocationRun.status, 1);
		assert.match(missingLocationRun.stdout, /\[FAIL\] ordinary\s+3fp\.org\/3feetpls\b/);
		assert.match(
			missingLocationRun.stderr,
			/FAIL: 3fp\.org\/3feetpls: expected 1 location header \(\/roadid\/3feetpls\), got 0/
		);
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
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

	// Coordinated #170 compact ?c= URL encoding/decoding and explicit query-param overrides
	const compactInput = normalizeRideWidgetConfig({
		organizationSlug: 'tempe-bicycle-action-group',
		near: 'Tempe, AZ',
		radiusMiles: 25,
		latitude: 33.4255,
		longitude: -111.94,
		defaultTab: 'calendar',
		theme: 'dark',
		density: 'compact',
		iframeHeight: 680,
		showUserFilters: false,
		showAddButton: false,
		prefixCity: true,
		difficultyColors: false,
		excludeRideSlugs: ['night-loop']
	});
	const compactToken = encodeRideWidgetConfig(compactInput);
	assert.deepEqual(decodeRideWidgetConfig(compactToken), compactInput);

	const compactParams = buildRideWidgetSearchParams(compactInput, { compact: true });
	assert.equal(compactParams.get('c'), compactToken);
	assert.deepEqual(parseRideWidgetConfigFromSearchParams(compactParams), compactInput);

	// Explicit query params override ?c= fields and clear stale coordinates when near changes
	const overriddenCompact = parseRideWidgetConfigFromSearchParams(
		new URLSearchParams(`c=${compactToken}&org=desert-spokes&near=Toronto,+Canada&height=760`)
	);
	assert.equal(overriddenCompact.organizationSlug, 'desert-spokes');
	assert.equal(overriddenCompact.near, 'Toronto, Canada');
	assert.equal(overriddenCompact.latitude, null);
	assert.equal(overriddenCompact.longitude, null);
	assert.equal(overriddenCompact.iframeHeight, 760);
	assert.equal(overriddenCompact.theme, 'dark');

	// Reject malformed or >12 KB ?c= tokens cleanly without throwing
	assert.equal(decodeRideWidgetConfig('%%%not-base64url%%%'), null);
	assert.equal(decodeRideWidgetConfig('a'.repeat(MAX_COMPACT_WIDGET_CONFIG_BYTES + 1)), null);
	const oversizedParams = new URLSearchParams(
		`c=${'a'.repeat(MAX_COMPACT_WIDGET_CONFIG_BYTES + 10)}&theme=dark`
	);
	const fallbackFromOversized = parseRideWidgetConfigFromSearchParams(oversizedParams);
	assert.equal(fallbackFromOversized.theme, 'dark');
	assert.equal(fallbackFromOversized.organizationSlug, '');

	// Preserve 50 excluded ride slugs at the 120-char boundary (and full max-length fields) losslessly in compact ?c= tokens
	const maxExcludedSlugs = Array.from(
		{ length: 50 },
		(_, index) => `ride-${String(index).padStart(2, '0')}-${'s'.repeat(112)}`
	);
	assert.equal(maxExcludedSlugs.length, 50);
	assert.equal(maxExcludedSlugs[0].length, 120);

	const fiftySlugConfig = normalizeRideWidgetConfig({
		organizationSlug: `org-${'o'.repeat(116)}`,
		location: 'L'.repeat(240),
		city: 'C'.repeat(240),
		state: 'S'.repeat(80),
		near: 'N'.repeat(240),
		radiusMiles: 250,
		latitude: 33.4255,
		longitude: -111.94,
		defaultTab: 'calendar',
		theme: 'dark',
		density: 'compact',
		iframeHeight: 1200,
		showUserFilters: false,
		showAddButton: false,
		prefixCity: true,
		difficultyColors: false,
		excludeRideSlugs: maxExcludedSlugs
	});
	const fiftySlugOnlyToken = encodeRideWidgetConfig({ excludeRideSlugs: maxExcludedSlugs });
	assert.equal(fiftySlugOnlyToken.length, 8210);
	assert.deepEqual(decodeRideWidgetConfig(fiftySlugOnlyToken)?.excludeRideSlugs, maxExcludedSlugs);

	const boundaryToken = encodeRideWidgetConfig(fiftySlugConfig, { includeDefaults: true });
	assert.ok(
		boundaryToken.length > 8210 && boundaryToken.length <= MAX_COMPACT_WIDGET_CONFIG_BYTES,
		`Expected max-boundary token length (${boundaryToken.length}) within ${MAX_COMPACT_WIDGET_CONFIG_BYTES}`
	);
	assert.deepEqual(decodeRideWidgetConfig(boundaryToken), fiftySlugConfig);

	const boundaryCompactParams = buildRideWidgetSearchParams(fiftySlugConfig, { compact: true });
	const decodedBoundaryFromParams = parseRideWidgetConfigFromSearchParams(boundaryCompactParams);
	assert.deepEqual(decodedBoundaryFromParams, fiftySlugConfig);

	// Verify decoded boundary config actively enforces organizationSlug and 50th excluded slug
	const restrictedRides = filterRidesForWidget(
		[
			{
				slug: maxExcludedSlugs[49],
				startLatitude: 33.4255,
				startLongitude: -111.94,
				startLocationAddress: `${'L'.repeat(240)}`,
				group: { slug: fiftySlugConfig.organizationSlug, name: 'Boundary Org' }
			},
			{
				slug: 'allowed-club-ride',
				startLatitude: 33.4255,
				startLongitude: -111.94,
				startLocationAddress: `${'L'.repeat(240)}`,
				group: { slug: fiftySlugConfig.organizationSlug, name: 'Boundary Org' }
			},
			{
				slug: 'other-org-ride',
				startLatitude: 33.4255,
				startLongitude: -111.94,
				startLocationAddress: `${'L'.repeat(240)}`,
				group: { slug: 'different-org', name: 'Different Org' }
			}
		],
		decodedBoundaryFromParams
	);
	assert.deepEqual(
		restrictedRides.map((ride) => ride.slug),
		['allowed-club-ride']
	);

	// Exact decoder token-length boundary: MAX_COMPACT_WIDGET_CONFIG_BYTES decodes; +1 returns null
	const baseJsonPrefix = '{"o":"tbag","l":"';
	const baseJsonSuffix = '"}';
	// 12288 base64url chars = 9216 UTF-8 bytes
	const exactTargetBytes = (MAX_COMPACT_WIDGET_CONFIG_BYTES / 4) * 3;
	const fillerLen = exactTargetBytes - baseJsonPrefix.length - baseJsonSuffix.length;
	const exactBoundaryToken = Buffer.from(
		`${baseJsonPrefix}${'x'.repeat(fillerLen)}${baseJsonSuffix}`,
		'utf8'
	).toString('base64url');
	assert.equal(exactBoundaryToken.length, MAX_COMPACT_WIDGET_CONFIG_BYTES);
	const exactBoundaryDecoded = decodeRideWidgetConfig(exactBoundaryToken);
	assert.equal(exactBoundaryDecoded?.organizationSlug, 'tbag');
	assert.equal(exactBoundaryDecoded?.location.length, 240);

	// Fail explicitly (RangeError) if extreme JSON-escaped/multibyte slugs exceed MAX_COMPACT_WIDGET_CONFIG_BYTES
	const pathologicalEscapedSlugs = Array.from(
		{ length: 50 },
		(_, index) => `${'\\'.repeat(117)}${String(index).padStart(3, '0')}`
	);
	assert.throws(() => encodeRideWidgetConfig({ excludeRideSlugs: pathologicalEscapedSlugs }), {
		name: 'RangeError'
	});
	assert.throws(
		() =>
			buildRideWidgetSearchParams(
				{ excludeRideSlugs: pathologicalEscapedSlugs },
				{ compact: true }
			),
		{ name: 'RangeError' }
	);
});

test('widgetConfig and both SSR loaders reject type-invalid compact JSON and malformed saved configs without throwing', async () => {
	/** @type {any[]} */
	const malformedCompactPayloads = [
		{ o: { toString: 1 } },
		{ n: { toString: null, valueOf: null } },
		{ l: { toString: [] } },
		{ ci: { toString: 1 } },
		{ st: true },
		{ r: { toString: 1 } },
		{ la: ['bad'] },
		{ ln: {} },
		{ t: 123 },
		{ th: { toString: 1 } },
		{ d: false },
		{ h: 'not-numeric' },
		{ f: { toString: 1 } },
		{ a: 99 },
		{ p: ['1'] },
		{ dc: null },
		{ x: [{ toString: 1 }] },
		{ x: [123] },
		{ x: { slug: 'bad' } },
		{ hasOwnProperty: 1, o: { toString: 1 } }
	];

	for (const rawPayload of malformedCompactPayloads) {
		const token = Buffer.from(JSON.stringify(rawPayload), 'utf8').toString('base64url');
		assert.equal(decodeRideWidgetConfig(token), null);
		assert.equal(decodeRideWidgetConfig(token, { partial: true }), null);

		const builderUrl = new URL(`https://3fp.org/ride/widget?c=${token}&theme=dark`);
		const builderData = await loadRideWidgetBuilderData({
			url: builderUrl,
			fetchImpl: /** @type {any} */ (
				async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: 'r1',
									slug: 'tempe-loop',
									group: {
										slug: 'tbag',
										name: 'Tempe Bicycle Action Group',
										city: 'Tempe',
										state_region: 'AZ'
									}
								}
							]
						}),
						{ status: 200 }
					)
			)
		});
		assert.equal(builderData.organizations.length, 1);
		assert.equal(builderData.preselectedOrganization, null);

		const frameUrl = new URL(`https://3fp.org/ride/widget/frame?c=${token}&theme=dark`);
		const frameData = await loadRideWidgetFrameData({
			url: frameUrl,
			fetchImpl: /** @type {any} */ (
				async () =>
					new Response(
						JSON.stringify({
							data: [{ id: 'r1', slug: 'tempe-loop', title: 'Tempe Loop', group: null }]
						}),
						{ status: 200 }
					)
			),
			geocode: async () => []
		});
		assert.equal(frameData.config.theme, 'dark');
		assert.equal(frameData.config.organizationSlug, '');
		assert.equal(frameData.rides.length, 1);
	}

	// Direct normalizeRideWidgetConfig and savedConfig resilience against uncoercible objects
	const uncoercible = Object.create(null);
	assert.deepEqual(normalizeRideWidgetConfig(null), normalizeRideWidgetConfig({}));
	assert.deepEqual(normalizeRideWidgetConfig(['bad']), normalizeRideWidgetConfig({}));
	const normalizedDirty = normalizeRideWidgetConfig({
		organizationSlug: { toString: 1 },
		location: uncoercible,
		city: 'Tempe',
		state: { toString: 1 },
		near: { valueOf: null, toString: null },
		excludeRideSlugs: [{ toString: 1 }, 42, ' Night-Ride ', '']
	});
	assert.equal(normalizedDirty.organizationSlug, '');
	assert.equal(normalizedDirty.location, 'Tempe');
	assert.equal(normalizedDirty.near, '');
	assert.deepEqual(normalizedDirty.excludeRideSlugs, ['night-ride']);

	// Malformed savedConfig via ?wid= on both routes must not throw or clobber valid fields
	const wid = '33333333-3333-4333-8333-333333333333';
	const malformedSavedFetch = /** @type {any} */ (
		async (input) => {
			if (String(input) === `/api/ride-widgets/${wid}`) {
				return new Response(
					JSON.stringify({
						data: {
							id: wid,
							config: {
								organizationSlug: { toString: 1 },
								near: { toString: 1 },
								excludeRideSlugs: [{ toString: 1 }]
							}
						}
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}
	);

	const savedBuilderData = await loadRideWidgetBuilderData({
		url: new URL(`https://3fp.org/ride/widget?wid=${wid}`),
		fetchImpl: malformedSavedFetch
	});
	assert.equal(savedBuilderData.preselectedOrganization, null);

	const savedFrameData = await loadRideWidgetFrameData({
		url: new URL(`https://3fp.org/ride/widget/frame?wid=${wid}`),
		fetchImpl: malformedSavedFetch,
		geocode: async () => []
	});
	assert.equal(savedFrameData.config.organizationSlug, '');
	assert.deepEqual(savedFrameData.config.excludeRideSlugs, []);

	// Exercise the actual SvelteKit route +page.server.js load handlers directly for both routes
	const crashToken = Buffer.from(
		JSON.stringify({ o: { toString: 1 }, n: { toString: 1 }, x: [{ toString: 1 }] }),
		'utf8'
	).toString('base64url');
	const routeFetch = /** @type {any} */ (
		async () =>
			new Response(
				JSON.stringify({
					data: [{ id: 'r1', slug: 'tempe-loop', title: 'Tempe Loop', group: null }]
				}),
				{ status: 200 }
			)
	);
	const builderRouteResult = await widgetBuilderRoute.load(
		/** @type {any} */ ({
			url: new URL(`https://3fp.org/ride/widget?c=${crashToken}&theme=dark`),
			fetch: routeFetch,
			cookies: { get: () => undefined, getAll: () => [] }
		})
	);
	assert.equal(builderRouteResult.preselectedOrganization, null);
	assert.equal(builderRouteResult.totalUpcomingRides, 1);

	const frameRouteResult = await widgetFrameRoute.load(
		/** @type {any} */ ({
			url: new URL(`https://3fp.org/ride/widget/frame?c=${crashToken}&theme=dark`),
			fetch: routeFetch
		})
	);
	assert.equal(frameRouteResult.config.theme, 'dark');
	assert.equal(frameRouteResult.config.organizationSlug, '');
	assert.deepEqual(frameRouteResult.config.excludeRideSlugs, []);
	assert.equal(frameRouteResult.rides.length, 1);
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

	// Matched US postal code passes countryCodes: 'us' and filters within 25 miles
	/** @type {Array<{ query: string, opts: any }>} */
	const geocodeCalls = [];
	const matchedConfig = normalizeRideWidgetConfig({ near: '85281' });
	const matchedRadius = await resolveRadiusState(matchedConfig, {
		geocode: async (query, opts) => {
			geocodeCalls.push({ query, opts });
			return [{ label: 'Tempe, AZ 85281, USA', latitude: 33.4255, longitude: -111.94 }];
		}
	});
	assert.equal(geocodeCalls[0]?.opts?.countryCodes, 'us');
	assert.equal(matchedRadius.geocodeUnmatched, false);
	assert.ok(matchedRadius.center);
	const nearbyRides = filterRidesForWidget(sampleRides, matchedConfig, {
		center: matchedRadius.center
	});
	assert.deepEqual(
		nearbyRides.map((r) => r.slug),
		['tempe-ride']
	);

	// International / non-ZIP queries geocode globally without restricting countryCodes to 'us'
	/** @type {Array<{ query: string, opts: any }>} */
	const intlGeocodeCalls = [];
	const intlRadius = await resolveRadiusState(
		normalizeRideWidgetConfig({ near: 'Toronto, Canada', radiusMiles: 25 }),
		{
			geocode: async (query, opts) => {
				intlGeocodeCalls.push({ query, opts });
				return [{ label: 'Toronto, ON, Canada', latitude: 43.6532, longitude: -79.3832 }];
			}
		}
	);
	assert.equal(intlGeocodeCalls.length, 1);
	assert.equal(intlGeocodeCalls[0]?.opts?.countryCodes, undefined);
	assert.equal(intlRadius.geocodeUnmatched, false);
	assert.equal(intlRadius.center?.label, 'Toronto, ON, Canada');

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
