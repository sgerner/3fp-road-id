import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const FARIN_STAGED_RUNTIME_ENV_VAR = 'FARIN_STAGED_RUNTIME_DIR';

/**
 * Canonical runtime targets copied into `/app` in the `runtime` stage of `ops/farin/Dockerfile`.
 */
export const STAGED_RUNTIME_TARGETS = Object.freeze([
	'./build',
	'./node_modules',
	'./package.json',
	'./docs/3ftwiki'
]);

/**
 * Convert a single `.dockerignore` glob pattern into a RegExp matching a normalized POSIX path.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
	const cleaned = pattern.replace(/^\/+|\/+$/g, '');
	let regex = '^';
	for (let i = 0; i < cleaned.length; i += 1) {
		const ch = cleaned[i];
		if (ch === '*') {
			if (cleaned[i + 1] === '*') {
				if (cleaned[i + 2] === '/') {
					regex += '(?:.+/)?';
					i += 2;
				} else {
					regex += '.*';
					i += 1;
				}
			} else {
				regex += '[^/]*';
			}
		} else if (ch === '?') {
			regex += '[^/]';
		} else if ('\\.^$+()[]{}|'.includes(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += '(?:$|/)';
	return new RegExp(regex);
}

/**
 * Evaluate whether a repository-relative POSIX path is ignored by `.dockerignore` rules,
 * honoring BuildKit parent-directory pruning and `!` negations.
 *
 * @param {readonly string[]} rawLines
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isDockerIgnored(rawLines, relativePath) {
	const rules = rawLines
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'))
		.map((line) => {
			const negated = line.startsWith('!');
			const body = (negated ? line.slice(1) : line).trim();
			return { negated, regex: globToRegExp(body) };
		});

	const segments = relativePath.replace(/^\/+|\/+$/g, '').split('/');
	let prefix = '';
	for (let idx = 0; idx < segments.length; idx += 1) {
		prefix = prefix ? `${prefix}/${segments[idx]}` : segments[idx];
		let ignored = false;
		for (const rule of rules) {
			if (rule.regex.test(prefix)) {
				ignored = !rule.negated;
			}
		}
		if (ignored && idx < segments.length - 1) {
			return true;
		}
		if (idx === segments.length - 1) {
			return ignored;
		}
	}
	return false;
}

/**
 * Copy allowed `docs/3ftwiki` archive files into `stagedRoot/docs/3ftwiki`, excluding
 * paths matched by `.dockerignore` (such as `.md`, `.html`, and `.json`).
 *
 * @param {string} repoRoot
 * @param {string} stagedRoot
 * @param {readonly string[]} dockerignoreLines
 */
export async function copyAllowedWikiArchiveAssets(repoRoot, stagedRoot, dockerignoreLines) {
	const sourceWikiRoot = join(repoRoot, 'docs/3ftwiki');
	const targetWikiRoot = join(stagedRoot, 'docs/3ftwiki');
	assert.ok(existsSync(sourceWikiRoot), `Missing docs/3ftwiki directory in ${repoRoot}.`);
	await mkdir(targetWikiRoot, { recursive: true });

	/**
	 * @param {string} absDir
	 * @param {string} relPosixDir
	 */
	async function walk(absDir, relPosixDir) {
		const entries = await readdir(absDir, { withFileTypes: true });
		for (const entry of entries) {
			const relPosixPath = posix.join(relPosixDir, entry.name);
			if (isDockerIgnored(dockerignoreLines, relPosixPath)) {
				continue;
			}
			const sourcePath = join(absDir, entry.name);
			const targetPath = join(stagedRoot, ...relPosixPath.split('/'));
			if (entry.isDirectory()) {
				await mkdir(targetPath, { recursive: true });
				await walk(sourcePath, relPosixPath);
			} else if (entry.isFile()) {
				await mkdir(dirname(targetPath), { recursive: true });
				await cp(sourcePath, targetPath);
			}
		}
	}

	await walk(sourceWikiRoot, 'docs/3ftwiki');
}

