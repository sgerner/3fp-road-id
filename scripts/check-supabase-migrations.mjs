import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MIGRATION_FILENAME_PATTERN = /^\d{14}_[a-z0-9_]+\.sql$/;
const MIGRATIONS_SUBDIR = 'supabase/migrations';
const HEX_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_COMMIT_SHA_PATTERN = /^(?:0{40}|0{64})$/;

/**
 * @typedef {{
 *   baseRef?: string;
 * }} ParsedMigrationArgs
 */

/**
 * @typedef {{
 *   cwd?: string;
 *   baseRef?: string;
 *   env?: NodeJS.ProcessEnv;
 *   now?: Date;
 * }} CheckMigrationsOptions
 */

/**
 * @typedef {{
 *   ok: boolean;
 *   headSha: string | null;
 *   baseRef: string | null;
 *   baseSha: string | null;
 *   mergeBaseSha: string | null;
 *   anchorRef: string | null;
 *   anchorSha: string | null;
 *   maxBaseVersion: string | null;
 *   migrationCount: number;
 *   addedFiles: string[];
 *   errors: string[];
 * }} CheckMigrationsResult
 */

/**
 * @param {string[]} argv
 * @returns {{ ok: true; value: ParsedMigrationArgs } | { ok: false; error: string }}
 */
export function parseArgs(argv) {
	/** @type {ParsedMigrationArgs} */
	const parsed = {};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--base-ref') {
			const next = argv[i + 1];
			if (!next || next.startsWith('-')) {
				return {
					ok: false,
					error: 'Supabase migration check failed: --base-ref requires a Git ref value.'
				};
			}
			parsed.baseRef = next;
			i += 1;
			continue;
		}
		if (arg.startsWith('--base-ref=')) {
			const value = arg.slice('--base-ref='.length).trim();
			if (!value || value.startsWith('-')) {
				return {
					ok: false,
					error: 'Supabase migration check failed: --base-ref requires a valid Git ref value.'
				};
			}
			parsed.baseRef = value;
			continue;
		}
		return {
			ok: false,
			error: `Supabase migration check failed: unknown argument "${arg}". Supported option: --base-ref <ref>.`
		};
	}

	return { ok: true, value: parsed };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ ok: true; stdout: Buffer } | { ok: false; stderr: string }}
 */
