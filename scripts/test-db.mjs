import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
export const SUPABASE_EXCLUDED_CONTAINERS =
	'studio,edge-runtime,logflare,vector,imgproxy,mailpit,realtime,supavisor,postgres-meta';
const LOCAL_WORKDIR = path.join(DEFAULT_REPO_ROOT, '.cache/supabase-local');
const SYNTHETIC_BASELINE_VERSION = '00000000000000';
const SYNTHETIC_BASELINE_FILENAME = `${SYNTHETIC_BASELINE_VERSION}_baseline_pre_2025_schema.sql`;
const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

export const TRANSACTIONAL_SUITES = [
	'supabase/tests/baseline_safety.sql',
	'supabase/tests/ride_rsvp_privacy.sql',
	'supabase/tests/event_host_group_authorization.sql',
	'supabase/tests/activity_participant_rpc_grants.sql',
	'supabase/tests/membership_atomic_save_and_answers.sql',
	'supabase/tests/unified_profile_workspace_atomic.sql',
	'supabase/tests/road_id_digital_issuance.sql',
	'supabase/tests/group_owner_invites.sql',
	'supabase/tests/learn_metadata_mixed_context.sql',
	'supabase/tests/merch_checkout_integrity.sql',
	'supabase/tests/group_site_domain_checkout_admission.sql',
	'supabase/tests/email_queue_and_archive_hardening.sql',
	'supabase/tests/proximity_rpcs.sql'
];

export const ACCOUNTING_SUITES = [
	'supabase/tests/group_accounting_integrity.sql',
	'supabase/tests/group_accounting_sync_integrity.sql',
	'supabase/tests/group_accounting_mercury_transfers.sql',
	'supabase/tests/group_accounting_receipts.sql',
	'supabase/tests/group_accounting_statement_reconciliation.sql'
];

export const BOOTSTRAP_SQL_HELPERS = [
	'supabase/tests/baseline_pre_2025_schema.sql',
	'supabase/tests/bootstrap_roles.sql',
	'supabase/tests/group_accounting_bootstrap.sql',
	'supabase/tests/proximity_bootstrap.sql'
];

/**
 * @typedef {object} VerifySupabaseTestSqlInventoryOptions
 * @property {string} [repoRoot]
 * @property {readonly string[]} [transactionalSuites]
 * @property {readonly string[]} [accountingSuites]
 * @property {readonly string[]} [bootstrapHelpers]
 */

/**
 * @typedef {object} VerifiedSupabaseTestSqlInventory
 * @property {string[]} transactionalSuites
 * @property {string[]} accountingSuites
 * @property {string[]} bootstrapHelpers
 * @property {number} totalSqlFiles
 */

/**
 * @param {string} relativePath
 * @returns {string}
 */
function normalizeRepoRelativePath(relativePath) {
	return relativePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * @param {string} rootDir
 * @param {string} currentDir
 * @returns {string[]}
 */
function collectSqlFiles(rootDir, currentDir) {
	/** @type {string[]} */
	const discovered = [];
	for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
		const entryPath = path.join(currentDir, entry.name);
		if (entry.isDirectory()) {
			discovered.push(...collectSqlFiles(rootDir, entryPath));
			continue;
		}
		if (entry.isFile() && entry.name.endsWith('.sql')) {
			discovered.push(normalizeRepoRelativePath(path.relative(rootDir, entryPath)));
		}
	}
	return discovered;
}

/**
 * Ensures every `.sql` file in `supabase/tests/` is categorized in exactly one suite or helper
 * list and that every configured entry exists on disk.
 *
 * @param {VerifySupabaseTestSqlInventoryOptions} [options]
 * @returns {VerifiedSupabaseTestSqlInventory}
 */
