import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_MIGRATION_VERSION = '20261202173000';
const TARGET_MIGRATION_FILENAME = `${TARGET_MIGRATION_VERSION}_harden_merch_checkout_and_reconciliation.sql`;
const RETIRED_MIGRATION_FILENAMES = [
	'20261201190000_harden_merch_checkout_and_reconciliation.sql',
	'20261202083000_harden_merch_checkout_and_reconciliation.sql',
	'20261202160000_harden_merch_checkout_and_reconciliation.sql'
];
const MIN_SECRET_LENGTH = 16;
const RECOMMENDED_SECRET_LENGTH = 32;

const REQUIRED_ORDER_COLUMNS = [
	'checkout_attempt_key',
	'checkout_state',
	'quote_version',
	'quote_expires_at',
	'email_customer_sent_at'
];

const REQUIRED_RPCS = [
	'admit_merch_checkout_attempt',
	'bind_merch_order_payment_reference',
	'stage_merch_order_reprice',
	'commit_merch_order_reprice',
	'claim_merch_order_side_effect'
];

/**
 * Redacts a secret into a non-reversible 12-hex-char domain-separated SHA-256 prefix.
 * Never returns or logs raw secret characters.
 *
 * @param {string} rawSecret
 * @returns {string | null}
 */
export function fingerprintSecret(rawSecret) {
	const trimmed = typeof rawSecret === 'string' ? rawSecret.trim() : '';
	if (!trimmed) return null;
	return createHash('sha256')
		.update(`3fp-merch-rollout-fingerprint:v1:${trimmed}`)
		.digest('hex')
		.slice(0, 12);
}

/**
 * Parses a `.env` file (`KEY=VALUE` / `export KEY="VALUE"`) without mutating `process.env`.
 *
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvFileContent(content) {
	/** @type {Record<string, string>} */
	const parsed = {};
	const lines = String(content || '').split(/\r?\n/);
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
		const eqIndex = withoutExport.indexOf('=');
		if (eqIndex <= 0) continue;
		const key = withoutExport.slice(0, eqIndex).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		let value = withoutExport.slice(eqIndex + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1);
		} else {
			const commentIdx = value.indexOf(' #');
			if (commentIdx >= 0) {
				value = value.slice(0, commentIdx).trim();
			}
		}
		parsed[key] = value;
	}
	return parsed;
}

/**
 * Inspects local migration files to verify that `20261202173000` is present, monotonic,
 * and replaces retired earlier timestamps (`20261201190000`, `20261202083000`, `20261202160000`).
 *
 * @param {string} repoRoot
 */
