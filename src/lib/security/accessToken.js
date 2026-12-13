// The deployed gateway accepted this token length in an Authorization header;
// slightly longer headers were rejected before reaching Auth.
export const MAX_ACCESS_TOKEN_LENGTH = 8168;
export const TOKEN_CHARS = /^[A-Za-z0-9._~-]+$/;
export const MAX_LOGOUT_REVOKED_TOKENS = 256;
export const MAX_LOGOUT_BODY_BYTES = 64 * 1024;
export const LOGOUT_DIGEST_PROTOCOL = 'sha256-v1';

/** @param {unknown} value */
export function normalizeAccessToken(value) {
	if (typeof value !== 'string') return '';
	const token = value.trim();
	return token.length <= MAX_ACCESS_TOKEN_LENGTH && TOKEN_CHARS.test(token) ? token : '';
}
