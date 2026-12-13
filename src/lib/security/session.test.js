import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { writeSessionAccessToken } from '../server/sessionCookie.js';
import { isSafeInternalPath } from './navigation.js';
import {
	createSessionCookieCoordinator,
	createSessionReconciler,
	hasServerSessionMismatch,
	isTransientAuthError,
	resolveSafeAuthRedirect,
	syncServerSessionRequest
} from './sessionReconciliation.js';

/** @type {(accessToken: string) => Promise<{ data: { user: { id: string } | null }; error: any }>} */
let mockGetUserImpl = async () => ({
	data: { user: { id: 'user-default' } },
	error: null
});

const MOCK_SUPABASE_SERVER_URL = 'virtual:session-test-supabase-server';

/** @type {Record<string, any>} */
globalThis.__SESSION_TEST_GET_USER__ = (/** @type {string} */ token) => mockGetUserImpl(token);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: MOCK_SUPABASE_SERVER_URL
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === MOCK_SUPABASE_SERVER_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function createRequestSupabaseClient() {
						return {
							auth: {
								getUser(accessToken) {
									return globalThis.__SESSION_TEST_GET_USER__(accessToken);
								}
							}
						};
					}
				`
			};
		}
		return nextLoad(url, context);
	}
});

const { DELETE: deleteAuthSession, POST: postAuthSession } =
	await import('../../routes/api/auth/session/+server.js');
const { resolveVerifiedSession } = await import('../server/session.js');

test('large signed tokens fit session cookies and remain subject to Auth verification', async () => {
	const { privateKey, publicKey } = await generateKeyPair('ML-DSA-65', { extractable: true });
	const token = await new SignJWT({ padding: 'x'.repeat(1200) })
		.setProtectedHeader({ alg: 'ML-DSA-65', kid: 'test-only' })
		.setExpirationTime('1h')
		.sign(privateKey);
	const jwk = { ...(await exportJWK(publicKey)), alg: 'ML-DSA-65', kid: 'test-only', use: 'sig' };
	assert.equal(Buffer.from(token.split('.')[2], 'base64url').length, 3309);
	const { payload } = await jwtVerify(token, createLocalJWKSet({ keys: [jwk] }), {
		algorithms: ['ML-DSA-65']
	});
	assert.equal(payload.padding, 'x'.repeat(1200));
	assert.ok(token.length > 4096 && token.length < 8168);

	const values = new Map();
	const writes = [];
	const deletes = [];
	const cookies = {
		get: (name) => values.get(name),
		set(name, value, options) {
			values.set(name, value);
			writes.push({ name, value, options });
		},
		delete(name, options) {
			values.delete(name);
			deletes.push({ name, options });
		}
	};
	let authCalls = 0;
	mockGetUserImpl = async (candidate) => {
		authCalls++;
		return candidate === token ||
			candidate === 'small-valid-token' ||
			candidate === 'a'.repeat(8168)
			? { data: { user: { id: 'user-valid' } }, error: null }
			: { data: { user: null }, error: { status: 401 } };
	};
	function event(method, body) {
		return /** @type {any} */ ({
			request: new Request('https://3fp.org/api/auth/session', {
				method,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			url: new URL('https://3fp.org/api/auth/session'),
			getClientAddress: () => '198.51.100.231',
			cookies
		});
	}

	assert.equal((await postAuthSession(event('POST', { access_token: token }))).status, 200);
	assert.equal(writes.length, 3);
	for (const { name, value, options } of writes) {
		const header = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${options.maxAge}`;
		assert.ok(Buffer.byteLength(header) < 4096, `${name} exceeds the browser cookie limit`);
		assert.equal(options.httpOnly, true);
		assert.equal(options.secure, true);
	}
	assert.equal((await resolveVerifiedSession(cookies)).accessToken, token);

	const primaryCookie = values.get('sb_session');
	for (const chunkCount of [0, 1, 4, '2']) {
		values.set('sb_session', JSON.stringify({ access_token: 'x', chunk_count: chunkCount }));
		const callsBeforeMalformed = authCalls;
		assert.equal((await resolveVerifiedSession(cookies)).verified, false);
		assert.equal(authCalls, callsBeforeMalformed);
	}
	values.set('sb_session', primaryCookie);
	const removedChunk = values.get('sb_session_1');
	values.delete('sb_session_1');
	const callsBeforeMissingChunk = authCalls;
	assert.equal((await resolveVerifiedSession(cookies)).verified, false);
	assert.equal(authCalls, callsBeforeMissingChunk);
	values.set('sb_session_1', `${removedChunk[0] === 'A' ? 'B' : 'A'}${removedChunk.slice(1)}`);
	assert.equal((await resolveVerifiedSession(cookies)).verified, false);
	values.set('sb_session_1', removedChunk);

	assert.equal(
		(await deleteAuthSession(event('DELETE', { only_if_access_token: 'another-token' }))).status,
		200
	);
	assert.ok(values.has('sb_session'));
	assert.ok(values.has('sb_session_1'));
	assert.equal(
		(await deleteAuthSession(event('DELETE', { only_if_access_token: 'a'.repeat(8169) }))).status,
		200
	);
	assert.ok(values.has('sb_session'));

	assert.equal(
		(await postAuthSession(event('POST', { access_token: 'small-valid-token' }))).status,
		200
	);
	assert.equal(values.has('sb_session_1'), false);
	assert.equal(values.has('sb_session_2'), false);
	assert.deepEqual(JSON.parse(values.get('sb_session')), { access_token: 'small-valid-token' });
	assert.equal((await resolveVerifiedSession(cookies)).accessToken, 'small-valid-token');
	assert.ok(deletes.some(({ name }) => name === 'sb_session_1'));

	const callsBeforeOversize = authCalls;
	assert.equal(
		(await postAuthSession(event('POST', { access_token: 'a'.repeat(8169) }))).status,
		401
	);
	assert.equal(authCalls, callsBeforeOversize);
	assert.equal(
		(await postAuthSession(event('POST', { access_token: 'a'.repeat(8168) }))).status,
		200
	);
	assert.equal((await resolveVerifiedSession(cookies)).accessToken, 'a'.repeat(8168));
	assert.equal((await postAuthSession(event('POST', { access_token: token }))).status, 200);
	assert.equal(
		(await deleteAuthSession(event('DELETE', { only_if_access_token: token }))).status,
		200
	);
	assert.equal(values.size, 0);
});