export function inspectMerchMigrationFiles(repoRoot = path.resolve('.')) {
	const migrationsDir = path.join(repoRoot, 'supabase', 'migrations');
	/** @type {string[]} */
	const errors = [];
	if (!fs.existsSync(migrationsDir)) {
		return {
			ok: false,
			targetFile: TARGET_MIGRATION_FILENAME,
			targetPresent: false,
			retiredAbsent: true,
			latestVersion: null,
			errors: [`Missing migrations directory: ${migrationsDir}`]
		};
	}

	const sqlFiles = fs
		.readdirSync(migrationsDir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
		.map((entry) => entry.name)
		.sort();

	const targetPresent = sqlFiles.includes(TARGET_MIGRATION_FILENAME);
	const presentRetiredFiles = RETIRED_MIGRATION_FILENAMES.filter((name) => sqlFiles.includes(name));
	const retiredAbsent = presentRetiredFiles.length === 0;

	if (!targetPresent) {
		errors.push(
			`Missing required migration file supabase/migrations/${TARGET_MIGRATION_FILENAME}.`
		);
	}
	for (const retiredName of presentRetiredFiles) {
		errors.push(
			`Retired out-of-order migration file supabase/migrations/${retiredName} is still present.`
		);
	}

	/** @type {string | null} */
	let previousVersion = null;
	for (const filename of sqlFiles) {
		const match = /^(\d{14})_[a-z0-9_]+\.sql$/.exec(filename);
		if (!match) {
			errors.push(`Invalid migration filename format: ${filename}`);
			continue;
		}
		const version = match[1];
		if (previousVersion !== null && version <= previousVersion) {
			errors.push(`Non-monotonic migration version order at ${filename} after ${previousVersion}.`);
		}
		previousVersion = version;
	}

	return {
		ok: errors.length === 0,
		targetFile: TARGET_MIGRATION_FILENAME,
		targetPresent,
		retiredAbsent,
		latestVersion: previousVersion,
		errors
	};
}

/**
 * Evaluates runtime secret readiness without exposing secret values.
 *
 * @param {Record<string, string | undefined>} envMap
 */
export function evaluateMerchSecretReadiness(envMap) {
	const merchSecret = String(envMap.MERCH_GUEST_TOKEN_SECRET || '').trim();
	const connectStateSecret = String(envMap.STRIPE_CONNECT_STATE_SECRET || '').trim();
	const stripeSecretKey = String(envMap.STRIPE_SECRET_KEY || '').trim();
	const stripeWebhookSecret = String(envMap.STRIPE_WEBHOOK_SECRET || '').trim();
	const stripeConnectWebhookSecret = String(envMap.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim();
	const publicUrlBase = String(envMap.PUBLIC_URL_BASE || '').trim();

	const activeGuestSecret = merchSecret || connectStateSecret;
	/** @type {'MERCH_GUEST_TOKEN_SECRET' | 'STRIPE_CONNECT_STATE_SECRET' | null} */
	const activeGuestSecretSource = merchSecret
		? 'MERCH_GUEST_TOKEN_SECRET'
		: connectStateSecret
			? 'STRIPE_CONNECT_STATE_SECRET'
			: null;

	/** @type {string[]} */
	const errors = [];
	/** @type {string[]} */
	const warnings = [];

	if (!activeGuestSecret) {
		errors.push(
			'Neither MERCH_GUEST_TOKEN_SECRET nor STRIPE_CONNECT_STATE_SECRET is configured in the runtime environment.'
		);
	} else if (activeGuestSecret.length < MIN_SECRET_LENGTH) {
		errors.push(
			`${activeGuestSecretSource} is shorter than the ${MIN_SECRET_LENGTH}-character minimum.`
		);
	} else {
		if (!merchSecret) {
			warnings.push(
				'Using STRIPE_CONNECT_STATE_SECRET fallback for merch guest tokens; provisioning a dedicated MERCH_GUEST_TOKEN_SECRET (>= 32 bytes) is recommended.'
			);
		}
		if (activeGuestSecret.length < RECOMMENDED_SECRET_LENGTH) {
			warnings.push(
				`${activeGuestSecretSource} has fewer than ${RECOMMENDED_SECRET_LENGTH} characters; >= 32 random bytes (openssl rand -base64 32) is recommended.`
			);
		}
	}

	if (!stripeSecretKey) {
		errors.push('STRIPE_SECRET_KEY is not configured in the runtime environment.');
	}

	if (!stripeWebhookSecret && !stripeConnectWebhookSecret) {
		errors.push(
			'Neither STRIPE_WEBHOOK_SECRET nor STRIPE_CONNECT_WEBHOOK_SECRET is configured in the runtime environment.'
		);
	} else if (!stripeConnectWebhookSecret) {
		warnings.push(
			'STRIPE_CONNECT_WEBHOOK_SECRET is not set separately; ensure STRIPE_WEBHOOK_SECRET matches the Stripe Connect webhook endpoint signing secret.'
		);
	}

	return {
		ok: errors.length === 0,
		guestSigningSecret: {
			configured: Boolean(activeGuestSecret),
			source: activeGuestSecretSource,
			dedicatedSecretConfigured: Boolean(merchSecret),
			fallbackSecretConfigured: Boolean(connectStateSecret),
			meetsMinimumLength: activeGuestSecret.length >= MIN_SECRET_LENGTH,
			meetsRecommendedLength: activeGuestSecret.length >= RECOMMENDED_SECRET_LENGTH,
			fingerprint: fingerprintSecret(activeGuestSecret)
		},
		stripe: {
			secretKeyConfigured: Boolean(stripeSecretKey),
			secretKeyFingerprint: fingerprintSecret(stripeSecretKey),
			webhookSecretConfigured: Boolean(stripeWebhookSecret),
			connectWebhookSecretConfigured: Boolean(stripeConnectWebhookSecret)
		},
		publicUrlBaseConfigured: Boolean(publicUrlBase),
		errors,
		warnings
	};
}

const DB_INSPECTION_SQL = `
with target_rpcs as (
	select unnest(array[
		'admit_merch_checkout_attempt',
		'bind_merch_order_payment_reference',
		'stage_merch_order_reprice',
		'commit_merch_order_reprice',
		'claim_merch_order_side_effect'
	]) as proname
),
rpc_status as (
	select
		t.proname,
		p.oid is not null as exists,
		coalesce(p.prosecdef, false) as security_definer,
		case
			when p.oid is null then false
			else has_function_privilege('service_role', p.oid, 'EXECUTE')
		end as service_role_can_execute,
		case
			when p.oid is null then false
			else (
				has_function_privilege('anon', p.oid, 'EXECUTE')
				or has_function_privilege('authenticated', p.oid, 'EXECUTE')
				or exists (
					select 1
					from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
					where acl.privilege_type = 'EXECUTE'
						and acl.grantee = 0
				)
			)
		end as public_or_client_can_execute
	from target_rpcs t
	left join pg_proc p
		on p.proname = t.proname
		and p.pronamespace = 'public'::regnamespace
)
select jsonb_build_object(
	'migration_table_exists', to_regclass('supabase_migrations.schema_migrations') is not null,
	'guest_tokens_table_exists', to_regclass('public.merch_guest_order_tokens') is not null,
	'guest_tokens_rls_enabled', coalesce(
		(
			select c.relrowsecurity
			from pg_class c
			where c.oid = to_regclass('public.merch_guest_order_tokens')
		),
		false
	),
	'orders_columns', coalesce(
		(
			select jsonb_agg(a.attname order by a.attname)
			from pg_attribute a
			where a.attrelid = to_regclass('public.merch_orders')
				and a.attnum > 0
				and not a.attisdropped
				and a.attname = any(array[
					'checkout_attempt_key',
					'checkout_state',
					'quote_version',
					'quote_expires_at',
					'email_customer_sent_at'
				])
		),
		'[]'::jsonb
	),
	'rpcs', (
		select jsonb_object_agg(
			r.proname,
			jsonb_build_object(
				'exists', r.exists,
				'security_definer', r.security_definer,
				'service_role_can_execute', r.service_role_can_execute,
				'public_or_client_can_execute', r.public_or_client_can_execute
			)
		)
		from rpc_status r
	)
)::text;
`;

/**
 * Verifies live Postgres schema & RPC ACL invariants via `psql`.
 *
 * @param {string} dbUrl
 */
export function inspectMerchDatabaseReadiness(dbUrl) {
	/** @type {string[]} */
	const errors = [];
	if (!dbUrl || !String(dbUrl).trim()) {
		return {
			checked: false,
			ok: false,
			details: null,
			errors: ['Database URL is empty.']
		};
	}

	let rawOutput = '';
	try {
		rawOutput = execFileSync(
			'psql',
			[dbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', DB_INSPECTION_SQL],
			{
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe']
			}
		).trim();
	} catch (error) {
		const stderr =
			error && typeof error === 'object' && 'stderr' in error
				? String(/** @type {any} */ (error).stderr || '').trim()
				: '';
		return {
			checked: true,
			ok: false,
			details: null,
			errors: [`Failed to query database readiness via psql${stderr ? `: ${stderr}` : '.'}`]
		};
	}

	/** @type {any} */
	let details = null;
	try {
		details = JSON.parse(rawOutput);
	} catch {
		return {
			checked: true,
			ok: false,
			details: null,
			errors: ['Unable to parse database readiness JSON payload from psql.']
		};
	}

	if (details.migration_table_exists) {
		try {
			const recordedOut = execFileSync(
				'psql',
				[
					dbUrl,
					'-X',
					'-v',
					'ON_ERROR_STOP=1',
					'-t',
					'-A',
					'-c',
					`select exists (select 1 from supabase_migrations.schema_migrations where version = '${TARGET_MIGRATION_VERSION}');`
				],
				{
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe']
				}
			).trim();
			details.migration_recorded = recordedOut === 't';
		} catch {
			details.migration_recorded = false;
		}
		if (details.migration_recorded !== true) {
			errors.push(
				`Migration ${TARGET_MIGRATION_VERSION} is not recorded in supabase_migrations.schema_migrations.`
			);
		}
	} else {
		details.migration_recorded = null;
	}
	if (!details.guest_tokens_table_exists) {
		errors.push('Missing table public.merch_guest_order_tokens.');
	} else if (!details.guest_tokens_rls_enabled) {
		errors.push('Row-level security is not enabled on public.merch_guest_order_tokens.');
	}

	const presentColumns = Array.isArray(details.orders_columns) ? details.orders_columns : [];
	for (const col of REQUIRED_ORDER_COLUMNS) {
		if (!presentColumns.includes(col)) {
			errors.push(`Missing column public.merch_orders.${col}.`);
		}
	}

	for (const rpcName of REQUIRED_RPCS) {
		const rpc = details.rpcs?.[rpcName];
		if (!rpc?.exists) {
			errors.push(`Missing function public.${rpcName}.`);
			continue;
		}
		if (!rpc.security_definer) {
			errors.push(`Function public.${rpcName} must be SECURITY DEFINER.`);
		}
		if (!rpc.service_role_can_execute) {
			errors.push(`service_role lacks EXECUTE privilege on public.${rpcName}.`);
		}
		if (rpc.public_or_client_can_execute) {
			errors.push(
				`PUBLIC, anon, or authenticated still holds EXECUTE privilege on public.${rpcName}.`
			);
		}
	}

	return {
		checked: true,
		ok: errors.length === 0,
		details,
		errors
	};
}

/**
 * Runs the full merch rollout readiness check from options or CLI arguments.
 *
 * @param {{
 *   repoRoot?: string;
 *   envFiles?: string[];
 *   envFileOnly?: boolean;
 *   baseEnv?: Record<string, string | undefined>;
 *   dbUrl?: string;
 * }} [options]
 */
export function runMerchRolloutReadinessCheck(options = {}) {
	const repoRoot = options.repoRoot || path.resolve('.');
	const envFiles = Array.isArray(options.envFiles) ? options.envFiles : [];
	const baseEnv = options.envFileOnly ? {} : options.baseEnv || process.env;

	/** @type {Record<string, string | undefined>} */
	const mergedEnv = {};
	/** @type {string[]} */
	const envFileErrors = [];

	for (const envFile of envFiles) {
		const resolvedPath = path.resolve(repoRoot, envFile);
		if (!fs.existsSync(resolvedPath)) {
			envFileErrors.push(`Environment file not found: ${resolvedPath}`);
			continue;
		}
		const content = fs.readFileSync(resolvedPath, 'utf8');
		Object.assign(mergedEnv, parseEnvFileContent(content));
	}

	for (const [key, value] of Object.entries(baseEnv)) {
		if (value !== undefined && value !== '') {
			mergedEnv[key] = value;
		} else if (!(key in mergedEnv)) {
			mergedEnv[key] = value;
		}
	}

	const migrations = inspectMerchMigrationFiles(repoRoot);
	const secrets = evaluateMerchSecretReadiness(mergedEnv);
	const database = options.dbUrl
		? inspectMerchDatabaseReadiness(options.dbUrl)
		: { checked: false, ok: true, details: null, errors: /** @type {string[]} */ ([]) };

	const errors = [...envFileErrors, ...migrations.errors, ...secrets.errors, ...database.errors];

	return {
		ok: errors.length === 0,
		targetMigration: TARGET_MIGRATION_FILENAME,
		migrations,
		secrets,
		database,
		warnings: secrets.warnings,
		errors
	};
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
	/** @type {string[]} */
	const envFiles = [];
	let envFileOnly = false;
	let checkDb = false;
	let dbUrl = '';
	let jsonOutput = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--env-file' && argv[i + 1]) {
			envFiles.push(argv[i + 1]);
			i += 1;
		} else if (arg.startsWith('--env-file=')) {
			envFiles.push(arg.slice('--env-file='.length));
		} else if (arg === '--env-file-only') {
			envFileOnly = true;
		} else if (arg === '--check-db') {
			checkDb = true;
		} else if (arg === '--db-url' && argv[i + 1]) {
			dbUrl = argv[i + 1];
			checkDb = true;
			i += 1;
		} else if (arg.startsWith('--db-url=')) {
			dbUrl = arg.slice('--db-url='.length);
			checkDb = true;
		} else if (arg === '--json') {
			jsonOutput = true;
		}
	}

	if (checkDb && !dbUrl) {
		dbUrl =
			process.env.SUPABASE_DB_URL ||
			process.env.DATABASE_URL ||
			'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
	}

	return { envFiles, envFileOnly, dbUrl, jsonOutput };
}

const isDirectExecution =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
	const cli = parseCliArgs(process.argv.slice(2));
	const report = runMerchRolloutReadinessCheck({
		envFiles: cli.envFiles,
		envFileOnly: cli.envFileOnly,
		dbUrl: cli.dbUrl
	});

	if (cli.jsonOutput) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`Merch rollout readiness check (${report.ok ? 'READY' : 'BLOCKED'})`);
		console.log(
			`- Migration file (${report.targetMigration}): ${report.migrations.ok ? 'OK' : 'FAILED'}`
		);
		console.log(
			`- Guest signing secret: ${
				report.secrets.guestSigningSecret.configured
					? `OK (source=${report.secrets.guestSigningSecret.source}, sha256=${report.secrets.guestSigningSecret.fingerprint})`
					: 'MISSING'
			}`
		);
		console.log(
			`- Stripe runtime secrets: secretKey=${report.secrets.stripe.secretKeyConfigured}, webhook=${report.secrets.stripe.webhookSecretConfigured}, connectWebhook=${report.secrets.stripe.connectWebhookSecretConfigured}`
		);
		if (report.database.checked) {
			console.log(`- Database schema & RPC ACLs: ${report.database.ok ? 'OK' : 'FAILED'}`);
		}
		for (const warning of report.warnings) {
			console.warn(`  ! Warning: ${warning}`);
		}
		for (const err of report.errors) {
			console.error(`  x Error: ${err}`);
		}
	}

	if (!report.ok) {
		process.exit(1);
	}
}
