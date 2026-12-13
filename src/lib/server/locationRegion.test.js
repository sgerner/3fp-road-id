import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { forwardedAddress } from '@sveltejs/adapter-server/runtime';
import { GET as getLocationRegion } from '../../routes/api/location/region/+server.js';
import { withoutCiEventEnv } from './testSupport/ciEventEnv.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const verifyFarinIngressScript = join(repoRoot, 'ops/farin/verify-farin-ingress.sh');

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
					'x-real-ip': '203.0.113.1',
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

test('verify-farin-ingress.sh validates container env, dual-host edge attribution, direct-origin spoof rejection, and rate-limit pinning', async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), 'verify-farin-ingress-test-'));
	const binDir = join(tempRoot, 'bin');
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, 'docker'),
		`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "\${1:-}" == 'inspect' ]]; then
	if [[ "\${MOCK_MISSING_XFF_DEPTH:-0}" == '1' ]]; then
		printf 'ADDRESS_HEADER=x-forwarded-for\\n'
	else
		printf 'ADDRESS_HEADER=x-forwarded-for\\nXFF_DEPTH=2\\n'
	fi
	exit 0
fi
if [[ "\${1:-}" == 'exec' ]]; then
	exit 0
fi
exit 1
`,
		{ mode: 0o755 }
	);

	let denyOrigin = false;
	let acceptDirectSpoof = false;
	let acceptEdgeSpoof = false;
	let rejectAllCfConnectingIp = false;
	let connectUrlMode = false;
	let edgeAntiSpoofFailureMode = 'none';
	let htmlObfuscationMode = 'none';
	let sawDirectRegionCfConnectingIp = false;
	let sawDirectRateLimitCfConnectingIp = false;
	let createIntentCount = 0;
	const server = http.createServer((req, res) => {
		req.resume();
		const xff = String(req.headers['x-forwarded-for'] || '');
		const hasCfConnectingIp = req.headers['cf-connecting-ip'] !== undefined;
		if (
			denyOrigin &&
			xff.includes('172.70.42.10') &&
			(req.url === '/api/health' ? !hasCfConnectingIp : hasCfConnectingIp)
		) {
			res.statusCode = 403;
			res.end();
			return;
		}
		res.setHeader('permissions-policy', 'camera=(), geolocation=(), microphone=()');
		res.setHeader('cache-control', 'no-store');
		res.setHeader('content-type', 'application/json');
		if (req.url === '/' || req.url === '/learn/safe-passing-laws') {
			res.setHeader('content-type', 'text/html; charset=utf-8');
			if (htmlObfuscationMode === 'http-500' && req.url === '/learn/safe-passing-laws') {
				res.statusCode = 500;
				res.end('<html><body>Internal Server Error</body></html>');
				return;
			}
			res.statusCode = 200;
			if (htmlObfuscationMode === 'cf-link' && req.url === '/') {
				res.end(
					'<!doctype html><html><body><a href="/cdn-cgi/l/email-protection#deadbeef">Email</a></body></html>'
				);
				return;
			}
			if (htmlObfuscationMode === 'cf-span' && req.url === '/learn/safe-passing-laws') {
				res.end(
					'<!doctype html><html><body><span class="__cf_email__" data-cfemail="deadbeef">[email&#160;protected]</span></body></html>'
				);
				return;
			}
			res.end(
				'<!doctype html><html><body><!--email_off--><div style="display: contents"><a href="mailto:hi@3fp.org">hi@3fp.org</a></div><!--/email_off--></body></html>'
			);
			return;
		}
		if (req.url === '/api/health') {
			const isDirectHealth = !rejectAllCfConnectingIp && xff.includes('172.70.42.10');
			if (!isDirectHealth && hasCfConnectingIp) {
				res.statusCode = 403;
				res.setHeader('content-type', 'text/plain; charset=UTF-8');
				res.end('error code: 1000');
				return;
			}
			res.statusCode = 200;
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		if (req.url === '/api/location/region') {
			if (connectUrlMode) {
				res.statusCode = 200;
				if (!xff) {
					res.end(JSON.stringify({ stateCode: null, source: null }));
					return;
				}
				if (xff.includes('198.51.100.249')) {
					res.end(JSON.stringify({ stateCode: 'OR', source: 'ip_lookup' }));
					return;
				}
				res.end(JSON.stringify({ stateCode: 'AZ', source: 'request_header' }));
				return;
			}
			const isDirectProbe =
				!rejectAllCfConnectingIp && xff.includes('172.70.42.10') && xff.includes('203.0.113.13');
			const isEdgeAntiSpoofProbe = !isDirectProbe && xff.includes('198.51.100.13');
			if (!isDirectProbe && hasCfConnectingIp) {
				res.statusCode = 403;
				res.setHeader('content-type', 'text/plain; charset=UTF-8');
				res.end('error code: 1000');
				return;
			}
			if (isDirectProbe && hasCfConnectingIp) {
				sawDirectRegionCfConnectingIp = true;
			}
			if (isEdgeAntiSpoofProbe && edgeAntiSpoofFailureMode === 'http-403') {
				res.statusCode = 403;
				res.setHeader('content-type', 'text/plain; charset=UTF-8');
				res.end('error code: 1000');
				return;
			}
			if (isEdgeAntiSpoofProbe && edgeAntiSpoofFailureMode === 'invalid-json') {
				res.statusCode = 200;
				res.end('not-valid-json');
				return;
			}
			res.statusCode = 200;
			if (isDirectProbe && acceptDirectSpoof) {
				res.end(JSON.stringify({ stateCode: 'ZZ', source: 'request_header' }));
				return;
			}
			if (isDirectProbe) {
				res.end(JSON.stringify({ stateCode: 'OR', source: 'ip_lookup' }));
				return;
			}
			if (isEdgeAntiSpoofProbe && acceptEdgeSpoof) {
				res.end(JSON.stringify({ stateCode: 'ZZ', source: 'request_header' }));
				return;
			}
			res.end(JSON.stringify({ stateCode: 'AZ', source: 'request_header' }));
			return;
		}
		if (req.method === 'POST' && req.url === '/api/donations/create-payment-intent') {
			if (rejectAllCfConnectingIp && hasCfConnectingIp) {
				res.statusCode = 403;
				res.setHeader('content-type', 'text/plain; charset=UTF-8');
				res.end('error code: 1000');
				return;
			}
			if (!rejectAllCfConnectingIp && hasCfConnectingIp) {
				sawDirectRateLimitCfConnectingIp = true;
			}
			createIntentCount += 1;
			if (createIntentCount > 12) {
				res.statusCode = 429;
				res.setHeader('retry-after', '600');
				res.end(JSON.stringify({ error: 'Too many requests.' }));
				return;
			}
			res.statusCode = 400;
			res.end(JSON.stringify({ error: 'Invalid request payload.' }));
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ error: 'Not found' }));
	});

	await new Promise((resolveListen, rejectListen) => {
		server.once('error', rejectListen);
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});

	/**
	 * @param {string[]} args
	 * @param {Record<string, string>} [extraEnv]
	 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
	 */
	const runIngressScript = (args, extraEnv = {}) =>
		new Promise((resolveRun, rejectRun) => {
			const child = spawn('bash', [verifyFarinIngressScript, ...args], {
				env: {
					...withoutCiEventEnv(),
					PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
					...extraEnv
				},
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
			child.once('error', rejectRun);
			child.once('exit', (code) => resolveRun({ code, stdout, stderr }));
		});

	try {
		const addr = server.address();
		assert.ok(addr && typeof addr === 'object');
		const port = addr.port;
		const localTarget = `http://127.0.0.1:${port}`;

		// Simulated public Cloudflare edge rejects CF-Connecting-IP with HTTP 403 (Error 1000)
		const cfBlockedRes = await fetch(`${localTarget}/api/location/region`, {
			headers: {
				accept: 'application/json',
				'cf-connecting-ip': '198.51.100.13',
				'cf-ipcountry': 'US',
				'cf-region-code': 'ZZ'
			}
		});
		assert.equal(cfBlockedRes.status, 403);
		assert.equal(await cfBlockedRes.text(), 'error code: 1000');

		const passRun = await runIngressScript([
			localTarget,
			'--origin-ip',
			'127.0.0.1',
			'--check-container',
			'3fp-web',
			'--verify-rate-limit',
			'--skip-header-matrix'
		]);
		assert.equal(passRun.code, 0, passRun.stderr);
		assert.match(passRun.stdout, /\[PASS\] container-probe/);
		assert.match(passRun.stdout, /\[PASS\] edge-email-html\s+[^\n]*\/learn\/safe-passing-laws/);
		assert.match(passRun.stdout, /\[PASS\] edge-region/);
		assert.match(passRun.stdout, /\[PASS\] edge-anti-spoof/);
		assert.match(passRun.stdout, /\[PASS\] direct-bypass/);
		assert.match(passRun.stdout, /\[PASS\] rate-limit/);
		assert.equal(sawDirectRegionCfConnectingIp, true);
		assert.equal(sawDirectRateLimitCfConnectingIp, true);

		const externalArgs = [
			localTarget,
			'--origin-ip',
			'127.0.0.1',
			'--expect-origin-denied',
			'--skip-header-matrix'
		];
		const exposed = await runIngressScript(externalArgs);
		assert.equal(exposed.code, 1);
		assert.match(exposed.stderr, /expected HTTP 403, got 200/);
		denyOrigin = true;
		const denied = await runIngressScript(externalArgs);
		assert.equal(denied.code, 0, denied.stderr);
		assert.equal(denied.stdout.match(/direct-denied/g)?.length, 2);
		denyOrigin = false;

		// Edge-only --verify-rate-limit (without --origin-ip) omits CF-Connecting-IP so Cloudflare does not return 403
		rejectAllCfConnectingIp = true;
		createIntentCount = 0;
		const edgeRateLimitRun = await runIngressScript([
			localTarget,
			'--verify-rate-limit',
			'--skip-header-matrix'
		]);
		assert.equal(edgeRateLimitRun.code, 0, edgeRateLimitRun.stderr);
		assert.match(edgeRateLimitRun.stdout, /\[PASS\] edge-anti-spoof/);
		assert.match(edgeRateLimitRun.stdout, /\[PASS\] rate-limit/);
		rejectAllCfConnectingIp = false;

		// Non-200 HTTP and invalid JSON on edge anti-spoof probe report distinctly from CF-Region-Code=ZZ spoofing
		edgeAntiSpoofFailureMode = 'http-403';
		const edge403Run = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(edge403Run.code, 1);
		assert.match(edge403Run.stderr, /edge anti-spoof probe expected HTTP 200, got status=403/);
		assert.doesNotMatch(edge403Run.stderr, /accepted spoofed CF-Region-Code=ZZ/);

		edgeAntiSpoofFailureMode = 'invalid-json';
		const edgeInvalidJsonRun = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(edgeInvalidJsonRun.code, 1);
		assert.match(edgeInvalidJsonRun.stderr, /edge anti-spoof probe returned invalid JSON/);
		assert.doesNotMatch(edgeInvalidJsonRun.stderr, /accepted spoofed CF-Region-Code=ZZ/);
		edgeAntiSpoofFailureMode = 'none';

		acceptEdgeSpoof = true;
		const edgeSpoofAcceptedRun = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(edgeSpoofAcceptedRun.code, 1);
		assert.match(edgeSpoofAcceptedRun.stderr, /edge path accepted spoofed CF-Region-Code=ZZ/);
		acceptEdgeSpoof = false;

		// HTML email-link integrity check fails on /cdn-cgi/l/email-protection, __cf_email__, or non-200
		htmlObfuscationMode = 'cf-link';
		const cfLinkRun = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(cfLinkRun.code, 1);
		assert.match(
			cfLinkRun.stderr,
			/HTML response contains Cloudflare \/cdn-cgi\/l\/email-protection obfuscation/
		);

		htmlObfuscationMode = 'cf-span';
		const cfSpanRun = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(cfSpanRun.code, 1);
		assert.match(cfSpanRun.stderr, /HTML response contains Cloudflare __cf_email__ obfuscation/);

		htmlObfuscationMode = 'http-500';
		const html500Run = await runIngressScript([localTarget, '--skip-header-matrix']);
		assert.equal(html500Run.code, 1);
		assert.match(html500Run.stderr, /expected HTTP 200 for HTML email integrity check, got 500/);
		htmlObfuscationMode = 'none';

		// --connect-url combined with --check-container verifies both container env/loopback and direct ingress
		acceptDirectSpoof = false;
		connectUrlMode = true;
		const connectWithContainerPass = await runIngressScript([
			'--connect-url',
			localTarget,
			'--hosts',
			'3fp.org',
			'--forwarded-proto',
			'https',
			'--check-container',
			'3fp-web',
			'--skip-header-matrix'
		]);
		assert.equal(
			connectWithContainerPass.code,
			0,
			`Expected --connect-url + --check-container to pass, stderr: ${connectWithContainerPass.stderr}`
		);
		assert.match(connectWithContainerPass.stdout, /\[PASS\] container-probe\s+container=3fp-web/);
		assert.match(connectWithContainerPass.stdout, /\[PASS\] direct-bypass/);

		const connectWithContainerFail = await runIngressScript(
			[
				'--connect-url',
				localTarget,
				'--hosts',
				'3fp.org',
				'--forwarded-proto',
				'https',
				'--check-container',
				'3fp-web',
				'--skip-header-matrix'
			],
			{ MOCK_MISSING_XFF_DEPTH: '1' }
		);
		assert.equal(connectWithContainerFail.code, 1);
		assert.match(connectWithContainerFail.stderr, /missing XFF_DEPTH=2/);
		connectUrlMode = false;

		// Regression detection when direct origin accepts spoofed headers or container misses XFF_DEPTH=2
		acceptDirectSpoof = true;
		const failRun = await runIngressScript(
			[
				localTarget,
				'--origin-ip',
				'127.0.0.1',
				'--check-container',
				'3fp-web',
				'--skip-header-matrix'
			],
			{ MOCK_MISSING_XFF_DEPTH: '1' }
		);
		assert.equal(failRun.code, 1);
		assert.match(failRun.stderr, /missing XFF_DEPTH=2/);
		assert.match(failRun.stderr, /direct origin bypass trusted spoofed headers/);
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
