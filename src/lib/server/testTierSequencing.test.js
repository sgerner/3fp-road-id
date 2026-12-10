import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	PLAYWRIGHT_APT_PACKAGES,
	computeCiTestCacheKeys,
	formatGithubOutput,
	parseUbuntuVersionId
} from '../../../scripts/ci-test-cache-keys.mjs';
import {
	TEST_SUITE_EXTENSION,
	TEST_SUITE_GLOB,
	TEST_SUITE_ROOT,
	VALID_TEST_TIERS,
	classifyTestSuiteSource,
	discoverTestSuiteFiles,
	parseShardSpec,
	parseTapSkippedCount,
	parseTierCliArgs,
	partitionTestSuites,
	prepareTierChildEnv,
	runNodeTestProcess,
	selectShardSuites
} from '../../../scripts/run-test-tier.mjs';
import { SUPABASE_EXCLUDED_CONTAINERS, resolveTestDatabaseUrl } from '../../../scripts/test-db.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../..');
const EXPECTED_PLAYWRIGHT_CACHE_KEY = '${{ steps.test-cache-keys.outputs.playwright_key }}';
const EXPECTED_PLAYWRIGHT_RESTORE_KEYS =
	'${{ steps.test-cache-keys.outputs.playwright_restore_keys }}';
const EXPECTED_SUPABASE_CACHE_KEY = '${{ steps.test-cache-keys.outputs.supabase_key }}';
const EXPECTED_SUPABASE_RESTORE_KEYS = '${{ steps.test-cache-keys.outputs.supabase_restore_keys }}';

/**
 * Extracts top-level job blocks from `.github/workflows/ci.yml`.
 *
 * @param {string} ciYaml
 * @returns {Map<string, string>}
 */
function extractWorkflowJobSections(ciYaml) {
	const jobsSectionIndex = ciYaml.indexOf('\njobs:\n');
	/** @type {Map<string, string>} */
	const sections = new Map();
	if (jobsSectionIndex === -1) {
		return sections;
	}
	const jobsYaml = ciYaml.slice(jobsSectionIndex + '\njobs:\n'.length);
	for (const match of jobsYaml.matchAll(/^ {2}([a-z0-9-]+):\n((?: {4}.*\n|\n)*)/gm)) {
		sections.set(match[1], match[2]);
	}
	return sections;
}

/**
 * Validates scoped cache keys, restore-keys, prefix-hit reuse, and archive integrity checks
 * across `tests-browser` and `tests-db` jobs in `.github/workflows/ci.yml`.
 *
 * @param {string} ciYaml
 * @returns {string[]}
 */
function collectTestsCacheGuardrailViolations(ciYaml) {
	/** @type {string[]} */
	const violations = [];
	const jobSections = extractWorkflowJobSections(ciYaml);
	const browserSection = jobSections.get('tests-browser');
	const dbSection = jobSections.get('tests-db');
	if (!browserSection || !dbSection) {
		violations.push('Expected tests-browser and tests-db jobs in .github/workflows/ci.yml');
		return violations;
	}

	if (
		!/id: test-cache-keys\n[ \t]+run: node scripts\/ci-test-cache-keys\.mjs --github-output/.test(
			browserSection
		)
	) {
		violations.push(
			'Expected tests-browser job to compute scoped cache keys via scripts/ci-test-cache-keys.mjs --github-output'
		);
	}

	const playwrightCacheMatch = browserSection.match(
		/id: playwright-cache\n[ \t]+uses: actions\/cache@[0-9a-f]{40}[^\n]*\n[ \t]+with:\n[ \t]+path: \|\n(?:[ \t]+[^\n]+\n)+?[ \t]+key: ([^\n]+)(?:\n[ \t]+restore-keys: ([^\n]+))?/
	);
	if (!playwrightCacheMatch) {
		violations.push('Expected playwright-cache actions/cache step in tests-browser job');
	} else {
		const actualKey = playwrightCacheMatch[1].trim();
		const actualRestoreKeys = (playwrightCacheMatch[2] ?? '').trim();
		if (/hashFiles\([^)]*package-lock\.json/.test(actualKey)) {
			violations.push('playwright-cache key must not hash package-lock.json directly');
		}
		if (actualKey !== EXPECTED_PLAYWRIGHT_CACHE_KEY) {
			violations.push(
				`Expected playwright-cache key to equal ${EXPECTED_PLAYWRIGHT_CACHE_KEY}, got ${actualKey}`
			);
		}
		if (actualRestoreKeys !== EXPECTED_PLAYWRIGHT_RESTORE_KEYS) {
			violations.push(
				`Expected playwright-cache restore-keys to equal ${EXPECTED_PLAYWRIGHT_RESTORE_KEYS}, got ${actualRestoreKeys || '<missing>'}`
			);
		}
	}

	if (
		!browserSection.includes(
			'mapfile -t playwright_packages < <(node scripts/ci-test-cache-keys.mjs --print-playwright-packages)'
		)
	) {
		violations.push(
			'Expected Playwright setup step to load playwright_packages from scripts/ci-test-cache-keys.mjs'
		);
	}
	if (browserSection.includes('rm -rf "$apt_cache_dir"')) {
		violations.push(
			'Playwright setup step must not delete "$apt_cache_dir" on cache misses (preserves restore-keys .deb files)'
		);
	}
	if (!browserSection.includes('prune_stale_browser_revisions')) {
		violations.push('Expected Playwright setup step to prune stale browser revisions');
	}

	if (
		!/id: test-cache-keys\n[ \t]+run: node scripts\/ci-test-cache-keys\.mjs --github-output/.test(
			dbSection
		)
	) {
		violations.push(
			'Expected tests-db job to compute scoped cache keys via scripts/ci-test-cache-keys.mjs --github-output'
		);
	}

	const supabaseCacheMatch = dbSection.match(
		/id: supabase-images-cache\n[ \t]+uses: actions\/cache@[0-9a-f]{40}[^\n]*\n[ \t]+with:\n[ \t]+path: ~\/\.cache\/supabase-docker\/images\.tar\.zst\n[ \t]+key: ([^\n]+)(?:\n[ \t]+restore-keys: ([^\n]+))?/
	);
	if (!supabaseCacheMatch) {
		violations.push('Expected supabase-images-cache actions/cache step in tests-db job');
	} else {
		const actualKey = supabaseCacheMatch[1].trim();
		const actualRestoreKeys = (supabaseCacheMatch[2] ?? '').trim();
		if (/hashFiles\([^)]*(?:package-lock\.json|scripts\/test-db\.mjs)/.test(actualKey)) {
			violations.push(
				'supabase-images-cache key must not hash package-lock.json or scripts/test-db.mjs directly'
			);
		}
		if (actualKey !== EXPECTED_SUPABASE_CACHE_KEY) {
			violations.push(
				`Expected supabase-images-cache key to equal ${EXPECTED_SUPABASE_CACHE_KEY}, got ${actualKey}`
			);
		}
		if (actualRestoreKeys !== EXPECTED_SUPABASE_RESTORE_KEYS) {
			violations.push(
				`Expected supabase-images-cache restore-keys to equal ${EXPECTED_SUPABASE_RESTORE_KEYS}, got ${actualRestoreKeys || '<missing>'}`
			);
		}
	}

	const loadStepStart = dbSection.indexOf('- name: Load cached Supabase Docker images');
	const startStepStart = dbSection.indexOf('- name: Start local Supabase stack');
	if (loadStepStart === -1 || startStepStart === -1 || startStepStart <= loadStepStart) {
		violations.push(
			'Expected Load cached Supabase Docker images step before Start local Supabase stack'
		);
	} else {
		const loadStepSection = dbSection.slice(loadStepStart, startStepStart);
		if (
			/if:\s*steps\.supabase-images-cache\.outputs\.cache-hit\s*==\s*'true'/.test(loadStepSection)
		) {
			violations.push(
				'Load cached Supabase Docker images step must run on restore-keys prefix hits as well as exact hits'
			);
		}
		if (!loadStepSection.includes('zstd -t "$archive"')) {
			violations.push('Load cached Supabase Docker images step must verify archive with zstd -t');
		}
		if (!loadStepSection.includes('zstd -d -T0 -c "$archive" | docker load')) {
			violations.push(
				'Load cached Supabase Docker images step must run docker load on valid archives'
			);
		}
		if (!loadStepSection.includes('rm -f "$archive"')) {
			violations.push(
				'Load cached Supabase Docker images step must delete corrupt archives on zstd -t or docker load failure'
			);
		}
	}

	const saveStepStart = dbSection.indexOf('- name: Save Supabase Docker images');
	const sqlSuitesStart = dbSection.indexOf('- name: Run Supabase SQL suites');
	if (saveStepStart === -1 || sqlSuitesStart === -1 || sqlSuitesStart <= saveStepStart) {
		violations.push('Expected Save Supabase Docker images step before Run Supabase SQL suites');
	} else {
		const saveStepSection = dbSection.slice(saveStepStart, sqlSuitesStart);
		if (
			!saveStepSection.includes('zstd -T0 -3 -f -o "$tmp_archive"') ||
			!saveStepSection.includes('zstd -t "$tmp_archive"') ||
			!saveStepSection.includes('mv -f "$tmp_archive" "$archive"')
		) {
			violations.push(
				'Save Supabase Docker images step must save atomically via temp file and verify with zstd -t'
			);
		}
	}

	return violations;
}

