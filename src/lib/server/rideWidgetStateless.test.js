import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

const widgetConfigMod = await import('../rides/widgetConfig.js');
const rideWidgetsCollectionRoute = await import('../../routes/api/ride-widgets/+server.js');
const rideWidgetItemRoute = await import('../../routes/api/ride-widgets/[id]/+server.js');
const widgetBuilderServer = await import('../../routes/ride/widget/+page.server.js');
const widgetFrameServer = await import('../../routes/ride/widget/frame/+page.server.js');
const hooksServer = await import('../../hooks.server.js');
const securityHeadersMod = await import('./securityHeaders.js');
const micrositeHostMod = await import('../microsites/host.js');

const { applySecurityAndFramingHeaders, isEmbeddableWidgetFramePath } = securityHeadersMod;
const { resolveRootLayoutWrapperMode } = micrositeHostMod;

const {
	DEFAULT_RIDE_WIDGET_CONFIG,
	MAX_COMPACT_WIDGET_CONFIG_BYTES,
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	encodeRideWidgetConfig,
	filterRidesForWidget,
	matchesRadius,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} = widgetConfigMod;

test('compact ?c= widget config round-trips every filter, coordinate, feature flag, and theme setting', () => {
	const fullConfig = {
		organizationSlug: 'tempe-bicycle-action-group',
		location: 'Tempe, AZ',
		city: 'Tempe',
		state: 'AZ',
		near: 'Toronto, Canada',
		radiusMiles: 12.5,
		latitude: 43.653482,
		longitude: -79.383935,
		defaultTab: 'calendar',
		theme: 'dark',
		density: 'compact',
		showUserFilters: false,
		showAddButton: false,
		prefixCity: true,
		difficultyColors: false,
		excludeRideSlugs: ['night-crit', 'private-club-spin']
	};

	const expected = normalizeRideWidgetConfig(fullConfig);
	const token = encodeRideWidgetConfig(fullConfig);
	assert.ok(token.length > 0 && token.length < 400);
	assert.deepEqual(decodeRideWidgetConfig(token), expected);

	const clubToken = encodeRideWidgetConfig({
		organizationSlug: 'tempe-bicycle-action-group',
		defaultTab: 'calendar',
		theme: 'dark'
	});
	assert.ok(clubToken.length > 0 && clubToken.length < 120);

	const compactParams = buildRideWidgetSearchParams(fullConfig, { compact: true });
	assert.equal(compactParams.get('c'), token);
	assert.equal(Array.from(compactParams.keys()).length, 1);
	assert.deepEqual(parseRideWidgetConfigFromSearchParams(compactParams), expected);

	// Default config yields empty compact search params unless includeDefaults is requested
	const defaultCompact = buildRideWidgetSearchParams({}, { compact: true });
	assert.equal(defaultCompact.toString(), '');
	assert.deepEqual(
		decodeRideWidgetConfig(encodeRideWidgetConfig({})),
		normalizeRideWidgetConfig(DEFAULT_RIDE_WIDGET_CONFIG)
	);
});