function runGit(cwd, args) {
	try {
		const stdout = execFileSync('git', args, {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		return { ok: true, stdout };
	} catch (err) {
		const stderr = err?.stderr ? Buffer.from(err.stderr).toString('utf8').trim() : '';
		return { ok: false, stderr };
	}
}

/**
 * @param {string} cwd
 * @param {string} ref
 * @returns {string | null}
 */
function resolveCommitSha(cwd, ref) {
	const trimmed = ref.trim();
	if (!trimmed || trimmed.startsWith('-')) {
		return null;
	}
	const result = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`]);
	if (!result.ok) {
		return null;
	}
	const sha = result.stdout.toString('utf8').trim();
	return sha || null;
}

/**
 * @param {{
 *   cwd: string;
 *   baseRef?: string;
 *   env?: NodeJS.ProcessEnv;
 * }} options
 * @returns {{ ok: true; ref: string; sha: string } | { ok: false; error: string }}
 */
export function resolveBaseRef({ cwd, baseRef, env = process.env }) {
	if (baseRef !== undefined) {
		const trimmed = baseRef.trim();
		const sha = resolveCommitSha(cwd, trimmed);
		if (!sha) {
			return {
				ok: false,
				error: `Supabase migration check failed: base ref "${trimmed}" (from --base-ref) could not be resolved. Fetch the base branch first (for example: git fetch --depth=1 origin main).`
			};
		}
		return { ok: true, ref: trimmed, sha };
	}

	if ((env.GITHUB_EVENT_NAME ?? '').trim() === 'push') {
		const githubEventBefore = (env.GITHUB_EVENT_BEFORE ?? '').trim();
		if (githubEventBefore && !HEX_COMMIT_SHA_PATTERN.test(githubEventBefore)) {
			return {
				ok: false,
				error: `Supabase migration check failed: invalid GITHUB_EVENT_BEFORE "${githubEventBefore}". Expected a 40- or 64-character lowercase hex commit SHA.`
			};
		}

		const pushBaseRef =
			!githubEventBefore || ZERO_COMMIT_SHA_PATTERN.test(githubEventBefore)
				? 'HEAD~1'
				: githubEventBefore;
		const sha = resolveCommitSha(cwd, pushBaseRef);
		if (!sha) {
			return {
				ok: false,
				error: `Supabase migration check failed: could not resolve push base ref "${pushBaseRef}". Deepen HEAD by two commits or fetch the prior commit first (for example: git fetch --no-tags --filter=blob:none --deepen=2 origin HEAD).`
			};
		}
		return { ok: true, ref: pushBaseRef, sha };
	}

	/** @type {string[]} */
	const candidates = [];
	const githubBaseRef = (env.GITHUB_BASE_REF ?? '').trim();
	if (githubBaseRef) {
		if (githubBaseRef.startsWith('-')) {
			return {
				ok: false,
				error: `Supabase migration check failed: invalid GITHUB_BASE_REF "${githubBaseRef}".`
			};
		}
		candidates.push(`origin/${githubBaseRef}`);
	}
	for (const fallback of ['origin/main', 'main']) {
		if (!candidates.includes(fallback)) {
			candidates.push(fallback);
		}
	}

	for (const candidate of candidates) {
		const sha = resolveCommitSha(cwd, candidate);
		if (sha) {
			return { ok: true, ref: candidate, sha };
		}
	}

	return {
		ok: false,
		error: `Supabase migration check failed: could not resolve a base ref (tried: ${candidates.join(', ')}). Fetch the base branch first (for example: git fetch --depth=1 origin main).`
	};
}

/**
 * @param {string} cwd
 * @param {string} commitSha
 * @returns {{ ok: true; entries: Map<string, string> } | { ok: false; error: string }}
 */
function readCommittedMigrationBlobs(cwd, commitSha) {
	const result = runGit(cwd, ['ls-tree', '-r', '-z', commitSha, '--', MIGRATIONS_SUBDIR]);
	if (!result.ok) {
		return {
			ok: false,
			error: `Supabase migration check failed: unable to inspect ${MIGRATIONS_SUBDIR} at ${commitSha}${result.stderr ? ` (${result.stderr})` : ''}.`
		};
	}

	/** @type {Map<string, string>} */
	const entries = new Map();
	const raw = result.stdout.toString('utf8');
	const prefix = `${MIGRATIONS_SUBDIR}/`;

	for (const record of raw.split('\0')) {
		if (!record) continue;
		const tabIndex = record.indexOf('\t');
		if (tabIndex === -1) continue;
		const metadata = record.slice(0, tabIndex);
		const filePath = record.slice(tabIndex + 1);
		const parts = metadata.split(' ');
		const oid = parts[2];
		if (!oid || !filePath.startsWith(prefix)) continue;
		const relativeName = filePath.slice(prefix.length);
		if (relativeName) {
			entries.set(relativeName, oid);
		}
	}

	return { ok: true, entries };
}

/**
 * @param {Buffer} content
 * @param {'sha1' | 'sha256'} algorithm
 * @returns {string}
 */
function hashGitBlob(content, algorithm) {
	return crypto
		.createHash(algorithm)
		.update(`blob ${content.byteLength}\0`)
		.update(content)
		.digest('hex');
}

/**
 * @param {Date} date
 * @returns {string}
 */
function formatUtcTimestamp14(date) {
	const year = String(date.getUTCFullYear()).padStart(4, '0');
	const month = String(date.getUTCMonth() + 1).padStart(2, '0');
	const day = String(date.getUTCDate()).padStart(2, '0');
	const hours = String(date.getUTCHours()).padStart(2, '0');
	const minutes = String(date.getUTCMinutes()).padStart(2, '0');
	const seconds = String(date.getUTCSeconds()).padStart(2, '0');
	return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

/**
 * @param {string} version
 * @returns {Date | null}
 */
export function parseUtcTimestamp14(version) {
	if (!/^\d{14}$/.test(version)) return null;
	const year = Number(version.slice(0, 4));
	const month = Number(version.slice(4, 6));
	const day = Number(version.slice(6, 8));
	const hours = Number(version.slice(8, 10));
	const minutes = Number(version.slice(10, 12));
	const seconds = Number(version.slice(12, 14));
	const date = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds));
	return formatUtcTimestamp14(date) === version ? date : null;
}

/**
 * @param {string} maxBaseVersion
 * @param {Date} now
 * @param {Set<string>} usedVersions
 * @returns {string}
 */
function suggestNextVersion(maxBaseVersion, now, usedVersions) {
	const nowVersion = formatUtcTimestamp14(now);
	const baseDate = nowVersion > maxBaseVersion ? now : parseUtcTimestamp14(maxBaseVersion);
	if (baseDate) {
		let nextMs = nowVersion > maxBaseVersion ? baseDate.getTime() : baseDate.getTime() + 1000;
		while (usedVersions.has(formatUtcTimestamp14(new Date(nextMs)))) {
			nextMs += 1000;
		}
		const formatted = formatUtcTimestamp14(new Date(nextMs));
		usedVersions.add(formatted);
		return formatted;
	}

	let candidate = BigInt(maxBaseVersion) + 1n;
	while (usedVersions.has(String(candidate).padStart(14, '0'))) {
		candidate += 1n;
	}
	const formatted = String(candidate).padStart(14, '0');
	usedVersions.add(formatted);
	return formatted;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnits(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Finds files newly added in `baseEntries` (not present in `prevBaseEntries`) that violate
 * migration naming, UTC timestamp, ordering, or uniqueness rules at `resolvedBase`.
 * Migrations present in `prevBaseEntries` are never recoverable.
 *
 * @param {Map<string, string>} baseEntries
 * @param {Map<string, string>} prevBaseEntries
 * @returns {Set<string>}
 */
function findRecoverableBrokenTipFiles(baseEntries, prevBaseEntries) {
	/** @type {Set<string>} */
	const prevBaseVersions = new Set();
	/** @type {string | null} */
	let maxPrevBaseVersion = null;
	for (const prevName of [...prevBaseEntries.keys()].sort(compareCodeUnits)) {
		const match = /^(\d{14})_/.exec(prevName);
		if (!match) continue;
		const version = match[1];
		if (parseUtcTimestamp14(version) === null) continue;
		prevBaseVersions.add(version);
		if (maxPrevBaseVersion === null || version > maxPrevBaseVersion) {
			maxPrevBaseVersion = version;
		}
	}

	/** @type {string[]} */
	const tipAddedFiles = [];
	/** @type {Map<string, number>} */
	const tipAddedVersionCounts = new Map();
	for (const baseName of [...baseEntries.keys()].sort(compareCodeUnits)) {
		if (prevBaseEntries.has(baseName)) continue;
		tipAddedFiles.push(baseName);
		if (!MIGRATION_FILENAME_PATTERN.test(baseName)) continue;
		const version = baseName.slice(0, 14);
		if (parseUtcTimestamp14(version) === null) continue;
		tipAddedVersionCounts.set(version, (tipAddedVersionCounts.get(version) ?? 0) + 1);
	}

	/** @type {Set<string>} */
	const recoverable = new Set();
	for (const tipName of tipAddedFiles) {
		if (!MIGRATION_FILENAME_PATTERN.test(tipName)) {
			recoverable.add(tipName);
			continue;
		}
		const version = tipName.slice(0, 14);
		if (parseUtcTimestamp14(version) === null) {
			recoverable.add(tipName);
			continue;
		}
		if (
			(maxPrevBaseVersion !== null && version <= maxPrevBaseVersion) ||
			prevBaseVersions.has(version) ||
			(tipAddedVersionCounts.get(version) ?? 0) > 1
		) {
			recoverable.add(tipName);
		}
	}

	return recoverable;
}

/**
 * @param {CheckMigrationsOptions} [options]
 * @returns {CheckMigrationsResult}
 */
export function checkSupabaseMigrations(options = {}) {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const env = options.env ?? process.env;
	const now = options.now ?? new Date();

	const topLevelResult = runGit(cwd, ['rev-parse', '--show-toplevel']);
	if (!topLevelResult.ok) {
		return {
			ok: false,
			headSha: null,
			baseRef: null,
			baseSha: null,
			mergeBaseSha: null,
			anchorRef: null,
			anchorSha: null,
			maxBaseVersion: null,
			migrationCount: 0,
			addedFiles: [],
			errors: ['Supabase migration check failed: current directory is not inside a Git repository.']
		};
	}
	const repoRoot = topLevelResult.stdout.toString('utf8').trim();
	const headSha = resolveCommitSha(repoRoot, 'HEAD');
	const isPushEvent =
		options.baseRef === undefined && (env.GITHUB_EVENT_NAME ?? '').trim() === 'push';

	const resolvedBase = resolveBaseRef({
		cwd: repoRoot,
		baseRef: options.baseRef,
		env
	});
	if (!resolvedBase.ok) {
		return {
			ok: false,
			headSha,
			baseRef: null,
			baseSha: null,
			mergeBaseSha: null,
			anchorRef: null,
			anchorSha: null,
			maxBaseVersion: null,
			migrationCount: 0,
			addedFiles: [],
			errors: [resolvedBase.error]
		};
	}

	const migrationsDir = path.join(repoRoot, MIGRATIONS_SUBDIR);
	if (!fs.existsSync(migrationsDir) || !fs.statSync(migrationsDir).isDirectory()) {
		return {
			ok: false,
			headSha,
			baseRef: resolvedBase.ref,
			baseSha: resolvedBase.sha,
			mergeBaseSha: null,
			anchorRef: null,
			anchorSha: null,
			maxBaseVersion: null,
			migrationCount: 0,
			addedFiles: [],
			errors: [`Supabase migration check failed: directory "${MIGRATIONS_SUBDIR}" does not exist.`]
		};
	}

	const objectFormatResult = runGit(repoRoot, ['rev-parse', '--show-object-format']);
	/** @type {'sha1' | 'sha256'} */
	const hashAlgorithm =
		objectFormatResult.ok && objectFormatResult.stdout.toString('utf8').trim() === 'sha256'
			? 'sha256'
			: 'sha1';

	const mergeBaseInput = headSha ?? 'HEAD';
	const mergeBaseResult = runGit(repoRoot, ['merge-base', mergeBaseInput, resolvedBase.sha]);
	const mergeBaseRaw = mergeBaseResult.ok ? mergeBaseResult.stdout.toString('utf8').trim() : '';
	const mergeBaseSha = mergeBaseRaw || null;
	const anchorSha = mergeBaseSha ?? resolvedBase.sha;
	const anchorLabel =
		anchorSha === resolvedBase.sha ? resolvedBase.ref : `merge-base(${resolvedBase.ref})`;

	const baseBlobsResult = readCommittedMigrationBlobs(repoRoot, resolvedBase.sha);
	if (!baseBlobsResult.ok) {
		return {
			ok: false,
			headSha,
			baseRef: resolvedBase.ref,
			baseSha: resolvedBase.sha,
			mergeBaseSha,
			anchorRef: anchorLabel,
			anchorSha,
			maxBaseVersion: null,
			migrationCount: 0,
			addedFiles: [],
			errors: [baseBlobsResult.error]
		};
	}
	const baseEntries = baseBlobsResult.entries;

	const anchorBlobsResult =
		anchorSha === resolvedBase.sha
			? baseBlobsResult
			: readCommittedMigrationBlobs(repoRoot, anchorSha);
	if (!anchorBlobsResult.ok) {
		return {
			ok: false,
			headSha,
			baseRef: resolvedBase.ref,
			baseSha: resolvedBase.sha,
			mergeBaseSha,
			anchorRef: anchorLabel,
			anchorSha,
			maxBaseVersion: null,
			migrationCount: 0,
			addedFiles: [],
			errors: [anchorBlobsResult.error]
		};
	}
	const anchorEntries = anchorBlobsResult.entries;

	/** @type {Set<string>} */
	let recoverableTipFiles = new Set();
	const prevBaseSha = resolveCommitSha(repoRoot, `${resolvedBase.sha}~1`);
	if (prevBaseSha) {
		const prevBaseBlobsResult = readCommittedMigrationBlobs(repoRoot, prevBaseSha);
		if (prevBaseBlobsResult.ok) {
			recoverableTipFiles = findRecoverableBrokenTipFiles(baseEntries, prevBaseBlobsResult.entries);
		}
	}
	const canRecoverTip = anchorSha === resolvedBase.sha && recoverableTipFiles.size > 0;

	/** @type {string[]} */
	const errors = [];
	const dirEntries = fs
		.readdirSync(migrationsDir, { withFileTypes: true })
		.sort((a, b) => compareCodeUnits(a.name, b.name));

	/** @type {Map<string, { oid: string; validName: boolean }>} */
	const workingFiles = new Map();
	/** @type {Map<string, string>} */
	const seenVersions = new Map();
	let hasNonFileMigrationEntry = false;

	for (const entry of dirEntries) {
		if (!entry.isFile()) {
			hasNonFileMigrationEntry = true;
			errors.push(
				`Invalid migration entry "${MIGRATIONS_SUBDIR}/${entry.name}": every entry in ${MIGRATIONS_SUBDIR}/ must be a regular SQL file matching ${MIGRATION_FILENAME_PATTERN}.`
			);
			continue;
		}

		const content = fs.readFileSync(path.join(migrationsDir, entry.name));
		const oid = hashGitBlob(content, hashAlgorithm);
		const matchesPattern = MIGRATION_FILENAME_PATTERN.test(entry.name);
		const version = matchesPattern ? entry.name.slice(0, 14) : '';
		const validTimestamp = matchesPattern && parseUtcTimestamp14(version) !== null;
		const validName = matchesPattern && validTimestamp;
		workingFiles.set(entry.name, { oid, validName });

		if (!matchesPattern) {
			errors.push(
				`Invalid migration filename "${MIGRATIONS_SUBDIR}/${entry.name}": must match ${MIGRATION_FILENAME_PATTERN} (for example: 20261128140000_describe_change.sql).`
			);
			continue;
		}

		if (!validTimestamp) {
			errors.push(
				`Invalid migration timestamp "${version}" in "${MIGRATIONS_SUBDIR}/${entry.name}": 14-digit prefix must be a valid UTC calendar timestamp (YYYYMMDDHHMMSS).`
			);
			continue;
		}
		const existingForVersion = seenVersions.get(version);
		if (existingForVersion) {
			errors.push(
				`Duplicate 14-digit migration version "${version}" in ${MIGRATIONS_SUBDIR}/: "${existingForVersion}" and "${entry.name}". Rename the new migration to a unique 14-digit UTC timestamp prefix.`
			);
		} else {
			seenVersions.set(version, entry.name);
		}
	}

	/** @type {string | null} */
	let maxBaseVersion = null;
	/** @type {string | null} */
	let maxBaseFile = null;
	for (const baseName of [...baseEntries.keys()].sort(compareCodeUnits)) {
		const match = /^(\d{14})_/.exec(baseName);
		if (!match) continue;
		const version = match[1];
		if (parseUtcTimestamp14(version) === null) continue;
		if (maxBaseVersion === null || version > maxBaseVersion) {
			maxBaseVersion = version;
			maxBaseFile = baseName;
		}
	}

	if (isPushEvent && (!headSha || resolvedBase.sha === headSha)) {
		errors.push(
			`Supabase migration check failed: push base ref "${resolvedBase.ref}" resolved to HEAD (${headSha ?? 'unknown'}); refusing to compare HEAD against itself.`
		);
	}

	/** @type {Map<string, string[]>} */
	const unclaimedAddedByOid = new Map();
	for (const [fileName, info] of workingFiles) {
		if (anchorEntries.has(fileName) || baseEntries.has(fileName)) continue;
		const bucket = unclaimedAddedByOid.get(info.oid);
		if (bucket) {
			bucket.push(fileName);
		} else {
			unclaimedAddedByOid.set(info.oid, [fileName]);
		}
	}

	/** @type {Set<string>} */
	const renameTargetFiles = new Set();
	/** @type {string[]} */
	const recoverableTipDeletions = [];

	for (const anchorName of [...anchorEntries.keys()].sort(compareCodeUnits)) {
		const anchorOid = anchorEntries.get(anchorName);
		if (!anchorOid) continue;
		const working = workingFiles.get(anchorName);
		if (!working) {
			const matchingAdded = unclaimedAddedByOid.get(anchorOid);
			const renamedTo = matchingAdded?.shift();
			const isRecoverableTip = canRecoverTip && recoverableTipFiles.has(anchorName);
			if (renamedTo) {
				if (isRecoverableTip) {
					// Permit forward rename of a broken tip migration with identical SQL;
					// leave renamedTo out of renameTargetFiles so addedFiles validates version > maxBaseVersion.
					continue;
				}
				renameTargetFiles.add(renamedTo);
				errors.push(
					`Renamed committed migration "${MIGRATIONS_SUBDIR}/${anchorName}" -> "${MIGRATIONS_SUBDIR}/${renamedTo}" (committed at ${anchorLabel}). Existing migrations on ${resolvedBase.ref} are immutable; restore "${anchorName}" and add a new forward migration instead.`
				);
			} else if (isRecoverableTip) {
				recoverableTipDeletions.push(anchorName);
			} else {
				errors.push(
					`Deleted committed migration "${MIGRATIONS_SUBDIR}/${anchorName}" (committed at ${anchorLabel}). Existing migrations on ${resolvedBase.ref} are immutable; restore "${anchorName}" and add a new forward migration instead.`
				);
			}
			continue;
		}
		if (working.oid !== anchorOid) {
			errors.push(
				`Edited committed migration "${MIGRATIONS_SUBDIR}/${anchorName}" (committed at ${anchorLabel}). Existing migrations on ${resolvedBase.ref} are immutable; revert "${anchorName}" and add a new forward migration instead.`
			);
		}
	}

	if (recoverableTipDeletions.length > 0) {
		let hasUnclaimedAddedFiles = false;
		for (const remaining of unclaimedAddedByOid.values()) {
			if (remaining.length > 0) {
				hasUnclaimedAddedFiles = true;
				break;
			}
		}
		if (hasUnclaimedAddedFiles) {
			for (const deletedTipName of recoverableTipDeletions) {
				errors.push(
					`Altered or replaced broken tip migration "${MIGRATIONS_SUBDIR}/${deletedTipName}" (committed at ${anchorLabel}). Recover a broken tip migration either by renaming it with identical SQL to a version after ${maxBaseVersion ?? 'base'} (git mv) or by reverting it cleanly without adding modified migrations (git revert).`
				);
			}
		}
	}

	for (const baseName of [...baseEntries.keys()].sort(compareCodeUnits)) {
		if (anchorEntries.has(baseName)) continue;
		const baseOid = baseEntries.get(baseName);
		const working = workingFiles.get(baseName);
		if (baseOid && working && working.oid !== baseOid) {
			errors.push(
				`Edited committed migration "${MIGRATIONS_SUBDIR}/${baseName}" (differs from ${resolvedBase.ref}). Existing migrations on ${resolvedBase.ref} are immutable; revert or rename your new migration to a version after ${maxBaseVersion ?? 'base'}.`
			);
		}
	}

	/** @type {string[]} */
	const addedFiles = [];
	for (const [fileName, info] of workingFiles) {
		if (anchorEntries.has(fileName) || baseEntries.has(fileName)) continue;
		if (renameTargetFiles.has(fileName)) continue;
		addedFiles.push(fileName);
		if (!info.validName || maxBaseVersion === null) continue;

		const version = fileName.slice(0, 14);
		if (version <= maxBaseVersion) {
			const usedVersions = new Set(seenVersions.keys());
			for (const baseName of baseEntries.keys()) {
				const match = /^(\d{14})_/.exec(baseName);
				if (match) usedVersions.add(match[1]);
			}
			const suggestedVersion = suggestNextVersion(maxBaseVersion, now, usedVersions);
			seenVersions.set(suggestedVersion, fileName);
			const suffix = fileName.slice(15);
			errors.push(
				`Out-of-order migration "${MIGRATIONS_SUBDIR}/${fileName}": version ${version} must be strictly greater than ${maxBaseVersion} ("${MIGRATIONS_SUBDIR}/${maxBaseFile}" on ${resolvedBase.ref}). Rename it to a newer 14-digit UTC timestamp prefix, for example: git mv ${MIGRATIONS_SUBDIR}/${fileName} ${MIGRATIONS_SUBDIR}/${suggestedVersion}_${suffix}`
			);
		}
	}

	if (!isPushEvent && mergeBaseSha !== null && mergeBaseSha !== resolvedBase.sha) {
		let hasMigrationChanges = hasNonFileMigrationEntry;
		if (!hasMigrationChanges) {
			if (workingFiles.size !== anchorEntries.size) {
				hasMigrationChanges = true;
			} else {
				for (const [anchorName, anchorOid] of anchorEntries) {
					const working = workingFiles.get(anchorName);
					if (!working || working.oid !== anchorOid) {
						hasMigrationChanges = true;
						break;
					}
				}
			}
		}
		if (hasMigrationChanges) {
			errors.push(
				`Branch modifies ${MIGRATIONS_SUBDIR}/ while behind ${resolvedBase.ref} (merge-base ${mergeBaseSha} != ${resolvedBase.sha}). Update your branch against ${resolvedBase.ref} before running migration checks or merging.`
			);
		}
	}

	return {
		ok: errors.length === 0,
		headSha,
		baseRef: resolvedBase.ref,
		baseSha: resolvedBase.sha,
		mergeBaseSha,
		anchorRef: anchorLabel,
		anchorSha,
		maxBaseVersion,
		migrationCount: workingFiles.size,
		addedFiles,
		errors
	};
}

/**
 * @param {string[]} argv
 * @param {{
 *   cwd?: string;
 *   env?: NodeJS.ProcessEnv;
 *   now?: Date;
 *   stdout?: (line: string) => void;
 *   stderr?: (line: string) => void;
 * }} [options]
 * @returns {number}
 */
export function runCli(argv, options = {}) {
	const writeStdout = options.stdout ?? ((line) => console.log(line));
	const writeStderr = options.stderr ?? ((line) => console.error(line));

	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		writeStderr(parsed.error);
		return 1;
	}

	const result = checkSupabaseMigrations({
		cwd: options.cwd,
		baseRef: parsed.value.baseRef,
		env: options.env,
		now: options.now
	});

	if (!result.ok) {
		for (const error of result.errors) {
			writeStderr(`✖ ${error}`);
		}
		return 1;
	}

	/** @type {string[]} */
	const details = [];
	if (result.addedFiles.length > 0) {
		details.push(`${result.addedFiles.length} new after ${result.baseRef}`);
	}
	if (result.headSha) {
		details.push(`HEAD ${result.headSha}`);
	}
	if (result.baseSha) {
		details.push(`base ${result.baseSha}`);
	}
	details.push(
		result.mergeBaseSha
			? `merge-base ${result.mergeBaseSha}`
			: `merge-base none [anchor ${result.anchorSha ?? 'unknown'}]`
	);
	if (result.maxBaseVersion) {
		details.push(`max base version ${result.maxBaseVersion}`);
	}
	const detailSuffix = details.length > 0 ? ` (${details.join('; ')})` : '';
	writeStdout(
		`✔ Verified ${result.migrationCount} Supabase migrations against ${result.baseRef}${detailSuffix}.`
	);
	return 0;
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	process.exitCode = runCli(process.argv.slice(2));
}