/**
 * Builds a clean child environment without Node test runner context, CI flags, or database URLs
 * unless explicitly supplied by the caller.
 *
 * @param {Record<string, string>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
function buildCleanTierEnv(overrides = {}) {
	/** @type {NodeJS.ProcessEnv} */
	const nextEnv = { ...process.env };
	delete nextEnv.NODE_TEST_CONTEXT;
	delete nextEnv.CI;
	delete nextEnv.ACCOUNTING_TEST_DATABASE_URL;
	delete nextEnv.SUPABASE_DB_URL;
	return { ...nextEnv, ...overrides };
}

/**
 * Expands `TEST_SUITE_GLOB` using Node's native globbing (the same glob convention used by
 * `npm test`), normalized to POSIX separators and sorted deterministically.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
function collectNodeTestGlobSuites(rootDir) {
	return fs
		.globSync(TEST_SUITE_GLOB, { cwd: rootDir })
		.map((filePath) => filePath.split(path.sep).join('/'))
		.sort();
}

test('partitionTestSuites partitions every src test file once into unit, browser, database, and webhook', () => {
	const discovered = discoverTestSuiteFiles(ROOT_DIR);
	const globSuites = collectNodeTestGlobSuites(ROOT_DIR);
	assert.deepEqual(
		discovered,
		globSuites,
		`Expected discoverTestSuiteFiles to match every ${TEST_SUITE_GLOB} file matched by npm test`
	);

	const partitions = partitionTestSuites(ROOT_DIR);

	assert.deepEqual(VALID_TEST_TIERS, ['unit', 'browser', 'database', 'webhook']);

	for (const tier of VALID_TEST_TIERS) {
		assert.ok(partitions[tier].length > 0, `Expected non-empty "${tier}" tier`);
	}

	const combined = [
		...partitions.unit,
		...partitions.browser,
		...partitions.database,
		...partitions.webhook
	];
	assert.equal(combined.length, discovered.length);
	assert.deepEqual([...new Set(combined)].sort(), [...discovered].sort());

	assert.deepEqual(partitions.webhook, [
		'src/lib/server/groupAccountingWebhook.test.js',
		'src/lib/server/groupSiteDomains.test.js'
	]);
	assert.ok(
		partitions.browser.includes('src/lib/server/merchConnect3dsAndWebhook.test.js'),
		'Expected merchConnect3dsAndWebhook.test.js in browser phase'
	);
	assert.ok(
		partitions.database.includes('src/lib/server/merchConnectDatabase.test.js'),
		'Expected merchConnectDatabase.test.js in database phase'
	);
	assert.ok(
		partitions.browser.includes('src/lib/server/groupNewsAuthoringAndArchive.test.js'),
		'Expected groupNewsAuthoringAndArchive.test.js in browser phase'
	);
	assert.ok(
		partitions.database.includes('src/lib/server/groupNewsDatabase.test.js'),
		'Expected groupNewsDatabase.test.js in database phase'
	);
	assert.ok(
		partitions.database.includes('src/lib/server/donationCrossProcessDatabase.test.js'),
		'Expected donationCrossProcessDatabase.test.js in database phase'
	);
	assert.ok(
		partitions.unit.includes('src/lib/server/testTierSequencing.test.js'),
		'Expected testTierSequencing.test.js in unit phase'
	);
	assert.ok(
		partitions.unit.includes('src/lib/groups/membershipFlowModel.test.js'),
		'Expected membershipFlowModel.test.js in unit phase'
	);
});

test('discoverTestSuiteFiles and the npm test glob share the same src/**/*.test.js convention in deterministic POSIX order', (t) => {
	assert.equal(TEST_SUITE_ROOT, 'src');
	assert.equal(TEST_SUITE_EXTENSION, '.test.js');
	assert.equal(TEST_SUITE_GLOB, 'src/**/*.test.js');

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-test-suites-'));
	t.after(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const filesToCreate = [
		'src/zRoot.test.js',
		'src/lib/groups/membershipFlowModel.test.js',
		'src/lib/server/alpha.test.js',
		'src/routes/events/nested/beta.test.js',
		'src/lib/groups/helper.js',
		'src/lib/groups/ignored.spec.js',
		'src/lib/groups/ignored.spec.ts',
		'src/lib/groups/ignored.test.mjs',
		'src/lib/groups/ignored.test.ts',
		'src/.hidden/shouldSkip.test.js',
		'src/lib/.cache/alsoSkip.test.js',
		'src/.dotfile.test.js',
		'outside/notInSrc.test.js'
	];

	for (const relativeFile of filesToCreate) {
		const absoluteFile = path.join(tempDir, relativeFile);
		fs.mkdirSync(path.dirname(absoluteFile), { recursive: true });
		fs.writeFileSync(
			absoluteFile,
			"import test from 'node:test';\ntest('ok', () => {});\n",
			'utf8'
		);
	}

	const expectedSuites = [
		'src/lib/groups/membershipFlowModel.test.js',
		'src/lib/server/alpha.test.js',
		'src/routes/events/nested/beta.test.js',
		'src/zRoot.test.js'
	];

	assert.deepEqual(discoverTestSuiteFiles(tempDir), expectedSuites);
	assert.deepEqual(collectNodeTestGlobSuites(tempDir), expectedSuites);
});

