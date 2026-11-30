import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import {
	claimMembershipPaymentTransition,
	completeMembershipPaymentTransition,
	markMembershipLoserReconciled,
	recordZeroMembershipTransition
} from './membershipPaymentTransitions.js';

/** @type {string} */
const databaseUrl = /** @type {any} */ (process.env.ACCOUNTING_TEST_DATABASE_URL);

test(
	'group_membership_payment_transitions enforces service_role-only access and serializes concurrent replacements in Postgres',
	{ skip: !databaseUrl },
	async () => {
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const name = `membership_transitions_test_${process.pid}`;
		const run = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			});

		run(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		run(databaseUrl, `create database ${name}`);
		url.pathname = `/${name}`;
		const testDbUrl = url.toString();

		const groupId = '00000000-0000-0000-0000-000000000010';
		const membershipId = '00000000-0000-0000-0000-000000000020';
		const userId = '00000000-0000-0000-0000-000000000030';
		const tierId = '00000000-0000-0000-0000-000000000040';

		try {
			run(
				testDbUrl,
				`
				create extension if not exists pgcrypto;
				create schema if not exists auth;
				create table auth.users (
					id uuid primary key
				);
				grant usage on schema public to anon, authenticated, service_role;
				create table public.groups (
					id uuid primary key,
					slug text unique not null
				);
				create table public.group_membership_tiers (
					id uuid primary key
				);
				create table public.group_memberships (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					user_id uuid not null references auth.users(id) on delete cascade,
					status text not null default 'active',
					created_at timestamptz not null default now()
				);
				create table public.group_membership_billing (
					membership_id uuid primary key references public.group_memberships(id) on delete cascade,
					stripe_subscription_id text
				);
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, slug) values ('${groupId}', 'test-group');
				insert into public.group_membership_tiers (id) values ('${tierId}');
				insert into public.group_memberships (id, group_id, user_id, status)
				values ('${membershipId}', '${groupId}', '${userId}', 'active');
				insert into public.group_membership_billing (membership_id, stripe_subscription_id)
				values ('${membershipId}', 'sub_pred_1');

				${fs.readFileSync('supabase/migrations/20261130120000_serialize_membership_billing_replacements.sql', 'utf8')}
				`
			);

			// 1. Verify anon and authenticated roles cannot read/write table or execute any of the 4 RPCs
			for (const role of ['anon', 'authenticated']) {
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select count(*) from public.group_membership_payment_transitions;`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.claim_group_membership_payment_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_payment_key := 'sub:unauth',
								p_billing_type := 'recurring'
							);`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.complete_group_membership_payment_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_payment_key := 'sub:unauth'
							);`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.mark_group_membership_loser_reconciled(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_payment_key := 'sub:unauth',
								p_reconciliation_action := 'refunded'
							);`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.record_group_membership_zero_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid
							);`
						),
					/permission denied/
				);
			}

			// Thin service_role RPC client backed by real psql sessions for end-to-end JS -> SQL testing
			const toSqlLiteral = (val) => {
				if (val === null || val === undefined) return 'null';
				if (typeof val === 'boolean') return val ? 'true' : 'false';
				if (typeof val === 'number') return String(val);
				return `'${String(val).replaceAll("'", "''")}'`;
			};
			const paramCasts = {
				p_group_id: '::uuid',
				p_user_id: '::uuid',
				p_membership_id: '::uuid',
				p_tier_id: '::uuid',
				p_expected_predecessor_seq: '::bigint',
				p_amount_cents: '::integer',
				p_force_loser: '::boolean'
			};
			const pgServiceSupabase = {
				rpc(fnName, params) {
					return new Promise((resolve) => {
						const namedArgs = Object.entries(params)
							.map(
								([key, value]) => `${key} := ${toSqlLiteral(value)}${paramCasts[key] || '::text'}`
							)
							.join(', ');
						const child = execFile(
							'psql',
							[testDbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
							{ encoding: 'utf8' },
							(err, stdout, stderr) => {
								if (err) {
									resolve({ data: null, error: { message: stderr || err.message } });
									return;
								}
								resolve({ data: JSON.parse(stdout.trim()), error: null });
							}
						);
						child.stdin?.end(`set role service_role; select public.${fnName}(${namedArgs});`);
					});
				}
			};

			// 2. Concurrent psql claims under service_role elect exactly one winner_pending and one loser_pending
			const [claim1, claim2] = await Promise.all([
				claimMembershipPaymentTransition(pgServiceSupabase, {
					groupId,
					userId,
					paymentKey: 'sub:sub_race_1',
					billingType: 'recurring',
					stripeSubscriptionId: 'sub_race_1',
					stripePaymentIntentId: 'pi_race_1',
					expectedPredecessorSubId: 'sub_pred_1',
					expectedPredecessorSeq: 0,
					tierId,
					intervalUnit: 'month',
					amountCents: 1500
				}),
				claimMembershipPaymentTransition(pgServiceSupabase, {
					groupId,
					userId,
					paymentKey: 'sub:sub_race_2',
					billingType: 'recurring',
					stripeSubscriptionId: 'sub_race_2',
					stripePaymentIntentId: 'pi_race_2',
					expectedPredecessorSubId: 'sub_pred_1',
					expectedPredecessorSeq: 0,
					tierId,
					intervalUnit: 'month',
					amountCents: 2500
				})
			]);

			const outcomes = [claim1.outcome, claim2.outcome].sort();
			assert.deepEqual(outcomes, ['loser_pending', 'winner_pending']);
			const winnerClaim = claim1.outcome === 'winner_pending' ? claim1 : claim2;
			const loserClaim = claim1.outcome === 'loser_pending' ? claim1 : claim2;
			assert.equal(winnerClaim.transition.observed_predecessor_sub_id, 'sub_pred_1');
			assert.equal(loserClaim.reason, 'concurrent_winner_pending');

			// 3. Zero-payment transition conflicts while winner_pending is active
			const zeroBlocked = await recordZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				membershipId,
				observedPredecessorSubId: 'sub_pred_1',
				tierId
			});
			assert.equal(zeroBlocked.ok, false);
			assert.equal(zeroBlocked.reason, 'winner_pending_conflict');

			// 4. Complete winner (and verify idempotent replay) and reconcile loser
			const winningSub = winnerClaim.transition.stripe_subscription_id;
			run(
				testDbUrl,
				`update public.group_membership_billing set stripe_subscription_id = '${winningSub}' where membership_id = '${membershipId}';`
			);
			const completedFirst = await completeMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: winnerClaim.transition.payment_key,
				membershipId
			});
			assert.equal(completedFirst.ok, true);
			assert.equal(completedFirst.already_completed, false);

			const completedReplay = await completeMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: winnerClaim.transition.payment_key,
				membershipId
			});
			assert.equal(completedReplay.ok, true);
			assert.equal(completedReplay.already_completed, true);

			const reconciledLoser = await markMembershipLoserReconciled(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: loserClaim.transition.payment_key,
				reconciliationAction: 'canceled_and_refunded',
				stripeRefundId: 're_pg_1'
			});
			assert.equal(reconciledLoser.ok, true);
			assert.equal(reconciledLoser.reconciled, true);

			// 5. Historical predecessor replay returns superseded_historical_winner, while stale late replacement becomes loser_pending
			const historicalReplay = await claimMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: 'sub:sub_pred_1',
				billingType: 'recurring',
				stripeSubscriptionId: 'sub_pred_1',
				stripePaymentIntentId: 'pi_pred_1'
			});
			assert.equal(historicalReplay.outcome, 'superseded_historical_winner');

			const staleLateClaim = await claimMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: 'sub:sub_stale_late',
				billingType: 'recurring',
				stripeSubscriptionId: 'sub_stale_late',
				stripePaymentIntentId: 'pi_stale_late',
				expectedPredecessorSubId: 'sub_pred_1',
				expectedPredecessorSeq: 0,
				tierId,
				intervalUnit: 'month',
				amountCents: 1500
			});
			assert.equal(staleLateClaim.outcome, 'loser_pending');
			assert.equal(staleLateClaim.reason, 'predecessor_seq_mismatch');

			// 6. Downgrade to zero-payment tier advances transition_seq cleanly
			run(
				testDbUrl,
				`update public.group_membership_billing set stripe_subscription_id = null where membership_id = '${membershipId}';`
			);
			const zeroSuccess = await recordZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				membershipId,
				observedPredecessorSubId: winningSub,
				tierId
			});
			assert.equal(zeroSuccess.ok, true);
			assert.equal(zeroSuccess.transition.transition_seq, 2);
		} finally {
			run(databaseUrl, `drop database ${name} with (force)`);
		}
	}
);
