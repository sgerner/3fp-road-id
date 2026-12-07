import sharp from 'sharp';
import * as privateEnv from '$app/env/private';
import { PUBLIC_SUPABASE_URL } from '$app/env/public';
import { isOptimizableImageHost } from '#lib/media/optimized';
import { enforceRateLimit, fetchPublicHttp, readResponseBuffer } from '#lib/server/security';
import { sniffIcoImageMimeType, sniffRasterImageMimeType } from '#lib/server/storageImages';
import { readLocalLearnMediaImageSource } from '#lib/server/wikiArchive.js';

const PUBLIC_STORAGE_PATH_PREFIX = '/storage/v1/object/public/';
const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const RESTRICTED_HOST_TTL_MS = 5 * 60 * 1000;
const MISSING_BUCKET_TTL_MS = 5 * 60 * 1000;
const RESTRICTED_HOST_CACHE_CONTROL = 'public, max-age=300';
const restrictedHostExpiry = new Map();
const missingInternalBucketExpiry = new Map();

function isSafePublicStoragePathname(pathname) {
	if (!pathname.startsWith(PUBLIC_STORAGE_PATH_PREFIX)) return false;
	if (pathname.length <= PUBLIC_STORAGE_PATH_PREFIX.length) return false;
	try {
		const decoded = decodeURIComponent(pathname);
		if (decoded.includes('\\') || decoded.includes('\0')) return false;
		const normalized = new URL(decoded, 'http://supabase.local').pathname;
		return (
			normalized.startsWith(PUBLIC_STORAGE_PATH_PREFIX) &&
			normalized.length > PUBLIC_STORAGE_PATH_PREFIX.length
		);
	} catch {
		return false;
	}
}

function extractPublicStorageBucket(pathname) {
	if (!pathname.startsWith(PUBLIC_STORAGE_PATH_PREFIX)) return '';
	const remainder = pathname.slice(PUBLIC_STORAGE_PATH_PREFIX.length);
	const slashIndex = remainder.indexOf('/');
	const bucket = (slashIndex === -1 ? remainder : remainder.slice(0, slashIndex)).trim();
	return bucket;
}

function isInternalBucketTemporarilyMissing(bucketCacheKey) {
	if (!bucketCacheKey) return false;
	const expiresAt = missingInternalBucketExpiry.get(bucketCacheKey);
	if (!expiresAt) return false;
	if (Date.now() < expiresAt) return true;
	missingInternalBucketExpiry.delete(bucketCacheKey);
	return false;
}

function markInternalBucketTemporarilyMissing(bucketCacheKey) {
	if (!bucketCacheKey) return;
	if (missingInternalBucketExpiry.size > 100) missingInternalBucketExpiry.clear();
	missingInternalBucketExpiry.set(bucketCacheKey, Date.now() + MISSING_BUCKET_TTL_MS);
}

function resolveInternalSupabaseStorageUrl(source) {
	const internalBase = String(process.env.SUPABASE_URL || privateEnv.SUPABASE_URL || '').trim();
	const publicBase = String(process.env.PUBLIC_SUPABASE_URL || PUBLIC_SUPABASE_URL || '').trim();
	const targetBase = internalBase || publicBase;
	if (!targetBase) return null;
	try {
		const parsedSource = new URL(source);
		if (parsedSource.protocol !== 'http:' && parsedSource.protocol !== 'https:') return null;
		if (parsedSource.username || parsedSource.password) return null;
		if (!isSafePublicStoragePathname(parsedSource.pathname)) return null;

		const parsedTarget = new URL(targetBase);
		if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') return null;

		const parsedPublic = publicBase ? new URL(publicBase) : null;
		const sourceHostname = parsedSource.hostname.toLowerCase();
		const matchesPublicOrigin = Boolean(
			parsedPublic &&
			(parsedSource.origin === parsedPublic.origin ||
				(sourceHostname === parsedPublic.hostname.toLowerCase() &&
					parsedSource.port === parsedPublic.port))
		);
		const matchesLegacySupabaseOrigin =
			sourceHostname.endsWith('.supabase.co') &&
			sourceHostname.length > '.supabase.co'.length &&
			!parsedSource.port;

		if (!matchesPublicOrigin && !matchesLegacySupabaseOrigin) {
			return null;
		}
		const bucket = extractPublicStorageBucket(parsedSource.pathname);
		const bucketCacheKey = bucket ? `${parsedTarget.origin}::${bucket}` : '';
		if (
			matchesLegacySupabaseOrigin &&
			!matchesPublicOrigin &&
			isInternalBucketTemporarilyMissing(bucketCacheKey)
		) {
			return null;
		}
		return {
			url: `${parsedTarget.origin}${parsedSource.pathname}${parsedSource.search}`,
			bucketCacheKey
		};
	} catch {
		return null;
	}
}

function getSourceHost(source) {
	try {
		return new URL(source).hostname.toLowerCase();
	} catch {
		return '';
	}
}

function isHostTemporarilyRestricted(hostname) {
	if (!hostname) return false;
	const expiresAt = restrictedHostExpiry.get(hostname);
	if (!expiresAt) return false;
	if (Date.now() < expiresAt) return true;
	restrictedHostExpiry.delete(hostname);
	return false;
}

