import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PRETTIER_BIN = './node_modules/prettier/bin/prettier.cjs';
export const ESLINT_BIN = './node_modules/eslint/bin/eslint.js';
export const SVELTE_HEAP_LIMIT_MB = 4096;

const ZERO_COMMIT_SHA_PATTERN = /^0{40,64}$/;
const SVELTE_FILE_PATTERN = /\.svelte(?:\.[cm]?[jt]s)?$/;
const SCRIPT_FILE_PATTERN = /\.[cm]?[jt]s$/;
const FILE_BATCH_SIZE = 200;

/**
 * @typedef {{
 *   localRef: string;
 *   localSha: string;
 *   remoteRef: string;
 *   remoteSha: string;
 *   isDelete: boolean;
 * }} PrePushUpdate
 */

/**
 * @typedef {{
 *   prettierFiles: string[];
 *   eslintScriptFiles: string[];
 *   eslintSvelteFiles: string[];
 *   runMigrationsCheck: boolean;
 *   runFarinCheck: boolean;
 * }} PreCommitPlan
 */

/**
 * @typedef {{
 *   command: string;
 *   args: string[];
 *   cwd: string;
 *   env: NodeJS.ProcessEnv;
 * }} CommandSpec
 */

/**
 * @typedef {(spec: CommandSpec) => number} CommandRunner
 */

/**
 * @typedef {{
 *   cwd?: string;
 *   env?: NodeJS.ProcessEnv;
 *   runCommand?: CommandRunner;
 * }} HookExecutionOptions
 */

/**
 * Splits a list of items into fixed-size chunks to stay within OS argv limits.
 *
 * @template T
 * @param {T[]} items
 * @param {number} [size]
 * @returns {T[][]}
 */
function chunkItems(items, size = FILE_BATCH_SIZE) {
	/** @type {T[][]} */
	const chunks = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}

/**
 * Returns the platform-appropriate npm executable name.
 *
 * @returns {string}
 */