test('classifyTestSuiteSource rejects mixed Playwright and database or webhook suites', () => {
	const pwPkg = 'playwright';
	const envObj = 'process.env';
	const dbKey = 'ACCOUNTING_TEST_DATABASE_URL';
	const whKey = 'ACCOUNTING_TEST_WEBHOOK_URL';

	assert.equal(
		classifyTestSuiteSource(
			"import test from 'node:test';\ntest('ok', () => {});\n",
			'unit.test.js'
		),
		'unit'
	);
	assert.equal(
		classifyTestSuiteSource(
			`import { chromium } from '${pwPkg}';\n`,
			'src/lib/server/sampleBrowser.test.js'
		),
		'browser'
	);
	assert.equal(
		classifyTestSuiteSource(
			`const db = ${envObj}.${dbKey};\n`,
			'src/lib/server/sampleDatabase.test.js'
		),
		'database'
	);
	assert.equal(
		classifyTestSuiteSource(
			`const db = ${envObj}.${dbKey};\nconst url = ${envObj}.${whKey};\n`,
			'src/lib/server/sampleWebhookAndDb.test.js'
		),
		'webhook'
	);

	assert.throws(
		() =>
			classifyTestSuiteSource(
				`import { chromium } from '${pwPkg}';\nconst db = ${envObj}.${dbKey};\n`,
				'src/lib/server/mixedBrowserDatabase.test.js'
			),
		/Mixed runtime dependencies/
	);
	assert.throws(
		() =>
			classifyTestSuiteSource(
				`const mod = await import('${pwPkg}');\nconst url = ${envObj}.${whKey};\n`,
				'src/lib/server/mixedBrowserWebhook.test.js'
			),
		/Mixed runtime dependencies/
	);
});

test('run-test-tier.mjs CLI validates tier names and lists isolated suites deterministically', () => {
	const scriptPath = path.join(ROOT_DIR, 'scripts/run-test-tier.mjs');

	const invalidTier = spawnSync(process.execPath, [scriptPath, 'unknown'], {
		cwd: ROOT_DIR,
		encoding: 'utf8'
	});
	assert.equal(invalidTier.status, 1);
	assert.match(
		invalidTier.stderr,
		/Usage: node scripts\/run-test-tier\.mjs <unit\|browser\|database\|webhook>/
	);

	const webhookList = spawnSync(process.execPath, [scriptPath, 'webhook', '--list'], {
		cwd: ROOT_DIR,
		encoding: 'utf8',
		env: buildCleanTierEnv({ CI: 'true' })
	});
	assert.equal(webhookList.status, 0, webhookList.stderr);
	assert.deepEqual(webhookList.stdout.trim().split('\n'), [
		'src/lib/server/groupAccountingWebhook.test.js',
		'src/lib/server/groupSiteDomains.test.js'
	]);

	const databaseList = spawnSync(process.execPath, [scriptPath, 'database', '--list'], {
		cwd: ROOT_DIR,
		encoding: 'utf8',
		env: buildCleanTierEnv({ CI: 'true' })
	});
	assert.equal(databaseList.status, 0, databaseList.stderr);
	assert.ok(databaseList.stdout.trim().split('\n').length > 0);
});

