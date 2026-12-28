import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import { resolveRootLayoutWrapperMode } from '../microsites/host.js';
import {
	MAX_RIDE_SEARCH_TOKENS,
	matchesRideSearchQuery,
	tokenizeRideSearchQuery
} from '../rides/search.js';
import {
	DEFAULT_RIDE_WIDGET_HEIGHT,
	DEFAULT_RIDE_WIDGET_RADIUS_MILES,
	MAX_COMPACT_WIDGET_CONFIG_BYTES,
	aggregateUpcomingRideOrganizations,
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	encodeRideWidgetConfig,
	filterRidesForWidget,
	matchesRadius,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';
import {
	fetchAllWidgetOrganizations,
	loadRideWidgetBuilderData,
	loadRideWidgetFrameData,
	projectCompactWidgetRide,
	resolveRadiusState,
	toOccurrenceTuple,
	uniqOrganizations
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
			try {
				return nextResolve(specifier, context);
			} catch {
				return nextResolve(`${specifier}.js`, context);
			}
		}
		return nextResolve(specifier, context);
	}
});

const widgetBuilderRoute = await import('../../routes/ride/widget/+page.server.js');
const widgetFrameRoute = await import('../../routes/ride/widget/frame/+page.server.js');
const retiredCreateEndpoint = await import('../../routes/api/ride-widgets/+server.js');
const retiredReadEndpoint = await import('../../routes/api/ride-widgets/[id]/+server.js');

