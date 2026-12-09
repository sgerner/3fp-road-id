import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
	classifyTestSuiteSource,
	discoverStripeWebhookSuites,
	partitionTestSuites
} from '../../../scripts/run-test-tier.mjs';
import { isCiEnvironment } from '../../../scripts/test-db.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../..');
const WEBHOOK_SERVER_SCRIPT = path.join(ROOT_DIR, 'scripts/with-webhook-test-server.mjs');

const EXPECTED_STRIPE_WEBHOOK_SUITES = [
	'src/lib/server/groupAccountingWebhook.test.js',
	'src/lib/server/groupSiteDomains.test.js',
	'src/lib/server/memberships.test.js',
	'src/lib/server/merch.test.js',
	'src/lib/server/merchCheckoutAndOrders.test.js',
	'src/lib/server/merchConnect3dsAndWebhook.test.js'
];

const URL_ENV_KEY = ['ACCOUNTING', 'TEST', 'WEBHOOK', 'URL'].join('_');
const SECRET_ENV_KEY = ['ACCOUNTING', 'TEST', 'WEBHOOK', 'SECRET'].join('_');
const CONNECT_SECRET_ENV_KEY = ['ACCOUNTING', 'TEST', 'CONNECT', 'WEBHOOK', 'SECRET'].join('_');

/**
 * Builds a clean child environment without webhook or CI variables unless explicitly supplied.
 *
 * @param {Record<string, string>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
function buildCleanWebhookEnv(overrides = {}) {
	/** @type {NodeJS.ProcessEnv} */
	const nextEnv = { ...process.env };
	delete nextEnv.NODE_TEST_CONTEXT;
	delete nextEnv.CI;
	delete nextEnv[URL_ENV_KEY];
	delete nextEnv[SECRET_ENV_KEY];
	delete nextEnv[CONNECT_SECRET_ENV_KEY];
	delete nextEnv.STRIPE_WEBHOOK_SECRET;
	delete nextEnv.STRIPE_CONNECT_WEBHOOK_SECRET;
	delete nextEnv.STRIPE_SECRET_KEY;
	delete nextEnv.SUPABASE_SERVICE_ROLE_KEY;
	return { ...nextEnv, ...overrides };
}

test('discoverStripeWebhookSuites returns all six /api/stripe/webhook suites in deterministic order', () => {
	const discovered = discoverStripeWebhookSuites(ROOT_DIR);
	assert.deepEqual(discovered, EXPECTED_STRIPE_WEBHOOK_SUITES);

	const mergedDefault = [
		...new Set([...partitionTestSuites(ROOT_DIR).webhook, ...discoverStripeWebhookSuites(ROOT_DIR)])
	];
	assert.deepEqual(mergedDefault, EXPECTED_STRIPE_WEBHOOK_SUITES);
});

test('classifyTestSuiteSource classifies ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET as webhook and rejects Playwright mix', () => {
	const envObj = 'process.env';
	const pwPkg = 'playwright';

	assert.equal(
		classifyTestSuiteSource(
			`const connectKey = ${envObj}.${CONNECT_SECRET_ENV_KEY};\n`,
			'src/lib/server/sampleConnectWebhook.test.js'
		),
		'webhook'
	);

	assert.throws(
		() =>
			classifyTestSuiteSource(
				`import { chromium } from '${pwPkg}';\nconst k = ${envObj}['${CONNECT_SECRET_ENV_KEY}'];\n`,
				'src/lib/server/mixedConnectBrowser.test.js'
			),
		/Mixed runtime dependencies/
	);
});

test('isCiEnvironment matches truthy CI flags and ignores unset, false, or 0 values', () => {
	assert.equal(isCiEnvironment({}), false);
	assert.equal(isCiEnvironment({ CI: '' }), false);
	assert.equal(isCiEnvironment({ CI: '   ' }), false);
	assert.equal(isCiEnvironment({ CI: 'false' }), false);
	assert.equal(isCiEnvironment({ CI: 'FALSE' }), false);
	assert.equal(isCiEnvironment({ CI: '0' }), false);
	assert.equal(isCiEnvironment({ CI: 'true' }), true);
	assert.equal(isCiEnvironment({ CI: '1' }), true);
	assert.equal(isCiEnvironment({ CI: 'github_actions' }), true);
});

