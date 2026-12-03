import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { join, resolve as resolvePath } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL || '';

function createDeferred() {
	/** @type {(value?: any) => void} */
	let resolve = () => {};
	/** @type {(reason?: any) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * @param {Promise<unknown>} gatePromise
 * @param {Promise<Response> | null} requestPromise
 * @param {string} label
 */
async function waitUntilEntered(gatePromise, requestPromise, label) {
	let timer = /** @type {NodeJS.Timeout | null} */ (null);
	try {
		await Promise.race([
			gatePromise,
			...(requestPromise
				? [
						requestPromise.then(async (res) => {
							const text = await res.clone().text();
							throw new Error(
								`${label} exited early before entering gate (HTTP ${res.status}): ${text}`
							);
						})
					]
				: []),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} timed out after 20s waiting to enter gate`)),
					20_000
				);
			})
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * @param {string} connectionUrl
 * @param {string} sql
 */
function runPsql(connectionUrl, sql) {
	return execFileSync('psql', [connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
		input: sql,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe']
	}).trim();
}

function getLocalSupabaseStatus() {
	const raw = execFileSync(
		process.platform === 'win32' ? 'npx.cmd' : 'npx',
		['supabase', '--workdir', join(repoRoot, '.cache/supabase-local'), 'status', '-o', 'json'],
		{
			cwd: repoRoot,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		}
	);
	const jsonStart = raw.indexOf('{');
	const jsonEnd = raw.lastIndexOf('}');
	assert.ok(
		jsonStart !== -1 && jsonEnd > jsonStart,
		`Expected JSON object from local Supabase status, received: ${raw}`
	);
	const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
	assert.ok(parsed?.API_URL, 'Expected API_URL from local Supabase status');
	assert.ok(parsed?.SERVICE_ROLE_KEY, 'Expected SERVICE_ROLE_KEY from local Supabase status');
	return {
		apiUrl: String(parsed.API_URL),
		anonKey: String(parsed.ANON_KEY || 'anon-placeholder'),
		serviceRoleKey: String(parsed.SERVICE_ROLE_KEY)
	};
}

/**
 * @param {http.Server | null} server
 */
function closeServer(server) {
	if (!server) return Promise.resolve();
	server.closeAllConnections?.();
	return /** @type {Promise<void>} */ (
		new Promise((resolve) => {
			server.close(() => resolve());
		})
	);
}

const WORKER_BOOTSTRAP_SOURCE = `
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = process.env.DONATION_TEST_REPO_ROOT;
const workerId = process.env.DONATION_TEST_WORKER_ID;
const coordinatorOrigin = process.env.DONATION_TEST_COORDINATOR_ORIGIN;

const virtualModules = new Map([
	[
		'virtual:env-private',
		[
			'export const SUPABASE_URL = process.env.SUPABASE_URL || "";',
			'export const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";',
			'export const EMAIL_API_SECRET = process.env.EMAIL_API_SECRET || "test-email-secret";',
			'export const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";',
			'export const STRIPE_CONNECT_STATE_SECRET = "test-connect-secret";',
			'export default process.env;'
		].join('\\n')
	],
	[
		'virtual:env-public',
		[
			'export const PUBLIC_SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL || "";',
			'export const PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || "";',
			'export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_test_placeholder";',
			'export const PUBLIC_URL_BASE = "https://3fp.org";'
		].join('\\n')
	]
]);

function resolveCandidateFile(filePath) {
	if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
		return pathToFileURL(filePath).href;
	}
	for (const ext of ['.js', '.mjs', '.ts']) {
		const withExt = filePath + ext;
		if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
			return pathToFileURL(withExt).href;
		}
	}
	return null;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$env/dynamic/private') {
			return { url: 'virtual:env-private', shortCircuit: true };
		}
		if (specifier === '$app/env/public' || specifier === '$env/dynamic/public') {
			return { url: 'virtual:env-public', shortCircuit: true };
		}
		if (specifier.startsWith('#lib/')) {
			const candidate = resolvePath(repoRoot, 'src/lib', specifier.slice('#lib/'.length));
			const resolved = resolveCandidateFile(candidate);
			if (resolved) {
				return { url: resolved, shortCircuit: true };
			}
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			context.parentURL?.startsWith('file://')
		) {
			const parentPath = new URL(context.parentURL).pathname;
			const candidate = resolvePath(parentPath, '..', specifier);
			const resolved = resolveCandidateFile(candidate);
			if (resolved) {
				return { url: resolved, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (virtualModules.has(url)) {
			return {
				format: 'module',
				source: virtualModules.get(url),
				shortCircuit: true
			};
		}
		return nextLoad(url, context);
	}
});

const [{ getRequest, setResponse }, { _createUpdateDonationPaymentIntentPost }, { finalizeDonationByPaymentIntentId }] =
	await Promise.all([
		import('@sveltejs/kit/node'),
		import(pathToFileURL(resolvePath(repoRoot, 'src/routes/api/donations/update-payment-intent/+server.js')).href),
		import(pathToFileURL(resolvePath(repoRoot, 'src/lib/server/donations.js')).href)
	]);

const stripeClient = {
	paymentIntents: {
		async retrieve(paymentIntentId, params = {}, options = {}) {
			const response = await fetch(
				coordinatorOrigin + '/stripe/retrieve/' + encodeURIComponent(paymentIntentId),
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						workerId,
						pid: process.pid,
						params,
						stripeAccount: options?.stripeAccount || null
					})
				}
			);
			const payload = await response.json();
			if (!response.ok) {
				throw new Error(payload?.error || 'Mock Stripe retrieve failed');
			}
			return payload;
		},
		async update(paymentIntentId, updateBody = {}, options = {}) {
			const response = await fetch(
				coordinatorOrigin + '/stripe/update/' + encodeURIComponent(paymentIntentId),
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						workerId,
						pid: process.pid,
						updateBody,
						stripeAccount: options?.stripeAccount || null
					})
				}
			);
			const payload = await response.json();
			if (!response.ok) {
				throw new Error(payload?.error || 'Mock Stripe update failed');
			}
			return payload;
		}
	}
};

