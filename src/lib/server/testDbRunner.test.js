import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	ACCOUNTING_SUITES,
	BOOTSTRAP_SQL_HELPERS,
	TRANSACTIONAL_SUITES,
	resolveLocalSupabaseApiStatus,
	runCli,
	verifySupabaseTestSqlInventory
} from '../../../scripts/test-db.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} sqlFileNames
 */
function createSqlTestsFixture(t, sqlFileNames) {
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'supabase-sql-inventory-'));
	t.after(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	for (const relativeSqlFile of sqlFileNames) {
		const targetPath = path.join(tempRoot, 'supabase/tests', relativeSqlFile);
		fs.mkdirSync(path.dirname(targetPath), { recursive: true });
		fs.writeFileSync(targetPath, 'select 1;\n', 'utf8');
	}

	return tempRoot;
}

test('verifySupabaseTestSqlInventory validates repository supabase/tests/ and includes proximity_rpcs.sql', () => {
	assert.ok(TRANSACTIONAL_SUITES.length >= 13);
	assert.equal(ACCOUNTING_SUITES.length, 5);
	assert.equal(BOOTSTRAP_SQL_HELPERS.length, 4);
	assert.ok(TRANSACTIONAL_SUITES.includes('supabase/tests/email_queue_and_archive_hardening.sql'));
	assert.ok(TRANSACTIONAL_SUITES.includes('supabase/tests/proximity_rpcs.sql'));

	const inventory = verifySupabaseTestSqlInventory({ repoRoot: REPO_ROOT });
	assert.equal(inventory.transactionalSuites.length, TRANSACTIONAL_SUITES.length);
	assert.equal(inventory.accountingSuites.length, ACCOUNTING_SUITES.length);
	assert.equal(inventory.bootstrapHelpers.length, BOOTSTRAP_SQL_HELPERS.length);
	assert.equal(
		inventory.totalSqlFiles,
		TRANSACTIONAL_SUITES.length + ACCOUNTING_SUITES.length + BOOTSTRAP_SQL_HELPERS.length
	);
});

test('verifySupabaseTestSqlInventory rejects uncategorized, missing, and duplicate .sql files', (t) => {
	const uncategorizedRepo = createSqlTestsFixture(t, [
		'suite_a.sql',
		'acct_a.sql',
		'bootstrap_a.sql',
		'forgotten_new_suite.sql'
	]);
	assert.throws(
		() =>
			verifySupabaseTestSqlInventory({
				repoRoot: uncategorizedRepo,
				transactionalSuites: ['supabase/tests/suite_a.sql'],
				accountingSuites: ['supabase/tests/acct_a.sql'],
				bootstrapHelpers: ['supabase/tests/bootstrap_a.sql']
			}),
		/Uncategorized SQL file\(s\).*supabase\/tests\/forgotten_new_suite\.sql/
	);

	const missingRepo = createSqlTestsFixture(t, ['suite_a.sql', 'bootstrap_a.sql']);
	assert.throws(
		() =>
			verifySupabaseTestSqlInventory({
				repoRoot: missingRepo,
				transactionalSuites: ['supabase/tests/suite_a.sql', 'supabase/tests/missing_suite.sql'],
				accountingSuites: [],
				bootstrapHelpers: ['supabase/tests/bootstrap_a.sql']
			}),
		/Missing configured SQL file\(s\): supabase\/tests\/missing_suite\.sql/
	);

	const duplicateRepo = createSqlTestsFixture(t, ['suite_a.sql', 'bootstrap_a.sql']);
	assert.throws(
		() =>
			verifySupabaseTestSqlInventory({
				repoRoot: duplicateRepo,
				transactionalSuites: ['supabase/tests/suite_a.sql'],
				accountingSuites: [],
				bootstrapHelpers: ['supabase/tests/bootstrap_a.sql', 'supabase/tests/suite_a.sql']
			}),
		/Duplicate SQL inventory entry\/entries: supabase\/tests\/suite_a\.sql/
	);
});

test('AGENTS.md line 21 documents all transactional SQL suites and group_accounting_*.sql in parity with scripts/test-db.mjs', () => {
	const agentsLines = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8').split(/\r?\n/);
	const line21 = agentsLines[20] ?? '';
	assert.match(line21, /`npm run test:db`/);

	const documentedSqlPatterns = Array.from(
		line21.matchAll(/`([a-z0-9_*]+\.sql)`/g),
		(match) => match[1]
	);

	const expectedTransactionalNames = TRANSACTIONAL_SUITES.map((suite) => path.basename(suite));
	assert.deepEqual(documentedSqlPatterns, [
		...expectedTransactionalNames,
		'group_accounting_*.sql'
	]);

	for (const accountingSuite of ACCOUNTING_SUITES) {
		assert.match(path.basename(accountingSuite), /^group_accounting_[a-z0-9_]+\.sql$/);
	}
});

