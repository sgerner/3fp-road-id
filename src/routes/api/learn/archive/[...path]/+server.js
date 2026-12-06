import { readWikiArchiveAsset } from '#lib/server/wikiArchive.js';

const ARCHIVE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * Build response headers for a validated `docs/3ftwiki` asset.
 * @param {{ contentType: string; buffer: Buffer; fileName: string }} asset
 */
function buildArchiveHeaders(asset) {
	const encodedFileName = encodeURIComponent(asset.fileName);
	const asciiFallback = asset.fileName.replace(/[^\x20-\x7E]|["\\]/g, '_');
	return {
		'cache-control': ARCHIVE_CACHE_CONTROL,
		'content-type': asset.contentType,
		'content-length': String(asset.buffer.byteLength),
		'content-disposition': `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedFileName}`,
		'x-content-type-options': 'nosniff'
	};
}

/** @type {import('./$types').RequestHandler} */
export async function GET({ params }) {
	const result = await readWikiArchiveAsset(params.path);
	if (result.status !== 200) {
		return new Response(result.error, {
			status: result.status,
			headers: {
				'cache-control': 'public, max-age=300',
				'content-type': 'text/plain; charset=utf-8',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	return new Response(new Uint8Array(result.buffer), {
		status: 200,
		headers: buildArchiveHeaders(result)
	});
}

/** @type {import('./$types').RequestHandler} */
export async function HEAD({ params }) {
	const result = await readWikiArchiveAsset(params.path);
	if (result.status !== 200) {
		return new Response(null, {
			status: result.status,
			headers: {
				'cache-control': 'public, max-age=300',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	return new Response(null, {
		status: 200,
		headers: buildArchiveHeaders(result)
	});
}