const updatePostHandler = _createUpdateDonationPaymentIntentPost({
	stripeClient,
	leaseSeconds: process.env.DONATION_TEST_LEASE_SECONDS
		? Number(process.env.DONATION_TEST_LEASE_SECONDS)
		: undefined
});

const emailForwardingFetch = async (input, init) => {
	const target = String(input);
	if (
		target === '/api/v1/email' ||
		target.endsWith('/api/v1/email') ||
		target === '/api/send-email' ||
		target.endsWith('/api/send-email')
	) {
		return fetch(coordinatorOrigin + '/email-sink', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				workerId,
				pid: process.pid,
				payload: JSON.parse(String(init?.body || '{}'))
			})
		});
	}
	return fetch(input, init);
};

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (req.method === 'POST' && url.pathname === '/api/donations/update-payment-intent') {
			const webRequest = await getRequest({
				base: 'http://127.0.0.1',
				request: req
			});
			const response = await updatePostHandler({
				request: webRequest,
				platform: { req, res },
				getClientAddress: () => '127.0.0.1'
			});
			if (!res.writableEnded && !res.destroyed) {
				await setResponse(res, response);
			}
			return;
		}

		if (req.method === 'POST' && url.pathname === '/internal/finalize') {
			const chunks = [];
			for await (const chunk of req) {
				chunks.push(chunk);
			}
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
			const result = await finalizeDonationByPaymentIntentId(
				body.paymentIntentId,
				emailForwardingFetch,
				{ stripeClient }
			);
			res.writeHead(result?.ok ? 200 : result?.status || 500, {
				'content-type': 'application/json; charset=utf-8'
			});
			res.end(JSON.stringify(result));
			return;
		}

		res.writeHead(404, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ error: 'Not found' }));
	} catch (error) {
		if (!res.writableEnded && !res.destroyed) {
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: error?.message || 'Worker server error' }));
		}
	}
});

server.listen(0, '127.0.0.1', () => {
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	process.stdout.write(JSON.stringify({ ready: true, workerId, pid: process.pid, port }) + '\\n');
});

process.on('SIGTERM', () => {
	server.closeAllConnections?.();
	server.close(() => process.exit(0));
});
`;

/**
 * @param {{
 *   workerId: string,
 *   coordinatorOrigin: string,
 *   apiUrl: string,
 *   anonKey: string,
 *   serviceRoleKey: string,
 *   leaseSeconds?: number
 * }} options
 */
function spawnDonationServerWorker({
	workerId,
	coordinatorOrigin,
	apiUrl,
	anonKey,
	serviceRoleKey,
	leaseSeconds
}) {
	return new Promise((resolveWorker, rejectWorker) => {
		const child = spawn(process.execPath, ['--input-type=module', '-e', WORKER_BOOTSTRAP_SOURCE], {
			cwd: repoRoot,
			env: {
				...process.env,
				DONATION_TEST_REPO_ROOT: resolvePath(repoRoot),
				DONATION_TEST_WORKER_ID: workerId,
				DONATION_TEST_COORDINATOR_ORIGIN: coordinatorOrigin,
				DONATION_TEST_LEASE_SECONDS: leaseSeconds ? String(leaseSeconds) : '',
				SUPABASE_URL: '',
				PUBLIC_SUPABASE_URL: apiUrl,
				PUBLIC_SUPABASE_ANON_KEY: anonKey,
				SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
				EMAIL_API_SECRET: 'cross-process-email-secret'
			},
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let stdoutBuffer = '';
		let stderrBuffer = '';
		let settled = false;

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			stderrBuffer += chunk;
		});

		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			stdoutBuffer += chunk;
			const newlineIndex = stdoutBuffer.indexOf('\n');
			if (!settled && newlineIndex !== -1) {
				const firstLine = stdoutBuffer.slice(0, newlineIndex).trim();
				try {
					const info = JSON.parse(firstLine);
					if (info?.ready && info?.port) {
						settled = true;
						resolveWorker({
							child,
							workerId,
							pid: Number(info.pid),
							origin: `http://127.0.0.1:${info.port}`,
							getStderr: () => stderrBuffer,
							async stop() {
								if (child.exitCode !== null) return;
								await new Promise((resolveStop) => {
									child.once('exit', () => resolveStop(undefined));
									child.kill('SIGTERM');
								});
							}
						});
					}
				} catch (err) {
					settled = true;
					child.kill('SIGTERM');
					rejectWorker(err);
				}
			}
		});

		child.once('exit', (code) => {
			if (!settled) {
				settled = true;
				rejectWorker(
					new Error(
						`Worker ${workerId} exited before ready (code ${code}): ${stderrBuffer || stdoutBuffer}`
					)
				);
			}
		});
	});
}