test('runCli rejects non-local database URLs without module-import side effects', () => {
	assert.throws(
		() =>
			runCli([], {
				SUPABASE_DB_URL: 'postgresql://postgres:postgres@db.production.example.com:5432/postgres'
			}),
		/Refusing to run SQL test suites against non-local host: db\.production\.example\.com/
	);
});

test('resolveLocalSupabaseApiStatus slices CLI banner output and returns API_URL, ANON_KEY, and SERVICE_ROLE_KEY', () => {
	/** @type {string[]} */
	const skipReasons = [];
	const fakeTestContext = {
		/** @param {string} [reason] */
		skip(reason = '') {
			skipReasons.push(reason);
		}
	};

	const status = resolveLocalSupabaseApiStatus(fakeTestContext, {
		env: { CI: 'true' },
		runStatusCommand: () =>
			[
				'supabase local development setup is running.',
				JSON.stringify(
					{
						API_URL: 'http://127.0.0.1:54321',
						ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.anon',
						SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service_role',
						DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
					},
					null,
					2
				),
				'Stopped services: [supabase_studio_3fp, supabase_realtime_3fp]'
			].join('\n')
	});

	assert.deepEqual(status, {
		apiUrl: 'http://127.0.0.1:54321',
		anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.anon',
		serviceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service_role'
	});
	assert.deepEqual(skipReasons, []);
});

test('resolveLocalSupabaseApiStatus skips outside CI (unset or false) and throws in CI across failure modes', (t) => {
	const emptyWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'supabase-empty-workdir-'));
	t.after(() => {
		fs.rmSync(emptyWorkdir, { recursive: true, force: true });
	});

	for (const nonCiEnv of [{}, { CI: '' }, { CI: 'false' }, { CI: 'FALSE' }, { CI: '0' }]) {
		/** @type {string[]} */
		const skipReasons = [];
		const mockT = {
			/** @param {string} [reason] */
			skip(reason = '') {
				skipReasons.push(reason);
			}
		};

		// 1. Uninitialized workdir
		assert.equal(
			resolveLocalSupabaseApiStatus(mockT, {
				env: nonCiEnv,
				workdir: emptyWorkdir
			}),
			null
		);

		// 2. Command throws (e.g., standalone PostgreSQL without local Supabase stack)
		assert.equal(
			resolveLocalSupabaseApiStatus(mockT, {
				env: nonCiEnv,
				runStatusCommand: () => {
					throw new Error('supabase stack is not running');
				}
			}),
			null
		);

		// 3. Kong stopped -> API_URL omitted
		assert.equal(
			resolveLocalSupabaseApiStatus(mockT, {
				env: nonCiEnv,
				runStatusCommand: () =>
					JSON.stringify({
						ANON_KEY: 'anon-key',
						SERVICE_ROLE_KEY: 'service-role-key'
					})
			}),
			null
		);

		assert.equal(skipReasons.length, 3);
	}

	for (const ciEnv of [{ CI: 'true' }, { CI: '1' }]) {
		let skipped = false;
		const mockT = {
			skip() {
				skipped = true;
			}
		};

		// 1. Uninitialized workdir in CI throws
		assert.throws(
			() =>
				resolveLocalSupabaseApiStatus(mockT, {
					env: ciEnv,
					workdir: emptyWorkdir
				}),
			/Local Supabase workdir not initialized/
		);

		// 2. CLI command error in CI throws
		assert.throws(
			() =>
				resolveLocalSupabaseApiStatus(mockT, {
					env: ciEnv,
					runStatusCommand: () => {
						throw new Error('Cannot connect to Docker daemon');
					}
				}),
			/Local Supabase status command failed: Cannot connect to Docker daemon/
		);

		// 3. Non-JSON output in CI throws
		assert.throws(
			() =>
				resolveLocalSupabaseApiStatus(mockT, {
					env: ciEnv,
					runStatusCommand: () => 'supabase local development setup is not running.'
				}),
			/Expected JSON object from local Supabase status/
		);

		// 4. Kong stopped while PostgreSQL stays healthy -> API_URL missing in CI throws
		assert.throws(
			() =>
				resolveLocalSupabaseApiStatus(mockT, {
					env: ciEnv,
					runStatusCommand: () =>
						[
							JSON.stringify({
								DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
								ANON_KEY: 'anon-key',
								SERVICE_ROLE_KEY: 'service-role-key'
							}),
							'Stopped services: [supabase_kong_3fp]'
						].join('\n')
				}),
			/Local Supabase status missing required keys \(API_URL\)/
		);

		// 5. Missing ANON_KEY or SERVICE_ROLE_KEY in CI throws
		assert.throws(
			() =>
				resolveLocalSupabaseApiStatus(mockT, {
					env: ciEnv,
					runStatusCommand: () =>
						JSON.stringify({
							API_URL: 'http://127.0.0.1:54321'
						})
				}),
			/Local Supabase status missing required keys \(ANON_KEY, SERVICE_ROLE_KEY\)/
		);

		assert.equal(skipped, false, 'Must never call t.skip when CI is truthy');
	}
});
