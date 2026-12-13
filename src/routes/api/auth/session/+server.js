import { createHash } from 'node:crypto';
import { json } from '@sveltejs/kit';
import {
	LOGOUT_DIGEST_PROTOCOL,
	MAX_LOGOUT_BODY_BYTES,
	MAX_LOGOUT_REVOKED_TOKENS
} from '#lib/security/accessToken';
import { isTransientAuthError } from '#lib/security/sessionReconciliation';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { InvalidSupabaseTokenError, verifySupabaseJwt } from '#lib/server/supabaseJwt';
import {
	clearSessionAccessToken,
	normalizeAccessToken,
	readSessionAccessToken,
	writeSessionAccessToken
} from '#lib/server/sessionCookie';
import { enforceRateLimit, readJsonBody, timingSafeStringEqual } from '#lib/server/security';

const MAX_SESSION_AGE_SECONDS = 24 * 60 * 60;
const DEFAULT_SESSION_AGE_SECONDS = 60 * 60;
const TOKEN_DIGEST = /^[0-9a-f]{64}$/;

let authCookieMutationSeq = 0;
/** @type {Map<string, number>} */
const revokedAccessTokenSeq = new Map();

function accessTokenDigest(token) {
	return createHash('sha256').update(token).digest('hex');
}

function recordRevokedDigest(digest, seq) {
	revokedAccessTokenSeq.delete(digest);
	revokedAccessTokenSeq.set(digest, seq);
	while (revokedAccessTokenSeq.size > MAX_LOGOUT_REVOKED_TOKENS) {
		const oldest = revokedAccessTokenSeq.keys().next().value;
		if (oldest === undefined) break;
		revokedAccessTokenSeq.delete(oldest);
	}
}

function recordRevokedCookieToken(token, seq) {
	if (token) recordRevokedDigest(accessTokenDigest(token), seq);
}

function extractAccessToken(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
	const token =
		typeof value.access_token === 'string'
			? value.access_token
			: typeof value.session?.access_token === 'string'
				? value.session.access_token
				: '';
	return normalizeAccessToken(token);
}

function tokenMaxAge(accessToken) {
	try {
		const payload = accessToken.split('.')[1];
		if (!payload) return DEFAULT_SESSION_AGE_SECONDS;
		const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
		const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
		const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
		const remaining = Number(parsed?.exp) - Math.floor(Date.now() / 1000);
		if (!Number.isFinite(remaining)) return DEFAULT_SESSION_AGE_SECONDS;
		return Math.max(60, Math.min(MAX_SESSION_AGE_SECONDS, Math.floor(remaining)));
	} catch {
		return DEFAULT_SESSION_AGE_SECONDS;
	}
}

function isSecureRequest(event) {
	return event.url?.protocol === 'https:';
}

function setAccessTokenCookie(event, accessToken) {
	writeSessionAccessToken(event.cookies, accessToken, {
		httpOnly: true,
		sameSite: 'lax',
		secure: isSecureRequest(event),
		path: '/',
		maxAge: tokenMaxAge(accessToken)
	});
}

export async function POST(event) {
	const limited = enforceRateLimit(event, {
		name: 'auth-session-sync',
		limit: 30,
		windowMs: 60 * 1000
	});
	if (limited) return limited;

	const parsedBody = await readJsonBody(event.request, { maxBytes: 12 * 1024 });
	if (!parsedBody.ok) return json({ error: parsedBody.error }, { status: parsedBody.status });
	const accessToken = extractAccessToken(parsedBody.value);
	if (!accessToken) return json({ error: 'Authentication session is required.' }, { status: 401 });

	const tokenDigest = accessTokenDigest(accessToken);
	const postStartSeq = authCookieMutationSeq;

	try {
		const claims = await verifySupabaseJwt(accessToken);
		const supabase = createRequestSupabaseClient(accessToken);
		const { data, error } = await supabase.auth.getUser(accessToken);
		if (error) {
			if (isTransientAuthError(error)) {
				console.error('Unable to sync authenticated session:', error);
				return json({ error: 'Unable to establish an authenticated session.' }, { status: 503 });
			}
			return json({ error: 'Authentication session is invalid or expired.' }, { status: 401 });
		}
		if (!data?.user?.id || (claims && claims.sub !== data.user.id)) {
			return json({ error: 'Authentication session is invalid or expired.' }, { status: 401 });
		}
		if (event.request.signal?.aborted) {
			return json({ error: 'Session sync aborted.' }, { status: 499 });
		}
		if ((revokedAccessTokenSeq.get(tokenDigest) ?? 0) > postStartSeq) {
			return json({ error: 'Authentication session was signed out.' }, { status: 401 });
		}
		setAccessTokenCookie(event, accessToken);
		return json({ ok: true });
	} catch (error) {
		if (error instanceof InvalidSupabaseTokenError) {
			return json({ error: 'Authentication session is invalid or expired.' }, { status: 401 });
		}
		console.error('Unable to sync authenticated session:', error);
		return json({ error: 'Unable to establish an authenticated session.' }, { status: 503 });
	}
}