function markHostTemporarilyRestricted(hostname) {
	if (!hostname) return;
	if (restrictedHostExpiry.size > 100) restrictedHostExpiry.clear();
	restrictedHostExpiry.set(hostname, Date.now() + RESTRICTED_HOST_TTL_MS);
}
const REMOTE_IMAGE_HEADERS = Object.freeze({
	accept: 'image/avif,image/webp,image/*;q=0.8,*/*;q=0.5',
	'accept-language': 'en-US,en;q=0.9',
	'user-agent':
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
});
function numericParameter(url, name, fallback, min, max) {
	const value = Number(url.searchParams.get(name));
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

export const GET = async (event) => {
	const { url } = event;
	const limited = enforceRateLimit(event, {
		name: 'image-proxy',
		limit: 120,
		windowMs: 60 * 1000
	});
	if (limited) return limited;

	const source = String(url.searchParams.get('src') || '').trim();
	const internalStorageTarget = /^https?:\/\//i.test(source)
		? resolveInternalSupabaseStorageUrl(source)
		: null;
	const internalStorageUrl = internalStorageTarget?.url || null;
	const localLearnImage = await readLocalLearnMediaImageSource(source);
	if (
		!/^https?:\/\//i.test(source) ||
		(!localLearnImage && !internalStorageUrl && !isOptimizableImageHost(source))
	) {
		return new Response('Unsupported image source', { status: 400 });
	}

	const width = numericParameter(url, 'width', 768, 32, 1600);
	const height = numericParameter(url, 'height', 0, 0, 1600);
	const quality = numericParameter(url, 'quality', 68, 40, 90);

	try {
		/** @type {Buffer | null} */
		let sourceBuffer = localLearnImage?.buffer ?? null;
		if (!sourceBuffer) {
			const sourceHost = internalStorageUrl ? '' : getSourceHost(source);
			if (sourceHost && isHostTemporarilyRestricted(sourceHost)) {
				return new Response('Image not found', {
					status: 404,
					headers: { 'cache-control': RESTRICTED_HOST_CACHE_CONTROL }
				});
			}

			const upstream = internalStorageUrl
				? await fetch(internalStorageUrl, {
						headers: REMOTE_IMAGE_HEADERS,
						signal: AbortSignal.timeout(8_000)
					})
				: await fetchPublicHttp(
						source,
						{ headers: REMOTE_IMAGE_HEADERS },
						{ timeoutMs: 8_000, maxRedirects: 2 }
					);
			if (!upstream) return new Response('Unable to load image', { status: 502 });
			if (upstream.status === 402) {
				if (sourceHost) markHostTemporarilyRestricted(sourceHost);
				return new Response('Image not found', {
					status: 404,
					headers: { 'cache-control': RESTRICTED_HOST_CACHE_CONTROL }
				});
			}
			if (upstream.status === 400 || upstream.status === 404 || upstream.status === 410) {
				if (internalStorageTarget?.bucketCacheKey) {
					const errorBody = await upstream.text().catch(() => '');
					if (/bucket\s+not\s+found/i.test(errorBody)) {
						markInternalBucketTemporarilyMissing(internalStorageTarget.bucketCacheKey);
					}
				}
				return new Response('Image not found', {
					status: 404,
					headers: { 'cache-control': RESTRICTED_HOST_CACHE_CONTROL }
				});
			}
			if (!upstream.ok) return new Response('Unable to load image', { status: 502 });

			const contentType = (upstream.headers.get('content-type') || '')
				.split(';', 1)[0]
				.trim()
				.toLowerCase();
			const contentLength = Number(upstream.headers.get('content-length'));
			if (
				!contentType.startsWith('image/') ||
				contentLength > MAX_SOURCE_BYTES ||
				contentType === 'image/svg+xml'
			) {
				return new Response('Unsupported image response', { status: 415 });
			}

			sourceBuffer = await readResponseBuffer(upstream, MAX_SOURCE_BYTES);
			if (!sourceBuffer) {
				return new Response('Image is too large', { status: 413 });
			}
			if (!sniffRasterImageMimeType(sourceBuffer)) {
				// Some groups use a site's favicon as their imported logo. Sharp does
				// not decode ICO files, but browsers do, so preserve a validated icon
				// instead of turning an otherwise usable image into a broken <img>.
				if (
					(contentType === 'image/x-icon' || contentType === 'image/vnd.microsoft.icon') &&
					sniffIcoImageMimeType(sourceBuffer)
				) {
					return new Response(new Uint8Array(sourceBuffer), {
						headers: {
							'cache-control': 'public, max-age=31536000, immutable',
							'content-type': contentType,
							'content-length': String(sourceBuffer.byteLength)
						}
					});
				}
				return new Response('Unsupported image response', { status: 415 });
			}
		}
		if (!sourceBuffer || !sniffRasterImageMimeType(sourceBuffer)) {
			return new Response('Unsupported image response', { status: 415 });
		}

		const output = await sharp(sourceBuffer, {
			failOn: 'warning',
			limitInputPixels: MAX_IMAGE_PIXELS
		})
			.rotate()
			.resize({
				width,
				height: height || undefined,
				fit: height ? 'cover' : 'inside',
				withoutEnlargement: true
			})
			.webp({ quality, effort: 4 })
			.toBuffer();

		return new Response(output, {
			headers: {
				'cache-control': 'public, max-age=31536000, immutable',
				'content-type': 'image/webp',
				'content-length': String(output.byteLength),
				vary: 'Accept'
			}
		});
	} catch (error) {
		console.error('Failed to optimize remote image', error);
		return new Response('Unable to process image', { status: 502 });
	}
};
