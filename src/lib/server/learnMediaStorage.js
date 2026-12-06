import {
	decodeHtmlAttributeEntities,
	resolveLearnAssetArchiveUrl,
	rewriteLearnWikiArchiveUrl
} from '#lib/learn/wikiArchive.js';

export const LEARN_MEDIA_BUCKET_ID = 'learn-media';
const LEARN_MEDIA_BUCKET_CACHE_TTL_MS = 30_000;

/** @type {WeakMap<object, { available: boolean; expiresAt: number; generation: number }>} */
const bucketAvailabilityByClient = new WeakMap();
let cacheGeneration = 0;

export function resetLearnMediaBucketCacheForTests() {
	cacheGeneration += 1;
}

/**
 * Resolve the service-role Supabase client when running inside SvelteKit,
 * degrading cleanly to `null` in standalone Node unit tests without `$app/env/*`.
 */
async function resolveServiceSupabaseClient() {
	try {
		const mod = await import('#lib/server/supabaseClient.js');
		return mod.createServiceSupabaseClient?.() ?? null;
	} catch {
		return null;
	}
}

/**
 * Pick the best storage-capable client for read-only bucket probes.
 * Prefers lightweight test mocks directly when passed, and prefers the
 * service-role client over anon/user clients in runtime environments.
 * @param {any} supabase
 */
async function resolveStorageProbeClient(supabase) {
	const hasPassedGetBucket = typeof supabase?.storage?.getBucket === 'function';
	const isLightweightMock = hasPassedGetBucket && !supabase?.auth;
	if (isLightweightMock) {
		return supabase;
	}

	const serviceClient = await resolveServiceSupabaseClient();
	if (typeof serviceClient?.storage?.getBucket === 'function') {
		return serviceClient;
	}

	return hasPassedGetBucket ? supabase : null;
}

/**
 * Check whether the `learn-media` Supabase Storage bucket exists and is reachable.
 * Never calls `createBucket` or mutates storage DDL.
 *
 * @param {{ supabase?: any; forceRefresh?: boolean; ttlMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function isLearnMediaBucketAvailable({
	supabase = null,
	forceRefresh = false,
	ttlMs = LEARN_MEDIA_BUCKET_CACHE_TTL_MS
} = {}) {
	const probeClient = await resolveStorageProbeClient(supabase);
	if (!probeClient || typeof probeClient?.storage?.getBucket !== 'function') {
		return false;
	}

	const now = Date.now();
	const cached = bucketAvailabilityByClient.get(probeClient);
	if (!forceRefresh && cached && cached.generation === cacheGeneration && cached.expiresAt > now) {
		return cached.available;
	}

	let available = false;
	try {
		const result = await probeClient.storage.getBucket(LEARN_MEDIA_BUCKET_ID);
		available = Boolean(result?.data && !result?.error);
	} catch {
		available = false;
	}

	bucketAvailabilityByClient.set(probeClient, {
		available,
		expiresAt: now + Math.max(0, Number(ttlMs) || 0),
		generation: cacheGeneration
	});

	return available;
}

/**
 * Return `true` when `rawUrl` points to a retired `*.supabase.co` host.
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isRetiredSupabaseHostUrl(rawUrl) {
	const decoded = decodeHtmlAttributeEntities(rawUrl).trim();
	if (!decoded || !/^https?:\/\//i.test(decoded)) return false;
	try {
		const parsed = new URL(decoded);
		const hostname = parsed.hostname.toLowerCase();
		return hostname === 'supabase.co' || hostname.endsWith('.supabase.co');
	} catch {
		return false;
	}
}

/**
 * Return `true` when `rawUrl` references an object inside the `learn-media` storage bucket.
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isLearnMediaBucketUrl(rawUrl) {
	const decoded = decodeHtmlAttributeEntities(rawUrl).trim();
	if (!decoded) return false;
	let pathname = decoded;
	if (/^https?:\/\//i.test(decoded)) {
		try {
			pathname = new URL(decoded).pathname;
		} catch {
			return false;
		}
	} else {
		const queryOrHashIndex = decoded.search(/[?#]/);
		if (queryOrHashIndex >= 0) {
			pathname = decoded.slice(0, queryOrHashIndex);
		}
	}

	return /(?:^|\/)(?:storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/)?learn-media(?:\/|$)/i.test(
		pathname
	);
}

/**
 * Normalize a Learn `cover_image_url`, rewriting `docs/3ftwiki` archive URLs to
 * `/api/learn/archive/...` and stripping non-archive covers on retired `*.supabase.co`
 * hosts or when the `learn-media` bucket is unprovisioned.
 *
 * @param {unknown} rawUrl
 * @param {{ matchingCoverAsset?: Record<string, any> | null; learnMediaAvailable?: boolean }} [options]
 * @returns {string | null}
 */
export function sanitizeLearnCoverImageUrl(
	rawUrl,
	{ matchingCoverAsset = null, learnMediaAvailable = false } = {}
) {
	const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
	const archiveFromUrl = trimmed ? rewriteLearnWikiArchiveUrl(trimmed) : null;
	if (archiveFromUrl) return archiveFromUrl;

	const archiveFromAsset = matchingCoverAsset
		? resolveLearnAssetArchiveUrl(matchingCoverAsset)
		: null;
	if (archiveFromAsset) return archiveFromAsset;

	if (!trimmed) return null;
	if (isRetiredSupabaseHostUrl(trimmed)) return null;
	if (!learnMediaAvailable && isLearnMediaBucketUrl(trimmed)) return null;

	return trimmed;
}
