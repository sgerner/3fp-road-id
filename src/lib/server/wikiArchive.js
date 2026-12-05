import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	getWikiArchiveMimeType,
	isSupportedWikiArchiveExtension,
	isWikiArchiveImagePath,
	matchAllowlistedWikiArchivePath,
	resolveWikiArchiveRelativePath,
	sanitizeWikiArchiveRelativePath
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
	const raw = String(sourceUrl || '').trim();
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