test('configured JWKS policy still requires authoritative Auth verification', async () => {
	const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
	const publicJwk = { ...(await exportJWK(publicKey)), kid: 'active', alg: 'ES256', use: 'sig' };
	const server = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ keys: [publicJwk] }));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const config = {
		SUPABASE_JWKS_URL: `http://127.0.0.1:${address.port}/jwks`,
		SUPABASE_JWT_ISSUER: 'https://auth.example.test/auth/v1',
		SUPABASE_JWT_AUDIENCE: 'authenticated',
		SUPABASE_JWT_ALGORITHMS: 'ES256'
	};
	const previous = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
	Object.assign(process.env, config);
	const token = await new SignJWT({})
		.setProtectedHeader({ alg: 'ES256', kid: 'active' })
		.setIssuer(config.SUPABASE_JWT_ISSUER)
		.setAudience(config.SUPABASE_JWT_AUDIENCE)
		.setSubject('user-123')
		.setExpirationTime('1h')
		.sign(privateKey);
	const values = new Map();
	const cookies = {
		get: (name) => values.get(name),
		set: (name, value) => values.set(name, value),
		delete: (name) => values.delete(name)
	};
	function event(accessToken) {
		return /** @type {any} */ ({
			request: new Request('https://3fp.org/api/auth/session', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ access_token: accessToken })
			}),
			url: new URL('https://3fp.org/api/auth/session'),
			getClientAddress: () => '198.51.100.232',
			cookies
		});
	}
	let calls = 0;
	mockGetUserImpl = async () => {
		calls++;
		return { data: { user: { id: 'user-123' } }, error: null };
	};
	try {
		assert.equal((await postAuthSession(event(token))).status, 200);
		assert.equal(calls, 1);
		assert.equal((await resolveVerifiedSession(cookies)).verified, true);
		assert.equal(calls, 2);
		mockGetUserImpl = async () => {
			calls++;
			return { data: { user: null }, error: { status: 401 } };
		};
		assert.equal((await postAuthSession(event(token))).status, 401);
		assert.equal(
			(await resolveVerifiedSession({ get: (name) => values.get(name) })).verified,
			false
		);
		assert.equal(calls, 4);

		const invalidAlgorithm = 'eyJhbGciOiJub25lIn0.e30.';
		assert.equal((await postAuthSession(event(invalidAlgorithm))).status, 401);
		assert.equal(calls, 4);

		const rotatedToken = await new SignJWT({})
			.setProtectedHeader({ alg: 'ES256', kid: 'not-yet-published' })
			.setIssuer(config.SUPABASE_JWT_ISSUER)
			.setAudience(config.SUPABASE_JWT_AUDIENCE)
			.setSubject('user-123')
			.setExpirationTime('1h')
			.sign(privateKey);
		const previousCookie = values.get('sb_session');
		const logError = console.error;
		try {
			console.error = () => {};
			assert.equal((await postAuthSession(event(rotatedToken))).status, 503);
		} finally {
			console.error = logError;
		}
		assert.equal(values.get('sb_session'), previousCookie);
		assert.equal(calls, 4);

		const legacyToken = await new SignJWT({})
			.setProtectedHeader({ alg: 'HS256' })
			.setExpirationTime('1h')
			.sign(new Uint8Array(32));
		assert.equal((await postAuthSession(event(legacyToken))).status, 401);
		assert.equal(calls, 4);
		process.env.SUPABASE_JWT_ALGORITHMS = 'ES256,HS256';
		mockGetUserImpl = async () => {
			calls++;
			return { data: { user: null }, error: { status: 401 } };
		};
		assert.equal((await postAuthSession(event(legacyToken))).status, 401);
		assert.equal(calls, 5);

		mockGetUserImpl = async (candidate) => {
			calls++;
			assert.equal(candidate, legacyToken);
			return { data: { user: { id: 'legacy-user' } }, error: null };
		};
		assert.equal((await postAuthSession(event(legacyToken))).status, 200);
		assert.equal(calls, 6);

		mockGetUserImpl = async () => {
			calls++;
			return { data: { user: { id: 'different-user' } }, error: null };
		};
		assert.equal((await postAuthSession(event(token))).status, 401);
		assert.equal(calls, 7);

		process.env.SUPABASE_JWT_ALGORITHMS = 'ES256,none';
		assert.equal((await postAuthSession(event(token))).status, 503);
		assert.equal(calls, 7);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await new Promise((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve(undefined)))
		);
	}
});

test('large conditional logout uses bounded digests and prevents an in-flight token returning', async () => {
	const coordinator = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: null
	});
	const tokens = Array.from({ length: 8 }, (_, index) => `${index}.${'a'.repeat(6000)}`);
	const values = new Map();
	const cookies = {
		get: (name) => values.get(name),
		set: (name, value) => values.set(name, value),
		delete: (name) => values.delete(name)
	};
	const gate = createDeferred();
	let logoutBody = '';
	mockGetUserImpl = async () => ({ data: { user: { id: 'user-large' } }, error: null });
	const fetchImpl = async (_url, options = {}) => {
		const method = options.method || 'GET';
		if (method === 'POST') await gate.promise;
		if (method === 'DELETE') logoutBody = String(options.body);
		const event = /** @type {any} */ ({
			request: new Request('https://3fp.org/api/auth/session', {
				method,
				headers: { 'content-type': 'application/json' },
				body: options.body
			}),
			url: new URL('https://3fp.org/api/auth/session'),
			getClientAddress: () => '198.51.100.233',
			cookies
		});
		return method === 'POST' ? postAuthSession(event) : deleteAuthSession(event);
	};
	try {
		const pending = tokens.map((access_token) =>
			coordinator.sync({ access_token }, fetchImpl, true)
		);
		await new Promise((resolve) => setImmediate(resolve));
		const logout = coordinator.sync(null, fetchImpl, true, { broadcast: false });
		gate.resolve(undefined);
		await Promise.all(pending);
		assert.equal((await logout).ok, true);
		assert.ok(Buffer.byteLength(logoutBody) < 64 * 1024);
		const body = JSON.parse(logoutBody);
		const digests = tokens.map((token) => createHash('sha256').update(token).digest('hex'));
		assert.equal(body.digest_protocol, 'sha256-v1');
		assert.deepEqual(body.only_if_access_tokens, []);
		assert.deepEqual(body.access_token_digests, digests);
		assert.deepEqual(body.only_if_access_token_digests, digests);
		assert.equal(values.size, 0);

		// A stale conditional cleanup records the old digest but cannot clear a new session.
		const newToken = 'newer-valid-session';
		values.set('sb_session', JSON.stringify({ access_token: newToken }));
		const authGate = createDeferred();
		mockGetUserImpl = async () => {
			await authGate.promise;
			return { data: { user: { id: 'user-large' } }, error: null };
		};
		const oldToken = tokens[0];
		const oldPostEvent = /** @type {any} */ ({
			request: new Request('https://3fp.org/api/auth/session', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ access_token: oldToken })
			}),
			url: new URL('https://3fp.org/api/auth/session'),
			getClientAddress: () => '198.51.100.234',
			cookies
		});
		const oldPost = postAuthSession(oldPostEvent);
		await new Promise((resolve) => setImmediate(resolve));
		const staleDeleteEvent = {
			...oldPostEvent,
			request: new Request('https://3fp.org/api/auth/session', {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: logoutBody
			})
		};
		assert.equal((await deleteAuthSession(staleDeleteEvent)).status, 200);
		assert.equal(JSON.parse(values.get('sb_session')).access_token, newToken);
		authGate.resolve(undefined);
		assert.equal((await oldPost).status, 401);
		assert.equal(JSON.parse(values.get('sb_session')).access_token, newToken);

		body.only_if_access_token_digests = 'malformed';
		const malformedDeleteEvent = {
			...staleDeleteEvent,
			request: new Request('https://3fp.org/api/auth/session', {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		};
		assert.equal((await deleteAuthSession(malformedDeleteEvent)).status, 200);
		assert.equal(JSON.parse(values.get('sb_session')).access_token, newToken);

		// The same guarded protocol also supports an explicit, unconditional logout.
		delete body.only_if_access_token_digests;
		const unconditionalDeleteEvent = {
			...staleDeleteEvent,
			request: new Request('https://3fp.org/api/auth/session', {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		};
		const unconditional = await deleteAuthSession(unconditionalDeleteEvent);
		assert.equal(unconditional.headers.get('x-3fp-logout-digests'), 'sha256-v1');
		assert.equal(values.size, 0);
	} finally {
		gate.resolve(undefined);
		coordinator.close();
	}
});

test('large logout is a safe no-op against an older server', async () => {
	const coordinator = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: null
	});
	const tokens = Array.from({ length: 8 }, (_, index) => `${index}.${'c'.repeat(6000)}`);
	const postGate = createDeferred();
	let cookie = '';
	let oldServerGuard = false;
	const fetchImpl = async (_url, options = {}) => {
		const body = JSON.parse(String(options.body));
		if (options.method === 'POST') {
			await postGate.promise;
			cookie = body.access_token;
		} else {
			// Older servers recognize this empty list and refuse to clear any cookie.
			oldServerGuard =
				Array.isArray(body.only_if_access_tokens) && !body.only_if_access_tokens.length;
			if (!oldServerGuard) cookie = '';
		}
		return new Response('{}', { status: 200 });
	};
	try {
		const pending = tokens.map((access_token) =>
			coordinator.sync({ access_token }, fetchImpl, true)
		);
		await new Promise((resolve) => setImmediate(resolve));
		const logout = coordinator.sync(null, fetchImpl, true, { broadcast: false });
		postGate.resolve(undefined);
		await Promise.all(pending);
		assert.deepEqual(await logout, { ok: false, outcome: 'transient_error', status: 200 });
		assert.equal(oldServerGuard, true);
		assert.equal(cookie, tokens[0]);
	} finally {
		postGate.resolve(undefined);
		coordinator.close();
	}
});