test('run-test-tier.mjs deterministically shards suites without overlap and rejects invalid or empty shards', () => {
	assert.deepEqual(parseShardSpec('1/4'), { index: 1, total: 4 });
	assert.deepEqual(parseShardSpec('4/4'), { index: 4, total: 4 });

	const parsedArgs = parseTierCliArgs(['browser', '--shard=2/4', '--test-concurrency=1', '--list']);
	assert.equal(parsedArgs.tier, 'browser');
	assert.equal(parsedArgs.listOnly, true);
	assert.deepEqual(parsedArgs.shard, { index: 2, total: 4 });
	assert.deepEqual(parsedArgs.forwardedNodeTestArgs, ['--test-concurrency=1']);

	const parsedSpaceShard = parseTierCliArgs(['browser', '--shard', '3/4', '--test-concurrency=1']);
	assert.deepEqual(parsedSpaceShard.shard, { index: 3, total: 4 });
	assert.deepEqual(parsedSpaceShard.forwardedNodeTestArgs, ['--test-concurrency=1']);

	const allBrowserSuites = partitionTestSuites(ROOT_DIR).browser;
	assert.ok(
		allBrowserSuites.length >= 4,
		'Expected at least 4 browser suites for 4-way CI sharding'
	);

	const scriptPath = path.join(ROOT_DIR, 'scripts/run-test-tier.mjs');
	/** @type {string[][]} */
	const cliShards = [];
	for (let shardIndex = 1; shardIndex <= 4; shardIndex += 1) {
		const run = spawnSync(
			process.execPath,
			[scriptPath, 'browser', `--shard=${shardIndex}/4`, '--list'],
			{
				cwd: ROOT_DIR,
				encoding: 'utf8',
				env: buildCleanTierEnv()
			}
		);
		assert.equal(run.status, 0, run.stderr);
		const listed = run.stdout.trim().split('\n').filter(Boolean);
		assert.ok(listed.length > 0, `Expected non-empty browser shard ${shardIndex}/4`);
		assert.deepEqual(listed, selectShardSuites(allBrowserSuites, { index: shardIndex, total: 4 }));
		cliShards.push(listed);
	}

	const combinedBrowserShards = cliShards.flat();
	assert.equal(
		combinedBrowserShards.length,
		allBrowserSuites.length,
		'Expected union of 4 browser shards to match total browser suite count without overlap'
	);
	assert.equal(
		new Set(combinedBrowserShards).size,
		allBrowserSuites.length,
		'Expected 4 browser shards to be pairwise disjoint'
	);
	assert.deepEqual(
		[...combinedBrowserShards].sort(),
		[...allBrowserSuites].sort(),
		'Expected 4 browser shards to cover every suite in partitionTestSuites().browser exactly once'
	);

	// Repeated invocation must be deterministic.
	const repeatedShard2 = spawnSync(
		process.execPath,
		[scriptPath, 'browser', '--shard=2/4', '--list'],
		{
			cwd: ROOT_DIR,
			encoding: 'utf8',
			env: buildCleanTierEnv()
		}
	);
	assert.equal(repeatedShard2.status, 0, repeatedShard2.stderr);
	assert.deepEqual(repeatedShard2.stdout.trim().split('\n').filter(Boolean), cliShards[1]);

	const webhookTooMany = partitionTestSuites(ROOT_DIR).webhook.length + 1;
	const browserTooMany = allBrowserSuites.length + 1;
	const invalidCases = [
		{ args: ['browser', '--shard=0/4', '--list'], pattern: /Invalid --shard/ },
		{ args: ['browser', '--shard=-1/4', '--list'], pattern: /Invalid --shard/ },
		{ args: ['browser', '--shard=1/0', '--list'], pattern: /Invalid --shard/ },
		{ args: ['browser', '--shard=5/4', '--list'], pattern: /less than or equal to total shards/ },
		{ args: ['browser', '--shard=abc', '--list'], pattern: /Invalid --shard/ },
		{ args: ['browser', '--shard=', '--list'], pattern: /Invalid --shard/ },
		{ args: ['browser', '--shard'], pattern: /Missing value for --shard/ },
		{
			args: ['browser', '--shard=1/4', '--shard=2/4', '--list'],
			pattern: /Duplicate --shard argument/
		},
		{
			args: ['webhook', `--shard=${webhookTooMany}/${webhookTooMany}`, '--list'],
			pattern: /exceeds available suite count/
		},
		{
			args: ['webhook', `--shard=1/${webhookTooMany}`, '--list'],
			pattern: /exceeds available suite count/
		},
		{
			args: ['browser', `--shard=${browserTooMany}/${browserTooMany}`, '--list'],
			pattern: /exceeds available suite count/
		}
	];

	for (const testCase of invalidCases) {
		const res = spawnSync(process.execPath, [scriptPath, ...testCase.args], {
			cwd: ROOT_DIR,
			encoding: 'utf8',
			env: buildCleanTierEnv()
		});
		assert.equal(res.status, 1, `Expected invalid args ${JSON.stringify(testCase.args)} to exit 1`);
		assert.match(res.stderr, testCase.pattern);
	}
});

test('resolveTestDatabaseUrl prefers SUPABASE_DB_URL over ACCOUNTING_TEST_DATABASE_URL and validates local hosts', () => {
	const localPrimary = 'postgresql://postgres:postgres@localhost:54322/postgres';
	const localSecondary = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

	assert.equal(resolveTestDatabaseUrl({}), '');
	assert.equal(
		resolveTestDatabaseUrl({
			SUPABASE_DB_URL: `  ${localPrimary}  `,
			ACCOUNTING_TEST_DATABASE_URL: localSecondary
		}),
		localPrimary
	);
	assert.equal(
		resolveTestDatabaseUrl({
			SUPABASE_DB_URL: '   ',
			ACCOUNTING_TEST_DATABASE_URL: localSecondary
		}),
		localSecondary
	);

	assert.throws(
		() =>
			resolveTestDatabaseUrl({
				SUPABASE_DB_URL: 'postgresql://postgres:postgres@db.production.example.com:5432/postgres'
			}),
		/Refusing to run SQL test suites against non-local host: db\.production\.example\.com/
	);
	assert.throws(
		() =>
			resolveTestDatabaseUrl({
				ACCOUNTING_TEST_DATABASE_URL: 'http://127.0.0.1:54322/postgres'
			}),
		/non-PostgreSQL protocol/
	);
});

test('run-test-tier.mjs enforces fail-closed CI database preflight for database and webhook tiers', () => {
	const scriptPath = path.join(ROOT_DIR, 'scripts/run-test-tier.mjs');

	for (const tier of ['database', 'webhook']) {
		const missingInCi = spawnSync(process.execPath, [scriptPath, tier], {
			cwd: ROOT_DIR,
			encoding: 'utf8',
			env: buildCleanTierEnv({ CI: 'true' })
		});
		assert.equal(missingInCi.status, 1, `Expected CI=true ${tier} without database URLs to exit 1`);
		assert.match(missingInCi.stderr, /CI preflight failed/);
		assert.match(missingInCi.stderr, /SUPABASE_DB_URL/);

		const nonLocalInCi = spawnSync(process.execPath, [scriptPath, tier], {
			cwd: ROOT_DIR,
			encoding: 'utf8',
			env: buildCleanTierEnv({
				CI: 'true',
				SUPABASE_DB_URL: 'postgresql://postgres:postgres@db.example.com:5432/postgres'
			})
		});
		assert.equal(
			nonLocalInCi.status,
			1,
			`Expected CI=true ${tier} with non-local DB URL to exit 1`
		);
		assert.match(nonLocalInCi.stderr, /non-local host: db\.example\.com/);
	}
});

