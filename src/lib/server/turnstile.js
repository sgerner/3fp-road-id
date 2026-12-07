import * as privateEnv from '$app/env/private';

const FALSEY_VALUES = new Set(['0', 'false', 'no', 'off']);
const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_VERIFY_TIMEOUT_MS = 5000;

/**
 * @param {'TURNSTILE_ENABLED' | 'TURNSTILE_SECRET_KEY'} key
 * @param {Record<string, string | undefined>} [envSource]
 * @returns {string}
 */
function readTurnstileEnv(key, envSource) {
	if (envSource && Object.prototype.hasOwnProperty.call(envSource, key)) {
		return typeof envSource[key] === 'string' ? envSource[key].trim() : '';
	}
	const fromPrivate =
		key === 'TURNSTILE_ENABLED' ? privateEnv.TURNSTILE_ENABLED : privateEnv.TURNSTILE_SECRET_KEY;
	if (typeof fromPrivate === 'string' && fromPrivate.trim().length > 0) {
		return fromPrivate.trim();
	}
	const fromProcess = typeof process !== 'undefined' ? process.env?.[key] : undefined;
	if (typeof fromProcess === 'string' && fromProcess.trim().length > 0) {
		return fromProcess.trim();
	}
	return '';
}

/**
 * @param {Record<string, string | undefined>} [envSource]
 * @returns {boolean}
 */
export function isTurnstileEnabled(envSource) {
	const raw = readTurnstileEnv('TURNSTILE_ENABLED', envSource);
	if (!raw) return true;

	return !FALSEY_VALUES.has(raw.toLowerCase());
}

/**
 * @param {Record<string, string | undefined>} [envSource]
 * @returns {string}
 */
export function getTurnstileSecretKey(envSource) {
	return readTurnstileEnv('TURNSTILE_SECRET_KEY', envSource);
}

/**
 * @param {unknown} token
 * @param {{
 *   allowDevBypass?: boolean;
 *   env?: Record<string, string | undefined>;
 *   fetch?: typeof fetch;
 * }} [options]
 * @returns {Promise<
 *   | { ok: true; skipped?: boolean }
 *   | {
 *       ok: false;
 *       status: 400 | 503;
 *       error: string;
 *       reason: 'missing_secret' | 'missing_token' | 'provider_error' | 'rejected';
 *     }
 * >}
 */
export async function verifyTurnstileToken(token, options = {}) {
	const { allowDevBypass = false, env, fetch: fetchImpl = globalThis.fetch } = options;

	if (!isTurnstileEnabled(env)) {
		return { ok: true, skipped: true };
	}

	const secret = getTurnstileSecretKey(env);
	if (!secret) {
		console.error('TURNSTILE_SECRET_KEY is not configured while Turnstile is enabled.');
		if (allowDevBypass) {
			return { ok: true, skipped: true };
		}
		return {
			ok: false,
			status: 503,
			error: 'Verification is temporarily unavailable.',
			reason: 'missing_secret'
		};
	}

	if (!token || typeof token !== 'string') {
		return {
			ok: false,
			status: 400,
			error: 'Verification failed. Please try again.',
			reason: 'missing_token'
		};
	}

	const payload = new URLSearchParams({
		secret,
		response: token
	});
	const verifyResponse = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
		method: 'POST',
		redirect: 'error',
		body: payload,
		signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS)
	});

	if (!verifyResponse.ok) {
		console.error('Turnstile verification failed to respond:', verifyResponse.status);
		return {
			ok: false,
			status: 400,
			error: 'Verification failed. Please try again.',
			reason: 'provider_error'
		};
	}

	const verification = await verifyResponse.json().catch(() => ({ success: false }));
	if (!verification?.success) {
		console.warn('Turnstile verification failure', verification);
		return {
			ok: false,
			status: 400,
			error: 'Verification failed. Please try again.',
			reason: 'rejected'
		};
	}

	return { ok: true };
}
