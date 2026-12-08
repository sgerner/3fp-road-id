import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

let mockedPrivateTurnstileEnabled = '';
let mockedPrivateTurnstileSecretKey = '';

const mockPrivateEnvUrl = 'data:text/javascript,export {}';
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return {
				url: mockPrivateEnvUrl,
				shortCircuit: true
			};
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === mockPrivateEnvUrl) {
			return {
				format: 'module',
				source: `
					export function __get() {}
					export let TURNSTILE_ENABLED = '';
					export let TURNSTILE_SECRET_KEY = '';
					export function __setTurnstileMock(next) {
						TURNSTILE_ENABLED = next.TURNSTILE_ENABLED ?? '';
						TURNSTILE_SECRET_KEY = next.TURNSTILE_SECRET_KEY ?? '';
					}
				`,
				shortCircuit: true
			};
		}
		return nextLoad(url, context);
	}
});

const privateEnvMock = /** @type {any} */ (await import('$app/env/private'));
const { getTurnstileSecretKey, isTurnstileEnabled, verifyTurnstileToken } =
	await import('./turnstile.js');

/**
 * @param {{ TURNSTILE_ENABLED?: string; TURNSTILE_SECRET_KEY?: string }} next
 */
function setMockPrivateEnv(next) {
	mockedPrivateTurnstileEnabled = next.TURNSTILE_ENABLED ?? '';
	mockedPrivateTurnstileSecretKey = next.TURNSTILE_SECRET_KEY ?? '';
	privateEnvMock.__setTurnstileMock({
		TURNSTILE_ENABLED: mockedPrivateTurnstileEnabled,
		TURNSTILE_SECRET_KEY: mockedPrivateTurnstileSecretKey
	});
}

test('turnstile helper reads privateEnv per request with process.env fallback', async () => {
	const savedEnabled = process.env.TURNSTILE_ENABLED;
	const savedSecret = process.env.TURNSTILE_SECRET_KEY;
	try {
		setMockPrivateEnv({ TURNSTILE_ENABLED: '', TURNSTILE_SECRET_KEY: '' });
		delete process.env.TURNSTILE_ENABLED;
		delete process.env.TURNSTILE_SECRET_KEY;

		// Defaults to enabled (fail-closed) when unset.
		assert.equal(isTurnstileEnabled(), true);
		assert.equal(getTurnstileSecretKey(), '');

		// Falls back to process.env dynamically per request.
		process.env.TURNSTILE_ENABLED = 'false';
		process.env.TURNSTILE_SECRET_KEY = 'process-env-turnstile-secret';
		assert.equal(isTurnstileEnabled(), false);
		assert.equal(getTurnstileSecretKey(), 'process-env-turnstile-secret');

		// privateEnv takes precedence over process.env when populated.
		setMockPrivateEnv({
			TURNSTILE_ENABLED: 'true',
			TURNSTILE_SECRET_KEY: 'private-env-turnstile-secret'
		});
		assert.equal(isTurnstileEnabled(), true);
		assert.equal(getTurnstileSecretKey(), 'private-env-turnstile-secret');
	} finally {
		setMockPrivateEnv({ TURNSTILE_ENABLED: '', TURNSTILE_SECRET_KEY: '' });
		if (savedEnabled === undefined) delete process.env.TURNSTILE_ENABLED;
		else process.env.TURNSTILE_ENABLED = savedEnabled;
		if (savedSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
		else process.env.TURNSTILE_SECRET_KEY = savedSecret;
	}
});

test('verifyTurnstileToken preserves 503 fail-closed, dev bypass, 400 rejection, and 200 siteverify paths', async () => {
	const savedEnabled = process.env.TURNSTILE_ENABLED;
	const savedSecret = process.env.TURNSTILE_SECRET_KEY;
	try {
		setMockPrivateEnv({ TURNSTILE_ENABLED: '', TURNSTILE_SECRET_KEY: '' });
		delete process.env.TURNSTILE_ENABLED;
		delete process.env.TURNSTILE_SECRET_KEY;

		// Disabled skips verification completely.
		const disabledRes = await verifyTurnstileToken('', {
			env: { TURNSTILE_ENABLED: 'false', TURNSTILE_SECRET_KEY: '' }
		});
		assert.deepEqual(disabledRes, { ok: true, skipped: true });

		// Enabled without secret fails closed with HTTP 503 in production.
		const missingSecretProd = await verifyTurnstileToken('some-token', {
			allowDevBypass: false,
			env: { TURNSTILE_ENABLED: 'true', TURNSTILE_SECRET_KEY: '' }
		});
		assert.deepEqual(missingSecretProd, {
			ok: false,
			status: 503,
			error: 'Verification is temporarily unavailable.',
			reason: 'missing_secret'
		});

		// Enabled without secret bypasses when allowDevBypass is true.
		const missingSecretDev = await verifyTurnstileToken('', {
			allowDevBypass: true,
			env: { TURNSTILE_ENABLED: 'true', TURNSTILE_SECRET_KEY: '' }
		});
		assert.deepEqual(missingSecretDev, { ok: true, skipped: true });

		// Missing token returns HTTP 400 without calling fetch.
		let fetchCalls = 0;
		const missingTokenRes = await verifyTurnstileToken('', {
			env: { TURNSTILE_ENABLED: 'true', TURNSTILE_SECRET_KEY: 'runtime-secret' },
			fetch: async () => {
				fetchCalls += 1;
				return new Response(JSON.stringify({ success: true }), { status: 200 });
			}
		});
		assert.equal(fetchCalls, 0);
		assert.deepEqual(missingTokenRes, {
			ok: false,
			status: 400,
			error: 'Verification failed. Please try again.',
			reason: 'missing_token'
		});

		// Mocked siteverify rejection returns HTTP 400.
		/** @type {Array<{ url: string; secret: string; response: string }>} */
		const observedCalls = [];
		const mockFetch = async (/** @type {any} */ input, /** @type {any} */ init) => {
			const form = new URLSearchParams(String(init?.body ?? ''));
			const secret = form.get('secret') || '';
			const response = form.get('response') || '';
			observedCalls.push({ url: String(input), secret, response });
			return new Response(
				JSON.stringify(response === 'good-token' ? { success: true } : { success: false }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		const rejectedRes = await verifyTurnstileToken('bad-token', {
			env: { TURNSTILE_ENABLED: 'true', TURNSTILE_SECRET_KEY: 'runtime-secret' },
			fetch: mockFetch
		});
		assert.deepEqual(rejectedRes, {
			ok: false,
			status: 400,
			error: 'Verification failed. Please try again.',
			reason: 'rejected'
		});

		const acceptedRes = await verifyTurnstileToken('good-token', {
			env: { TURNSTILE_ENABLED: 'true', TURNSTILE_SECRET_KEY: 'runtime-secret' },
			fetch: mockFetch
		});
		assert.deepEqual(acceptedRes, { ok: true });
		assert.deepEqual(observedCalls, [
			{
				url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
				secret: 'runtime-secret',
				response: 'bad-token'
			},
			{
				url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
				secret: 'runtime-secret',
				response: 'good-token'
			}
		]);
	} finally {
		setMockPrivateEnv({ TURNSTILE_ENABLED: '', TURNSTILE_SECRET_KEY: '' });
		if (savedEnabled === undefined) delete process.env.TURNSTILE_ENABLED;
		else process.env.TURNSTILE_ENABLED = savedEnabled;
		if (savedSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
		else process.env.TURNSTILE_SECRET_KEY = savedSecret;
	}
});