test('large logout fails transiently when secure digest calculation fails', async () => {
	const coordinator = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: null
	});
	const subtle = globalThis.crypto.subtle;
	Object.defineProperty(subtle, 'digest', {
		configurable: true,
		value: async () => {
			throw new Error('digest unavailable');
		}
	});
	const tokens = Array.from({ length: 8 }, (_, index) => `${index}.${'d'.repeat(6000)}`);
	const postGate = createDeferred();
	const methods = [];
	const fetchImpl = async (_url, options = {}) => {
		methods.push(options.method);
		if (options.method === 'POST') await postGate.promise;
		return new Response('{}', { status: 200 });
	};
	try {
		const pending = tokens.map((access_token) =>
			coordinator.sync({ access_token }, fetchImpl, true)
		);
		await new Promise((resolve) => setImmediate(resolve));
		const logout = coordinator.sync(null, fetchImpl, true, { broadcast: false });
		postGate.resolve(undefined);
		await Promise.all(pending);
		assert.deepEqual(await logout, { ok: false, outcome: 'transient_error', status: null });
		assert.deepEqual(methods, ['POST']);
	} finally {
		postGate.resolve(undefined);
		Reflect.deleteProperty(subtle, 'digest');
		coordinator.close();
	}
});

test('a newer sign-in survives while a large conditional logout is being hashed', async () => {
	const coordinator = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: null
	});
	const tokens = Array.from({ length: 8 }, (_, index) => `${index}.${'b'.repeat(6000)}`);
	const firstPostGate = createDeferred();
	const hashingGate = createDeferred();
	const hashingStarted = createDeferred();
	const subtle = globalThis.crypto.subtle;
	const digest = subtle.digest.bind(subtle);
	Object.defineProperty(subtle, 'digest', {
		configurable: true,
		value: async (algorithm, data) => {
			hashingStarted.resolve(undefined);
			await hashingGate.promise;
			return digest(algorithm, data);
		}
	});
	/** @type {string[]} */
	const methods = [];
	let cookie = '';
	const fetchImpl = async (_url, options = {}) => {
		const method = options.method || 'GET';
		methods.push(method);
		if (method === 'POST') {
			const body = JSON.parse(String(options.body));
			if (body.access_token === tokens[0]) await firstPostGate.promise;
			cookie = body.access_token;
		} else {
			cookie = '';
		}
		return new Response('{}', { status: 200 });
	};
	try {
		const pending = tokens.map((access_token) =>
			coordinator.sync({ access_token }, fetchImpl, true)
		);
		await new Promise((resolve) => setImmediate(resolve));
		const logout = coordinator.sync(null, fetchImpl, true, { broadcast: false });
		firstPostGate.resolve(undefined);
		await hashingStarted.promise;
		coordinator.allowToken('newer-session-token');
		hashingGate.resolve(undefined);
		await Promise.all(pending);
		assert.equal((await logout).ok, true);
		assert.equal(cookie, 'newer-session-token');
		assert.deepEqual(methods, ['POST', 'POST']);
	} finally {
		firstPostGate.resolve(undefined);
		hashingGate.resolve(undefined);
		Reflect.deleteProperty(subtle, 'digest');
		coordinator.close();
	}
});

/**
 * @template T
 */
function createDeferred() {
	/** @type {(value: T | PromiseLike<T>) => void} */
	let resolve = () => {};
	/** @type {(reason?: any) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test('syncServerSessionRequest distinguishes synced, rejected credentials, transient errors, and SSR skips', async () => {
	/** @type {Array<{ url: any; options: RequestInit | undefined }>} */
	const calls = [];
	const okFetch = async (url, options) => {
		calls.push({ url, options });
		return new Response(JSON.stringify({ ok: true }), { status: 200 });
	};

	const synced = await syncServerSessionRequest(
		/** @type {any} */ ({
			access_token: '  jwt-access-token  ',
			refresh_token: 'secret-refresh-token-must-stay-in-browser'
		}),
		okFetch,
		true
	);
	assert.deepEqual(synced, { ok: true, outcome: 'synced', status: 200 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, '/api/auth/session');
	assert.equal(calls[0].options?.method, 'POST');
	assert.equal(calls[0].options?.credentials, 'same-origin');
	const parsedBody = JSON.parse(String(calls[0].options?.body));
	assert.deepEqual(parsedBody, { access_token: 'jwt-access-token' });
	assert.equal('refresh_token' in parsedBody, false);

	const deleted = await syncServerSessionRequest(null, okFetch, true);
	assert.deepEqual(deleted, { ok: true, outcome: 'synced', status: 200 });
	assert.equal(calls.length, 2);
	assert.equal(calls[1].options?.method, 'DELETE');
	assert.deepEqual(JSON.parse(String(calls[1].options?.body)), {
		access_tokens: ['jwt-access-token']
	});

	for (const rejectedStatus of [401, 403]) {
		const rejected = await syncServerSessionRequest(
			{ access_token: 'expired-or-revoked-token' },
			async () => new Response(JSON.stringify({ ok: false }), { status: rejectedStatus }),
			true
		);
		assert.deepEqual(rejected, {
			ok: false,
			outcome: 'rejected',
			status: rejectedStatus
		});
	}

	for (const transientStatus of [408, 429, 500, 502, 503, 504]) {
		const transientHttp = await syncServerSessionRequest(
			{ access_token: 'valid-token-during-outage' },
			async () => new Response(JSON.stringify({ ok: false }), { status: transientStatus }),
			true
		);
		assert.deepEqual(transientHttp, {
			ok: false,
			outcome: 'transient_error',
			status: transientStatus
		});
	}

	const networkFailure = await syncServerSessionRequest(
		{ access_token: 'network-error-token' },
		async () => {
			throw new TypeError('Failed to fetch');
		},
		true
	);
	assert.deepEqual(networkFailure, {
		ok: false,
		outcome: 'transient_error',
		status: null
	});

	const serverSideNoop = await syncServerSessionRequest(
		{ access_token: 'ssr-token' },
		okFetch,
		false
	);
	assert.deepEqual(serverSideNoop, {
		ok: false,
		outcome: 'skipped',
		status: null
	});
	assert.equal(calls.length, 2);
});

test('hasServerSessionMismatch detects SSR and post-expiry client navigation auth mismatches', () => {
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: null,
			layoutUserId: null,
			pageData: { currentUser: null }
		}),
		false
	);

	// SSR hydration without sb_session cookie: layout user is null while browser session has user-1
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: null,
			pageData: {}
		}),
		true
	);

	// Post-1h-cookie-expiry client navigation: layout user still has user-1, but child page load saw null/authRequired
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { authRequired: true }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { currentUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { user: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { groupsNavUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { volunteerNavUser: null }
		}),
		true
	);
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: { session_user_id: null }
		}),
		true
	);

	// Fully synchronized server and client session
	assert.equal(
		hasServerSessionMismatch({
			sessionUserId: 'user-1',
			layoutUserId: 'user-1',
			pageData: {
				currentUser: { id: 'user-1' },
				volunteerNavUser: { id: 'user-1' },
				authRequired: false
			}
		}),
		false
	);
});