function getNpmCommand() {
	return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

const HOOK_GIT_ENV_KEYS = new Set([
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_PREFIX',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_COMMON_DIR',
	'GIT_QUARANTINE_PATH',
	'GIT_NAMESPACE',
	'GIT_REFLOG_ACTION'
]);

/**
 * Drops repository-pointing variables that git exports to hooks, so nested `git init` or
 * `git clone` calls in check commands cannot rewrite the real repository's config.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function stripHookGitEnv(env = process.env) {
	return Object.fromEntries(
		Object.entries(env).filter(
			([key]) => !HOOK_GIT_ENV_KEYS.has(key) && !key.startsWith('GIT_PUSH_OPTION_')
		)
	);
}

/**
 * @param {CommandSpec} spec
 * @returns {number}
 */
function defaultRunCommand(spec) {
	const result = spawnSync(spec.command, spec.args, {
		cwd: spec.cwd,
		env: spec.env,
		stdio: 'inherit'
	});
	if (result.error) {
		console.error(`Failed to run ${spec.command}: ${result.error.message}`);
		return 1;
	}
	return result.status ?? 1;
}

/**
 * Runs a git command and captures NUL-delimited output lines.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: true; items: string[] } | { ok: false; stderr: string }}
 */
function gitNullList(cwd, args, env) {
	const result = spawnSync('git', args, {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});
	if (result.error) {
		return { ok: false, stderr: result.error.message };
	}
	if (result.status !== 0) {
		return { ok: false, stderr: (result.stderr ?? '').trim() };
	}
	const items = (result.stdout ?? '')
		.split('\0')
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return { ok: true, items };
}

const WORKFLOW_FILE_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

/**
 * Checks whether a path is related to Farin container/deployer configuration.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isFarinDeployPath(filePath) {
	const normalized = filePath.replaceAll('\\', '/');
	return normalized === '.dockerignore' || normalized.startsWith('ops/farin/');
}

/**
 * Checks whether a path is validated by `scripts/check-farin.mjs` (Farin deployment files,
 * GitHub Actions workflows, shell scripts, Git hooks, or the validator script itself).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isFarinRelevantPath(filePath) {
	const normalized = filePath.replaceAll('\\', '/');
	return (
		isFarinDeployPath(normalized) ||
		WORKFLOW_FILE_PATTERN.test(normalized) ||
		normalized.endsWith('.sh') ||
		normalized.startsWith('.githooks/') ||
		normalized === 'scripts/check-farin.mjs'
	);
}

/**
 * Checks whether a path is inside `supabase/migrations/`.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isMigrationPath(filePath) {
	return filePath.replaceAll('\\', '/').startsWith('supabase/migrations/');
}

/**
 * Partitions staged file paths into Prettier, ESLint (JS/TS vs Svelte), migration, and Farin check sets.
 *
 * @param {string[]} allStagedFiles
 * @param {string[]} existingStagedFiles
 * @returns {PreCommitPlan}
 */
export function partitionStagedFiles(allStagedFiles, existingStagedFiles) {
	/** @type {string[]} */
	const prettierFiles = [];
	/** @type {string[]} */
	const eslintScriptFiles = [];
	/** @type {string[]} */
	const eslintSvelteFiles = [];

	for (const file of existingStagedFiles) {
		const normalized = file.replaceAll('\\', '/');
		prettierFiles.push(normalized);
		if (SVELTE_FILE_PATTERN.test(normalized)) {
			eslintSvelteFiles.push(normalized);
		} else if (SCRIPT_FILE_PATTERN.test(normalized)) {
			eslintScriptFiles.push(normalized);
		}
	}

	return {
		prettierFiles,
		eslintScriptFiles,
		eslintSvelteFiles,
		runMigrationsCheck: allStagedFiles.some(isMigrationPath),
		runFarinCheck: allStagedFiles.some(isFarinRelevantPath)
	};
}

/**
 * Parses `pre-push` stdin lines (`<local-ref> <local-sha> <remote-ref> <remote-sha>`).
 *
 * @param {string} stdinText
 * @returns {PrePushUpdate[]}
 */
export function parsePrePushUpdates(stdinText) {
	/** @type {PrePushUpdate[]} */
	const updates = [];
	for (const rawLine of stdinText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split(/\s+/);
		if (parts.length < 4) continue;
		const [localRef, localSha, remoteRef, remoteSha] = parts;
		const isDelete = localRef === '(delete)' || ZERO_COMMIT_SHA_PATTERN.test(localSha);
		updates.push({
			localRef,
			localSha,
			remoteRef,
			remoteSha,
			isDelete
		});
	}
	return updates;
}

/**
 * Resolves the repository root from `git rev-parse --show-toplevel`, falling back to `cwd`.
 *
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveRepoRoot(cwd, env) {
	const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});
	if (!result.error && result.status === 0) {
		const topLevel = (result.stdout ?? '').trim();
		if (topLevel) {
			return path.resolve(topLevel);
		}
	}
	return path.resolve(cwd);
}

/**
 * Resolves whether a commit object exists in the local Git database.
 *
 * @param {string} repoRoot
 * @param {string} ref
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
function hasCommit(repoRoot, ref, env) {
	if (!ref || ZERO_COMMIT_SHA_PATTERN.test(ref)) return false;
	const result = spawnSync('git', ['cat-file', '-e', `${ref}^{commit}`], {
		cwd: repoRoot,
		env,
		stdio: ['ignore', 'ignore', 'ignore']
	});
	return !result.error && result.status === 0;
}

/**
 * Collects changed file paths across all non-delete `pre-push` ref updates.
 *
 * @param {string} repoRoot
 * @param {PrePushUpdate[]} updates
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function collectPushedChangedFiles(repoRoot, updates, env) {
	/** @type {Set<string>} */
	const changedFiles = new Set();

	for (const update of updates) {
		if (update.isDelete) continue;

		if (hasCommit(repoRoot, update.remoteSha, env)) {
			const diff = gitNullList(
				repoRoot,
				['diff', '--name-only', '-z', `${update.remoteSha}..${update.localSha}`],
				env
			);
			if (diff.ok) {
				for (const file of diff.items) changedFiles.add(file);
				continue;
			}
		}

		let compared = false;
		for (const baseCandidate of ['origin/main', 'main']) {
			if (!hasCommit(repoRoot, baseCandidate, env)) continue;
			const mergeBase = spawnSync('git', ['merge-base', update.localSha, baseCandidate], {
				cwd: repoRoot,
				env,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe']
			});
			if (!mergeBase.error && mergeBase.status === 0) {
				const baseSha = (mergeBase.stdout ?? '').trim();
				if (baseSha) {
					const diff = gitNullList(
						repoRoot,
						['diff', '--name-only', '-z', `${baseSha}..${update.localSha}`],
						env
					);
					if (diff.ok) {
						for (const file of diff.items) changedFiles.add(file);
						compared = true;
						break;
					}
				}
			}
		}

		if (!compared) {
			const diffTree = gitNullList(
				repoRoot,
				['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-z', update.localSha],
				env
			);
			if (diffTree.ok) {
				for (const file of diffTree.items) changedFiles.add(file);
			}
		}
	}

	return [...changedFiles];
}

