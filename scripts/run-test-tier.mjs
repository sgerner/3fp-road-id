import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCiEnvironment, resolveTestDatabaseUrl } from './test-db.mjs';

/** @typedef {'unit' | 'browser' | 'database' | 'webhook'} TestTier */

/** @type {readonly TestTier[]} */
export const VALID_TEST_TIERS = Object.freeze(['unit', 'browser', 'database', 'webhook']);

/** @type {ReadonlySet<TestTier>} */
export const DATABASE_REQUIRED_TIERS = new Set(['database', 'webhook']);

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_SUITE_ROOT = 'src';
export const TEST_SUITE_EXTENSION = '.test.js';
export const TEST_SUITE_GLOB = `${TEST_SUITE_ROOT}/**/*${TEST_SUITE_EXTENSION}`;

const PLAYWRIGHT_IMPORT_PATTERN =
	/^\s*import\s+(?:[^;\r\n]*?\s+from\s+)?['"]playwright['"]|\bimport\(\s*['"]playwright['"]\s*\)/m;
const WEBHOOK_ENV_PATTERN =
	/\bprocess\.env(?:\.(?:ACCOUNTING_TEST_WEBHOOK_URL|ACCOUNTING_TEST_WEBHOOK_SECRET|ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET)\b|\[['"](?:ACCOUNTING_TEST_WEBHOOK_URL|ACCOUNTING_TEST_WEBHOOK_SECRET|ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET)['"]\])/;
const DATABASE_ENV_PATTERN =
	/\bprocess\.env(?:\.(?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)\b|\[['"](?:ACCOUNTING_TEST_DATABASE_URL|SUPABASE_DB_URL)['"]\])/;
const STRIPE_WEBHOOK_ROUTE_IMPORT_PATTERN =
	/^\s*import\s+(?:[^;\r\n]*?\s+from\s+)?['"][^'"]*routes\/api\/stripe\/webhook\/\+server\.js['"]|\bimport\(\s*['"][^'"]*routes\/api\/stripe\/webhook\/\+server\.js['"]\s*\)/m;

/**
 * Classifies a `.test.js` source string into its isolated execution phase.
 *
 * @param {string} source
 * @param {string} relativePath
 * @returns {TestTier}
 */
export function classifyTestSuiteSource(source, relativePath) {
	const usesPlaywright = PLAYWRIGHT_IMPORT_PATTERN.test(source);
	const usesWebhook = WEBHOOK_ENV_PATTERN.test(source);
	const usesDatabase = DATABASE_ENV_PATTERN.test(source);

	if (usesPlaywright && (usesDatabase || usesWebhook)) {
		throw new Error(
			`Mixed runtime dependencies in ${relativePath}: Playwright browser suites must not require ACCOUNTING_TEST_DATABASE_URL, SUPABASE_DB_URL, or ACCOUNTING_TEST_WEBHOOK_URL.`
		);
	}

	if (usesWebhook) {
		return 'webhook';
	}
	if (usesPlaywright) {
		return 'browser';
	}
	if (usesDatabase) {
		return 'database';
	}
	return 'unit';
}

/**
 * Discovers all `.test.js` files recursively under `src/`, skipping hidden files and
 * directories so discovery matches `TEST_SUITE_GLOB`.
 *
 * @param {string} [rootDir]
 * @returns {string[]}
 */
export function discoverTestSuiteFiles(rootDir = DEFAULT_ROOT_DIR) {
	/** @type {string[]} */
	const discovered = [];

	/**
	 * @param {string} absoluteDir
	 * @param {string} relativeDir
	 */
	const walk = (absoluteDir, relativeDir) => {
		const entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith('.')) {
				continue;
			}
			if (entry.isDirectory()) {
				walk(path.join(absoluteDir, entry.name), path.posix.join(relativeDir, entry.name));
				continue;
			}
			if (entry.isFile() && entry.name.endsWith(TEST_SUITE_EXTENSION)) {
				discovered.push(path.posix.join(relativeDir, entry.name));
			}
		}
	};

	walk(path.join(rootDir, TEST_SUITE_ROOT), TEST_SUITE_ROOT);

	return discovered.sort();
}

/**
 * Discovers all `.test.js` suites that exercise `/api/stripe/webhook` either via live
 * `ACCOUNTING_TEST_*` webhook environment probes or by importing `routes/api/stripe/webhook/+server.js`.
 *
 * @param {string} [rootDir]
 * @returns {string[]}
 */
export function discoverStripeWebhookSuites(rootDir = DEFAULT_ROOT_DIR) {
	const webhookPartition = new Set(partitionTestSuites(rootDir).webhook);
	/** @type {string[]} */
	const suites = [];

	for (const relativePath of discoverTestSuiteFiles(rootDir)) {
		if (webhookPartition.has(relativePath)) {
			suites.push(relativePath);
			continue;
		}
		const source = fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
		if (STRIPE_WEBHOOK_ROUTE_IMPORT_PATTERN.test(source)) {
			suites.push(relativePath);
		}
	}

	return suites;
}

/**
 * Partitions all `.test.js` files into `unit`, `browser`, `database`, and `webhook` phases.
 *
 * @param {string} [rootDir]
 * @returns {Record<TestTier, string[]>}
 */
export function partitionTestSuites(rootDir = DEFAULT_ROOT_DIR) {
	/** @type {Record<TestTier, string[]>} */
	const partitions = {
		unit: [],
		browser: [],
		database: [],
		webhook: []
	};

	const allFiles = discoverTestSuiteFiles(rootDir);
	for (const relativePath of allFiles) {
		const source = fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
		const tier = classifyTestSuiteSource(source, relativePath);
		partitions[tier].push(relativePath);
	}

	const partitionedCount =
		partitions.unit.length +
		partitions.browser.length +
		partitions.database.length +
		partitions.webhook.length;
	if (partitionedCount !== allFiles.length) {
		throw new Error(
			`Test partition count mismatch: discovered ${allFiles.length} suites, partitioned ${partitionedCount}.`
		);
	}

	return partitions;
}

/**
 * @param {string} value
 * @returns {value is TestTier}
 */
function isValidTestTier(value) {
	return VALID_TEST_TIERS.includes(/** @type {TestTier} */ (value));
}

/**
 * Validates database preflight requirements for `database` and `webhook` tiers
 * and normalizes `ACCOUNTING_TEST_DATABASE_URL` and `SUPABASE_DB_URL` in the
 * returned child environment whenever a local PostgreSQL URL is configured.
 *
 * @param {TestTier} tier
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function prepareTierChildEnv(tier, env = process.env) {
	/** @type {NodeJS.ProcessEnv} */
	const childEnv = { ...env };
	if (!DATABASE_REQUIRED_TIERS.has(tier)) {
		return childEnv;
	}

	const resolvedDbUrl = resolveTestDatabaseUrl(env);
	if (!resolvedDbUrl) {
		if (isCiEnvironment(env)) {
			throw new Error(
				`CI preflight failed for "${tier}" tier: set SUPABASE_DB_URL or ACCOUNTING_TEST_DATABASE_URL to a local PostgreSQL URL.`
			);
		}
		return childEnv;
	}

	childEnv.ACCOUNTING_TEST_DATABASE_URL = resolvedDbUrl;
	childEnv.SUPABASE_DB_URL = resolvedDbUrl;
	return childEnv;
}

/**
 * Parses the top-level `# skipped <N>` summary count emitted by Node's built-in TAP reporter.
 * Returns `null` when the summary line is absent.
 *
 * @param {string} tapOutput
 * @returns {number | null}
 */
export function parseTapSkippedCount(tapOutput) {
	const matches = Array.from(tapOutput.matchAll(/^# skipped (\d+)\s*$/gm));
	if (matches.length === 0) {
		return null;
	}
	const lastMatch = matches[matches.length - 1];
	return Number.parseInt(lastMatch[1], 10);
}

/**
 * @typedef {object} RunNodeTestProcessOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {boolean} [enforceZeroSkips]
 */

/**
 * @typedef {object} RunNodeTestProcessResult
 * @property {number | null} code
 * @property {NodeJS.Signals | null} signal
 * @property {number | null} skippedCount
 */

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {RunNodeTestProcessOptions} [options]
 * @returns {Promise<RunNodeTestProcessResult>}
 */
export async function runNodeTestProcess(args, cwd, options = {}) {
	const env = options.env ?? process.env;
	const enforceZeroSkips = options.enforceZeroSkips ?? false;

	let tempReportDir = '';
	let tapReportPath = '';
	let spawnArgs = args;

	if (enforceZeroSkips) {
		tempReportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-test-tier-tap-'));
		tapReportPath = path.join(tempReportDir, 'results.tap');

		const hasCustomReporter = args.some(
			(arg) => arg === '--test-reporter' || arg.startsWith('--test-reporter=')
		);
		const hasCustomDestination = args.some(
			(arg) =>
				arg === '--test-reporter-destination' || arg.startsWith('--test-reporter-destination=')
		);
		/** @type {string[]} */
		const reporterArgs = [];
		if (!hasCustomReporter) {
			reporterArgs.push('--test-reporter=spec', '--test-reporter-destination=stdout');
		} else if (!hasCustomDestination) {
			reporterArgs.push('--test-reporter-destination=stdout');
		}
		reporterArgs.push('--test-reporter=tap', `--test-reporter-destination=${tapReportPath}`);

		if (args[0] === '--test') {
			spawnArgs = ['--test', ...reporterArgs, ...args.slice(1)];
		} else {
			spawnArgs = [...reporterArgs, ...args];
		}
	}

	try {
		const { code, signal } = await new Promise((resolvePromise, rejectPromise) => {
			const child = spawn(process.execPath, spawnArgs, {
				cwd,
				stdio: 'inherit',
				env
			});
			/** @param {NodeJS.Signals} signalName */
			const forwardSignal = (signalName) => {
				if (!child.killed) child.kill(signalName);
			};
			process.on('SIGINT', forwardSignal);
			process.on('SIGTERM', forwardSignal);

			child.once('error', (error) => {
				process.off('SIGINT', forwardSignal);
				process.off('SIGTERM', forwardSignal);
				rejectPromise(error);
			});
			child.once('exit', (exitCode, exitSignal) => {
				process.off('SIGINT', forwardSignal);
				process.off('SIGTERM', forwardSignal);
				resolvePromise({ code: exitCode, signal: exitSignal });
			});
		});

		/** @type {number | null} */
		let skippedCount = null;
		if (enforceZeroSkips && tapReportPath && fs.existsSync(tapReportPath)) {
			const tapOutput = fs.readFileSync(tapReportPath, 'utf8');
			skippedCount = parseTapSkippedCount(tapOutput);
		}

		return { code, signal, skippedCount };
	} finally {
		if (tempReportDir) {
			fs.rmSync(tempReportDir, { recursive: true, force: true });
		}
	}
}

const isDirectExecution =
	Boolean(process.argv[1]) &&
	path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
	const [requestedTier, ...rawArgs] = process.argv.slice(2);
	if (!requestedTier || !isValidTestTier(requestedTier)) {
		console.error(
			`Usage: node scripts/run-test-tier.mjs <${VALID_TEST_TIERS.join('|')}> [--list] [...node --test flags]`
		);
		process.exit(1);
	}

	const listOnly = rawArgs.includes('--list');
	const forwardedNodeTestArgs = rawArgs.filter((arg) => arg !== '--list');
	const suites = partitionTestSuites(DEFAULT_ROOT_DIR)[requestedTier];

	if (suites.length === 0) {
		console.error(`No test suites matched tier "${requestedTier}".`);
		process.exit(1);
	}

	if (listOnly) {
		for (const suite of suites) {
			console.log(suite);
		}
		process.exit(0);
	}

	/** @type {NodeJS.ProcessEnv} */
	let childEnv;
	try {
		childEnv = prepareTierChildEnv(requestedTier, process.env);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}

	const enforceZeroSkips =
		isCiEnvironment(process.env) && DATABASE_REQUIRED_TIERS.has(requestedTier);

	const { code, signal, skippedCount } = await runNodeTestProcess(
		['--test', ...forwardedNodeTestArgs, ...suites],
		DEFAULT_ROOT_DIR,
		{ env: childEnv, enforceZeroSkips }
	);
	if (signal) {
		process.exitCode = 1;
	} else if (code !== 0) {
		process.exitCode = code ?? 1;
	} else if (enforceZeroSkips && (skippedCount === null || skippedCount > 0)) {
		const detail =
			skippedCount === null
				? 'unable to verify skipped test count from TAP output'
				: `${skippedCount} test(s) were skipped`;
		console.error(
			`CI zero-skip gate failed for "${requestedTier}" tier: ${detail}. All tests must execute without skipping in CI.`
		);
		process.exitCode = 1;
	} else {
		process.exitCode = 0;
	}
}