export function verifySupabaseTestSqlInventory(options = {}) {
	const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT;
	const testsDir = path.join(repoRoot, 'supabase/tests');
	if (!fs.existsSync(testsDir) || !fs.statSync(testsDir).isDirectory()) {
		throw new Error(`Supabase tests directory does not exist: ${testsDir}`);
	}

	const transactionalSuites = (options.transactionalSuites ?? TRANSACTIONAL_SUITES).map(
		normalizeRepoRelativePath
	);
	const accountingSuites = (options.accountingSuites ?? ACCOUNTING_SUITES).map(
		normalizeRepoRelativePath
	);
	const bootstrapHelpers = (options.bootstrapHelpers ?? BOOTSTRAP_SQL_HELPERS).map(
		normalizeRepoRelativePath
	);

	const configuredEntries = [...transactionalSuites, ...accountingSuites, ...bootstrapHelpers];

	/** @type {Set<string>} */
	const seen = new Set();
	/** @type {Set<string>} */
	const duplicates = new Set();
	/** @type {string[]} */
	const invalidEntries = [];
	/** @type {string[]} */
	const missingFiles = [];

	for (const entry of configuredEntries) {
		if (!entry.startsWith('supabase/tests/') || !entry.endsWith('.sql')) {
			invalidEntries.push(entry);
		}
		if (seen.has(entry)) {
			duplicates.add(entry);
			continue;
		}
		seen.add(entry);

		const absolutePath = path.join(repoRoot, entry);
		if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
			missingFiles.push(entry);
		}
	}

	const onDiskSqlFiles = collectSqlFiles(repoRoot, testsDir).sort();
	const uncategorizedFiles = onDiskSqlFiles.filter((file) => !seen.has(file));

	/** @type {string[]} */
	const problems = [];
	if (invalidEntries.length > 0) {
		problems.push(
			`Invalid SQL inventory path(s) outside supabase/tests/*.sql: ${invalidEntries.join(', ')}`
		);
	}
	if (duplicates.size > 0) {
		problems.push(
			`Duplicate SQL inventory entry/entries: ${Array.from(duplicates).sort().join(', ')}`
		);
	}
	if (missingFiles.length > 0) {
		problems.push(`Missing configured SQL file(s): ${missingFiles.sort().join(', ')}`);
	}
	if (uncategorizedFiles.length > 0) {
		problems.push(
			`Uncategorized SQL file(s) in supabase/tests/ (add to TRANSACTIONAL_SUITES, ACCOUNTING_SUITES, or BOOTSTRAP_SQL_HELPERS in scripts/test-db.mjs): ${uncategorizedFiles.join(', ')}`
		);
	}

	if (problems.length > 0) {
		throw new Error(`Supabase SQL test inventory check failed:\n- ${problems.join('\n- ')}`);
	}

	return {
		transactionalSuites,
		accountingSuites,
		bootstrapHelpers,
		totalSqlFiles: onDiskSqlFiles.length
	};
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isCiEnvironment(env = process.env) {
	const raw = env?.CI;
	if (!raw) return false;
	const normalized = String(raw).trim().toLowerCase();
	return normalized !== '' && normalized !== 'false' && normalized !== '0';
}

/**
 * @typedef {{ skip: (message?: string) => void }} SkippableTestContext
 */

/**
 * @typedef {object} LocalSupabaseApiStatus
 * @property {string} apiUrl
 * @property {string} anonKey
 * @property {string} serviceRoleKey
 */

/**
 * @typedef {object} ResolveLocalSupabaseApiStatusOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [repoRoot]
 * @property {string} [workdir]
 * @property {boolean} [requireAnonKey]
 * @property {(workdir: string, cwd: string) => string} [runStatusCommand]
 */

/**
 * Resolves live local Supabase REST/Auth API credentials from `.cache/supabase-local`.
 * Throws an Error when `process.env.CI` is truthy and local Supabase status is unavailable or
 * incomplete; calls `t.skip(...)` and returns `null` outside CI.
 *
 * @param {SkippableTestContext | null | undefined} [t]
 * @param {ResolveLocalSupabaseApiStatusOptions} [options]
 * @returns {LocalSupabaseApiStatus | null}
 */
