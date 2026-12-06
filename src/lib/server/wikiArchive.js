import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	WIKI_ARCHIVE_ASSET_PATHS,
	decodeHtmlAttributeEntities,
	getWikiArchiveMimeType,
	isSupportedWikiArchiveExtension,
	isWikiArchiveImagePath,
	matchAllowlistedWikiArchivePath,
	resolveWikiArchiveRelativePath,
	sanitizeWikiArchiveRelativePath,
	toWikiArchiveUrl
} from '#lib/learn/wikiArchive.js';

function resolveWikiRootDir() {
	const cwdCandidate = path.resolve(process.cwd(), 'docs', '3ftwiki');
	if (fs.existsSync(cwdCandidate)) {
		return cwdCandidate;
	}
	const moduleDir = path.dirname(fileURLToPath(import.meta.url));
	return path.resolve(moduleDir, '../../../docs/3ftwiki');
}

export const WIKI_ARCHIVE_ROOT_DIR = resolveWikiRootDir();

/**
 * Resolve and read an allowlisted `docs/3ftwiki` asset while enforcing strict
 * `path.resolve` containment and extension filtering.
 *
 * @param {string | undefined | null} rawPath
 * @param {{ rootDir?: string }} [options]
 * @returns {Promise<
 *   | { status: 200; buffer: Buffer; contentType: string; fileName: string; relativePath: string }
 *   | { status: 400 | 404; error: string }
 * >}
 */
export async function readWikiArchiveAsset(rawPath, { rootDir = WIKI_ARCHIVE_ROOT_DIR } = {}) {
	const sanitized = sanitizeWikiArchiveRelativePath(String(rawPath ?? ''));
	if (!sanitized) {
		return { status: 400, error: 'Invalid archive path.' };
	}

	if (!isSupportedWikiArchiveExtension(sanitized)) {
		return { status: 400, error: 'Unsupported archive file extension.' };
	}

	const resolvedRoot = path.resolve(rootDir);
	const candidateResolved = path.resolve(resolvedRoot, ...sanitized.split('/'));
	if (
		candidateResolved === resolvedRoot ||
		!candidateResolved.startsWith(`${resolvedRoot}${path.sep}`)
	) {
		return { status: 400, error: 'Archive path escapes docs/3ftwiki.' };
	}

	const canonicalRelativePath = matchAllowlistedWikiArchivePath(sanitized);
	if (!canonicalRelativePath) {
		return { status: 404, error: 'Archive asset not found.' };
	}

	const canonicalAbsolutePath = path.resolve(resolvedRoot, ...canonicalRelativePath.split('/'));
	if (
		canonicalAbsolutePath === resolvedRoot ||
		!canonicalAbsolutePath.startsWith(`${resolvedRoot}${path.sep}`)
	) {
		return { status: 400, error: 'Archive path escapes docs/3ftwiki.' };
	}

	const contentType = getWikiArchiveMimeType(canonicalRelativePath);
	if (!contentType) {
		return { status: 400, error: 'Unsupported archive file extension.' };
	}

	try {
		const stat = await fsPromises.stat(canonicalAbsolutePath);
		if (!stat.isFile()) {
			return { status: 404, error: 'Archive asset not found.' };
		}
		const buffer = await fsPromises.readFile(canonicalAbsolutePath);
		return {
			status: 200,
			buffer,
			contentType,
			fileName: path.basename(canonicalRelativePath),
			relativePath: canonicalRelativePath
		};
	} catch (err) {
		if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
			return { status: 404, error: 'Archive asset not found.' };
		}
		throw err;
	}
}

/**
 * Resolve `learn-media/imports/*` and `learn-media/optimized/imports/*.webp` image URLs
 * directly from `docs/3ftwiki` so `/api/media/image` never fetches legacy remote buckets.
 *
 * @param {string} sourceUrl
 * @param {{ rootDir?: string }} [options]
 * @returns {Promise<{ buffer: Buffer; contentType: string; relativePath: string } | null>}
 */