test('run-test-tier.mjs bridges SUPABASE_DB_URL to ACCOUNTING_TEST_DATABASE_URL and enforces zero skips in CI', async (t) => {
	const localDbUrl = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
	const bridgedEnv = prepareTierChildEnv(
		'database',
		buildCleanTierEnv({ CI: 'true', SUPABASE_DB_URL: localDbUrl })
	);
	assert.equal(bridgedEnv.SUPABASE_DB_URL, localDbUrl);
	assert.equal(bridgedEnv.ACCOUNTING_TEST_DATABASE_URL, localDbUrl);

	const bridgedWebhookEnv = prepareTierChildEnv(
		'webhook',
		buildCleanTierEnv({ CI: 'true', ACCOUNTING_TEST_DATABASE_URL: localDbUrl })
	);
	assert.equal(bridgedWebhookEnv.SUPABASE_DB_URL, localDbUrl);
	assert.equal(bridgedWebhookEnv.ACCOUNTING_TEST_DATABASE_URL, localDbUrl);

	const localUnsetEnv = prepareTierChildEnv('database', buildCleanTierEnv());
	assert.equal(localUnsetEnv.SUPABASE_DB_URL, undefined);
	assert.equal(localUnsetEnv.ACCOUNTING_TEST_DATABASE_URL, undefined);

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-test-tier-preflight-'));
	t.after(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const envObj = 'process.env';
	const dbKey = 'ACCOUNTING_TEST_DATABASE_URL';
	const supaDbKey = 'SUPABASE_DB_URL';
	const bridgeProbeFile = path.join(tempDir, 'bridge-probe.test.mjs');
	fs.writeFileSync(
		bridgeProbeFile,
		[
			"import assert from 'node:assert/strict';",
			"import test from 'node:test';",
			"test('receives bridged DB URLs', () => {",
			`  assert.equal(${envObj}.${dbKey}, ${JSON.stringify(localDbUrl)});`,
			`  assert.equal(${envObj}.${supaDbKey}, ${JSON.stringify(localDbUrl)});`,
			'});',
			''
		].join('\n'),
		'utf8'
	);

	const bridgeResult = await runNodeTestProcess(['--test', bridgeProbeFile], ROOT_DIR, {
		env: bridgedEnv,
		enforceZeroSkips: true
	});
	assert.equal(bridgeResult.code, 0);
	assert.equal(bridgeResult.signal, null);
	assert.equal(bridgeResult.skippedCount, 0);

	const skippedProbeFile = path.join(tempDir, 'skipped-probe.test.mjs');
	fs.writeFileSync(
		skippedProbeFile,
		[
			"import test from 'node:test';",
			"test('passes', () => {});",
			"test('unexpectedly skipped', { skip: true }, () => {});",
			''
		].join('\n'),
		'utf8'
	);

	const skipCheckResult = await runNodeTestProcess(['--test', skippedProbeFile], ROOT_DIR, {
		env: bridgedEnv,
		enforceZeroSkips: true
	});
	assert.equal(skipCheckResult.code, 0);
	assert.equal(skipCheckResult.skippedCount, 1);

	const nonCiSkipResult = await runNodeTestProcess(['--test', skippedProbeFile], ROOT_DIR, {
		env: localUnsetEnv,
		enforceZeroSkips: false
	});
	assert.equal(nonCiSkipResult.code, 0);
	assert.equal(nonCiSkipResult.skippedCount, null);

	assert.equal(parseTapSkippedCount('# tests 2\n# pass 2\n# skipped 0\n'), 0);
	assert.equal(parseTapSkippedCount('# tests 2\n# pass 1\n# skipped 1\n'), 1);
	assert.equal(parseTapSkippedCount('no summary'), null);
});

test('package.json, with-webhook-test-server.mjs, docs/development/checks.md, and ci.yml enforce isolated test phase sequencing', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
	assert.equal(pkg.scripts.test, `node --test '${TEST_SUITE_GLOB}'`);
	assert.match(
		pkg.scripts['test:unit'],
		/^node scripts\/run-test-tier\.mjs unit --test-concurrency=\d+$/
	);
	assert.equal(
		pkg.scripts['test:browser'],
		'node scripts/run-test-tier.mjs browser --test-concurrency=1'
	);
	assert.equal(
		pkg.scripts['test:integration'],
		'node scripts/run-test-tier.mjs database --test-concurrency=2'
	);

	const webhookWrapper = fs.readFileSync(
		path.join(ROOT_DIR, 'scripts/with-webhook-test-server.mjs'),
		'utf8'
	);
	assert.match(webhookWrapper, /partitionTestSuites\(\)\.webhook/);
	assert.doesNotMatch(webhookWrapper, /src\/lib\/server\/groupAccountingWebhook\.test\.js/);

	const ciYaml = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/ci.yml'), 'utf8');
	const jobSections = extractWorkflowJobSections(ciYaml);

	const unitJob = jobSections.get('tests-unit');
	const browserJob = jobSections.get('tests-browser');
	const dbJob = jobSections.get('tests-db');
	const testsGateJob = jobSections.get('tests');
	const deployJob = jobSections.get('deploy-farin');

	assert.ok(unitJob, 'Expected tests-unit job in .github/workflows/ci.yml');
	assert.ok(browserJob, 'Expected tests-browser job in .github/workflows/ci.yml');
	assert.ok(dbJob, 'Expected tests-db job in .github/workflows/ci.yml');
	assert.ok(testsGateJob, 'Expected tests gate job in .github/workflows/ci.yml');
	assert.ok(deployJob, 'Expected deploy-farin job in .github/workflows/ci.yml');

	// tests-unit: runs unit phase only, with no DB URLs.
	assert.match(unitJob, /^\s+timeout-minutes:\s*\d+\s*$/m);
	assert.match(unitJob, /run: npm run test:unit/);
	assert.doesNotMatch(
		unitJob,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must be unset in tests-unit'
	);

	// tests-browser: 4-shard matrix with fail-fast: false, concurrency 1, Playwright cache, no DB URLs.
	assert.match(browserJob, /^\s+timeout-minutes:\s*\d+\s*$/m);
	assert.match(
		browserJob,
		/^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[1, 2, 3, 4\]\s*$/m,
		'Expected tests-browser to configure 4-shard matrix with strategy.fail-fast: false'
	);
	assert.doesNotMatch(
		browserJob,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must be unset in tests-browser'
	);

	const browserCacheKeysIndex = browserJob.indexOf('id: test-cache-keys');
	const playwrightCacheIndex = browserJob.indexOf('id: playwright-cache');
	const playwrightInstallIndex = browserJob.indexOf(
		'- name: Ensure Playwright OS dependencies and headless shell'
	);
	const browserRunIndex = browserJob.indexOf(
		'run: node scripts/run-test-tier.mjs browser --shard="${BROWSER_SHARD}/4" --test-concurrency=1'
	);
	for (const [label, index] of [
		['test-cache-keys', browserCacheKeysIndex],
		['playwright-cache', playwrightCacheIndex],
		['playwright-install', playwrightInstallIndex],
		['browser', browserRunIndex]
	]) {
		assert.notEqual(index, -1, `Expected ${label} step in tests-browser job`);
	}
	assert.ok(
		browserCacheKeysIndex < playwrightCacheIndex,
		'cache keys must be computed before Playwright cache'
	);
	assert.ok(playwrightCacheIndex < playwrightInstallIndex);
	assert.ok(
		playwrightInstallIndex < browserRunIndex,
		'Playwright setup must precede browser phase'
	);
	assert.match(
		browserJob,
		/BROWSER_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}/,
		'Expected tests-browser to pass matrix.shard via BROWSER_SHARD env'
	);

	// tests-db: Supabase Docker cache, diagnostics, SQL suites, integration, webhook, scoped DB URLs.
	assert.match(dbJob, /^\s+timeout-minutes:\s*\d+\s*$/m);
	const dbStepsIndex = dbJob.indexOf('\n    steps:\n');
	assert.notEqual(dbStepsIndex, -1);
	const dbJobHeader = dbJob.slice(0, dbStepsIndex);
	assert.doesNotMatch(
		dbJobHeader,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must be unset at the tests-db job level'
	);

	const dbCacheKeysIndex = dbJob.indexOf('id: test-cache-keys');
	const supabaseImagesCacheIndex = dbJob.indexOf('id: supabase-images-cache');
	const supabaseLoadIndex = dbJob.indexOf('- name: Load cached Supabase Docker images');
	const supabaseStartIndex = dbJob.indexOf('run: node scripts/test-db.mjs --start-only');
	const supabaseDiagnosticsIndex = dbJob.indexOf(
		'- name: Capture local Supabase container diagnostics'
	);
	const supabaseSaveImagesIndex = dbJob.indexOf('- name: Save Supabase Docker images');
	const sqlSuitesIndex = dbJob.indexOf('run: npm run test:db -- --skip-reset');
	const databaseIndex = dbJob.indexOf('run: npm run test:integration');
	const webhookIndex = dbJob.indexOf(
		'run: node scripts/with-webhook-test-server.mjs node scripts/run-test-tier.mjs webhook --test-concurrency=2'
	);

	for (const [label, index] of [
		['test-cache-keys', dbCacheKeysIndex],
		['supabase-images-cache', supabaseImagesCacheIndex],
		['supabase-load-images', supabaseLoadIndex],
		['supabase-start', supabaseStartIndex],
		['supabase-diagnostics', supabaseDiagnosticsIndex],
		['supabase-save-images', supabaseSaveImagesIndex],
		['sql-suites', sqlSuitesIndex],
		['database', databaseIndex],
		['webhook', webhookIndex]
	]) {
		assert.notEqual(index, -1, `Expected ${label} step in tests-db job`);
	}

	assert.ok(
		dbCacheKeysIndex < supabaseImagesCacheIndex,
		'cache keys must be computed before Supabase cache'
	);
	assert.ok(supabaseImagesCacheIndex < supabaseLoadIndex);
	assert.ok(supabaseLoadIndex < supabaseStartIndex);
	assert.ok(
		supabaseStartIndex < supabaseDiagnosticsIndex,
		'Supabase failure diagnostics step must follow Start local Supabase stack'
	);
	assert.ok(
		supabaseDiagnosticsIndex < supabaseSaveImagesIndex,
		'Supabase failure diagnostics step must precede Save Supabase Docker images'
	);
	assert.ok(supabaseSaveImagesIndex < sqlSuitesIndex, 'Supabase startup must precede SQL suites');
	assert.ok(sqlSuitesIndex < databaseIndex, 'SQL suites must precede database phase');
	assert.ok(databaseIndex < webhookIndex, 'database phase must precede webhook phase');

	const supabaseDiagnosticsBlock = dbJob.slice(supabaseDiagnosticsIndex, supabaseSaveImagesIndex);
	assert.match(supabaseDiagnosticsBlock, /^\s+if:\s*failure\(\)\s*$/m);
	assert.match(
		supabaseDiagnosticsBlock,
		/docker ps -a --filter "label=com\.supabase\.cli\.project=3fp-road-id"/
	);
	assert.match(supabaseDiagnosticsBlock, /docker logs\b/);

	const supabaseStepHeaderIndex = dbJob.indexOf('- name: Start local Supabase stack');
	assert.notEqual(supabaseStepHeaderIndex, -1);
	const preSupabaseSection = dbJob.slice(0, supabaseStepHeaderIndex);
	assert.doesNotMatch(
		preSupabaseSection,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must not be set before Start local Supabase stack'
	);

	const postSupabaseSteps = [
		'Start local Supabase stack',
		'Run Supabase SQL suites',
		'Run database test phase',
		'Run webhook test phase'
	];
	for (const stepName of postSupabaseSteps) {
		const stepHeader = `      - name: ${stepName}`;
		const stepStart = dbJob.indexOf(stepHeader);
		assert.notEqual(stepStart, -1, `Expected "${stepName}" step in tests-db job`);
		const nextStepStart = dbJob.indexOf('\n      - name: ', stepStart + stepHeader.length);
		const stepBlock =
			nextStepStart === -1 ? dbJob.slice(stepStart) : dbJob.slice(stepStart, nextStepStart);
		assert.match(
			stepBlock,
			/^\s{8}env:\n(?:.*\n)*?\s{10}(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL):\s*postgresql:\/\/[^\s]+@(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s]+/m,
			`Expected "${stepName}" step in tests-db job to declare a local PostgreSQL ACCOUNTING_TEST_DATABASE_URL or SUPABASE_DB_URL`
		);
	}

	// tests gate job: runs when !cancelled() after [tests-unit, tests-browser, tests-db] and gates deploy-farin.
	assert.match(testsGateJob, /^ {4}needs: \[tests-unit, tests-browser, tests-db\]\s*$/m);
	assert.match(testsGateJob, /^ {4}if: \$\{\{ !cancelled\(\) \}\}\s*$/m);
	assert.doesNotMatch(
		testsGateJob,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must be unset in tests gate job'
	);
	assert.match(testsGateJob, /TESTS_UNIT_RESULT:\s*\$\{\{\s*needs\.tests-unit\.result\s*\}\}/);
	assert.match(
		testsGateJob,
		/TESTS_BROWSER_RESULT:\s*\$\{\{\s*needs\.tests-browser\.result\s*\}\}/
	);
	assert.match(testsGateJob, /TESTS_DB_RESULT:\s*\$\{\{\s*needs\.tests-db\.result\s*\}\}/);

	// Execute the gate script directly to verify pass/fail behavior across upstream job outcomes.
	const gateScriptMatch = testsGateJob.match(/run: \|\n((?: {10}.*\n?)+)/);
	assert.ok(gateScriptMatch, 'Expected bash run block in tests gate job');
	const gateScript = gateScriptMatch[1].replace(/^ {10}/gm, '');

	const allSuccess = spawnSync('bash', ['-euo', 'pipefail', '-c', gateScript], {
		encoding: 'utf8',
		env: {
			...process.env,
			TESTS_UNIT_RESULT: 'success',
			TESTS_BROWSER_RESULT: 'success',
			TESTS_DB_RESULT: 'success'
		}
	});
	assert.equal(allSuccess.status, 0, allSuccess.stderr);

	for (const failingEnv of [
		{ TESTS_UNIT_RESULT: 'success', TESTS_BROWSER_RESULT: 'failure', TESTS_DB_RESULT: 'success' },
		{ TESTS_UNIT_RESULT: 'failure', TESTS_BROWSER_RESULT: 'success', TESTS_DB_RESULT: 'success' },
		{ TESTS_UNIT_RESULT: 'success', TESTS_BROWSER_RESULT: 'success', TESTS_DB_RESULT: 'cancelled' },
		{ TESTS_UNIT_RESULT: 'skipped', TESTS_BROWSER_RESULT: 'success', TESTS_DB_RESULT: 'success' }
	]) {
		const gateRun = spawnSync('bash', ['-euo', 'pipefail', '-c', gateScript], {
			encoding: 'utf8',
			env: { ...process.env, ...failingEnv }
		});
		assert.equal(
			gateRun.status,
			1,
			`Expected tests gate script to fail for ${JSON.stringify(failingEnv)}`
		);
	}

	assert.match(deployJob, /^ {4}needs: \[verify, build, tests, attest-release\]\s*$/m);

	const agentsDoc = fs.readFileSync(path.join(ROOT_DIR, 'docs/development/checks.md'), 'utf8');
	assert.match(agentsDoc, /npm run test:unit/);
	assert.match(agentsDoc, /npm run test:browser/);
	assert.match(agentsDoc, /npm run test:integration/);
	assert.match(agentsDoc, /tests-unit/);
	assert.match(agentsDoc, /tests-browser/);
	assert.match(agentsDoc, /tests-db/);
	assert.match(agentsDoc, /27614384/);
	assert.match(agentsDoc, /--shard=/);
});

