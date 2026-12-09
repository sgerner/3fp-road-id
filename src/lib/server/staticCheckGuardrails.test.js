import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';
import ts from 'typescript';
import {
	isFarinDeployPath,
	isFarinRelevantPath,
	parsePrePushUpdates,
	partitionStagedFiles,
	runPreCommit,
	runPrePush,
	stripHookGitEnv
} from '../../../scripts/run-git-hook.mjs';
import { collectWorkflowActionViolations } from '../../../scripts/check-farin.mjs';
import { setupGitHooks } from '../../../scripts/setup-git-hooks.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const packageJsonPath = join(repoRoot, 'package.json');
const packageLockPath = join(repoRoot, 'package-lock.json');
const npmrcPath = join(repoRoot, '.npmrc');
const prettierignorePath = join(repoRoot, '.prettierignore');
const dockerignorePath = join(repoRoot, '.dockerignore');
const tsconfigPath = join(repoRoot, 'tsconfig.json');
const eslintConfigPath = join(repoRoot, 'eslint.config.js');
const ciWorkflowPath = join(repoRoot, '.github/workflows/ci.yml');
const agentsDocPath = join(repoRoot, 'AGENTS.md');
const preCommitHookPath = join(repoRoot, '.githooks/pre-commit');
const prePushHookPath = join(repoRoot, '.githooks/pre-push');
const setupGitHooksPath = join(repoRoot, 'scripts/setup-git-hooks.mjs');
const runGitHookPath = join(repoRoot, 'scripts/run-git-hook.mjs');

const EXPECTED_HEAP_MB = 4096;
const EXPECTED_COMBINED_CI_HEAP_MB = 8192;
const SVELTE_CHECK_BIN = './node_modules/svelte-check/bin/svelte-check';
const ESLINT_BIN = './node_modules/eslint/bin/eslint.js';
const EXPECTED_LINT_JS_SCRIPT =
	"eslint --cache --cache-strategy content --cache-location .cache/eslint --ignore-pattern '**/*.svelte*' --max-warnings=0 .";
const EXPECTED_TEST_SCRIPT = "node --test 'src/**/*.test.js'";
const REQUIRED_PRETTIERIGNORE_BASE_PATTERNS = [
	'package-lock.json',
	'pnpm-lock.yaml',
	'yarn.lock',
	'.cache/',
	'.eslintcache',
	'.prettiercache'
];
const REQUIRED_PRETTIERIGNORE_UNFORMATTABLE_PATTERNS = [
	'*.pdf',
	'*.pptx',
	'*.png',
	'*.webp',
	'*.jpg',
	'*.jpeg',
	'*.gif',
	'*.svg',
	'*.ico',
	'*.sql'
];
const FORBIDDEN_PRETTIERIGNORE_BROAD_PATTERNS = [
	'*.js',
	'*.mjs',
	'*.ts',
	'*.svelte',
	'*.json',
	'*.md',
	'*.html',
	'*.css',
	'*.yml',
	'*.yaml',
	'**/*.test.js',
	'docs',
	'docs/*',
	'docs/**',
	'supabase',
	'supabase/*',
	'supabase/**',
	'scripts',
	'scripts/*',
	'ops',
	'ops/*'
];
const EXPECTED_VERIFY_CONFIG_HASH =
	"${{ hashFiles('eslint.config.js', '.prettierrc', '.prettierignore', '.gitignore') }}";
const EXPECTED_VERIFY_MANIFEST_HASH = "${{ hashFiles('package.json', 'package-lock.json') }}";
const EXPECTED_VERIFY_CACHE_KEY = `\${{ runner.os }}-lint-${EXPECTED_VERIFY_CONFIG_HASH}-${EXPECTED_VERIFY_MANIFEST_HASH}-\${{ github.sha }}`;
const EXPECTED_VERIFY_RESTORE_KEYS = [
	`\${{ runner.os }}-lint-${EXPECTED_VERIFY_CONFIG_HASH}-${EXPECTED_VERIFY_MANIFEST_HASH}-`,
	`\${{ runner.os }}-lint-${EXPECTED_VERIFY_CONFIG_HASH}-`,
	'${{ runner.os }}-lint-'
];

/**
 * @typedef {{
 *   engines?: { node?: string };
 *   scripts?: Record<string, string | undefined>;
 * }} PackageManifest
 */

/**
 * @typedef {{
 *   packages?: Record<string, { bin?: Record<string, string | undefined> | undefined } | undefined>;
 * }} PackageLockManifest
 */

/**
 * @typedef {{
 *   packageJson: PackageManifest;
 *   packageLock: PackageLockManifest;
 *   npmrcSource: string;
 *   prettierignoreSource: string;
 *   dockerignoreSource: string;
 *   tsconfigSource: string;
 *   eslintConfigSource: string;
 *   ciWorkflowSource: string;
 *   agentsDocSource: string;
 *   preCommitHookSource: string;
 *   prePushHookSource: string;
 *   setupGitHooksSource: string;
 *   runGitHookSource: string;
 *   fileExists?: (relativePath: string) => boolean;
 *   fileExecutable?: (relativePath: string) => boolean;
 * }} GuardrailFixture
 */

/**
 * Loads the live repository files into a mutable fixture for guardrail verification.
 * @returns {GuardrailFixture}
 */
function loadBaselineFixture() {
	/** @type {PackageManifest} */
	const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
	/** @type {PackageLockManifest} */
	const packageLock = JSON.parse(readFileSync(packageLockPath, 'utf8'));
	return {
		packageJson,
		packageLock,
		npmrcSource: readFileSync(npmrcPath, 'utf8'),
		prettierignoreSource: readFileSync(prettierignorePath, 'utf8'),
		dockerignoreSource: readFileSync(dockerignorePath, 'utf8'),
		tsconfigSource: readFileSync(tsconfigPath, 'utf8'),
		eslintConfigSource: readFileSync(eslintConfigPath, 'utf8'),
		ciWorkflowSource: readFileSync(ciWorkflowPath, 'utf8'),
		agentsDocSource: readFileSync(agentsDocPath, 'utf8'),
		preCommitHookSource: readFileSync(preCommitHookPath, 'utf8'),
		prePushHookSource: readFileSync(prePushHookPath, 'utf8'),
		setupGitHooksSource: readFileSync(setupGitHooksPath, 'utf8'),
		runGitHookSource: readFileSync(runGitHookPath, 'utf8'),
		fileExists: (relativePath) => existsSync(join(repoRoot, relativePath)),
		fileExecutable: (relativePath) => {
			const fullPath = join(repoRoot, relativePath);
			return existsSync(fullPath) && (statSync(fullPath).mode & 0o111) !== 0;
		}
	};
}

/**
 * Deep-clones a baseline fixture except for `fileExists` so mutation tests stay isolated.
 * @param {GuardrailFixture} base
 * @returns {GuardrailFixture}
 */
function cloneFixture(base) {
	return {
		packageJson: JSON.parse(JSON.stringify(base.packageJson)),
		packageLock: base.packageLock,
		npmrcSource: base.npmrcSource,
		prettierignoreSource: base.prettierignoreSource,
		dockerignoreSource: base.dockerignoreSource,
		tsconfigSource: base.tsconfigSource,
		eslintConfigSource: base.eslintConfigSource,
		ciWorkflowSource: base.ciWorkflowSource,
		agentsDocSource: base.agentsDocSource,
		preCommitHookSource: base.preCommitHookSource,
		prePushHookSource: base.prePushHookSource,
		setupGitHooksSource: base.setupGitHooksSource,
		runGitHookSource: base.runGitHookSource,
		fileExists: base.fileExists,
		fileExecutable: base.fileExecutable
	};
}