/**
 * Apply `chmod -R a-w,a+rX` semantics to a directory tree.
 *
 * @param {string} targetDir
 */
export async function applyReadOnlyTree(targetDir) {
	try {
		execFileSync('chmod', ['-R', 'a-w,a+rX', targetDir], { stdio: 'pipe' });
		return;
	} catch {
		// Fall back to post-order fs.chmod if external chmod is unavailable.
	}

	/** @param {string} currentPath */
	async function walkPostOrder(currentPath) {
		const info = await lstat(currentPath);
		if (info.isSymbolicLink()) return;
		if (info.isDirectory()) {
			const entries = await readdir(currentPath);
			for (const name of entries) {
				await walkPostOrder(join(currentPath, name));
			}
			await chmod(currentPath, 0o555);
		} else {
			const execBits = info.mode & 0o111 ? 0o111 : 0;
			await chmod(currentPath, 0o444 | execBits);
		}
	}

	await walkPostOrder(targetDir);
}

/**
 * Recursively restore owner write permissions on a staged directory tree before `rm`
 * so read-only (`0555` / `0444`) paths never trigger `EACCES` during cleanup.
 *
 * @param {string} targetDir
 */
export async function restoreWritePermissions(targetDir) {
	/** @param {string} currentPath */
	async function walkPreOrder(currentPath) {
		let info;
		try {
			info = await lstat(currentPath);
		} catch (error) {
			if (error?.code === 'ENOENT') return;
			throw error;
		}
		if (info.isSymbolicLink()) return;
		if (info.isDirectory()) {
			await chmod(currentPath, 0o700);
			const entries = await readdir(currentPath);
			for (const name of entries) {
				await walkPreOrder(join(currentPath, name));
			}
		} else {
			await chmod(currentPath, 0o600);
		}
	}

	await walkPreOrder(targetDir);
}

/**
 * Inspect a staged runtime directory and verify isolation, permissions, runtime target parity,
 * and pruned `devDependencies`.
 *
 * @param {string} stagedRoot
 * @param {string} [repoRoot]
 */
export async function assertStagedRuntimeLayout(stagedRoot, repoRoot = DEFAULT_REPO_ROOT) {
	const resolvedRepoRoot = realpathSync(resolve(repoRoot));
	const resolvedStagedRoot = realpathSync(resolve(stagedRoot));
	assert.notEqual(
		resolvedStagedRoot,
		resolvedRepoRoot,
		'Staged runtime directory must not equal repository root.'
	);
	assert.equal(
		resolvedStagedRoot.startsWith(`${resolvedRepoRoot}${sep}`),
		false,
		`Staged runtime directory must live outside repository checkout (${resolvedStagedRoot}).`
	);

	const rootMode = statSync(resolvedStagedRoot).mode & 0o777;
	assert.equal(
		rootMode,
		0o555,
		`Expected staged runtime root mode 0555, got 0${rootMode.toString(8)}`
	);

	const topEntries = (await readdir(resolvedStagedRoot)).sort();
	assert.deepEqual(
		topEntries,
		['build', 'docs', 'node_modules', 'package.json'],
		'Staged runtime root must contain only build, docs, node_modules, and package.json.'
	);

	const docsEntries = (await readdir(join(resolvedStagedRoot, 'docs'))).sort();
	assert.deepEqual(
		docsEntries,
		['3ftwiki'],
		'Staged docs/ directory must contain only docs/3ftwiki.'
	);

	for (const relTarget of STAGED_RUNTIME_TARGETS) {
		const absTarget = join(resolvedStagedRoot, relTarget);
		assert.equal(existsSync(absTarget), true, `Missing staged runtime target ${relTarget}.`);
	}

	assert.equal(
		existsSync(join(resolvedStagedRoot, 'build/index.js')),
		true,
		'Missing build/index.js inside staged runtime.'
	);
	assert.equal(
		existsSync(join(resolvedStagedRoot, 'node_modules/.vite')),
		false,
		'Expected node_modules/.vite to be absent from staged runtime.'
	);
	assert.equal(
		existsSync(join(resolvedStagedRoot, 'package-lock.json')),
		false,
		'Expected package-lock.json to be absent from staged runtime.'
	);

	const wikiStat = statSync(join(resolvedStagedRoot, 'docs/3ftwiki'));
	assert.equal(
		wikiStat.mode & 0o222,
		0,
		`Expected staged docs/3ftwiki to be non-writable, got 0${(wikiStat.mode & 0o777).toString(8)}`
	);

	const pkgJson = JSON.parse(readFileSync(join(resolvedRepoRoot, 'package.json'), 'utf8'));
	const pkgLockPath = join(resolvedRepoRoot, 'package-lock.json');
	const pkgLock = existsSync(pkgLockPath) ? JSON.parse(readFileSync(pkgLockPath, 'utf8')) : null;
	const devDeps = Object.keys(pkgJson.devDependencies ?? {});
	for (const devDep of devDeps) {
		const lockEntry = pkgLock?.packages?.[`node_modules/${devDep}`];
		// Skip packages that are also kept by runtime peer/direct dependencies in package-lock.json (dev !== true).
		if (pkgLock && lockEntry && lockEntry.dev !== true) {
			continue;
		}
		assert.equal(
			existsSync(join(resolvedStagedRoot, 'node_modules', ...devDep.split('/'))),
			false,
			`Expected pruned staged node_modules to omit devDependency "${devDep}".`
		);
	}
}

