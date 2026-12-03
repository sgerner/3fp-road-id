import { json } from '@sveltejs/kit';
import { isTransientAuthError } from '#lib/security/sessionReconciliation';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { enforceRateLimit, readJsonBody, timingSafeStringEqual } from '#lib/server/security';

const MAX_ACCESS_TOKEN_LENGTH = 8 * 1024;
const MAX_SESSION_AGE_SECONDS = 24 * 60 * 60;
const DEFAULT_SESSION_AGE_SECONDS = 60 * 60;
const MAX_REVOKED_TOKENS = 256;

let authCookieMutationSeq = 0;
/** @type {Map<string, number>} */
const revokedAccessTokenSeq = new Map();

function recordRevokedCookieToken(token, seq) {
	if (!token) return;
	revokedAccessTokenSeq.delete(token);
	revokedAccessTokenSeq.set(token, seq);
	while (revokedAccessTokenSeq.size > MAX_REVOKED_TOKENS) {
		const oldest = revokedAccessTokenSeq.keys().next().value;
		if (oldest === undefined) break;
		revokedAccessTokenSeq.delete(oldest);
	}
}

function extractAccessToken(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
	const token =
		typeof value.access_token === 'string'
			? value.access_token
			: typeof value.session?.access_token === 'string'
				? value.session.access_token
				: '';
	return token.trim().slice(0, MAX_ACCESS_TOKEN_LENGTH);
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
	event.cookies.set('sb_session', JSON.stringify({ access_token: accessToken }), {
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

	const postStartSeq = authCookieMutationSeq;

	try {
		const supabase = createRequestSupabaseClient(accessToken);
		const { data, error } = await supabase.auth.getUser(accessToken);
		if (error) {
			if (isTransientAuthError(error)) {
				console.error('Unable to sync authenticated session:', error);
				return json({ error: 'Unable to establish an authenticated session.' }, { status: 503 });
			}
			return json({ error: 'Authentication session is invalid or expired.' }, { status: 401 });
		}
		if (!data?.user?.id) {
			return json({ error: 'Authentication session is invalid or expired.' }, { status: 401 });
		}
		if (event.request.signal?.aborted) {
			return json({ error: 'Session sync aborted.' }, { status: 499 });
		}
		if ((revokedAccessTokenSeq.get(accessToken) ?? 0) > postStartSeq) {
			return json({ error: 'Authentication session was signed out.' }, { status: 401 });
		}
		setAccessTokenCookie(event, accessToken);
		return json({ ok: true });
	} catch (error) {
		console.error('Unable to sync authenticated session:', error);
		return json({ error: 'Unable to establish an authenticated session.' }, { status: 503 });
	}
}

export async function DELETE(event) {
	const parsedBody = await readJsonBody(event.request, { maxBytes: 64 * 1024 });
	if (!parsedBody.ok) {
		return json({ error: parsedBody.error }, { status: parsedBody.status });
	}
	const body = parsedBody.value;
	const expectedAccessToken =
		typeof body?.only_if_access_token === 'string'
			? body.only_if_access_token.trim().slice(0, MAX_ACCESS_TOKEN_LENGTH)
			: '';
	const hasConditionalAccessTokenList = Array.isArray(body?.only_if_access_tokens);
	const expectedAccessTokens = hasConditionalAccessTokenList
		? body.only_if_access_tokens
				.filter((token) => typeof token === 'string')
				.map((token) => token.trim().slice(0, MAX_ACCESS_TOKEN_LENGTH))
				.filter(Boolean)
				.slice(0, MAX_REVOKED_TOKENS)
		: expectedAccessToken
			? [expectedAccessToken]
			: [];
	const hasConditionalAccessToken = Boolean(expectedAccessToken) || hasConditionalAccessTokenList;
	const accessTokens = Array.isArray(body?.access_tokens)
		? body.access_tokens
				.filter((token) => typeof token === 'string')
				.map((token) => token.trim().slice(0, MAX_ACCESS_TOKEN_LENGTH))
				.filter(Boolean)
				.slice(0, MAX_REVOKED_TOKENS)
		: [];
	const seq = ++authCookieMutationSeq;
	const existingCookie = event.cookies.get?.('sb_session');
	let existingAccessToken = '';
	if (existingCookie) {
		try {
			const parsed = JSON.parse(existingCookie);
			existingAccessToken = extractAccessToken(parsed);
		} catch {
			// Ignore malformed cookie payloads
		}
	}
	for (const token of accessTokens) {
		recordRevokedCookieToken(token, seq);
	}
	recordRevokedCookieToken(expectedAccessToken, seq);
	const matchesExpectedCookie =
		Boolean(existingAccessToken) &&
		expectedAccessTokens.some((token) => timingSafeStringEqual(token, existingAccessToken));
	if (hasConditionalAccessToken && !matchesExpectedCookie) {
		return json({ ok: true });
	}
	recordRevokedCookieToken(existingAccessToken, seq);
	event.cookies.delete('sb_session', { path: '/' });
	return json({ ok: true });
}