test('CI tests job enforces scoped Playwright and Supabase cache keys, restore-keys, and archive integrity checks', () => {
	const ciYaml = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/ci.yml'), 'utf8');
	const violations = collectTestsCacheGuardrailViolations(ciYaml);
	assert.deepEqual(violations, [], violations.join('\n'));

	/** @type {Array<{ name: string; mutate: (source: string) => string; expectedPattern: RegExp }>} */
	const cases = [
		{
			name: 'reverting playwright-cache to coarse package-lock.json hash',
			mutate: (source) =>
				source.replace(
					`key: ${EXPECTED_PLAYWRIGHT_CACHE_KEY}`,
					"key: ${{ runner.os }}-playwright-${{ hashFiles('package-lock.json') }}"
				),
			expectedPattern: /playwright-cache key must not hash package-lock\.json directly/
		},
		{
			name: 'dropping restore-keys from playwright-cache',
			mutate: (source) =>
				source.replace(`          restore-keys: ${EXPECTED_PLAYWRIGHT_RESTORE_KEYS}\n`, ''),
			expectedPattern: /Expected playwright-cache restore-keys to equal/
		},
		{
			name: 'wiping apt_cache_dir on Playwright cache miss',
			mutate: (source) =>
				source.replace(
					'          else\n            download_and_install_missing_debs',
					'          else\n            rm -rf "$apt_cache_dir"\n            download_and_install_missing_debs'
				),
			expectedPattern: /must not delete "\$apt_cache_dir"/
		},
		{
			name: 'reverting supabase-images-cache to coarse package-lock.json and scripts/test-db.mjs hash',
			mutate: (source) =>
				source.replace(
					`key: ${EXPECTED_SUPABASE_CACHE_KEY}`,
					"key: ${{ runner.os }}-supabase-images-${{ hashFiles('package-lock.json', 'supabase/config.toml', 'scripts/test-db.mjs') }}"
				),
			expectedPattern:
				/supabase-images-cache key must not hash package-lock\.json or scripts\/test-db\.mjs directly/
		},
		{
			name: 'dropping restore-keys from supabase-images-cache',
			mutate: (source) =>
				source.replace(`          restore-keys: ${EXPECTED_SUPABASE_RESTORE_KEYS}\n`, ''),
			expectedPattern: /Expected supabase-images-cache restore-keys to equal/
		},
		{
			name: 'skipping docker load on restore-keys prefix hits',
			mutate: (source) =>
				source.replace(
					'      - name: Load cached Supabase Docker images\n        run: |',
					"      - name: Load cached Supabase Docker images\n        if: steps.supabase-images-cache.outputs.cache-hit == 'true'\n        run: |"
				),
			expectedPattern: /must run on restore-keys prefix hits as well as exact hits/
		},
		{
			name: 'removing zstd -t integrity check from Supabase archive loader',
			mutate: (source) => source.replace('if ! zstd -t "$archive"; then', 'if false; then'),
			expectedPattern: /must verify archive with zstd -t/
		},
		{
			name: 'saving Supabase archive without temp file atomic verification',
			mutate: (source) => source.replace('          zstd -t "$tmp_archive"\n', ''),
			expectedPattern: /must save atomically via temp file and verify with zstd -t/
		}
	];

	for (const testCase of cases) {
		const mutated = testCase.mutate(ciYaml);
		assert.notEqual(mutated, ciYaml, `Mutation "${testCase.name}" did not modify ci.yml`);
		const mutatedViolations = collectTestsCacheGuardrailViolations(mutated);
		assert.ok(
			mutatedViolations.some((violation) => testCase.expectedPattern.test(violation)),
			`Expected violation matching ${testCase.expectedPattern} for "${testCase.name}", got: ${JSON.stringify(mutatedViolations)}`
		);
	}
});