/**
 * Extracts `--max-old-space-size=<mib>` from a direct `node` CLI invocation.
 * @param {string} command
 * @returns {number | null}
 */
function parseHeapLimitMb(command) {
	const match = command.match(/\bnode\s+--max-old-space-size=(\d+)\b/);
	return match ? Number(match[1]) : null;
}

/**
 * Validates all static check heap, CLI path, warning, tsconfig, CI, and AGENTS.md guardrails.
 * @param {GuardrailFixture} fixture
 * @returns {string[]}
 */
function collectStaticCheckGuardrailViolations(fixture) {
	/** @type {string[]} */
	const violations = [];
	const {
		packageJson,
		packageLock,
		npmrcSource,
		prettierignoreSource,
		dockerignoreSource,
		tsconfigSource,
		eslintConfigSource,
		ciWorkflowSource,
		agentsDocSource,
		preCommitHookSource,
		prePushHookSource,
		setupGitHooksSource,
		runGitHookSource
	} = fixture;
	const checkFileExists = fixture.fileExists ?? (() => true);
	const checkFileExecutable = fixture.fileExecutable ?? (() => true);

	if (packageJson.engines?.node !== '24.x') {
		violations.push(
			`Expected package.json engines.node to be "24.x", got ${JSON.stringify(packageJson.engines?.node)}`
		);
	}

	const lockSvelteCheckBin =
		packageLock.packages?.['node_modules/svelte-check']?.bin?.['svelte-check'];
	if (`./node_modules/svelte-check/${lockSvelteCheckBin ?? ''}` !== SVELTE_CHECK_BIN) {
		violations.push(
			`Expected package-lock.json svelte-check bin to resolve to ${SVELTE_CHECK_BIN}, got ${JSON.stringify(lockSvelteCheckBin)}`
		);
	}
	const lockEslintBin = packageLock.packages?.['node_modules/eslint']?.bin?.eslint;
	if (`./node_modules/eslint/${lockEslintBin ?? ''}` !== ESLINT_BIN) {
		violations.push(
			`Expected package-lock.json eslint bin to resolve to ${ESLINT_BIN}, got ${JSON.stringify(lockEslintBin)}`
		);
	}

	if (!checkFileExists(SVELTE_CHECK_BIN)) {
		violations.push(`Missing CLI entrypoint on disk: ${SVELTE_CHECK_BIN}`);
	}
	if (!checkFileExists(ESLINT_BIN)) {
		violations.push(`Missing CLI entrypoint on disk: ${ESLINT_BIN}`);
	}

	const scripts = packageJson.scripts ?? {};
	const expectedCheckCommand = `svelte-kit sync && node --max-old-space-size=${EXPECTED_HEAP_MB} ${SVELTE_CHECK_BIN} --tsconfig ./tsconfig.json --fail-on-warnings`;
	const expectedCheckCiCommand = `node --max-old-space-size=${EXPECTED_HEAP_MB} ${SVELTE_CHECK_BIN} --tsconfig ./tsconfig.json --fail-on-warnings`;
	const expectedCheckWatchCommand = `svelte-kit sync && node --max-old-space-size=${EXPECTED_HEAP_MB} ${SVELTE_CHECK_BIN} --tsconfig ./tsconfig.json --watch`;
	const expectedLintSvelteCommand = `node --max-old-space-size=${EXPECTED_HEAP_MB} ${ESLINT_BIN} --no-error-on-unmatched-pattern --max-warnings=0 '**/*.svelte' '**/*.svelte.js' '**/*.svelte.ts'`;

	/** @type {Array<[string, string]>} */
	const expectedHeapScripts = [
		['check', expectedCheckCommand],
		['check:ci', expectedCheckCiCommand],
		['check:watch', expectedCheckWatchCommand],
		['lint:svelte', expectedLintSvelteCommand]
	];

	for (const [scriptName, expectedCommand] of expectedHeapScripts) {
		const actual = scripts[scriptName] ?? '';
		if (actual !== expectedCommand) {
			violations.push(
				`Expected scripts["${scriptName}"] to equal ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(actual)}`
			);
		}
		if (/\bNODE_OPTIONS\s*=/.test(actual)) {
			violations.push(
				`scripts["${scriptName}"] must not use POSIX NODE_OPTIONS= shell prefixes: ${actual}`
			);
		}
		if (/--incremental\b|--tsgo\b/.test(actual)) {
			violations.push(
				`scripts["${scriptName}"] must not pass --incremental or --tsgo without child-process heap propagation: ${actual}`
			);
		}
		if (parseHeapLimitMb(actual) !== EXPECTED_HEAP_MB) {
			violations.push(`scripts["${scriptName}"] must set --max-old-space-size=${EXPECTED_HEAP_MB}`);
		}
	}

	for (const strictSvelteCheckScript of ['check', 'check:ci']) {
		const actual = scripts[strictSvelteCheckScript] ?? '';
		if (!/(?:^|\s)--fail-on-warnings(?:\s|$)/.test(actual)) {
			violations.push(`scripts["${strictSvelteCheckScript}"] must include --fail-on-warnings`);
		}
	}

	for (const syncScript of ['check', 'check:watch']) {
		const actual = scripts[syncScript] ?? '';
		if (!actual.startsWith('svelte-kit sync && ')) {
			violations.push(`scripts["${syncScript}"] must run "svelte-kit sync" before svelte-check`);
		}
	}

	for (const strictEslintScript of ['lint:js', 'lint:svelte']) {
		const actual = scripts[strictEslintScript] ?? '';
		if (!/(?:^|\s)--max-warnings=0(?:\s|$)/.test(actual)) {
			violations.push(`scripts["${strictEslintScript}"] must include --max-warnings=0`);
		}
	}

	if (scripts['lint:js'] !== EXPECTED_LINT_JS_SCRIPT) {
		violations.push(
			`scripts["lint:js"] must remain unchanged (${JSON.stringify(EXPECTED_LINT_JS_SCRIPT)}), got ${JSON.stringify(scripts['lint:js'])}`
		);
	}
	if (scripts.test !== EXPECTED_TEST_SCRIPT) {
		violations.push(
			`scripts["test"] must remain unchanged (${JSON.stringify(EXPECTED_TEST_SCRIPT)}), got ${JSON.stringify(scripts.test)}`
		);
	}
	for (const untouchedScript of ['lint:js', 'test']) {
		const actual = scripts[untouchedScript] ?? '';
		if (/--max-old-space-size|\bNODE_OPTIONS\b/.test(actual)) {
			violations.push(`scripts["${untouchedScript}"] must not override V8 heap limits: ${actual}`);
		}
	}

	const npmrcLines = npmrcSource
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith(';'));
	if (!npmrcLines.includes('engine-strict=true')) {
		violations.push('Expected .npmrc to keep engine-strict=true');
	}
	if (npmrcLines.some((line) => /^node-options\s*=/i.test(line))) {
		violations.push('.npmrc must not set global node-options (affects parallel npm test workers)');
	}

	const prettierignoreLines = prettierignoreSource
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'));
	const prettierignoreSet = new Set(prettierignoreLines);
	for (const requiredBasePattern of REQUIRED_PRETTIERIGNORE_BASE_PATTERNS) {
		if (!prettierignoreSet.has(requiredBasePattern)) {
			violations.push(`Expected .prettierignore to retain ${requiredBasePattern}`);
		}
	}
	for (const requiredPattern of REQUIRED_PRETTIERIGNORE_UNFORMATTABLE_PATTERNS) {
		if (!prettierignoreSet.has(requiredPattern)) {
			violations.push(
				`Expected .prettierignore to ignore unformattable pattern ${requiredPattern}`
			);
		}
		if (prettierignoreSet.has(`!${requiredPattern}`)) {
			violations.push(`Expected .prettierignore not to unignore ${requiredPattern}`);
		}
	}
	for (const forbiddenPattern of FORBIDDEN_PRETTIERIGNORE_BROAD_PATTERNS) {
		if (prettierignoreSet.has(forbiddenPattern) || prettierignoreSet.has(`/${forbiddenPattern}`)) {
			violations.push(
				`.prettierignore must not broadly exclude supported repository files via ${forbiddenPattern}`
			);
		}
	}

	const parsedTsconfig = ts.parseConfigFileTextToJson('tsconfig.json', tsconfigSource);
	if (parsedTsconfig.error) {
		violations.push(
			`Failed to parse tsconfig.json: ${ts.flattenDiagnosticMessageText(parsedTsconfig.error.messageText, '\n')}`
		);
	} else {
		/** @type {{ extends?: unknown; compilerOptions?: Record<string, unknown> }} */
		const tsconfig = parsedTsconfig.config ?? {};
		const compilerOptions = tsconfig.compilerOptions ?? {};
		if (tsconfig.extends !== '$app/tsconfig') {
			violations.push(
				`Expected tsconfig.json extends "$app/tsconfig", got ${JSON.stringify(tsconfig.extends)}`
			);
		}
		if (compilerOptions.allowJs !== true) {
			violations.push('Expected tsconfig.json compilerOptions.allowJs to remain true');
		}
		if (compilerOptions.checkJs !== true) {
			violations.push('Expected tsconfig.json compilerOptions.checkJs to remain true');
		}
		if (compilerOptions.strict !== true) {
			violations.push('Expected tsconfig.json compilerOptions.strict to remain true');
		}
	}

	if (!/\bprojectService\s*:\s*true\b/.test(eslintConfigSource)) {
		violations.push('Expected eslint.config.js to keep parserOptions.projectService: true');
	}

	if (/\bNODE_OPTIONS\b/.test(ciWorkflowSource)) {
		violations.push(
			'.github/workflows/ci.yml must not set NODE_OPTIONS (keep heap limits scoped to static check scripts)'
		);
	}

	violations.push(...collectWorkflowActionViolations(ciWorkflowSource, '.github/workflows/ci.yml'));

	const verifyStart = ciWorkflowSource.indexOf('\n  verify:\n');
	const buildStart = ciWorkflowSource.indexOf('\n  build:\n');
	if (verifyStart === -1 || buildStart === -1 || buildStart <= verifyStart) {
		violations.push('Expected verify and build jobs in .github/workflows/ci.yml');
	} else {
		const verifySection = ciWorkflowSource.slice(verifyStart, buildStart);
		if (!/hashFiles\([^)]*'package\.json'/.test(verifySection)) {
			violations.push('Expected CI verify cache key to hash package.json');
		}
		const lintCacheMatch = verifySection.match(
			/- uses: actions\/cache@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+path: \.cache\n\s+key: ([^\n]+)\n\s+restore-keys: \|\n((?:\s{12}[^\n]+\n?)+)/
		);
		if (!lintCacheMatch) {
			violations.push(
				'Expected CI verify job to configure actions/cache for .cache with key and restore-keys block'
			);
		} else {
			const actualCacheKey = lintCacheMatch[1].trim();
			const actualRestoreKeys = lintCacheMatch[2]
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0);
			if (actualCacheKey !== EXPECTED_VERIFY_CACHE_KEY) {
				violations.push(
					`Expected CI verify cache key to order config hashes before manifest hashes (${EXPECTED_VERIFY_CACHE_KEY}), got ${actualCacheKey}`
				);
			}
			if (
				actualRestoreKeys.length !== EXPECTED_VERIFY_RESTORE_KEYS.length ||
				actualRestoreKeys.some((key, index) => key !== EXPECTED_VERIFY_RESTORE_KEYS[index])
			) {
				violations.push(
					`Expected CI verify restore-keys to equal ${JSON.stringify(EXPECTED_VERIFY_RESTORE_KEYS)}, got ${JSON.stringify(actualRestoreKeys)}`
				);
			}
		}
		const parallelStepPattern =
			/- name: Lint Svelte and check types in parallel\n\s+run: \|\n\s+status=0\n\s+npm run lint:svelte &\n\s+lint_svelte_pid=\$!\n\s+npm run check:ci &\n\s+check_ci_pid=\$!\n\s+wait "\$lint_svelte_pid" \|\| status=\$\?\n\s+wait "\$check_ci_pid" \|\| status=\$\?\n\s+exit "\$status"/;
		if (!parallelStepPattern.test(verifySection)) {
			violations.push(
				'Expected CI verify step "Lint Svelte and check types in parallel" to run npm run lint:svelte and npm run check:ci concurrently and propagate exit status'
			);
		}
	}

	const lintSvelteHeap = parseHeapLimitMb(scripts['lint:svelte'] ?? '') ?? 0;
	const checkCiHeap = parseHeapLimitMb(scripts['check:ci'] ?? '') ?? 0;
	if (lintSvelteHeap + checkCiHeap !== EXPECTED_COMBINED_CI_HEAP_MB) {
		violations.push(
			`Expected concurrent lint:svelte + check:ci heap ceiling to equal ${EXPECTED_COMBINED_CI_HEAP_MB} MiB, got ${lintSvelteHeap + checkCiHeap} MiB`
		);
	}

	const agentsLines = agentsDocSource.split(/\r?\n/);
	const checksBullet = agentsLines[15] ?? '';
	if (
		!checksBullet.startsWith('- Before committing code changes,') ||
		!checksBullet.includes('`check`') ||
		!checksBullet.includes('`check:ci`') ||
		!checksBullet.includes('`check:watch`') ||
		!checksBullet.includes('`lint:svelte`') ||
		!checksBullet.includes('--max-old-space-size=4096') ||
		!/4,?096 MiB/.test(checksBullet) ||
		!checksBullet.includes('Node 24')
	) {
		violations.push(
			'Expected AGENTS.md:L16 to document 4,096 MiB (--max-old-space-size=4096) V8 heap limits for check, check:ci, check:watch, and lint:svelte on Node 24'
		);
	}
	if (!checksBullet.includes('.githooks') || !checksBullet.includes('core.hooksPath')) {
		violations.push(
			'Expected AGENTS.md:L16 to document tracked .githooks and local core.hooksPath configuration'
		);
	}

	const prepareScript = scripts.prepare ?? '';
	if (
		!prepareScript.startsWith('svelte-kit sync && ') ||
		!prepareScript.includes('.git') ||
		!prepareScript.includes('scripts/setup-git-hooks.mjs')
	) {
		violations.push(
			'Expected scripts["prepare"] to run "svelte-kit sync" and guard scripts/setup-git-hooks.mjs on .git existence'
		);
	}

	for (const requiredHookFile of [
		'.githooks/pre-commit',
		'.githooks/pre-push',
		'scripts/setup-git-hooks.mjs',
		'scripts/run-git-hook.mjs'
	]) {
		if (!checkFileExists(requiredHookFile)) {
			violations.push(`Missing Git hook asset on disk: ${requiredHookFile}`);
		}
	}
	for (const executableHookFile of ['.githooks/pre-commit', '.githooks/pre-push']) {
		if (!checkFileExecutable(executableHookFile)) {
			violations.push(`Expected Git hook script to be executable: ${executableHookFile}`);
		}
	}
	if (
		!preCommitHookSource.includes('scripts/run-git-hook.mjs') ||
		!preCommitHookSource.includes('pre-commit')
	) {
		violations.push(
			'Expected .githooks/pre-commit to delegate to scripts/run-git-hook.mjs pre-commit'
		);
	}
	if (
		!prePushHookSource.includes('scripts/run-git-hook.mjs') ||
		!prePushHookSource.includes('pre-push')
	) {
		violations.push('Expected .githooks/pre-push to delegate to scripts/run-git-hook.mjs pre-push');
	}

	const dockerignoreLines = dockerignoreSource
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'));
	if (!dockerignoreLines.includes('.githooks')) {
		violations.push('Expected .dockerignore to exclude .githooks');
	}

	if (
		!setupGitHooksSource.includes('core.hooksPath') ||
		!setupGitHooksSource.includes('.githooks') ||
		!setupGitHooksSource.includes('.git')
	) {
		violations.push(
			'Expected scripts/setup-git-hooks.mjs to configure local core.hooksPath to .githooks when .git exists'
		);
	}
	if (
		!runGitHookSource.includes('--ignore-unknown') ||
		!runGitHookSource.includes('--max-warnings=0') ||
		!runGitHookSource.includes(ESLINT_BIN) ||
		!runGitHookSource.includes('--max-old-space-size=') ||
		!runGitHookSource.includes('scripts/check-supabase-migrations.mjs') ||
		!runGitHookSource.includes('scripts/check-farin.mjs') ||
		!runGitHookSource.includes('check:migrations') ||
		!runGitHookSource.includes('test:farin')
	) {
		violations.push(
			'Expected scripts/run-git-hook.mjs to enforce Prettier --ignore-unknown, strict ESLint with 4,096 MiB Svelte heap, migration/Farin pre-commit checks, and pre-push checks'
		);
	}

	return violations;
}

