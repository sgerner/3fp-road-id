import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	ACCOUNTING_SUITES,
	BOOTSTRAP_SQL_HELPERS,
	MAX_SUPABASE_START_ATTEMPTS,
	SUPABASE_EXCLUDED_CONTAINERS,
	SUPABASE_PROJECT_ID,
	TRANSACTIONAL_SUITES,
	collectLocalSupabaseDockerDiagnostics,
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

test('docs/development/checks.md documents all transactional SQL suites and group_accounting_*.sql in parity with scripts/test-db.mjs', () => {
	const checksLines = fs
		.readFileSync(path.join(REPO_ROOT, 'docs/development/checks.md'), 'utf8')
		.split(/\r?\n/);
	const line21 =
		checksLines.find((line) => line.startsWith('- Run all Supabase migrations and SQL suites')) ??
		'';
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

test('runCli retries failed supabase start with diagnostics, stop --no-backup, --debug, and API readiness check', () => {
	/** @type {string[][]} */
	const cliCalls = [];
	/** @type {string[]} */
	const diagnosticReasons = [];
	/** @type {string[]} */
	const prunedUrls = [];
	/** @type {string[]} */
	const logs = [];
	/** @type {string[]} */
	const warnings = [];
	let startAttempts = 0;
	let apiChecks = 0;

	runCli(
		['--start-only'],
		{ CI: 'true' },
		{
			verifyInventory: () => {},
			isDatabaseReachable: () => false,
			runSupabaseCli: (args) => {
				cliCalls.push([...args]);
				if (args[0] === 'start') {
					startAttempts += 1;
					if (startAttempts === 1) {
						throw new Error('container exited during startup');
					}
				}
			},
			resolveLocalSupabaseApiStatus: (_t, options) => {
				assert.equal(options?.env?.CI, 'true');
				assert.equal(options?.requireAnonKey, true);
				apiChecks += 1;
				return {
					apiUrl: 'http://127.0.0.1:54321',
					anonKey: 'anon-key',
					serviceRoleKey: 'service-role-key'
				};
			},
			pruneSyntheticBaselineMigrationRecord: (url) => {
				prunedUrls.push(url);
			},
			collectDockerDiagnostics: (reason) => {
				diagnosticReasons.push(reason);
			},
			log: (message) => logs.push(message),
			warn: (message) => warnings.push(message)
		}
	);

	assert.equal(startAttempts, 2);
	assert.equal(apiChecks, 1);
	assert.deepEqual(cliCalls, [
		['start', '-x', SUPABASE_EXCLUDED_CONTAINERS],
		['stop', '--no-backup'],
		['start', '--debug', '-x', SUPABASE_EXCLUDED_CONTAINERS]
	]);
	assert.equal(diagnosticReasons.length, 1);
	assert.deepEqual(prunedUrls, ['postgresql://postgres:postgres@127.0.0.1:54322/postgres']);
	assert.ok(logs.includes('Local Supabase stack is ready.'));
	assert.ok(warnings.some((line) => line.includes('attempt 1/3 failed')));
});

test('runCli stops and restarts partial stack when PostgreSQL responds on 54322 but Kong fails on 54321', () => {
	/** @type {string[][]} */
	const cliCalls = [];
	/** @type {string[]} */
	const diagnosticReasons = [];
	/** @type {string[]} */
	const prunedUrls = [];
	let apiCheckCount = 0;

	runCli(
		['--start-only'],
		{},
		{
			verifyInventory: () => {},
			isDatabaseReachable: () => true,
			runSupabaseCli: (args) => {
				cliCalls.push([...args]);
			},
			resolveLocalSupabaseApiStatus: (_t, options) => {
				apiCheckCount += 1;
				return resolveLocalSupabaseApiStatus(undefined, {
					...options,
					runStatusCommand: () =>
						apiCheckCount === 1
							? JSON.stringify({
									DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
									ANON_KEY: 'anon-key',
									SERVICE_ROLE_KEY: 'service-role-key'
								})
							: JSON.stringify({
									API_URL: 'http://127.0.0.1:54321',
									ANON_KEY: 'anon-key',
									SERVICE_ROLE_KEY: 'service-role-key'
								})
				});
			},
			pruneSyntheticBaselineMigrationRecord: (url) => {
				prunedUrls.push(url);
			},
			collectDockerDiagnostics: (reason) => {
				diagnosticReasons.push(reason);
			},
			log: () => {},
			warn: () => {}
		}
	);

	assert.equal(apiCheckCount, 2);
	assert.deepEqual(cliCalls, [
		['stop', '--no-backup'],
		['start', '-x', SUPABASE_EXCLUDED_CONTAINERS]
	]);
	assert.equal(diagnosticReasons.length, 1);
	assert.deepEqual(prunedUrls, ['postgresql://postgres:postgres@127.0.0.1:54322/postgres']);
});

test('runCli exhausts all three startup attempts with --debug retries and cleanup when API never becomes ready', () => {
	/** @type {string[][]} */
	const cliCalls = [];
	/** @type {string[]} */
	const diagnosticReasons = [];
	/** @type {string[]} */
	const prunedUrls = [];

	assert.equal(MAX_SUPABASE_START_ATTEMPTS, 3);
	assert.throws(
		() =>
			runCli(
				['--start-only'],
				{ CI: 'true' },
				{
					verifyInventory: () => {},
					isDatabaseReachable: () => false,
					runSupabaseCli: (args) => {
						cliCalls.push([...args]);
					},
					resolveLocalSupabaseApiStatus: (_t, options) =>
						resolveLocalSupabaseApiStatus(undefined, {
							...options,
							runStatusCommand: () =>
								JSON.stringify({
									DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
								})
						}),
					pruneSyntheticBaselineMigrationRecord: (url) => {
						prunedUrls.push(url);
					},
					collectDockerDiagnostics: (reason) => {
						diagnosticReasons.push(reason);
					},
					log: () => {},
					warn: () => {}
				}
			),
		/Failed to start local Supabase stack after 3 attempt\(s\): Local Supabase status missing required keys \(API_URL, ANON_KEY, SERVICE_ROLE_KEY\)/
	);

	assert.deepEqual(cliCalls, [
		['start', '-x', SUPABASE_EXCLUDED_CONTAINERS],
		['stop', '--no-backup'],
		['start', '--debug', '-x', SUPABASE_EXCLUDED_CONTAINERS],
		['stop', '--no-backup'],
		['start', '--debug', '-x', SUPABASE_EXCLUDED_CONTAINERS]
	]);
	assert.equal(diagnosticReasons.length, 3);
	assert.deepEqual(prunedUrls, []);
});

test('runCli allows local --skip-reset against standalone PostgreSQL when CI is unset, and verifies API readiness in CI', () => {
	/** @type {string[]} */
	const executedSuites = [];
	let apiStatusCalls = 0;

	runCli(
		['--skip-reset'],
		{},
		{
			verifyInventory: () => {},
			isDatabaseReachable: () => true,
			runSupabaseCli: () => {
				throw new Error('Must not invoke supabase CLI for local --skip-reset when DB is reachable');
			},
			resolveLocalSupabaseApiStatus: () => {
				apiStatusCalls += 1;
				throw new Error('Must not require Supabase API status for local --skip-reset');
			},
			pruneSyntheticBaselineMigrationRecord: () => {
				throw new Error('Must not prune baseline on --skip-reset');
			},
			runSqlSuite: (_url, suite) => {
				executedSuites.push(suite);
			},
			log: () => {},
			warn: () => {}
		}
	);

	assert.equal(apiStatusCalls, 0);
	assert.equal(executedSuites.length, TRANSACTIONAL_SUITES.length + ACCOUNTING_SUITES.length);

	/** @type {string[]} */
	const ciExecutedSuites = [];
	let ciApiStatusCalls = 0;
	runCli(
		['--skip-reset'],
		{ CI: 'true' },
		{
			verifyInventory: () => {},
			isDatabaseReachable: () => true,
			runSupabaseCli: () => {
				throw new Error('Must not restart when CI API status is already ready');
			},
			resolveLocalSupabaseApiStatus: () => {
				ciApiStatusCalls += 1;
				return {
					apiUrl: 'http://127.0.0.1:54321',
					anonKey: 'anon-key',
					serviceRoleKey: 'service-role-key'
				};
			},
			runSqlSuite: (_url, suite) => {
				ciExecutedSuites.push(suite);
			},
			log: () => {},
			warn: () => {}
		}
	);

	assert.equal(ciApiStatusCalls, 1);
	assert.equal(ciExecutedSuites.length, TRANSACTIONAL_SUITES.length + ACCOUNTING_SUITES.length);
});

test('collectLocalSupabaseDockerDiagnostics prints docker ps -a and docker logs for 3fp-road-id containers', () => {
	/** @type {Array<{ command: string; args: string[] }>} */
	const commands = [];
	/** @type {string[]} */
	const warnings = [];

	collectLocalSupabaseDockerDiagnostics({
		projectId: SUPABASE_PROJECT_ID,
		execCommand: (command, args) => {
			commands.push({ command, args });
			if (args.includes('--format')) {
				return 'supabase_db_3fp-road-id\nsupabase_kong_3fp-road-id\n';
			}
			if (args[0] === 'ps') {
				return 'NAMES\tSTATUS\nsupabase_db_3fp-road-id\tUp\nsupabase_kong_3fp-road-id\tExited (1)\n';
			}
			if (args[0] === 'logs') {
				return `log output for ${args[args.length - 1]}`;
			}
			return '';
		},
		warn: (message) => warnings.push(message)
	});

	assert.deepEqual(commands, [
		{
			command: 'docker',
			args: ['ps', '-a', '--filter', 'label=com.supabase.cli.project=3fp-road-id']
		},
		{
			command: 'docker',
			args: [
				'ps',
				'-a',
				'--filter',
				'label=com.supabase.cli.project=3fp-road-id',
				'--format',
				'{{.Names}}'
			]
		},
		{
			command: 'docker',
			args: ['logs', '--tail', '200', 'supabase_db_3fp-road-id']
		},
		{
			command: 'docker',
			args: ['logs', '--tail', '200', 'supabase_kong_3fp-road-id']
		}
	]);
	assert.ok(warnings.some((line) => line.includes('log output for supabase_kong_3fp-road-id')));
});