export async function DELETE(event) {
	const parsedBody = await readJsonBody(event.request, { maxBytes: MAX_LOGOUT_BODY_BYTES });
	if (!parsedBody.ok) {
		return json({ error: parsedBody.error }, { status: parsedBody.status });
	}
	const body = parsedBody.value;
	const usesDigestProtocol =
		body?.digest_protocol === LOGOUT_DIGEST_PROTOCOL &&
		Array.isArray(body?.access_token_digests) &&
		Array.isArray(body?.only_if_access_tokens) &&
		body.only_if_access_tokens.length === 0;
	const logoutResponse = () =>
		json(
			{ ok: true },
			usesDigestProtocol
				? { headers: { 'x-3fp-logout-digests': LOGOUT_DIGEST_PROTOCOL } }
				: undefined
		);
	const expectedAccessToken = normalizeAccessToken(body?.only_if_access_token);
	const hasConditionalAccessTokenList =
		Array.isArray(body?.only_if_access_tokens) && !usesDigestProtocol;
	const hasConditionalDigestField =
		usesDigestProtocol && Object.hasOwn(body, 'only_if_access_token_digests');
	const hasConditionalDigestList =
		usesDigestProtocol && Array.isArray(body?.only_if_access_token_digests);
	const expectedAccessTokens = hasConditionalAccessTokenList
		? body.only_if_access_tokens
				.filter((token) => typeof token === 'string')
				.map(normalizeAccessToken)
				.filter(Boolean)
				.slice(0, MAX_LOGOUT_REVOKED_TOKENS)
		: expectedAccessToken
			? [expectedAccessToken]
			: [];
	const hasConditionalAccessToken =
		(typeof body?.only_if_access_token === 'string' && Boolean(body.only_if_access_token.trim())) ||
		hasConditionalAccessTokenList ||
		hasConditionalDigestField;
	const accessTokens = Array.isArray(body?.access_tokens)
		? body.access_tokens
				.filter((token) => typeof token === 'string')
				.map(normalizeAccessToken)
				.filter(Boolean)
				.slice(0, MAX_LOGOUT_REVOKED_TOKENS)
		: [];
	const accessTokenDigests = usesDigestProtocol
		? body.access_token_digests
				.filter((digest) => typeof digest === 'string' && TOKEN_DIGEST.test(digest))
				.slice(0, MAX_LOGOUT_REVOKED_TOKENS)
		: [];
	const expectedAccessTokenDigests = hasConditionalDigestList
		? body.only_if_access_token_digests
				.filter((digest) => typeof digest === 'string' && TOKEN_DIGEST.test(digest))
				.slice(0, MAX_LOGOUT_REVOKED_TOKENS)
		: [];
	const seq = ++authCookieMutationSeq;
	const existingAccessToken = readSessionAccessToken(event.cookies);
	for (const token of accessTokens) {
		recordRevokedCookieToken(token, seq);
	}
	for (const digest of accessTokenDigests) {
		recordRevokedDigest(digest, seq);
	}
	recordRevokedCookieToken(expectedAccessToken, seq);
	const existingAccessTokenDigest =
		existingAccessToken && expectedAccessTokenDigests.length
			? accessTokenDigest(existingAccessToken)
			: '';
	const matchesExpectedCookie =
		Boolean(existingAccessToken) &&
		(expectedAccessTokens.some((token) => timingSafeStringEqual(token, existingAccessToken)) ||
			expectedAccessTokenDigests.some((digest) =>
				timingSafeStringEqual(digest, existingAccessTokenDigest)
			));
	if (hasConditionalAccessToken && !matchesExpectedCookie) {
		return logoutResponse();
	}
	recordRevokedCookieToken(existingAccessToken, seq);
	clearSessionAccessToken(event.cookies);
	return logoutResponse();
}
