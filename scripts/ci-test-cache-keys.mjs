import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUPABASE_EXCLUDED_CONTAINERS } from './test-db.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OS_RELEASE_PATH = '/etc/os-release';
const PLAYWRIGHT_CACHE_SCHEMA_VERSION = 'v1';
const SUPABASE_CACHE_SCHEMA_VERSION = 'v1';
const HASH_LENGTH = 16;

/**
 * Canonical sorted list of Ubuntu OS packages required to run Playwright's Chromium headless shell
 * in CI. Both `.github/workflows/ci.yml` and the `playwright-cache` key hash read from this list
 * so any package change automatically rotates the cache key.
 */
export const PLAYWRIGHT_APT_PACKAGES = Object.freeze([
	'fonts-freefont-ttf',
	'fonts-ipafont-gothic',
	'fonts-liberation',
	'fonts-noto-color-emoji',
	'fonts-tlwg-loma-otf',
	'fonts-unifont',
	'fonts-wqy-zenhei',
	'libasound2t64',
	'libatk-bridge2.0-0t64',
	'libatk1.0-0t64',
	'libatspi2.0-0t64',
	'libcairo2',
	'libcups2t64',
	'libdbus-1-3',
	'libdrm2',
	'libfontconfig1',
	'libfreetype6',
	'libgbm1',
	'libglib2.0-0t64',
	'libnspr4',
	'libnss3',
	'libpango-1.0-0',
	'libx11-6',
	'libxcb1',
	'libxcomposite1',
	'libxdamage1',
	'libxext6',
	'libxfixes3',
	'libxkbcommon0',
	'libxrandr2',
	'xfonts-cyrillic',
	'xfonts-scalable',
	'xvfb'
]);

/**
 * @param {string} value
 * @returns {string}
 */
function sha256Prefix(value) {
	return crypto.createHash('sha256').update(value).digest('hex').slice(0, HASH_LENGTH);
}

/**
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function assertSafeKeySegment(value, label) {
	const trimmed = String(value ?? '').trim();
	if (!trimmed || /[\r\n\s,]/.test(trimmed)) {
		throw new Error(`Invalid ${label} for CI cache key: ${JSON.stringify(value)}`);
	}
	return trimmed;
}

/**
 * Extracts `VERSION_ID` from `/etc/os-release` content (for example `"24.04"` -> `"24.04"`).
 *
 * @param {string} osReleaseContent
 * @returns {string}
 */
export function parseUbuntuVersionId(osReleaseContent) {
	const match = String(osReleaseContent).match(
		/^VERSION_ID=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#\r\n]+))/m
	);
	const versionId = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
	if (!versionId) {
		throw new Error('Unable to parse VERSION_ID from /etc/os-release');
	}
	return assertSafeKeySegment(versionId, 'Ubuntu VERSION_ID');
}

/**
 * Reads the `chromium-headless-shell` revision from `node_modules/playwright-core/browsers.json`.
 *
 * @param {string} browsersJsonContent
 * @returns {string}
 */
export function readChromiumHeadlessShellRevision(browsersJsonContent) {
	/** @type {{ browsers?: Array<{ name?: unknown; revision?: unknown }> }} */
	const parsed = JSON.parse(browsersJsonContent);
	const entry = parsed.browsers?.find((browser) => browser?.name === 'chromium-headless-shell');
	const revision = entry?.revision == null ? '' : String(entry.revision).trim();
	if (!revision) {
		throw new Error(
			'Unable to find chromium-headless-shell revision in node_modules/playwright-core/browsers.json'
		);
	}
	return assertSafeKeySegment(revision, 'Playwright chromium-headless-shell revision');
}

/**
 * Reads `packages["node_modules/supabase"].version` from `package-lock.json`.
 *
 * @param {string} packageLockContent
 * @returns {string}
 */
export function readSupabaseCliVersion(packageLockContent) {
	/** @type {{ packages?: Record<string, { version?: unknown } | undefined> }} */
	const parsed = JSON.parse(packageLockContent);
	const rawVersion = parsed.packages?.['node_modules/supabase']?.version;
	const version = rawVersion == null ? '' : String(rawVersion).trim();
	if (!version) {
		throw new Error(
			'Unable to find packages["node_modules/supabase"].version in package-lock.json'
		);
	}
	return assertSafeKeySegment(version, 'Supabase CLI version');
}