test('parseRideWidgetConfigFromSearchParams keeps query overrides active over ?c= and preserves microsite params', () => {
	const baseToken = encodeRideWidgetConfig({
		organizationSlug: 'tempe-bicycle-action-group',
		near: 'Tempe, AZ',
		radiusMiles: 15,
		latitude: 33.4255,
		longitude: -111.94,
		theme: 'light',
		showAddButton: false
	});

	// Override org, theme, and near via explicit query parameters
	const overriddenParams = new URLSearchParams({
		c: baseToken,
		org: 'phoenix-spokes-people',
		theme: 'dark',
		near: 'Toronto, Canada'
	});
	const parsed = parseRideWidgetConfigFromSearchParams(overriddenParams);
	assert.equal(parsed.organizationSlug, 'phoenix-spokes-people');
	assert.equal(parsed.theme, 'dark');
	assert.equal(parsed.near, 'Toronto, Canada');
	assert.equal(parsed.radiusMiles, 15);
	assert.equal(parsed.showAddButton, false);
	// Overriding near without lat/lng clears stale embedded coordinates so server geocodes the new center
	assert.equal(parsed.latitude, null);
	assert.equal(parsed.longitude, null);

	// Non-compact buildRideWidgetSearchParams keeps microsite org/host_scope/group_ids contract intact
	const micrositeParams = buildRideWidgetSearchParams({
		organizationSlug: 'tempe-bicycle-action-group',
		defaultTab: 'calendar',
		theme: 'dark'
	});
	micrositeParams.set('host_scope', 'selected_groups');
	micrositeParams.set('group_ids', '11111111-1111-4111-8111-111111111111');
	assert.equal(micrositeParams.get('org'), 'tempe-bicycle-action-group');
	assert.equal(micrositeParams.get('tab'), 'calendar');
	assert.equal(micrositeParams.get('theme'), 'dark');
	assert.equal(micrositeParams.get('c'), null);
});

test('decodeRideWidgetConfig caps tokens at 4 KB and rejects malformed payloads without throwing', () => {
	const oversizedJson = JSON.stringify({
		l: 'x'.repeat(MAX_COMPACT_WIDGET_CONFIG_BYTES + 100)
	});
	const oversizedToken = Buffer.from(oversizedJson, 'utf8').toString('base64url');
	assert.ok(oversizedToken.length > MAX_COMPACT_WIDGET_CONFIG_BYTES);
	assert.equal(decodeRideWidgetConfig(oversizedToken), null);

	// Valid length token whose decoded payload exceeds 4 KB (impossible with base64 expansion, also verify exact boundary)
	const overCharLimit = 'a'.repeat(MAX_COMPACT_WIDGET_CONFIG_BYTES + 1);
	assert.equal(decodeRideWidgetConfig(overCharLimit), null);

	for (const malformed of [
		'',
		'   ',
		null,
		undefined,
		123,
		'not valid base64!!!',
		'abcde', // length % 4 === 1
		Buffer.from('not-json', 'utf8').toString('base64url'),
		Buffer.from('["array-not-object"]', 'utf8').toString('base64url'),
		Buffer.from('null', 'utf8').toString('base64url'),
		Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url') // invalid UTF-8
	]) {
		assert.equal(decodeRideWidgetConfig(malformed), null);
	}

	// Malformed ?c= falls back safely in parseRideWidgetConfigFromSearchParams without throwing
	const params = new URLSearchParams({ c: '!!!malformed!!!', theme: 'dark' });
	const fallback = parseRideWidgetConfigFromSearchParams(params);
	assert.equal(fallback.theme, 'dark');
});

test('matchesRadius and filterRidesForWidget fail closed (false / 0 rides) when center is missing', () => {
	const sampleRides = [
		{
			slug: 'tempe-loop',
			title: 'Tempe Town Lake Loop',
			startLocationName: 'Tempe Beach Park',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			startLatitude: 33.4294,
			startLongitude: -111.9431,
			group: {
				id: '11111111-1111-4111-8111-111111111111',
				slug: 'tbag',
				name: 'TBAG',
				city: 'Tempe',
				state_region: 'AZ'
			}
		},
		{
			slug: 'toronto-waterfront',
			title: 'Toronto Waterfront Cruise',
			startLocationName: 'Harbourfront',
			startLocationAddress: '235 Queens Quay W, Toronto, ON',
			startLatitude: 43.6388,
			startLongitude: -79.3821,
			group: {
				id: '22222222-2222-4222-8222-222222222222',
				slug: 'toronto-club',
				name: 'Toronto Velo',
				city: 'Toronto',
				state_region: 'ON'
			}
		}
	];

	assert.equal(matchesRadius(sampleRides[0], 10, null), false);
	assert.equal(matchesRadius(sampleRides[0], null, null), true);
	assert.deepEqual(
		filterRidesForWidget(
			sampleRides,
			{ near: 'Unresolvable Place', radiusMiles: 10 },
			{ center: null }
		),
		[]
	);
	assert.deepEqual(
		filterRidesForWidget(sampleRides, { near: 'Unresolvable Place', radiusMiles: 10 }),
		[]
	);

	// With resolved Toronto coordinates, only the Toronto ride matches
	const torontoMatches = filterRidesForWidget(
		sampleRides,
		{ near: 'Toronto, Canada', radiusMiles: 10 },
		{ center: { latitude: 43.6532, longitude: -79.3832 } }
	);
	assert.deepEqual(
		torontoMatches.map((r) => r.slug),
		['toronto-waterfront']
	);
});