test('resolveSafeAuthRedirect enforces auth=required and isSafeInternalPath redirect guards', () => {
	assert.equal(
		resolveSafeAuthRedirect(
			new URL('https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		'/volunteer/hosted'
	);

	assert.equal(
		resolveSafeAuthRedirect(
			new URL('https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fmy%3Ftab%3Downed%23clubs'),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		'/groups/my?tab=owned#clubs'
	);

	// Ignore returnTo when auth=required is absent
	assert.equal(
		resolveSafeAuthRedirect(new URL('https://3fp.org/volunteer?returnTo=%2Fvolunteer%2Fhosted'), {
			isSafeInternalPathImpl: isSafeInternalPath
		}),
		''
	);

	// Block unsafe external, protocol-relative, backslash, relative, and control-char paths
	for (const unsafeTarget of [
		'https://attacker.example/steal',
		'//attacker.example/steal',
		'/%2fattacker.example/steal',
		'/\\attacker.example',
		'volunteer/hosted',
		'/volunteer/hosted\r\nX-Injected:1',
		''
	]) {
		const url = new URL('https://3fp.org/volunteer?auth=required');
		if (unsafeTarget) {
			url.searchParams.set('returnTo', unsafeTarget);
		}
		assert.equal(resolveSafeAuthRedirect(url, { isSafeInternalPathImpl: isSafeInternalPath }), '');
	}

	// Block self-redirect loops where returnTo itself still carries auth=required
	assert.equal(
		resolveSafeAuthRedirect(
			new URL(
				'https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%3Fauth%3Drequired%26returnTo%3D%2Fvolunteer%2Fhosted'
			),
			{ isSafeInternalPathImpl: isSafeInternalPath }
		),
		''
	);
});

test('createSessionReconciler deduplicates concurrent hydration and auth-change events into a single refresh', async () => {
	const syncGate = createDeferred();
	let syncCalls = 0;
	let refreshCalls = 0;
	/** @type {string[]} */
	const navigatedTargets = [];

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => {
			syncCalls += 1;
			return syncGate.promise;
		},
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async (target) => {
			navigatedTargets.push(target);
		},
		getCurrentUrl: () => new URL('https://3fp.org/volunteer/shifts?shift=42&notice=review_confirm'),
		hasMismatch: () => true
	});

	const session = {
		access_token: 'valid-token',
		user: { id: 'user-42' }
	};

	// Concurrent calls from initSession() and onAuthStateChange('INITIAL_SESSION')
	const hydrationPromise = reconciler.reconcile(session);
	const authEventPromise = reconciler.reconcile(session);
	assert.equal(reconciler.isReconciling('user-42'), true);

	syncGate.resolve({ ok: true, outcome: 'synced', status: 200 });
	const [hydrationResult, authEventResult] = await Promise.all([
		hydrationPromise,
		authEventPromise
	]);

	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 1);
	assert.equal(navigatedTargets.length, 0);
	assert.deepEqual(hydrationResult, {
		status: 'refreshed',
		synced: true,
		didRedirect: false,
		didRefresh: true,
		target: ''
	});
	assert.deepEqual(authEventResult, hydrationResult);
	assert.equal(reconciler.isReconciling('user-42'), false);
});

test('createSessionReconciler navigates to safe returnTo on auth=required and blocks unsafe redirects', async () => {
	let refreshCalls = 0;
	/** @type {string[]} */
	const navigatedTargets = [];
	let currentUrl = new URL(
		'https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'
	);

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => ({ ok: true, outcome: 'synced', status: 200 }),
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async (target) => {
			navigatedTargets.push(target);
		},
		getCurrentUrl: () => currentUrl,
		hasMismatch: () => true
	});

	const session = {
		access_token: 'valid-token',
		user: { id: 'user-1' }
	};

	const safeRedirectResult = await reconciler.reconcile(session);
	assert.deepEqual(safeRedirectResult, {
		status: 'redirected',
		synced: true,
		didRedirect: true,
		didRefresh: false,
		target: '/volunteer/hosted'
	});
	assert.deepEqual(navigatedTargets, ['/volunteer/hosted']);
	assert.equal(refreshCalls, 0);

	// Unsafe external returnTo must NOT call navigateAfterMutation; falls back to in-place refreshPageData
	currentUrl = new URL('https://3fp.org/groups?auth=required&returnTo=https%3A%2F%2Fevil.example');
	const unsafeRedirectResult = await reconciler.reconcile(session);
	assert.deepEqual(unsafeRedirectResult, {
		status: 'refreshed',
		synced: true,
		didRedirect: false,
		didRefresh: true,
		target: ''
	});
	assert.deepEqual(navigatedTargets, ['/volunteer/hosted']);
	assert.equal(refreshCalls, 1);
});

test('createSessionReconciler skips refresh on matching token refresh, upgrades forceRefresh, handles rejected sessions, and cancels on logout', async () => {
	/** @type {import('./sessionReconciliation.js').SessionSyncResult} */
	let syncResponse = { ok: true, outcome: 'synced', status: 200 };
	let mismatch = false;
	let syncCalls = 0;
	let refreshCalls = 0;

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => {
			syncCalls += 1;
			return syncResponse;
		},
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/ride/new'),
		hasMismatch: () => mismatch
	});

	const session = {
		access_token: 'token-1',
		user: { id: 'user-1' }
	};

	// 1. First sync with matching server data posts token-1 once; staggered follow-up with same token-1 is a zero-fetch noop
	const noopResult = await reconciler.reconcile(session);
	assert.equal(noopResult.status, 'noop');
	assert.equal(noopResult.synced, true);
	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 0);

	const staggeredSameTokenResult = await reconciler.reconcile(session);
	assert.equal(staggeredSameTokenResult.status, 'noop');
	assert.equal(syncCalls, 1);
	assert.equal(refreshCalls, 0);

	// Rotated token (TOKEN_REFRESHED) posts new access_token without refreshing synchronized page data
	const rotatedResult = await reconciler.reconcile({
		access_token: 'token-2',
		user: { id: 'user-1' }
	});
	assert.equal(rotatedResult.status, 'noop');
	assert.equal(syncCalls, 2);
	assert.equal(refreshCalls, 0);

	// 2. openLogin joining an in-flight sync with forceRefresh upgrades it to refresh once
	const syncGate = createDeferred();
	const gatedReconciler = createSessionReconciler({
		syncSessionCookie: () => syncGate.promise,
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/ride/new'),
		hasMismatch: () => false
	});
	const passiveCall = gatedReconciler.reconcile(session);
	const openLoginCall = gatedReconciler.reconcile(session, { forceRefresh: true });
	syncGate.resolve({ ok: true, outcome: 'synced', status: 200 });
	const [passiveRes, openLoginRes] = await Promise.all([passiveCall, openLoginCall]);
	assert.equal(passiveRes.status, 'refreshed');
	assert.equal(openLoginRes.status, 'refreshed');
	assert.equal(refreshCalls, 1);

	// 3. Rejected token returns status: 'rejected' without scheduling retries or refreshing
	syncResponse = { ok: false, outcome: 'rejected', status: 401 };
	mismatch = true;
	const rejectedResult = await reconciler.reconcile(session);
	assert.deepEqual(rejectedResult, {
		status: 'rejected',
		synced: false,
		didRedirect: false,
		didRefresh: false,
		target: ''
	});
	assert.equal(reconciler.needsRetry('user-1'), false);
	assert.equal(reconciler.hasPendingRetry('user-1'), false);
	assert.equal(refreshCalls, 1);

	// 4. Logout cancel() invalidates in-flight reconciliation before it can refresh or redirect
	const slowSyncGate = createDeferred();
	let postLogoutRefreshCalls = 0;
	let postLogoutNavigateCalls = 0;
	const logoutReconciler = createSessionReconciler({
		syncSessionCookie: () => slowSyncGate.promise,
		refreshPageData: async () => {
			postLogoutRefreshCalls += 1;
		},
		navigateAfterMutation: async () => {
			postLogoutNavigateCalls += 1;
		},
		getCurrentUrl: () =>
			new URL('https://3fp.org/volunteer?auth=required&returnTo=%2Fvolunteer%2Fhosted'),
		hasMismatch: () => true
	});

	const inFlightBeforeLogout = logoutReconciler.reconcile(session);
	logoutReconciler.cancel();
	slowSyncGate.resolve({ ok: true, outcome: 'synced', status: 200 });
	const cancelledResult = await inFlightBeforeLogout;
	assert.deepEqual(cancelledResult, {
		status: 'cancelled',
		synced: false,
		didRedirect: false,
		didRefresh: false,
		target: ''
	});
	assert.equal(postLogoutRefreshCalls, 0);
	assert.equal(postLogoutNavigateCalls, 0);
});

