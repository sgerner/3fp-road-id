import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const packageJsonPath = join(repoRoot, 'package.json');
const packageLockPath = join(repoRoot, 'package-lock.json');
const npmrcPath = join(repoRoot, '.npmrc');
const tsconfigPath = join(repoRoot, 'tsconfig.json');
const eslintConfigPath = join(repoRoot, 'eslint.config.js');
const ciWorkflowPath = join(repoRoot, '.github/workflows/ci.yml');
const agentsDocPath = join(repoRoot, 'AGENTS.md');

const EXPECTED_HEAP_MB = 4096;
const EXPECTED_COMBINED_CI_HEAP_MB = 8192;
const SVELTE_CHECK_BIN = './node_modules/svelte-check/bin/svelte-check';
const ESLINT_BIN = './node_modules/eslint/bin/eslint.js';
const EXPECTED_LINT_JS_SCRIPT =
	"eslint --cache --cache-strategy content --cache-location .cache/eslint --ignore-pattern '**/*.svelte*' --max-warnings=0 .";
const EXPECTED_TEST_SCRIPT = 'node --test src/lib/server/*.test.js src/lib/security/*.test.js';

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
 *   tsconfigSource: string;
 *   eslintConfigSource: string;
 *   ciWorkflowSource: string;
 *   agentsDocSource: string;
 *   fileExists?: (relativePath: string) => boolean;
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
		tsconfigSource: readFileSync(tsconfigPath, 'utf8'),
		eslintConfigSource: readFileSync(eslintConfigPath, 'utf8'),
		ciWorkflowSource: readFileSync(ciWorkflowPath, 'utf8'),
		agentsDocSource: readFileSync(agentsDocPath, 'utf8'),
		fileExists: (relativePath) => existsSync(join(repoRoot, relativePath))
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
		tsconfigSource: base.tsconfigSource,
		eslintConfigSource: base.eslintConfigSource,
		ciWorkflowSource: base.ciWorkflowSource,
		agentsDocSource: base.agentsDocSource,
		fileExists: base.fileExists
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
		tsconfigSource,
		eslintConfigSource,
		ciWorkflowSource,
		agentsDocSource
	} = fixture;
	const checkFileExists = fixture.fileExists ?? (() => true);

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

	const verifyStart = ciWorkflowSource.indexOf('\n  verify:\n');
	const buildStart = ciWorkflowSource.indexOf('\n  build:\n');
	if (verifyStart === -1 || buildStart === -1 || buildStart <= verifyStart) {
		violations.push('Expected verify and build jobs in .github/workflows/ci.yml');
	} else {
		const verifySection = ciWorkflowSource.slice(verifyStart, buildStart);
		if (!/hashFiles\([^)]*'package\.json'/.test(verifySection)) {
			violations.push('Expected CI verify cache key to hash package.json');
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
					f.packageJson.scripts.test =
						'node --max-old-space-size=4096 --test src/lib/server/*.test.js src/lib/security/*.test.js';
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
