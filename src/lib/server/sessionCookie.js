import {
	MAX_ACCESS_TOKEN_LENGTH,
	TOKEN_CHARS,
	normalizeAccessToken
} from '../security/accessToken.js';

export { normalizeAccessToken } from '../security/accessToken.js';

// Keep each cookie below common browser limits, including encoding and attributes.
const CHUNK_SIZE = 3000;
const MAX_CHUNKS = Math.ceil(MAX_ACCESS_TOKEN_LENGTH / CHUNK_SIZE);
const COOKIE_NAME = 'sb_session';

/** @param {{ get: (name: string) => string | undefined }} cookies */
export function readSessionAccessToken(cookies) {
	const raw = cookies.get(COOKIE_NAME);
	if (!raw) return '';
	try {
		const session = JSON.parse(raw);
		if (!session || typeof session !== 'object' || Array.isArray(session)) return '';
		if (Object.hasOwn(session, 'chunk_count')) {
			const count = session.chunk_count;
			if (!Number.isInteger(count) || count < 2 || count > MAX_CHUNKS) return '';
			const chunks = [session.access_token];
			for (let i = 1; i < count; i++) chunks.push(cookies.get(`${COOKIE_NAME}_${i}`));
			if (
				chunks.some(
					(chunk) =>
						typeof chunk !== 'string' ||
						!chunk ||
						chunk.length > CHUNK_SIZE ||
						!TOKEN_CHARS.test(chunk)
				)
			)
				return '';
			return normalizeAccessToken(chunks.join(''));
		}
		return normalizeAccessToken(
			session.access_token ??
				session.session?.access_token ??
				session.accessToken ??
				session.session?.accessToken
		);
	} catch {
		return '';
	}
}

/**
 * @param {import('@sveltejs/kit').Cookies} cookies
 * @param {string} token A validated access token.
 * @param {{ httpOnly: boolean, sameSite: 'lax', secure: boolean, path: '/', maxAge: number }} options
 */
export function writeSessionAccessToken(cookies, token, options) {
	if (!token || normalizeAccessToken(token) !== token) throw new TypeError('Invalid session token');
	const count = Math.ceil(token.length / CHUNK_SIZE);
	for (let i = 1; i < MAX_CHUNKS; i++) {
		const name = `${COOKIE_NAME}_${i}`;
		if (i < count) cookies.set(name, token.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE), options);
		else if (cookies.get(name)) cookies.delete(name, { path: '/' });
	}
	const session = {
		access_token: token.slice(0, CHUNK_SIZE),
		...(count > 1 ? { chunk_count: count } : {})
	};
	cookies.set(COOKIE_NAME, JSON.stringify(session), options);
}

/** @param {import('@sveltejs/kit').Cookies} cookies */
export function clearSessionAccessToken(cookies) {
	cookies.delete(COOKIE_NAME, { path: '/' });
	for (let i = 1; i < MAX_CHUNKS; i++) {
		const name = `${COOKIE_NAME}_${i}`;
		if (cookies.get(name)) cookies.delete(name, { path: '/' });
	}
}