export async function readLocalLearnMediaImageSource(sourceUrl, options = {}) {
	const raw = decodeHtmlAttributeEntities(String(sourceUrl || '')).trim();
	if (!raw) return null;

	let pathname = raw;
	if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(raw)) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
			pathname = parsed.pathname;
		} catch {
			return null;
		}
	}

	const isLearnMediaImport =
		/(?:^|\/)learn-media\/(?:optimized\/)?imports\//i.test(pathname) ||
		pathname.startsWith('/api/learn/archive/');
	if (!isLearnMediaImport) return null;

	const relativePath = resolveWikiArchiveRelativePath(raw);
	if (!relativePath || !isWikiArchiveImagePath(relativePath)) {
		return null;
	}

	const result = await readWikiArchiveAsset(relativePath, options);
	if (result.status !== 200) return null;
	return {
		buffer: result.buffer,
		contentType: result.contentType,
		relativePath: result.relativePath
	};
}

/** @type {Array<Record<string, any>> | null} */
let cachedArchiveEditorAssets = null;

/**
 * Load reviewed alt-text metadata from `docs/3ftwiki/alt-text-manifest.json` keyed by lowercase `assetPath`.
 * @param {string} rootDir
 * @returns {Map<string, { altText: string; isDecorative: boolean; altGenerated: boolean }>}
 */
function loadReviewedArchiveAltMap(rootDir) {
	/** @type {Map<string, { altText: string; isDecorative: boolean; altGenerated: boolean }>} */
	const byAssetPath = new Map();
	const manifestPath = path.resolve(rootDir, 'alt-text-manifest.json');
	try {
		const rawJson = fs.readFileSync(manifestPath, 'utf8');
		const parsed = JSON.parse(rawJson);
		for (const item of Array.isArray(parsed?.items) ? parsed.items : []) {
			if (!item?.reviewed || !item?.assetPath) continue;
			const key = String(item.assetPath).trim().toLowerCase();
			if (!key || byAssetPath.has(key)) continue;
			byAssetPath.set(key, {
				altText: typeof item.altText === 'string' ? item.altText.trim() : '',
				isDecorative: Boolean(item.isDecorative),
				altGenerated: Boolean(item.altGenerated)
			});
		}
	} catch {
		// Fall back gracefully if the manifest is absent.
	}
	return byAssetPath;
}

/**
 * Build reusable editor media items for all allowlisted `docs/3ftwiki` archive files.
 * @param {{ rootDir?: string }} [options]
 * @returns {Array<Record<string, any>>}
 */
export function listWikiArchiveEditorAssets({ rootDir = WIKI_ARCHIVE_ROOT_DIR } = {}) {
	if (rootDir === WIKI_ARCHIVE_ROOT_DIR && cachedArchiveEditorAssets) {
		return cachedArchiveEditorAssets;
	}

	const resolvedRoot = path.resolve(rootDir);
	const altMap = loadReviewedArchiveAltMap(resolvedRoot);
	/** @type {Array<Record<string, any>>} */
	const items = [];

	for (const relativePath of WIKI_ARCHIVE_ASSET_PATHS) {
		const url = toWikiArchiveUrl(relativePath);
		const rawMime = getWikiArchiveMimeType(relativePath);
		const mimeType = rawMime.split(';')[0].trim();
		if (!url || !mimeType) continue;

		const candidatePath = path.resolve(resolvedRoot, ...relativePath.split('/'));
		let sizeBytes = null;
		try {
			const stat = fs.statSync(candidatePath);
			if (!stat.isFile()) continue;
			sizeBytes = stat.size;
		} catch {
			continue;
		}

		const reviewedAlt = altMap.get(relativePath.toLowerCase()) || null;
		items.push({
			url,
			public_url: url,
			file_name: path.basename(relativePath),
			fileName: path.basename(relativePath),
			mime_type: mimeType,
			mimeType,
			size_bytes: sizeBytes,
			sizeBytes,
			source_type: 'wiki_archive',
			sourceType: 'wiki_archive',
			source_path: relativePath,
			sourcePath: relativePath,
			usage_kind: 'attachment',
			usageKind: 'attachment',
			alt_text: reviewedAlt?.altText || '',
			altText: reviewedAlt?.altText || '',
			isDecorative: Boolean(reviewedAlt?.isDecorative),
			altGenerated: Boolean(reviewedAlt?.altGenerated)
		});
	}

	if (rootDir === WIKI_ARCHIVE_ROOT_DIR) {
		cachedArchiveEditorAssets = items;
	}
	return items;
}