test(
	'donation PaymentIntent lease RPCs enforce role grants, monotonic revisions, and expired-lease fencing in PostgreSQL',
	{ skip: !databaseUrl },
	() => {
		const parsedUrl = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname));
		const dbName = `donation_lease_rpc_test_${process.pid}`;

		runPsql(
			databaseUrl,
			fs.readFileSync(join(repoRoot, 'supabase/tests/bootstrap_roles.sql'), 'utf8')
		);
		runPsql(databaseUrl, `create database ${dbName}`);
		parsedUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedUrl.toString();

		try {
			const setupSql = [
				'create schema if not exists extensions;',
				'create extension if not exists "uuid-ossp" with schema extensions;',
				'grant usage on schema public, extensions to anon, authenticated, service_role;',
				'create table public.groups (id uuid primary key, slug text unique not null, name text not null);',
				fs.readFileSync(
					join(
						repoRoot,
						'supabase/migrations/20260305065512_add_donation_accounts_and_donations.sql'
					),
					'utf8'
				),
				fs.readFileSync(
					join(repoRoot, 'supabase/migrations/20260308065851_allow_payment_intent_donations.sql'),
					'utf8'
				),
				'alter table public.donations enable row level security;',
				fs.readFileSync(
					join(
						repoRoot,
						'supabase/migrations/20261202235500_serialize_donation_payment_intent_mutations.sql'
					),
					'utf8'
				)
			].join('\n');
			runPsql(testDbUrl, setupSql);

			// 1. Verify PUBLIC, anon, and authenticated lack EXECUTE while service_role has EXECUTE.
			runPsql(
				testDbUrl,
				`
				do $$
				declare
					fn_sig text;
					fn_oid regprocedure;
					public_exec boolean;
				begin
					foreach fn_sig in array array[
						'public.claim_donation_payment_intent_lease(text, uuid, text, integer)',
						'public.renew_donation_payment_intent_lease(text, uuid, integer)',
						'public.release_donation_payment_intent_lease(text, uuid)',
						'public.commit_donation_payment_intent_update(text, uuid, integer, integer, text, text, text, boolean)',
						'public.commit_donation_payment_intent_finalization(text, uuid, text, integer, text, text, text, text, boolean, integer, timestamptz, boolean)'
					] loop
						fn_oid := fn_sig::regprocedure;
						select exists (
							select 1
							from pg_proc proc,
								aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
							where proc.oid = fn_oid
								and acl.grantee = 0
								and acl.privilege_type = 'EXECUTE'
						) into public_exec;

						if public_exec then
							raise exception 'PUBLIC retains EXECUTE on %', fn_sig;
						end if;
						if has_function_privilege('anon', fn_oid, 'EXECUTE') then
							raise exception 'anon retains EXECUTE on %', fn_sig;
						end if;
						if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
							raise exception 'authenticated retains EXECUTE on %', fn_sig;
						end if;
						if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
							raise exception 'service_role missing EXECUTE on %', fn_sig;
						end if;
					end loop;
				end $$;

				begin;
				set local role anon;
				do $$
				begin
					perform public.claim_donation_payment_intent_lease('pi_1', '00000000-0000-4000-8000-000000000001', 'update', 10);
					raise exception 'anon should not execute claim_donation_payment_intent_lease';
				exception
					when insufficient_privilege then null;
				end $$;
				rollback;

				begin;
				set local role authenticated;
				do $$
				begin
					perform public.claim_donation_payment_intent_lease('pi_1', '00000000-0000-4000-8000-000000000001', 'update', 10);
					raise exception 'authenticated should not execute claim_donation_payment_intent_lease';
				exception
					when insufficient_privilege then null;
				end $$;
				rollback;
				`
			);

			// 2. Verify lease contention, 1s lease expiry takeover, and fencing against stale lease_1 commits.
			const lease1 = '00000000-0000-4000-8000-000000000101';
			const lease2 = '00000000-0000-4000-8000-000000000202';
			const lease3 = '00000000-0000-4000-8000-000000000303';

			runPsql(
				testDbUrl,
				`
				insert into public.donations (
					stripe_checkout_session_id,
					stripe_payment_intent_id,
					donation_account_id,
					recipient_type,
					recipient_display_name,
					connected_account_id,
					amount_total_cents,
					currency,
					donor_name,
					donor_email,
					status
				) values (
					null,
					'pi_fence_1',
					'main',
					'organization',
					'3 Feet Please',
					'acct_test_main',
					2500,
					'usd',
					'Taylor',
					'taylor@example.com',
					'pending'
				);
				`
			);

			const claim1 = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease1}', 'update', 1);`
				)
			);
			assert.equal(claim1.status, 'acquired');

			const busyClaim = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease2}', 'update', 60);`
				)
			);
			assert.equal(busyClaim.status, 'busy');
			assert.equal(busyClaim.active_operation, 'update');

			// Expire lease1 and let lease2 take over and commit revision 2 ($30).
			runPsql(testDbUrl, 'select pg_sleep(1.15);');

			const claim2 = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease2}', 'update', 60);`
				)
			);
			assert.equal(claim2.status, 'acquired');

			// Stale lease1 wakes up while lease2 is active -> renew, update, finalize, and release are all fenced off.
			const fencedRenewDuringActive = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.renew_donation_payment_intent_lease('pi_fence_1', '${lease1}', 60);`
				)
			);
			assert.equal(fencedRenewDuringActive.status, 'lease_lost');

			const fencedUpdateDuringActive = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.commit_donation_payment_intent_update('pi_fence_1', '${lease1}', 1, 5000, 'Stale', 'stale@example.com', 'stale', false);`
				)
			);
			assert.equal(fencedUpdateDuringActive.status, 'lease_lost');

			const staleRelease = runPsql(
				testDbUrl,
				`select public.release_donation_payment_intent_lease('pi_fence_1', '${lease1}');`
			);
			assert.equal(staleRelease, 'f');

			// lease2 commits revision 2 ($30) cleanly.
			const commit2 = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.commit_donation_payment_intent_update('pi_fence_1', '${lease2}', 2, 3000, 'Taylor', 'taylor@example.com', 'valid', true);`
				)
			);
			assert.equal(commit2.status, 'committed');
			assert.equal(commit2.donation.amount_total_cents, 3000);
			assert.equal(commit2.donation.payment_intent_update_revision, 2);

			// Even after lease2 cleared the lease, stale lease1 still fails fencing (`lease_lost`).
			const fencedAfterCommit = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.commit_donation_payment_intent_update('pi_fence_1', '${lease1}', 1, 5000, 'Stale', 'stale@example.com', 'stale', false);`
				)
			);
			assert.equal(fencedAfterCommit.status, 'lease_lost');
			assert.equal(fencedAfterCommit.current_revision, 2);

			// Finalize as paid under lease3, then verify paid status cannot be downgraded or updated.
			const claim3 = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease3}', 'finalize', 60);`
				)
			);
			assert.equal(claim3.status, 'acquired');

			const finalizePaid = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.commit_donation_payment_intent_finalization('pi_fence_1', '${lease3}', 'paid', 3000, 'usd', 'taylor@example.com', 'Taylor', 'valid', true, 2, '2026-12-01T15:00:00Z'::timestamptz, false);`
				)
			);
			assert.equal(finalizePaid.status, 'committed');
			assert.equal(finalizePaid.donation.status, 'paid');

			const postPaidUpdateClaim = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease1}', 'update', 60);`
				)
			);
			assert.equal(postPaidUpdateClaim.status, 'already_paid');

			const claimFinalizeAgain = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.claim_donation_payment_intent_lease('pi_fence_1', '${lease3}', 'finalize', 60);`
				)
			);
			assert.equal(claimFinalizeAgain.status, 'acquired');

			const noDowngrade = JSON.parse(
				runPsql(
					testDbUrl,
					`select public.commit_donation_payment_intent_finalization('pi_fence_1', '${lease3}', 'failed', 3000, 'usd', 'taylor@example.com', 'Taylor', null, null, null, null, false);`
				)
			);
			assert.equal(noDowngrade.status, 'committed');
			assert.equal(noDowngrade.donation.status, 'paid');
		} finally {
			runPsql(databaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test(
	'two independent server processes serialize interleaved updateDonationPaymentIntent and finalizeDonationByPaymentIntentId via PostgreSQL leases',
	{ skip: !databaseUrl },
	async () => {
		const { apiUrl, anonKey, serviceRoleKey } = getLocalSupabaseStatus();
		const runTag = `${process.pid}_${Date.now()}`;
		const intentIds = {
			updateThenFinalize: `pi_xproc_updfin_${runTag}`,
			finalizeThenUpdate: `pi_xproc_finupd_${runTag}`,
			abortThenRetry: `pi_xproc_abort_${runTag}`,
			expiredPreStripe: `pi_xproc_exp_${runTag}`
		};

		/**
		 * @type {Map<string, {
		 *   id: string,
		 *   client_secret: string,
		 *   status: string,
		 *   amount: number,
		 *   amount_received: number,
		 *   currency: string,
		 *   receipt_email: string,
		 *   metadata: Record<string, string>,
		 *   onRetrieve?: ((ctx: { workerId: string, pid: number }) => Promise<void>) | null,
		 *   onUpdate?: ((ctx: { workerId: string, pid: number, updateBody: any }) => Promise<void>) | null
		 * }>}
		 */
		const stripeIntents = new Map();
		/** @type {Array<{ workerId: string, pid: number, op: 'retrieve' | 'update', paymentIntentId: string, amount?: number, revision?: string }>} */
		const stripeEvents = [];
		/** @type {Array<{ workerId: string, pid: number, payload: any }>} */
		const sentEmails = [];

		const coordinatorServer = http.createServer(async (req, res) => {
			const chunks = [];
			for await (const chunk of req) {
				chunks.push(chunk);
			}
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (req.method === 'POST' && url.pathname.startsWith('/stripe/retrieve/')) {
				const paymentIntentId = decodeURIComponent(url.pathname.slice('/stripe/retrieve/'.length));
				const intent = stripeIntents.get(paymentIntentId);
				if (!intent) {
					res.writeHead(404, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'Unknown payment intent' }));
					return;
				}
				const retrieveSnapshot = {
					id: intent.id,
					client_secret: intent.client_secret,
					status: intent.status,
					amount: intent.amount,
					amount_received: intent.amount_received,
					currency: intent.currency,
					receipt_email: intent.receipt_email,
					latest_charge: null,
					metadata: { ...intent.metadata }
				};
				stripeEvents.push({
					workerId: body.workerId,
					pid: body.pid,
					op: 'retrieve',
					paymentIntentId
				});
				if (intent.onRetrieve) {
					await intent.onRetrieve({ workerId: body.workerId, pid: body.pid });
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify(retrieveSnapshot));
				return;
			}

			if (req.method === 'POST' && url.pathname.startsWith('/stripe/update/')) {
				const paymentIntentId = decodeURIComponent(url.pathname.slice('/stripe/update/'.length));
				const intent = stripeIntents.get(paymentIntentId);
				if (!intent) {
					res.writeHead(404, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'Unknown payment intent' }));
					return;
				}
				const updateBody = body.updateBody || {};
				if (intent.onUpdate) {
					await intent.onUpdate({
						workerId: body.workerId,
						pid: body.pid,
						updateBody
					});
				}
				intent.amount = Number(updateBody.amount ?? intent.amount);
				intent.receipt_email = String(updateBody.receipt_email ?? intent.receipt_email);
				intent.metadata = {
					...intent.metadata,
					...(updateBody.metadata || {})
				};
				stripeEvents.push({
					workerId: body.workerId,
					pid: body.pid,
					op: 'update',
					paymentIntentId,
					amount: intent.amount,
					revision: String(intent.metadata.update_revision || '')
				});
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						id: intent.id,
						client_secret: intent.client_secret,
						status: intent.status,
						amount: intent.amount,
						amount_received: intent.amount_received,
						currency: intent.currency,
						receipt_email: intent.receipt_email,
						metadata: { ...intent.metadata }
					})
				);
				return;
			}

			if (req.method === 'POST' && url.pathname === '/email-sink') {
				sentEmails.push({
					workerId: body.workerId,
					pid: body.pid,
					payload: body.payload
				});
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true }));
				return;
			}

			res.writeHead(404, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'Unknown coordinator route' }));
		});

		await new Promise((resolveListen) =>
			coordinatorServer.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const coordAddress = coordinatorServer.address();
		assert.ok(coordAddress && typeof coordAddress === 'object');
		const coordinatorOrigin = `http://127.0.0.1:${coordAddress.port}`;

		/** @type {Awaited<ReturnType<typeof spawnDonationServerWorker>> | null} */
		let workerA = null;
		/** @type {Awaited<ReturnType<typeof spawnDonationServerWorker>> | null} */
		let workerB = null;
		/** @type {Awaited<ReturnType<typeof spawnDonationServerWorker>> | null} */
		let shortLeaseWorkerA = null;

		const seedDonationRow = (paymentIntentId, amountCents) => {
			runPsql(
				databaseUrl,
				`
				insert into public.donations (
					stripe_checkout_session_id,
					stripe_payment_intent_id,
					donation_account_id,
					recipient_type,
					recipient_group_id,
					recipient_display_name,
					recipient_contact_email,
					connected_account_id,
					amount_total_cents,
					currency,
					donor_name,
					donor_email,
					donor_message,
					donor_requested_anonymity,
					status
				) values (
					null,
					'${paymentIntentId}',
					'main',
					'group',
					null,
					'Desert Spokes Coalition',
					'treasurer@example.org',
					'acct_connected_test',
					${amountCents},
					'usd',
					'Jordan Donor',
					'jordan@example.com',
					null,
					false,
					'pending'
				);
				`
			);
		};

		const readDonationRow = (paymentIntentId) =>
			JSON.parse(
				runPsql(
					databaseUrl,
					`select row_to_json(d)::text from public.donations d where d.stripe_payment_intent_id = '${paymentIntentId}';`
				)
			);

		try {
			[workerA, workerB] = await Promise.all([
				spawnDonationServerWorker({
					workerId: 'A',
					coordinatorOrigin,
					apiUrl,
					anonKey,
					serviceRoleKey
				}),
				spawnDonationServerWorker({
					workerId: 'B',
					coordinatorOrigin,
					apiUrl,
					anonKey,
					serviceRoleKey
				})
			]);

			assert.notEqual(workerA.pid, workerB.pid, 'Expected two distinct server OS processes');
			assert.notEqual(workerA.pid, process.pid);
			assert.notEqual(workerB.pid, process.pid);

			// =========================================================================
			// 1. Interleave in-flight update (Process A) with finalize (Process B)
			// =========================================================================
			seedDonationRow(intentIds.updateThenFinalize, 2500);
			const updateEntered1 = createDeferred();
			const releaseUpdate1 = createDeferred();
			stripeIntents.set(intentIds.updateThenFinalize, {
				id: intentIds.updateThenFinalize,
				client_secret: `${intentIds.updateThenFinalize}_secret`,
				status: 'requires_payment_method',
				amount: 2500,
				amount_received: 0,
				currency: 'usd',
				receipt_email: 'jordan@example.com',
				metadata: {
					recipient_type: 'group',
					recipient_name: 'Desert Spokes Coalition',
					donor_name: 'Jordan Donor',
					donor_email: 'jordan@example.com',
					donor_message: '',
					request_anonymity: '0',
					update_revision: '0'
				},
				onUpdate: async ({ workerId }) => {
					if (workerId === 'A') {
						updateEntered1.resolve();
						await releaseUpdate1.promise;
						// Immediately after the $65 update settles on Stripe, the intent succeeds at $65
						const record = stripeIntents.get(intentIds.updateThenFinalize);
						if (record) {
							record.status = 'succeeded';
							record.amount_received = 6500;
						}
					}
				}
			});

			const updatePromiseA = fetch(`${workerA.origin}/api/donations/update-payment-intent`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					paymentIntentId: intentIds.updateThenFinalize,
					clientSecret: `${intentIds.updateThenFinalize}_secret`,
					revision: 1,
					amount: 65,
					donorName: 'Jordan Donor',
					donorEmail: 'jordan@example.com',
					donorMessage: 'Cross-process tribute note',
					requestAnonymity: true
				})
			});

			await waitUntilEntered(updateEntered1.promise, updatePromiseA, 'Case 1 updatePromiseA');

			// While Process A holds the PostgreSQL lease mid-Stripe-update, Process B starts finalize!
			const finalizePromiseB = fetch(`${workerB.origin}/internal/finalize`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ paymentIntentId: intentIds.updateThenFinalize })
			});

			await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
			assert.equal(
				stripeEvents.filter(
					(ev) => ev.paymentIntentId === intentIds.updateThenFinalize && ev.workerId === 'B'
				).length,
				0,
				'Process B finalize must wait on Process A PostgreSQL lease before retrieving from Stripe'
			);

			releaseUpdate1.resolve();
			const [updateResA, finalizeResB] = await Promise.all([updatePromiseA, finalizePromiseB]);
			assert.equal(updateResA.status, 200);
			const updateJsonA = await updateResA.json();
			assert.deepEqual(updateJsonA, { ok: true, amountCents: 6500, revision: 1 });

			const finalizeJsonB = await finalizeResB.json();
			assert.equal(finalizeResB.status, 200, JSON.stringify(finalizeJsonB));
			assert.equal(finalizeJsonB.ok, true);
			assert.equal(finalizeJsonB.paid, true);

			const events1 = stripeEvents
				.filter((ev) => ev.paymentIntentId === intentIds.updateThenFinalize)
				.map((ev) => `${ev.workerId}:${ev.op}`);
			assert.deepEqual(events1, ['A:retrieve', 'A:update', 'B:retrieve']);

			const row1 = readDonationRow(intentIds.updateThenFinalize);
			assert.equal(row1.status, 'paid');
			assert.equal(row1.amount_total_cents, 6500);
			assert.equal(row1.payment_intent_update_revision, 1);
			assert.equal(row1.donor_requested_anonymity, true);
			assert.equal(row1.donor_message, 'Cross-process tribute note');
			assert.equal(row1.payment_intent_lease_id, null);
			assert.ok(row1.donor_receipt_sent_at);
			assert.ok(row1.recipient_notice_sent_at);

			const emails1 = sentEmails.filter((entry) =>
				String(entry.payload?.html || '').includes('$65.00')
			);
			assert.equal(emails1.length, 2, 'Expected 1 donor receipt and 1 recipient notification');
			const recipientEmail1 = emails1.find((entry) =>
				Array.isArray(entry.payload?.to)
					? entry.payload.to.includes('treasurer@example.org')
					: entry.payload?.to === 'treasurer@example.org'
			);
			assert.ok(recipientEmail1, 'Expected recipient notification email from Process B');
			assert.equal(recipientEmail1.workerId, 'B');
			assert.match(recipientEmail1.payload.text, /Anonymous donor \(privacy requested\)/);
			assert.doesNotMatch(recipientEmail1.payload.text, /Jordan Donor/);
			assert.doesNotMatch(recipientEmail1.payload.text, /jordan@example\.com/);
			assert.match(recipientEmail1.payload.text, /Cross-process tribute note/);

			// =========================================================================
			// 2. Interleave in-flight finalize (Process A) with late update (Process B)
			//    and concurrent finalize (Process B) -> 409 on update, 0 duplicate emails
			// =========================================================================
			sentEmails.length = 0;
			seedDonationRow(intentIds.finalizeThenUpdate, 4000);
			const finalizeEntered2 = createDeferred();
			const releaseFinalize2 = createDeferred();
			let retrieveCount2A = 0;
			stripeIntents.set(intentIds.finalizeThenUpdate, {
				id: intentIds.finalizeThenUpdate,
				client_secret: `${intentIds.finalizeThenUpdate}_secret`,
				status: 'succeeded',
				amount: 4000,
				amount_received: 4000,
				currency: 'usd',
				receipt_email: 'jordan@example.com',
				metadata: {
					recipient_type: 'group',
					recipient_name: 'Desert Spokes Coalition',
					donor_name: 'Jordan Donor',
					donor_email: 'jordan@example.com',
					donor_message: '',
					request_anonymity: '0',
					update_revision: '0'
				},
				onRetrieve: async ({ workerId }) => {
					if (workerId === 'A' && retrieveCount2A === 0) {
						retrieveCount2A += 1;
						finalizeEntered2.resolve();
						await releaseFinalize2.promise;
					}
				}
			});

			const finalizePromiseA2 = fetch(`${workerA.origin}/internal/finalize`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ paymentIntentId: intentIds.finalizeThenUpdate })
			});

			await waitUntilEntered(
				finalizeEntered2.promise,
				finalizePromiseA2,
				'Case 2 finalizePromiseA2'
			);

			// Concurrently hit Process B with BOTH a late $90 update AND a second finalize!
			const lateUpdatePromiseB2 = fetch(`${workerB.origin}/api/donations/update-payment-intent`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					paymentIntentId: intentIds.finalizeThenUpdate,
					clientSecret: `${intentIds.finalizeThenUpdate}_secret`,
					revision: 1,
					amount: 90,
					donorName: 'Late Mutation',
					donorEmail: 'jordan@example.com',
					donorMessage: 'Should be rejected',
					requestAnonymity: false
				})
			});
			const concurrentFinalizePromiseB2 = fetch(`${workerB.origin}/internal/finalize`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ paymentIntentId: intentIds.finalizeThenUpdate })
			});

			await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
			assert.equal(
				stripeEvents.filter(
					(ev) => ev.paymentIntentId === intentIds.finalizeThenUpdate && ev.workerId === 'B'
				).length,
				0,
				'Process B must wait on Process A finalize lease before calling Stripe'
			);

			releaseFinalize2.resolve();
			const [finalizeResA2, lateUpdateResB2, concurrentFinalizeResB2] = await Promise.all([
				finalizePromiseA2,
				lateUpdatePromiseB2,
				concurrentFinalizePromiseB2
			]);

			assert.equal(finalizeResA2.status, 200);
			assert.equal(lateUpdateResB2.status, 409);
			const lateUpdateJsonB2 = await lateUpdateResB2.json();
			assert.match(lateUpdateJsonB2.error, /already been completed/i);

			assert.equal(concurrentFinalizeResB2.status, 200);
			const concurrentFinalizeJsonB2 = await concurrentFinalizeResB2.json();
			assert.equal(concurrentFinalizeJsonB2.ok, true);
			assert.equal(concurrentFinalizeJsonB2.paid, true);

			assert.equal(
				stripeEvents.filter(
					(ev) => ev.paymentIntentId === intentIds.finalizeThenUpdate && ev.op === 'update'
				).length,
				0,
				'Late update on Process B must make 0 Stripe update calls'
			);
			assert.equal(
				sentEmails.length,
				2,
				'Concurrent finalization across Process A and Process B must send exactly 1 donor + 1 recipient email (0 duplicates)'
			);

			const row2 = readDonationRow(intentIds.finalizeThenUpdate);
			assert.equal(row2.status, 'paid');
			assert.equal(row2.amount_total_cents, 4000);
			assert.equal(row2.donor_name, 'Jordan Donor');
			assert.equal(row2.payment_intent_lease_id, null);

			// =========================================================================
			// 3. TCP-aborted in-flight update ($50, rev 1) on Process A interleaved with
			//    retry update ($25, rev 2) on Process B -> serialized [5000, 2500]
			// =========================================================================
			seedDonationRow(intentIds.abortThenRetry, 2500);
			const abortUpdateEntered3 = createDeferred();
			const releaseAbortUpdate3 = createDeferred();
			stripeIntents.set(intentIds.abortThenRetry, {
				id: intentIds.abortThenRetry,
				client_secret: `${intentIds.abortThenRetry}_secret`,
				status: 'requires_payment_method',
				amount: 2500,
				amount_received: 0,
				currency: 'usd',
				receipt_email: 'jordan@example.com',
				metadata: {
					recipient_type: 'group',
					recipient_name: 'Desert Spokes Coalition',
					donor_name: 'Jordan Donor',
					donor_email: 'jordan@example.com',
					donor_message: '',
					request_anonymity: '0',
					update_revision: '0'
				},
				onUpdate: async ({ workerId }) => {
					if (workerId === 'A') {
						abortUpdateEntered3.resolve();
						await releaseAbortUpdate3.promise;
					}
				}
			});

			const workerAUrl = new URL(`${workerA.origin}/api/donations/update-payment-intent`);
			const abortedSocketClosed = createDeferred();
			const rawReqA = http.request(
				{
					hostname: workerAUrl.hostname,
					port: Number(workerAUrl.port),
					path: workerAUrl.pathname,
					method: 'POST',
					headers: { 'content-type': 'application/json' }
				},
				(res) => {
					res.resume();
				}
			);
			rawReqA.on('error', () => {});
			rawReqA.on('close', () => abortedSocketClosed.resolve());
			rawReqA.end(
				JSON.stringify({
					paymentIntentId: intentIds.abortThenRetry,
					clientSecret: `${intentIds.abortThenRetry}_secret`,
					revision: 1,
					amount: 50,
					donorName: 'Jordan Donor',
					donorEmail: 'jordan@example.com',
					donorMessage: '',
					requestAnonymity: false
				})
			);

			await waitUntilEntered(abortUpdateEntered3.promise, null, 'Case 3 abortUpdateEntered3');
			rawReqA.destroy();
			await abortedSocketClosed.promise;

			// Immediately retry $25 (revision 2) on Process B while Process A's $50 Stripe write is still on the wire!
			const retryPromiseB3 = fetch(`${workerB.origin}/api/donations/update-payment-intent`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					paymentIntentId: intentIds.abortThenRetry,
					clientSecret: `${intentIds.abortThenRetry}_secret`,
					revision: 2,
					amount: 25,
					donorName: 'Jordan Donor',
					donorEmail: 'jordan@example.com',
					donorMessage: 'Reverted to 25',
					requestAnonymity: false
				})
			});

			await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
			assert.equal(
				stripeEvents.filter(
					(ev) => ev.paymentIntentId === intentIds.abortThenRetry && ev.workerId === 'B'
				).length,
				0,
				'Process B retry must wait until Process A finishes its in-flight $50 write and releases the DB lease'
			);

			releaseAbortUpdate3.resolve();
			const retryResB3 = await retryPromiseB3;
			assert.equal(retryResB3.status, 200);
			const retryJsonB3 = await retryResB3.json();
			assert.deepEqual(retryJsonB3, { ok: true, amountCents: 2500, revision: 2 });

			const writes3 = stripeEvents
				.filter((ev) => ev.paymentIntentId === intentIds.abortThenRetry && ev.op === 'update')
				.map((ev) => ({ workerId: ev.workerId, amount: ev.amount, revision: ev.revision }));
			assert.deepEqual(writes3, [
				{ workerId: 'A', amount: 5000, revision: '1' },
				{ workerId: 'B', amount: 2500, revision: '2' }
			]);

			const row3 = readDonationRow(intentIds.abortThenRetry);
			assert.equal(row3.amount_total_cents, 2500);
			assert.equal(row3.payment_intent_update_revision, 2);
			assert.equal(row3.donor_message, 'Reverted to 25');
			assert.equal(row3.payment_intent_lease_id, null);

			// =========================================================================
			// 4. Stalled pre-Stripe retrieve on short-lease Process A (1s TTL) whose lease
			//    expires while Process B commits revision 2 ($30) -> pre-Stripe renew
			//    fences Process A (409, 0 stale Stripe update calls)
			// =========================================================================
			shortLeaseWorkerA = await spawnDonationServerWorker({
				workerId: 'A_SHORT',
				coordinatorOrigin,
				apiUrl,
				anonKey,
				serviceRoleKey,
				leaseSeconds: 1
			});
			assert.notEqual(shortLeaseWorkerA.pid, workerB.pid);

			seedDonationRow(intentIds.expiredPreStripe, 2500);
			const retrieveEntered4 = createDeferred();
			const releaseRetrieve4 = createDeferred();
			stripeIntents.set(intentIds.expiredPreStripe, {
				id: intentIds.expiredPreStripe,
				client_secret: `${intentIds.expiredPreStripe}_secret`,
				status: 'requires_payment_method',
				amount: 2500,
				amount_received: 0,
				currency: 'usd',
				receipt_email: 'jordan@example.com',
				metadata: {
					recipient_type: 'group',
					recipient_name: 'Desert Spokes Coalition',
					donor_name: 'Jordan Donor',
					donor_email: 'jordan@example.com',
					donor_message: '',
					request_anonymity: '0',
					update_revision: '0'
				},
				onRetrieve: async ({ workerId }) => {
					if (workerId === 'A_SHORT') {
						retrieveEntered4.resolve();
						await releaseRetrieve4.promise;
					}
				}
			});

			const stalledPromiseA4 = fetch(
				`${shortLeaseWorkerA.origin}/api/donations/update-payment-intent`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						paymentIntentId: intentIds.expiredPreStripe,
						clientSecret: `${intentIds.expiredPreStripe}_secret`,
						revision: 1,
						amount: 80,
						donorName: 'Jordan Donor',
						donorEmail: 'jordan@example.com',
						donorMessage: 'Stale pre-Stripe worker',
						requestAnonymity: false
					})
				}
			);

			await waitUntilEntered(retrieveEntered4.promise, stalledPromiseA4, 'Case 4 stalledPromiseA4');
			// Wait past the 1s lease TTL so Process B takes over and commits revision 2 ($30)
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 1150));

			const takeoverResB4 = await fetch(`${workerB.origin}/api/donations/update-payment-intent`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					paymentIntentId: intentIds.expiredPreStripe,
					clientSecret: `${intentIds.expiredPreStripe}_secret`,
					revision: 2,
					amount: 30,
					donorName: 'Jordan Donor',
					donorEmail: 'jordan@example.com',
					donorMessage: 'Fresh worker B commit',
					requestAnonymity: false
				})
			});
			assert.equal(takeoverResB4.status, 200);
			assert.deepEqual(await takeoverResB4.json(), {
				ok: true,
				amountCents: 3000,
				revision: 2
			});

			// Now wake up stalled A_SHORT (note: its retrieve payload already captured pre-B revision '0' before awaiting!)
			releaseRetrieve4.resolve();
			const stalledResA4 = await stalledPromiseA4;
			assert.equal(stalledResA4.status, 409);

			const writes4 = stripeEvents
				.filter((ev) => ev.paymentIntentId === intentIds.expiredPreStripe && ev.op === 'update')
				.map((ev) => ({ workerId: ev.workerId, amount: ev.amount, revision: ev.revision }));
			assert.deepEqual(
				writes4,
				[{ workerId: 'B', amount: 3000, revision: '2' }],
				'Pre-Stripe lease renewal must block A_SHORT from dispatching a stale stripe.paymentIntents.update'
			);

			const row4 = readDonationRow(intentIds.expiredPreStripe);
			assert.equal(row4.amount_total_cents, 3000);
			assert.equal(row4.payment_intent_update_revision, 2);
			assert.equal(row4.donor_message, 'Fresh worker B commit');
			assert.equal(row4.payment_intent_lease_id, null);
		} finally {
			await Promise.all([workerA?.stop(), workerB?.stop(), shortLeaseWorkerA?.stop()]);
			await closeServer(coordinatorServer);
			const idList = Object.values(intentIds)
				.map((id) => `'${id}'`)
				.join(', ');
			runPsql(
				databaseUrl,
				`delete from public.donations where stripe_payment_intent_id in (${idList});`
			);
		}
	}
);
