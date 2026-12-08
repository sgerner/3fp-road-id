import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FARIN_RELEASE_MANIFEST_SCHEMA = '3fp.farin.release-manifest.v1';
export const FARIN_RELEASE_MANIFEST_REPOSITORY = 'sgerner/3fp-road-id';
export const FARIN_RELEASE_MANIFEST_FILES = Object.freeze([
	'ops/farin/Dockerfile',
	'ops/farin/compose.yaml',
	'ops/farin/deploy-release.sh',
	'package-lock.json'
]);

const FULL_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

/**
 * @param {string} repoDir
 * @param {string[]} args
 * @param {{ encoding?: BufferEncoding | null }} [options]
 */
function runGit(repoDir, args, options = {}) {
	return execFileSync('git', ['-C', repoDir, ...args], {
		encoding: options.encoding === undefined ? 'utf8' : options.encoding,
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024
	});
}

/**
 * @param {Buffer | string} content
 * @returns {string}
 */
export function computeManifestSha256(content) {
	return createHash('sha256').update(content).digest('hex');
}

/**
 * Builds the canonical Farin release manifest JSON directly from Git objects for a commit.
 *
 * @param {{ repoDir?: string; commit?: string }} [options]
 * @returns {{
 *   manifest: {
 *     commit: string;
 *     files: Record<string, string>;
 *     repository: string;
 *     schema: string;
 *     tree: string;
 *   };
 *   canonicalJson: string;
 *   sha256: string;
 * }}
 */
export function buildFarinReleaseManifest(options = {}) {
	const repoDir = resolve(options.repoDir ?? '.');
	const commitRef = options.commit ?? 'HEAD';

	const commit = String(runGit(repoDir, ['rev-parse', '--verify', `${commitRef}^{commit}`])).trim();
	if (!FULL_COMMIT_SHA_PATTERN.test(commit)) {
		throw new Error(`Resolved commit SHA is invalid: ${commit}`);
	}

	const tree = String(runGit(repoDir, ['rev-parse', '--verify', `${commit}^{tree}`])).trim();
	if (!FULL_COMMIT_SHA_PATTERN.test(tree)) {
		throw new Error(`Resolved tree SHA is invalid: ${tree}`);
	}

	/** @type {Record<string, string>} */
	const files = {};
	const sortedFiles = [...FARIN_RELEASE_MANIFEST_FILES].sort();
	for (const relPath of sortedFiles) {
		const blob = runGit(repoDir, ['show', `${commit}:${relPath}`], { encoding: null });
		files[relPath] = computeManifestSha256(blob);
	}

	const manifest = {
		commit,
		files,
		repository: FARIN_RELEASE_MANIFEST_REPOSITORY,
		schema: FARIN_RELEASE_MANIFEST_SCHEMA,
		tree
	};
	const canonicalJson = `${JSON.stringify(manifest)}\n`;
	const sha256 = computeManifestSha256(canonicalJson);

	return { manifest, canonicalJson, sha256 };
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
	let repoDir = '.';
	let commit = 'HEAD';
	let outputPath = '';
	let printSha256 = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--repo' && argv[i + 1]) {
			repoDir = argv[i + 1];
			i += 1;
		} else if (arg === '--commit' && argv[i + 1]) {
			commit = argv[i + 1];
			i += 1;
		} else if (arg === '--output' && argv[i + 1]) {
			outputPath = argv[i + 1];
			i += 1;
		} else if (arg === '--print-sha256') {
			printSha256 = true;
		} else {
			throw new Error(
				`Unknown argument "${arg}". Usage: build-farin-release-manifest.mjs [--repo <dir>] [--commit <sha>] [--output <file>] [--print-sha256]`
			);
		}
	}

	return { repoDir, commit, outputPath, printSha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { repoDir, commit, outputPath, printSha256 } = parseArgs(process.argv.slice(2));
	const { canonicalJson, sha256 } = buildFarinReleaseManifest({ repoDir, commit });
	if (outputPath) {
		writeFileSync(outputPath, canonicalJson, 'utf8');
	}
	if (printSha256) {
		process.stdout.write(`${sha256}\n`);
	} else if (!outputPath) {
		process.stdout.write(canonicalJson);
	}
}
