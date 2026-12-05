import sharp from 'sharp';
import { PUBLIC_SUPABASE_URL } from '$app/env/public';
import { isOptimizableImageHost } from '#lib/media/optimized';
import { enforceRateLimit, fetchPublicHttp, readResponseBuffer } from '#lib/server/security';
import { sniffIcoImageMimeType, sniffRasterImageMimeType } from '#lib/server/storageImages';
import { readLocalLearnMediaImageSource } from '#lib/server/wikiArchive.js';

function resolveInternalSupabaseStorageUrl(source) {
	const internalBase = String(process.env.SUPABASE_URL || '').trim();
	const publicBase = String(PUBLIC_SUPABASE_URL || '').trim();
	if (!internalBase || !publicBase) return null;
	try {
		const parsedSource = new URL(source);
		const parsedPublic = new URL(publicBase);
		const parsedInternal = new URL(internalBase);
		if (
			parsedSource.origin === parsedPublic.origin &&
			parsedSource.pathname.startsWith('/storage/v1/object/public/') &&
			parsedInternal.origin !== parsedPublic.origin
		) {
			return `${parsedInternal.origin}${parsedSource.pathname}${parsedSource.search}`;
		}
	} catch {
		return null;
	}
	return null;
}

const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const RESTRICTED_HOST_TTL_MS = 5 * 60 * 1000;
const RESTRICTED_HOST_CACHE_CONTROL = 'public, max-age=300';
const restrictedHostExpiry = new Map();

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
	if (!/^https?:\/\//i.test(source)) {
		return new Response('Unsupported image source', { status: 400 });
	}

	const localLearnImage = await readLocalLearnMediaImageSource(source);
	if (!localLearnImage && !isOptimizableImageHost(source)) {
		return new Response('Unsupported image source', { status: 400 });
	}

	const width = numericParameter(url, 'width', 768, 32, 1600);
	const height = numericParameter(url, 'height', 0, 0, 1600);
	const quality = numericParameter(url, 'quality', 68, 40, 90);

	try {
		/** @type {Buffer | null} */
		let sourceBuffer = localLearnImage?.buffer ?? null;
		if (!sourceBuffer) {
			const internalStorageUrl = resolveInternalSupabaseStorageUrl(source);
			const sourceHost = internalStorageUrl ? '' : getSourceHost(source);
			if (sourceHost && isHostTemporarilyRestricted(sourceHost)) {
				return new Response('Unable to load image', {
					status: 502,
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
			if (upstream.status === 402 && sourceHost) {
				markHostTemporarilyRestricted(sourceHost);
				return new Response('Unable to load image', {
					status: 502,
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
		} else if (!sniffRasterImageMimeType(sourceBuffer)) {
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
