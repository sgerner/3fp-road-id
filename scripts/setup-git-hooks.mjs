import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_HOOKS_PATH = '.githooks';

/**
 * @typedef {{
 *   cwd?: string;
 *   env?: NodeJS.ProcessEnv;
 *   hooksPath?: string;
 * }} SetupGitHooksOptions
 */

/**
 * @typedef {{
 *   status: 'configured' | 'already-configured' | 'skipped-no-git' | 'skipped-no-hooks-dir' | 'skipped-custom-override' | 'skipped-git-unavailable';
 *   hooksPath: string | null;
 *   message: string;
 * }} SetupGitHooksResult
 */

/**
 * Configures local `core.hooksPath` to `.githooks` when `.git` exists without a custom override.
 * Exits cleanly without error in environments without `.git` (such as Docker builds).
 *
 * @param {SetupGitHooksOptions} [options]
 * @returns {SetupGitHooksResult}
 */
export function setupGitHooks(options = {}) {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const env = options.env ?? process.env;
	const desiredHooksPath = options.hooksPath ?? DEFAULT_HOOKS_PATH;

	if (!fs.existsSync(path.join(cwd, '.git'))) {
		return {
			status: 'skipped-no-git',
			hooksPath: null,
			message: 'Skipped Git hooks setup: no .git metadata found.'
		};
	}

	if (!fs.existsSync(path.join(cwd, desiredHooksPath))) {
		return {
			status: 'skipped-no-hooks-dir',
			hooksPath: null,
			message: `Skipped Git hooks setup: ${desiredHooksPath} directory not found.`
		};
	}

	const existing = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});

	if (existing.error) {
		return {
			status: 'skipped-git-unavailable',
			hooksPath: null,
			message: `Skipped Git hooks setup: git is unavailable (${existing.error.message}).`
		};
	}

	if (existing.status === 0) {
		const currentValue = (existing.stdout ?? '').trim();
		if (currentValue === desiredHooksPath) {
			return {
				status: 'already-configured',
				hooksPath: currentValue,
				message: `Git core.hooksPath is already set to ${currentValue}.`
			};
		}
		if (currentValue.length > 0) {
			return {
				status: 'skipped-custom-override',
				hooksPath: currentValue,
				message: `Preserving custom local core.hooksPath (${currentValue}).`
			};
		}
	} else if (existing.status !== 1) {
		return {
			status: 'skipped-git-unavailable',
			hooksPath: null,
			message: `Skipped Git hooks setup: git config exited with status ${existing.status ?? 'unknown'}.`
		};
	}

	const setResult = spawnSync('git', ['config', '--local', 'core.hooksPath', desiredHooksPath], {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});

	if (setResult.error || setResult.status !== 0) {
		const detail = setResult.error
			? setResult.error.message
			: (setResult.stderr ?? '').trim() || `exit code ${setResult.status ?? 'unknown'}`;
		throw new Error(`Failed to configure local core.hooksPath to ${desiredHooksPath}: ${detail}`);
	}

	return {
		status: 'configured',
		hooksPath: desiredHooksPath,
		message: `Configured local Git core.hooksPath to ${desiredHooksPath}.`
	};
}

/**
 * @param {SetupGitHooksOptions} [options]
 * @returns {number}
 */
export function runCli(options = {}) {
	try {
		setupGitHooks(options);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(message);
		return 1;
	}
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	process.exitCode = runCli();
}