test('Svelte static check scripts, tsconfig, CI verify workflow, and AGENTS.md enforce 4,096 MiB V8 heap and strict warning guardrails', () => {
	const baseline = loadBaselineFixture();
	const violations = collectStaticCheckGuardrailViolations(baseline);
	assert.deepEqual(violations, [], violations.join('\n'));
});

test('guardrail validator rejects simulated removal or weakening of heap flags, CLI paths, warning flags, tsconfig strictness, or CI/AGENTS parity', () => {
	const baseline = loadBaselineFixture();

	/** @type {Array<{ name: string; mutate: (fixture: GuardrailFixture) => void; expectedPattern: RegExp }>} */
	const cases = [
		{
			name: 'removing --max-old-space-size=4096 from check',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts.check =
						'svelte-kit sync && svelte-check --tsconfig ./tsconfig.json --fail-on-warnings';
				}
			},
			expectedPattern: /scripts\["check"\].*--max-old-space-size=4096/
		},
		{
			name: 'removing --max-old-space-size=4096 from check:ci',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts['check:ci'] =
						'svelte-check --tsconfig ./tsconfig.json --fail-on-warnings';
				}
			},
			expectedPattern: /scripts\["check:ci"\].*--max-old-space-size=4096/
		},
		{
			name: 'removing --max-old-space-size=4096 from check:watch',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts['check:watch'] =
						'svelte-kit sync && svelte-check --tsconfig ./tsconfig.json --watch';
				}
			},
			expectedPattern: /scripts\["check:watch"\].*--max-old-space-size=4096/
		},
		{
			name: 'removing --max-old-space-size=4096 from lint:svelte',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts['lint:svelte'] =
						"eslint --no-error-on-unmatched-pattern --max-warnings=0 '**/*.svelte' '**/*.svelte.js' '**/*.svelte.ts'";
				}
			},
			expectedPattern: /scripts\["lint:svelte"\].*--max-old-space-size=4096/
		},
		{
			name: 'using POSIX NODE_OPTIONS shell prefix instead of direct node CLI entrypoint',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts['check:ci'] =
						'NODE_OPTIONS=--max-old-space-size=4096 svelte-check --tsconfig ./tsconfig.json --fail-on-warnings';
				}
			},
			expectedPattern: /must not use POSIX NODE_OPTIONS=/
		},
		{
			name: 'passing --incremental to svelte-check without child-process heap propagation',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts['check:ci'] = `${f.packageJson.scripts['check:ci']} --incremental`;
				}
			},
			expectedPattern: /must not pass --incremental or --tsgo/
		},
		{
			name: 'removing --fail-on-warnings from check',
			mutate: (f) => {
				if (f.packageJson.scripts?.check) {
					f.packageJson.scripts.check = f.packageJson.scripts.check.replace(
						' --fail-on-warnings',
						''
					);
				}
			},
			expectedPattern: /scripts\["check"\] must include --fail-on-warnings/
		},
		{
			name: 'removing --fail-on-warnings from check:ci',
			mutate: (f) => {
				if (f.packageJson.scripts?.['check:ci']) {
					f.packageJson.scripts['check:ci'] = f.packageJson.scripts['check:ci'].replace(
						' --fail-on-warnings',
						''
					);
				}
			},
			expectedPattern: /scripts\["check:ci"\] must include --fail-on-warnings/
		},
		{
			name: 'removing --max-warnings=0 from lint:svelte',
			mutate: (f) => {
				if (f.packageJson.scripts?.['lint:svelte']) {
					f.packageJson.scripts['lint:svelte'] = f.packageJson.scripts['lint:svelte'].replace(
						' --max-warnings=0',
						''
					);
				}
			},
			expectedPattern: /scripts\["lint:svelte"\] must include --max-warnings=0/
		},
		{
			name: 'removing --max-warnings=0 from lint:js',
			mutate: (f) => {
				if (f.packageJson.scripts?.['lint:js']) {
					f.packageJson.scripts['lint:js'] = f.packageJson.scripts['lint:js'].replace(
						' --max-warnings=0',
						''
					);
				}
			},
			expectedPattern: /scripts\["lint:js"\] must include --max-warnings=0/
		},
		{
			name: 'adding heap flags to npm test workers',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts.test = "node --max-old-space-size=4096 --test 'src/**/*.test.js'";
				}
			},
			expectedPattern: /scripts\["test"\] must not override V8 heap limits/
		},
		{
			name: 'adding node-options to .npmrc',
			mutate: (f) => {
				f.npmrcSource = `${f.npmrcSource}node-options=--max-old-space-size=4096\n`;
			},
			expectedPattern: /\.npmrc must not set global node-options/
		},
		{
			name: 'setting global NODE_OPTIONS in .github/workflows/ci.yml',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					'  PUBLIC_URL_BASE: https://3fp.org\n',
					'  PUBLIC_URL_BASE: https://3fp.org\n  NODE_OPTIONS: --max-old-space-size=4096\n'
				);
			},
			expectedPattern: /\.github\/workflows\/ci\.yml must not set NODE_OPTIONS/
		},
		{
			name: 'disabling checkJs or strict in tsconfig.json',
			mutate: (f) => {
				f.tsconfigSource = f.tsconfigSource
					.replace('"checkJs": true', '"checkJs": false')
					.replace('"strict": true', '"strict": false');
			},
			expectedPattern: /compilerOptions\.checkJs to remain true/
		},
		{
			name: 'removing 4,096 MiB V8 heap limit documentation from AGENTS.md:L16',
			mutate: (f) => {
				f.agentsDocSource = f.agentsDocSource.replace('--max-old-space-size=4096', '');
			},
			expectedPattern: /AGENTS\.md:L16 to document 4,096 MiB/
		},
		{
			name: 'removing binary asset globs from .prettierignore',
			mutate: (f) => {
				f.prettierignoreSource = f.prettierignoreSource
					.replace(/^\*\.pdf\r?\n/m, '')
					.replace(/^\*\.webp\r?\n/m, '');
			},
			expectedPattern: /Expected \.prettierignore to ignore unformattable pattern \*\.pdf/
		},
		{
			name: 'removing *.sql from .prettierignore',
			mutate: (f) => {
				f.prettierignoreSource = f.prettierignoreSource.replace(/^\*\.sql\r?\n?/m, '');
			},
			expectedPattern: /Expected \.prettierignore to ignore unformattable pattern \*\.sql/
		},
		{
			name: 'broadly excluding markdown or docs directories in .prettierignore',
			mutate: (f) => {
				f.prettierignoreSource = `${f.prettierignoreSource}\ndocs/*\n`;
			},
			expectedPattern:
				/\.prettierignore must not broadly exclude supported repository files via docs\/\*/
		},
		{
			name: 'hashing package.json before config files in CI verify cache key',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					`key: ${EXPECTED_VERIFY_CACHE_KEY}`,
					"key: ${{ runner.os }}-lint-${{ hashFiles('package.json', 'package-lock.json', 'eslint.config.js', '.prettierrc', '.prettierignore', '.gitignore') }}-${{ github.sha }}"
				);
			},
			expectedPattern: /Expected CI verify cache key to order config hashes before manifest hashes/
		},
		{
			name: 'dropping config-only and runner-lint fallback prefixes from CI verify restore-keys',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					`          restore-keys: |\n            ${EXPECTED_VERIFY_RESTORE_KEYS.join('\n            ')}`,
					`          restore-keys: |\n            ${EXPECTED_VERIFY_RESTORE_KEYS[0]}`
				);
			},
			expectedPattern: /Expected CI verify restore-keys to equal/
		},
		{
			name: 'dropping final runner.os-lint- fallback prefix from CI verify restore-keys',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					`          restore-keys: |\n            ${EXPECTED_VERIFY_RESTORE_KEYS.join('\n            ')}`,
					`          restore-keys: |\n            ${EXPECTED_VERIFY_RESTORE_KEYS[0]}\n            ${EXPECTED_VERIFY_RESTORE_KEYS[1]}`
				);
			},
			expectedPattern: /Expected CI verify restore-keys to equal/
		},
		{
			name: 'removing .git guard for setup-git-hooks.mjs from prepare script',
			mutate: (f) => {
				if (f.packageJson.scripts) {
					f.packageJson.scripts.prepare = 'svelte-kit sync';
				}
			},
			expectedPattern: /scripts\["prepare"\].*setup-git-hooks\.mjs/
		},
		{
			name: 'removing .githooks from .dockerignore',
			mutate: (f) => {
				f.dockerignoreSource = f.dockerignoreSource.replace(/^\.githooks\r?\n/m, '');
			},
			expectedPattern: /Expected \.dockerignore to exclude \.githooks/
		},
		{
			name: 'making .githooks/pre-commit non-executable',
			mutate: (f) => {
				f.fileExecutable = (relativePath) => relativePath !== '.githooks/pre-commit';
			},
			expectedPattern: /Expected Git hook script to be executable: \.githooks\/pre-commit/
		},
		{
			name: 'weakening strict flags in scripts/run-git-hook.mjs',
			mutate: (f) => {
				f.runGitHookSource = f.runGitHookSource.replaceAll('--max-warnings=0', '');
			},
			expectedPattern: /Expected scripts\/run-git-hook\.mjs to enforce Prettier --ignore-unknown/
		},
		{
			name: 'removing .githooks documentation from AGENTS.md:L16',
			mutate: (f) => {
				f.agentsDocSource = f.agentsDocSource
					.replaceAll('.githooks', '')
					.replaceAll('core.hooksPath', '');
			},
			expectedPattern: /Expected AGENTS\.md:L16 to document tracked \.githooks/
		},
		{
			name: 'unpinning an external action in .github/workflows/ci.yml',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					/actions\/setup-node@[0-9a-f]{40}/,
					'actions/setup-node@v7'
				);
			},
			expectedPattern:
				/external action "actions\/setup-node@v7" must pin a 40-character hexadecimal commit SHA/
		},
		{
			name: 'removing persist-credentials: false from an actions/checkout step in .github/workflows/ci.yml',
			mutate: (f) => {
				f.ciWorkflowSource = f.ciWorkflowSource.replace(
					'        with:\n          persist-credentials: false\n',
					''
				);
			},
			expectedPattern: /actions\/checkout step must set "persist-credentials: false" under with:/
		}
	];

	for (const testCase of cases) {
		const mutated = cloneFixture(baseline);
		testCase.mutate(mutated);
		const violations = collectStaticCheckGuardrailViolations(mutated);
		assert.ok(
			violations.some((violation) => testCase.expectedPattern.test(violation)),
			`Expected guardrail violation matching ${testCase.expectedPattern} for "${testCase.name}", got: ${JSON.stringify(violations)}`
		);
	}
});

