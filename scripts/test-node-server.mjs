import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;

const entrypoint = resolve('build/index.js');
if (!existsSync(entrypoint)) {
	throw new Error(
		'Missing build/index.js. Run "DEPLOY_TARGET=node npm run build" before "npm run test:node-server".'
	);
}

/** @type {NodeJS.ProcessEnv} */
const serverEnv = {
	...process.env,
	NODE_ENV: 'production',
	HOST: '127.0.0.1',
	PORT: '0',
	ORIGIN: 'https://3fp.org',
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

const child = spawn(process.execPath, [entrypoint], {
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
				rejectUrl(new Error(`Server reported invalid listening port: ${match[1]}${formatLogs()}`));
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

try {
	const baseUrl = await waitForListeningUrl();
	const response = await fetch(`${baseUrl}/api/health`, {
		method: 'GET',
		headers: {
			accept: 'application/json',
			connection: 'close'
		},
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	const rawBody = await response.text();
	assert.equal(
		response.status,
		200,
		`Expected GET /api/health to return HTTP 200, received ${response.status}: ${rawBody}${formatLogs()}`
	);

	/** @type {unknown} */
	let payload;
	try {
		payload = JSON.parse(rawBody);
	} catch (error) {
		throw new Error(`GET /api/health returned invalid JSON: ${rawBody}${formatLogs()}`, {
			cause: error
		});
	}

	assert.ok(
		payload && typeof payload === 'object' && 'ok' in payload && payload.ok === true,
		`Expected GET /api/health JSON payload to contain "ok": true, received: ${rawBody}${formatLogs()}`
	);

	execFileSync(
		'bash',
		[
			resolve('ops/farin/verify-host-headers.sh'),
			'--connect-url',
			baseUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		],
		{
			stdio: 'inherit'
		}
	);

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

	console.log('Node production server answered GET /api/health with HTTP 200 and exited cleanly.');
} finally {
	process.off('SIGINT', forwardSignal);
	process.off('SIGTERM', forwardSignal);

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