test('ci-test-cache-keys.mjs preserves keys across unrelated edits and rotates on browser, package, OS, CLI, or config edits', () => {
	assert.equal(PLAYWRIGHT_APT_PACKAGES.length, 33);
	assert.deepEqual(
		[...PLAYWRIGHT_APT_PACKAGES],
		[...new Set(PLAYWRIGHT_APT_PACKAGES)].sort(),
		'PLAYWRIGHT_APT_PACKAGES must be deduplicated and sorted'
	);
	assert.ok(
		SUPABASE_EXCLUDED_CONTAINERS.includes('studio') &&
			SUPABASE_EXCLUDED_CONTAINERS.includes('realtime'),
		'Expected SUPABASE_EXCLUDED_CONTAINERS to be exported from scripts/test-db.mjs'
	);

	const baseOsRelease = 'NAME="Ubuntu"\nVERSION_ID="24.04"\n';
	const baseBrowsersJson = fs.readFileSync(
		path.join(ROOT_DIR, 'node_modules/playwright-core/browsers.json'),
		'utf8'
	);
	const basePackageLockRaw = fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf8');
	const basePackageLock = JSON.parse(basePackageLockRaw);
	const baseConfigToml = fs.readFileSync(path.join(ROOT_DIR, 'supabase/config.toml'), 'utf8');

	const baseline = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});

	assert.equal(parseUbuntuVersionId(baseOsRelease), '24.04');
	assert.equal(parseUbuntuVersionId('VERSION_ID=26.04\n'), '26.04');
	assert.ok(baseline.playwright.key.startsWith(baseline.playwright.restoreKeys[0]));
	assert.ok(baseline.playwright.restoreKeys[0].startsWith(baseline.playwright.restoreKeys[1]));
	assert.ok(baseline.supabase.key.startsWith(baseline.supabase.restoreKeys[0]));
	assert.ok(baseline.supabase.restoreKeys[0].startsWith(baseline.supabase.restoreKeys[1]));

	// Unrelated lockfile edits (e.g., dompurify/minimatch overrides) preserve both keys.
	const unrelatedLock = JSON.parse(basePackageLockRaw);
	unrelatedLock.packages['node_modules/dompurify'] = {
		...(unrelatedLock.packages['node_modules/dompurify'] ?? {}),
		version: '9.9.9-unrelated'
	};
	unrelatedLock.packages['node_modules/minimatch'] = {
		...(unrelatedLock.packages['node_modules/minimatch'] ?? {}),
		version: '99.0.0-unrelated'
	};
	const afterUnrelatedLockEdit = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: JSON.stringify(unrelatedLock),
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.equal(afterUnrelatedLockEdit.playwright.key, baseline.playwright.key);
	assert.equal(afterUnrelatedLockEdit.supabase.key, baseline.supabase.key);

	// Reordering Playwright packages or excluded containers preserves keys (canonical sorting).
	const afterReorder = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: [...PLAYWRIGHT_APT_PACKAGES].reverse(),
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS.split(',').reverse().join(',')
	});
	assert.equal(afterReorder.playwright.key, baseline.playwright.key);
	assert.equal(afterReorder.supabase.key, baseline.supabase.key);

	// Ubuntu VERSION_ID upgrade rotates playwright key AND restore-keys so old OS .debs are not restored.
	const afterUbuntuUpgrade = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: 'NAME="Ubuntu"\nVERSION_ID="26.04"\n',
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.notEqual(afterUbuntuUpgrade.playwright.key, baseline.playwright.key);
	assert.notEqual(afterUbuntuUpgrade.playwright.restoreKeys[1], baseline.playwright.restoreKeys[1]);
	assert.equal(afterUbuntuUpgrade.supabase.key, baseline.supabase.key);

	// Browser revision bump rotates playwright key while keeping OS-scoped restore prefix.
	const bumpedBrowsers = JSON.parse(baseBrowsersJson);
	const headlessEntry = bumpedBrowsers.browsers.find(
		(/** @type {{ name?: string }} */ b) => b.name === 'chromium-headless-shell'
	);
	headlessEntry.revision = '9999';
	const afterBrowserBump = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: JSON.stringify(bumpedBrowsers),
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.notEqual(afterBrowserBump.playwright.key, baseline.playwright.key);
	assert.equal(afterBrowserBump.playwright.restoreKeys[1], baseline.playwright.restoreKeys[1]);
	assert.equal(afterBrowserBump.supabase.key, baseline.supabase.key);

	// Apt package edit rotates playwright key while keeping OS+revision restore prefix.
	const afterPackageEdit = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: [...PLAYWRIGHT_APT_PACKAGES, 'libgtk-3-0t64'],
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.notEqual(afterPackageEdit.playwright.key, baseline.playwright.key);
	assert.equal(afterPackageEdit.playwright.restoreKeys[0], baseline.playwright.restoreKeys[0]);

	// Supabase CLI version bump rotates supabase key while keeping schema-level restore prefix.
	const bumpedSupabaseLock = JSON.parse(basePackageLockRaw);
	bumpedSupabaseLock.packages['node_modules/supabase'] = {
		...basePackageLock.packages['node_modules/supabase'],
		version: '9.9.9'
	};
	const afterSupabaseCliBump = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: JSON.stringify(bumpedSupabaseLock),
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.notEqual(afterSupabaseCliBump.supabase.key, baseline.supabase.key);
	assert.equal(afterSupabaseCliBump.supabase.restoreKeys[1], baseline.supabase.restoreKeys[1]);
	assert.equal(afterSupabaseCliBump.playwright.key, baseline.playwright.key);

	// supabase/config.toml edit rotates supabase key while keeping CLI-versioned restore prefix.
	const afterConfigEdit = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml.replace('major_version = 17', 'major_version = 18'),
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: SUPABASE_EXCLUDED_CONTAINERS
	});
	assert.notEqual(afterConfigEdit.supabase.key, baseline.supabase.key);
	assert.equal(afterConfigEdit.supabase.restoreKeys[0], baseline.supabase.restoreKeys[0]);

	// SUPABASE_EXCLUDED_CONTAINERS edit rotates supabase key while keeping CLI-versioned restore prefix.
	const afterExclusionsEdit = computeCiTestCacheKeys({
		runnerOs: 'Linux',
		osReleaseContent: baseOsRelease,
		browsersJsonContent: baseBrowsersJson,
		packageLockContent: basePackageLockRaw,
		supabaseConfigContent: baseConfigToml,
		playwrightPackages: PLAYWRIGHT_APT_PACKAGES,
		supabaseExcludedContainers: `${SUPABASE_EXCLUDED_CONTAINERS},storage`
	});
	assert.notEqual(afterExclusionsEdit.supabase.key, baseline.supabase.key);
	assert.equal(afterExclusionsEdit.supabase.restoreKeys[0], baseline.supabase.restoreKeys[0]);

	// GITHUB_OUTPUT formatting produces single-line keys and multiline heredoc restore-keys.
	const formatted = formatGithubOutput(baseline);
	assert.match(
		formatted,
		/^playwright_key=Linux-playwright-v1-ubuntu-24\.04-rev-\d+-[0-9a-f]{16}$/m
	);
	assert.match(formatted, /^playwright_restore_keys<<EOF_CI_TEST_CACHE_KEYS$/m);
	assert.match(formatted, /^supabase_key=Linux-supabase-images-v1-cli-[^\s]+-[0-9a-f]{16}$/m);
	assert.match(formatted, /^supabase_restore_keys<<EOF_CI_TEST_CACHE_KEYS$/m);
});