/**
 * Resolves the absolute `.git` directory for `repoRoot` (supporting linked worktrees).
 *
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: true; gitDir: string } | { ok: false; stderr: string }}
 */
function resolveAbsoluteGitDir(repoRoot, env) {
	const result = spawnSync('git', ['rev-parse', '--absolute-git-dir'], {
		cwd: repoRoot,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});
	if (result.error) {
		return { ok: false, stderr: result.error.message };
	}
	if (result.status !== 0) {
		return { ok: false, stderr: (result.stderr ?? '').trim() };
	}
	const gitDir = (result.stdout ?? '').trim();
	if (!gitDir) {
		return { ok: false, stderr: 'git rev-parse --absolute-git-dir returned an empty path' };
	}
	return { ok: true, gitDir: path.resolve(repoRoot, gitDir) };
}

/**
 * Links workspace tool directories (such as `node_modules` and `.svelte-kit`) into a snapshot
 * directory when present in `repoRoot`.
 *
 * @param {string} repoRoot
 * @param {string} snapshotDir
 */
function linkSnapshotDependencies(repoRoot, snapshotDir) {
	for (const entryName of ['node_modules', '.svelte-kit']) {
		const sourcePath = path.join(repoRoot, entryName);
		const targetPath = path.join(snapshotDir, entryName);
		if (fs.existsSync(sourcePath) && !fs.existsSync(targetPath)) {
			fs.symlinkSync(sourcePath, targetPath, 'junction');
		}
	}
}

/**
 * Executes the `pre-commit` hook checks on staged files in an isolated Git index snapshot.
 *
 * @param {HookExecutionOptions} [options]
 * @returns {number}
 */
