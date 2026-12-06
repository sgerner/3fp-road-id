import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {'unit' | 'browser' | 'database' | 'webhook'} TestTier */

/** @type {readonly TestTier[]} */
export const VALID_TEST_TIERS = Object.freeze(['unit', 'browser', 'database', 'webhook']);

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_SUITE_DIRECTORIES = ['src/lib/server', 'src/lib/security'];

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
 * Discovers all `.test.js` files across `src/lib/server/` and `src/lib/security/`.
 *
 * @param {string} [rootDir]
 * @returns {string[]}
 */
export function discoverTestSuiteFiles(rootDir = DEFAULT_ROOT_DIR) {
	/** @type {string[]} */
	const discovered = [];

	for (const relativeDir of TEST_SUITE_DIRECTORIES) {
		const absoluteDir = path.join(rootDir, relativeDir);
		const entries = fs
			.readdirSync(absoluteDir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
			.map((entry) => path.posix.join(relativeDir, entry.name))
			.sort();
		discovered.push(...entries);
	}

	return discovered;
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
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null }>}
 */
function runNodeTestProcess(args, cwd) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(process.execPath, args, {
			cwd,
			stdio: 'inherit',
			env: process.env
		});
		/** @param {NodeJS.Signals} signal */
		const forwardSignal = (signal) => {
			if (!child.killed) child.kill(signal);
		};
		process.on('SIGINT', forwardSignal);
		process.on('SIGTERM', forwardSignal);

		child.once('error', (error) => {
			process.off('SIGINT', forwardSignal);
			process.off('SIGTERM', forwardSignal);
			rejectPromise(error);
		});
		child.once('exit', (code, signal) => {
			process.off('SIGINT', forwardSignal);
			process.off('SIGTERM', forwardSignal);
			resolvePromise({ code, signal });
		});
	});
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

	const { code, signal } = await runNodeTestProcess(
		['--test', ...forwardedNodeTestArgs, ...suites],
		DEFAULT_ROOT_DIR
	);
	if (signal) {
		process.exitCode = 1;
	} else {
		process.exitCode = code ?? 1;
	}
}