test('with-webhook-test-server.mjs configures ws: false, isolates baseEnv, and serves distinct platform and Connect secrets even when caller secrets collide', () => {
	const wrapperSource = fs.readFileSync(WEBHOOK_SERVER_SCRIPT, 'utf8');
	assert.match(
		wrapperSource,
		/createServer\(\{[\s\S]*?server:\s*\{[\s\S]*?ws:\s*false[\s\S]*?\}/,
		'Expected scripts/with-webhook-test-server.mjs to set server.ws: false in createServer'
	);
	assert.match(wrapperSource, /discoverStripeWebhookSuites\(\)/);

	const probeScript = [
		"import assert from 'node:assert/strict';",
		"import Stripe from 'stripe';",
		`const url = process.env[${JSON.stringify(URL_ENV_KEY)}] || '';`,
		`const mainSecret = process.env[${JSON.stringify(SECRET_ENV_KEY)}] || '';`,
		`const connectSecret = process.env[${JSON.stringify(CONNECT_SECRET_ENV_KEY)}] || '';`,
		'assert.ok(url && mainSecret && connectSecret);',
		'assert.notEqual(mainSecret, connectSecret);',
		"assert.equal(process.env.STRIPE_SECRET_KEY, undefined, 'child env must not leak stub STRIPE_SECRET_KEY');",
		"assert.equal(process.env.SUPABASE_SERVICE_ROLE_KEY, undefined, 'child env must not leak stub SUPABASE_SERVICE_ROLE_KEY');",
		"const ignoredPayload = JSON.stringify({ id: 'evt_probe_1', object: 'event', type: 'ping' });",
		'for (const candidate of [mainSecret, connectSecret]) {',
		'  const sig = Stripe.webhooks.generateTestHeaderString({ payload: ignoredPayload, secret: candidate });',
		"  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body: ignoredPayload });",
		'  assert.equal(res.status, 200);',
		'  const body = await res.json();',
		'  assert.deepEqual(body, { received: true, ignored: true });',
		'}',
		"const badSig = Stripe.webhooks.generateTestHeaderString({ payload: ignoredPayload, secret: 'whsec_unregistered_probe' });",
		"const badRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': badSig }, body: ignoredPayload });",
		'assert.equal(badRes.status, 400);'
	].join('\n');

	const defaultRun = spawnSync(
		process.execPath,
		[WEBHOOK_SERVER_SCRIPT, process.execPath, '--input-type=module', '-e', probeScript],
		{
			cwd: ROOT_DIR,
			env: buildCleanWebhookEnv(),
			encoding: 'utf8'
		}
	);
	assert.equal(defaultRun.status, 0, defaultRun.stderr || defaultRun.stdout);

	const collidingRun = spawnSync(
		process.execPath,
		[WEBHOOK_SERVER_SCRIPT, process.execPath, '--input-type=module', '-e', probeScript],
		{
			cwd: ROOT_DIR,
			env: buildCleanWebhookEnv({
				STRIPE_WEBHOOK_SECRET: 'whsec_colliding_caller_value_for_fallback_test',
				STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_colliding_caller_value_for_fallback_test'
			}),
			encoding: 'utf8'
		}
	);
	assert.equal(collidingRun.status, 0, collidingRun.stderr || collidingRun.stdout);
});

test('live webhook suites skip cleanly only when CI and all three ACCOUNTING_TEST_* vars are unset, and fail closed otherwise', () => {
	const accountingSuite = path.join(ROOT_DIR, 'src/lib/server/groupAccountingWebhook.test.js');
	const domainSuite = path.join(ROOT_DIR, 'src/lib/server/groupSiteDomains.test.js');
	const domainPattern =
		'POST /api/stripe/webhook returns 500 instead of 200 when a group_site_domain_order PaymentIntent webhook hits a database error';

	/**
	 * @param {Record<string, string>} overrides
	 */
	const runAccounting = (overrides) =>
		spawnSync(process.execPath, ['--test', accountingSuite], {
			cwd: ROOT_DIR,
			env: buildCleanWebhookEnv(overrides),
			encoding: 'utf8'
		});

	/**
	 * @param {Record<string, string>} overrides
	 */
	const runDomainWebhookTest = (overrides) =>
		spawnSync(process.execPath, ['--test', `--test-name-pattern=${domainPattern}`, domainSuite], {
			cwd: ROOT_DIR,
			env: buildCleanWebhookEnv(overrides),
			encoding: 'utf8'
		});

	const localSkipAccounting = runAccounting({});
	assert.equal(localSkipAccounting.status, 0, localSkipAccounting.stderr);

	const localSkipDomain = runDomainWebhookTest({});
	assert.equal(localSkipDomain.status, 0, localSkipDomain.stderr);

	const ciMissingAccounting = runAccounting({ CI: 'true' });
	assert.notEqual(
		ciMissingAccounting.status,
		0,
		'groupAccountingWebhook.test.js must fail closed under CI=true when vars are missing'
	);

	const ciMissingDomain = runDomainWebhookTest({ CI: 'true' });
	assert.notEqual(
		ciMissingDomain.status,
		0,
		'groupSiteDomains.test.js webhook probe must fail closed under CI=true when vars are missing'
	);

	const partialAccounting = runAccounting({
		[URL_ENV_KEY]: 'http://127.0.0.1:54321/api/stripe/webhook',
		[SECRET_ENV_KEY]: 'whsec_platform_only'
	});
	assert.notEqual(
		partialAccounting.status,
		0,
		'groupAccountingWebhook.test.js must fail closed locally when ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET is missing'
	);

	const identicalDomain = runDomainWebhookTest({
		[URL_ENV_KEY]: 'http://127.0.0.1:54321/api/stripe/webhook',
		[SECRET_ENV_KEY]: 'whsec_identical',
		[CONNECT_SECRET_ENV_KEY]: 'whsec_identical'
	});
	assert.notEqual(
		identicalDomain.status,
		0,
		'groupSiteDomains.test.js webhook probe must fail closed when platform and Connect secrets are identical'
	);
});

test('docs/development/checks.md documents npm run test:stripe-webhook across all six suites and both secrets', () => {
	const checksLines = fs
		.readFileSync(path.join(ROOT_DIR, 'docs/development/checks.md'), 'utf8')
		.split(/\r?\n/);
	const line16 = checksLines.find((line) => line.includes('`npm run test:stripe-webhook`')) ?? '';

	assert.match(line16, /`npm run test:stripe-webhook`/);
	assert.match(line16, /`STRIPE_WEBHOOK_SECRET`/);
	assert.match(line16, /`STRIPE_CONNECT_WEBHOOK_SECRET`/);
	assert.match(line16, /`ACCOUNTING_TEST_WEBHOOK_SECRET`/);
	assert.match(line16, /`ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET`/);

	for (const suitePath of EXPECTED_STRIPE_WEBHOOK_SUITES) {
		const suiteFile = path.basename(suitePath);
		assert.ok(
			line16.includes(`\`${suiteFile}\``),
			`Expected docs/development/checks.md to document ${suiteFile}`
		);
	}
});
