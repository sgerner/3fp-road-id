import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { hkdfSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	computeMembershipHandoffKeyFingerprint,
	HANDOFF_DOMAIN_CONTEXT,
	inspectMembershipHandoffKeyConfig,
	sanitizeAndSealMembershipReturnPath
} from '../src/lib/server/membershipHandoffCrypto.js';

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;

const entrypoint = resolve('build/index.js');
if (!existsSync(entrypoint)) {
	throw new Error(
		'Missing build/index.js. Run "DEPLOY_TARGET=node npm run build" before "npm run test:node-server".'
	);
}

/**
 * Starts a child `node build/index.js` production server and returns helpers to inspect and stop it.
 *
 * @param {{
 *   extraEnv?: Record<string, string | undefined>;
 *   preloadModuleUrl?: string;
 * }} [options]
 */
async function startProductionServer({ extraEnv = {}, preloadModuleUrl = '' } = {}) {
	/** @type {NodeJS.ProcessEnv} */
	const serverEnv = {
		...process.env,
		NODE_ENV: 'production',
		HOST: '127.0.0.1',
		PORT: '0',
		ORIGIN: 'https://3fp.org',
		PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co',
		PUBLIC_SUPABASE_ANON_KEY: process.env.PUBLIC_SUPABASE_ANON_KEY || 'ci-placeholder',
		PUBLIC_TURNSTILE_SITE_KEY: process.env.PUBLIC_TURNSTILE_SITE_KEY ?? '',
		PUBLIC_STRIPE_PUBLISHABLE_KEY: process.env.PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '',
		PUBLIC_GOOGLE_MAPS_API_KEY: process.env.PUBLIC_GOOGLE_MAPS_API_KEY ?? '',
		PUBLIC_URL_BASE: process.env.PUBLIC_URL_BASE || 'https://3fp.org',
		...extraEnv
	};
	for (const [key, value] of Object.entries(serverEnv)) {
		if (value === undefined) {
			delete serverEnv[key];
		}
	}
	delete serverEnv.SOCKET_PATH;
	delete serverEnv.LISTEN_PID;
	delete serverEnv.LISTEN_FDS;

	let stdoutLog = '';
	let stderrLog = '';

	function formatLogs() {
		const sections = [];
		if (stdoutLog.trim()) sections.push(`stdout:\n${stdoutLog.trim()}`);
		if (stderrLog.trim()) sections.push(`stderr:\n${stderrLog.trim()}`);
		return sections.length > 0 ? `\n${sections.join('\n')}` : '';
	}

	const nodeArgs = preloadModuleUrl ? ['--import', preloadModuleUrl, entrypoint] : [entrypoint];
	const child = spawn(process.execPath, nodeArgs, {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: serverEnv
	});

	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		stdoutLog += chunk;
	});
	child.stderr.on('data', (chunk) => {
		stderrLog += chunk;
	});

	/** @param {NodeJS.Signals} signal */
	const forwardSignal = (signal) => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill(signal);
		}
	};
	process.on('SIGINT', forwardSignal);
	process.on('SIGTERM', forwardSignal);

	/** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} */
	const exitPromise = new Promise((resolveExit, rejectExit) => {
		child.once('error', rejectExit);
		child.once('exit', (code, signal) => {
			resolveExit({ code, signal });
		});
	});

	/**
	 * @returns {Promise<string>}
	 */
	function waitForListeningUrl() {
		return new Promise((resolveUrl, rejectUrl) => {
			const checkOutput = () => {
				const match = stdoutLog.match(/Listening on (http:\/\/127\.0\.0\.1:(\d+))/);
				if (!match) return;
				const port = Number.parseInt(match[2], 10);
				if (!Number.isInteger(port) || port <= 0) {
					cleanup();
					rejectUrl(
						new Error(`Server reported invalid listening port: ${match[1]}${formatLogs()}`)
					);
					return;
				}
				cleanup();
				resolveUrl(match[1]);
			};

			/** @param {Error} error */
			const onError = (error) => {
				cleanup();
				rejectUrl(
					new Error(`Failed to start node build/index.js: ${error.message}${formatLogs()}`, {
						cause: error
					})
				);
			};

			/**
			 * @param {number | null} code
			 * @param {NodeJS.Signals | null} signal
			 */
			const onExit = (code, signal) => {
				cleanup();
				rejectUrl(
					new Error(
						`node build/index.js exited before listening (code=${code}, signal=${signal}).${formatLogs()}`
					)
				);
			};

			const timer = setTimeout(() => {
				cleanup();
				rejectUrl(
					new Error(
						`Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for node build/index.js to listen.${formatLogs()}`
					)
				);
			}, STARTUP_TIMEOUT_MS);

			const cleanup = () => {
				clearTimeout(timer);
				child.stdout.off('data', checkOutput);
				child.off('error', onError);
				child.off('exit', onExit);
			};

			child.stdout.on('data', checkOutput);
			child.once('error', onError);
			child.once('exit', onExit);
			checkOutput();
		});
	}

	async function stopCleanly() {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
		}

		/** @type {NodeJS.Timeout | undefined} */
		let shutdownTimer;
		const exitResult = await Promise.race([
			exitPromise,
			new Promise((_, rejectTimeout) => {
				shutdownTimer = setTimeout(() => {
					rejectTimeout(
						new Error(
							`Timed out after ${SHUTDOWN_TIMEOUT_MS}ms waiting for node build/index.js to exit after SIGTERM.${formatLogs()}`
						)
					);
				}, SHUTDOWN_TIMEOUT_MS);
			})
		]).finally(() => {
			if (shutdownTimer) clearTimeout(shutdownTimer);
		});

		const exitedCleanly =
			(exitResult.code === 0 && exitResult.signal === null) ||
			(exitResult.code === null && exitResult.signal === 'SIGTERM');
		assert.ok(
			exitedCleanly,
			`node build/index.js exited unexpectedly after SIGTERM (code=${exitResult.code}, signal=${exitResult.signal}).${formatLogs()}`
		);
	}

	async function forceCleanup() {
		process.off('SIGINT', forwardSignal);
		process.off('SIGTERM', forwardSignal);

		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			/** @type {NodeJS.Timeout | undefined} */
			let killTimer;
			await Promise.race([
				exitPromise.catch(() => undefined),
				new Promise((resolveKill) => {
					killTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							child.kill('SIGKILL');
						}
						resolveKill(undefined);
					}, KILL_GRACE_MS);
				})
			]).finally(() => {
				if (killTimer) clearTimeout(killTimer);
			});
		}
	}

	try {
		const baseUrl = await waitForListeningUrl();
		return { baseUrl, formatLogs, stopCleanly, forceCleanup };
	} catch (err) {
		await forceCleanup();
		throw err;
	}
}