/**
 * Create a temporary pruned, read-only runtime directory matching `ops/farin/Dockerfile`
 * outside the repository checkout, invoke `fn(stagedRoot)`, and clean up safely.
 *
 * @template T
 * @param {(stagedRoot: string) => Promise<T> | T} fn
 * @param {{
 *   repoRoot?: string;
 *   env?: NodeJS.ProcessEnv;
 * }} [options]
 * @returns {Promise<T>}
 */
export async function withStagedNodeRuntime(fn, options = {}) {
	const repoRoot = realpathSync(resolve(options.repoRoot ?? DEFAULT_REPO_ROOT));
	const env = options.env ?? process.env;

	const buildEntrypoint = join(repoRoot, 'build/index.js');
	if (!existsSync(buildEntrypoint)) {
		throw new Error(
			'Missing build/index.js. Run "DEPLOY_TARGET=node npm run build" before "npm run test:node-server".'
		);
	}
	assert.ok(
		existsSync(join(repoRoot, 'node_modules')),
		`Missing node_modules in ${repoRoot}. Run "npm ci" first.`
	);
	assert.ok(existsSync(join(repoRoot, 'package.json')), `Missing package.json in ${repoRoot}.`);
	assert.ok(
		existsSync(join(repoRoot, 'package-lock.json')),
		`Missing package-lock.json in ${repoRoot}.`
	);

	const dockerignorePath = join(repoRoot, '.dockerignore');
	const dockerignoreLines = existsSync(dockerignorePath)
		? readFileSync(dockerignorePath, 'utf8').split(/\r?\n/)
		: [];

	const rawStagedRoot = await mkdtemp(join(tmpdir(), '3fp-farin-runtime-'));
	const stagedRoot = realpathSync(rawStagedRoot);

	try {
		await cp(join(repoRoot, 'build'), join(stagedRoot, 'build'), {
			recursive: true,
			verbatimSymlinks: true
		});
		await cp(join(repoRoot, 'node_modules'), join(stagedRoot, 'node_modules'), {
			recursive: true,
			verbatimSymlinks: true,
			filter: (sourcePath) => {
				const base = basename(sourcePath);
				return base !== '.vite' && !base.startsWith('.vite-');
			}
		});
		await cp(join(repoRoot, 'package.json'), join(stagedRoot, 'package.json'));
		await cp(join(repoRoot, 'package-lock.json'), join(stagedRoot, 'package-lock.json'));
		if (existsSync(join(repoRoot, '.npmrc'))) {
			await cp(join(repoRoot, '.npmrc'), join(stagedRoot, '.npmrc'));
		}
		await copyAllowedWikiArchiveAssets(repoRoot, stagedRoot, dockerignoreLines);

		execFileSync('npm', ['prune', '--omit=dev', '--no-audit', '--no-fund'], {
			cwd: stagedRoot,
			env: {
				...env,
				NODE_ENV: 'production'
			},
			stdio: ['ignore', 'pipe', 'pipe']
		});

		await rm(join(stagedRoot, 'node_modules/.vite'), { recursive: true, force: true });
		await rm(join(stagedRoot, 'package-lock.json'), { force: true });
		await rm(join(stagedRoot, '.npmrc'), { force: true });

		await applyReadOnlyTree(join(stagedRoot, 'docs/3ftwiki'));
		await chmod(stagedRoot, 0o555);

		await assertStagedRuntimeLayout(stagedRoot, repoRoot);

		return await fn(stagedRoot);
	} finally {
		await restoreWritePermissions(stagedRoot);
		await rm(stagedRoot, { recursive: true, force: true });
	}
}