export function resolveLocalSupabaseApiStatus(t, options = {}) {
	const env = options.env ?? process.env;
	const ci = isCiEnvironment(env);
	const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT;
	const workdir = options.workdir
		? path.resolve(options.workdir)
		: path.join(repoRoot, '.cache/supabase-local');
	const requireAnonKey = options.requireAnonKey ?? true;

	/**
	 * @param {string} reason
	 * @returns {null}
	 */
	function failOrSkip(reason) {
		if (ci) {
			throw new Error(reason);
		}
		t?.skip(reason);
		return null;
	}

	let raw = '';
	try {
		if (options.runStatusCommand) {
			raw = options.runStatusCommand(workdir, repoRoot);
		} else {
			if (!fs.existsSync(path.join(workdir, 'supabase', 'config.toml'))) {
				return failOrSkip(`Local Supabase workdir not initialized at ${workdir}`);
			}
			raw = execFileSync(npxBin, ['supabase', '--workdir', workdir, 'status', '-o', 'json'], {
				cwd: repoRoot,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe']
			});
		}
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return failOrSkip(`Local Supabase status command failed: ${detail}`);
	}

	const jsonStart = raw.indexOf('{');
	const jsonEnd = raw.lastIndexOf('}');
	if (jsonStart === -1 || jsonEnd <= jsonStart) {
		return failOrSkip(
			`Expected JSON object from local Supabase status, received: ${raw.trim() || '<empty>'}`
		);
	}

	/** @type {Record<string, unknown> | null} */
	let parsed = null;
	try {
		parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return failOrSkip(`Failed to parse JSON from local Supabase status (${detail}): ${raw.trim()}`);
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return failOrSkip(`Expected JSON object from local Supabase status, received: ${raw.trim()}`);
	}

	const apiUrl = typeof parsed.API_URL === 'string' ? parsed.API_URL.trim() : '';
	const anonKey = typeof parsed.ANON_KEY === 'string' ? parsed.ANON_KEY.trim() : '';
	const serviceRoleKey =
		typeof parsed.SERVICE_ROLE_KEY === 'string' ? parsed.SERVICE_ROLE_KEY.trim() : '';

	/** @type {string[]} */
	const missingKeys = [];
	if (!apiUrl) missingKeys.push('API_URL');
	if (requireAnonKey && !anonKey) missingKeys.push('ANON_KEY');
	if (!serviceRoleKey) missingKeys.push('SERVICE_ROLE_KEY');

	if (missingKeys.length > 0) {
		return failOrSkip(`Local Supabase status missing required keys (${missingKeys.join(', ')})`);
	}

	return {
		apiUrl,
		anonKey,
		serviceRoleKey
	};
}

/**
 * @param {string} [repoRoot]
 * @param {string} [workdir]
 */
