import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PINNED_IMAGE_DIGEST_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const PINNED_DOCKER_ACTION_PATTERN = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;
const PINNED_EXTERNAL_ACTION_PATTERN =
	/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;
const IGNORED_SHELL_SCAN_DIRS = new Set([
	'.git',
	'node_modules',
	'.svelte-kit',
	'.cache',
	'build',
	'.vercel'
]);
const NON_BASH_WORKFLOW_SHELLS = new Set(['pwsh', 'powershell', 'cmd', 'python', 'python3']);

const requiredShellScripts = [
	'ops/farin/deploy-release.sh',
	'ops/farin/install-deployer.sh',
	'ops/farin/test-deployer.sh',
	'ops/farin/verify-farin-ingress.sh',
	'ops/farin/verify-host-headers.sh'
];

export const SHELLCHECK_INSTALL_MESSAGE = [
	'shellcheck is required to lint Farin shell scripts, but it was not found on PATH.',
	'Install shellcheck and re-run the check:',
	'  macOS (Homebrew): brew install shellcheck',
	'  Ubuntu/Debian:    sudo apt-get update && sudo apt-get install -y shellcheck',
	'  Fedora/RHEL:      sudo dnf install -y ShellCheck'
].join('\n');

export class ShellcheckMissingError extends Error {
	/** @param {string} [message] */
	constructor(message = SHELLCHECK_INSTALL_MESSAGE) {
		super(message);
		this.name = 'ShellcheckMissingError';
	}
}

/**
 * @param {string} dirPath
 * @param {string} [prefix]
 * @returns {string[]}
 */
export function collectShellScripts(dirPath, prefix = 'ops/farin') {
	/** @type {string[]} */
	const scripts = [];
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const relPath = posix.join(prefix, entry.name);
		const fullPath = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			scripts.push(...collectShellScripts(fullPath, relPath));
		} else if (entry.isFile() && entry.name.endsWith('.sh')) {
			scripts.push(relPath);
		}
	}
	return scripts.sort();
}

const POSIX_SHEBANG_PATTERN =
	/^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?sh(?:\s|$)|(?:\/usr)?\/bin\/sh(?:\s|$))/;
const BASH_SHEBANG_PATTERN =
	/^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?bash(?:\s|$)|(?:\/usr)?\/bin\/bash(?:\s|$))/;

/**
 * Inspects a file's shebang line to classify it as a POSIX `sh` or `bash` script.
 *
 * @param {string} filePath
 * @returns {'sh' | 'bash' | null}
 */
export function detectShellScriptKind(filePath) {
	let content = '';
	try {
		content = readFileSync(filePath, 'utf8');
	} catch {
		return null;
	}
	const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? '';
	if (POSIX_SHEBANG_PATTERN.test(firstLine)) {
		return 'sh';
	}
	if (BASH_SHEBANG_PATTERN.test(firstLine)) {
		return 'bash';
	}
	return null;
}

/**
 * @param {string} dirPath
 * @param {string} [prefix]
 * @returns {string[]}
 */
function collectFilesystemShellScripts(dirPath, prefix = '') {
	/** @type {string[]} */
	const scripts = [];
	const inGitHooksDir = prefix === '.githooks' || prefix.startsWith('.githooks/');
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		if (entry.isDirectory() && IGNORED_SHELL_SCAN_DIRS.has(entry.name)) {
			continue;
		}
		const relPath = prefix ? posix.join(prefix, entry.name) : entry.name;
		const fullPath = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			scripts.push(...collectFilesystemShellScripts(fullPath, relPath));
		} else if (
			entry.isFile() &&
			(entry.name.endsWith('.sh') || (inGitHooksDir && detectShellScriptKind(fullPath) !== null))
		) {
			scripts.push(relPath);
		}
	}
	return scripts.sort();
}

/**
 * Discovers all tracked `.sh` scripts and tracked `.githooks/` POSIX/Bash scripts across the
 * repository when `.git` and `git` are available, falling back to filesystem scanning for
 * isolated test fixtures.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function collectRepoShellScripts(repoRoot, env = process.env) {
	if (existsSync(join(repoRoot, '.git'))) {
		const probe = spawnSync('git', ['ls-files', '-z', '--', '*.sh', '.githooks'], {
			cwd: repoRoot,
			env,
			encoding: 'utf8'
		});
		if (!probe.error && probe.status === 0) {
			const matched = probe.stdout.split('\0').filter((relPath) => {
				if (relPath.length === 0) return false;
				const fullPath = join(repoRoot, relPath);
				if (!existsSync(fullPath)) return false;
				try {
					if (!statSync(fullPath).isFile()) return false;
				} catch {
					return false;
				}
				if (relPath.endsWith('.sh')) return true;
				if (relPath.startsWith('.githooks/')) {
					return detectShellScriptKind(fullPath) !== null;
				}
				return false;
			});
			return [...new Set(matched)].sort();
		}
	}
	return collectFilesystemShellScripts(repoRoot);
}

/**
 * Replaces GitHub Actions `${{ ... }}` expressions with quote-aware Bash variable
 * placeholders so `bash -n` and `shellcheck -s bash` validate workflow scripts
 * without false-positive SC2050/SC2016 warnings, while rejecting unclosed `${{`.
 * @param {string} script
 * @param {string} [label]
 * @returns {string}
 */
export function replaceGitHubExpressions(script, label = 'workflow run script') {
	let inSingleQuote = false;
	let inDoubleQuote = false;
	let inComment = false;
	let escaped = false;
	let exprCounter = 0;
	/** @type {string[]} */
	const declaredVars = [];
	let out = '';

	for (let i = 0; i < script.length; i += 1) {
		if (script.startsWith('${{', i)) {
			let j = i + 3;
			let inExprSingle = false;
			let closeIdx = -1;
			while (j < script.length) {
				if (inExprSingle) {
					if (script[j] === "'") {
						if (script[j + 1] === "'") {
							j += 2;
							continue;
						}
						inExprSingle = false;
					}
					j += 1;
					continue;
				}
				if (script[j] === "'") {
					inExprSingle = true;
					j += 1;
					continue;
				}
				if (script[j] === '}' && script[j + 1] === '}') {
					closeIdx = j;
					break;
				}
				j += 1;
			}
			if (closeIdx === -1) {
				throw new Error(`Unclosed GitHub Actions expression "\${{" in ${label}.`);
			}
			exprCounter += 1;
			const varName = `__GHA_EXPR_${exprCounter}__`;
			if (inComment || inSingleQuote) {
				out += varName;
			} else if (inDoubleQuote) {
				declaredVars.push(varName);
				out += `\${${varName}}`;
			} else {
				declaredVars.push(varName);
				out += `"\${${varName}}"`;
			}
			i = closeIdx + 1;
			continue;
		}

		const ch = script[i];
		if (inComment) {
			out += ch;
			if (ch === '\n') {
				inComment = false;
			}
			continue;
		}
		if (inSingleQuote) {
			out += ch;
			if (ch === "'") {
				inSingleQuote = false;
			}
			continue;
		}
		if (inDoubleQuote) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inDoubleQuote = false;
			}
			continue;
		}

		if (escaped) {
			out += ch;
			escaped = false;
			continue;
		}
		if (ch === '\\') {
			out += ch;
			escaped = true;
			continue;
		}
		if (ch === "'") {
			inSingleQuote = true;
			out += ch;
			continue;
		}
		if (ch === '"') {
			inDoubleQuote = true;
			out += ch;
			continue;
		}
		if (ch === '#') {
			const prev = i === 0 ? '\n' : script[i - 1];
			if (
				prev === '\n' ||
				prev === '\r' ||
				prev === ' ' ||
				prev === '\t' ||
				prev === ';' ||
				prev === '|' ||
				prev === '&' ||
				prev === '(' ||
				prev === ')'
			) {
				inComment = true;
			}
			out += ch;
			continue;
		}
		out += ch;
	}

	if (declaredVars.length === 0) {
		return out;
	}
	const preamble = declaredVars.map((name) => `: "\${${name}:=}"`).join('\n');
	return `${preamble}\n${out}`;
}