test('.prettierignore excludes binary assets and SQL while keeping supported source, config, and markdown files formattable', async () => {
	const ignorePath = [join(repoRoot, '.gitignore'), prettierignorePath];
	const plugins = ['prettier-plugin-svelte', 'prettier-plugin-tailwindcss'];

	for (const ignoredSample of [
		'docs/3ftwiki/report.pdf',
		'docs/3ftwiki/slides.pptx',
		'static/logo.png',
		'static/hero.webp',
		'static/photo.jpg',
		'static/photo.jpeg',
		'static/banner.gif',
		'static/icon.svg',
		'static/favicon.ico',
		'supabase/migrations/20261124041500_learn_search_reclassify_and_report_guard.sql',
		'supabase/tests/baseline_safety.sql',
		'package-lock.json'
	]) {
		const info = await prettier.getFileInfo(join(repoRoot, ignoredSample), {
			ignorePath,
			plugins
		});
		assert.equal(info.ignored, true, `Expected Prettier to ignore ${ignoredSample}`);
	}

	for (const supportedSample of [
		'package.json',
		'.prettierrc',
		'eslint.config.js',
		'.github/workflows/ci.yml',
		'AGENTS.md',
		'docs/design-language.md',
		'docs/3ftwiki/alt-text-manifest.json',
		'src/app.html',
		'src/hooks.server.js',
		'src/lib/server/staticCheckGuardrails.test.js'
	]) {
		const info = await prettier.getFileInfo(join(repoRoot, supportedSample), {
			ignorePath,
			plugins
		});
		assert.equal(info.ignored, false, `Expected Prettier not to ignore ${supportedSample}`);
		assert.notEqual(info.inferredParser, null, `Expected Prettier parser for ${supportedSample}`);
	}
});

