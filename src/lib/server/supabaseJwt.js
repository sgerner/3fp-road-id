import { createRemoteJWKSet, decodeProtectedHeader, errors, jwtVerify } from 'jose';

const ASYMMETRIC_ALGORITHMS = new Set(['ES256', 'RS256']);
const SUPPORTED_ALGORITHMS = new Set([...ASYMMETRIC_ALGORITHMS, 'HS256']);

export class InvalidSupabaseTokenError extends Error {
	constructor() {
		super('Invalid authentication token');
	}
}

/**
 * Create an opt-in JWT policy. Without configuration, authentication remains
 * entirely with Supabase Auth. HS256 may only be explicitly enabled alongside
 * an asymmetric algorithm while legacy sessions expire; Auth verifies those
 * legacy tokens. Asymmetric tokens must pass JWKS verification and Auth.
 *
 * @param {{ jwksUrl?: string; issuer?: string; audience?: string; algorithms?: string }} config
 */
export function createSupabaseJwtVerifier(config) {
	const values = [config.jwksUrl, config.issuer, config.audience, config.algorithms].map((value) =>
		String(value ?? '').trim()
	);
	if (values.every((value) => !value)) return async () => null;
	if (values.some((value) => !value)) {
		throw new Error('Incomplete Supabase JWT verification configuration');
	}
	const [jwksUrl, issuer, audience, algorithmList] = values;
	const algorithms = algorithmList.split(',').map((algorithm) => algorithm.trim());
	if (
		algorithms.some((algorithm) => !SUPPORTED_ALGORITHMS.has(algorithm)) ||
		!algorithms.some((algorithm) => ASYMMETRIC_ALGORITHMS.has(algorithm))
	) {
		throw new Error('Unsupported Supabase JWT algorithm configuration');
	}
	const url = new URL(jwksUrl);
	const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (
		(url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
		url.username ||
		url.password ||
		url.hash
	) {
		throw new Error('Invalid Supabase JWKS URL');
	}
	const jwks = createRemoteJWKSet(url, {
		cooldownDuration: 5000,
		cacheMaxAge: 60_000
	});
	const asymmetricAlgorithms = algorithms.filter((algorithm) =>
		ASYMMETRIC_ALGORITHMS.has(algorithm)
	);
	/** @type {import('jose').JWTVerifyGetKey<CryptoKey>} */
	const resolveTrustedKey = async (protectedHeader, token) => {
		const key = await jwks(protectedHeader, token);
		if (protectedHeader.alg === 'RS256') {
			const rsa = /** @type {RsaHashedKeyAlgorithm} */ (key.algorithm);
			if (![3072, 4096].includes(rsa.modulusLength)) throw new InvalidSupabaseTokenError();
		}
		return key;
	};

	/** @param {string} token */
	return async (token) => {
		let header;
		try {
			header = decodeProtectedHeader(token);
		} catch {
			throw new InvalidSupabaseTokenError();
		}
		if (!header.alg || !algorithms.includes(header.alg)) {
			throw new InvalidSupabaseTokenError();
		}
		if (header.alg === 'HS256') return null;
		if (typeof header.kid !== 'string' || !header.kid) throw new InvalidSupabaseTokenError();
		try {
			const { payload } = await jwtVerify(token, resolveTrustedKey, {
				algorithms: asymmetricAlgorithms,
				issuer,
				audience,
				requiredClaims: ['iss', 'aud', 'exp', 'sub']
			});
			if (typeof payload.sub !== 'string' || !payload.sub) throw new InvalidSupabaseTokenError();
			return payload;
		} catch (error) {
			if (
				error instanceof errors.JWTExpired ||
				error instanceof errors.JWTClaimValidationFailed ||
				error instanceof errors.JOSEAlgNotAllowed ||
				error instanceof errors.JWSInvalid ||
				error instanceof errors.JWTInvalid ||
				error instanceof errors.JWSSignatureVerificationFailed
			) {
				throw new InvalidSupabaseTokenError();
			}
			throw error;
		}
	};
}

let cachedConfig = '';
/** @type {ReturnType<typeof createSupabaseJwtVerifier> | undefined} */
let cachedVerifier;

/** @param {string} token */
export async function verifySupabaseJwt(token) {
	const config = {
		jwksUrl: process.env.SUPABASE_JWKS_URL,
		issuer: process.env.SUPABASE_JWT_ISSUER,
		audience: process.env.SUPABASE_JWT_AUDIENCE,
		algorithms: process.env.SUPABASE_JWT_ALGORITHMS
	};
	const fingerprint = JSON.stringify(config);
	if (!cachedVerifier || cachedConfig !== fingerprint) {
		cachedVerifier = createSupabaseJwtVerifier(config);
		cachedConfig = fingerprint;
	}
	return cachedVerifier(token);
}