/**
 * Strips matching YAML quotes and trailing inline `#` comments from a scalar value.
 * @param {string} raw
 * @returns {string}
 */
function stripYamlScalar(raw) {
	const trimmed = raw.trim();
	if (trimmed.startsWith("'")) {
		let value = '';
		for (let i = 1; i < trimmed.length; i += 1) {
			if (trimmed[i] === "'") {
				if (trimmed[i + 1] === "'") {
					value += "'";
					i += 1;
					continue;
				}
				return value;
			}
			value += trimmed[i];
		}
		return value;
	}
	if (trimmed.startsWith('"')) {
		let value = '';
		let escaped = false;
		for (let i = 1; i < trimmed.length; i += 1) {
			const ch = trimmed[i];
			if (escaped) {
				value += ch;
				escaped = false;
				continue;
			}
			if (ch === '\\') {
				escaped = true;
				continue;
			}
			if (ch === '"') {
				return value;
			}
			value += ch;
		}
		return value;
	}
	return trimmed.replace(/\s+#.*$/, '').trim();
}

/**
 * Extracts all single-line and multiline block `run:` scripts from a GitHub Actions workflow.
 * @param {string} workflowSource
 * @param {string} [workflowPath]
 * @returns {Array<{ workflowPath: string; line: number; stepName: string; shell: string; script: string }>}
 */
export function extractWorkflowRunBlocks(
	workflowSource,
	workflowPath = '.github/workflows/ci.yml'
) {
	const lines = workflowSource.split(/\r?\n/);
	/** @type {Array<{ workflowPath: string; line: number; stepName: string; shell: string; script: string }>} */
	const blocks = [];

	/** @type {{ parentIndent: number; blockIndent: number | null; isRun: boolean; folded: boolean; startLine: number; stepName: string; shell: string; contentLines: string[] } | null} */
	let activeBlock = null;
	let currentStepIndent = -1;
	let currentStepName = '';
	let currentStepShell = '';
	/** @type {{ workflowPath: string; line: number; stepName: string; shell: string; script: string } | null} */
	let currentStepBlock = null;

	const finalizeBlock = () => {
		if (!activeBlock) return;
		if (activeBlock.isRun) {
			const dedented = activeBlock.contentLines.map((line) =>
				activeBlock && activeBlock.blockIndent !== null && line.length >= activeBlock.blockIndent
					? line.slice(activeBlock.blockIndent)
					: line.trim() === ''
						? ''
						: line
			);
			const script = activeBlock.folded ? dedented.join('\n') : dedented.join('\n');
			const entry = {
				workflowPath,
				line: activeBlock.startLine,
				stepName: activeBlock.stepName,
				shell: activeBlock.shell,
				script: `${script}\n`
			};
			blocks.push(entry);
			currentStepBlock = entry;
		}
		activeBlock = null;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i];
		const trimmed = rawLine.trim();
		const indent = rawLine.length - rawLine.trimStart().length;

		if (activeBlock) {
			if (trimmed === '') {
				activeBlock.contentLines.push('');
				continue;
			}
			if (activeBlock.blockIndent === null) {
				if (indent > activeBlock.parentIndent) {
					activeBlock.blockIndent = indent;
					activeBlock.contentLines.push(rawLine);
					continue;
				}
				finalizeBlock();
			} else if (indent >= activeBlock.blockIndent) {
				activeBlock.contentLines.push(rawLine);
				continue;
			} else {
				finalizeBlock();
			}
		}

		if (trimmed === '' || trimmed.startsWith('#')) {
			continue;
		}

		const listItemMatch = rawLine.match(/^(\s*)-\s+(.*)$/);
		if (listItemMatch) {
			const dashIndent = listItemMatch[1].length;
			if (currentStepIndent === -1 || dashIndent <= currentStepIndent) {
				currentStepIndent = dashIndent;
				currentStepName = '';
				currentStepShell = '';
				currentStepBlock = null;
			}
		} else if (currentStepIndent !== -1 && indent <= currentStepIndent) {
			currentStepIndent = -1;
			currentStepName = '';
			currentStepShell = '';
			currentStepBlock = null;
		}

		const kvMatch = rawLine.match(/^(\s*)(?:-\s+)?([A-Za-z0-9_-]+):(.*)$/);
		if (!kvMatch) continue;
		const lineIndent = kvMatch[1].length;
		const key = kvMatch[2];
		const rest = kvMatch[3].trim();

		const blockHeaderMatch = rest.match(/^([|>])(?:[+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/);
		if (blockHeaderMatch) {
			activeBlock = {
				parentIndent: lineIndent,
				blockIndent: null,
				isRun: key === 'run',
				folded: blockHeaderMatch[1] === '>',
				startLine: i + 1,
				stepName: currentStepName,
				shell: currentStepShell,
				contentLines: []
			};
			continue;
		}

		if (key === 'name') {
			currentStepName = stripYamlScalar(rest);
			if (currentStepBlock) {
				currentStepBlock.stepName = currentStepName;
			}
		} else if (key === 'shell') {
			currentStepShell = stripYamlScalar(rest);
			if (currentStepBlock) {
				currentStepBlock.shell = currentStepShell;
			}
		} else if (key === 'run' && rest.length > 0) {
			const script = rest.startsWith("'") || rest.startsWith('"') ? stripYamlScalar(rest) : rest;
			const entry = {
				workflowPath,
				line: i + 1,
				stepName: currentStepName,
				shell: currentStepShell,
				script: `${script}\n`
			};
			blocks.push(entry);
			currentStepBlock = entry;
		}
	}

	finalizeBlock();

	return blocks.filter((block) => {
		const normalizedShell = block.shell.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
		return !NON_BASH_WORKFLOW_SHELLS.has(normalizedShell);
	});
}

/**
 * Validates every `uses:` directive and every `actions/checkout` step in a workflow YAML file.
 * @param {string} workflowSource
 * @param {string} [workflowPath]
 * @returns {string[]}
 */
export function collectWorkflowActionViolations(
	workflowSource,
	workflowPath = '.github/workflows/ci.yml'
) {
	const lines = workflowSource.split(/\r?\n/);
	/** @type {string[]} */
	const violations = [];

	/** @type {{ parentIndent: number; blockIndent: number | null } | null} */
	let activeBlock = null;
	/** @type {{ stepIndent: number; usesLine: number; usesValue: string; inWith: boolean; withIndent: number; hasPersistCredentialsFalse: boolean } | null} */
	let activeCheckoutStep = null;

	const finalizeCheckoutStep = () => {
		if (!activeCheckoutStep) return;
		if (!activeCheckoutStep.hasPersistCredentialsFalse) {
			violations.push(
				`${workflowPath}:${activeCheckoutStep.usesLine}: actions/checkout step must set "persist-credentials: false" under with:.`
			);
		}
		activeCheckoutStep = null;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i];
		const trimmed = rawLine.trim();
		const indent = rawLine.length - rawLine.trimStart().length;

		if (activeBlock) {
			if (trimmed === '') {
				continue;
			}
			if (activeBlock.blockIndent === null) {
				if (indent > activeBlock.parentIndent) {
					activeBlock.blockIndent = indent;
					continue;
				}
				activeBlock = null;
			} else if (indent >= activeBlock.blockIndent) {
				continue;
			} else {
				activeBlock = null;
			}
		}

		if (trimmed === '' || trimmed.startsWith('#')) {
			continue;
		}

		if (activeCheckoutStep) {
			const isNewListItemAtOrAbove =
				/^\s*-\s+/.test(rawLine) && indent <= activeCheckoutStep.stepIndent;
			if (isNewListItemAtOrAbove || indent <= activeCheckoutStep.stepIndent) {
				finalizeCheckoutStep();
			} else if (activeCheckoutStep.inWith && indent <= activeCheckoutStep.withIndent) {
				activeCheckoutStep.inWith = false;
			}
		}

		const kvMatch = rawLine.match(/^(\s*)(-\s+)?([A-Za-z0-9_-]+):(.*)$/);
		if (!kvMatch) continue;
		const lineIndent = kvMatch[1].length;
		const hasDash = Boolean(kvMatch[2]);
		const key = kvMatch[3];
		const rest = kvMatch[4].trim();

		if (/^([|>])(?:[+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/.test(rest)) {
			activeBlock = { parentIndent: lineIndent, blockIndent: null };
			continue;
		}

		if (key === 'uses' && rest.length > 0) {
			const usesValue = stripYamlScalar(rest);
			const location = `${workflowPath}:${i + 1}`;
			if (usesValue.startsWith('./')) {
				// Local action path; commit SHA is not applicable.
			} else if (usesValue.startsWith('docker://')) {
				if (!PINNED_DOCKER_ACTION_PATTERN.test(usesValue)) {
					violations.push(
						`${location}: docker:// action "${usesValue}" must pin an @sha256:<64-hex> digest.`
					);
				}
			} else if (!PINNED_EXTERNAL_ACTION_PATTERN.test(usesValue)) {
				violations.push(
					`${location}: external action "${usesValue}" must pin a 40-character hexadecimal commit SHA.`
				);
			}

			if (/^actions\/checkout(?:\/[^@]+)?(?:@|$)/i.test(usesValue)) {
				finalizeCheckoutStep();
				const stepIndent = hasDash ? lineIndent : Math.max(0, lineIndent - 2);
				activeCheckoutStep = {
					stepIndent,
					usesLine: i + 1,
					usesValue,
					inWith: false,
					withIndent: -1,
					hasPersistCredentialsFalse: false
				};
			}
			continue;
		}

		if (activeCheckoutStep) {
			if (key === 'with' && rest === '') {
				activeCheckoutStep.inWith = true;
				activeCheckoutStep.withIndent = lineIndent;
			} else if (
				activeCheckoutStep.inWith &&
				indent > activeCheckoutStep.withIndent &&
				key === 'persist-credentials'
			) {
				if (stripYamlScalar(rest).toLowerCase() === 'false') {
					activeCheckoutStep.hasPersistCredentialsFalse = true;
				}
			}
		}
	}

	finalizeCheckoutStep();
	return violations;
}

/**
 * @param {string} workflowSource
 * @param {string} [workflowPath]
 */
export function validateWorkflowActions(workflowSource, workflowPath = '.github/workflows/ci.yml') {
	const violations = collectWorkflowActionViolations(workflowSource, workflowPath);
	assert.deepEqual(violations, [], violations.join('\n'));
}

/**
 * Validates that a Dockerfile pins `# syntax=` and every `FROM` instruction to `@sha256:<64-hex>`.
 * @param {string} dockerfilePath
 * @param {string} label
 * @param {{ syntaxPattern?: RegExp; syntaxErrorMessage?: string }} [options]
 * @returns {{ fromCount: number; stages: Map<string, { image: string; digest: string; lines: string[] }> }}
 */
function validatePinnedDockerfile(dockerfilePath, label, options = {}) {
	const dockerfile = readFileSync(dockerfilePath, 'utf8');
	const rawDockerfileLines = dockerfile.split(/\r?\n/);
	const syntaxPattern = options.syntaxPattern ?? /^#\s*syntax=[^\s@]+@sha256:[0-9a-f]{64}$/;
	const syntaxErrorMessage =
		options.syntaxErrorMessage ?? `${label} must pin # syntax=<ref>@sha256:<64-hex> on line 1.`;
	assert.match(rawDockerfileLines[0]?.trim() ?? '', syntaxPattern, syntaxErrorMessage);

	const normalizedDockerfileLines = dockerfile
		.split(/\r?\n/)
		.filter((line) => !line.trim().startsWith('#'))
		.join('\n')
		.replace(/\\\r?\n\s*/g, ' ')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);

	/** @type {Map<string, { image: string; digest: string; lines: string[] }>} */
	const stages = new Map();
	let activeStage = '';
	let fromCount = 0;
	for (const line of normalizedDockerfileLines) {
		if (/^FROM\b/i.test(line)) {
			fromCount += 1;
			const pinnedFromMatch = line.match(
				/^FROM\s+([^\s@]+)@(sha256:[0-9a-f]{64})(?:\s+AS\s+(\S+))?$/i
			);
			assert.ok(
				pinnedFromMatch,
				`Every FROM instruction in ${label} must pin an @sha256:<64-hex> digest: "${line}".`
			);
			const [, image, digest, stageName = `stage_${fromCount}`] = pinnedFromMatch;
			activeStage = stageName;
			stages.set(activeStage, { image, digest, lines: [] });
			continue;
		}
		if (activeStage) {
			stages.get(activeStage)?.lines.push(line);
		}
	}

	assert.ok(fromCount >= 1, `${label} must declare at least one FROM stage.`);
	return { fromCount, stages };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function ensureShellcheckAvailable(env = process.env) {
	const probe = spawnSync('shellcheck', ['--version'], { env, encoding: 'utf8' });
	if (probe.error || probe.status !== 0) {
		throw new ShellcheckMissingError();
	}
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveBashBinary(env = process.env) {
	const probe = spawnSync('bash', ['--version'], { env, encoding: 'utf8' });
	if (!probe.error && probe.status === 0) return 'bash';
	if (existsSync('/usr/bin/bash')) return '/usr/bin/bash';
	return '/bin/bash';
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveShBinary(env = process.env) {
	const probe = spawnSync('sh', ['-c', 'exit 0'], { env, encoding: 'utf8' });
	if (!probe.error && probe.status === 0) return 'sh';
	if (existsSync('/usr/bin/sh')) return '/usr/bin/sh';
	return '/bin/sh';
}

/**
 * @param {unknown} rawEnv
 * @returns {Record<string, string>}
 */
function normalizeComposeEnvironment(rawEnv) {
	/** @type {Record<string, string>} */
	const result = {};
	if (Array.isArray(rawEnv)) {
		for (const entry of rawEnv) {
			if (typeof entry !== 'string') continue;
			const eqIdx = entry.indexOf('=');
			if (eqIdx > 0) {
				result[entry.slice(0, eqIdx)] = entry.slice(eqIdx + 1);
			}
		}
		return result;
	}
	if (rawEnv && typeof rawEnv === 'object') {
		for (const [key, value] of Object.entries(rawEnv)) {
			result[key] = value === null || value === undefined ? '' : String(value);
		}
	}
	return result;
}

/**
 * @param {{
 *   repoRoot?: string;
 *   farinDir?: string;
 *   renderScriptPath?: string;
 *   supabaseAuthOverridePath?: string;
 *   env?: NodeJS.ProcessEnv;
 *   quiet?: boolean;
 *   skipDockerBuildx?: boolean;
 * }} [options]
 */
export async function runFarinChecks(options = {}) {
	const repoRoot = options.repoRoot ?? resolve('.');
	const farinDir = options.farinDir ?? join(repoRoot, 'ops/farin');
	const env = options.env ?? process.env;
	const stdio = options.quiet ? 'pipe' : 'inherit';
	const dockerfilePath = join(farinDir, 'Dockerfile');
	const composePath = join(farinDir, 'compose.yaml');
	const caddyFragmentPath = join(farinDir, 'Caddyfile.fragment');
	const supabaseAuthRenderPath =
		options.renderScriptPath ?? join(farinDir, 'supabase-auth/render.mjs');
	const supabaseAuthOverridePath =
		options.supabaseAuthOverridePath ?? join(farinDir, 'supabase-auth/docker-compose.override.yml');

	assert.ok(existsSync(dockerfilePath), 'Missing ops/farin/Dockerfile.');
	assert.ok(existsSync(composePath), 'Missing ops/farin/compose.yaml.');
	assert.ok(existsSync(caddyFragmentPath), 'Missing ops/farin/Caddyfile.fragment.');
	assert.ok(existsSync(supabaseAuthRenderPath), 'Missing ops/farin/supabase-auth/render.mjs.');
	assert.ok(
		existsSync(supabaseAuthOverridePath),
		'Missing ops/farin/supabase-auth/docker-compose.override.yml.'
	);

	const { fromCount, stages: dockerfileStages } = validatePinnedDockerfile(
		dockerfilePath,
		'ops/farin/Dockerfile',
		{
			syntaxPattern: /^#\s*syntax=docker\/dockerfile:1\.7@sha256:[0-9a-f]{64}$/,
			syntaxErrorMessage:
				'ops/farin/Dockerfile must pin # syntax=docker/dockerfile:1.7@sha256:<64-hex> on line 1.'
		}
	);

	assert.ok(fromCount >= 2, 'ops/farin/Dockerfile must declare build and runtime FROM stages.');
	const buildStage = dockerfileStages.get('build');
	const runtimeStage = dockerfileStages.get('runtime');
	assert.ok(buildStage, 'ops/farin/Dockerfile must declare a build stage.');
	assert.ok(runtimeStage, 'ops/farin/Dockerfile must declare a runtime stage.');
	assert.equal(
		runtimeStage.image,
		buildStage.image,
		'ops/farin/Dockerfile build and runtime stages must use the same base image.'
	);
	assert.equal(
		runtimeStage.digest,
		buildStage.digest,
		'ops/farin/Dockerfile build and runtime stages must pin the same @sha256 digest.'
	);

	const envNodeProdIndex = buildStage.lines.findIndex((line) => line === 'ENV NODE_ENV=production');
	const publicEnvDigestArgIndex = buildStage.lines.findIndex(
		(line) => line === 'ARG PUBLIC_ENV_SHA256=unknown'
	);
	const secretBuildRunIndex = buildStage.lines.findIndex(
		(line) =>
			/^RUN\s+/i.test(line) &&
			line.includes('--mount=type=secret,id=production_env,target=/app/.env,required=true') &&
			line.includes('npm run build')
	);
	assert.ok(
		publicEnvDigestArgIndex > envNodeProdIndex && secretBuildRunIndex > publicEnvDigestArgIndex,
		'ops/farin/Dockerfile build stage must declare ARG PUBLIC_ENV_SHA256=unknown after ENV NODE_ENV=production and before RUN --mount=type=secret npm run build.'
	);

	const lastCopyFromBuildIndex = runtimeStage.lines.reduce(
		(lastIdx, line, idx) => (/^COPY\s+.*--from=build\b/i.test(line) ? idx : lastIdx),
		-1
	);
	assert.ok(
		lastCopyFromBuildIndex !== -1,
		'ops/farin/Dockerfile runtime stage must copy artifacts with COPY --from=build.'
	);

	const gitCommitArgIndex = runtimeStage.lines.findIndex(
		(line) => line === 'ARG GIT_COMMIT=unknown'
	);
	const buildCreatedArgIndex = runtimeStage.lines.findIndex(
		(line) => line === 'ARG BUILD_CREATED=unknown'
	);
	const manifestShaArgIndex = runtimeStage.lines.findIndex(
		(line) => line === 'ARG MANIFEST_SHA256=unknown'
	);
	assert.ok(
		gitCommitArgIndex > lastCopyFromBuildIndex,
		'ops/farin/Dockerfile runtime stage must declare ARG GIT_COMMIT=unknown after COPY --from=build.'
	);
	assert.ok(
		buildCreatedArgIndex > lastCopyFromBuildIndex,
		'ops/farin/Dockerfile runtime stage must declare ARG BUILD_CREATED=unknown after COPY --from=build.'
	);
	assert.ok(
		manifestShaArgIndex > lastCopyFromBuildIndex,
		'ops/farin/Dockerfile runtime stage must declare ARG MANIFEST_SHA256=unknown after COPY --from=build.'
	);

	/** @type {Map<string, { value: string; index: number }>} */
	const runtimeLabels = new Map();
	runtimeStage.lines.forEach((line, index) => {
		if (!/^LABEL\s+/i.test(line)) return;
		const labelBody = line.replace(/^LABEL\s+/i, '');
		for (const match of labelBody.matchAll(/([a-z0-9._-]+)=(?:"([^"]*)"|(\S+))/gi)) {
			runtimeLabels.set(match[1], { value: match[2] ?? match[3] ?? '', index });
		}
	});

	const canonicalBaseName = runtimeStage.image.includes('/')
		? runtimeStage.image
		: `docker.io/library/${runtimeStage.image}`;
	const expectedOciLabels = {
		'org.opencontainers.image.source': 'https://github.com/sgerner/3fp-road-id',
		'org.opencontainers.image.revision': '${GIT_COMMIT}',
		'org.opencontainers.image.created': '${BUILD_CREATED}',
		'org.opencontainers.image.base.name': canonicalBaseName,
		'org.opencontainers.image.base.digest': runtimeStage.digest,
		'org.3fp.release.manifest_sha256': '${MANIFEST_SHA256}'
	};
	for (const [labelKey, expectedValue] of Object.entries(expectedOciLabels)) {
		const found = runtimeLabels.get(labelKey);
		assert.ok(found, `ops/farin/Dockerfile runtime stage must declare LABEL ${labelKey}.`);
		assert.ok(
			found.index > lastCopyFromBuildIndex,
			`LABEL ${labelKey} in ops/farin/Dockerfile runtime stage must appear after COPY --from=build.`
		);
		assert.equal(
			found.value,
			expectedValue,
			`LABEL ${labelKey} in ops/farin/Dockerfile must equal "${expectedValue}".`
		);
	}

	const composeManifest = readFileSync(composePath, 'utf8');
	assert.match(
		composeManifest,
		/^\s+args:\s*\n(?:.*\n)*?\s+PUBLIC_ENV_SHA256:\s*\$\{PUBLIC_ENV_SHA256:-unknown\}/m,
		'ops/farin/compose.yaml must pass PUBLIC_ENV_SHA256: ${PUBLIC_ENV_SHA256:-unknown} under build.args.'
	);
	assert.match(
		composeManifest,
		/^\s+args:\s*\n(?:.*\n)*?\s+GIT_COMMIT:\s*\$\{GIT_COMMIT:-unknown\}/m,
		'ops/farin/compose.yaml must pass GIT_COMMIT: ${GIT_COMMIT:-unknown} under build.args.'
	);
	assert.match(
		composeManifest,
		/^\s+args:\s*\n(?:.*\n)*?\s+BUILD_CREATED:\s*\$\{BUILD_CREATED:-unknown\}/m,
		'ops/farin/compose.yaml must pass BUILD_CREATED: ${BUILD_CREATED:-unknown} under build.args.'
	);
	assert.match(
		composeManifest,
		/^\s+args:\s*\n(?:.*\n)*?\s+MANIFEST_SHA256:\s*\$\{MANIFEST_SHA256:-unknown\}/m,
		'ops/farin/compose.yaml must pass MANIFEST_SHA256: ${MANIFEST_SHA256:-unknown} under build.args.'
	);
	assert.match(
		composeManifest,
		/^\s+env_file:\s*\n\s+-\s+\/etc\/3fp\/build\.env\s*\n\s+-\s+\/etc\/3fp\/production\.env\s*$/m,
		'ops/farin/compose.yaml must load /etc/3fp/build.env before /etc/3fp/production.env under services.web.env_file.'
	);

	const caddyFragment = readFileSync(caddyFragmentPath, 'utf8');
	assert.match(
		caddyFragment,
		/^3fp\.org,\s*www\.3fp\.org\s*\{/m,
		'ops/farin/Caddyfile.fragment must declare the 3fp.org, www.3fp.org site block.'
	);
	assert.match(
		caddyFragment,
		/\bimport\s+access_log\b/,
		'ops/farin/Caddyfile.fragment must import access_log.'
	);
	assert.match(
		caddyFragment,
		/dns\s+cloudflare\s+\{env\.CLOUDFLARE_3FP_API_TOKEN\}/,
		'ops/farin/Caddyfile.fragment must configure Cloudflare DNS-01 TLS.'
	);
	assert.match(
		caddyFragment,
		/\breverse_proxy\s+3fp-web:3000\b/,
		'ops/farin/Caddyfile.fragment must reverse_proxy 3fp-web:3000.'
	);
	assert.match(
		caddyFragment,
		/\breverse_proxy\s+3fp-web:3000\s*\{[^}]*\blb_try_duration\s+15s\b[^}]*\}/s,
		'ops/farin/Caddyfile.fragment must set lb_try_duration 15s inside reverse_proxy 3fp-web:3000.'
	);
	assert.match(
		caddyFragment,
		/\breverse_proxy\s+3fp-web:3000\s*\{[^}]*\blb_try_interval\s+250ms\b[^}]*\}/s,
		'ops/farin/Caddyfile.fragment must set lb_try_interval 250ms inside reverse_proxy 3fp-web:3000.'
	);
	assert.doesNotMatch(
		caddyFragment,
		/import\s+security_headers/,
		'ops/farin/Caddyfile.fragment must omit import security_headers so SvelteKit owns security headers.'
	);
	assert.doesNotMatch(
		caddyFragment,
		/@widget_frame|X-Frame-Options|frame-ancestors/i,
		'ops/farin/Caddyfile.fragment must omit proxy framing matchers/headers so SvelteKit owns route framing.'
	);
	let braceDepth = 0;
	for (const ch of caddyFragment.replace(/\{env\.[^}]+\}/g, '')) {
		if (ch === '{') braceDepth += 1;
		if (ch === '}') braceDepth -= 1;
		assert.ok(braceDepth >= 0, 'Unbalanced closing brace in ops/farin/Caddyfile.fragment.');
	}
	assert.equal(braceDepth, 0, 'Unbalanced braces in ops/farin/Caddyfile.fragment.');

	const farinShellScripts = collectShellScripts(farinDir);
	for (const requiredScript of requiredShellScripts) {
		assert.ok(farinShellScripts.includes(requiredScript), `Missing ${requiredScript}.`);
	}
	const repoShellScripts = collectRepoShellScripts(repoRoot, env);
	const shellScripts = [...new Set([...farinShellScripts, ...repoShellScripts])].sort();

	const bashBin = resolveBashBinary(env);
	/** @type {string[]} */
	const posixShellScripts = [];
	/** @type {string[]} */
	const bashShellScripts = [];
	for (const script of shellScripts) {
		if (detectShellScriptKind(join(repoRoot, script)) === 'sh') {
			posixShellScripts.push(script);
		} else {
			bashShellScripts.push(script);
		}
	}

	if (posixShellScripts.length > 0) {
		const shBin = resolveShBinary(env);
		for (const script of posixShellScripts) {
			execFileSync(shBin, ['-n', script], {
				cwd: repoRoot,
				env,
				stdio
			});
		}
	}

	for (const script of bashShellScripts) {
		execFileSync(bashBin, ['-n', script], {
			cwd: repoRoot,
			env,
			stdio
		});
	}

	ensureShellcheckAvailable(env);
	execFileSync('shellcheck', shellScripts, {
		cwd: repoRoot,
		env,
		stdio
	});

	const workflowsDir = join(repoRoot, '.github/workflows');
	if (existsSync(workflowsDir)) {
		const workflowFiles = readdirSync(workflowsDir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
			.map((entry) => entry.name)
			.sort();

		for (const workflowFile of workflowFiles) {
			const workflowRelPath = posix.join('.github/workflows', workflowFile);
			const workflowSource = readFileSync(join(workflowsDir, workflowFile), 'utf8');
			validateWorkflowActions(workflowSource, workflowRelPath);

			const runBlocks = extractWorkflowRunBlocks(workflowSource, workflowRelPath);
			for (const block of runBlocks) {
				const stepLabel = block.stepName
					? `${workflowRelPath}:${block.line} (${block.stepName})`
					: `${workflowRelPath}:${block.line}`;
				const preparedScript = replaceGitHubExpressions(block.script, stepLabel);

				const syntaxCheck = spawnSync(bashBin, ['-n'], {
					cwd: repoRoot,
					env,
					input: preparedScript,
					encoding: 'utf8'
				});
				if (syntaxCheck.error || syntaxCheck.status !== 0) {
					const detail =
						syntaxCheck.stderr || syntaxCheck.stdout || syntaxCheck.error?.message || '';
					assert.fail(`bash -n failed for ${stepLabel}:\n${detail}`);
				}

				const shellcheckRun = spawnSync('shellcheck', ['-s', 'bash', '-'], {
					cwd: repoRoot,
					env,
					input: preparedScript,
					encoding: 'utf8'
				});
				if (shellcheckRun.error || shellcheckRun.status !== 0) {
					const detail =
						shellcheckRun.stdout || shellcheckRun.stderr || shellcheckRun.error?.message || '';
					assert.fail(`shellcheck -s bash failed for ${stepLabel}:\n${detail}`);
				}
			}
		}
	}

	const tempDir = await mkdtemp(join(tmpdir(), '3fp-farin-check-'));
	try {
		const secretEnvPath = join(tempDir, 'production_env');
		const runtimeEnvPath = join(tempDir, 'production.env');
		const composeOverridePath = join(tempDir, 'compose.override.yaml');

		await writeFile(secretEnvPath, '', { mode: 0o600 });
		await chmod(secretEnvPath, 0o600);
		await writeFile(runtimeEnvPath, '', { mode: 0o600 });
		await chmod(runtimeEnvPath, 0o600);

		if (!options.skipDockerBuildx) {
			execFileSync(
				'docker',
				[
					'buildx',
					'build',
					'--check',
					'--file',
					dockerfilePath,
					'--secret',
					`id=production_env,src=${secretEnvPath}`,
					repoRoot
				],
				{
					cwd: repoRoot,
					env,
					stdio
				}
			);
		}

		const composeOverride = [
			'services:',
			'  web:',
			'    env_file: !override',
			`      - ${JSON.stringify(runtimeEnvPath)}`,
			'  web-candidate:',
			'    env_file: !override',
			`      - ${JSON.stringify(runtimeEnvPath)}`,
			'secrets:',
			'  production_env:',
			`    file: ${JSON.stringify(secretEnvPath)}`,
			''
		].join('\n');
		await writeFile(composeOverridePath, composeOverride, { mode: 0o600 });

		execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				farinDir,
				'-f',
				composePath,
				'-f',
				composeOverridePath,
				'--profile',
				'candidate',
				'config',
				'--quiet'
			],
			{
				cwd: repoRoot,
				env,
				stdio
			}
		);

		const resolvedFarinComposeRaw = execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				farinDir,
				'-f',
				composePath,
				'-f',
				composeOverridePath,
				'--profile',
				'candidate',
				'config',
				'--format',
				'json'
			],
			{
				cwd: repoRoot,
				env,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', stdio]
			}
		);
		const resolvedFarinCompose = JSON.parse(resolvedFarinComposeRaw);
		const webService = resolvedFarinCompose?.services?.web;
		const candidateService = resolvedFarinCompose?.services?.['web-candidate'];
		assert.ok(webService, 'ops/farin/compose.yaml must define services.web.');
		assert.ok(candidateService, 'ops/farin/compose.yaml must define services.web-candidate.');
		assert.equal(
			webService.container_name,
			'3fp-web',
			'services.web must retain container_name: 3fp-web.'
		);
		assert.equal(
			webService.image,
			'3fp-road-id:farin',
			'services.web must use image: 3fp-road-id:farin.'
		);
		assert.ok(
			Array.isArray(webService.networks?.supabase_default?.aliases) &&
				webService.networks.supabase_default.aliases.includes('3fp-web'),
			'services.web must keep the 3fp-web alias on supabase_default.'
		);
		assert.equal(
			candidateService.image,
			'3fp-road-id:candidate',
			'services.web-candidate must use image: 3fp-road-id:candidate.'
		);
		assert.ok(
			Array.isArray(candidateService.profiles) && candidateService.profiles.includes('candidate'),
			'services.web-candidate must declare profiles: [candidate].'
		);
		assert.equal(
			candidateService.container_name,
			undefined,
			'services.web-candidate must not pin container_name.'
		);
		assert.ok(
			candidateService.networks &&
				Object.prototype.hasOwnProperty.call(candidateService.networks, 'supabase_default'),
			'services.web-candidate must attach to supabase_default.'
		);
		assert.ok(
			!(candidateService.networks?.supabase_default?.aliases ?? []).includes('3fp-web'),
			'services.web-candidate must not claim the 3fp-web network alias.'
		);

		for (const [svcName, svcConfig] of [
			['web', webService],
			['web-candidate', candidateService]
		]) {
			assert.equal(Number(svcConfig.cpus), 1, `services.${svcName} must keep cpus: 1.0.`);
			assert.equal(
				Number(svcConfig.mem_limit),
				1073741824,
				`services.${svcName} must keep mem_limit: 1g.`
			);
			const hc = svcConfig.healthcheck;
			assert.ok(
				hc && hc.disable !== true,
				`services.${svcName} must define an active healthcheck.`
			);
			assert.ok(
				Array.isArray(hc.test) && hc.test[0] === 'CMD' && hc.test[1] === 'node',
				`services.${svcName} healthcheck must run a Node CMD probe.`
			);
			const probeScript = hc.test.slice(2).join(' ');
			assert.match(
				probeScript,
				/fetch\(['"]http:\/\/127\.0\.0\.1:3000\/api\/health['"]/,
				`services.${svcName} healthcheck must fetch http://127.0.0.1:3000/api/health.`
			);
			assert.match(
				probeScript,
				/200/,
				`services.${svcName} healthcheck must verify HTTP 200 status.`
			);
			assert.match(
				probeScript,
				/\.ok\s*===\s*true/,
				`services.${svcName} healthcheck must verify JSON {"ok":true}.`
			);
			assert.doesNotMatch(
				probeScript,
				/require\(['"]net['"]\)/,
				`services.${svcName} healthcheck must not use TCP-only net.connect.`
			);
			assert.ok(
				hc.interval === '5s' || hc.interval === 5_000_000_000,
				`services.${svcName} healthcheck interval must be 5s (got ${JSON.stringify(hc.interval)}).`
			);
			assert.ok(
				hc.timeout === '3s' || hc.timeout === 3_000_000_000,
				`services.${svcName} healthcheck timeout must be 3s (got ${JSON.stringify(hc.timeout)}).`
			);
			assert.equal(hc.retries, 5, `services.${svcName} healthcheck retries must be 5.`);
			assert.ok(
				hc.start_period === '15s' || hc.start_period === 15_000_000_000,
				`services.${svcName} healthcheck start_period must be 15s (got ${JSON.stringify(hc.start_period)}).`
			);
		}

		const supabaseAuthTempDir = join(tempDir, 'supabase-auth');
		const renderedTemplatesDir = join(supabaseAuthTempDir, 'auth-email-templates');
		const supabaseAuthStubPath = join(supabaseAuthTempDir, 'docker-compose.stub.yml');
		await mkdir(renderedTemplatesDir, { recursive: true });

		execFileSync(process.execPath, [supabaseAuthRenderPath, renderedTemplatesDir], {
			cwd: repoRoot,
			env,
			stdio
		});

		const renderedEntries = readdirSync(renderedTemplatesDir, { withFileTypes: true }).filter(
			(entry) => entry.isFile()
		);
		const renderedHtmlFiles = renderedEntries
			.filter((entry) => entry.name.endsWith('.html'))
			.map((entry) => entry.name)
			.sort();
		assert.ok(
			renderedHtmlFiles.length > 0,
			'ops/farin/supabase-auth/render.mjs must generate non-empty HTML templates.'
		);
		assert.equal(
			renderedEntries.length,
			renderedHtmlFiles.length,
			'ops/farin/supabase-auth/render.mjs must only emit .html template files.'
		);

		for (const fileName of renderedHtmlFiles) {
			const html = readFileSync(join(renderedTemplatesDir, fileName), 'utf8').trim();
			assert.ok(html.length > 0, `Rendered Supabase Auth template ${fileName} is empty.`);
			assert.match(
				html,
				/^<!DOCTYPE html>/i,
				`Rendered Supabase Auth template ${fileName} must start with <!DOCTYPE html>.`
			);
			assert.match(
				html,
				/<\/html>$/i,
				`Rendered Supabase Auth template ${fileName} must end with </html>.`
			);
		}

		const supabaseAuthStub = [
			'services:',
			'  auth:',
			'    image: supabase/gotrue:v2.180.0',
			''
		].join('\n');
		await writeFile(supabaseAuthStubPath, supabaseAuthStub, { mode: 0o600 });

		execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				supabaseAuthTempDir,
				'-f',
				supabaseAuthStubPath,
				'-f',
				supabaseAuthOverridePath,
				'config',
				'--quiet'
			],
			{
				cwd: repoRoot,
				env,
				stdio
			}
		);

		const resolvedAuthConfigRaw = execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				supabaseAuthTempDir,
				'-f',
				supabaseAuthStubPath,
				'-f',
				supabaseAuthOverridePath,
				'config',
				'--format',
				'json'
			],
			{
				cwd: repoRoot,
				env,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', stdio]
			}
		);
		const resolvedAuthConfig = JSON.parse(resolvedAuthConfigRaw);
		const authService = resolvedAuthConfig?.services?.auth;
		const templateService = resolvedAuthConfig?.services?.['auth-email-templates'];
		assert.ok(authService, 'Resolved Supabase Auth Compose config is missing services.auth.');
		assert.ok(
			templateService,
			'Resolved Supabase Auth Compose config is missing services.auth-email-templates.'
		);
		assert.equal(
			authService.depends_on?.['auth-email-templates']?.condition,
			'service_healthy',
			'services.auth must depend on auth-email-templates with condition: service_healthy.'
		);

		for (const [serviceName, serviceConfig] of Object.entries(resolvedAuthConfig?.services ?? {})) {
			if (
				serviceName === 'auth' &&
				serviceConfig?.image === 'supabase/gotrue:v2.180.0' &&
				!serviceConfig?.build
			) {
				continue;
			}
			const serviceImage = typeof serviceConfig?.image === 'string' ? serviceConfig.image : '';
			const hasPinnedImage = PINNED_IMAGE_DIGEST_PATTERN.test(serviceImage);
			if (hasPinnedImage) {
				continue;
			}
			if (serviceConfig?.build) {
				const buildContext =
					typeof serviceConfig.build === 'string'
						? serviceConfig.build
						: String(serviceConfig.build.context ?? '');
				const dockerfileRel =
					typeof serviceConfig.build === 'string'
						? 'Dockerfile'
						: String(serviceConfig.build.dockerfile ?? 'Dockerfile');
				const buildDockerfilePath = resolve(buildContext, dockerfileRel);
				assert.ok(
					existsSync(buildDockerfilePath),
					`Service "${serviceName}" in ops/farin/supabase-auth/docker-compose.override.yml references missing build Dockerfile: ${buildDockerfilePath}.`
				);
				const relToRepo = relative(repoRoot, buildDockerfilePath);
				const isInsideRepo =
					relToRepo !== '' && !relToRepo.startsWith('..') && !isAbsolute(relToRepo);
				if (isInsideRepo && existsSync(join(repoRoot, '.git'))) {
					const trackedProbe = spawnSync(
						'git',
						['ls-files', '--error-unmatch', '--', relToRepo.split('\\').join('/')],
						{ cwd: repoRoot, env, encoding: 'utf8' }
					);
					if (!trackedProbe.error) {
						assert.equal(
							trackedProbe.status,
							0,
							`Service "${serviceName}" build Dockerfile must be tracked in git: ${relToRepo}.`
						);
					}
				}
				validatePinnedDockerfile(buildDockerfilePath, `service "${serviceName}" build Dockerfile`);
				continue;
			}
			assert.fail(
				`Service "${serviceName}" in ops/farin/supabase-auth/docker-compose.override.yml must pin an @sha256:<64-hex> image digest or declare a tracked build: Dockerfile with pinned @sha256 FROM stages (got image: ${JSON.stringify(serviceImage || null)}).`
			);
		}

		const commandTokens = Array.isArray(templateService.command)
			? templateService.command.map(String)
			: typeof templateService.command === 'string'
				? templateService.command.trim().split(/\s+/)
				: [];
		const listenFlagIndex = commandTokens.indexOf('--listen');
		const listenArg = listenFlagIndex >= 0 ? (commandTokens[listenFlagIndex + 1] ?? '') : '';
		const listenMatch = listenArg.match(/(?:^|:)(\d+)$/);
		assert.ok(
			listenMatch,
			'services.auth-email-templates command must specify a numeric --listen port.'
		);
		const listenPort = listenMatch[1];

		const rootFlagIndex = commandTokens.indexOf('--root');
		const rootArg = rootFlagIndex >= 0 ? (commandTokens[rootFlagIndex + 1] ?? '') : '';
		assert.ok(
			rootArg.startsWith('/'),
			'services.auth-email-templates command must specify --root.'
		);
		assert.ok(
			Array.isArray(templateService.volumes) &&
				templateService.volumes.some((vol) => vol?.target === rootArg && vol?.read_only === true),
			`services.auth-email-templates must mount a read-only volume at ${rootArg}.`
		);

		const healthcheck = templateService.healthcheck;
		assert.ok(
			healthcheck && healthcheck.disable !== true,
			'services.auth-email-templates must define an active healthcheck.'
		);
		assert.ok(
			Array.isArray(healthcheck.test) &&
				healthcheck.test.length >= 2 &&
				healthcheck.test[0] !== 'NONE',
			'services.auth-email-templates healthcheck.test must define a probe command.'
		);
		if (healthcheck.test[0] === 'CMD') {
			assert.ok(
				typeof healthcheck.test[1] === 'string' &&
					healthcheck.test[1].trim().length > 0 &&
					!/^https?:\/\//i.test(healthcheck.test[1]),
				'services.auth-email-templates CMD healthcheck must start with an executable name.'
			);
		}
		const healthcheckTokens =
			healthcheck.test[0] === 'CMD-SHELL'
				? String(healthcheck.test[1] ?? '')
						.split(/[\s'"]+/)
						.filter(Boolean)
				: healthcheck.test.slice(1).map(String);
		const healthcheckUrls = healthcheckTokens.filter((token) => /^https?:\/\//i.test(token));
		assert.ok(
			healthcheckUrls.length > 0,
			'services.auth-email-templates healthcheck.test must probe an HTTP template URL.'
		);
		for (const rawProbeUrl of healthcheckUrls) {
			let probeUrl;
			try {
				probeUrl = new URL(rawProbeUrl);
			} catch {
				assert.fail(`Invalid healthcheck URL in auth-email-templates: ${rawProbeUrl}`);
			}
			assert.equal(
				probeUrl.protocol,
				'http:',
				`auth-email-templates healthcheck URL must use http:: ${rawProbeUrl}`
			);
			assert.ok(
				probeUrl.hostname === '127.0.0.1' || probeUrl.hostname === 'localhost',
				`auth-email-templates healthcheck URL must target loopback: ${rawProbeUrl}`
			);
			assert.equal(
				probeUrl.port,
				listenPort,
				`auth-email-templates healthcheck port must match --listen :${listenPort}: ${rawProbeUrl}`
			);
			assert.ok(
				/^\/[^/]+\.html$/.test(probeUrl.pathname) && !probeUrl.search && !probeUrl.hash,
				`auth-email-templates healthcheck URL must reference a top-level .html template: ${rawProbeUrl}`
			);
			const probeFileName = probeUrl.pathname.slice(1);
			assert.ok(
				renderedHtmlFiles.includes(probeFileName),
				`auth-email-templates healthcheck target ${probeFileName} is not rendered by render.mjs.`
			);
		}

		const authEnv = normalizeComposeEnvironment(authService.environment);
		const templateEntries = Object.entries(authEnv)
			.filter(([key]) => key.startsWith('GOTRUE_MAILER_TEMPLATES_'))
			.sort(([a], [b]) => a.localeCompare(b));
		assert.ok(
			templateEntries.length > 0,
			'services.auth.environment must define GOTRUE_MAILER_TEMPLATES_* URLs.'
		);

		/** @type {string[]} */
		const composeTemplateFiles = [];
		for (const [envKey, rawUrl] of templateEntries) {
			assert.ok(rawUrl.trim().length > 0, `${envKey} must be a non-empty URL.`);
			let parsedUrl;
			try {
				parsedUrl = new URL(rawUrl);
			} catch {
				assert.fail(`Invalid URL in ${envKey}: ${rawUrl}`);
			}
			assert.equal(parsedUrl.protocol, 'http:', `${envKey} must use http:: ${rawUrl}`);
			assert.equal(
				parsedUrl.hostname,
				'auth-email-templates',
				`${envKey} must target host auth-email-templates: ${rawUrl}`
			);
			assert.equal(
				parsedUrl.port,
				listenPort,
				`${envKey} port must match auth-email-templates --listen :${listenPort}: ${rawUrl}`
			);
			assert.ok(
				/^\/[^/]+\.html$/.test(parsedUrl.pathname) && !parsedUrl.search && !parsedUrl.hash,
				`${envKey} must reference a top-level .html file: ${rawUrl}`
			);
			composeTemplateFiles.push(parsedUrl.pathname.slice(1));
		}

		const uniqueComposeTemplateFiles = [...new Set(composeTemplateFiles)].sort();
		assert.equal(
			uniqueComposeTemplateFiles.length,
			composeTemplateFiles.length,
			'GOTRUE_MAILER_TEMPLATES_* entries must map to distinct HTML filenames.'
		);
		assert.deepEqual(
			renderedHtmlFiles,
			uniqueComposeTemplateFiles,
			'Rendered Supabase Auth HTML filenames must match GOTRUE_MAILER_TEMPLATES_* URLs.'
		);

		if (!options.quiet) {
			console.log(
				'Farin shell scripts, Dockerfile, Compose manifest, and Supabase Auth assets passed validation.'
			);
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		await runFarinChecks();
	} catch (error) {
		if (error instanceof ShellcheckMissingError) {
			console.error(error.message);
			process.exit(1);
		}
		throw error;
	}
}