export function runPreCommit(options = {}) {
	const env = options.env ?? process.env;
	const childEnv = stripHookGitEnv(env);
	const repoRoot = resolveRepoRoot(options.cwd ?? process.cwd(), env);
	const runCommand = options.runCommand ?? defaultRunCommand;

	const allStagedResult = gitNullList(repoRoot, ['diff', '--cached', '--name-only', '-z'], env);
	if (!allStagedResult.ok) {
		console.error(`pre-commit: failed to list staged files: ${allStagedResult.stderr}`);
		return 1;
	}
	if (allStagedResult.items.length === 0) {
		return 0;
	}

	const existingStagedResult = gitNullList(
		repoRoot,
		['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
		env
	);
	if (!existingStagedResult.ok) {
		console.error(
			`pre-commit: failed to list modified staged files: ${existingStagedResult.stderr}`
		);
		return 1;
	}

	const unmergedResult = gitNullList(repoRoot, ['ls-files', '-u', '-z'], env);
	if (!unmergedResult.ok) {
		console.error(`pre-commit: failed to check unmerged index entries: ${unmergedResult.stderr}`);
		return 1;
	}
	if (unmergedResult.items.length > 0) {
		console.error(
			'pre-commit: cannot validate staged Git index snapshot with unmerged conflict entries.'
		);
		return 1;
	}

	const plan = partitionStagedFiles(allStagedResult.items, existingStagedResult.items);

	const gitDirResult = resolveAbsoluteGitDir(repoRoot, env);
	if (!gitDirResult.ok) {
		console.error(`pre-commit: failed to resolve Git directory: ${gitDirResult.stderr}`);
		return 1;
	}

	const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-pre-commit-'));
	try {
		const snapshotPrefix = snapshotDir.endsWith(path.sep)
			? snapshotDir
			: `${snapshotDir}${path.sep}`;
		const checkoutResult = spawnSync(
			'git',
			['checkout-index', '--all', '--force', `--prefix=${snapshotPrefix}`],
			{
				cwd: repoRoot,
				env,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe']
			}
		);
		if (checkoutResult.error || checkoutResult.status !== 0) {
			const detail = checkoutResult.error
				? checkoutResult.error.message
				: (checkoutResult.stderr ?? '').trim();
			console.error(`pre-commit: failed to materialize staged Git index snapshot: ${detail}`);
			return 1;
		}

		linkSnapshotDependencies(repoRoot, snapshotDir);

		for (const batch of chunkItems(plan.prettierFiles)) {
			const status = runCommand({
				command: process.execPath,
				args: [PRETTIER_BIN, '--check', '--ignore-unknown', ...batch],
				cwd: snapshotDir,
				env: childEnv
			});
			if (status !== 0) return status;
		}

		for (const batch of chunkItems(plan.eslintScriptFiles)) {
			const status = runCommand({
				command: process.execPath,
				args: [ESLINT_BIN, '--max-warnings=0', '--no-warn-ignored', ...batch],
				cwd: snapshotDir,
				env: childEnv
			});
			if (status !== 0) return status;
		}

		for (const batch of chunkItems(plan.eslintSvelteFiles)) {
			const status = runCommand({
				command: process.execPath,
				args: [
					`--max-old-space-size=${SVELTE_HEAP_LIMIT_MB}`,
					ESLINT_BIN,
					'--max-warnings=0',
					'--no-warn-ignored',
					...batch
				],
				cwd: snapshotDir,
				env: childEnv
			});
			if (status !== 0) return status;
		}

		if (plan.runMigrationsCheck) {
			const status = runCommand({
				command: process.execPath,
				args: ['scripts/check-supabase-migrations.mjs'],
				cwd: snapshotDir,
				env: {
					...childEnv,
					GIT_DIR: gitDirResult.gitDir,
					GIT_WORK_TREE: snapshotDir
				}
			});
			if (status !== 0) return status;
		}

		if (plan.runFarinCheck) {
			const status = runCommand({
				command: process.execPath,
				args: ['scripts/check-farin.mjs'],
				cwd: snapshotDir,
				env: childEnv
			});
			if (status !== 0) return status;
		}

		return 0;
	} finally {
		fs.rmSync(snapshotDir, { recursive: true, force: true });
	}
}

/**
 * Executes the `pre-push` hook checks for non-delete branch updates.
 *
 * @param {HookExecutionOptions & { stdinText?: string }} [options]
 * @returns {number}
 */
export function runPrePush(options = {}) {
	const env = options.env ?? process.env;
	const childEnv = stripHookGitEnv(env);
	const repoRoot = resolveRepoRoot(options.cwd ?? process.cwd(), env);
	const runCommand = options.runCommand ?? defaultRunCommand;
	const stdinText = options.stdinText ?? '';

	const updates = parsePrePushUpdates(stdinText);
	if (updates.length > 0 && updates.every((update) => update.isDelete)) {
		return 0;
	}

	const npmCommand = getNpmCommand();

	const checkStatus = runCommand({
		command: npmCommand,
		args: ['run', 'check'],
		cwd: repoRoot,
		env: childEnv
	});
	if (checkStatus !== 0) return checkStatus;

	const migrationsStatus = runCommand({
		command: npmCommand,
		args: ['run', 'check:migrations'],
		cwd: repoRoot,
		env: childEnv
	});
	if (migrationsStatus !== 0) return migrationsStatus;

	const nonDeleteUpdates = updates.filter((update) => !update.isDelete);
	const pushedFiles =
		nonDeleteUpdates.length > 0 ? collectPushedChangedFiles(repoRoot, nonDeleteUpdates, env) : [];
	if (pushedFiles.some(isFarinRelevantPath)) {
		const farinCheckStatus = runCommand({
			command: npmCommand,
			args: ['run', 'check:farin'],
			cwd: repoRoot,
			env: childEnv
		});
		if (farinCheckStatus !== 0) return farinCheckStatus;
	}
	if (pushedFiles.some(isFarinDeployPath)) {
		const farinStatus = runCommand({
			command: npmCommand,
			args: ['run', 'test:farin'],
			cwd: repoRoot,
			env: childEnv
		});
		if (farinStatus !== 0) return farinStatus;
	}

	return 0;
}

/**
 * Reads all data from stdin when it is not attached to an interactive TTY.
 *
 * @returns {string}
 */
function readStdinIfPiped() {
	if (process.stdin.isTTY) {
		return '';
	}
	try {
		return fs.readFileSync(0, 'utf8');
	} catch {
		return '';
	}
}

/**
 * @param {string[]} argv
 * @param {HookExecutionOptions & { stdinText?: string }} [options]
 * @returns {number}
 */
export function runCli(argv, options = {}) {
	const hookName = argv[0];
	if (hookName === 'pre-commit') {
		return runPreCommit(options);
	}
	if (hookName === 'pre-push') {
		const stdinText = options.stdinText ?? readStdinIfPiped();
		return runPrePush({ ...options, stdinText });
	}
	console.error(`Unknown Git hook "${hookName ?? ''}". Expected "pre-commit" or "pre-push".`);
	return 1;
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	process.exitCode = runCli(process.argv.slice(2));
}