/**
 * Normalizes a comma-separated container exclusion list into sorted unique names.
 *
 * @param {string} excludedContainers
 * @returns {string}
 */
export function normalizeExcludedContainers(excludedContainers) {
	const items = String(excludedContainers)
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	if (items.length === 0) {
		throw new Error('SUPABASE_EXCLUDED_CONTAINERS must not be empty');
	}
	return [...new Set(items)].sort().join(',');
}

/**
 * Normalizes Playwright apt packages into a deduplicated sorted list.
 *
 * @param {readonly string[]} packages
 * @returns {string[]}
 */
export function normalizePlaywrightPackages(packages) {
	const normalized = [...new Set(packages.map((pkg) => String(pkg).trim()).filter(Boolean))].sort();
	if (normalized.length === 0) {
		throw new Error('Playwright apt package list must not be empty');
	}
	return normalized;
}

/**
 * @typedef {object} ScopedCacheKeyResult
 * @property {string} key
 * @property {string[]} restoreKeys
 */

/**
 * Computes the scoped `playwright-cache` key and `restore-keys` prefixes.
 *
 * @param {{
 *   runnerOs?: string;
 *   ubuntuVersionId: string;
 *   browserRevision: string;
 *   packages?: readonly string[];
 * }} options
 * @returns {ScopedCacheKeyResult & { ubuntuVersionId: string; browserRevision: string; packagesHash: string }}
 */
export function computePlaywrightCacheKey({
	runnerOs = 'Linux',
	ubuntuVersionId,
	browserRevision,
	packages = PLAYWRIGHT_APT_PACKAGES
}) {
	const safeRunnerOs = assertSafeKeySegment(runnerOs, 'runner OS');
	const safeUbuntuVersion = assertSafeKeySegment(ubuntuVersionId, 'Ubuntu VERSION_ID');
	const safeRevision = assertSafeKeySegment(browserRevision, 'Playwright browser revision');
	const sortedPackages = normalizePlaywrightPackages(packages);
	const packagesHash = sha256Prefix(
		JSON.stringify({
			ubuntuVersionId: safeUbuntuVersion,
			packages: sortedPackages
		})
	);

	const osPrefix = `${safeRunnerOs}-playwright-${PLAYWRIGHT_CACHE_SCHEMA_VERSION}-ubuntu-${safeUbuntuVersion}-`;
	const revisionPrefix = `${osPrefix}rev-${safeRevision}-`;

	return {
		key: `${revisionPrefix}${packagesHash}`,
		restoreKeys: [revisionPrefix, osPrefix],
		ubuntuVersionId: safeUbuntuVersion,
		browserRevision: safeRevision,
		packagesHash
	};
}

/**
 * Computes the scoped `supabase-images-cache` key and versioned `restore-keys` prefixes.
 *
 * @param {{
 *   runnerOs?: string;
 *   supabaseCliVersion: string;
 *   configToml: string;
 *   excludedContainers?: string;
 * }} options
 * @returns {ScopedCacheKeyResult & { supabaseCliVersion: string; configHash: string }}
 */
export function computeSupabaseCacheKey({
	runnerOs = 'Linux',
	supabaseCliVersion,
	configToml,
	excludedContainers = SUPABASE_EXCLUDED_CONTAINERS
}) {
	const safeRunnerOs = assertSafeKeySegment(runnerOs, 'runner OS');
	const safeCliVersion = assertSafeKeySegment(supabaseCliVersion, 'Supabase CLI version');
	const normalizedConfig = String(configToml).replace(/\r\n/g, '\n');
	if (!normalizedConfig.trim()) {
		throw new Error('supabase/config.toml content must not be empty');
	}
	const normalizedExclusions = normalizeExcludedContainers(excludedContainers);
	const configHash = sha256Prefix(
		JSON.stringify({
			configToml: normalizedConfig,
			excludedContainers: normalizedExclusions
		})
	);

	const schemaPrefix = `${safeRunnerOs}-supabase-images-${SUPABASE_CACHE_SCHEMA_VERSION}-`;
	const cliPrefix = `${schemaPrefix}cli-${safeCliVersion}-`;

	return {
		key: `${cliPrefix}${configHash}`,
		restoreKeys: [cliPrefix, schemaPrefix],
		supabaseCliVersion: safeCliVersion,
		configHash
	};
}