/**
 * Builds a minimal mock Supabase GoTrue + PostgREST fetch preloader for testing
 * `node build/index.js` without external network access.
 *
 * @param {string} scratchDir
 */
function writeMockSupabasePreloader(scratchDir) {
	const stateFile = join(scratchDir, 'mock-supabase-state.json');
	const preloadFile = join(scratchDir, 'mock-supabase-preload.mjs');

	const initialState = {
		otpRequests: [],
		applications: [],
		applicationAnswers: []
	};
	writeFileSync(stateFile, JSON.stringify(initialState, null, 2));

	const preloadSource = `
import { readFileSync, writeFileSync } from 'node:fs';

const stateFile = ${JSON.stringify(stateFile)};
const originalFetch = globalThis.fetch;

const GROUPS = [
	{
		id: '11111111-1111-4111-8111-111111111111',
		slug: 'canyon-velo',
		microsite_slug: 'canyonvelo',
		name: 'Canyon Velo',
		tagline: 'Desert gravel and road collective',
		description: 'Private request club for verification.',
		city: 'Tucson',
		state_region: 'AZ',
		country: 'US',
		is_published: true,
		website_url: 'https://canyonvelo.example',
		social_links: {},
		public_contact_email: null,
		membership_info: null
	},
	{
		id: '22222222-2222-4222-8222-222222222222',
		slug: 'other-club',
		microsite_slug: 'otherclub',
		name: 'Other Club',
		tagline: 'Second club',
		description: 'Cross-group isolation fixture.',
		city: 'Phoenix',
		state_region: 'AZ',
		country: 'US',
		is_published: true,
		website_url: null,
		social_links: {},
		public_contact_email: null,
		membership_info: null
	}
];

const PROGRAMS = [
	{
		id: '33333333-3333-4333-8333-333333333333',
		group_id: '11111111-1111-4111-8111-111111111111',
		enabled: true,
		access_mode: 'private_request',
		cta_label: null,
		contribution_mode: 'donation',
		default_tier_id: '44444444-4444-4444-8444-444444444444',
		policy_markdown: 'CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY',
		policy_version: 2,
		policy_updated_at: '2026-11-01T00:00:00.000Z',
		created_at: '2026-10-01T00:00:00.000Z',
		updated_at: '2026-11-01T00:00:00.000Z'
	},
	{
		id: '33333333-3333-4333-8333-333333333334',
		group_id: '22222222-2222-4222-8222-222222222222',
		enabled: true,
		access_mode: 'private_request',
		cta_label: null,
		contribution_mode: 'donation',
		default_tier_id: null,
		policy_markdown: 'OTHER_CLUB_CONFIDENTIAL_POLICY_MARKER',
		policy_version: 1,
		policy_updated_at: null,
		created_at: '2026-10-01T00:00:00.000Z',
		updated_at: '2026-10-01T00:00:00.000Z'
	}
];

const TIERS = [
	{
		id: '44444444-4444-4444-8444-444444444444',
		program_id: '33333333-3333-4333-8333-333333333333',
		group_id: '11111111-1111-4111-8111-111111111111',
		name: 'Canyon Club Rider',
		description: 'Annual club membership',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		interval_unit: 'year',
		is_active: true,
		is_default: true,
		sort_order: 10,
		allow_custom_amount: false,
		min_amount_cents: null,
		stripe_product_id: 'prod_hidden_marker_1',
		stripe_price_id: 'price_hidden_marker_1',
		stripe_monthly_price_id: 'price_hidden_monthly_1',
		stripe_annual_price_id: 'price_hidden_annual_1',
		stripe_account_id: 'acct_hidden_marker_1'
	},
	{
		id: '44444444-4444-4444-8444-444444444445',
		program_id: '33333333-3333-4333-8333-333333333333',
		group_id: '11111111-1111-4111-8111-111111111111',
		name: 'INACTIVE_FOUNDER_TIER_DO_NOT_LEAK',
		description: 'Retired tier',
		amount_cents: 5000,
		monthly_amount_cents: 5000,
		annual_amount_cents: null,
		interval_unit: 'month',
		is_active: false,
		is_default: false,
		sort_order: 20,
		allow_custom_amount: false,
		min_amount_cents: null,
		stripe_product_id: 'prod_hidden_marker_2',
		stripe_price_id: 'price_hidden_marker_2',
		stripe_monthly_price_id: 'price_hidden_monthly_2',
		stripe_annual_price_id: null,
		stripe_account_id: 'acct_hidden_marker_2'
	}
];

const FORM_FIELDS = [
	{
		id: '55555555-5555-4555-8555-555555555555',
		program_id: '33333333-3333-4333-8333-333333333333',
		group_id: '11111111-1111-4111-8111-111111111111',
		field_type: 'text',
		label: 'SECRET_INTAKE_QUESTION_USAC_LICENSE',
		help_text: 'Only visible to authenticated applicants',
		required: true,
		options_json: [],
		sort_order: 10,
		active: true
	}
];

const PROFILES = [
	{
		user_id: '66666666-6666-4666-8666-666666666661',
		full_name: 'Jordan Global Profile',
		email: 'applicant@example.com',
		phone: '555-000-1111'
	},
	{
		user_id: '66666666-6666-4666-8666-666666666662',
		full_name: 'Other Rider Profile',
		email: 'other-rider@example.com',
		phone: '555-000-2222'
	}
];

const USERS_BY_TOKEN = new Map([
	[
		'mock-token-applicant',
		{
			id: '66666666-6666-4666-8666-666666666661',
			email: 'applicant@example.com',
			aud: 'authenticated',
			role: 'authenticated',
			user_metadata: {}
		}
	],
	[
		'mock-token-other',
		{
			id: '66666666-6666-4666-8666-666666666662',
			email: 'other-rider@example.com',
			aud: 'authenticated',
			role: 'authenticated',
			user_metadata: {}
		}
	]
]);

function readState() {
	return JSON.parse(readFileSync(stateFile, 'utf8'));
}

function writeState(next) {
	writeFileSync(stateFile, JSON.stringify(next, null, 2));
}

function applyPostgrestFilters(rows, searchParams) {
	let filtered = [...rows];
	for (const [key, rawVal] of searchParams.entries()) {
		if (
			key === 'select' ||
			key === 'order' ||
			key === 'limit' ||
			key === 'offset' ||
			key === 'columns' ||
			key === 'on_conflict'
		) {
			continue;
		}
		if (rawVal.startsWith('eq.')) {
			const expected = rawVal.slice(3);
			filtered = filtered.filter((row) => String(row?.[key]) === expected);
		} else if (rawVal.startsWith('ilike.')) {
			const expected = rawVal.slice(6).toLowerCase();
			filtered = filtered.filter((row) => String(row?.[key] ?? '').toLowerCase() === expected);
		} else if (rawVal.startsWith('in.(') && rawVal.endsWith(')')) {
			const allowed = rawVal
				.slice(4, -1)
				.split(',')
				.map((part) => part.replace(/^"|"$/g, ''))
				.filter(Boolean);
			filtered = filtered.filter((row) => allowed.includes(String(row?.[key])));
		} else if (rawVal === 'is.true') {
			filtered = filtered.filter((row) => row?.[key] === true);
		} else if (rawVal === 'is.false') {
			filtered = filtered.filter((row) => row?.[key] === false);
		} else if (rawVal === 'is.null') {
			filtered = filtered.filter((row) => row?.[key] === null || row?.[key] === undefined);
		}
	}
	return filtered;
}

function formatPostgrestResponse(rows, headers, status = 200) {
	const accept = String(headers.get('accept') || '');
	if (accept.includes('application/vnd.pgrst.object+json')) {
		if (rows.length !== 1) {
			return new Response(
				JSON.stringify({
					code: 'PGRST116',
					details: \`The result contains \${rows.length} rows\`,
					hint: null,
					message: 'JSON object requested, multiple (or no) rows returned'
				}),
				{
					status: 406,
					headers: { 'content-type': 'application/json; charset=utf-8' }
				}
			);
		}
		return new Response(JSON.stringify(rows[0]), {
			status,
			headers: { 'content-type': 'application/json; charset=utf-8' }
		});
	}
	return new Response(JSON.stringify(rows), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

globalThis.fetch = async (input, init) => {
	const req = new Request(input, init);
	const url = new URL(req.url);
	const isMockSupabase =
		url.hostname.endsWith('.supabase.co') ||
		(process.env.TEST_MOCK_SUPABASE_HOST && url.host === process.env.TEST_MOCK_SUPABASE_HOST);
	if (!isMockSupabase) {
		return originalFetch(input, init);
	}

	if (url.pathname === '/auth/v1/otp' && req.method === 'POST') {
		const body = await req.json().catch(() => ({}));
		const redirectTo =
			url.searchParams.get('redirect_to') ||
			body?.email_redirect_to ||
			body?.redirect_to ||
			body?.options?.emailRedirectTo ||
			'';
		const state = readState();
		state.otpRequests.push({
			email: body?.email || '',
			create_user: body?.create_user,
			data: body?.data ?? null,
			redirect_to: redirectTo
		});
		writeState(state);
		return new Response(JSON.stringify({}), {
			status: 200,
			headers: { 'content-type': 'application/json; charset=utf-8' }
		});
	}

	if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
		const authHeader = req.headers.get('authorization') || '';
		const bearer = authHeader.replace(/^Bearer\\s+/i, '').trim();
		const user = USERS_BY_TOKEN.get(bearer);
		if (!user) {
			return new Response(JSON.stringify({ message: 'Invalid JWT' }), {
				status: 401,
				headers: { 'content-type': 'application/json; charset=utf-8' }
			});
		}
		return new Response(JSON.stringify(user), {
			status: 200,
			headers: { 'content-type': 'application/json; charset=utf-8' }
		});
	}

	if (url.pathname.startsWith('/rest/v1/')) {
		const table = url.pathname.slice('/rest/v1/'.length);
		const state = readState();
		if (req.method === 'POST' && table === 'group_membership_applications') {
			const payload = await req.json().catch(() => ({}));
			const created = {
				id: \`77777777-7777-4777-8777-\${String(state.applications.length + 1).padStart(12, '0')}\`,
				status: 'submitted',
				submitted_at: new Date().toISOString(),
				...payload
			};
			state.applications.push(created);
			writeState(state);
			return formatPostgrestResponse([created], req.headers, 201);
		}
		if (req.method === 'POST' && table === 'group_membership_application_answers') {
			const payload = await req.json().catch(() => []);
			const rows = Array.isArray(payload) ? payload : [payload];
			state.applicationAnswers.push(...rows);
			writeState(state);
			return formatPostgrestResponse(rows, req.headers, 201);
		}

		/** @type {Record<string, any[]>} */
		const tables = {
			groups: GROUPS,
			group_membership_programs: PROGRAMS,
			group_membership_tiers: TIERS,
			group_membership_form_fields: FORM_FIELDS,
			profiles: PROFILES,
			group_membership_applications: state.applications,
			group_membership_application_answers: state.applicationAnswers,
			group_memberships: [],
			group_membership_tier_change_requests: [],
			group_members: [],
			donation_accounts: [],
			group_site_configs: [],
			group_site_pages: [],
			activities: [],
			volunteer_events: [],
			group_news_posts: [],
			group_assets: []
		};
		const sourceRows = tables[table] ?? [];
		const matched = applyPostgrestFilters(sourceRows, url.searchParams);
		return formatPostgrestResponse(matched, req.headers, 200);
	}

	return new Response(JSON.stringify({}), {
		status: 200,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
};
`;
	writeFileSync(preloadFile, preloadSource);
	return {
		stateFile,
		preloadModuleUrl: pathToFileURL(preloadFile).href
	};
}