test('ci-test-cache-keys.mjs CLI prints sorted Playwright packages and writes GITHUB_OUTPUT', () => {
	const scriptPath = path.join(ROOT_DIR, 'scripts/ci-test-cache-keys.mjs');

	const pkgResult = spawnSync(process.execPath, [scriptPath, '--print-playwright-packages'], {
		cwd: ROOT_DIR,
		encoding: 'utf8'
	});
	assert.equal(pkgResult.status, 0, pkgResult.stderr);
	assert.deepEqual(pkgResult.stdout.trim().split('\n'), [...PLAYWRIGHT_APT_PACKAGES]);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-test-cache-keys-'));
	const githubOutputPath = path.join(tmpDir, 'github-output.txt');
	try {
		const outResult = spawnSync(process.execPath, [scriptPath, '--github-output'], {
			cwd: ROOT_DIR,
			encoding: 'utf8',
			env: {
				...process.env,
				RUNNER_OS: 'Linux',
				GITHUB_OUTPUT: githubOutputPath
			}
		});
		assert.equal(outResult.status, 0, outResult.stderr);
		const outputContent = fs.readFileSync(githubOutputPath, 'utf8');
		assert.match(outputContent, /^playwright_key=Linux-playwright-v1-ubuntu-/m);
		assert.match(outputContent, /^playwright_revision=\d+$/m);
		assert.match(outputContent, /^supabase_key=Linux-supabase-images-v1-cli-/m);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
