import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { SignJWT, errors, exportJWK, generateKeyPair } from 'jose';
import { createSupabaseJwtVerifier, InvalidSupabaseTokenError } from './supabaseJwt.js';

const issuer = 'https://auth.example.test/auth/v1';
const audience = 'authenticated';

test('opt-in JWKS verification follows key rotation and rejects invalid tokens', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const first = await generateKeyPair('ES256', { extractable: true });
	const second = await generateKeyPair('RS256', { modulusLength: 3072, extractable: true });
	const firstJwk = {
		...(await exportJWK(first.publicKey)),
		kid: 'first',
		alg: 'ES256',
		use: 'sig'
	};
	const secondJwk = {
		...(await exportJWK(second.publicKey)),
		kid: 'second',
		alg: 'RS256',
		use: 'sig'
	};
	let keys = [firstJwk];
	let requests = 0;
	const server = createServer((_req, res) => {
		requests++;
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ keys }));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const verify = createSupabaseJwtVerifier({
		jwksUrl: `http://127.0.0.1:${address.port}/jwks`,
		issuer,
		audience,
		algorithms: 'ES256,RS256'
	});
	async function signed(privateKey, alg, kid, overrides = {}) {
		return new SignJWT({})
			.setProtectedHeader({ alg, kid })
			.setIssuer(overrides.issuer ?? issuer)
			.setAudience(overrides.audience ?? audience)
			.setSubject('user-123')
			.setExpirationTime(overrides.expiration ?? '1h')
			.sign(privateKey);
	}
	try {
		const oldToken = await signed(first.privateKey, 'ES256', 'first');
		const newToken = await signed(second.privateKey, 'RS256', 'second');
		assert.equal((await verify(oldToken))?.sub, 'user-123');
		keys = [firstJwk, secondJwk];
		// During the short refresh cooldown an unknown key fails closed.
		await assert.rejects(verify(newToken), errors.JWKSNoMatchingKey);
		t.mock.timers.tick(5001);
		assert.equal((await verify(newToken))?.sub, 'user-123');
		assert.equal((await verify(oldToken))?.sub, 'user-123');
		keys = [secondJwk];
		// A removed key can remain cached until the one-minute JWKS TTL expires.
		assert.equal((await verify(oldToken))?.sub, 'user-123');
		t.mock.timers.tick(60_001);
		await assert.rejects(verify(oldToken), errors.JWKSNoMatchingKey);
		assert.equal((await verify(newToken))?.sub, 'user-123');
		assert.ok(requests >= 3);

		await assert.rejects(
			verify(await signed(second.privateKey, 'RS256', 'second', { issuer: 'https://wrong.test' })),
			InvalidSupabaseTokenError
		);
		await assert.rejects(
			verify(await signed(second.privateKey, 'RS256', 'second', { audience: 'wrong' })),
			InvalidSupabaseTokenError
		);
		await assert.rejects(
			verify(await signed(second.privateKey, 'RS256', 'second', { expiration: '1 second ago' })),
			InvalidSupabaseTokenError
		);
		const [header, payload, signature] = newToken.split('.');
		const corrupted = `${header}.${payload}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
		await assert.rejects(verify(corrupted), InvalidSupabaseTokenError);
		await assert.rejects(verify('eyJhbGciOiJub25lIn0.e30.'), InvalidSupabaseTokenError);
		await assert.rejects(
			verify(
				await new SignJWT({})
					.setProtectedHeader({ alg: 'HS256' })
					.setExpirationTime('1h')
					.sign(new Uint8Array(32))
			),
			InvalidSupabaseTokenError
		);
	} finally {
		await new Promise((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve(undefined)))
		);
	}
});

test('JWT policy requires complete, explicit and supported configuration', async () => {
	assert.equal(await createSupabaseJwtVerifier({})('legacy-token'), null);
	assert.throws(() => createSupabaseJwtVerifier({ algorithms: 'ES256' }));
	const config = {
		jwksUrl: 'https://auth.example.test/jwks',
		issuer,
		audience,
		algorithms: 'ES256'
	};
	for (const algorithms of ['HS256', 'none', 'ES256,none', 'ML-DSA-65', 'ES256,']) {
		assert.throws(() => createSupabaseJwtVerifier({ ...config, algorithms }));
	}
	for (const jwksUrl of [
		'http://auth.example.test/jwks',
		'https://auth.example.test/jwks#fragment',
		'https://user:password@auth.example.test/jwks'
	]) {
		assert.throws(() => createSupabaseJwtVerifier({ ...config, jwksUrl }));
	}
});

test('RS256 verification permits policy-sized keys and rejects weaker RSA keys', async () => {
	const weak = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
	const strong = await generateKeyPair('RS256', { modulusLength: 4096, extractable: true });
	const keys = [
		{ ...(await exportJWK(weak.publicKey)), kid: 'weak', alg: 'RS256', use: 'sig' },
		{ ...(await exportJWK(strong.publicKey)), kid: 'strong', alg: 'RS256', use: 'sig' }
	];
	const server = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ keys }));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const verify = createSupabaseJwtVerifier({
		jwksUrl: `http://127.0.0.1:${address.port}/jwks`,
		issuer,
		audience,
		algorithms: 'RS256'
	});
	async function signed(privateKey, kid) {
		return new SignJWT({})
			.setProtectedHeader({ alg: 'RS256', kid })
			.setIssuer(issuer)
			.setAudience(audience)
			.setSubject('user-123')
			.setExpirationTime('1h')
			.sign(privateKey);
	}
	try {
		assert.equal((await verify(await signed(strong.privateKey, 'strong')))?.sub, 'user-123');
		await assert.rejects(verify(await signed(weak.privateKey, 'weak')), InvalidSupabaseTokenError);
	} finally {
		await new Promise((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve(undefined)))
		);
	}
});