function prepareLocalSupabaseWorkdir(repoRoot = DEFAULT_REPO_ROOT, workdir = LOCAL_WORKDIR) {
	const supabaseDir = path.join(workdir, 'supabase');
	const migrationsDir = path.join(supabaseDir, 'migrations');
	fs.rmSync(migrationsDir, { recursive: true, force: true });
	fs.mkdirSync(migrationsDir, { recursive: true });

	fs.copyFileSync(
		path.join(repoRoot, 'supabase/config.toml'),
		path.join(supabaseDir, 'config.toml')
	);
	fs.copyFileSync(
		path.join(repoRoot, 'supabase/tests/baseline_pre_2025_schema.sql'),
		path.join(migrationsDir, SYNTHETIC_BASELINE_FILENAME)
	);

	const repoMigrationsDir = path.join(repoRoot, 'supabase/migrations');
	for (const entry of fs.readdirSync(repoMigrationsDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
		fs.copyFileSync(path.join(repoMigrationsDir, entry.name), path.join(migrationsDir, entry.name));
	}
}

/**
 * @param {string} connectionUrl
 */
function isDatabaseReachable(connectionUrl) {
	try {
		execFileSync('psql', [connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-q', '-c', 'select 1;'], {
			stdio: 'ignore'
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {string[]} args
 * @param {string} [repoRoot]
 * @param {string} [workdir]
 */
function runSupabaseCli(args, repoRoot = DEFAULT_REPO_ROOT, workdir = LOCAL_WORKDIR) {
	prepareLocalSupabaseWorkdir(repoRoot, workdir);
	execFileSync(npxBin, ['supabase', '--workdir', workdir, ...args], {
		cwd: repoRoot,
		stdio: 'inherit'
	});
}

/**
 * @param {string} connectionUrl
 */
function pruneSyntheticBaselineMigrationRecord(connectionUrl) {
	execFileSync(
		'psql',
		[
			connectionUrl,
			'-X',
			'-v',
			'ON_ERROR_STOP=1',
			'-q',
			'-c',
			`delete from supabase_migrations.schema_migrations where version = '${SYNTHETIC_BASELINE_VERSION}';`
		],
		{ stdio: 'ignore' }
	);
}

/**
 * @param {string} connectionUrl
 * @param {string} relativeFilePath
 * @param {{ wrapInTransaction?: boolean, repoRoot?: string }} [options]
 */
function runSqlSuite(
	connectionUrl,
	relativeFilePath,
	{ wrapInTransaction = false, repoRoot = DEFAULT_REPO_ROOT } = {}
) {
	const absolutePath = path.join(repoRoot, relativeFilePath);
	const rawSql = fs.readFileSync(absolutePath, 'utf8');
	const sql = wrapInTransaction
		? `begin;\nset local client_min_messages = warning;\n${rawSql}\nrollback;\n`
		: `set client_min_messages = warning;\n${rawSql}`;

	execFileSync('psql', [connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-q'], {
		input: sql,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'inherit']
	});
	console.log(`✔ ${relativeFilePath}`);
}

const LOCAL_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Resolves the local PostgreSQL test database URL from environment variables,
 * preferring `SUPABASE_DB_URL` over `ACCOUNTING_TEST_DATABASE_URL`.
 * Returns `''` when neither variable is configured, and throws an Error when a
 * configured URL is malformed, non-PostgreSQL, or points to a non-local host.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveTestDatabaseUrl(env = process.env) {
	const raw =
		(typeof env?.SUPABASE_DB_URL === 'string' ? env.SUPABASE_DB_URL.trim() : '') ||
		(typeof env?.ACCOUNTING_TEST_DATABASE_URL === 'string'
			? env.ACCOUNTING_TEST_DATABASE_URL.trim()
			: '');
	if (!raw) return '';

	/** @type {URL} */
	let parsedUrl;
	try {
		parsedUrl = new URL(raw);
	} catch {
		throw new Error(`Invalid test database URL: ${raw}`);
	}

	if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') {
		throw new Error(
			`Refusing to run SQL test suites against non-PostgreSQL protocol: ${parsedUrl.protocol}`
		);
	}

	if (!LOCAL_DATABASE_HOSTS.has(parsedUrl.hostname)) {
		throw new Error(
			`Refusing to run SQL test suites against non-local host: ${parsedUrl.hostname}`
		);
	}

	return raw;
}

/**
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function runCli(argv = process.argv.slice(2), env = process.env) {
	const dbUrl = resolveTestDatabaseUrl(env) || DEFAULT_DB_URL;

	const startOnly = argv.includes('--start-only');
	const stopOnly = argv.includes('--stop');
	const skipReset = argv.includes('--skip-reset');

	if (stopOnly) {
		runSupabaseCli(['stop']);
		return;
	}

	verifySupabaseTestSqlInventory();

	if (!isDatabaseReachable(dbUrl)) {
		console.log('Starting minimal local Supabase containers...');
		runSupabaseCli(['start', '-x', SUPABASE_EXCLUDED_CONTAINERS]);
		pruneSyntheticBaselineMigrationRecord(dbUrl);
	} else if (!startOnly && !skipReset) {
		console.log('Resetting local Supabase database across all migrations...');
		runSupabaseCli(['db', 'reset']);
		pruneSyntheticBaselineMigrationRecord(dbUrl);
	}

	if (startOnly) {
		console.log('Local Supabase stack is ready.');
		return;
	}

	for (const suite of TRANSACTIONAL_SUITES) {
		runSqlSuite(dbUrl, suite);
	}

	for (const suite of ACCOUNTING_SUITES) {
		runSqlSuite(dbUrl, suite, { wrapInTransaction: true });
	}

	console.log(
		`All ${TRANSACTIONAL_SUITES.length + ACCOUNTING_SUITES.length} Supabase SQL suites passed.`
	);
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	runCli(process.argv.slice(2), process.env);
}