test('setupGitHooks configures local core.hooksPath in clones and worktrees, preserves custom overrides, and skips cleanly without .git', () => {
	const tempRoot = mkdtempSync(join(tmpdir(), '3fp-githooks-setup-'));
	try {
		// Isolated directory without .git (matches Docker build context)
		const noGitDir = join(tempRoot, 'no-git');
		mkdirSync(noGitDir, { recursive: true });
		const noGitResult = setupGitHooks({ cwd: noGitDir });
		assert.equal(noGitResult.status, 'skipped-no-git');

		// Standard Git clone
		const repoDir = join(tempRoot, 'repo');
		mkdirSync(join(repoDir, '.githooks'), { recursive: true });
		const init = spawnSync('git', ['init', '-b', 'main'], { cwd: repoDir, encoding: 'utf8' });
		assert.equal(init.status, 0, init.stderr);

		const configured = setupGitHooks({ cwd: repoDir });
		assert.equal(configured.status, 'configured');
		assert.equal(configured.hooksPath, '.githooks');
		const configuredValue = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
			cwd: repoDir,
			encoding: 'utf8'
		});
		assert.equal(configuredValue.status, 0);
		assert.equal(configuredValue.stdout.trim(), '.githooks');

		// Idempotent re-run
		const already = setupGitHooks({ cwd: repoDir });
		assert.equal(already.status, 'already-configured');

		// Preserves custom override
		spawnSync('git', ['config', '--local', 'core.hooksPath', '.custom-hooks'], { cwd: repoDir });
		const preserved = setupGitHooks({ cwd: repoDir });
		assert.equal(preserved.status, 'skipped-custom-override');
		assert.equal(preserved.hooksPath, '.custom-hooks');

		// Git worktree (.git is a file, not a directory)
		spawnSync('git', ['config', '--local', '--unset', 'core.hooksPath'], { cwd: repoDir });
		spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
		spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
		writeFileSync(join(repoDir, 'README.md'), '# temp\n');
		spawnSync('git', ['add', 'README.md'], { cwd: repoDir });
		spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

		const worktreeDir = join(tempRoot, 'worktree');
		const wt = spawnSync('git', ['worktree', 'add', '-b', 'wt-branch', worktreeDir], {
			cwd: repoDir,
			encoding: 'utf8'
		});
		assert.equal(wt.status, 0, wt.stderr);
		mkdirSync(join(worktreeDir, '.githooks'), { recursive: true });
		const wtResult = setupGitHooks({ cwd: worktreeDir });
		assert.equal(wtResult.status, 'configured');
		const wtValue = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
			cwd: worktreeDir,
			encoding: 'utf8'
		});
		assert.equal(wtValue.status, 0);
		assert.equal(wtValue.stdout.trim(), '.githooks');
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test('Git hook runner partitions staged files accurately and skips pre-push checks on branch deletion', () => {
	const plan = partitionStagedFiles(
		[
			'src/routes/+page.svelte',
			'src/lib/state.svelte.ts',
			'src/lib/util.js',
			'supabase/migrations/20261207120000_example.sql',
			'ops/farin/compose.yaml',
			'README.md'
		],
		[
			'src/routes/+page.svelte',
			'src/lib/state.svelte.ts',
			'src/lib/util.js',
			'ops/farin/compose.yaml',
			'README.md'
		]
	);
	assert.deepEqual(plan.eslintSvelteFiles, ['src/routes/+page.svelte', 'src/lib/state.svelte.ts']);
	assert.deepEqual(plan.eslintScriptFiles, ['src/lib/util.js']);
	assert.equal(plan.runMigrationsCheck, true);
	assert.equal(plan.runFarinCheck, true);

	for (const relevantPath of [
		'.dockerignore',
		'ops/farin/compose.yaml',
		'.github/workflows/ci.yml',
		'.github/workflows/release.yaml',
		'scripts/helper.sh',
		'helper.sh',
		'.githooks/pre-commit',
		'.githooks/pre-push',
		'scripts/check-farin.mjs'
	]) {
		assert.equal(
			isFarinRelevantPath(relevantPath),
			true,
			`Expected isFarinRelevantPath("${relevantPath}") to be true`
		);
		const stagedPlan = partitionStagedFiles([relevantPath], [relevantPath]);
		assert.equal(
			stagedPlan.runFarinCheck,
			true,
			`Expected partitionStagedFiles to trigger runFarinCheck for "${relevantPath}"`
		);
	}

	for (const deployPath of ['.dockerignore', 'ops/farin/compose.yaml']) {
		assert.equal(isFarinDeployPath(deployPath), true);
	}
	for (const nonDeployPath of [
		'.github/workflows/ci.yml',
		'.github/workflows/release.yaml',
		'scripts/helper.sh',
		'.githooks/pre-commit',
		'scripts/check-farin.mjs',
		'README.md'
	]) {
		assert.equal(
			isFarinDeployPath(nonDeployPath),
			false,
			`Expected isFarinDeployPath("${nonDeployPath}") to be false`
		);
	}

	const unrelatedPlan = partitionStagedFiles(['README.md', 'src/lib/util.js'], ['README.md']);
	assert.equal(unrelatedPlan.runFarinCheck, false);
	assert.equal(unrelatedPlan.runMigrationsCheck, false);

	const deleteStdin =
		'(delete) 0000000000000000000000000000000000000000 refs/heads/old-branch 1111111111111111111111111111111111111111\n';
	const parsedDeletes = parsePrePushUpdates(deleteStdin);
	assert.equal(parsedDeletes.length, 1);
	assert.equal(parsedDeletes[0].isDelete, true);

	/** @type {string[][]} */
	const invokedArgs = [];
	const deleteExit = runPrePush({
		cwd: repoRoot,
		stdinText: deleteStdin,
		runCommand: (spec) => {
			invokedArgs.push(spec.args);
			return 0;
		}
	});
	assert.equal(deleteExit, 0);
	assert.deepEqual(invokedArgs, []);

	/** @type {string[][]} */
	const pushInvokedArgs = [];
	const pushStdin =
		'refs/heads/feature 2222222222222222222222222222222222222222 refs/heads/feature 0000000000000000000000000000000000000000\n';
	const pushExit = runPrePush({
		cwd: repoRoot,
		stdinText: pushStdin,
		runCommand: (spec) => {
			pushInvokedArgs.push(spec.args);
			return 0;
		}
	});
	assert.equal(pushExit, 0);
	assert.deepEqual(pushInvokedArgs.slice(0, 2), [
		['run', 'check'],
		['run', 'check:migrations']
	]);

	// Verify runPrePush scopes check:farin vs test:farin based on pushed commit diff paths.
	const tempRoot = mkdtempSync(join(tmpdir(), '3fp-pre-push-scope-'));
	try {
		/** @param {string[]} args */
		const runGit = (args) => {
			const res = spawnSync('git', args, { cwd: tempRoot, encoding: 'utf8' });
			assert.equal(res.status, 0, res.stderr || res.stdout);
			return res.stdout.trim();
		};
		runGit(['init', '-b', 'main']);
		runGit(['config', 'user.email', 'test@example.com']);
		runGit(['config', 'user.name', 'Test User']);
		writeFileSync(join(tempRoot, 'README.md'), '# init\n');
		runGit(['add', 'README.md']);
		runGit(['commit', '-m', 'init']);
		const baseSha = runGit(['rev-parse', 'HEAD']);

		/**
		 * @param {string} relPath
		 * @param {string} content
		 * @returns {string[][]}
		 */
		const pushSingleFileEdit = (relPath, content) => {
			runGit(['checkout', '-B', 'test-branch', baseSha]);
			const fullPath = join(tempRoot, relPath);
			mkdirSync(join(fullPath, '..'), { recursive: true });
			writeFileSync(fullPath, content);
			runGit(['add', relPath]);
			runGit(['commit', '-m', `edit ${relPath}`]);
			const headSha = runGit(['rev-parse', 'HEAD']);
			/** @type {string[][]} */
			const argsList = [];
			const exitCode = runPrePush({
				cwd: tempRoot,
				stdinText: `refs/heads/test-branch ${headSha} refs/heads/test-branch ${baseSha}\n`,
				runCommand: (spec) => {
					argsList.push(spec.args);
					return 0;
				}
			});
			assert.equal(exitCode, 0);
			return argsList;
		};

		// Unrelated edit: runs only check + check:migrations.
		assert.deepEqual(pushSingleFileEdit('README.md', '# updated\n'), [
			['run', 'check'],
			['run', 'check:migrations']
		]);

		// Workflow, non-Farin *.sh, .githooks/*, and scripts/check-farin.mjs: run check:farin, NOT test:farin.
		for (const checkOnlyCase of [
			{ path: '.github/workflows/ci.yml', content: 'name: CI\n' },
			{ path: '.github/workflows/nightly.yaml', content: 'name: Nightly\n' },
			{ path: 'scripts/helper.sh', content: '#!/usr/bin/env bash\necho ok\n' },
			{ path: '.githooks/pre-commit', content: '#!/bin/sh\necho ok\n' },
			{ path: 'scripts/check-farin.mjs', content: '// check\n' }
		]) {
			assert.deepEqual(
				pushSingleFileEdit(checkOnlyCase.path, checkOnlyCase.content),
				[
					['run', 'check'],
					['run', 'check:migrations'],
					['run', 'check:farin']
				],
				`Expected pre-push for ${checkOnlyCase.path} to run check:farin without test:farin`
			);
		}

		// Farin deployment paths (.dockerignore and ops/farin/*): run both check:farin and test:farin.
		for (const deployCase of [
			{ path: '.dockerignore', content: '.git\n' },
			{ path: 'ops/farin/compose.yaml', content: 'services: {}\n' }
		]) {
			assert.deepEqual(
				pushSingleFileEdit(deployCase.path, deployCase.content),
				[
					['run', 'check'],
					['run', 'check:migrations'],
					['run', 'check:farin'],
					['run', 'test:farin']
				],
				`Expected pre-push for ${deployCase.path} to run both check:farin and test:farin`
			);
		}

		// Verify check:farin (and all other pre-push commands) receive childEnv with hook Git env
		// vars stripped and caller/pre-push env overrides preserved.
		runGit(['checkout', '-B', 'test-env-branch', baseSha]);
		mkdirSync(join(tempRoot, '.github/workflows'), { recursive: true });
		writeFileSync(join(tempRoot, '.github/workflows/env-check.yml'), 'name: Env Check\n');
		runGit(['add', '.github/workflows/env-check.yml']);
		runGit(['commit', '-m', 'edit workflow for env check']);
		const envHeadSha = runGit(['rev-parse', 'HEAD']);
		const fixtureGitDir = runGit(['rev-parse', '--absolute-git-dir']);
		const hookEnv = {
			...process.env,
			GIT_DIR: fixtureGitDir,
			GIT_WORK_TREE: tempRoot,
			GIT_INDEX_FILE: join(fixtureGitDir, 'index'),
			GIT_PREFIX: '',
			GIT_PUSH_OPTION_COUNT: '1',
			GIT_PUSH_OPTION_0: 'ci.skip',
			PRE_PUSH_ENV_OVERRIDE: 'farin-check-override'
		};
		const expectedChildEnv = stripHookGitEnv(hookEnv);
		/** @type {Array<{ args: string[]; env: NodeJS.ProcessEnv }>} */
		const recordedSpecs = [];
		const envExitCode = runPrePush({
			cwd: tempRoot,
			env: hookEnv,
			stdinText: `refs/heads/test-env-branch ${envHeadSha} refs/heads/test-env-branch ${baseSha}\n`,
			runCommand: (spec) => {
				recordedSpecs.push({ args: spec.args, env: spec.env });
				return 0;
			}
		});
		assert.equal(envExitCode, 0);
		assert.deepEqual(
			recordedSpecs.map((spec) => spec.args),
			[
				['run', 'check'],
				['run', 'check:migrations'],
				['run', 'check:farin']
			]
		);
		const farinCheckSpec = recordedSpecs.find(
			(spec) => spec.args[0] === 'run' && spec.args[1] === 'check:farin'
		);
		assert.ok(farinCheckSpec, 'expected check:farin to be invoked');
		assert.equal(farinCheckSpec.env.PRE_PUSH_ENV_OVERRIDE, 'farin-check-override');
		assert.equal(farinCheckSpec.env.GIT_DIR, undefined);
		assert.equal(farinCheckSpec.env.GIT_WORK_TREE, undefined);
		assert.equal(farinCheckSpec.env.GIT_INDEX_FILE, undefined);
		assert.equal(farinCheckSpec.env.GIT_PREFIX, undefined);
		assert.equal(farinCheckSpec.env.GIT_PUSH_OPTION_COUNT, undefined);
		assert.equal(farinCheckSpec.env.GIT_PUSH_OPTION_0, undefined);
		for (const spec of recordedSpecs) {
			assert.deepEqual(spec.env, expectedChildEnv);
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

/**
 * Runs a git command in a fixture repo and asserts exit code 0.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function runGitFixture(cwd, args) {
	const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
	assert.equal(
		result.status,
		0,
		`git ${args.join(' ')} failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
	);
	return (result.stdout ?? '').trim();
}

/**
 * Creates a minimal temporary Git repository with Prettier, ESLint, and migration check scripts
 * configured so `runPreCommit` can be exercised end-to-end against isolated index snapshots.
 *
 * @param {string} tempRoot
 * @returns {string}
 */
function createPreCommitFixtureRepo(tempRoot) {
	const fixtureRepo = join(tempRoot, 'repo');
	mkdirSync(join(fixtureRepo, 'src'), { recursive: true });
	mkdirSync(join(fixtureRepo, 'scripts'), { recursive: true });
	mkdirSync(join(fixtureRepo, 'supabase/migrations'), { recursive: true });

	runGitFixture(fixtureRepo, ['init', '-b', 'main']);
	runGitFixture(fixtureRepo, ['config', 'user.email', 'test@example.com']);
	runGitFixture(fixtureRepo, ['config', 'user.name', 'Test User']);

	for (const relPath of [
		'.prettierrc',
		'.prettierignore',
		'.gitignore',
		'package.json',
		'eslint.config.js',
		'scripts/check-supabase-migrations.mjs'
	]) {
		copyFileSync(join(repoRoot, relPath), join(fixtureRepo, relPath));
	}

	writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = 1;\n');
	writeFileSync(join(fixtureRepo, 'supabase/migrations/20260101000000_init.sql'), 'select 1;\n');

	runGitFixture(fixtureRepo, ['add', '.']);
	runGitFixture(fixtureRepo, ['commit', '-m', 'initial fixture']);

	symlinkSync(join(repoRoot, 'node_modules'), join(fixtureRepo, 'node_modules'), 'junction');
	return fixtureRepo;
}

test('runPreCommit validates the exact staged Git index snapshot without modifying the working tree', () => {
	// CI push/PR event context points the migration check at commits the fixture repo lacks.
	const ciEventKeys = ['GITHUB_EVENT_NAME', 'GITHUB_EVENT_BEFORE', 'GITHUB_BASE_REF'];
	const savedCiEnv = ciEventKeys.map((key) => process.env[key]);
	for (const key of ciEventKeys) delete process.env[key];
	const tempRoot = mkdtempSync(join(tmpdir(), '3fp-pre-commit-test-'));
	try {
		const fixtureRepo = createPreCommitFixtureRepo(tempRoot);

		/**
		 * Executes commands quietly while recording each CommandSpec for assertions.
		 *
		 * @param {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} recorded
		 */
		const makeRecordingRunner = (recorded) => (spec) => {
			recorded.push(spec);
			const result = spawnSync(spec.command, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
				encoding: 'utf8',
				stdio: 'pipe'
			});
			return result.status ?? 1;
		};

		// 1. Modified-after-staging bypass: broken staged blob must fail even if fixed on disk.
		writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = undeclaredVar;\n');
		runGitFixture(fixtureRepo, ['add', 'src/example.js']);
		writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = 1;\n');

		/** @type {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} */
		const modifiedSpecs = [];
		const modifiedExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: makeRecordingRunner(modifiedSpecs)
		});
		assert.notEqual(modifiedExit, 0, 'broken staged blob fixed on disk must still fail');
		assert.ok(modifiedSpecs.length > 0);
		assert.notEqual(modifiedSpecs[0].cwd, fixtureRepo);
		assert.equal(existsSync(modifiedSpecs[0].cwd), false, 'snapshot dir must be cleaned up');

		// 2. Deleted-after-staging bypass: broken staged file deleted on disk must still fail.
		runGitFixture(fixtureRepo, ['reset', '--hard', 'HEAD']);
		const deletedTarget = join(fixtureRepo, 'src/deleted-after-stage.js');
		writeFileSync(deletedTarget, 'export const bad =   1\n');
		runGitFixture(fixtureRepo, ['add', 'src/deleted-after-stage.js']);
		rmSync(deletedTarget);

		/** @type {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} */
		const deletedSpecs = [];
		const deletedExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: makeRecordingRunner(deletedSpecs)
		});
		assert.notEqual(deletedExit, 0, 'broken staged file deleted on disk must still fail');
		assert.ok(deletedSpecs.some((spec) => spec.args.includes('src/deleted-after-stage.js')));
		assert.equal(existsSync(deletedSpecs[0].cwd), false, 'snapshot dir must be cleaned up');

		// 3. Clean partial-staging pass: clean staged blob must pass despite broken unstaged edits on disk.
		runGitFixture(fixtureRepo, ['reset', '--hard', 'HEAD']);
		writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = 2;\n');
		runGitFixture(fixtureRepo, ['add', 'src/example.js']);
		const unstagedBroken = 'export const value =   undeclaredVar\n';
		writeFileSync(join(fixtureRepo, 'src/example.js'), unstagedBroken);

		/** @type {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} */
		const partialSpecs = [];
		const partialExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: makeRecordingRunner(partialSpecs)
		});
		assert.equal(partialExit, 0, 'clean staged blob must pass despite unstaged broken edits');
		assert.equal(
			readFileSync(join(fixtureRepo, 'src/example.js'), 'utf8'),
			unstagedBroken,
			'working tree must remain untouched'
		);
		assert.equal(existsSync(partialSpecs[0].cwd), false, 'snapshot dir must be cleaned up');

		// 4. Staged migration snapshot execution against real Git history.
		runGitFixture(fixtureRepo, ['reset', '--hard', 'HEAD']);
		runGitFixture(fixtureRepo, ['checkout', '-b', 'feature-migrations']);

		// 4a. Out-of-order staged migration deleted on disk must still fail via snapshot + GIT_DIR/GIT_WORK_TREE.
		const badMigration = join(fixtureRepo, 'supabase/migrations/20250101000000_out_of_order.sql');
		writeFileSync(badMigration, 'select 1;\n');
		runGitFixture(fixtureRepo, ['add', 'supabase/migrations/20250101000000_out_of_order.sql']);
		rmSync(badMigration);

		/** @type {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} */
		const badMigrationSpecs = [];
		const badMigrationExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: makeRecordingRunner(badMigrationSpecs)
		});
		assert.notEqual(badMigrationExit, 0, 'invalid staged migration deleted on disk must fail');
		const migrationSpec = badMigrationSpecs.find((spec) =>
			spec.args.includes('scripts/check-supabase-migrations.mjs')
		);
		assert.ok(migrationSpec, 'expected check-supabase-migrations.mjs to run');
		assert.equal(
			migrationSpec.env.GIT_DIR,
			runGitFixture(fixtureRepo, ['rev-parse', '--absolute-git-dir'])
		);
		assert.equal(migrationSpec.env.GIT_WORK_TREE, migrationSpec.cwd);
		assert.equal(existsSync(migrationSpec.cwd), false, 'snapshot dir must be cleaned up');

		// 4b. Clean staged migration must pass even if an existing committed migration is modified on disk.
		runGitFixture(fixtureRepo, ['reset', '--hard', 'HEAD']);
		const validMigration = join(
			fixtureRepo,
			'supabase/migrations/20991231235959_valid_forward_change.sql'
		);
		writeFileSync(validMigration, 'select 2;\n');
		runGitFixture(fixtureRepo, [
			'add',
			'supabase/migrations/20991231235959_valid_forward_change.sql'
		]);
		writeFileSync(
			join(fixtureRepo, 'supabase/migrations/20260101000000_init.sql'),
			'select 999; -- unstaged tamper\n'
		);

		/** @type {Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>} */
		const validMigrationSpecs = [];
		const validMigrationExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: makeRecordingRunner(validMigrationSpecs)
		});
		assert.equal(
			validMigrationExit,
			0,
			'valid staged migration must pass despite unstaged tampering on disk'
		);
		assert.equal(existsSync(validMigrationSpecs[0].cwd), false, 'snapshot dir must be cleaned up');

		// 4c. Default runner preserves snapshot GIT_DIR/GIT_WORK_TREE for check-supabase-migrations.mjs
		// even when invoked with hook-exported Git env vars.
		const fixtureGitDir = runGitFixture(fixtureRepo, ['rev-parse', '--absolute-git-dir']);
		const defaultRunnerMigrationExit = runPreCommit({
			cwd: fixtureRepo,
			env: {
				...process.env,
				GIT_DIR: fixtureGitDir,
				GIT_PREFIX: '',
				GIT_INDEX_FILE: join(fixtureGitDir, 'index')
			}
		});
		assert.equal(
			defaultRunnerMigrationExit,
			0,
			'default runner must preserve snapshot GIT_DIR/GIT_WORK_TREE for migration checks'
		);

		// 5. Temporary directory cleanup when runCommand throws an exception.
		/** @type {string | null} */
		let thrownSnapshotDir = null;
		assert.throws(
			() =>
				runPreCommit({
					cwd: fixtureRepo,
					runCommand: (spec) => {
						thrownSnapshotDir = spec.cwd;
						assert.equal(existsSync(spec.cwd), true);
						throw new Error('simulated runner failure');
					}
				}),
			/simulated runner failure/
		);
		assert.ok(thrownSnapshotDir);
		assert.equal(
			existsSync(thrownSnapshotDir),
			false,
			'snapshot dir must be removed even when runCommand throws'
		);

		// 6. Unmerged conflict entries fail closed with exit code 1.
		runGitFixture(fixtureRepo, ['reset', '--hard', 'HEAD']);
		runGitFixture(fixtureRepo, ['checkout', '-b', 'conflict-a']);
		writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = 10;\n');
		runGitFixture(fixtureRepo, ['add', 'src/example.js']);
		runGitFixture(fixtureRepo, ['commit', '-m', 'branch a']);

		runGitFixture(fixtureRepo, ['checkout', 'feature-migrations']);
		writeFileSync(join(fixtureRepo, 'src/example.js'), 'export const value = 20;\n');
		runGitFixture(fixtureRepo, ['add', 'src/example.js']);
		runGitFixture(fixtureRepo, ['commit', '-m', 'branch b']);

		const mergeResult = spawnSync('git', ['merge', 'conflict-a'], {
			cwd: fixtureRepo,
			encoding: 'utf8'
		});
		assert.notEqual(mergeResult.status, 0, 'expected merge conflict');

		let conflictRunnerCalled = false;
		const conflictExit = runPreCommit({
			cwd: fixtureRepo,
			runCommand: () => {
				conflictRunnerCalled = true;
				return 0;
			}
		});
		assert.equal(conflictExit, 1, 'unmerged conflict entries must fail closed with exit code 1');
		assert.equal(conflictRunnerCalled, false);
	} finally {
		ciEventKeys.forEach((key, index) => {
			const value = savedCiEnv[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test('git hook child commands do not inherit hook-exported repository env vars', () => {
	const stripped = stripHookGitEnv({
		PATH: '/usr/bin',
		GIT_DIR: '/repo/.git',
		GIT_WORK_TREE: '/repo',
		GIT_INDEX_FILE: '/repo/.git/index',
		GIT_PREFIX: '',
		GIT_OBJECT_DIRECTORY: '/repo/.git/objects',
		GIT_ALTERNATE_OBJECT_DIRECTORIES: '/other',
		GIT_COMMON_DIR: '/repo/.git',
		GIT_QUARANTINE_PATH: '/repo/.git/objects/incoming',
		GIT_PUSH_OPTION_COUNT: '1',
		GIT_PUSH_OPTION_0: 'x'
	});
	assert.deepEqual(stripped, { PATH: '/usr/bin' });
});
