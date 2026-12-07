import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	VALID_TEST_TIERS,
	classifyTestSuiteSource,
	discoverTestSuiteFiles,
	parseTapSkippedCount,
	partitionTestSuites,
	prepareTierChildEnv,
	runNodeTestProcess
} from '../../../scripts/run-test-tier.mjs';
import { resolveTestDatabaseUrl } from '../../../scripts/test-db.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../..');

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

test('partitionTestSuites partitions every server and security test file once into unit, browser, database, and webhook', () => {
	const discovered = discoverTestSuiteFiles(ROOT_DIR);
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

test('package.json, with-webhook-test-server.mjs, AGENTS.md, and ci.yml enforce isolated test phase sequencing', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
	assert.equal(pkg.scripts.test, 'node --test src/lib/server/*.test.js src/lib/security/*.test.js');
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
	const testsStart = ciYaml.indexOf('\n  tests:\n');
	const deployStart = ciYaml.indexOf('\n  deploy-farin:\n');
	assert.notEqual(testsStart, -1, 'Expected tests job in .github/workflows/ci.yml');
	assert.notEqual(deployStart, -1, 'Expected deploy-farin job in .github/workflows/ci.yml');
	assert.ok(testsStart < deployStart);

	const testsSection = ciYaml.slice(testsStart, deployStart);
	assert.match(testsSection, /^ {4}timeout-minutes: 20\s*$/m);

	const stepsIndex = testsSection.indexOf('\n    steps:\n');
	assert.notEqual(stepsIndex, -1);
	const testsJobHeader = testsSection.slice(0, stepsIndex);
	assert.doesNotMatch(
		testsJobHeader,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must be unset at the tests job level'
	);

	const unitIndex = testsSection.indexOf('run: npm run test:unit');
	const playwrightCacheIndex = testsSection.indexOf('id: playwright-cache');
	const playwrightInstallIndex = testsSection.indexOf(
		'- name: Ensure Playwright OS dependencies and headless shell'
	);
	const browserIndex = testsSection.indexOf('run: npm run test:browser');
	const supabaseImagesCacheIndex = testsSection.indexOf('id: supabase-images-cache');
	const supabaseStartIndex = testsSection.indexOf('run: node scripts/test-db.mjs --start-only');
	const supabaseSaveImagesIndex = testsSection.indexOf('- name: Save Supabase Docker images');
	const sqlSuitesIndex = testsSection.indexOf('run: npm run test:db -- --skip-reset');
	const databaseIndex = testsSection.indexOf('run: npm run test:integration');
	const webhookIndex = testsSection.indexOf(
		'run: node scripts/with-webhook-test-server.mjs node scripts/run-test-tier.mjs webhook --test-concurrency=2'
	);

	for (const [label, index] of [
		['unit', unitIndex],
		['playwright-cache', playwrightCacheIndex],
		['playwright-install', playwrightInstallIndex],
		['browser', browserIndex],
		['supabase-images-cache', supabaseImagesCacheIndex],
		['supabase-start', supabaseStartIndex],
		['supabase-save-images', supabaseSaveImagesIndex],
		['sql-suites', sqlSuitesIndex],
		['database', databaseIndex],
		['webhook', webhookIndex]
	]) {
		assert.notEqual(index, -1, `Expected ${label} step in tests job`);
	}

	assert.ok(unitIndex < playwrightCacheIndex, 'unit phase must run before Playwright cache/setup');
	assert.ok(playwrightCacheIndex < playwrightInstallIndex);
	assert.ok(playwrightInstallIndex < browserIndex, 'Playwright setup must precede browser phase');
	assert.ok(
		browserIndex < supabaseImagesCacheIndex,
		'browser phase must finish before Supabase Docker image load/start'
	);
	assert.ok(supabaseImagesCacheIndex < supabaseStartIndex);
	assert.ok(supabaseStartIndex < supabaseSaveImagesIndex);
	assert.ok(supabaseSaveImagesIndex < sqlSuitesIndex, 'Supabase startup must precede SQL suites');
	assert.ok(sqlSuitesIndex < databaseIndex, 'SQL suites must precede database phase');
	assert.ok(databaseIndex < webhookIndex, 'database phase must precede webhook phase');

	const supabaseStepHeaderIndex = testsSection.indexOf('- name: Start local Supabase stack');
	assert.notEqual(supabaseStepHeaderIndex, -1);
	assert.ok(browserIndex < supabaseStepHeaderIndex);
	const preSupabaseSection = testsSection.slice(0, supabaseStepHeaderIndex);
	assert.doesNotMatch(
		preSupabaseSection,
		/\b(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b/,
		'ACCOUNTING_TEST_DATABASE_URL and SUPABASE_DB_URL must not be set on unit or browser steps'
	);

	const postSupabaseSteps = [
		'Start local Supabase stack',
		'Run Supabase SQL suites',
		'Run database test phase',
		'Run webhook test phase'
	];
	for (const stepName of postSupabaseSteps) {
		const stepHeader = `      - name: ${stepName}`;
		const stepStart = testsSection.indexOf(stepHeader);
		assert.notEqual(stepStart, -1, `Expected "${stepName}" step in tests job`);
		const nextStepStart = testsSection.indexOf('\n      - name: ', stepStart + stepHeader.length);
		const stepBlock =
			nextStepStart === -1
				? testsSection.slice(stepStart)
				: testsSection.slice(stepStart, nextStepStart);
		assert.match(
			stepBlock,
			/^\s{8}env:\n(?:.*\n)*?\s{10}(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL):\s*postgresql:\/\/[^\s]+@(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s]+/m,
			`Expected "${stepName}" step in tests job to declare a local PostgreSQL ACCOUNTING_TEST_DATABASE_URL or SUPABASE_DB_URL`
		);
	}

	const agentsDoc = fs.readFileSync(path.join(ROOT_DIR, 'AGENTS.md'), 'utf8');
	assert.match(agentsDoc, /npm run test:unit/);
	assert.match(agentsDoc, /npm run test:browser/);
	assert.match(agentsDoc, /npm run test:integration/);
});