test('POST /api/ride-widgets and GET /api/ride-widgets/[id] return HTTP 410 with stateless URL guidance', async () => {
	const postEvent = /** @type {any} */ ({
		request: new Request('https://3fp.org/api/ride-widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ config: { theme: 'dark' } })
		}),
		getClientAddress: () => '198.51.100.41'
	});
	const postResponse = await rideWidgetsCollectionRoute.POST(postEvent);
	assert.equal(postResponse.status, 410);
	const postPayload = await postResponse.json();
	assert.match(postPayload.error, /\?c=/);
	assert.match(postPayload.error, /\/ride\/widget/);

	const getEvent = /** @type {any} */ ({
		params: { id: '550e8400-e29b-41d4-a716-446655440000' },
		request: new Request('https://3fp.org/api/ride-widgets/550e8400-e29b-41d4-a716-446655440000'),
		getClientAddress: () => '198.51.100.42'
	});
	const getResponse = await rideWidgetItemRoute.GET(getEvent);
	assert.equal(getResponse.status, 410);
	const getPayload = await getResponse.json();
	assert.match(getPayload.error, /\?c=/);
	assert.match(getPayload.error, /\/ride\/widget/);
});

test('hooks.server.js, securityHeaders.js, and Caddyfile.fragment coordinate single-owner framing headers across 3fp.org and www.3fp.org', async () => {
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
		resolveRootLayoutWrapperMode({ pathname: '/ride/widget/frame', hasError: true }),
		'standalone-main'
	);
	assert.equal(
		resolveRootLayoutWrapperMode({ pathname: '/ride/widget/frame/sub', hasError: true }),
		'standalone-main'
	);
	assert.equal(resolveRootLayoutWrapperMode({ pathname: '/ride/widget/framework' }), 'app-shell');

	const existingCspHeaders = new Headers({
		'x-frame-options': 'SAMEORIGIN',
		'content-security-policy': "default-src 'self'; frame-ancestors 'self'"
	});
	applySecurityAndFramingHeaders(existingCspHeaders, '/ride/widget/frame', {
		protocol: 'http:',
		forwardedProto: 'https'
	});
	assert.equal(existingCspHeaders.get('x-frame-options'), null);
	assert.equal(
		existingCspHeaders.get('content-security-policy'),
		"default-src 'self'; frame-ancestors *"
	);
	assert.equal(existingCspHeaders.get('strict-transport-security'), 'max-age=31536000');

	/**
	 * @param {string} host
	 * @param {string} pathname
	 * @param {string | null} [routeId]
	 * @returns {any}
	 */
	const makeEvent = (host, pathname, routeId = pathname) => ({
		url: new URL(`http://${host}${pathname}`),
		request: new Request(`http://${host}${pathname}`, {
			headers: { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }
		}),
		route: { id: routeId },
		locals: {},
		getClientAddress: () => '198.51.100.50'
	});

	for (const host of ['3fp.org', 'www.3fp.org']) {
		const frameRes = await hooksServer.handle({
			event: makeEvent(host, '/ride/widget/frame?c=e30', '/ride/widget/frame'),
			resolve: async () =>
				new Response('<html>frame</html>', {
					headers: { 'x-frame-options': 'SAMEORIGIN' }
				})
		});
		assert.equal(frameRes.headers.get('x-frame-options'), null);
		assert.equal(frameRes.headers.get('content-security-policy'), 'frame-ancestors *');
		assert.equal(frameRes.headers.get('strict-transport-security'), 'max-age=31536000');
		assert.equal(frameRes.headers.get('x-content-type-options'), 'nosniff');

		const subFrameRes = await hooksServer.handle({
			event: makeEvent(host, '/ride/widget/frame/embed', '/ride/widget/frame'),
			resolve: async () => new Response('<html>subframe</html>')
		});
		assert.equal(subFrameRes.headers.get('x-frame-options'), null);
		assert.equal(subFrameRes.headers.get('content-security-policy'), 'frame-ancestors *');

		for (const protectedPath of [
			'/',
			'/api/health',
			'/ride/widget',
			'/ride/widget/framework',
			'/groups'
		]) {
			const res = await hooksServer.handle({
				event: makeEvent(host, protectedPath, protectedPath),
				resolve: async () => new Response('<html>page</html>')
			});
			assert.equal(
				res.headers.get('x-frame-options'),
				'SAMEORIGIN',
				`Expected SAMEORIGIN on ${host}${protectedPath}`
			);
			assert.equal(
				res.headers.get('content-security-policy'),
				"frame-ancestors 'self'",
				`Expected frame-ancestors 'self' on ${host}${protectedPath}`
			);
			assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000');
		}

		const redirectRes = await hooksServer.handle({
			event: makeEvent(host, '/3feetpls', null),
			resolve: async () => new Response('unused')
		});
		assert.equal(redirectRes.status, 301);
		assert.equal(redirectRes.headers.get('location'), '/roadid/3feetpls');
		assert.equal(redirectRes.headers.get('x-frame-options'), 'SAMEORIGIN');
		assert.equal(redirectRes.headers.get('content-security-policy'), "frame-ancestors 'self'");
		assert.equal(redirectRes.headers.get('strict-transport-security'), 'max-age=31536000');

		const authRes = await hooksServer.handle({
			event: makeEvent(host, '/auth/confirm', '/auth/confirm'),
			resolve: async () => new Response('<html>confirm</html>')
		});
		assert.equal(authRes.headers.get('referrer-policy'), 'no-referrer');
		assert.equal(authRes.headers.get('x-frame-options'), 'SAMEORIGIN');
	}

	const caddyFragment = fs.readFileSync(
		path.join(repoRoot, 'ops/farin/Caddyfile.fragment'),
		'utf8'
	);
	assert.match(caddyFragment, /3fp\.org,\s*www\.3fp\.org\s*\{/);
	assert.doesNotMatch(caddyFragment, /import\s+security_headers/);
	assert.doesNotMatch(caddyFragment, /@widget_frame/i);
	assert.doesNotMatch(caddyFragment, /X-Frame-Options/i);
	assert.doesNotMatch(caddyFragment, /frame-ancestors/i);
	assert.match(caddyFragment, /reverse_proxy\s+3fp-web:3000/);

	const farinReadme = fs.readFileSync(path.join(repoRoot, 'ops/farin/README.md'), 'utf8');
	assert.match(farinReadme, /applySecurityAndFramingHeaders/);
	assert.match(farinReadme, /#170/);
	assert.match(farinReadme, /#190/);
	assert.match(farinReadme, /\?wid=/);
	assert.match(farinReadme, /\?c=/);
	assert.match(
		farinReadme,
		/application deploy does not apply `\/root\/wazi2\/ops\/Caddyfile` changes/
	);
	assert.match(farinReadme, /caddy validate --config \/etc\/caddy\/Caddyfile/);
	assert.match(farinReadme, /caddy reload --config \/etc\/caddy\/Caddyfile/);
	assert.match(
		farinReadme,
		/ops\/farin\/verify-host-headers\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org/
	);
});

test('verify-host-headers.sh validates widget-frame and ordinary routes on both 3fp.org and www.3fp.org and rejects unsynchronized Caddy security_headers', async () => {
	const verifyScript = path.join(repoRoot, 'ops/farin/verify-host-headers.sh');
	/** @type {'synchronized' | 'unsynchronized-caddy-security-headers'} */
	let proxyMode = 'synchronized';
	/** @type {string[]} */
	const observedHostPaths = [];

	const server = http.createServer((req, res) => {
		const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');
		const hostHeader = String(req.headers.host || '');
		observedHostPaths.push(`${hostHeader}${rawUrl.pathname}`);

		const headers = new Headers();
		headers.set('set-cookie', 'theme=dark; Path=/; SameSite=Lax');
		if (rawUrl.pathname === '/3feetpls') {
			headers.set('location', '/roadid/3feetpls');
		}
		applySecurityAndFramingHeaders(headers, rawUrl.pathname, {
			protocol: 'http:',
			forwardedProto: String(req.headers['x-forwarded-proto'] || '')
		});

		res.statusCode =
			rawUrl.pathname === '/3feetpls'
				? 301
				: rawUrl.pathname === '/ride/widget/frame/subpath-check'
					? 404
					: 200;
		for (const [name, value] of headers.entries()) {
			res.setHeader(name, value);
		}
		if (proxyMode === 'unsynchronized-caddy-security-headers') {
			// Matches Farin's unsynchronized `(security_headers)` snippet when `Permissions-Policy` is only emitted once by SvelteKit
			res.setHeader('x-content-type-options', ['nosniff', 'nosniff']);
			res.setHeader('referrer-policy', [
				'strict-origin-when-cross-origin',
				'strict-origin-when-cross-origin'
			]);
			res.setHeader('strict-transport-security', ['max-age=31536000', 'max-age=31536000']);
			const appXfo = headers.get('x-frame-options');
			res.setHeader('x-frame-options', appXfo ? [appXfo, 'SAMEORIGIN'] : 'SAMEORIGIN');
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
		assert.match(
			passRun.stdout,
			/\[PASS\]\s+widget-frame\s+3fp\.org\/ride\/widget\/frame\s+status=200\s+xfo=0\(<none>\)\s+csp=1\(frame-ancestors \*\)\s+shared\[xcto=1,rp=1,pp=1,xdpc=1,xpcdp=1,hsts=1\]/
		);
		assert.match(
			passRun.stdout,
			/\[PASS\]\s+widget-frame\s+www\.3fp\.org\/ride\/widget\/frame\s+status=200\s+xfo=0\(<none>\)\s+csp=1\(frame-ancestors \*\)\s+shared\[xcto=1,rp=1,pp=1,xdpc=1,xpcdp=1,hsts=1\]/
		);
		assert.match(
			passRun.stdout,
			/\[PASS\]\s+ordinary\s+3fp\.org\/ride\/widget\/framework\s+status=200\s+xfo=1\(SAMEORIGIN\)\s+csp=1\(frame-ancestors 'self'\)/
		);
		assert.match(
			passRun.stdout,
			/\[PASS\]\s+ordinary\s+www\.3fp\.org\/ride\/widget\/framework\s+status=200\s+xfo=1\(SAMEORIGIN\)\s+csp=1\(frame-ancestors 'self'\)/
		);
		assert.doesNotMatch(passRun.stdout, /set-cookie/i);
		assert.match(passRun.stdout, /3fp\.org,www\.3fp\.org/);
		for (const expected of [
			'3fp.org/ride/widget/frame',
			'www.3fp.org/ride/widget/frame',
			'3fp.org/ride/widget/framework',
			'www.3fp.org/ride/widget/framework',
			'3fp.org/api/health',
			'www.3fp.org/api/health',
			'3fp.org/3feetpls',
			'www.3fp.org/3feetpls'
		]) {
			assert.ok(observedHostPaths.includes(expected), `Expected check on ${expected}`);
		}

		proxyMode = 'unsynchronized-caddy-security-headers';
		const failRun = await runVerifyScript([
			'--connect-url',
			connectUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		]);
		assert.equal(failRun.status, 1);
		assert.match(failRun.stdout, /\[FAIL\]\s+widget-frame\s+3fp\.org\/ride\/widget\/frame/);
		assert.match(failRun.stdout, /\[FAIL\]\s+widget-frame\s+www\.3fp\.org\/ride\/widget\/frame/);
		assert.match(failRun.stderr, /FAIL:/);
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	}
});

test('fetchAllWidgetOrganizations paginates past 1,000 rows to load all 1,055 public clubs from A through Z', async () => {
	const totalClubs = 1055;
	const allRows = Array.from({ length: totalClubs }, (_, idx) => {
		if (idx === 890) {
			return {
				id: `id-${idx}`,
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ'
			};
		}
		if (idx === 1054) {
			return {
				id: `id-${idx}`,
				slug: 'zuni-velo-club',
				name: 'Zuni Velo Club',
				city: 'Gallup',
				state_region: 'NM'
			};
		}
		const prefix = String.fromCharCode(65 + Math.floor((idx / totalClubs) * 25));
		return {
			id: `id-${idx}`,
			slug: `club-${idx}`,
			name: `${prefix} Cycling Club ${String(idx).padStart(4, '0')}`,
			city: 'Phoenix',
			state_region: 'AZ'
		};
	}).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

	const rangeCalls = [];
	const mockSupabase = {
		from(table) {
			assert.equal(table, 'groups');
			return {
				select(_cols, opts) {
					const includeCount = opts?.count === 'exact';
					return {
						order() {
							return {
								order() {
									return {
										async range(from, to) {
											rangeCalls.push([from, to]);
											return {
												data: allRows.slice(from, to + 1),
												error: null,
												count: includeCount ? allRows.length : null
											};
										}
									};
								}
							};
						}
					};
				}
			};
		}
	};

	const { data, error } = await widgetBuilderServer._fetchAllWidgetOrganizations(mockSupabase);
	assert.equal(error, null);
	assert.equal(data.length, 1055);
	assert.deepEqual(rangeCalls, [
		[0, 999],
		[1000, 1999]
	]);

	const organizations = widgetBuilderServer._uniqOrganizations(data);
	assert.equal(organizations.length, 1055);
	assert.ok(organizations.some((org) => org.name === 'Tempe Bicycle Action Group'));
	assert.ok(organizations.some((org) => org.name === 'Zuni Velo Club'));
});

test('widget frame server resolves global coordinates for location and near, and fails closed with notices on unresolved radius or legacy ?wid=', async () => {
	const sampleRides = [
		{
			slug: 'phoenix-downtown-spin',
			title: 'Phoenix Downtown Spin',
			startLocationName: 'Civic Space Park',
			startLocationAddress: '424 N Central Ave, Phoenix, AZ 85004',
			startLatitude: 33.4526,
			startLongitude: -112.0741,
			group: {
				id: '11111111-1111-4111-8111-111111111111',
				slug: 'phx',
				name: 'PHX Riders',
				city: 'Phoenix',
				state_region: 'AZ'
			}
		},
		{
			slug: 'flagstaff-mountain-ride',
			title: 'Flagstaff Mountain Ride',
			startLocationName: 'Heritage Square',
			startLocationAddress: '6 E Aspen Ave, Flagstaff, AZ 86001',
			startLatitude: 35.1983,
			startLongitude: -111.6513,
			group: {
				id: '22222222-2222-4222-8222-222222222222',
				slug: 'flg',
				name: 'Flagstaff Velo',
				city: 'Flagstaff',
				state_region: 'AZ'
			}
		},
		{
			slug: 'toronto-island-ride',
			title: 'Toronto Harbour Ride',
			startLocationName: 'Jack Layton Ferry Terminal',
			startLocationAddress: '9 Queens Quay W, Toronto, ON',
			startLatitude: 43.6405,
			startLongitude: -79.3762,
			group: {
				id: '33333333-3333-4333-8333-333333333333',
				slug: 'tor',
				name: 'Toronto Cycling',
				city: 'Toronto',
				state_region: 'ON'
			}
		}
	];

	/** @type {string[]} */
	const nominatimUrls = [];
	const mockFetch = async (input) => {
		const urlStr = typeof input === 'string' ? input : input.url;
		if (urlStr === '/api/rides') {
			return new Response(JSON.stringify({ data: sampleRides }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (urlStr.startsWith('https://nominatim.openstreetmap.org/search')) {
			nominatimUrls.push(urlStr);
			const parsedUrl = new URL(urlStr);
			// Ensure countrycodes=us was removed
			assert.equal(parsedUrl.searchParams.get('countrycodes'), null);
			const q = parsedUrl.searchParams.get('q');
			if (q === 'AZ') {
				return new Response(
					JSON.stringify([
						{
							display_name: 'Phoenix, Maricopa County, Arizona, United States',
							lat: '33.4484',
							lon: '-112.0740'
						}
					]),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (q === 'Toronto, Canada') {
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
			return new Response(JSON.stringify([]), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		throw new Error(`Unexpected fetch URL: ${urlStr}`);
	};

	/** @param {string} rawUrl */
	const makeFrameLoadEvent = (rawUrl) =>
		/** @type {any} */ ({
			url: new URL(rawUrl),
			fetch: mockFetch
		});

	// 1. ?location=AZ&radius=10 geocodes config.location and filters by distance
	const azResult = await widgetFrameServer.load(
		makeFrameLoadEvent('https://3fp.org/ride/widget/frame?location=AZ&radius=10')
	);
	assert.equal(azResult.notice, null);
	assert.ok(azResult.center);
	assert.deepEqual(
		azResult.rides.map((/** @type {any} */ r) => r.slug),
		['phoenix-downtown-spin']
	);

	// 2. ?near=Toronto,+Canada&radius=10 resolves international coordinates without countryCodes: 'us'
	const torontoResult = await widgetFrameServer.load(
		makeFrameLoadEvent('https://3fp.org/ride/widget/frame?near=Toronto,+Canada&radius=10')
	);
	assert.equal(torontoResult.notice, null);
	assert.ok(torontoResult.center);
	assert.deepEqual(
		torontoResult.rides.map((/** @type {any} */ r) => r.slug),
		['toronto-island-ride']
	);
	assert.equal(nominatimUrls.length, 2);

	// 3. Unresolvable radius query renders 0 rides and a recovery notice
	const unresolvedResult = await widgetFrameServer.load(
		makeFrameLoadEvent('https://3fp.org/ride/widget/frame?near=NowhereLand99999&radius=10')
	);
	assert.deepEqual(unresolvedResult.rides, []);
	assert.equal(unresolvedResult.center, null);
	assert.equal(unresolvedResult.notice?.kind, 'unresolved_radius');
	assert.match(unresolvedResult.notice?.builderHref || '', /^\/ride\/widget/);

	// 4. Legacy ?wid= link renders 0 rides and a recovery notice with builder link
	const legacyWidResult = await widgetFrameServer.load(
		makeFrameLoadEvent('https://3fp.org/ride/widget/frame?wid=550e8400-e29b-41d4-a716-446655440000')
	);
	assert.deepEqual(legacyWidResult.rides, []);
	assert.equal(legacyWidResult.notice?.kind, 'legacy_wid');
	assert.equal(legacyWidResult.notice?.builderHref, '/ride/widget');
});