test('createSessionReconciler retains session on transient network/5xx failure, schedules retries with backoff, and stops on rejection or cancel', async () => {
	/** @type {Array<{ id: number; callback: () => void; delayMs: number; cleared: boolean }>} */
	const scheduledTimers = [];
	let nextTimerId = 1;
	const fakeSetTimer = (callback, delayMs) => {
		const record = { id: nextTimerId++, callback, delayMs, cleared: false };
		scheduledTimers.push(record);
		return record;
	};
	const fakeClearTimer = (handle) => {
		if (handle) {
			handle.cleared = true;
		}
	};

	/** @type {Array<() => Promise<Response>>} */
	const plannedFetchResponses = [
		// Attempt 1: network error
		async () => {
			throw new TypeError('network down');
		},
		// Attempt 2: 503 Service Unavailable
		async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
		// Attempt 3: 200 OK recovery
		async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
	];

	let activeSession = {
		access_token: 'valid-token-v1',
		user: { id: 'user-transient' }
	};
	let localSignOutCount = 0;
	let refreshCalls = 0;
	/** @type {import('./sessionReconciliation.js').SessionReconciliationResult[]} */
	const settledRetryResults = [];

	const reconciler = createSessionReconciler({
		syncSessionCookie: (sess) =>
			syncServerSessionRequest(
				sess,
				async () => {
					const responder = plannedFetchResponses.shift();
					assert.ok(responder, 'Unexpected extra fetch call');
					return responder();
				},
				true
			),
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/profile'),
		hasMismatch: () => false,
		getRetrySession: async () => activeSession,
		onRetrySettled: async (result) => {
			if (result.status === 'rejected') {
				localSignOutCount += 1;
			}
			settledRetryResults.push(result);
		},
		retryBaseDelayMs: 500,
		retryMaxDelayMs: 4000,
		maxRetries: 4,
		setTimer: fakeSetTimer,
		clearTimer: fakeClearTimer
	});

	// Initial open-login attempt with forceRefresh: true hits transient network failure
	const firstAttempt = await reconciler.reconcile(activeSession, { forceRefresh: true });
	assert.deepEqual(firstAttempt, {
		status: 'transient_error',
		synced: false,
		didRedirect: false,
		didRefresh: false,
		target: ''
	});
	assert.equal(
		localSignOutCount,
		0,
		'Must NOT sign out browser session on transient network error'
	);
	assert.equal(reconciler.needsRetry('user-transient'), true);
	assert.equal(reconciler.hasPendingRetry('user-transient'), true);
	assert.equal(scheduledTimers.length, 1);
	assert.equal(scheduledTimers[0].delayMs, 500);
	assert.equal(refreshCalls, 0);

	// Token rotates in browser while waiting for retry; scheduled retry #1 hits 503 and backs off to 1000ms
	activeSession = {
		access_token: 'valid-token-v2',
		user: { id: 'user-transient' }
	};
	scheduledTimers[0].callback();
	await new Promise((r) => setImmediate(r));
	assert.equal(settledRetryResults.length, 1);
	assert.equal(settledRetryResults[0].status, 'transient_error');
	assert.equal(localSignOutCount, 0, 'Must NOT sign out browser session on 503 error');
	assert.equal(scheduledTimers.length, 2);
	assert.equal(scheduledTimers[1].delayMs, 1000);
	assert.equal(refreshCalls, 0);

	// Scheduled retry #2 succeeds with 200 OK and preserves forceRefresh: true from initial attempt
	scheduledTimers[1].callback();
	await new Promise((r) => setImmediate(r));
	assert.equal(settledRetryResults.length, 2);
	assert.deepEqual(settledRetryResults[1], {
		status: 'refreshed',
		synced: true,
		didRedirect: false,
		didRefresh: true,
		target: ''
	});
	assert.equal(refreshCalls, 1);
	assert.equal(reconciler.needsRetry('user-transient'), false);
	assert.equal(reconciler.hasPendingRetry('user-transient'), false);
	assert.equal(localSignOutCount, 0);

	// Subsequent transient failure followed by 401 rejected credential clears retry state and reports rejected
	plannedFetchResponses.push(
		async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 502 }),
		async () => new Response(JSON.stringify({ error: 'revoked' }), { status: 401 })
	);
	activeSession = {
		access_token: 'revoked-after-outage',
		user: { id: 'user-transient' }
	};
	const outageAttempt = await reconciler.reconcile(activeSession);
	assert.equal(outageAttempt.status, 'transient_error');
	assert.equal(scheduledTimers.length, 3);

	scheduledTimers[2].callback();
	await new Promise((r) => setImmediate(r));
	assert.equal(settledRetryResults.at(-1)?.status, 'rejected');
	assert.equal(localSignOutCount, 1, 'Rejected 401 retry should trigger local sign-out handler');
	assert.equal(reconciler.needsRetry('user-transient'), false);
	assert.equal(reconciler.hasPendingRetry('user-transient'), false);
	assert.equal(scheduledTimers.length, 3, 'Must not schedule further retries after 401 rejection');

	// Transient failure followed by cancel() clears pending retry timer immediately
	plannedFetchResponses.push(
		async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 })
	);
	const beforeLogout = await reconciler.reconcile({
		access_token: 'valid-token-v3',
		user: { id: 'user-transient' }
	});
	assert.equal(beforeLogout.status, 'transient_error');
	assert.equal(scheduledTimers.length, 4);
	assert.equal(scheduledTimers[3].cleared, false);
	reconciler.cancel();
	assert.equal(scheduledTimers[3].cleared, true);
	assert.equal(reconciler.hasPendingRetry('user-transient'), false);
	assert.equal(reconciler.needsRetry('user-transient'), false);
});

test('isTransientAuthError and scheduleTransientRetry recover when reading the browser session fails transiently', async () => {
	assert.equal(isTransientAuthError({ name: 'AuthRetryableFetchError', status: 0 }), true);
	assert.equal(isTransientAuthError({ name: 'AuthRetryableFetchError', status: 503 }), true);
	assert.equal(isTransientAuthError({ name: 'AuthUnknownError' }), true);
	assert.equal(isTransientAuthError(new TypeError('fetch failed')), true);
	assert.equal(isTransientAuthError({ name: 'AbortError' }), true);
	assert.equal(isTransientAuthError({ name: 'TimeoutError' }), true);
	assert.equal(isTransientAuthError({ name: 'AuthApiError', status: 429 }), true);
	assert.equal(isTransientAuthError({ name: 'AuthApiError', status: 408 }), true);
	assert.equal(isTransientAuthError({ name: 'AuthApiError', status: 401 }), false);
	assert.equal(isTransientAuthError({ name: 'AuthApiError', status: 403 }), false);
	assert.equal(isTransientAuthError({ name: 'AuthSessionMissingError', status: 400 }), false);
	assert.equal(isTransientAuthError(null), false);

	/** @type {Array<{ callback: () => void; delayMs: number }>} */
	const timers = [];
	let retryCallbacks = 0;
	let refreshCalls = 0;

	const reconciler = createSessionReconciler({
		syncSessionCookie: async () => ({ ok: true, outcome: 'synced', status: 200 }),
		refreshPageData: async () => {
			refreshCalls += 1;
		},
		navigateAfterMutation: async () => {},
		getCurrentUrl: () => new URL('https://3fp.org/ride/new'),
		hasMismatch: () => false,
		onTransientRetry: async () => {
			retryCallbacks += 1;
			await reconciler.reconcile(
				{ access_token: 'refreshed-after-outage', user: { id: 'user-recover' } },
				{ _isScheduledRetry: true }
			);
		},
		retryBaseDelayMs: 250,
		setTimer: (callback, delayMs) => {
			const entry = { callback, delayMs };
			timers.push(entry);
			return entry;
		},
		clearTimer: () => {}
	});

	reconciler.scheduleTransientRetry({ forceRefresh: true });
	assert.equal(reconciler.needsRetry(), true);
	assert.equal(reconciler.hasPendingRetry(), true);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].delayMs, 250);

	timers[0].callback();
	await new Promise((r) => setImmediate(r));
	assert.equal(retryCallbacks, 1);
	assert.equal(refreshCalls, 1, 'Scheduled recovery must preserve forceRefresh: true');
	assert.equal(reconciler.needsRetry(), false);
	assert.equal(reconciler.hasPendingRetry(), false);
});