/**
 * Run `fn(stagedRoot)` against an already-staged directory from `FARIN_STAGED_RUNTIME_DIR`
 * when present, or stage a fresh temporary runtime automatically.
 *
 * @template T
 * @param {(stagedRoot: string) => Promise<T> | T} fn
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<T>}
 */
export async function runInStagedNodeRuntime(fn, options = {}) {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const inheritedDir = process.env[FARIN_STAGED_RUNTIME_ENV_VAR]?.trim() ?? '';
	if (inheritedDir) {
		const resolvedDir = realpathSync(resolve(inheritedDir));
		await assertStagedRuntimeLayout(resolvedDir, repoRoot);
		return await fn(resolvedDir);
	}
	return await withStagedNodeRuntime(fn, { repoRoot });
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @returns {Promise<{ code: number | null; signal: NodeJS.Signals | null }>}
 */
function spawnInheritedCommand(command, args, env, cwd) {
	return new Promise((resolveChild, rejectChild) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: 'inherit'
		});
		/** @param {NodeJS.Signals} signal */
		const forwardSignal = (signal) => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill(signal);
			}
		};
		process.on('SIGINT', forwardSignal);
		process.on('SIGTERM', forwardSignal);

		child.once('error', (error) => {
			process.off('SIGINT', forwardSignal);
			process.off('SIGTERM', forwardSignal);
			rejectChild(error);
		});
		child.once('exit', (code, signal) => {
			process.off('SIGINT', forwardSignal);
			process.off('SIGTERM', forwardSignal);
			resolveChild({ code, signal });
		});
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const cliArgs = process.argv.slice(2);
	await withStagedNodeRuntime(async (stagedRoot) => {
		const childEnv = {
			...process.env,
			[FARIN_STAGED_RUNTIME_ENV_VAR]: stagedRoot
		};

		if (cliArgs.length > 0) {
			const [command, ...args] = cliArgs;
			const result = await spawnInheritedCommand(command, args, childEnv, DEFAULT_REPO_ROOT);
			if (result.signal || result.code !== 0) {
				process.exitCode = result.code || 1;
			}
			return;
		}

		for (const smokeScript of [
			join(DEFAULT_REPO_ROOT, 'scripts/test-node-server.mjs'),
			join(DEFAULT_REPO_ROOT, 'scripts/test-node-membership-handoff.mjs')
		]) {
			const result = await spawnInheritedCommand(
				process.execPath,
				[smokeScript],
				childEnv,
				DEFAULT_REPO_ROOT
			);
			if (result.signal || result.code !== 0) {
				process.exitCode = result.code || 1;
				return;
			}
		}
	});
}