/**
 * Extracts the `sb_session=...` cookie pair from a Set-Cookie header.
 *
 * @param {Headers} headers
 * @returns {string}
 */
function extractSessionCookie(headers) {
	const setCookies =
		typeof headers.getSetCookie === 'function'
			? headers.getSetCookie()
			: [headers.get('set-cookie') || ''].filter(Boolean);
	for (const raw of setCookies) {
		const match = raw.match(/\bsb_session=[^;]+/);
		if (match) return match[0];
	}
	return '';
}

// 1. Baseline production server health & clean SIGTERM shutdown check.
const healthServer = await startProductionServer();
try {
	const response = await fetch(`${healthServer.baseUrl}/api/health`, {
		method: 'GET',
		headers: {
			accept: 'application/json',
			connection: 'close'
		},
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	const rawBody = await response.text();
	assert.equal(
		response.status,
		200,
		`Expected GET /api/health to return HTTP 200, received ${response.status}: ${rawBody}${healthServer.formatLogs()}`
	);
	assert.equal(response.headers.get('cache-control'), 'no-store');

	/** @type {unknown} */
	let payload;
	try {
		payload = JSON.parse(rawBody);
	} catch (error) {
		throw new Error(
			`GET /api/health returned invalid JSON: ${rawBody}${healthServer.formatLogs()}`,
			{
				cause: error
			}
		);
	}

	assert.ok(
		payload && typeof payload === 'object' && 'ok' in payload && payload.ok === true,
		`Expected GET /api/health JSON payload to contain "ok": true, received: ${rawBody}${healthServer.formatLogs()}`
	);

	execFileSync(
		'bash',
		[
			resolve('ops/farin/verify-host-headers.sh'),
			'--connect-url',
			healthServer.baseUrl,
			'--hosts',
			'3fp.org,www.3fp.org'
		],
		{
			stdio: 'inherit'
		}
	);

	await healthServer.stopCleanly();
} finally {
	await healthServer.forceCleanup();
}

// 2. Deployed runtime shared-key ring parity, cross-tab magic-link delivery, and redacted
//    private_request + private, no-store verification against build/index.js.
const scratchDir = mkdtempSync(join(tmpdir(), '3fp-node-server-handoff-'));
/** @type {Awaited<ReturnType<typeof startProductionServer>> | null} */
let instanceA = null;
/** @type {Awaited<ReturnType<typeof startProductionServer>> | null} */
let instanceB = null;

try {
	const { stateFile, preloadModuleUrl } = writeMockSupabasePreloader(scratchDir);
	const sharedSocialKey = 'farin-prod-social-encryption-key\\shared-ring-check';
	const sharedServiceRoleKey = 'farin-prod-service-role-key-shared-ring-check';

	// Verify purpose-derived key fingerprint parity with the Farin container check in ops/farin/README.md.
	const manualDerivedKey = Buffer.from(
		hkdfSync(
			'sha256',
			Buffer.from(sharedSocialKey, 'utf8'),
			Buffer.alloc(0),
			HANDOFF_DOMAIN_CONTEXT,
			32
		)
	);
	const expectedFingerprint = computeMembershipHandoffKeyFingerprint(manualDerivedKey);
	const inspectedConfigA = inspectMembershipHandoffKeyConfig({
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: sharedSocialKey,
			OWNER_INVITE_SECRET: '',
			SUPABASE_SERVICE_ROLE_KEY: sharedServiceRoleKey
		}
	});
	const inspectedConfigB = inspectMembershipHandoffKeyConfig({
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: sharedSocialKey,
			OWNER_INVITE_SECRET: 'farin-secondary-owner-secret',
			SUPABASE_SERVICE_ROLE_KEY: sharedServiceRoleKey
		}
	});
	assert.equal(inspectedConfigA.configured, true);
	assert.equal(inspectedConfigA.primary_source, 'SOCIAL_TOKEN_ENCRYPTION_KEY');
	assert.equal(inspectedConfigA.primary_fingerprint, expectedFingerprint);
	assert.equal(inspectedConfigB.primary_fingerprint, expectedFingerprint);

	const mockSupabaseHost = (() => {
		try {
			return new URL(process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co').host;
		} catch {
			return 'ci-placeholder.supabase.co';
		}
	})();

	// Instance A seals the magic-link handoff token; Instance B opens it in a fresh cross-tab session,
	// with runtime secrets injected strictly at process start (never baked into build/).
	instanceA = await startProductionServer({
		preloadModuleUrl,
		extraEnv: {
			TEST_MOCK_SUPABASE_HOST: mockSupabaseHost,
			SOCIAL_TOKEN_ENCRYPTION_KEY: sharedSocialKey,
			OWNER_INVITE_SECRET: '',
			SUPABASE_SERVICE_ROLE_KEY: sharedServiceRoleKey,
			TURNSTILE_SECRET_KEY: ''
		}
	});
	instanceB = await startProductionServer({
		preloadModuleUrl,
		extraEnv: {
			TEST_MOCK_SUPABASE_HOST: mockSupabaseHost,
			SOCIAL_TOKEN_ENCRYPTION_KEY: sharedSocialKey,
			OWNER_INVITE_SECRET: 'farin-secondary-owner-secret',
			SUPABASE_SERVICE_ROLE_KEY: sharedServiceRoleKey,
			TURNSTILE_SECRET_KEY: ''
		}
	});

	// 2a. Anonymous private_request program API, form-fields API, SSR page, CSR __data.json, and microsite /join
	//     must remain redacted and emit Cache-Control: private, no-store.
	const anonProgramRes = await fetch(
		`${instanceA.baseUrl}/api/groups/canyon-velo/membership/program`,
		{ headers: { accept: 'application/json' }, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }
	);
	assert.equal(anonProgramRes.status, 200);
	assert.equal(anonProgramRes.headers.get('cache-control'), 'private, no-store');
	const anonProgramJson = await anonProgramRes.json();
	assert.equal(anonProgramJson?.data?.program?.access_mode, 'private_request');
	assert.equal(anonProgramJson?.data?.program?.policy_markdown, null);
	assert.deepEqual(anonProgramJson?.data?.form_fields, []);
	assert.equal(anonProgramJson?.data?.tiers?.length, 1);
	assert.equal(anonProgramJson?.data?.tiers?.[0]?.name, 'Canyon Club Rider');
	assert.equal('stripe_price_id' in (anonProgramJson?.data?.tiers?.[0] || {}), false);
	assert.equal('stripe_account_id' in (anonProgramJson?.data?.tiers?.[0] || {}), false);
	const rawAnonProgramText = JSON.stringify(anonProgramJson);
	for (const forbiddenMarker of [
		'CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY',
		'SECRET_INTAKE_QUESTION_USAC_LICENSE',
		'INACTIVE_FOUNDER_TIER_DO_NOT_LEAK',
		'price_hidden_marker_1',
		'acct_hidden_marker_1'
	]) {
		assert.equal(
			rawAnonProgramText.includes(forbiddenMarker),
			false,
			`Anonymous program response leaked ${forbiddenMarker}`
		);
	}

	const anonFieldsRes = await fetch(
		`${instanceA.baseUrl}/api/groups/canyon-velo/membership/form-fields`,
		{ headers: { accept: 'application/json' }, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }
	);
	assert.equal(anonFieldsRes.status, 200);
	assert.equal(anonFieldsRes.headers.get('cache-control'), 'private, no-store');
	const anonFieldsJson = await anonFieldsRes.json();
	assert.equal(anonFieldsJson?.data?.program?.policy_markdown, null);
	assert.deepEqual(anonFieldsJson?.data?.form_fields, []);
	assert.equal(
		JSON.stringify(anonFieldsJson).includes('SECRET_INTAKE_QUESTION_USAC_LICENSE'),
		false
	);

	const anonTiersRes = await fetch(`${instanceA.baseUrl}/api/groups/canyon-velo/membership/tiers`, {
		headers: { accept: 'application/json' },
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(anonTiersRes.status, 200);
	assert.equal(anonTiersRes.headers.get('cache-control'), 'private, no-store');
	const anonTiersJson = await anonTiersRes.json();
	assert.equal(anonTiersJson?.data?.program?.policy_markdown, null);
	assert.equal(anonTiersJson?.data?.tiers?.length, 1);
	assert.equal('stripe_price_id' in (anonTiersJson?.data?.tiers?.[0] || {}), false);

	const anonSsrRes = await fetch(
		`${instanceA.baseUrl}/groups/canyon-velo/membership?membership_handoff=mh1.probe.tag.payload`,
		{ headers: { accept: 'text/html' }, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }
	);
	assert.equal(anonSsrRes.status, 200);
	assert.equal(anonSsrRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(anonSsrRes.headers.get('referrer-policy'), 'no-referrer');
	const anonSsrHtml = await anonSsrRes.text();
	assert.equal(anonSsrHtml.includes('Canyon Club Rider'), true);
	assert.equal(anonSsrHtml.includes('CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY'), false);
	assert.equal(anonSsrHtml.includes('data-testid="membership-policy-section"'), false);
	assert.equal(anonSsrHtml.includes('SECRET_INTAKE_QUESTION_USAC_LICENSE'), false);

	const anonDataJsonRes = await fetch(
		`${instanceA.baseUrl}/groups/canyon-velo/membership/__data.json`,
		{ headers: { accept: 'application/json' }, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }
	);
	assert.equal(anonDataJsonRes.status, 200);
	assert.equal(anonDataJsonRes.headers.get('cache-control'), 'private, no-store');
	const anonDataJsonText = await anonDataJsonRes.text();
	assert.equal(
		anonDataJsonText.includes('CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY'),
		false
	);
	assert.equal(anonDataJsonText.includes('SECRET_INTAKE_QUESTION_USAC_LICENSE'), false);

	const anonMicrositeJoinRes = await fetch(`${instanceA.baseUrl}/canyonvelo/join`, {
		headers: { accept: 'text/html' },
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(anonMicrositeJoinRes.status, 200);
	assert.equal(anonMicrositeJoinRes.headers.get('cache-control'), 'private, no-store');
	const anonMicrositeJoinHtml = await anonMicrositeJoinRes.text();
	assert.equal(
		anonMicrositeJoinHtml.includes('CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY'),
		false
	);
	assert.equal(anonMicrositeJoinHtml.includes('data-testid="microsite-membership-policy"'), false);
	assert.equal(anonMicrositeJoinHtml.includes('SECRET_INTAKE_QUESTION_USAC_LICENSE'), false);

	// 2b. Cross-tab magic-link flow: Tab A requests login on Instance A -> Tab B confirms session
	//     and opens group/email-bound private_request intake on Instance B.
	const loginRes = await fetch(`${instanceA.baseUrl}/api/v1/auth/login`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'https://3fp.org'
		},
		body: JSON.stringify({
			email: 'Applicant@Example.com',
			createProfile: true,
			returnTo:
				'/groups/canyon-velo/membership?tier=44444444-4444-4444-8444-444444444444&interval=year&membership_handoff=mh1.forged.caller.value',
			membershipContact: {
				full_name: 'Jordan Canyon Applicant',
				email: 'Applicant@Example.com',
				phone: '555-818-2026'
			}
		}),
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(loginRes.headers.get('cache-control'), 'private, no-store');

	let confirmSearch = '';
	let sealedReturnTo = '';
	if (loginRes.status === 200) {
		const mockStateAfterLogin = JSON.parse(readFileSync(stateFile, 'utf8'));
		assert.equal(mockStateAfterLogin.otpRequests.length, 1);
		const otpReq = mockStateAfterLogin.otpRequests[0];
		assert.equal(otpReq.email, 'applicant@example.com');
		assert.deepEqual(otpReq.data ?? {}, {});
		assert.ok(otpReq.redirect_to.startsWith('https://3fp.org/auth/confirm?'));
		const confirmUrl = new URL(otpReq.redirect_to);
		confirmSearch = confirmUrl.search;
		sealedReturnTo = confirmUrl.searchParams.get('return_to') || '';
	} else {
		// In CI builds where static TURNSTILE_ENABLED defaults to true without TURNSTILE_SECRET_KEY,
		// /api/v1/auth/login fails closed with 503 + private, no-store; seal with Instance A's runtime env
		// to verify cross-instance /auth/confirm -> session -> membership decryption on Instance B.
		assert.equal(loginRes.status, 503);
		sealedReturnTo = sanitizeAndSealMembershipReturnPath({
			returnPath:
				'/groups/canyon-velo/membership?tier=44444444-4444-4444-8444-444444444444&interval=year&membership_handoff=mh1.forged.caller.value',
			requestOrigin: 'https://3fp.org',
			authEmail: 'Applicant@Example.com',
			contact: {
				full_name: 'Jordan Canyon Applicant',
				email: 'Applicant@Example.com',
				phone: '555-818-2026'
			},
			env: {
				SOCIAL_TOKEN_ENCRYPTION_KEY: sharedSocialKey,
				OWNER_INVITE_SECRET: '',
				SUPABASE_SERVICE_ROLE_KEY: sharedServiceRoleKey
			}
		});
		confirmSearch = `?${new URLSearchParams({ return_to: sealedReturnTo }).toString()}`;
	}

	assert.equal(sealedReturnTo.includes('forged.caller.value'), false);
	assert.equal(sealedReturnTo.includes('Jordan'), false);
	assert.equal(sealedReturnTo.includes('818-2026'), false);
	const sealedReturnUrl = new URL(sealedReturnTo, 'https://3fp.org');
	const handoffToken = sealedReturnUrl.searchParams.get('membership_handoff') || '';
	assert.ok(handoffToken.startsWith('mh1.'), `Expected mh1.* token, got "${handoffToken}"`);

	// Tab B (fresh context on Instance B): loads /auth/confirm, syncs verified session cookie, and lands on return_to.
	const confirmPageRes = await fetch(
		`${instanceB.baseUrl}/auth/confirm${confirmSearch}&token_hash=mock-hash&type=magiclink`,
		{ headers: { accept: 'text/html' }, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }
	);
	assert.equal(confirmPageRes.status, 200);
	assert.equal(confirmPageRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(confirmPageRes.headers.get('referrer-policy'), 'no-referrer');

	const sessionSyncRes = await fetch(`${instanceB.baseUrl}/api/auth/session`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'https://3fp.org'
		},
		body: JSON.stringify({ access_token: 'mock-token-applicant' }),
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(sessionSyncRes.status, 200);
	assert.equal(sessionSyncRes.headers.get('cache-control'), 'private, no-store');
	const applicantCookie = extractSessionCookie(sessionSyncRes.headers);
	assert.ok(applicantCookie.startsWith('sb_session='));

	const authedIntakeSsrRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}${sealedReturnUrl.search}`,
		{
			headers: {
				accept: 'text/html',
				cookie: applicantCookie
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(authedIntakeSsrRes.status, 200);
	assert.equal(authedIntakeSsrRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(authedIntakeSsrRes.headers.get('referrer-policy'), 'no-referrer');
	const authedIntakeHtml = await authedIntakeSsrRes.text();
	assert.equal(authedIntakeHtml.includes('Jordan Canyon Applicant'), true);
	assert.equal(authedIntakeHtml.includes('555-818-2026'), true);
	assert.equal(authedIntakeHtml.includes('data-testid="membership-policy-section"'), true);
	assert.equal(
		authedIntakeHtml.includes('CONFIDENTIAL_BYLAWS_MARKER_DO_NOT_EXPOSE_ANONYMOUSLY'),
		true
	);
	assert.equal(authedIntakeHtml.includes('SECRET_INTAKE_QUESTION_USAC_LICENSE'), true);

	const authedDataJsonRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}/__data.json${sealedReturnUrl.search}`,
		{
			headers: {
				accept: 'application/json',
				cookie: applicantCookie
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(authedDataJsonRes.status, 200);
	assert.equal(authedDataJsonRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(authedDataJsonRes.headers.get('referrer-policy'), 'no-referrer');
	const authedDataJsonText = await authedDataJsonRes.text();
	assert.equal(authedDataJsonText.includes('Jordan Canyon Applicant'), true);
	assert.equal(authedDataJsonText.includes('555-818-2026'), true);

	// Submitting the private_request intake application succeeds with private, no-store.
	const applyRes = await fetch(`${instanceB.baseUrl}/api/groups/canyon-velo/membership/apply`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'https://3fp.org',
			cookie: applicantCookie
		},
		body: JSON.stringify({
			selected_tier_id: '44444444-4444-4444-8444-444444444444',
			billing_interval: 'year',
			profile: {
				full_name: 'Jordan Canyon Applicant',
				email: 'applicant@example.com',
				phone: '555-818-2026'
			},
			answers: [
				{
					field_id: '55555555-5555-4555-8555-555555555555',
					value_json: 'USAC-90210'
				}
			]
		}),
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(applyRes.status, 201);
	assert.equal(applyRes.headers.get('cache-control'), 'private, no-store');

	// 2c. Negative anonymous, cross-group, and different-email tab checks:
	//     anonymous tabs, cross-group replays, and mismatched-email sessions all reject the real
	//     mh1.* handoff token without leaking Jordan's contact fields in SSR HTML or __data.json.
	const anonWithRealTokenHtmlRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}${sealedReturnUrl.search}`,
		{
			headers: { accept: 'text/html' },
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(anonWithRealTokenHtmlRes.status, 200);
	assert.equal(anonWithRealTokenHtmlRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(anonWithRealTokenHtmlRes.headers.get('referrer-policy'), 'no-referrer');
	const anonWithRealTokenHtml = await anonWithRealTokenHtmlRes.text();
	assert.equal(anonWithRealTokenHtml.includes('Jordan Canyon Applicant'), false);
	assert.equal(anonWithRealTokenHtml.includes('applicant@example.com'), false);
	assert.equal(anonWithRealTokenHtml.includes('555-818-2026'), false);

	const anonWithRealTokenDataRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}/__data.json${sealedReturnUrl.search}`,
		{
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(anonWithRealTokenDataRes.status, 200);
	assert.equal(anonWithRealTokenDataRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(anonWithRealTokenDataRes.headers.get('referrer-policy'), 'no-referrer');
	const anonWithRealTokenDataText = await anonWithRealTokenDataRes.text();
	assert.equal(anonWithRealTokenDataText.includes('Jordan Canyon Applicant'), false);
	assert.equal(anonWithRealTokenDataText.includes('applicant@example.com'), false);
	assert.equal(anonWithRealTokenDataText.includes('555-818-2026'), false);

	const crossGroupRes = await fetch(
		`${instanceB.baseUrl}/groups/other-club/membership/__data.json?membership_handoff=${encodeURIComponent(handoffToken)}`,
		{
			headers: {
				accept: 'application/json',
				cookie: applicantCookie
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(crossGroupRes.status, 200);
	assert.equal(crossGroupRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(crossGroupRes.headers.get('referrer-policy'), 'no-referrer');
	const crossGroupText = await crossGroupRes.text();
	assert.equal(crossGroupText.includes('Jordan Canyon Applicant'), false);
	assert.equal(crossGroupText.includes('555-818-2026'), false);

	const otherSessionRes = await fetch(`${instanceB.baseUrl}/api/auth/session`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'https://3fp.org'
		},
		body: JSON.stringify({ access_token: 'mock-token-other' }),
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
	});
	assert.equal(otherSessionRes.status, 200);
	const otherCookie = extractSessionCookie(otherSessionRes.headers);

	const wrongEmailHtmlRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}${sealedReturnUrl.search}`,
		{
			headers: {
				accept: 'text/html',
				cookie: otherCookie
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(wrongEmailHtmlRes.status, 200);
	assert.equal(wrongEmailHtmlRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(wrongEmailHtmlRes.headers.get('referrer-policy'), 'no-referrer');
	const wrongEmailHtml = await wrongEmailHtmlRes.text();
	assert.equal(wrongEmailHtml.includes('Jordan Canyon Applicant'), false);
	assert.equal(wrongEmailHtml.includes('applicant@example.com'), false);
	assert.equal(wrongEmailHtml.includes('555-818-2026'), false);

	const wrongEmailRes = await fetch(
		`${instanceB.baseUrl}${sealedReturnUrl.pathname}/__data.json${sealedReturnUrl.search}`,
		{
			headers: {
				accept: 'application/json',
				cookie: otherCookie
			},
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
		}
	);
	assert.equal(wrongEmailRes.status, 200);
	assert.equal(wrongEmailRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(wrongEmailRes.headers.get('referrer-policy'), 'no-referrer');
	const wrongEmailText = await wrongEmailRes.text();
	assert.equal(wrongEmailText.includes('Jordan Canyon Applicant'), false);
	assert.equal(wrongEmailText.includes('applicant@example.com'), false);
	assert.equal(wrongEmailText.includes('555-818-2026'), false);
	assert.equal(wrongEmailText.includes('Other Rider Profile'), true);

	await instanceA.stopCleanly();
	await instanceB.stopCleanly();
	console.log(
		'Node production server passed /api/health, shared-key ring parity, cross-tab magic-link intake, and private, no-store redaction checks.'
	);
} finally {
	if (instanceA) await instanceA.forceCleanup();
	if (instanceB) await instanceB.forceCleanup();
	rmSync(scratchDir, { recursive: true, force: true });
}