test('POST and DELETE /api/auth/session map valid tokens to 200, rejected credentials to 401, and transient upstream errors to 503', async () => {
	let ipCounter = 1;
	/**
	 * @param {string} method
	 * @param {Record<string, any> | null} [body]
	 */
	/** @param {string} method @param {any} [body] @param {string} [cookieValue] */
	function createSessionEvent(method, body = null, cookieValue = undefined) {
		/** @type {Array<{ name: string; value: string; options: Record<string, any> }>} */
		const setCookies = [];
		/** @type {Array<{ name: string; options: Record<string, any> }>} */
		const deletedCookies = [];
		const clientIp = `198.51.100.${ipCounter++}`;
		const request = new Request('https://3fp.org/api/auth/session', {
			method,
			headers: body ? { 'content-type': 'application/json' } : {},
			body: body ? JSON.stringify(body) : undefined
		});
		return {
			event: /** @type {any} */ ({
				request,
				url: new URL('https://3fp.org/api/auth/session'),
				getClientAddress: () => clientIp,
				cookies: {
					get(name) {
						return name === 'sb_session' ? cookieValue : undefined;
					},
					set(name, value, options) {
						setCookies.push({ name, value, options });
					},
					delete(name, options) {
						deletedCookies.push({ name, options });
					}
				}
			}),
			setCookies,
			deletedCookies
		};
	}

	// 1. Valid bearer token sets httpOnly sb_session cookie and returns 200
	mockGetUserImpl = async (token) => {
		assert.equal(token, 'valid-jwt-token');
		return { data: { user: { id: 'user-valid' } }, error: null };
	};
	const validCall = createSessionEvent('POST', { access_token: '  valid-jwt-token  ' });
	const validRes = await postAuthSession(validCall.event);
	assert.equal(validRes.status, 200);
	assert.deepEqual(await validRes.json(), { ok: true });
	assert.equal(validCall.setCookies.length, 1);
	assert.equal(validCall.setCookies[0].name, 'sb_session');
	assert.deepEqual(JSON.parse(validCall.setCookies[0].value), {
		access_token: 'valid-jwt-token'
	});
	assert.equal(validCall.setCookies[0].options.httpOnly, true);
	assert.equal(validCall.setCookies[0].options.sameSite, 'lax');
	assert.equal(validCall.setCookies[0].options.secure, true);
	assert.equal(validCall.setCookies[0].options.path, '/');

	// 2. Explicit 401/403 AuthApiError or missing token returns 401 without setting cookie
	const missingTokenCall = createSessionEvent('POST', { access_token: '   ' });
	const missingTokenRes = await postAuthSession(missingTokenCall.event);
	assert.equal(missingTokenRes.status, 401);
	assert.equal(missingTokenCall.setCookies.length, 0);

	for (const rejectedError of [
		{ name: 'AuthApiError', status: 401, message: 'Invalid JWT' },
		{ name: 'AuthApiError', status: 403, message: 'Forbidden' }
	]) {
		mockGetUserImpl = async () => ({ data: { user: null }, error: rejectedError });
		const rejectedCall = createSessionEvent('POST', { access_token: 'revoked-jwt' });
		const rejectedRes = await postAuthSession(rejectedCall.event);
		assert.equal(rejectedRes.status, 401);
		assert.equal(rejectedCall.setCookies.length, 0);
		assert.equal(rejectedCall.deletedCookies.length, 0);
	}

	// 3. Transient upstream Supabase errors (AuthRetryableFetchError, 5xx, 429, 408, thrown transport error) return 503
	for (const transientError of [
		{ name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' },
		{ name: 'AuthRetryableFetchError', status: 503, message: 'Service Unavailable' },
		{ name: 'AuthUnknownError', message: 'Unexpected token < in JSON' },
		new TypeError('fetch failed'),
		{ name: 'AuthApiError', status: 502, message: 'Bad Gateway' },
		{ name: 'AuthApiError', status: 429, message: 'Too Many Requests' },
		{ name: 'AuthApiError', status: 408, message: 'Request Timeout' }
	]) {
		mockGetUserImpl = async () => ({ data: { user: null }, error: transientError });
		const transientCall = createSessionEvent('POST', { access_token: 'valid-jwt-during-outage' });
		const transientRes = await postAuthSession(transientCall.event);
		assert.equal(
			transientRes.status,
			503,
			`Expected 503 for transient error ${JSON.stringify(transientError)}`
		);
		assert.equal(transientCall.setCookies.length, 0);
		assert.equal(transientCall.deletedCookies.length, 0);
	}

	mockGetUserImpl = async () => {
		throw new TypeError('fetch failed');
	};
	const thrownCall = createSessionEvent('POST', {
		access_token: 'valid-jwt-during-transport-drop'
	});
	const thrownRes = await postAuthSession(thrownCall.event);
	assert.equal(thrownRes.status, 503);
	assert.equal(thrownCall.setCookies.length, 0);
	assert.equal(thrownCall.deletedCookies.length, 0);

	// 4. DELETE clears sb_session cookie
	const deleteCall = createSessionEvent('DELETE');
	const deleteRes = await deleteAuthSession(deleteCall.event);
	assert.equal(deleteRes.status, 200);
	assert.deepEqual(await deleteRes.json(), { ok: true });
	assert.deepEqual(deleteCall.deletedCookies, [{ name: 'sb_session', options: { path: '/' } }]);

	const conditionalDeleteMismatch = createSessionEvent(
		'DELETE',
		{ only_if_access_token: 'old-session-token' },
		JSON.stringify({ access_token: 'new-session-token' })
	);
	const conditionalMismatchRes = await deleteAuthSession(conditionalDeleteMismatch.event);
	assert.equal(conditionalMismatchRes.status, 200);
	assert.deepEqual(conditionalDeleteMismatch.deletedCookies, []);

	const conditionalDeleteMatch = createSessionEvent(
		'DELETE',
		{ only_if_access_token: 'old-session-token' },
		JSON.stringify({ access_token: 'old-session-token' })
	);
	const conditionalMatchRes = await deleteAuthSession(conditionalDeleteMatch.event);
	assert.equal(conditionalMatchRes.status, 200);
	assert.deepEqual(conditionalDeleteMatch.deletedCookies, [
		{ name: 'sb_session', options: { path: '/' } }
	]);

	const conditionalDeleteListMismatch = createSessionEvent(
		'DELETE',
		{
			access_tokens: ['old-session-token'],
			only_if_access_tokens: ['old-session-token']
		},
		JSON.stringify({ access_token: 'new-session-token' })
	);
	const conditionalListMismatchRes = await deleteAuthSession(conditionalDeleteListMismatch.event);
	assert.equal(conditionalListMismatchRes.status, 200);
	assert.deepEqual(conditionalDeleteListMismatch.deletedCookies, []);

	const newSessionPostGate = createDeferred();
	mockGetUserImpl = async (token) => {
		assert.equal(token, 'new-session-token');
		await newSessionPostGate.promise;
		return { data: { user: { id: 'user-new-session' } }, error: null };
	};
	const newSessionPost = createSessionEvent('POST', { access_token: 'new-session-token' });
	const newSessionPostPromise = postAuthSession(newSessionPost.event);
	await new Promise((r) => setImmediate(r));
	const concurrentConditionalMismatch = createSessionEvent(
		'DELETE',
		{
			access_tokens: ['old-session-token'],
			only_if_access_tokens: ['old-session-token']
		},
		JSON.stringify({ access_token: 'new-session-token' })
	);
	await deleteAuthSession(concurrentConditionalMismatch.event);
	newSessionPostGate.resolve(undefined);
	assert.equal(
		(await newSessionPostPromise).status,
		200,
		'A stale conditional cleanup must not revoke a newer in-flight sign-in token'
	);
	assert.equal(newSessionPost.setCookies.length, 1);

	const getUserGate = createDeferred();
	mockGetUserImpl = async () => {
		await getUserGate.promise;
		return {
			data: { user: { id: 'user-race', email: 'race@3fp.org' } },
			error: null
		};
	};
	const overlappingPost = createSessionEvent('POST', { access_token: 'overlapping-jwt' });
	const overlappingPostPromise = postAuthSession(overlappingPost.event);
	await new Promise((r) => setImmediate(r));

	const overlappingDelete = createSessionEvent('DELETE', {
		access_tokens: ['overlapping-jwt']
	});
	const overlappingDeleteRes = await deleteAuthSession(overlappingDelete.event);
	assert.equal(overlappingDeleteRes.status, 200);

	getUserGate.resolve(undefined);
	const overlappingPostRes = await overlappingPostPromise;
	assert.equal(overlappingPostRes.status, 401);
	assert.equal(overlappingPost.setCookies.length, 0);
});

test('createSessionCookieCoordinator serializes delayed POSTs with logout DELETE across single-tab and cross-tab paths', async () => {
	// 1. Single-tab: in-flight delayed POST completes BEFORE DELETE, and queued POSTs are skipped
	const singleTabCoordinator = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: null
	});
	/** @type {string[]} */
	const singleTabOrder = [];
	/** @type {string | null} */
	let singleTabCookie = null;
	const delayedPostGate = createDeferred();

	const singleTabFetch = async (
		/** @type {any} */ _url,
		/** @type {RequestInit} */ options = {}
	) => {
		const method = options.method || 'GET';
		singleTabOrder.push(`${method}:start`);
		if (method === 'POST') {
			await delayedPostGate.promise;
			singleTabCookie = String(options.body);
			singleTabOrder.push('POST:done');
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		singleTabCookie = null;
		singleTabOrder.push('DELETE:done');
		return new Response(JSON.stringify({ ok: true }), { status: 200 });
	};

	const inFlightPost = singleTabCoordinator.sync(
		{ access_token: 'tok-single-1' },
		singleTabFetch,
		true
	);
	const queuedPost = singleTabCoordinator.sync(
		{ access_token: 'tok-single-2' },
		singleTabFetch,
		true
	);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(singleTabOrder, ['POST:start']);

	const logoutDelete = singleTabCoordinator.sync(null, singleTabFetch, true);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(singleTabOrder, ['POST:start']);
	delayedPostGate.resolve(undefined);

	const [inFlightRes, queuedRes, deleteRes] = await Promise.all([
		inFlightPost,
		queuedPost,
		logoutDelete
	]);
	assert.deepEqual(inFlightRes, { ok: false, outcome: 'skipped', status: 200 });
	assert.deepEqual(queuedRes, { ok: false, outcome: 'skipped', status: null });
	assert.deepEqual(deleteRes, { ok: true, outcome: 'synced', status: 200 });
	assert.deepEqual(singleTabOrder, ['POST:start', 'POST:done', 'DELETE:start', 'DELETE:done']);
	assert.equal(
		singleTabCookie,
		null,
		'Cookie must remain cleared after delayed POST + logout DELETE'
	);

	// 2. Cross-tab: Tab A holds shared Web Lock during delayed POST while Tab B logs out over BroadcastChannel
	/** @type {Promise<void>} */
	let sharedWebLockChain = Promise.resolve();
	const sharedWebLocks = {
		/**
		 * @param {string} _name
		 * @param {{ mode: 'exclusive' }} _opts
		 * @param {() => Promise<any>} callback
		 */
		request(_name, _opts, callback) {
			const run = sharedWebLockChain.then(callback, callback);
			sharedWebLockChain = run.then(
				() => undefined,
				() => undefined
			);
			return run;
		}
	};

	/** @type {Set<FakeBroadcastChannel>} */
	const peers = new Set();
	class FakeBroadcastChannel {
		/** @param {string} name */
		constructor(name) {
			this.name = name;
			/** @type {Set<(ev: { data: any }) => void>} */
			this.listeners = new Set();
			peers.add(this);
		}
		/**
		 * @param {string} type
		 * @param {(ev: { data: any }) => void} fn
		 */
		addEventListener(type, fn) {
			if (type === 'message') this.listeners.add(fn);
		}
		/** @param {any} data */
		postMessage(data) {
			for (const peer of peers) {
				if (peer === this || peer.name !== this.name) continue;
				for (const fn of peer.listeners) {
					fn({ data });
				}
			}
		}
		close() {
			peers.delete(this);
			this.listeners.clear();
		}
	}

	const fakeWindow = /** @type {any} */ ({
		addEventListener() {},
		localStorage: {
			length: 1,
			key: (/** @type {number} */ idx) => (idx === 0 ? 'sb-test-auth-token' : null),
			getItem: () => JSON.stringify({ access_token: 'tok-cross-tab' })
		}
	});

	const tabACoordinator = createSessionCookieCoordinator({
		locks: sharedWebLocks,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});
	const tabBCoordinator = createSessionCookieCoordinator({
		locks: sharedWebLocks,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});

	let tabARemoteSignOutCount = 0;
	tabACoordinator.onRemoteSignOut(() => {
		tabARemoteSignOutCount += 1;
	});

	/** @type {string[]} */
	const crossTabEvents = [];
	/** @type {string | null} */
	let sharedCookieJar = null;
	const crossTabPostGate = createDeferred();

	const makeTabFetch =
		(/** @type {string} */ tabLabel) =>
		async (/** @type {any} */ _url, /** @type {RequestInit} */ options = {}) => {
			const method = options.method || 'GET';
			crossTabEvents.push(`${tabLabel}:${method}:start`);
			if (method === 'POST') {
				await crossTabPostGate.promise;
				sharedCookieJar = String(options.body);
				crossTabEvents.push(`${tabLabel}:POST:done`);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			sharedCookieJar = null;
			crossTabEvents.push(`${tabLabel}:DELETE:done`);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		};

	// Tab A starts a delayed POST
	const tabAPost = tabACoordinator.sync(
		{ access_token: 'tok-cross-tab' },
		makeTabFetch('tabA'),
		true
	);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(crossTabEvents, ['tabA:POST:start']);

	// Tab B initiates logout while Tab A's POST is still in flight
	tabBCoordinator.beginSignOut();
	assert.equal(tabARemoteSignOutCount, 1);
	const tabBDelete = tabBCoordinator.sync(null, makeTabFetch('tabB'), true);

	// Release Tab A's delayed POST; Tab B's DELETE must run strictly AFTER Tab A's POST settles
	crossTabPostGate.resolve(undefined);
	const [tabAPostRes, tabBDeleteRes] = await Promise.all([tabAPost, tabBDelete]);

	assert.deepEqual(tabAPostRes, { ok: false, outcome: 'skipped', status: 200 });
	assert.deepEqual(tabBDeleteRes, { ok: true, outcome: 'synced', status: 200 });
	assert.deepEqual(crossTabEvents, [
		'tabA:POST:start',
		'tabA:POST:done',
		'tabB:DELETE:start',
		'tabB:DELETE:done'
	]);
	assert.equal(sharedCookieJar, null, 'Shared cookie jar must be empty after cross-tab logout');

	// Late stale POST in Tab A with the signed-out token is skipped without hitting fetch
	const staleTabAPost = await tabACoordinator.sync(
		{ access_token: 'tok-cross-tab' },
		makeTabFetch('tabA'),
		true
	);
	assert.deepEqual(staleTabAPost, { ok: false, outcome: 'skipped', status: null });
	assert.equal(sharedCookieJar, null);

	// Reacting to remote sign-out with broadcast: false does not re-broadcast back to peers
	let tabBRemoteSignOutCount = 0;
	tabBCoordinator.onRemoteSignOut(() => {
		tabBRemoteSignOutCount += 1;
	});
	tabACoordinator.beginSignOut('', { broadcast: false });
	await tabACoordinator.sync(null, makeTabFetch('tabA'), true, { broadcast: false });
	assert.equal(
		tabBRemoteSignOutCount,
		0,
		'External sign-out handling must not re-broadcast signout messages back to sibling tabs'
	);

	tabACoordinator.close();
	tabBCoordinator.close();

	// 3. Cross-tab without Web Locks: stale cleanup is conditional on its own session cookie
	const noLocksTabA = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});
	const noLocksTabB = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});
	const noLocksGate = createDeferred();
	/** @type {string | null} */
	let noLocksCookieJar = null;
	/** @type {string[]} */
	const noLocksOrder = [];
	/** @type {Array<{ label: string; method: string; body: any }>} */
	const noLocksRequests = [];
	const makeNoLocksFetch =
		(/** @type {string} */ label) =>
		async (/** @type {any} */ _url, /** @type {RequestInit} */ options = {}) => {
			const method = options.method || 'GET';
			const body = options.body ? JSON.parse(String(options.body)) : {};
			noLocksRequests.push({ label, method, body });
			noLocksOrder.push(`${label}:${method}:start`);
			if (method === 'POST') {
				if (body.access_token === 'tok-cross-tab') await noLocksGate.promise;
				noLocksCookieJar = body.access_token;
				noLocksOrder.push(`${label}:POST:done`);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (!body.only_if_access_token || noLocksCookieJar === body.only_if_access_token) {
				noLocksCookieJar = null;
			}
			noLocksOrder.push(`${label}:DELETE:done`);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		};

	const noLocksPost = noLocksTabA.sync(
		{ access_token: 'tok-cross-tab' },
		makeNoLocksFetch('tabA'),
		true
	);
	await new Promise((r) => setImmediate(r));
	// Tab B completes DELETE before Tab A's delayed POST finishes
	await noLocksTabB.sync(null, makeNoLocksFetch('tabB'), true);
	assert.equal(noLocksCookieJar, null);

	// Now Tab A's delayed POST finishes -> Tab A conditionally clears only its stale cookie
	noLocksGate.resolve(undefined);
	const noLocksPostRes = await noLocksPost;
	assert.deepEqual(noLocksPostRes, { ok: false, outcome: 'skipped', status: 200 });
	assert.equal(noLocksCookieJar, null);
	assert.deepEqual(
		noLocksRequests.find((request) => request.label === 'tabA' && request.method === 'DELETE')
			?.body,
		{ only_if_access_token: 'tok-cross-tab' }
	);
	assert.deepEqual(noLocksOrder, [
		'tabA:POST:start',
		'tabB:DELETE:start',
		'tabB:DELETE:done',
		'tabA:POST:done',
		'tabA:DELETE:start',
		'tabA:DELETE:done'
	]);

	noLocksTabA.close();
	noLocksTabB.close();

	// 4. A sibling sign-in arriving during a delayed POST must survive the fallback.
	const replacementTabA = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});
	const replacementTabB = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: fakeWindow
	});
	const replacementGate = createDeferred();
	noLocksCookieJar = null;
	noLocksOrder.length = 0;
	noLocksRequests.length = 0;
	const makeReplacementFetch =
		(/** @type {string} */ label) =>
		async (/** @type {any} */ _url, /** @type {RequestInit} */ options = {}) => {
			const method = options.method || 'GET';
			const body = options.body ? JSON.parse(String(options.body)) : {};
			noLocksRequests.push({ label, method, body });
			noLocksOrder.push(`${label}:${method}:${body.access_token ?? 'start'}`);
			if (method === 'POST') {
				if (body.access_token === 'tok-cross-tab') await replacementGate.promise;
				noLocksCookieJar = body.access_token;
				noLocksOrder.push(`${label}:POST:${body.access_token}:done`);
			} else {
				if (!body.only_if_access_token || noLocksCookieJar === body.only_if_access_token) {
					noLocksCookieJar = null;
				}
				noLocksOrder.push(`${label}:DELETE:done`);
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		};
	const delayedOldPost = replacementTabA.sync(
		{ access_token: 'tok-cross-tab' },
		makeReplacementFetch('tabA'),
		true
	);
	await new Promise((r) => setImmediate(r));
	await replacementTabB.sync(null, makeReplacementFetch('tabB'), true);
	assert.equal(noLocksCookieJar, null, 'Logout should clear the old cookie before a new sign-in');
	replacementTabB.allowToken('tok-new-sign-in');
	await replacementTabB.sync(
		{ access_token: 'tok-new-sign-in' },
		makeReplacementFetch('tabB'),
		true
	);
	assert.equal(noLocksCookieJar, 'tok-new-sign-in');
	replacementGate.resolve(undefined);
	const delayedOldPostResult = await delayedOldPost;
	assert.deepEqual(delayedOldPostResult, { ok: false, outcome: 'skipped', status: 200 });
	assert.equal(
		noLocksCookieJar,
		'tok-new-sign-in',
		'A superseded POST must reapply the newer sign-in instead of deleting its cookie'
	);
	assert.equal(
		noLocksRequests.some(
			(request) =>
				request.label === 'tabA' &&
				request.method === 'DELETE' &&
				request.body.only_if_access_token === 'tok-cross-tab'
		),
		false,
		'Fallback cleanup must be skipped when a newer sign-in has been authorized'
	);
	assert.deepEqual(noLocksOrder, [
		'tabA:POST:tok-cross-tab',
		'tabB:DELETE:start',
		'tabB:DELETE:done',
		'tabB:POST:tok-new-sign-in',
		'tabB:POST:tok-new-sign-in:done',
		'tabA:POST:tok-cross-tab:done',
		'tabA:POST:tok-new-sign-in',
		'tabA:POST:tok-new-sign-in:done'
	]);
	replacementTabA.close();
	replacementTabB.close();

	// 5. Without BroadcastChannel, conditional DELETE fallback never clears a newer session cookie.
	const conditionalOnlyTabA = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: null,
		windowObj: fakeWindow
	});
	const conditionalOnlyGate = createDeferred();
	noLocksCookieJar = null;
	noLocksRequests.length = 0;
	const conditionalOnlyPost = conditionalOnlyTabA.sync(
		{ access_token: 'tok-cross-tab' },
		async (_url, options = {}) => {
			const method = options.method || 'GET';
			const body = options.body ? JSON.parse(String(options.body)) : {};
			noLocksRequests.push({ label: 'tabA', method, body });
			if (method === 'POST') {
				await conditionalOnlyGate.promise;
				// Suppose Tab B logged out and signed in with 'tok-newer-cookie' before conditional DELETE runs
				noLocksCookieJar = 'tok-newer-cookie';
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (!body.only_if_access_token || noLocksCookieJar === body.only_if_access_token) {
				noLocksCookieJar = null;
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		},
		true
	);
	await new Promise((r) => setImmediate(r));
	conditionalOnlyTabA.beginSignOut('tok-cross-tab', {
		broadcast: false,
		revokeStoredTokens: false
	});
	conditionalOnlyGate.resolve(undefined);
	const conditionalOnlyRes = await conditionalOnlyPost;
	assert.deepEqual(conditionalOnlyRes, { ok: false, outcome: 'skipped', status: 200 });
	assert.deepEqual(noLocksRequests.find((request) => request.method === 'DELETE')?.body, {
		only_if_access_token: 'tok-cross-tab'
	});
	assert.equal(
		noLocksCookieJar,
		'tok-newer-cookie',
		'Conditional DELETE fallback must leave a newer session cookie intact'
	);
	conditionalOnlyTabA.close();

	// 6. Delayed storage removal for an older token after a newer sign-in is already allowed preserves the newer token.
	/** @type {any} */
	let storageListener = null;
	const outOfOrderWindow = /** @type {any} */ ({
		addEventListener(type, fn) {
			if (type === 'storage') storageListener = fn;
		},
		localStorage: {
			length: 1,
			key: (/** @type {number} */ idx) => (idx === 0 ? 'sb-test-auth-token' : null),
			getItem: () => JSON.stringify({ access_token: 'tok-new-sign-in' })
		}
	});
	const outOfOrderTabA = createSessionCookieCoordinator({
		locks: null,
		BroadcastChannelImpl: /** @type {any} */ (FakeBroadcastChannel),
		windowObj: outOfOrderWindow
	});
	let outOfOrderRemoteSignOuts = 0;
	outOfOrderTabA.onRemoteSignOut(() => {
		outOfOrderRemoteSignOuts += 1;
	});
	outOfOrderTabA.allowToken('tok-new-sign-in');
	assert.ok(storageListener, 'Expected storage listener registration');
	storageListener({
		key: 'sb-test-auth-token',
		oldValue: JSON.stringify({ access_token: 'tok-cross-tab' }),
		newValue: null
	});
	assert.equal(
		outOfOrderRemoteSignOuts,
		0,
		'Stale removal event for an older token must not trigger remote sign-out after a newer token is allowed'
	);
	const newerSyncResult = await outOfOrderTabA.sync(
		{ access_token: 'tok-new-sign-in' },
		async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
		true
	);
	assert.deepEqual(newerSyncResult, { ok: true, outcome: 'synced', status: 200 });
	outOfOrderTabA.close();
});

test('invalid session tokens cannot partially overwrite cookies', () => {
	const cookies = /** @type {import('@sveltejs/kit').Cookies} */ (/** @type {unknown} */ ({}));
	const options = /** @type {const} */ ({
		httpOnly: true,
		secure: true,
		path: '/',
		sameSite: 'lax',
		maxAge: 3600
	});
	for (const token of ['', ' token', 'a'.repeat(8169), 'abc;def', 'aé']) {
		assert.throws(() => writeSessionAccessToken(cookies, token, options), /Invalid session token/);
	}
});