test('Caddyfile.fragment and Farin README document SvelteKit header ownership, #170/#190/Wazi #561 consolidation, wid transition inventory, Caddy validate/reload, and dual-host checks', () => {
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
	assert.match(readme, /#561/);
	assert.match(readme, /WIDGET_STORAGE_GONE/);
	assert.match(
		readme,
		/application deploy does not apply `\/root\/wazi2\/ops\/caddy-config\/Caddyfile` changes/
	);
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
		assert.match(passRun.stdout, /shared\[xcto=1,rp=1,pp=1,xdpc=1,xpcdp=1,hsts=1\]/);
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

test('retired /api/ride-widgets endpoints return HTTP 410 Gone with stateless builder guidance', async () => {
	const mockEvent = {
		request: new Request('https://3fp.org/api/ride-widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ config: { organizationSlug: 'tbag' } })
		}),
		params: { id: '22222222-2222-4222-8222-222222222222' },
		getClientAddress: () => '127.0.0.1'
	};

	const postRes = await retiredCreateEndpoint.POST(/** @type {any} */ (mockEvent));
	assert.equal(postRes.status, 410);
	const postBody = await postRes.json();
	assert.equal(postBody.code, 'WIDGET_STORAGE_GONE');
	assert.equal(postBody.builderPath, '/ride/widget');

	const getRes = await retiredReadEndpoint.GET(/** @type {any} */ (mockEvent));
	assert.equal(getRes.status, 410);
	const getBody = await getRes.json();
	assert.equal(getBody.code, 'WIDGET_STORAGE_GONE');
	assert.equal(getBody.builderPath, '/ride/widget');
});

test('aggregateUpcomingRideOrganizations, fetchAllWidgetOrganizations, and loadRideWidgetBuilderData combine 1,000-row global club pagination with active-host counts', async () => {
	const builderServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/+page.server.js'),
		'utf8'
	);
	assert.doesNotMatch(builderServerSource, /\.limit\(\s*400\s*\)/);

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

	// Paginate 1,055 published clubs across two 1,000-row pages from A through Z
	const totalClubs = 1055;
	const syntheticGroups = Array.from({ length: totalClubs }, (_, index) => {
		if (index === 900) {
			return {
				id: `id-${index}`,
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ'
			};
		}
		if (index === 1054) {
			return {
				id: `id-${index}`,
				slug: 'zulu-velo-club',
				name: 'Zulu Velo Club',
				city: 'Flagstaff',
				state_region: 'AZ'
			};
		}
		return {
			id: `id-${index}`,
			slug: `club-${String(index).padStart(4, '0')}`,
			name: `Club ${String(index).padStart(4, '0')}`,
			city: 'Phoenix',
			state_region: 'AZ'
		};
	});

	/** @type {Array<[number, number]>} */
	const observedRanges = [];
	const mockSupabase = {
		from(table) {
			assert.equal(table, 'groups');
			const chain = {
				select() {
					return chain;
				},
				eq() {
					return chain;
				},
				order() {
					return chain;
				},
				async range(from, to) {
					observedRanges.push([from, to]);
					return { data: syntheticGroups.slice(from, to + 1), error: null };
				}
			};
			return chain;
		}
	};

	const builderWithAllClubs = await loadRideWidgetBuilderData({
		url: new URL('https://3fp.org/ride/widget?org=zulu-velo-club'),
		supabase: mockSupabase,
		fetchImpl: /** @type {any} */ (
			async () =>
				new Response(
					JSON.stringify({
						data: [
							{
								id: 'r1',
								slug: 'tempe-1',
								group: {
									slug: 'tempe-bicycle-action-group',
									name: 'Tempe Bicycle Action Group',
									city: 'Tempe',
									state_region: 'AZ'
								}
							},
							{
								id: 'r2',
								slug: 'tempe-2',
								group: {
									slug: 'tempe-bicycle-action-group',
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

	assert.deepEqual(observedRanges, [
		[0, 999],
		[1000, 1999]
	]);
	assert.equal(builderWithAllClubs.organizations.length, 1055);
	assert.equal(builderWithAllClubs.activeOrganizations.length, 1);
	assert.equal(
		builderWithAllClubs.organizations.find((org) => org.slug === 'tempe-bicycle-action-group')
			?.rideCount,
		2
	);
	assert.equal(
		builderWithAllClubs.organizations.find((org) => org.slug === 'zulu-velo-club')?.rideCount,
		0
	);
	assert.deepEqual(builderWithAllClubs.preselectedOrganization, {
		slug: 'zulu-velo-club',
		name: 'Zulu Velo Club',
		city: 'Flagstaff',
		state: 'AZ',
		rideCount: 0
	});

	// Without supabase (rides-only fallback), organizations equals activeOrganizations and lookupPreselectedGroup resolves URL orgs
	const zeroGroupResult = await loadRideWidgetBuilderData({
		url: new URL('https://3fp.org/ride/widget'),
		fetchImpl: /** @type {any} */ (
			async (input) => {
				assert.equal(String(input), '/api/rides?scope=global');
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
	assert.deepEqual(zeroGroupResult.activeOrganizations, []);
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

test('widgetConfig encodes custom iframeHeight in stateless query URLs and enforces 12 KB compact ?c= boundaries', () => {
	const defaults = normalizeRideWidgetConfig({});
	assert.equal(defaults.iframeHeight, DEFAULT_RIDE_WIDGET_HEIGHT);
	assert.equal(defaults.radiusMiles, null);
	assert.equal(buildRideWidgetSearchParams(defaults).toString(), '');
	assert.equal(buildRideWidgetSearchParams(defaults, { compact: true }).toString(), '');

	// Custom height round-trips through search params without manual saving
	const custom = normalizeRideWidgetConfig({
		near: '85281',
		iframeHeight: 720,
		theme: 'dark',
		defaultTab: 'calendar'
	});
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

	// Compact ?c= URL encoding/decoding and explicit query-param overrides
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

	// Preserve 50 excluded ride slugs at the 120-char boundary losslessly in compact ?c= tokens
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

test('widgetConfig and both SSR loaders reject type-invalid compact JSON and fail closed on invalid ?c= and retired ?wid= without throwing', async () => {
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
		assert.equal(frameData.rides.length, 0);
		assert.equal(frameData.notice?.kind, 'invalid_config');
		assert.match(frameData.notice?.builderHref || '', /^\/ride\/widget/);
	}

	// Direct normalizeRideWidgetConfig resilience against uncoercible objects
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

	// Retired ?wid= fails closed on frame and sets legacyWidRetired on builder without calling /api/ride-widgets
	const wid = '33333333-3333-4333-8333-333333333333';
	/** @type {string[]} */
	const fetchedUrls = [];
	const trackingFetch = /** @type {any} */ (
		async (input) => {
			fetchedUrls.push(String(input));
			return new Response(
				JSON.stringify({
					data: [{ id: 'r1', slug: 'tempe-loop', title: 'Tempe Loop', group: null }]
				}),
				{ status: 200 }
			);
		}
	);

	const retiredBuilderData = await loadRideWidgetBuilderData({
		url: new URL(`https://3fp.org/ride/widget?wid=${wid}`),
		fetchImpl: trackingFetch
	});
	assert.equal(retiredBuilderData.legacyWidRetired, true);
	assert.equal(retiredBuilderData.preselectedOrganization, null);
	assert.ok(!fetchedUrls.some((target) => target.startsWith('/api/ride-widgets')));

	const retiredFrameData = await loadRideWidgetFrameData({
		url: new URL(`https://3fp.org/ride/widget/frame?wid=${wid}&theme=dark`),
		fetchImpl: trackingFetch,
		geocode: async () => []
	});
	assert.equal(retiredFrameData.rides.length, 0);
	assert.equal(retiredFrameData.widgetId, null);
	assert.equal(retiredFrameData.notice?.kind, 'legacy_wid');
	assert.match(retiredFrameData.notice?.builderHref || '', /^\/ride\/widget\?c=/);
	assert.ok(!fetchedUrls.some((target) => target.startsWith('/api/ride-widgets')));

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
	assert.equal(frameRouteResult.rides.length, 0);
	assert.equal(frameRouteResult.notice?.kind, 'invalid_config');
});

test('matchesRadius, resolveRadiusState, and loadRideWidgetFrameData fail closed when radius center is missing or unmatched', async () => {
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

	// Direct matchesRadius and filterRidesForWidget fail closed whenever center is missing
	assert.equal(matchesRadius(sampleRides[0], null, null), true);
	assert.equal(matchesRadius(sampleRides[0], 25, null), false);
	assert.deepEqual(filterRidesForWidget(sampleRides, { radiusMiles: 25 }, { center: null }), []);
	assert.deepEqual(
		filterRidesForWidget(sampleRides, { near: 'Invalid Place', radiusMiles: 25 }, { center: null }),
		[]
	);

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

	// US ZIP+4 falls back to `<zip5>, USA` with countryCodes: 'us' when first lookup returns no matches
	/** @type {Array<{ query: string, opts: any }>} */
	const zipFallbackCalls = [];
	const zipFallbackRadius = await resolveRadiusState(
		normalizeRideWidgetConfig({ near: '85001-1234', radiusMiles: 25 }),
		{
			geocode: async (query, opts) => {
				zipFallbackCalls.push({ query, opts });
				if (query === '85001-1234') return [];
				return [{ label: 'Phoenix, AZ 85001, USA', latitude: 33.4484, longitude: -112.074 }];
			}
		}
	);
	assert.deepEqual(
		zipFallbackCalls.map(({ query, opts }) => ({ query, countryCodes: opts?.countryCodes })),
		[
			{ query: '85001-1234', countryCodes: 'us' },
			{ query: '85001, USA', countryCodes: 'us' }
		]
	);
	assert.equal(zipFallbackRadius.geocodeUnmatched, false);
	assert.equal(zipFallbackRadius.center?.label, 'Phoenix, AZ 85001, USA');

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

	// Unmatched geocode sets geocodeUnmatched=true, emits unresolved_radius notice, and returns 0 rides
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
	assert.equal(frameData.notice?.kind, 'unresolved_radius');
	assert.match(frameData.notice?.builderHref || '', /^\/ride\/widget\?c=/);
	assert.deepEqual(frameData.rides, []);

	// Radius without any center or location query also fails closed with unresolved_radius notice
	const missingTargetFrameData = await loadRideWidgetFrameData({
		url: new URL('https://3fp.org/ride/widget/frame?radius=25'),
		fetchImpl: /** @type {any} */ (
			async () => new Response(JSON.stringify({ data: sampleRides }), { status: 200 })
		),
		geocode: async () => []
	});
	assert.equal(missingTargetFrameData.geocodeUnmatched, true);
	assert.equal(missingTargetFrameData.notice?.kind, 'unresolved_radius');
	assert.deepEqual(missingTargetFrameData.rides, []);

	// Microsite stateless query + selected_groups host_scope resolves cleanly
	const groupId = '11111111-1111-4111-8111-111111111111';
	const micrositeFrameData = await loadRideWidgetFrameData({
		url: new URL(
			`https://3fp.org/ride/widget/frame?city=Tempe&state=AZ&height=740&host_scope=selected_groups&group_ids=${groupId}`
		),
		fetchImpl: /** @type {any} */ (
			async () => new Response(JSON.stringify({ data: sampleRides }), { status: 200 })
		),
		geocode: async () => []
	});
	assert.equal(micrositeFrameData.notice, null);
	assert.equal(micrositeFrameData.config.iframeHeight, 740);
	assert.deepEqual(
		micrositeFrameData.rides.map((r) => r.slug),
		['tempe-ride']
	);
});

test('widget builder and frame templates enforce #237 landmarks, #121 external organizer attribution, single timezone badge, full filter reset, debounced preview, active-host controls, and stateless share panel', () => {
	const frameSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(frameSource, /tz-chip/);
	assert.match(frameSource, /<span class="tz-badge">\{tzBadge\}<\/span>/);
	assert.match(frameSource, /<header class="widget-shell-header">/);
	assert.match(frameSource, /<main id="main-content" tabindex=\{-1\} class="widget-body">/);
	assert.match(frameSource, /externalOrganizerName/);
	assert.match(frameSource, /datePreset !== 'anytime'/);
	assert.match(frameSource, /customStartDate = ''/);
	assert.match(frameSource, /customEndDate = ''/);
	assert.match(frameSource, /frameNotice/);
	assert.match(frameSource, /Open builder/);

	const builderSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/+page.svelte'),
		'utf8'
	);
	assert.match(builderSource, /SearchableSelect/);
	assert.match(builderSource, /Active hosts/);
	assert.match(builderSource, /All clubs/);
	assert.match(builderSource, /PREVIEW_DEBOUNCE_MS/);
	assert.match(builderSource, /src=\{debouncedPreviewPath\}/);
	assert.match(builderSource, /Copy builder link/);
	assert.doesNotMatch(builderSource, /Save short URL/);
	assert.doesNotMatch(builderSource, /saveAsShortWidget/);
	assert.doesNotMatch(builderSource, /\btext-primary-700-300\b/);
	assert.doesNotMatch(builderSource, /\btext-warning-700-300\b/);
	assert.doesNotMatch(builderSource, /\btext-warning-600-400\b/);
	assert.match(builderSource, /text-secondary-700 dark:text-primary-300/);
	assert.match(builderSource, /text-error-800 dark:text-error-300/);
	assert.match(builderSource, /text-warning-950 dark:text-warning-400/);
	assert.match(
		builderSource,
		/@media \(pointer: coarse\)\s*\{\s*\.toggle-switch\s*\{[\s\S]*?min-width:\s*3\.5rem;[\s\S]*?min-height:\s*2\.75rem;/
	);
	assert.match(
		frameSource,
		/@media \(pointer: coarse\)\s*\{\s*\.field input,\s*\.field select\s*\{\s*font-size:\s*max\(16px,\s*1rem\);/
	);
});

/**
 * @param {any} t
 */
async function launchChromiumForWidgetTestOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch (error) {
		if (!process.env.CI) {
			const candidates = [
				'/usr/bin/google-chrome',
				'/usr/bin/google-chrome-stable',
				'/usr/bin/chromium',
				'/usr/bin/chromium-browser'
			];
			const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
			if (executablePath) {
				return await chromium.launch({ headless: true, executablePath, args: launchArgs });
			}
		}
		const message = error instanceof Error ? error.message : String(error ?? '');
		if (process.env.CI || !message.includes("Executable doesn't exist")) {
			throw error;
		}
		t.skip(
			'Playwright chromium-headless-shell is not installed; run `npx playwright install chromium --only-shell` before `npm test`'
		);
		return null;
	}
}

test('Playwright 375x667 and 360x800 coarse-pointer enforces >=16px inputs across .app-shell, .admin-shell, and .ride-widget-shell and >=44x44px square-cornered .toggle-switch controls without overflow', async (t) => {
	const browser = await launchChromiumForWidgetTestOrSkip(t);
	if (!browser) return;

	const virtualModules = {
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_URL_BASE: 'https://3fp.org',
				PUBLIC_SUPABASE_URL: 'http://127.0.0.1:9',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
			};
		`,
		'$env/static/public': `
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/ride/widget');
				},
				data: {},
				params: {},
				route: { id: '/ride/widget' },
				status: 200,
				error: null,
				form: null,
				state: {}
			};
			export const navigating = { to: null, from: null, type: null, delta: null, willUnload: false, complete: null };
			export const updated = { current: false, check: async () => false };
		`,
		'$app/navigation': `
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:coarse-widget-harness': `
			import { createRawSnippet, flushSync, mount } from 'svelte';
			import '/src/app.css';
			import RideWidgetBuilderPage from '/src/routes/ride/widget/+page.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
			import AdminLayout from '/src/routes/admin/+layout.svelte';
			import GlobalAssistant from '/src/lib/components/ai/GlobalAssistant.svelte';
			import ArtworkStyleFields from '/src/lib/components/ai/ArtworkStyleFields.svelte';
			import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';
			import GroupAssetShowcase from '/src/lib/components/groups/GroupAssetShowcase.svelte';
			import VolunteerEventsExplorer from '/src/lib/components/volunteer/VolunteerEventsExplorer.svelte';
			import DirectoryMapExplorer from '/src/lib/components/map/DirectoryMapExplorer.svelte';
			import LearnPage from '/src/routes/learn/+page.svelte';

			const mode = window.__HARNESS_MODE;
			const root = document.getElementById('app');

			if (mode === 'builder') {
				root.innerHTML = '<div class="app-shell"><main id="main-content" class="min-w-0 p-4"></main></div>';
				const main = root.querySelector('main');
				flushSync(() => {
					mount(RideWidgetBuilderPage, {
						target: main,
						props: {
							data: {
								organizations: [
									{
										id: 'org-1',
										slug: 'tempe-bicycle-action-group',
										name: 'Tempe Bicycle Action Group',
										city: 'Tempe',
										state_region: 'AZ',
										upcomingRideCount: 4
									}
								],
								preselectedOrganization: null,
								configNotice: null
							}
						}
					});
				});
			} else if (mode === 'frame') {
				const frameParams = new URLSearchParams(window.location.search);
				const widgetTheme = frameParams.get('widgetTheme') === 'dark' ? 'dark' : 'light';
				const widgetDensity = frameParams.get('density') === 'compact' ? 'compact' : 'comfortable';
				flushSync(() => {
					mount(RideWidgetFramePage, {
						target: root,
						props: {
							data: {
								config: {
									defaultTab: 'list',
									theme: widgetTheme,
									density: widgetDensity,
									showUserFilters: true,
									showAddButton: true,
									prefixCity: false,
									difficultyColors: true,
									radiusMiles: 25,
									iframeHeight: 680
								},
								center: { latitude: 33.4255, longitude: -111.94, label: 'Tempe, AZ' },
								geocodeUnmatched: false,
								geocodeQuery: '',
								notice: null,
								rides: [
									{
										id: 'ride-1',
										slug: 'tempe-morning-roll',
										title: 'Tempe Morning Roll',
										summary: 'Friendly social ride along the canal.',
										startLocationName: 'Tempe Beach Park',
										startLocationCity: 'Tempe',
										startLocationState: 'AZ',
										nextOccurrenceStart: '2026-05-15T15:00:00Z',
										nextOccurrenceEnd: '2026-05-15T17:00:00Z',
										timezone: 'America/Phoenix',
										difficultyLevels: [{ name: 'Casual' }],
										group: { id: 'org-1', slug: 'tbag', name: 'Tempe Bicycle Action Group' }
									},
									{
										id: 'ride-2',
										slug: 'sunrise-spokes-and-smiles',
										title: 'Sunrise Spokes & Smiles',
										summary: 'Helmets required for all riders on this brisk morning loop.',
										startLocationName: 'West Valley Cyclists Meet Up Page · Trailhead',
										startLocationCity: 'Glendale',
										startLocationState: 'AZ',
										nextOccurrenceStart: '2026-05-16T13:00:00Z',
										nextOccurrenceEnd: '2026-05-16T15:00:00Z',
										timezone: 'America/Phoenix',
										difficultyLevels: [{ name: 'Intermediate' }],
										group: {
											id: 'org-2',
											slug: 'west-valley-cyclists',
											name: 'West Valley Cyclists Meet Up Page & Endurance Road Club'
										}
									},
									{
										id: 'ride-3',
										slug: 'usery-loop-ride',
										title: 'Usery Loop Ride',
										summary: 'No-drop road ride for experienced riders climbing Usery Pass.',
										startLocationName: 'Usery Mountain Regional Park',
										startLocationCity: 'Mesa',
										startLocationState: 'AZ',
										nextOccurrenceStart: '2026-05-17T12:45:00Z',
										nextOccurrenceEnd: '2026-05-17T15:15:00Z',
										timezone: 'America/Phoenix',
										difficultyLevels: [{ name: 'Challenging' }],
										externalOrganizerName:
											'East Valley Mesa Endurance Cycling & Gravel Adventures Strava Collective'
									}
								]
							}
						}
					});
				});
			} else if (mode === 'shells') {
				root.innerHTML = \`
					<div class="app-shell">
						<header class="p-2" id="assistant-host"></header>
						<main id="main-content" class="min-w-0 p-4 space-y-6">
							<div id="learn-host"></div>
							<div id="volunteer-host"></div>
							<div id="group-assets-host"></div>
							<div id="showcase-host"></div>
							<div id="artwork-host" class="flex flex-wrap gap-2"></div>
							<div id="non-text-host" class="flex flex-wrap items-center gap-3">
								<input type="hidden" id="probe-hidden" value="1" />
								<input type="checkbox" id="probe-checkbox" class="checkbox" />
								<input type="radio" id="probe-radio" class="radio" name="r" />
								<input type="range" id="probe-range" min="0" max="10" value="5" />
								<input type="color" id="probe-color" value="#ffd600" />
								<input type="file" id="probe-file" class="max-w-full" />
								<input type="button" id="probe-button" class="text-xs" value="Btn" />
								<input type="submit" id="probe-submit" class="text-xs" value="Sub" />
								<input type="reset" id="probe-reset" class="text-xs" value="Res" />
							</div>
							<div id="admin-host"></div>
						</main>
					</div>
				\`;

				const adminFieldsSnippet = createRawSnippet(() => ({
					render: () => \`
						<div class="p-4 space-y-3">
							<input id="admin-text-input" type="text" class="input text-sm" aria-label="Admin text" value="Club" />
							<select id="admin-select" class="select text-xs" aria-label="Admin select"><option>Active</option></select>
							<textarea id="admin-textarea" class="textarea text-xs" aria-label="Admin notes">Notes</textarea>
						</div>
					\`
				}));

				flushSync(() => {
					mount(LearnPage, {
						target: root.querySelector('#learn-host'),
						props: {
							data: {
								articles: [],
								categories: [],
								canCreate: false,
								initialQuery: '',
								initialCategory: 'all',
								featuredReport: {
									sourceCount: 12,
									stepCount: 5,
									templateCount: 8,
									quickPdfUrl: '/report.pdf',
									posters: []
								}
							}
						}
					});
					mount(VolunteerEventsExplorer, {
						target: root.querySelector('#volunteer-host'),
						props: {
							eventsData: [
								{
									id: 'ev-1',
									slug: 'tempe-marshal-shift',
									title: 'Tempe Marshal Shift',
									event_start: '2099-05-15T15:00:00Z',
									event_end: '2099-05-15T17:00:00Z',
									timezone: 'America/Phoenix',
									host_group_id: 'g-1',
									event_type_slug: 'marshal',
									status: 'published'
								}
							],
							hostGroupsData: [{ id: 'g-1', name: 'Tempe Bicycle Action Group' }],
							eventTypesData: [{ slug: 'marshal', event_type: 'Course Marshal' }]
						}
					});
					mount(GroupAssetsPage, {
						target: root.querySelector('#group-assets-host'),
						props: {
							data: {
								group: {
									id: 'g-1',
									slug: 'tempe-bicycle-action-group',
									name: 'Tempe Bicycle Action Group'
								},
								active_bucket: 'links',
								buckets: [
									{
										slug: 'links',
										label: 'Links',
										asset_count: 1,
										link_assets: [
											{
												id: 'a-1',
												title: 'Route Sheet',
												href: 'https://3fp.org'
											}
										]
									}
								]
							}
						}
					});
					mount(GroupAssetShowcase, {
						target: root.querySelector('#showcase-host'),
						props: {
							groupSlug: 'tempe-bicycle-action-group',
							buckets: [
								{
									slug: 'links',
									label: 'Links',
									totalCount: 1,
									assets: [
										{
											id: 'a-1',
											title: 'Route Sheet',
											asset_type: 'link',
											external_url: 'https://3fp.org'
										}
									]
								}
							]
						}
					});
					mount(ArtworkStyleFields, {
						target: root.querySelector('#artwork-host'),
						props: { compact: true, idPrefix: 'probe-artwork' }
					});
					mount(AdminLayout, {
						target: root.querySelector('#admin-host'),
						props: { children: adminFieldsSnippet }
					});
					mount(GlobalAssistant, {
						target: root.querySelector('#assistant-host'),
						props: { userId: null, pathname: '/volunteer' },
						context: new Map()
					});
				});
			} else if (mode === 'touch-floor') {
				const shells = ['app-shell', 'admin-shell', 'microsite-shell', 'ride-widget-shell'];
				root.innerHTML = shells
					.map(
						(shell) => \`
						<div class="\${shell} p-3" data-shell="\${shell}">
							<div class="flex max-w-full min-w-0 flex-wrap items-center gap-2">
								<button type="button" class="btn min-h-9 px-3 text-xs" data-touch-probe="min-h-9">Confirm</button>
								<button type="button" class="btn min-h-10 min-w-10 p-2" data-touch-probe="min-h-10">Del</button>
								<button type="button" class="btn btn-sm max-w-full min-w-0" data-touch-probe="min-w-0-truncate">
									<span class="truncate">Template: Very long email setup panel label that must truncate cleanly without horizontal overflow</span>
								</button>
								<button type="button" class="btn sm:min-h-0 px-2 py-1 text-xs" data-touch-probe="sm-min-h-0">Feed</button>
								<button type="button" class="btn-icon min-h-9 min-w-0" data-touch-probe="btn-icon">X</button>
								<a href="#chip" class="chip min-h-6 px-2 text-xs" data-touch-probe="chip">Tag</a>
								<button type="button" class="chip-icon min-h-6" data-touch-probe="chip-icon">+</button>
								<details>
									<summary class="min-h-6 inline-flex cursor-pointer list-none items-center text-xs" data-touch-probe="summary">Details</summary>
									<p class="text-xs">Expanded body</p>
								</details>
							</div>
						</div>
					\`
					)
					.join('');
			} else if (mode === 'map-default') {
				root.innerHTML = '<div class="app-shell"><main id="main-content" class="min-w-0 p-4"></main></div>';
				const main = root.querySelector('main');
				flushSync(() => {
					mount(DirectoryMapExplorer, {
						target: main,
						props: {
							regionLabel: 'Ride directory map',
							itemNounSingular: 'ride',
							itemNounPlural: 'rides',
							cluster: false,
							variant: 'default',
							items: [
								{
									id: 'ride-1',
									lat: 33.4255,
									lng: -111.94,
									title: 'Wednesday Show & Go Ride',
									subtitle: 'Wed, Dec 9 · 10:00 AM – 1:00 PM PST',
									meta: 'Tempe Bicycle Action Group · Tempe Beach Park, Tempe, AZ',
									href: '/ride/wednesday-show-and-go',
									ctaLabel: 'View ride'
								}
							]
						}
					});
				});
			} else if (mode === 'frame-map') {
				flushSync(() => {
					mount(RideWidgetFramePage, {
						target: root,
						props: {
							data: {
								config: {
									defaultTab: 'map',
									theme: 'light',
									density: 'comfortable',
									showUserFilters: true,
									showAddButton: true,
									prefixCity: false,
									difficultyColors: true,
									radiusMiles: 25,
									iframeHeight: 680
								},
								center: { latitude: 33.4255, longitude: -111.94, label: 'Tempe, AZ' },
								geocodeUnmatched: false,
								geocodeQuery: '',
								notice: null,
								rides: [
									{
										id: 'ride-1',
										slug: 'tempe-morning-roll',
										title: 'Tempe Morning Roll',
										summary: 'Friendly social ride along the canal.',
										startLocationName: 'Tempe Beach Park',
										startLocationCity: 'Tempe',
										startLocationState: 'AZ',
										startLatitude: 33.4255,
										startLongitude: -111.94,
										nextOccurrenceStart: '2026-05-15T15:00:00Z',
										nextOccurrenceEnd: '2026-05-15T17:00:00Z',
										timezone: 'America/Phoenix',
										difficultyLevels: [{ name: 'Casual' }],
										group: { id: 'org-1', slug: 'tbag', name: 'Tempe Bicycle Action Group' }
									}
								]
							}
						}
					});
				});
			}

			window.__COARSE_HARNESS_READY = true;
		`
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-widget-coarse-vite-'));
	/** @type {any} */
	let buildResult;
	try {
		buildResult = await buildVite({
			root: repoRoot,
			cacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'ride-widget-coarse-virtual',
					resolveId(id) {
						if (id in virtualModules) return `\0${id}`;
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (key in virtualModules) {
								return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
							}
						}
						return null;
					}
				},
				svelte({ preprocess: vitePreprocess() }),
				tailwindcss()
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:coarse-widget-harness',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}

	const outputs = Array.isArray(buildResult) ? buildResult[0].output : buildResult.output;
	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	assert.ok(harnessJs && harnessCss, 'Expected in-memory harness.js and harness.css');

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/harness.js') {
			res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		const htmlTheme = url.searchParams.get('dataTheme') === 'club' ? 'club' : '3fp';
		if (url.pathname.startsWith('/ride/widget/frame')) {
			const frameMode = url.searchParams.get('defaultTab') === 'map' ? 'frame-map' : 'frame';
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html>
<html lang="en" data-theme="${htmlTheme}">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__HARNESS_MODE = '${frameMode}';</script>
	<script type="module" src="/harness.js"></script>
</body>
</html>`);
			return;
		}
		const mode =
			url.pathname === '/shells'
				? 'shells'
				: url.pathname === '/touch-floor'
					? 'touch-floor'
					: url.pathname === '/map-default'
						? 'map-default'
						: 'builder';
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html lang="en" data-theme="${htmlTheme}">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__HARNESS_MODE = '${mode}';</script>
	<script type="module" src="/harness.js"></script>
</body>
</html>`);
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server port');
	}
	const origin = `http://127.0.0.1:${address.port}`;

	try {
		const coarseContext = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			isMobile: true,
			reducedMotion: 'reduce'
		});
		const coarsePage = await coarseContext.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		coarsePage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		for (const dataTheme of ['3fp', 'club']) {
			for (const viewport of [
				{ width: 375, height: 667 },
				{ width: 360, height: 800 }
			]) {
				await coarsePage.setViewportSize(viewport);

				// 1. /ride/widget builder: 16px inputs/selects + 4 >=44x44px square-cornered toggle switches + 0px overflow
				await coarsePage.goto(`${origin}/ride/widget?dataTheme=${dataTheme}`, {
					waitUntil: 'load'
				});
				await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);

				const builderMetrics = await coarsePage.evaluate(() => {
					const switches = [...document.querySelectorAll('button.toggle-switch')];
					const editableControls = [
						...document.querySelectorAll(
							'.app-shell input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]), .app-shell select, .app-shell textarea'
						)
					]
						.filter((el) => {
							const r = el.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						})
						.map((el) => ({
							tag: el.tagName,
							ariaLabel: el.getAttribute('aria-label') || el.getAttribute('placeholder') || '',
							fontSize: parseFloat(getComputedStyle(el).fontSize)
						}));

					return {
						pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						editableControls,
						switches: switches.map((sw) => {
							const r = sw.getBoundingClientRect();
							const s = getComputedStyle(sw);
							const thumb = sw.querySelector('span');
							const thumbRect = thumb?.getBoundingClientRect();
							return {
								label: sw.getAttribute('aria-label') || '',
								isOn: sw.classList.contains('is-on'),
								width: r.width,
								height: r.height,
								borderRadius: s.borderTopLeftRadius,
								thumbWidth: thumbRect?.width ?? 0,
								thumbHeight: thumbRect?.height ?? 0,
								thumbOffsetLeft: thumbRect ? thumbRect.left - r.left : 0
							};
						})
					};
				});

				assert.equal(builderMetrics.pointerCoarse, true);
				assert.ok(
					builderMetrics.docScrollWidth <= builderMetrics.viewportWidth,
					`Expected 0px overflow on /ride/widget (${dataTheme}) at ${viewport.width}x${viewport.height}, got ${builderMetrics.docScrollWidth}px`
				);
				assert.equal(builderMetrics.switches.length, 4);
				for (const sw of builderMetrics.switches) {
					assert.ok(
						sw.width >= 55.5 && sw.height >= 43.5,
						`Expected >=56x44px coarse .toggle-switch "${sw.label}" (${dataTheme}), got ${sw.width}x${sw.height}px`
					);
					assert.equal(
						sw.borderRadius,
						'0px',
						`Expected Lane Lines square corners on .toggle-switch "${sw.label}", got ${sw.borderRadius}`
					);
					assert.ok(
						sw.thumbWidth >= 19.5 && sw.thumbHeight >= 19.5,
						`Expected 1.25rem (20px) thumb span on "${sw.label}", got ${sw.thumbWidth}x${sw.thumbHeight}px`
					);
					if (sw.isOn) {
						assert.ok(
							sw.thumbOffsetLeft >= 28,
							`Expected translated .is-on thumb offset on "${sw.label}", got ${sw.thumbOffsetLeft}px`
						);
					}
				}
				assert.ok(builderMetrics.editableControls.length >= 2);
				for (const ctrl of builderMetrics.editableControls) {
					assert.ok(
						ctrl.fontSize >= 16,
						`Expected >=16px builder ${ctrl.tag} (${ctrl.ariaLabel}) on ${dataTheme}, got ${ctrl.fontSize}px`
					);
				}

				// 2. Standalone /ride/widget/frame (.ride-widget-shell outside .app-shell): >=16px .field input & .field select + 0px overflow
				await coarsePage.goto(`${origin}/ride/widget/frame?filters=1&dataTheme=${dataTheme}`, {
					waitUntil: 'load'
				});
				await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
				await coarsePage.selectOption('.ride-widget-shell .field select', 'custom');

				const frameMetrics = await coarsePage.evaluate(() => {
					const shell = document.querySelector('.ride-widget-shell');
					if (!shell) throw new Error('Missing .ride-widget-shell');
					const controls = [...shell.querySelectorAll('.field input, .field select')].map((el) => ({
						tag: el.tagName,
						type: el.getAttribute('type') || '',
						fontSize: parseFloat(getComputedStyle(el).fontSize)
					}));
					return {
						hasAppShell: Boolean(shell.closest('.app-shell')),
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						controls
					};
				});

				assert.equal(frameMetrics.hasAppShell, false);
				assert.ok(
					frameMetrics.docScrollWidth <= frameMetrics.viewportWidth,
					`Expected 0px overflow on /ride/widget/frame (${dataTheme}) at ${viewport.width}x${viewport.height}, got ${frameMetrics.docScrollWidth}px`
				);
				assert.equal(frameMetrics.controls.length, 5);
				for (const ctrl of frameMetrics.controls) {
					assert.ok(
						ctrl.fontSize >= 16,
						`Expected >=16px standalone widget ${ctrl.tag}[${ctrl.type}] (${dataTheme}), got ${ctrl.fontSize}px`
					);
				}

				// 3. Cross-shell controls (/learn, /volunteer, GlobalAssistant #assistant-message-input, groups/[slug]/assets .search-input, GroupAssetShowcase #resource-search, ArtworkStyleFields, .admin-shell, and excluded non-text inputs)
				await coarsePage.goto(`${origin}/shells?dataTheme=${dataTheme}`, { waitUntil: 'load' });
				assert.deepEqual(
					pageErrors,
					[],
					`Unexpected browser errors on /shells: ${pageErrors.join('\n')}`
				);
				await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);

				const moreFiltersBtn = coarsePage.locator(
					'button[aria-controls="volunteer-extra-filters"]'
				);
				if (await moreFiltersBtn.isVisible()) {
					await moreFiltersBtn.click();
				}
				const assistantToggleBtn = coarsePage.locator('#assistant-host button').first();
				if ((await assistantToggleBtn.count()) > 0) {
					await assistantToggleBtn.click();
				}

				const shellMetrics = await coarsePage.evaluate(() => {
					const ids = [
						'resource-search',
						'probe-artwork-select',
						'admin-text-input',
						'admin-select',
						'admin-textarea'
					];
					const assistantTextarea = document.getElementById('assistant-message-input');
					const groupAssetsSearch = document.querySelector('#group-assets-host input.search-input');
					const learnSearch = document.querySelector('#learn-host input[type="search"]');
					const volunteerControls = [
						...document.querySelectorAll('#volunteer-host input, #volunteer-host select')
					];
					const adminInput = document.getElementById('admin-text-input');
					const adminStyle = adminInput ? getComputedStyle(adminInput) : null;
					const checkbox = document.getElementById('probe-checkbox');
					const buttonInput = document.getElementById('probe-button');

					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						byId: ids.map((id) => {
							const el = document.getElementById(id);
							if (!el) throw new Error(`Missing #${id}`);
							return { id, fontSize: parseFloat(getComputedStyle(el).fontSize) };
						}),
						groupAssetsFontSize: groupAssetsSearch
							? parseFloat(getComputedStyle(groupAssetsSearch).fontSize)
							: 0,
						assistantFontSize: assistantTextarea
							? parseFloat(getComputedStyle(assistantTextarea).fontSize)
							: null,
						learnFontSize: learnSearch ? parseFloat(getComputedStyle(learnSearch).fontSize) : 0,
						volunteerFontSizes: volunteerControls.map((el) =>
							parseFloat(getComputedStyle(el).fontSize)
						),
						adminBg: adminStyle?.backgroundColor || '',
						adminColor: adminStyle?.color || '',
						checkboxWidth: checkbox?.getBoundingClientRect().width ?? 0,
						buttonInputFontSize: buttonInput
							? parseFloat(getComputedStyle(buttonInput).fontSize)
							: 0
					};
				});

				assert.ok(
					shellMetrics.docScrollWidth <= shellMetrics.viewportWidth,
					`Expected 0px overflow on /shells (${dataTheme}) at ${viewport.width}x${viewport.height}, got ${shellMetrics.docScrollWidth}px`
				);
				for (const item of shellMetrics.byId) {
					assert.ok(
						item.fontSize >= 16,
						`Expected >=16px on #${item.id} (${dataTheme}), got ${item.fontSize}px`
					);
				}
				assert.ok(
					shellMetrics.groupAssetsFontSize >= 16,
					`Expected >=16px on groups/[slug]/assets .search-input (${dataTheme}), got ${shellMetrics.groupAssetsFontSize}px`
				);
				assert.ok(
					shellMetrics.assistantFontSize !== null && shellMetrics.assistantFontSize >= 16,
					`Expected >=16px on #assistant-message-input (${dataTheme}), got ${shellMetrics.assistantFontSize}px`
				);
				assert.ok(
					shellMetrics.learnFontSize >= 16,
					`Expected >=16px on /learn search input (${dataTheme}), got ${shellMetrics.learnFontSize}px`
				);
				assert.equal(shellMetrics.volunteerFontSizes.length, 4);
				for (const fsVal of shellMetrics.volunteerFontSizes) {
					assert.ok(
						fsVal >= 16,
						`Expected >=16px on /volunteer filter control (${dataTheme}), got ${fsVal}px`
					);
				}
				// Verify .admin-shell asphalt contrast colors remain intact and non-text inputs are excluded
				assert.notEqual(shellMetrics.adminBg, shellMetrics.adminColor);
				assert.ok(
					shellMetrics.checkboxWidth > 0 && shellMetrics.checkboxWidth < 32,
					`Expected compact checkbox layout preserved, got ${shellMetrics.checkboxWidth}px`
				);
				assert.ok(
					shellMetrics.buttonInputFontSize < 16,
					`Expected input[type="button"].text-xs excluded from 16px floor, got ${shellMetrics.buttonInputFontSize}px`
				);
			}
		}

		// 4. Mobile club chip width constraint, ellipsis truncation, and full-name tooltip at 320x568, 360x800, and 375x667
		const chipVariants = [
			{ widgetTheme: 'light', density: 'comfortable' },
			{ widgetTheme: 'dark', density: 'compact' }
		];
		for (const viewport of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		]) {
			await coarsePage.setViewportSize(viewport);
			for (const variant of chipVariants) {
				await coarsePage.goto(
					`${origin}/ride/widget/frame?widgetTheme=${variant.widgetTheme}&density=${variant.density}`,
					{ waitUntil: 'load' }
				);
				await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);

				const chipMetrics = await coarsePage.evaluate(() => {
					const cards = [...document.querySelectorAll('.ride-widget-shell .ride-card')];
					const chips = cards.map((card) => {
						const chip = card.querySelector('.chip');
						if (!chip) throw new Error('Expected .chip inside .ride-card');
						const cardRect = card.getBoundingClientRect();
						const cardStyle = getComputedStyle(card);
						const chipRect = chip.getBoundingClientRect();
						const chipStyle = getComputedStyle(chip);
						return {
							text: chip.textContent?.trim() || '',
							title: chip.getAttribute('title') || '',
							cardLeft: cardRect.left,
							cardRight: cardRect.right,
							cardBorderRight: parseFloat(cardStyle.borderRightWidth) || 0,
							chipLeft: chipRect.left,
							chipRight: chipRect.right,
							chipScrollWidth: chip.scrollWidth,
							chipClientWidth: chip.clientWidth,
							textOverflow: chipStyle.textOverflow,
							overflowX: chipStyle.overflowX,
							whiteSpace: chipStyle.whiteSpace,
							borderRightWidth: parseFloat(chipStyle.borderRightWidth) || 0,
							paddingRight: parseFloat(chipStyle.paddingRight) || 0
						};
					});
					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						chips
					};
				});

				assert.ok(
					chipMetrics.docScrollWidth <= chipMetrics.viewportWidth,
					`Expected 0px overflow on /ride/widget/frame (${variant.widgetTheme}/${variant.density}) at ${viewport.width}x${viewport.height}, got ${chipMetrics.docScrollWidth}px`
				);
				assert.equal(chipMetrics.chips.length, 3);
				let truncatedCount = 0;
				for (const chip of chipMetrics.chips) {
					assert.equal(
						chip.title,
						chip.text,
						`Expected .chip title tooltip to match full organizer name "${chip.text}"`
					);
					assert.equal(chip.textOverflow, 'ellipsis');
					assert.equal(chip.overflowX, 'hidden');
					assert.equal(chip.whiteSpace, 'nowrap');
					assert.ok(chip.borderRightWidth > 0, 'Expected visible right border on .chip');
					assert.ok(chip.paddingRight > 0, 'Expected visible right padding on .chip');
					assert.ok(
						chip.chipLeft >= chip.cardLeft - 0.5 &&
							chip.chipRight <= chip.cardRight - chip.cardBorderRight + 0.5,
						`Expected .chip "${chip.text}" (${chip.chipLeft}..${chip.chipRight}) to stay within .ride-card (${chip.cardLeft}..${chip.cardRight - chip.cardBorderRight}) at ${viewport.width}x${viewport.height} (${variant.widgetTheme}/${variant.density})`
					);
					if (chip.chipScrollWidth > chip.chipClientWidth) {
						truncatedCount += 1;
					}
				}
				assert.ok(
					truncatedCount >= 2,
					`Expected long organizer chips to truncate with ellipsis at ${viewport.width}x${viewport.height} (${variant.widgetTheme}/${variant.density}), got ${truncatedCount}`
				);
			}
		}

		// 5. Unlayered coarse-pointer touch floor across all 4 shells at portrait (375x667, 390x844) and landscape (667x375)
		for (const viewport of [
			{ width: 375, height: 667 },
			{ width: 390, height: 844 },
			{ width: 667, height: 375 }
		]) {
			await coarsePage.setViewportSize(viewport);
			await coarsePage.goto(`${origin}/touch-floor`, { waitUntil: 'load' });
			await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);

			const touchFloorMetrics = await coarsePage.evaluate(() => {
				const probes = [...document.querySelectorAll('[data-touch-probe]')].map((el) => {
					const shell = el.closest('[data-shell]')?.getAttribute('data-shell') || '';
					const r = el.getBoundingClientRect();
					const s = getComputedStyle(el);
					return {
						shell,
						probe: el.getAttribute('data-touch-probe') || '',
						minWidth: parseFloat(s.minWidth) || 0,
						minHeight: parseFloat(s.minHeight) || 0,
						width: r.width,
						height: r.height
					};
				});
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					probes
				};
			});

			assert.ok(
				touchFloorMetrics.docScrollWidth <= touchFloorMetrics.viewportWidth,
				`Expected 0px overflow on /touch-floor at ${viewport.width}x${viewport.height}, got ${touchFloorMetrics.docScrollWidth}px`
			);
			assert.equal(touchFloorMetrics.probes.length, 32);
			for (const p of touchFloorMetrics.probes) {
				assert.ok(
					p.minHeight >= 44 && p.height >= 43.5,
					`Expected >=44px height for ${p.shell} ${p.probe} at ${viewport.width}x${viewport.height}, got minHeight=${p.minHeight}px height=${p.height}px`
				);
				assert.ok(
					p.minWidth >= 44 && p.width >= 43.5,
					`Expected >=44px width for ${p.shell} ${p.probe} at ${viewport.width}x${viewport.height}, got minWidth=${p.minWidth}px width=${p.width}px`
				);
			}
		}

		// 6. Mobile More details summary on /map-default (.app-shell) and /ride/widget/frame?defaultTab=map (.ride-widget-shell) at 375x667 and 390x844
		for (const viewport of [
			{ width: 375, height: 667 },
			{ width: 390, height: 844 }
		]) {
			await coarsePage.setViewportSize(viewport);
			for (const mapUrl of [
				`${origin}/map-default`,
				`${origin}/ride/widget/frame?defaultTab=map`
			]) {
				await coarsePage.goto(mapUrl, { waitUntil: 'load' });
				await coarsePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
				const marker = coarsePage.locator('.leaflet-marker-icon').first();
				await marker.waitFor({ state: 'visible', timeout: 10000 });
				await marker.click();

				const summaryLocator = coarsePage.locator('[data-inspector-meta-details] summary');
				await summaryLocator.waitFor({ state: 'visible', timeout: 5000 });
				const summaryMetrics = await coarsePage.evaluate(() => {
					const summary = document.querySelector('[data-inspector-meta-details] summary');
					if (!summary) throw new Error('Missing More details summary');
					const r = summary.getBoundingClientRect();
					const s = getComputedStyle(summary);
					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						minHeight: parseFloat(s.minHeight) || 0,
						height: r.height
					};
				});
				assert.ok(
					summaryMetrics.docScrollWidth <= summaryMetrics.viewportWidth,
					`Expected 0px overflow on ${mapUrl} at ${viewport.width}x${viewport.height}, got ${summaryMetrics.docScrollWidth}px`
				);
				assert.ok(
					summaryMetrics.minHeight >= 44 && summaryMetrics.height >= 43.5,
					`Expected >=44px More details summary on ${mapUrl} at ${viewport.width}x${viewport.height}, got minHeight=${summaryMetrics.minHeight}px height=${summaryMetrics.height}px`
				);
			}
		}

		await coarseContext.close();

		// Fine-pointer desktop negative assertions: compact density preserved
		const fineContext = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			hasTouch: false,
			isMobile: false
		});
		const finePage = await fineContext.newPage();

		await finePage.goto(`${origin}/ride/widget`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
		const desktopSwitchHeight = await finePage.evaluate(() => {
			const sw = document.querySelector('button.toggle-switch');
			if (!sw) throw new Error('Missing desktop .toggle-switch');
			return sw.getBoundingClientRect().height;
		});
		assert.ok(
			desktopSwitchHeight < 30,
			`Expected compact 24px desktop .toggle-switch on fine pointer, got ${desktopSwitchHeight}px`
		);

		await finePage.goto(`${origin}/ride/widget/frame?filters=1`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
		const desktopFrameFontSize = await finePage.evaluate(() => {
			const inp = document.querySelector('.ride-widget-shell .field input');
			if (!inp) throw new Error('Missing desktop .field input');
			return parseFloat(getComputedStyle(inp).fontSize);
		});
		assert.ok(
			desktopFrameFontSize < 15,
			`Expected compact 0.84rem desktop .field input on fine pointer, got ${desktopFrameFontSize}px`
		);

		await finePage.goto(`${origin}/shells`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
		const desktopResourceFontSize = await finePage.evaluate(() => {
			const inp = document.getElementById('resource-search');
			const art = document.getElementById('probe-artwork-select');
			if (!inp || !art)
				throw new Error('Missing desktop #resource-search or #probe-artwork-select');
			return {
				resource: parseFloat(getComputedStyle(inp).fontSize),
				artwork: parseFloat(getComputedStyle(art).fontSize)
			};
		});
		assert.ok(desktopResourceFontSize.resource < 16);
		assert.ok(desktopResourceFontSize.artwork < 13);

		// Fine-pointer desktop negative assertions for utility buttons
		await finePage.goto(`${origin}/touch-floor`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
		const desktopTouchFloor = await finePage.evaluate(() => {
			const pick = (probe) => {
				const el = document.querySelector(`[data-shell="app-shell"] [data-touch-probe="${probe}"]`);
				if (!el) throw new Error(`Missing fine-pointer probe ${probe}`);
				const r = el.getBoundingClientRect();
				return { minHeight: parseFloat(getComputedStyle(el).minHeight) || 0, height: r.height };
			};
			return {
				minH9: pick('min-h-9'),
				minH10: pick('min-h-10'),
				smMinH0: pick('sm-min-h-0')
			};
		});
		assert.ok(
			desktopTouchFloor.minH9.height < 44,
			`Expected compact fine-pointer min-h-9 button (<44px), got ${desktopTouchFloor.minH9.height}px`
		);
		assert.ok(
			desktopTouchFloor.minH10.height < 44,
			`Expected compact fine-pointer min-h-10 button (<44px), got ${desktopTouchFloor.minH10.height}px`
		);
		assert.ok(
			desktopTouchFloor.smMinH0.height < 44,
			`Expected compact fine-pointer sm:min-h-0 button (<44px), got ${desktopTouchFloor.smMinH0.height}px`
		);

		// Fine-pointer narrow viewport negative assertion for .widget-inspector-meta-summary (stays 24px)
		await finePage.setViewportSize({ width: 375, height: 667 });
		await finePage.goto(`${origin}/ride/widget/frame?defaultTab=map`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => /** @type {any} */ (window).__COARSE_HARNESS_READY);
		const fineMarker = finePage.locator('.leaflet-marker-icon').first();
		await fineMarker.waitFor({ state: 'visible', timeout: 10000 });
		await fineMarker.click();
		await finePage
			.locator('[data-inspector-meta-details] summary')
			.waitFor({ state: 'visible', timeout: 5000 });
		const fineSummaryHeight = await finePage.evaluate(() => {
			const summary = document.querySelector('[data-inspector-meta-details] summary');
			if (!summary) throw new Error('Missing fine-pointer widget summary');
			return summary.getBoundingClientRect().height;
		});
		assert.ok(
			fineSummaryHeight < 44,
			`Expected compact fine-pointer .widget-inspector-meta-summary (<44px), got ${fineSummaryHeight}px`
		);

		await fineContext.close();
	} finally {
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('club attribution map matches unclaimed rides by externalGroupUrl and externalOrganizerName, disambiguates duplicate names, and keeps hostGroupId null', async () => {
	const organizations = [
		{
			id: 'org-gdb',
			slug: 'greater-dallas-bicyclists-dallas-tx',
			name: 'Greater Dallas Bicyclists',
			city: 'Dallas',
			state_region: 'TX',
			website_url: 'https://www.greaterdallasbicyclists.org/',
			social_links: {
				meetup: 'https://www.meetup.com/greater-dallas-bicyclists/',
				cover_photo_alt: 'https://example.com/ignored-alt'
			}
		},
		{
			id: 'org-dup-tx',
			slug: 'valley-riders-austin-tx',
			name: 'Valley Riders',
			city: 'Austin',
			state_region: 'TX',
			website_url: 'https://valleyriderstx.org'
		},
		{
			id: 'org-dup-az',
			slug: 'valley-riders-tempe-az',
			name: 'Valley Riders',
			city: 'Tempe',
			state_region: 'AZ',
			website_url: 'https://valleyridersaz.org'
		},
		{
			id: 'org-generic',
			slug: 'generic-meetup-club',
			name: 'Generic Meetup Club',
			city: 'Phoenix',
			state_region: 'AZ',
			social_links: {
				meetup: 'https://www.meetup.com/'
			}
		}
	];

	const rides = [
		{
			id: 'gdb-url-match',
			slug: 'gdb-white-rock-loop',
			title: 'White Rock Loop',
			hostGroupId: null,
			group: null,
			startLocationAddress: 'Dallas, TX',
			externalGroupUrl: 'http://meetup.com/Greater-Dallas-Bicyclists?utm_source=3fp',
			externalOrganizerName: 'GDB'
		},
		{
			id: 'gdb-name-match',
			slug: 'gdb-sunday-social',
			title: 'Sunday Social',
			hostGroupId: null,
			group: null,
			startLocationAddress: 'Dallas, TX',
			externalGroupUrl: null,
			externalOrganizerName: '  Greater  Dallas Bicyclists '
		},
		{
			id: 'dup-by-state',
			slug: 'valley-tempe-spin',
			title: 'Tempe Morning Spin',
			hostGroupId: null,
			group: null,
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			externalGroupUrl: null,
			externalOrganizerName: 'Valley Riders'
		},
		{
			id: 'dup-by-url',
			slug: 'valley-austin-climb',
			title: 'Austin Hill Climb',
			hostGroupId: null,
			group: null,
			startLocationAddress: 'Unknown Location',
			externalGroupUrl: 'https://www.valleyriderstx.org/',
			externalOrganizerName: 'Valley Riders'
		},
		{
			id: 'dup-ambiguous',
			slug: 'valley-unknown',
			title: 'Ambiguous Valley Ride',
			hostGroupId: null,
			group: null,
			startLocationAddress: 'Anywhere',
			externalGroupUrl: null,
			externalOrganizerName: 'Valley Riders'
		},
		{
			id: 'generic-bare-host',
			slug: 'bare-meetup',
			title: 'Bare Meetup Ride',
			hostGroupId: null,
			group: null,
			startLocationAddress: 'Phoenix, AZ',
			externalGroupUrl: 'https://www.meetup.com/',
			externalOrganizerName: 'Unrelated Organizer'
		}
	];

	const gdbFiltered = filterRidesForWidget(
		rides,
		{ organizationSlug: 'greater-dallas-bicyclists-dallas-tx' },
		{ organizations }
	);
	assert.deepEqual(
		gdbFiltered.map((r) => r.id),
		['gdb-url-match', 'gdb-name-match']
	);
	assert.ok(gdbFiltered.every((r) => r.hostGroupId === null));

	const azDupFiltered = filterRidesForWidget(
		rides,
		{ organizationSlug: 'valley-riders-tempe-az' },
		{ organizations }
	);
	assert.deepEqual(
		azDupFiltered.map((r) => r.id),
		['dup-by-state']
	);

	const txDupFiltered = filterRidesForWidget(
		rides,
		{ organizationSlug: 'valley-riders-austin-tx' },
		{ organizations }
	);
	assert.deepEqual(
		txDupFiltered.map((r) => r.id),
		['dup-by-url']
	);

	const genericFiltered = filterRidesForWidget(
		rides,
		{ organizationSlug: 'generic-meetup-club' },
		{ organizations }
	);
	assert.deepEqual(genericFiltered, []);

	const aggregated = aggregateUpcomingRideOrganizations(rides, { organizations });
	assert.deepEqual(
		aggregated.map((org) => [org.slug, org.rideCount]),
		[
			['greater-dallas-bicyclists-dallas-tx', 2],
			['valley-riders-austin-tx', 1],
			['valley-riders-tempe-az', 1]
		]
	);

	// Verify fetchAllWidgetOrganizations selects website_url and social_links and builder counts unclaimed rides
	/** @type {string[]} */
	const groupSelectColumns = [];
	const mockSupabase = {
		/** @param {string} table */
		from(table) {
			assert.equal(table, 'groups');
			const chain = {
				/** @param {string} cols */
				select(cols) {
					groupSelectColumns.push(cols);
					return chain;
				},
				eq() {
					return chain;
				},
				order() {
					return chain;
				},
				async range() {
					return { data: organizations, error: null };
				}
			};
			return chain;
		}
	};

	const builderData = await loadRideWidgetBuilderData({
		url: new URL('https://3fp.org/ride/widget'),
		supabase: mockSupabase,
		fetchImpl: /** @type {any} */ (
			async () => new Response(JSON.stringify({ data: rides }), { status: 200 })
		)
	});
	assert.match(groupSelectColumns[0] || '', /\bwebsite_url\b/);
	assert.match(groupSelectColumns[0] || '', /\bsocial_links\b/);
	assert.equal(
		builderData.activeOrganizations.find((o) => o.slug === 'greater-dallas-bicyclists-dallas-tx')
			?.rideCount,
		2
	);
	const gdbOrg = builderData.organizations.find(
		(o) => o.slug === 'greater-dallas-bicyclists-dallas-tx'
	);
	assert.equal(gdbOrg?.rideCount, 2);
	assert.equal('website_url' in (gdbOrg || {}), false);
	assert.equal('social_links' in (gdbOrg || {}), false);
});

test('loadRideWidgetFrameData reads ride_directory_upcoming_mv via service client, expands 6-month recurring occurrences, strips description/rideDetails, and stays under 180 KB', async () => {
	const gdbOrg = {
		id: 'org-gdb',
		slug: 'greater-dallas-bicyclists-dallas-tx',
		name: 'Greater Dallas Bicyclists',
		city: 'Dallas',
		state_region: 'TX',
		website_url: 'https://greaterdallasbicyclists.org',
		social_links: { meetup: 'https://www.meetup.com/greater-dallas-bicyclists/' }
	};

	const mvRows = Array.from({ length: 58 }, (_, idx) => ({
		id: `gdb-ride-${String(idx + 1).padStart(2, '0')}`,
		title: `GDB Weekly Ride ${idx + 1}`,
		slug: `gdb-weekly-ride-${idx + 1}`,
		summary: `Weekly pace group ${idx + 1} around White Rock Lake.`,
		description: `Long HTML description ${'x'.repeat(8000)}`,
		timezone: 'America/Chicago',
		host_user_id: null,
		host_group_id: null,
		start_location_name: 'White Rock Lake',
		start_location_address: '8300 E Lawther Dr, Dallas, TX 75218',
		start_latitude: 32.82,
		start_longitude: -96.72,
		next_occurrence_start: '2026-12-08T14:00:00.000Z',
		next_occurrence_end: '2026-12-08T16:00:00.000Z',
		recurrence_enabled: idx < 2,
		group_json: null,
		ride_details_json: {
			external_organizer_name: 'Greater Dallas Bicyclists',
			external_group_url: 'https://www.meetup.com/greater-dallas-bicyclists/',
			pace_notes: `Detailed pace notes ${'p'.repeat(2000)}`,
			image_urls: ['https://cdn.example.com/ride.jpg', 'https://cdn.example.com/extra.jpg']
		},
		difficulty_levels_json: [{ id: 1, name: 'Casual', slug: 'casual', description: 'Unused' }],
		riding_disciplines_json: [{ id: 10, name: 'Road', slug: 'road' }]
	}));

	const occurrenceRows = [
		{
			id: 'occ-1',
			activity_event_id: 'gdb-ride-01',
			starts_at: '2026-12-08T14:00:00.000Z',
			ends_at: '2026-12-08T16:00:00.000Z',
			status: 'scheduled'
		},
		{
			id: 'occ-2',
			activity_event_id: 'gdb-ride-01',
			starts_at: '2026-12-15T14:00:00.000Z',
			ends_at: '2026-12-15T16:00:00.000Z',
			status: 'scheduled'
		},
		{
			id: 'occ-3',
			activity_event_id: 'gdb-ride-01',
			starts_at: '2027-01-05T14:00:00.000Z',
			ends_at: '2027-01-05T16:00:00.000Z',
			status: 'scheduled'
		}
	];

	/** @type {string[]} */
	const queriedTables = [];
	const serviceSupabase = {
		/** @param {string} table */
		from(table) {
			queriedTables.push(table);
			/** @type {Array<[string, any]>} */
			const ins = [];
			const chain = {
				select() {
					return chain;
				},
				eq() {
					return chain;
				},
				is() {
					return chain;
				},
				in(/** @type {string} */ col, /** @type {any[]} */ vals) {
					ins.push([col, vals]);
					return chain;
				},
				contains() {
					return chain;
				},
				or() {
					return chain;
				},
				gte() {
					return chain;
				},
				lte() {
					return chain;
				},
				order() {
					return chain;
				},
				range() {
					return chain;
				},
				/**
				 * @param {(value: any) => any} resolve
				 * @param {(reason?: any) => any} reject
				 */
				then(resolve, reject) {
					return Promise.resolve()
						.then(() => {
							if (table === 'ride_directory_upcoming_mv') {
								return { data: mvRows, count: mvRows.length, error: null };
							}
							if (table === 'groups') {
								return { data: [gdbOrg], error: null };
							}
							if (table === 'activity_occurrences') {
								const ids = new Set(ins.find(([c]) => c === 'activity_event_id')?.[1] ?? []);
								return {
									data: occurrenceRows.filter((occ) => ids.has(occ.activity_event_id)),
									error: null
								};
							}
							throw new Error(`Unexpected table ${table}`);
						})
						.then(resolve, reject);
				}
			};
			return chain;
		}
	};

	const frameData = await loadRideWidgetFrameData({
		url: new URL('https://3fp.org/ride/widget/frame?org=greater-dallas-bicyclists-dallas-tx'),
		fetchImpl: /** @type {any} */ (
			async () => {
				throw new Error('Should not call fetchImpl when service client is available');
			}
		),
		geocode: async () => [],
		supabase: serviceSupabase,
		nowIso: '2026-12-07T12:00:00.000Z'
	});

	assert.ok(queriedTables.includes('ride_directory_upcoming_mv'));
	assert.ok(queriedTables.includes('groups'));
	assert.ok(queriedTables.includes('activity_occurrences'));
	assert.equal(frameData.rides.length, 58);

	const firstRide = frameData.rides[0];
	assert.equal(firstRide.hostGroupId, null);
	assert.equal(firstRide.externalOrganizerName, 'Greater Dallas Bicyclists');
	assert.equal('description' in firstRide, false);
	assert.equal('rideDetails' in firstRide, false);
	assert.deepEqual(firstRide.imageUrls, ['https://cdn.example.com/ride.jpg']);
	assert.deepEqual(firstRide.difficultyLevels, [{ name: 'Casual' }]);
	assert.deepEqual(firstRide.occurrences, [
		['2026-12-08T14:00:00.000Z', '2026-12-08T16:00:00.000Z', 'occ-1'],
		['2026-12-15T14:00:00.000Z', '2026-12-15T16:00:00.000Z', 'occ-2'],
		['2027-01-05T14:00:00.000Z', '2027-01-05T16:00:00.000Z', 'occ-3']
	]);

	const serializedBytes = Buffer.byteLength(JSON.stringify(frameData), 'utf8');
	assert.ok(
		serializedBytes < 180_000,
		`Expected compact widget frame payload < 180 KB, got ${serializedBytes} bytes`
	);
});

test('toOccurrenceTuple, projectCompactWidgetRide, and loadRideWidgetFrameData preserve occurrenceId tuples and global scope for international cities', async () => {
	// 3-element tuple, object occurrence, and backward-compatible 2-element tuple serialization
	assert.deepEqual(
		toOccurrenceTuple(['2026-12-08T14:00:00.000Z', '2026-12-08T16:00:00.000Z', 'occ-101']),
		['2026-12-08T14:00:00.000Z', '2026-12-08T16:00:00.000Z', 'occ-101']
	);
	assert.deepEqual(toOccurrenceTuple(['2026-12-08T14:00:00.000Z', '2026-12-08T16:00:00.000Z']), [
		'2026-12-08T14:00:00.000Z',
		'2026-12-08T16:00:00.000Z'
	]);
	assert.deepEqual(
		toOccurrenceTuple({
			id: 'occ-obj-1',
			starts_at: '2026-12-09T10:00:00.000Z',
			ends_at: '2026-12-09T12:00:00.000Z'
		}),
		['2026-12-09T10:00:00.000Z', '2026-12-09T12:00:00.000Z', 'occ-obj-1']
	);
	assert.deepEqual(
		toOccurrenceTuple({
			occurrenceId: 'occ-obj-2',
			start: '2026-12-10T10:00:00.000Z',
			end: null
		}),
		['2026-12-10T10:00:00.000Z', null, 'occ-obj-2']
	);

	const projectedWithObjects = projectCompactWidgetRide({
		id: 'ride-1',
		slug: 'madrid-retiro',
		title: 'Madrid Retiro Spin',
		occurrences: [
			{
				id: 'occ-mad-1',
				starts_at: '2026-12-12T08:00:00.000Z',
				ends_at: '2026-12-12T10:00:00.000Z'
			},
			['2026-12-19T08:00:00.000Z', '2026-12-19T10:00:00.000Z']
		]
	});
	assert.deepEqual(projectedWithObjects.occurrences, [
		['2026-12-12T08:00:00.000Z', '2026-12-12T10:00:00.000Z', 'occ-mad-1'],
		['2026-12-19T08:00:00.000Z', '2026-12-19T10:00:00.000Z']
	]);

	// loadRideWidgetFrameData queries globally via MV and returns Madrid, Cardiff, and Bengaluru rides
	const internationalMvRows = [
		{
			id: 'intl-madrid',
			title: 'Madrid Retiro Social',
			slug: 'madrid-retiro-social',
			summary: 'Morning loop in Madrid',
			description: 'Meet at Retiro',
			timezone: 'Europe/Madrid',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Parque del Retiro',
			start_location_address: 'Plaza de la Independencia, Madrid, Spain',
			start_latitude: 40.4153,
			start_longitude: -3.6845,
			next_occurrence_start: '2026-12-12T08:00:00.000Z',
			next_occurrence_end: '2026-12-12T10:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: []
		},
		{
			id: 'intl-cardiff',
			title: 'Cardiff Bay Coastal Spin',
			slug: 'cardiff-bay-coastal-spin',
			summary: 'Coastal tempo',
			description: 'Meet at Cardiff Bay',
			timezone: 'Europe/London',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Cardiff Bay',
			start_location_address: 'Roald Dahl Plass, Cardiff, UK',
			start_latitude: 51.4647,
			start_longitude: -3.1653,
			next_occurrence_start: '2026-12-13T09:00:00.000Z',
			next_occurrence_end: '2026-12-13T11:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: []
		},
		{
			id: 'intl-bengaluru',
			title: 'Bengaluru Cubbon Park Roll',
			slug: 'bengaluru-cubbon-park-roll',
			summary: 'Early spin',
			description: 'Meet at Cubbon Park',
			timezone: 'Asia/Kolkata',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Cubbon Park',
			start_location_address: 'Kasturba Rd, Bengaluru, Karnataka, India',
			start_latitude: 12.9763,
			start_longitude: 77.5929,
			next_occurrence_start: '2026-12-14T01:00:00.000Z',
			next_occurrence_end: '2026-12-14T03:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: []
		}
	];

	/** @type {string[]} */
	const observedOrFilters = [];
	const intlSupabase = {
		/** @param {string} table */
		from(table) {
			const chain = {
				select() {
					return chain;
				},
				eq() {
					return chain;
				},
				is() {
					return chain;
				},
				in() {
					return chain;
				},
				contains() {
					return chain;
				},
				/** @param {string} expr */
				or(expr) {
					observedOrFilters.push(expr);
					return chain;
				},
				gte() {
					return chain;
				},
				lte() {
					return chain;
				},
				order() {
					return chain;
				},
				range() {
					return chain;
				},
				/**
				 * @param {(value: any) => any} resolve
				 * @param {(reason?: any) => any} reject
				 */
				then(resolve, reject) {
					return Promise.resolve()
						.then(() => {
							if (table === 'ride_directory_upcoming_mv') {
								return {
									data: internationalMvRows,
									count: internationalMvRows.length,
									error: null
								};
							}
							return { data: [], error: null };
						})
						.then(resolve, reject);
				}
			};
			return chain;
		}
	};

	for (const [city, expectedSlug] of [
		['Madrid', 'madrid-retiro-social'],
		['Cardiff', 'cardiff-bay-coastal-spin'],
		['Bengaluru', 'bengaluru-cubbon-park-roll']
	]) {
		const frameData = await loadRideWidgetFrameData({
			url: new URL(`https://3fp.org/ride/widget/frame?location=${city}`),
			fetchImpl: /** @type {any} */ (async () => new Response('{"data":[]}')),
			geocode: async () => [],
			supabase: intlSupabase,
			nowIso: '2026-12-07T00:00:00.000Z'
		});
		assert.deepEqual(
			frameData.rides.map((r) => r.slug),
			[expectedSlug],
			`Expected ?location=${city} to render ${expectedSlug}`
		);
	}
	assert.equal(
		observedOrFilters.length,
		0,
		'Global widget query must not apply US timezone OR filter'
	);

	// Fallback fetch path in loadRideWidgetFrameData passes scope=global
	/** @type {string[]} */
	const fetchedUrls = [];
	await loadRideWidgetFrameData({
		url: new URL('https://3fp.org/ride/widget/frame'),
		fetchImpl: /** @type {any} */ (
			async (input) => {
				fetchedUrls.push(String(input));
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}
		),
		geocode: async () => [],
		supabase: null
	});
	assert.deepEqual(fetchedUrls, ['/api/rides?scope=global']);
});

test('widget frame SSR renders tab=calendar synchronously without flash, plots December 2026 & January 2027 recurring occurrences, filters Next week by all occurrences, and deduplicates list cards', async (t) => {
	const browser = await launchChromiumForWidgetTestOrSkip(t);
	if (!browser) return;

	const frameData = {
		config: normalizeRideWidgetConfig({
			location: 'Tempe, AZ',
			city: 'Tempe',
			state: 'AZ',
			defaultTab: 'calendar',
			showUserFilters: true
		}),
		rides: [
			{
				id: 'ride-coffee',
				slug: 'asu-coffee-ride',
				title: 'ASU Coffee Ride',
				summary: 'Weekly Monday social coffee spin.',
				timezone: 'America/Phoenix',
				hostGroupId: null,
				startLocationName: 'Tempe Beach Park',
				startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
				startLatitude: 33.43,
				startLongitude: -111.94,
				nextOccurrenceStart: '2026-12-07T13:30:00.000Z',
				nextOccurrenceEnd: '2026-12-07T15:00:00.000Z',
				recurrenceEnabled: true,
				group: { slug: 'tbag', name: 'Bike Tempe', city: 'Tempe', state_region: 'AZ' },
				externalOrganizerName: null,
				imageUrls: [],
				difficultyLevels: [{ name: 'Casual' }],
				occurrences: [
					['2026-12-07T13:30:00.000Z', '2026-12-07T15:00:00.000Z', 'occ-coffee-1'],
					['2026-12-14T13:30:00.000Z', '2026-12-14T15:00:00.000Z', 'occ-coffee-2'],
					['2026-12-21T13:30:00.000Z', '2026-12-21T15:00:00.000Z', 'occ-coffee-3'],
					['2026-12-28T13:30:00.000Z', '2026-12-28T15:00:00.000Z', 'occ-coffee-4'],
					['2027-01-04T13:30:00.000Z', '2027-01-04T15:00:00.000Z', 'occ-coffee-5'],
					['2027-01-11T13:30:00.000Z', '2027-01-11T15:00:00.000Z', 'occ-coffee-6']
				]
			},
			{
				id: 'ride-crap',
				slug: 'crap-ride',
				title: 'CRAP Ride',
				summary: 'Fast evening loop.',
				timezone: 'America/Phoenix',
				hostGroupId: null,
				startLocationName: 'Papago Park',
				startLocationAddress: 'Tempe, AZ',
				startLatitude: 33.45,
				startLongitude: -111.95,
				nextOccurrenceStart: '2026-12-08T01:45:00.000Z',
				nextOccurrenceEnd: '2026-12-08T03:30:00.000Z',
				recurrenceEnabled: true,
				group: null,
				externalOrganizerName: 'Tempe Night Riders',
				imageUrls: [],
				difficultyLevels: [{ name: 'Challenging' }],
				occurrences: [
					['2026-12-08T01:45:00.000Z', '2026-12-08T03:30:00.000Z'],
					['2026-12-15T01:45:00.000Z', '2026-12-15T03:30:00.000Z'],
					['2027-01-05T01:45:00.000Z', '2027-01-05T03:30:00.000Z']
				]
			},
			{
				id: 'ride-sunset',
				slug: 'tempe-sunset-spin',
				title: 'Tempe Sunset Spin',
				summary: 'Evening canal spin.',
				timezone: 'America/Phoenix',
				hostGroupId: null,
				startLocationName: 'Tempe Town Lake',
				startLocationAddress: 'Tempe, AZ',
				startLatitude: 33.43,
				startLongitude: -111.94,
				nextOccurrenceStart: '2026-12-08T02:30:00.000Z',
				nextOccurrenceEnd: '2026-12-08T04:00:00.000Z',
				recurrenceEnabled: true,
				group: { slug: 'tbag', name: 'Bike Tempe', city: 'Tempe', state_region: 'AZ' },
				externalOrganizerName: null,
				imageUrls: [],
				difficultyLevels: [{ name: 'Casual' }],
				occurrences: [['2026-12-08T02:30:00.000Z', '2026-12-08T04:00:00.000Z', 'occ-sunset-1']]
			}
		],
		center: null,
		geocodeUnmatched: false,
		geocodeQuery: '',
		widgetId: null,
		totalRides: 3,
		notice: null
	};

	const virtualModules = {
		'$app/env':
			'export const browser = true; export const dev = false; export const building = false;',
		'$app/environment':
			'export const browser = true; export const dev = false; export const building = false;',
		'$env/dynamic/public': 'export const env = { PUBLIC_URL_BASE: "https://3fp.org" };',
		'$env/static/public': 'export const PUBLIC_URL_BASE = "https://3fp.org";'
	};

	const ssrVirtualModules = {
		...virtualModules,
		'$app/env':
			'export const browser = false; export const dev = false; export const building = false;',
		'$app/environment':
			'export const browser = false; export const dev = false; export const building = false;'
	};

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-widget-calendar-ssr-'));
	/** @type {http.Server | null} */
	let server = null;
	try {
		const ssrEntry = path.join(tempDir, 'ssr.js');
		const clientEntry = path.join(tempDir, 'client.js');
		fs.writeFileSync(
			ssrEntry,
			`
		import { render } from 'svelte/server';
		import Page from ${JSON.stringify(path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'))};
		export function renderFrame(data) {
			return render(Page, { props: { data } });
		}
		`
		);
		fs.writeFileSync(
			clientEntry,
			`
		import { mount } from 'svelte';
		import Page from ${JSON.stringify(path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'))};
		mount(Page, {
			target: document.getElementById('app'),
			props: { data: window.__FRAME_DATA__ }
		});
		window.__FRAME_READY__ = true;
		`
		);

		/** @param {Record<string, string>} mods */
		const makeVirtualPlugin = (mods) => ({
			name: 'virtual-widget-ssr',
			/** @param {string} id */
			resolveId(id) {
				if (id in mods) return `\0${id}`;
				return null;
			},
			/** @param {string} id */
			load(id) {
				if (id.startsWith('\0') && id.slice(1) in mods) {
					return mods[id.slice(1)];
				}
				return null;
			}
		});

		await buildVite({
			root: repoRoot,
			configFile: false,
			logLevel: 'silent',
			resolve: { alias: { '#lib': path.join(repoRoot, 'src/lib') } },
			ssr: { noExternal: true },
			plugins: [makeVirtualPlugin(ssrVirtualModules), svelte({ preprocess: vitePreprocess() })],
			build: {
				ssr: ssrEntry,
				outDir: path.join(tempDir, 'ssr-out'),
				emptyOutDir: true,
				rollupOptions: { output: { entryFileNames: 'ssr.mjs' } }
			}
		});

		const { renderFrame } = await import(path.join(tempDir, 'ssr-out/ssr.mjs'));
		const ssrOutput = renderFrame(frameData);
		assert.match(ssrOutput.body, /class="calendar-wrap/);
		assert.doesNotMatch(ssrOutput.body, /class="ride-grid/);
		assert.match(
			ssrOutput.body,
			/<button[^>]*aria-pressed="true"[^>]*>[\s\S]*?Calendar[\s\S]*?<\/button>/
		);
		assert.match(ssrOutput.body, /calendar-summary-badge/);

		await buildVite({
			root: repoRoot,
			configFile: false,
			logLevel: 'silent',
			resolve: { alias: { '#lib': path.join(repoRoot, 'src/lib') } },
			plugins: [
				makeVirtualPlugin(virtualModules),
				tailwindcss(),
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				outDir: path.join(tempDir, 'client-out'),
				emptyOutDir: true,
				rollupOptions: {
					input: clientEntry,
					output: { entryFileNames: 'client.js', assetFileNames: 'client.[ext]' }
				}
			}
		});

		const clientJs = fs.readFileSync(path.join(tempDir, 'client-out/client.js'), 'utf8');
		const clientCssPath = path.join(tempDir, 'client-out/client.css');
		const clientCss = fs.existsSync(clientCssPath) ? fs.readFileSync(clientCssPath, 'utf8') : '';

		server = http.createServer((req, res) => {
			const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
			if (pathname === '/client.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(clientJs);
				return;
			}
			if (pathname === '/client.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(clientCss);
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				`<!doctype html><html><head><meta charset="utf-8"/><link rel="stylesheet" href="/client.css"/></head><body><div id="app"></div><script>window.__FRAME_DATA__=${JSON.stringify(frameData)};</script><script type="module" src="/client.js"></script></body></html>`
			);
		});

		const activeServer = server;
		await new Promise((resolve) => activeServer.listen(0, '127.0.0.1', () => resolve(undefined)));
		const addr = /** @type {import('node:net').AddressInfo} */ (activeServer.address());
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		await page.clock.setFixedTime(new Date('2026-12-07T18:00:00.000Z'));
		await page.goto(`http://127.0.0.1:${addr.port}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => /** @type {any} */ (window).__FRAME_READY__);

		// December 2026 shows all 4 in-month Mondays of ASU Coffee Ride with per-occurrence ?occurrenceId= links
		const decHeading = await page.locator('#widget-calendar-heading').textContent();
		assert.equal(decHeading?.trim(), 'December 2026');

		// Desktop calendar renders a semantic <table> with 7 <th scope="col"> headers, 42 <td> cells, sr-only dates, and no ARIA grid roles
		const tableSemantics = await page.evaluate(() => {
			const table = document.querySelector('table.calendar-table');
			if (!table) return null;
			const headers = Array.from(table.querySelectorAll('thead th[scope="col"]')).map((th) =>
				(th.textContent || '').trim()
			);
			const cells = Array.from(table.querySelectorAll('tbody td.day-cell'));
			const srOnlyDates = cells.map((td) =>
				(td.querySelector('.day-number .sr-only')?.textContent || '').trim()
			);
			const ariaHiddenNums = cells.map((td) =>
				(td.querySelector('.day-number [aria-hidden="true"]')?.textContent || '').trim()
			);
			return {
				ariaLabel: table.getAttribute('aria-label'),
				tableDisplay: getComputedStyle(table).display,
				firstCellDisplay: cells[0] ? getComputedStyle(cells[0]).display : '',
				headers,
				cellCount: cells.length,
				nonEmptySrOnlyCount: srOnlyDates.filter(Boolean).length,
				sampleSrOnly: srOnlyDates.find((d) => d.includes('December 7, 2026')) || '',
				nonEmptyAriaHiddenCount: ariaHiddenNums.filter(Boolean).length,
				gridRoleCount: document.querySelectorAll('[role="grid"], [role="gridcell"]').length,
				tableGridRoleCount: table.querySelectorAll(
					'[role="grid"], [role="gridcell"], [role="columnheader"], [role="row"]'
				).length
			};
		});
		assert.ok(
			tableSemantics,
			'Expected desktop calendar to render as <table class="calendar-table">'
		);
		assert.equal(tableSemantics.ariaLabel, 'Ride calendar');
		assert.equal(tableSemantics.tableDisplay, 'table');
		assert.equal(tableSemantics.firstCellDisplay, 'table-cell');
		assert.deepEqual(tableSemantics.headers, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
		assert.equal(tableSemantics.cellCount, 42);
		assert.equal(tableSemantics.nonEmptySrOnlyCount, 42);
		assert.equal(tableSemantics.sampleSrOnly, 'Monday, December 7, 2026');
		assert.equal(tableSemantics.nonEmptyAriaHiddenCount, 42);
		assert.equal(tableSemantics.gridRoleCount, 0);
		assert.equal(tableSemantics.tableGridRoleCount, 0);

		const decCoffeeHrefs = await page
			.locator('.calendar-table .day-cell:not(.out) a', { hasText: 'ASU Coffee Ride' })
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(decCoffeeHrefs, [
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-1',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-2',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-3',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-4'
		]);

		// Legacy 2-element occurrence tuples still render bare /ride/{slug} links safely
		const decCrapHrefs = await page
			.locator('.calendar-table .day-cell:not(.out) a', { hasText: 'CRAP Ride' })
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(decCrapHrefs, ['/ride/crap-ride', '/ride/crap-ride']);

		// Agenda list also renders ?occurrenceId= links for 3-element tuples and bare links for 2-element tuples
		const agendaCoffeeHrefs = await page
			.locator('.calendar-agenda a', { hasText: 'ASU Coffee Ride' })
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(agendaCoffeeHrefs, [
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-1',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-2',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-3',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-4'
		]);
		const agendaCrapHrefs = await page
			.locator('.calendar-agenda a', { hasText: 'CRAP Ride' })
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(agendaCrapHrefs, ['/ride/crap-ride', '/ride/crap-ride']);

		// Day overflow modal on Dec 7 (+1 more) renders ?occurrenceId= links for rides with IDs and bare links without
		await page.locator('.calendar-table .day-cell:not(.out) button.more').first().click();
		const modalHrefs = await page
			.locator('.modal-list a')
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(modalHrefs, [
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-1',
			'/ride/crap-ride',
			'/ride/tempe-sunset-spin?occurrenceId=occ-sunset-1'
		]);
		await page.getByRole('button', { name: 'Close ride details' }).click();

		// Flipping to January 2027 shows January recurring occurrences with their January occurrenceIds
		await page.getByRole('button', { name: 'Next month' }).click();
		const janHeading = await page.locator('#widget-calendar-heading').textContent();
		assert.equal(janHeading?.trim(), 'January 2027');
		const janCoffeeHrefs = await page
			.locator('.calendar-table .day-cell:not(.out) a', { hasText: 'ASU Coffee Ride' })
			.evaluateAll((els) => els.map((el) => el.getAttribute('href')));
		assert.deepEqual(janCoffeeHrefs, [
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-5',
			'/ride/asu-coffee-ride?occurrenceId=occ-coffee-6'
		]);

		// Selecting "Next week" retains recurring series that have an occurrence during next week (Dec 13-19)
		await page.getByRole('button', { name: 'Previous month' }).click();
		await page.locator('.widget-filters select').selectOption('next_week');
		const nextWeekCoffeeLinks = await page
			.locator('.calendar-table .day-cell:not(.out) a', { hasText: 'ASU Coffee Ride' })
			.count();
		assert.equal(nextWeekCoffeeLinks, 1);

		// Switching to List deduplicates to 1 card per ride series matching Next week (Dec 13-19)
		await page.getByRole('button', { name: 'List' }).click();
		const listCards = await page.locator('.ride-grid .ride-card').count();
		assert.equal(listCards, 2);

		await context.close();
	} finally {
		if (server) {
			server.closeAllConnections?.();
			const closingServer = server;
			await new Promise((resolveClose) => closingServer.close(() => resolveClose(undefined)));
		}
		await browser.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('projectCompactWidgetRide preserves compact ridingDisciplines/paceNotes and tokenized widget search matches multi-word cross-field queries', () => {
	const compactRides = [
		projectCompactWidgetRide({
			id: 'w-phx-casual-road',
			slug: 'phx-casual-road',
			title: 'Papago Morning Spin',
			summary: 'Friendly weekend loop',
			description: 'Should be stripped from compact payload',
			startLocationName: 'Papago Park',
			startLocationAddress: '625 N Galvin Pkwy, Phoenix, AZ 85008',
			group: { id: 'g1', slug: 'phx-riders', name: 'Phoenix Social Riders' },
			rideDetails: { pace_notes: 'No-drop 14-16 mph', extra_unused: 'strip me' },
			difficultyLevels: [{ id: 2, name: 'Casual', slug: 'casual' }],
			ridingDisciplines: [{ id: 10, name: 'Road', slug: 'road' }],
			nextOccurrenceStart: '2026-12-08T14:00:00.000Z'
		}),
		projectCompactWidgetRide({
			id: 'w-tucson-gravel',
			slug: 'tucson-gravel',
			title: 'Rillito River Ramble',
			summary: '100% dirt canal cruise',
			startLocationName: 'Brandi Fenton Park',
			startLocationAddress: '3482 E River Rd, Tucson, AZ 85718',
			externalOrganizerName: 'Old Pueblo Dirt',
			rideDetails: { pace_notes: 'No drop 12-14 mph' },
			difficultyLevels: [{ id: 2, name: 'Casual', slug: 'casual' }],
			ridingDisciplines: [{ id: 11, name: 'Gravel', slug: 'gravel' }],
			nextOccurrenceStart: '2026-12-09T14:00:00.000Z'
		}),
		projectCompactWidgetRide({
			id: 'w-scottsdale-road',
			slug: 'scottsdale-road',
			title: 'McDowell Sunrise Tempo',
			summary: 'Fast group rollers',
			startLocationName: 'DC Ranch',
			startLocationAddress: '20751 N Pima Rd, Scottsdale, AZ 85255',
			externalOrganizerName: 'Scottsdale Velo',
			difficultyLevels: [{ id: 3, name: 'Challenging', slug: 'challenging' }],
			ridingDisciplines: [{ id: 10, name: 'Road', slug: 'road' }],
			nextOccurrenceStart: '2026-12-10T14:00:00.000Z'
		})
	];

	assert.equal('description' in compactRides[0], false);
	assert.equal('rideDetails' in compactRides[0], false);
	assert.deepEqual(compactRides[0].ridingDisciplines, [{ name: 'Road' }]);
	assert.equal(compactRides[0].paceNotes, 'No-drop 14-16 mph');
	assert.equal('paceNotes' in compactRides[2], false);

	/** @param {string} q */
	const filterIds = (q) =>
		compactRides.filter((ride) => matchesRideSearchQuery(ride, q)).map((r) => r.id);

	assert.deepEqual(filterIds('casual phoenix'), ['w-phx-casual-road']);
	assert.deepEqual(filterIds('phoenix casual'), ['w-phx-casual-road']);
	assert.deepEqual(filterIds('   Casual   PHOENIX  casual  '), ['w-phx-casual-road']);
	assert.deepEqual(filterIds('road phoenix'), ['w-phx-casual-road']);
	assert.deepEqual(filterIds('gravel az'), ['w-tucson-gravel']);
	assert.deepEqual(filterIds('no drop phoenix'), ['w-phx-casual-road']);
	assert.deepEqual(filterIds('scottsdale road'), ['w-scottsdale-road']);
	assert.deepEqual(filterIds('100% gravel'), ['w-tucson-gravel']);
	assert.deepEqual(tokenizeRideSearchQuery('a b c d e f g h i j').length, MAX_RIDE_SEARCH_TOKENS);
	assert.deepEqual(
		filterIds('papago morning spin friendly weekend loop phoenix casual ignored extra'),
		['w-phx-casual-road']
	);
});

test('widget frame scopes role=status outside Open builder, keeps one control per <label>, and avoids opacity dimming on td.day-cell.out', () => {
	const frameSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'),
		'utf8'
	);

	// 1. Live region stays on .widget-notice-content and excludes the interactive Open builder link
	assert.doesNotMatch(frameSource, /<div\s+class="widget-notice geocode-notice"[^>]*role="status"/);
	const noticeContentMatch = frameSource.match(
		/<div\s+class="widget-notice-content"\s+role="status">([\s\S]*?)<\/div>/
	);
	assert.ok(noticeContentMatch, 'expected .widget-notice-content to carry role="status"');
	assert.doesNotMatch(noticeContentMatch[1], /Open builder|widget-notice-cta|<a\b/);

	// 2. Search field separates explicit <label> from Clear search button and no <label> wraps >1 control
	assert.doesNotMatch(frameSource, /<label\s+class="field search">/);
	assert.match(
		frameSource,
		/<div\s+class="field search">\s*<label\s+for="widget-ride-search">Search<\/label>/
	);
	assert.match(frameSource, /<input[\s\S]*?id="widget-ride-search"[\s\S]*?\/>/);
	assert.match(frameSource, /\.field span,\s*\.field > label\s*\{/);

	const labelBlocks = [...frameSource.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)];
	assert.ok(labelBlocks.length > 0, 'expected <label> elements in widget frame');
	for (const [, innerHtml] of labelBlocks) {
		const controlMatches = innerHtml.match(/<(input|select|textarea|button)\b/g) ?? [];
		assert.ok(
			controlMatches.length <= 1,
			`expected <label> to wrap at most one form control, found ${controlMatches.length}: ${innerHtml}`
		);
	}

	// 3. td.day-cell.out uses surface/border styling instead of opacity dimming
	const outCellRuleMatch = frameSource.match(/td\.day-cell\.out\s*\{([\s\S]*?)\}/);
	assert.ok(outCellRuleMatch, 'expected td.day-cell.out CSS rule');
	assert.doesNotMatch(outCellRuleMatch[1], /\bopacity\s*:/);
	assert.match(outCellRuleMatch[1], /background:\s*var\(--widget-bg\);/);
	assert.match(outCellRuleMatch[1], /border-style:\s*dashed;/);

	// 4. Verify light and dark theme contrast ratios for out-of-month day numbers and ride links
	/** @param {string} hex */
	const relativeLuminance = (hex) => {
		const normalized = hex.replace('#', '');
		const channels = [0, 2, 4].map((offset) => {
			const srgb = parseInt(normalized.slice(offset, offset + 2), 16) / 255;
			return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
	};
	/**
	 * @param {string} fg
	 * @param {string} bg
	 */
	const contrastRatio = (fg, bg) => {
		const l1 = relativeLuminance(fg);
		const l2 = relativeLuminance(bg);
		return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
	};
	/**
	 * @param {string} block
	 * @param {string} token
	 */
	const extractHexToken = (block, token) => {
		const match = block.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`));
		assert.ok(match, `expected ${token} hex token`);
		return match[1];
	};

	const lightBlock = frameSource.match(/\.ride-widget-shell\s*\{([\s\S]*?)\}/)?.[1] ?? '';
	const darkBlock =
		frameSource.match(/\.ride-widget-shell\.theme-dark\s*\{([\s\S]*?)\}/)?.[1] ?? '';
	assert.ok(lightBlock && darkBlock, 'expected light and dark widget token blocks');

	for (const [theme, block] of [
		['light', lightBlock],
		['dark', darkBlock]
	]) {
		const bg = extractHexToken(block, '--widget-bg');
		const surfaceAlt = extractHexToken(block, '--widget-surface-alt');
		const text = extractHexToken(block, '--widget-text');
		const textMuted = extractHexToken(block, '--widget-text-muted');
		const dayNumberRatio = contrastRatio(textMuted, bg);
		const rideLinkRatio = contrastRatio(text, surfaceAlt);
		assert.ok(
			Number(dayNumberRatio.toFixed(2)) >= 5.15,
			`expected ${theme} out-of-month day-number contrast >= 5.15:1, got ${dayNumberRatio.toFixed(2)}:1`
		);
		assert.ok(
			Number(rideLinkRatio.toFixed(2)) >= 12.68,
			`expected ${theme} out-of-month ride-link contrast >= 12.68:1, got ${rideLinkRatio.toFixed(2)}:1`
		);
	}
});