/**
 * @typedef {object} ComputeCiTestCacheKeysOptions
 * @property {string} [repoRoot]
 * @property {string} [runnerOs]
 * @property {string} [osReleasePath]
 * @property {string} [osReleaseContent]
 * @property {string} [browsersJsonContent]
 * @property {string} [packageLockContent]
 * @property {string} [supabaseConfigContent]
 * @property {readonly string[]} [playwrightPackages]
 * @property {string} [supabaseExcludedContainers]
 */

/**
 * Computes both Playwright and Supabase scoped cache keys from repository and host inputs.
 *
 * @param {ComputeCiTestCacheKeysOptions} [options]
 */
export function computeCiTestCacheKeys(options = {}) {
	const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT;
	const runnerOs = options.runnerOs ?? process.env.RUNNER_OS ?? 'Linux';
	const osReleaseContent =
		options.osReleaseContent ??
		fs.readFileSync(options.osReleasePath ?? DEFAULT_OS_RELEASE_PATH, 'utf8');
	const browsersJsonContent =
		options.browsersJsonContent ??
		fs.readFileSync(path.join(repoRoot, 'node_modules/playwright-core/browsers.json'), 'utf8');
	const packageLockContent =
		options.packageLockContent ?? fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8');
	const supabaseConfigContent =
		options.supabaseConfigContent ??
		fs.readFileSync(path.join(repoRoot, 'supabase/config.toml'), 'utf8');

	const ubuntuVersionId = parseUbuntuVersionId(osReleaseContent);
	const browserRevision = readChromiumHeadlessShellRevision(browsersJsonContent);
	const supabaseCliVersion = readSupabaseCliVersion(packageLockContent);

	const playwright = computePlaywrightCacheKey({
		runnerOs,
		ubuntuVersionId,
		browserRevision,
		packages: options.playwrightPackages ?? PLAYWRIGHT_APT_PACKAGES
	});
	const supabase = computeSupabaseCacheKey({
		runnerOs,
		supabaseCliVersion,
		configToml: supabaseConfigContent,
		excludedContainers: options.supabaseExcludedContainers ?? SUPABASE_EXCLUDED_CONTAINERS
	});

	return {
		playwright,
		supabase
	};
}

/**
 * Formats computed cache keys for GitHub Actions `$GITHUB_OUTPUT`.
 *
 * @param {ReturnType<typeof computeCiTestCacheKeys>} keys
 * @returns {string}
 */
export function formatGithubOutput(keys) {
	const delimiter = 'EOF_CI_TEST_CACHE_KEYS';
	const playwrightRestoreBlock = keys.playwright.restoreKeys.join('\n');
	const supabaseRestoreBlock = keys.supabase.restoreKeys.join('\n');

	if (playwrightRestoreBlock.includes(delimiter) || supabaseRestoreBlock.includes(delimiter)) {
		throw new Error('Unexpected delimiter collision while formatting GITHUB_OUTPUT');
	}

	return [
		`playwright_key=${keys.playwright.key}`,
		`playwright_revision=${keys.playwright.browserRevision}`,
		`playwright_restore_keys<<${delimiter}`,
		playwrightRestoreBlock,
		delimiter,
		`supabase_key=${keys.supabase.key}`,
		`supabase_restore_keys<<${delimiter}`,
		supabaseRestoreBlock,
		delimiter,
		''
	].join('\n');
}

/**
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function runCli(argv = process.argv.slice(2), env = process.env) {
	if (argv.includes('--print-playwright-packages')) {
		process.stdout.write(`${PLAYWRIGHT_APT_PACKAGES.join('\n')}\n`);
		return;
	}

	const keys = computeCiTestCacheKeys({
		runnerOs: env.RUNNER_OS || 'Linux'
	});

	if (argv.includes('--github-output')) {
		const outputPath = env.GITHUB_OUTPUT;
		if (!outputPath) {
			throw new Error('--github-output requires the GITHUB_OUTPUT environment variable');
		}
		fs.appendFileSync(outputPath, formatGithubOutput(keys), 'utf8');
		console.log(`playwright_key=${keys.playwright.key}`);
		console.log(`supabase_key=${keys.supabase.key}`);
		return;
	}

	process.stdout.write(`${JSON.stringify(keys, null, 2)}\n`);
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	runCli(process.argv.slice(2), process.env);
}
