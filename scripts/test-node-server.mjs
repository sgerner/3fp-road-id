import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInStagedNodeRuntime } from './with-staged-node-runtime.mjs';

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const verifyHostHeadersScript = resolve(repoRoot, 'ops/farin/verify-host-headers.sh');
const verifyFarinIngressScript = resolve(repoRoot, 'ops/farin/verify-farin-ingress.sh');

await runInStagedNodeRuntime(async (stagedRoot) => {
	const entrypoint = join(stagedRoot, 'build/index.js');
	if (!existsSync(entrypoint)) {
		throw new Error(
			'Missing build/index.js. Run "DEPLOY_TARGET=node npm run build" before "npm run test:node-server".'
		);
	}

	/** @type {string[]} */
	const ipapiRequests = [];
	const mockIpapiServer = http.createServer((req, res) => {
		const path = req.url || '/';
		ipapiRequests.push(path);
		res.statusCode = 200;
		res.setHeader('content-type', 'application/json');
		if (path === '/203.0.113.84/json/') {
			res.end(JSON.stringify({ country_code: 'US', region_code: 'CO', region: 'Colorado' }));
			return;
		}
		if (path === '/198.51.100.249/json/') {
			res.end(JSON.stringify({ country_code: 'US', region_code: 'OR', region: 'Oregon' }));
			return;
		}
		res.end(JSON.stringify({ error: true, reason: 'Unexpected IP lookup in test-node-server' }));
	});

	await new Promise((resolveListen, rejectListen) => {
		mockIpapiServer.once('error', rejectListen);
		mockIpapiServer.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const mockIpapiAddress = mockIpapiServer.address();
	if (!mockIpapiAddress || typeof mockIpapiAddress === 'string') {
		throw new Error('Failed to bind local mock ipapi server.');
	}
	const mockIpapiBaseUrl = `http://127.0.0.1:${mockIpapiAddress.port}`;

	const mockSupabaseServer = http.createServer((req, res) => {
		req.resume();
		const url = req.url || '/';
		const accept = String(req.headers.accept || '');
		const isHead = req.method === 'HEAD';
		res.setHeader('content-type', 'application/json');
		if (url.startsWith('/auth/v1/')) {
			res.statusCode = 401;
			res.end(isHead ? undefined : JSON.stringify({ message: 'No session in test-node-server' }));
			return;
		}
		if (accept.includes('application/vnd.pgrst.object+json')) {
			res.statusCode = 406;
			res.end(
				isHead
					? undefined
					: JSON.stringify({
							code: 'PGRST116',
							details: 'The result contains 0 rows',
							hint: null,
							message: 'JSON object requested, multiple (or no) rows returned'
						})
			);
			return;
		}
		res.statusCode = 200;
		res.setHeader('content-range', '*/0');
		res.end(isHead ? undefined : '[]');
	});

	await new Promise((resolveListen, rejectListen) => {
		mockSupabaseServer.once('error', rejectListen);
		mockSupabaseServer.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const mockSupabaseAddress = mockSupabaseServer.address();
	if (!mockSupabaseAddress || typeof mockSupabaseAddress === 'string') {
		throw new Error('Failed to bind local mock Supabase server.');
	}
	const mockSupabaseBaseUrl = `http://127.0.0.1:${mockSupabaseAddress.port}`;

	/** @type {NodeJS.ProcessEnv} */
	const serverEnv = {
		...process.env,
		NODE_ENV: 'production',
		HOST: '127.0.0.1',
		PORT: '0',
		ORIGIN: 'https://3fp.org',
		ADDRESS_HEADER: 'x-forwarded-for',
		XFF_DEPTH: '2',
		IPAPI_BASE_URL: mockIpapiBaseUrl,
		SUPABASE_URL: process.env.SUPABASE_URL || mockSupabaseBaseUrl,
		PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co',
		PUBLIC_SUPABASE_ANON_KEY: process.env.PUBLIC_SUPABASE_ANON_KEY || 'ci-placeholder',
		PUBLIC_TURNSTILE_SITE_KEY: process.env.PUBLIC_TURNSTILE_SITE_KEY ?? '',
		PUBLIC_STRIPE_PUBLISHABLE_KEY: process.env.PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '',
		PUBLIC_GOOGLE_MAPS_API_KEY: process.env.PUBLIC_GOOGLE_MAPS_API_KEY ?? '',
		PUBLIC_URL_BASE: process.env.PUBLIC_URL_BASE || 'https://3fp.org'
	};
	delete serverEnv.SOCKET_PATH;
	delete serverEnv.LISTEN_PID;
	delete serverEnv.LISTEN_FDS;

	let stdoutLog = '';
	let stderrLog = '';

	function formatLogs() {
		const sections = [];
		if (stdoutLog.trim()) sections.push(`stdout:\n${stdoutLog.trim()}`);
		if (stderrLog.trim()) sections.push(`stderr:\n${stderrLog.trim()}`);
		return sections.length > 0 ? `\n${sections.join('\n')}` : '';
	}

	const child = spawn(process.execPath, ['build/index.js'], {
		cwd: stagedRoot,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: serverEnv
	});

	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		stdoutLog += chunk;
	});
	child.stderr.on('data', (chunk) => {
		stderrLog += chunk;
	});

	/** @param {NodeJS.Signals} signal */
	const forwardSignal = (signal) => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill(signal);
		}
	};
	process.on('SIGINT', forwardSignal);
	process.on('SIGTERM', forwardSignal);

	/** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} */
	const exitPromise = new Promise((resolveExit, rejectExit) => {
		child.once('error', rejectExit);
		child.once('exit', (code, signal) => {
			resolveExit({ code, signal });
		});
	});

	/**
	 * @returns {Promise<string>}
	 */
	function waitForListeningUrl() {
		return new Promise((resolveUrl, rejectUrl) => {
			const checkOutput = () => {
				const match = stdoutLog.match(/Listening on (http:\/\/127\.0\.0\.1:(\d+))/);
				if (!match) return;
				const port = Number.parseInt(match[2], 10);
				if (!Number.isInteger(port) || port <= 0) {
					cleanup();
					rejectUrl(
						new Error(`Server reported invalid listening port: ${match[1]}${formatLogs()}`)
					);
					return;
				}
				cleanup();
				resolveUrl(match[1]);
			};

			/** @param {Error} error */
			const onError = (error) => {
				cleanup();
				rejectUrl(
					new Error(`Failed to start node build/index.js: ${error.message}${formatLogs()}`, {
						cause: error
					})
				);
			};

			/**
			 * @param {number | null} code
			 * @param {NodeJS.Signals | null} signal
			 */
			const onExit = (code, signal) => {
				cleanup();
				rejectUrl(
					new Error(
						`node build/index.js exited before listening (code=${code}, signal=${signal}).${formatLogs()}`
					)
				);
			};

			const timer = setTimeout(() => {
				cleanup();
				rejectUrl(
					new Error(
						`Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for node build/index.js to listen.${formatLogs()}`
					)
				);
			}, STARTUP_TIMEOUT_MS);

			const cleanup = () => {
				clearTimeout(timer);
				child.stdout.off('data', checkOutput);
				child.off('error', onError);
				child.off('exit', onExit);
			};

			child.stdout.on('data', checkOutput);
			child.once('error', onError);
			child.once('exit', onExit);
			checkOutput();
		});
	}

	/**
	 * Perform a raw HTTP GET so duplicate header lines (e.g. `permissions-policy`)
	 * can be counted directly in `res.rawHeaders`.
	 *
	 * @param {string} urlString
	 * @param {Record<string, string>} [headers]
	 * @returns {Promise<{ statusCode: number, rawHeaders: string[], headers: http.IncomingHttpHeaders, body: string }>}
	 */
	function rawHttpGet(urlString, headers = {}) {
		return new Promise((resolveRequest, rejectRequest) => {
			const target = new URL(urlString);
			const req = http.request(
				target,
				{
					method: 'GET',
					headers: {
						connection: 'close',
						...headers
					},
					timeout: HEALTH_TIMEOUT_MS
				},
				(res) => {
					let body = '';
					res.setEncoding('utf8');
					res.on('data', (chunk) => {
						body += chunk;
					});
					res.on('end', () => {
						resolveRequest({
							statusCode: res.statusCode ?? 0,
							rawHeaders: res.rawHeaders,
							headers: res.headers,
							body
						});
					});
				}
			);
			req.once('timeout', () => {
				req.destroy(new Error(`Timed out requesting ${urlString}`));
			});
			req.once('error', rejectRequest);
			req.end();
		});
	}

	/**
	 * @param {string[]} rawHeaders
	 * @param {string} targetName
	 * @returns {number}
	 */
	function countRawHeader(rawHeaders, targetName) {
		const needle = targetName.toLowerCase();
		let count = 0;
		for (let index = 0; index < rawHeaders.length; index += 2) {
			if (rawHeaders[index]?.toLowerCase() === needle) {
				count += 1;
			}
		}
		return count;
	}

	try {
		const baseUrl = await waitForListeningUrl();

		// 1. Loopback health probe with zero forwarded headers (matches deploy-release.sh local probe)
		const loopbackHealth = await rawHttpGet(`${baseUrl}/api/health`, {
			accept: 'application/json'
		});
		assert.equal(
			loopbackHealth.statusCode,
			200,
			`Expected loopback GET /api/health to return HTTP 200, received ${loopbackHealth.statusCode}: ${loopbackHealth.body}${formatLogs()}`
		);

		/** @type {unknown} */
		let payload;
		try {
			payload = JSON.parse(loopbackHealth.body);
		} catch (error) {
			throw new Error(
				`GET /api/health returned invalid JSON: ${loopbackHealth.body}${formatLogs()}`,
				{ cause: error }
			);
		}

		assert.ok(
			payload && typeof payload === 'object' && 'ok' in payload && payload.ok === true,
			`Expected GET /api/health JSON payload to contain "ok": true, received: ${loopbackHealth.body}${formatLogs()}`
		);
		assert.equal(loopbackHealth.headers['cache-control'], 'no-store');
		assert.equal(
			countRawHeader(loopbackHealth.rawHeaders, 'permissions-policy'),
			1,
			`Expected exactly 1 permissions-policy header on /api/health, got rawHeaders=${JSON.stringify(loopbackHealth.rawHeaders)}`
		);
		assert.equal(loopbackHealth.headers['x-content-type-options'], 'nosniff');
		assert.equal(loopbackHealth.headers['referrer-policy'], 'strict-origin-when-cross-origin');
		assert.equal(loopbackHealth.headers['x-frame-options'], 'SAMEORIGIN');
		assert.match(
			String(loopbackHealth.headers['content-security-policy'] || ''),
			/frame-ancestors 'self'/
		);

		// 2. Two-hop proxied health probe & dual-host security/framing header ownership (3fp.org & www.3fp.org, #170/#190)
		for (const host of ['3fp.org', 'www.3fp.org']) {
			const proxiedHealth = await rawHttpGet(`${baseUrl}/api/health`, {
				host,
				accept: 'application/json',
				'x-forwarded-for': '203.0.113.10, 172.70.42.10',
				'x-real-ip': '203.0.113.10',
				'cf-connecting-ip': '203.0.113.10'
			});
			assert.equal(proxiedHealth.statusCode, 200);
			assert.equal(countRawHeader(proxiedHealth.rawHeaders, 'permissions-policy'), 1);
			assert.equal(proxiedHealth.headers['x-frame-options'], 'SAMEORIGIN');
			assert.match(
				String(proxiedHealth.headers['content-security-policy'] || ''),
				/frame-ancestors 'self'/
			);

			// /ride/widget/frame must remain embeddable without x-frame-options or frame-ancestors 'self' on both hosts.
			const widgetFrameRes = await rawHttpGet(`${baseUrl}/ride/widget/frame`, { host });
			assert.equal(widgetFrameRes.headers['x-frame-options'], undefined);
			assert.equal(
				String(widgetFrameRes.headers['content-security-policy'] || '').includes(
					"frame-ancestors 'self'"
				),
				false
			);
			assert.equal(countRawHeader(widgetFrameRes.rawHeaders, 'permissions-policy'), 1);

			// SSR HTML on / and /learn/safe-passing-laws must wrap the mount div in Cloudflare email_off markers
			// and keep mailto:hi@3fp.org intact without Cloudflare obfuscation markers.
			for (const htmlPath of ['/', '/learn/safe-passing-laws']) {
				const ssrHtmlRes = await rawHttpGet(`${baseUrl}${htmlPath}`, {
					host,
					accept: 'text/html'
				});
				assert.equal(
					ssrHtmlRes.statusCode,
					200,
					`Expected HTTP 200 for ${host}${htmlPath}, got ${ssrHtmlRes.statusCode}`
				);
				const openMarkerIdx = ssrHtmlRes.body.indexOf('<!--email_off-->');
				const mountDivIdx = ssrHtmlRes.body.indexOf('<div style="display: contents"');
				const closeMarkerIdx = ssrHtmlRes.body.indexOf('<!--/email_off-->');
				assert.ok(
					openMarkerIdx !== -1 && mountDivIdx > openMarkerIdx && closeMarkerIdx > mountDivIdx,
					`Expected <!--email_off--> to wrap <div style="display: contents"> on ${host}${htmlPath}`
				);
				assert.ok(
					ssrHtmlRes.body.includes('mailto:hi@3fp.org'),
					`Expected intact mailto:hi@3fp.org link on ${host}${htmlPath}`
				);
				assert.equal(
					ssrHtmlRes.body.includes('/cdn-cgi/l/email-protection'),
					false,
					`Expected zero /cdn-cgi/l/email-protection paths on ${host}${htmlPath}`
				);
				assert.equal(
					ssrHtmlRes.body.includes('__cf_email__'),
					false,
					`Expected zero __cf_email__ spans on ${host}${htmlPath}`
				);
			}
		}

		// 4. Region checks across loopback, US Cloudflare edge headers, non-US short-circuit, trusted fallback, and direct-to-Caddy spoofed headers
		const loopbackRegionRes = await fetch(`${baseUrl}/api/location/region`, {
			headers: { accept: 'application/json', connection: 'close' },
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		});
		assert.equal(loopbackRegionRes.status, 200);
		assert.deepEqual(await loopbackRegionRes.json(), { stateCode: null, source: null });
		assert.deepEqual(ipapiRequests, []);

		const usEdgeRegionRes = await fetch(`${baseUrl}/api/location/region`, {
			headers: {
				accept: 'application/json',
				connection: 'close',
				'x-forwarded-for': '203.0.113.11, 172.70.42.10',
				'x-real-ip': '203.0.113.11',
				'cf-ipcountry': 'US',
				'cf-region-code': 'AZ'
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		});
		assert.equal(usEdgeRegionRes.status, 200);
		assert.deepEqual(await usEdgeRegionRes.json(), {
			stateCode: 'AZ',
			source: 'request_header'
		});
		assert.deepEqual(ipapiRequests, []);

		const nonUsEdgeRegionRes = await fetch(`${baseUrl}/api/location/region`, {
			headers: {
				accept: 'application/json',
				connection: 'close',
				'x-forwarded-for': '203.0.113.12, 172.70.42.10',
				'x-real-ip': '203.0.113.12',
				'cf-ipcountry': 'CA',
				'cf-region-code': 'ON'
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		});
		assert.equal(nonUsEdgeRegionRes.status, 200);
		assert.deepEqual(await nonUsEdgeRegionRes.json(), { stateCode: null, source: null });
		assert.deepEqual(ipapiRequests, []);

		// Trusted Cloudflare US visitor without CF-Region-Code queries ipapi once for verified visitor IP and caches
		for (let call = 0; call < 2; call += 1) {
			const trustedIpLookupRes = await fetch(`${baseUrl}/api/location/region`, {
				headers: {
					accept: 'application/json',
					connection: 'close',
					'x-forwarded-for': '203.0.113.84, 172.70.42.10',
					'x-real-ip': '203.0.113.84',
					'cf-ipcountry': 'US'
				},
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
			});
			assert.equal(trustedIpLookupRes.status, 200);
			assert.deepEqual(await trustedIpLookupRes.json(), {
				stateCode: 'CO',
				source: 'ip_lookup'
			});
		}
		assert.deepEqual(ipapiRequests, ['/203.0.113.84/json/']);

		// Public direct-to-Caddy caller bypassing Cloudflare: spoofed CF headers, spoofed X-Real-IP, and spoofed leftmost XFF (203.0.113.13)
		// are rejected (0 lookups for 203.0.113.13), while verified direct peer (198.51.100.249) is looked up once and cached
		for (let call = 0; call < 2; call += 1) {
			const spoofedDirectBypassRegionRes = await fetch(`${baseUrl}/api/location/region`, {
				headers: {
					accept: 'application/json',
					connection: 'close',
					'x-forwarded-for': '203.0.113.13, 198.51.100.249',
					'x-real-ip': call === 0 ? '203.0.113.13' : '198.51.100.249',
					'cf-connecting-ip': '203.0.113.13',
					'cf-ipcountry': 'CA',
					'cf-region-code': 'NY'
				},
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
			});
			assert.equal(spoofedDirectBypassRegionRes.status, 200);
			assert.deepEqual(await spoofedDirectBypassRegionRes.json(), {
				stateCode: 'OR',
				source: 'ip_lookup'
			});
		}
		assert.deepEqual(ipapiRequests, ['/203.0.113.84/json/', '/198.51.100.249/json/']);

		// 5. Rate-limit & proxy hop validation on live adapter-node server (ADDRESS_HEADER=x-forwarded-for, XFF_DEPTH=2)
		const postInvalidCreateIntent = (headers) =>
			fetch(`${baseUrl}/api/donations/create-payment-intent`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					connection: 'close',
					...headers
				},
				body: '[]',
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
			});

		// 5a. 13 distinct visitors behind Cloudflare -> Caddy pass the 12-request limit independently
		for (let visitorIndex = 1; visitorIndex <= 13; visitorIndex += 1) {
			const visitorIp = `203.0.113.${visitorIndex}`;
			const res = await postInvalidCreateIntent({
				'x-forwarded-for': `${visitorIp}, 172.70.42.10`,
				'x-real-ip': visitorIp
			});
			assert.equal(
				res.status,
				400,
				`Expected visitor ${visitorIp} not to share proxy rate-limit bucket, got ${res.status}`
			);
		}

		// Exhaust 203.0.113.1 up to 12 requests, then verify 13th returns 429 even with spoofed leftmost XFF,
		// while distinct visitor 203.0.113.2 remains unaffected (400).
		for (let attempt = 2; attempt <= 12; attempt += 1) {
			const res = await postInvalidCreateIntent({
				'x-forwarded-for': '203.0.113.1, 172.70.42.10',
				'x-real-ip': '203.0.113.1'
			});
			assert.equal(res.status, 400);
		}
		const exhaustedProxiedRes = await postInvalidCreateIntent({
			'x-forwarded-for': '198.51.100.77, 203.0.113.1, 172.70.42.10',
			'x-real-ip': '203.0.113.1'
		});
		assert.equal(exhaustedProxiedRes.status, 429);
		const unaffectedSecondVisitorRes = await postInvalidCreateIntent({
			'x-forwarded-for': '203.0.113.2, 172.70.42.10',
			'x-real-ip': '203.0.113.2'
		});
		assert.equal(unaffectedSecondVisitorRes.status, 400);

		// 5b. Direct-to-Caddy caller bypassing Cloudflare with rotating spoofed X-Forwarded-For, X-Real-IP, and CF-Connecting-IP is pinned to its Caddy peer IP
		for (let attempt = 1; attempt <= 12; attempt += 1) {
			const res = await postInvalidCreateIntent({
				'x-forwarded-for': `192.0.2.${attempt}, 198.51.100.250`,
				'x-real-ip': `192.0.2.${attempt}`,
				'cf-connecting-ip': `192.0.2.${attempt}`
			});
			assert.equal(res.status, 400);
		}
		const blockedDirectBypassRes = await postInvalidCreateIntent({
			'x-forwarded-for': '192.0.2.99, 198.51.100.250',
			'x-real-ip': '192.0.2.99',
			'cf-connecting-ip': '192.0.2.99'
		});
		assert.equal(
			blockedDirectBypassRes.status,
			429,
			'Expected direct-to-Caddy caller bypassing Cloudflare not to evade rate limit via spoofed X-Forwarded-For or X-Real-IP'
		);
		const distinctDirectBypassRes = await postInvalidCreateIntent({
			'x-forwarded-for': '192.0.2.99, 198.51.100.253',
			'x-real-ip': '198.51.100.253'
		});
		assert.equal(distinctDirectBypassRes.status, 400);

		// 5c. Single-hop direct-to-Caddy caller (1 X-Forwarded-For entry when XFF_DEPTH=2) resolves its own peer IP cleanly
		for (let attempt = 1; attempt <= 12; attempt += 1) {
			const res = await postInvalidCreateIntent({
				'x-forwarded-for': '198.51.100.251'
			});
			assert.equal(res.status, 400);
		}
		const blockedSingleHopRes = await postInvalidCreateIntent({
			'x-forwarded-for': '198.51.100.251'
		});
		assert.equal(blockedSingleHopRes.status, 429);
		const distinctSingleHopRes = await postInvalidCreateIntent({
			'x-forwarded-for': '198.51.100.252'
		});
		assert.equal(distinctSingleHopRes.status, 400);

		const archivePdfRes = await fetch(
			`${baseUrl}/api/learn/archive/nycc.ride_.leader.training.manual.final_.jul12_3.pdf`,
			{ headers: { host: '3fp.org' } }
		);
		assert.equal(
			archivePdfRes.status,
			200,
			`Expected /api/learn/archive PDF to return HTTP 200, got ${archivePdfRes.status}${formatLogs()}`
		);
		assert.equal(archivePdfRes.headers.get('content-type'), 'application/pdf');
		assert.equal(archivePdfRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
		const archivePdfBytes = Buffer.from(await archivePdfRes.arrayBuffer());
		assert.equal(archivePdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');

		const archiveDisallowedRes = await fetch(`${baseUrl}/api/learn/archive/index.md`, {
			headers: { host: '3fp.org' }
		});
		assert.ok(
			archiveDisallowedRes.status === 400 || archiveDisallowedRes.status === 404,
			`Expected disallowed archive extension to return 400 or 404, got ${archiveDisallowedRes.status}`
		);

		await new Promise((resolveVerify, rejectVerify) => {
			const verifyChild = spawn(
				'bash',
				[verifyHostHeadersScript, '--connect-url', baseUrl, '--hosts', '3fp.org,www.3fp.org'],
				{
					cwd: repoRoot,
					stdio: 'inherit'
				}
			);
			verifyChild.once('error', rejectVerify);
			verifyChild.once('exit', (code, signal) => {
				if (code === 0) {
					resolveVerify(undefined);
					return;
				}
				rejectVerify(
					new Error(
						`verify-host-headers.sh exited with code=${code}, signal=${signal}${formatLogs()}`
					)
				);
			});
		});

		await new Promise((resolveIngressVerify, rejectIngressVerify) => {
			const ingressVerifyChild = spawn(
				'bash',
				[
					verifyFarinIngressScript,
					'--connect-url',
					baseUrl,
					'--hosts',
					'3fp.org,www.3fp.org',
					'--skip-header-matrix',
					'--verify-rate-limit'
				],
				{
					cwd: repoRoot,
					stdio: 'inherit'
				}
			);
			ingressVerifyChild.once('error', rejectIngressVerify);
			ingressVerifyChild.once('exit', (code, signal) => {
				if (code === 0) {
					resolveIngressVerify(undefined);
					return;
				}
				rejectIngressVerify(
					new Error(
						`verify-farin-ingress.sh exited with code=${code}, signal=${signal}${formatLogs()}`
					)
				);
			});
		});

		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
		}

		/** @type {NodeJS.Timeout | undefined} */
		let shutdownTimer;
		const exitResult = await Promise.race([
			exitPromise,
			new Promise((_, rejectTimeout) => {
				shutdownTimer = setTimeout(() => {
					rejectTimeout(
						new Error(
							`Timed out after ${SHUTDOWN_TIMEOUT_MS}ms waiting for node build/index.js to exit after SIGTERM.${formatLogs()}`
						)
					);
				}, SHUTDOWN_TIMEOUT_MS);
			})
		]).finally(() => {
			if (shutdownTimer) clearTimeout(shutdownTimer);
		});

		const exitedCleanly =
			(exitResult.code === 0 && exitResult.signal === null) ||
			(exitResult.code === null && exitResult.signal === 'SIGTERM');
		assert.ok(
			exitedCleanly,
			`node build/index.js exited unexpectedly after SIGTERM (code=${exitResult.code}, signal=${exitResult.signal}).${formatLogs()}`
		);

		console.log(
			'Node production server answered GET /api/health with HTTP 200 and exited cleanly.'
		);
	} finally {
		process.off('SIGINT', forwardSignal);
		process.off('SIGTERM', forwardSignal);
		mockIpapiServer.closeAllConnections?.();
		await new Promise((resolveClose) => mockIpapiServer.close(() => resolveClose(undefined)));
		mockSupabaseServer.closeAllConnections?.();
		await new Promise((resolveClose) => mockSupabaseServer.close(() => resolveClose(undefined)));

		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			/** @type {NodeJS.Timeout | undefined} */
			let killTimer;
			await Promise.race([
				exitPromise.catch(() => undefined),
				new Promise((resolveKill) => {
					killTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							child.kill('SIGKILL');
						}
						resolveKill(undefined);
					}, KILL_GRACE_MS);
				})
			]).finally(() => {
				if (killTimer) clearTimeout(killTimer);
			});
		}
	}
});
