import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import {
	claimMembershipPaymentTransition,
	completeMembershipPaymentTransition,
	finalizeZeroMembershipTransition,
	reconcileLosingMembershipPayment,
	releaseZeroMembershipTransition,
	reserveZeroMembershipTransition
} from './membershipPaymentTransitions.js';

/** @type {string} */
const databaseUrl = /** @type {any} */ (process.env.ACCOUNTING_TEST_DATABASE_URL);

test(
	'group_membership_payment_transitions enforces service_role-only access and serializes paid and zero replacements atomically in Postgres',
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
		const freeTierId = '00000000-0000-0000-0000-000000000041';
		const applicationId = '00000000-0000-0000-0000-000000000050';
		const tierChangeReqId = '00000000-0000-0000-0000-000000000060';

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
				create table public.group_membership_applications (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					user_id uuid not null references auth.users(id) on delete cascade,
					status text not null default 'approved',
					updated_at timestamptz not null default now()
				);
				create table public.group_memberships (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					user_id uuid not null references auth.users(id) on delete cascade,
					tier_id uuid references public.group_membership_tiers(id) on delete set null,
					status text not null default 'active',
					source text not null default 'online',
					started_at timestamptz not null default now(),
					renews_at timestamptz,
					ends_at timestamptz,
					cancel_at_period_end boolean not null default false,
					interval_unit text,
					contribution_amount_cents integer not null default 0,
					contact_full_name text,
					contact_email text,
					contact_phone text,
					created_by_owner_id uuid,
					created_from_application_id uuid references public.group_membership_applications(id) on delete set null,
					created_at timestamptz not null default now(),
					updated_at timestamptz not null default now()
				);
				create table public.group_membership_billing (
					id uuid primary key default gen_random_uuid(),
					membership_id uuid unique not null references public.group_memberships(id) on delete cascade,
					stripe_customer_id text,
					stripe_subscription_id text,
					stripe_price_id text,
					last_payment_status text,
					next_billing_at timestamptz,
					created_at timestamptz not null default now(),
					updated_at timestamptz not null default now()
				);
				create table public.group_membership_tier_change_requests (
					id uuid primary key default gen_random_uuid(),
					membership_id uuid not null references public.group_memberships(id) on delete cascade,
					requested_tier_id uuid not null references public.group_membership_tiers(id) on delete cascade,
					status text not null default 'pending',
					updated_at timestamptz not null default now()
				);
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, slug) values ('${groupId}', 'test-group');
				insert into public.group_membership_tiers (id) values ('${tierId}'), ('${freeTierId}');
				insert into public.group_membership_applications (id, group_id, user_id, status)
				values ('${applicationId}', '${groupId}', '${userId}', 'approved');
				insert into public.group_memberships (id, group_id, user_id, tier_id, status, interval_unit, contribution_amount_cents)
				values ('${membershipId}', '${groupId}', '${userId}', '${tierId}', 'active', 'month', 1500);
				insert into public.group_membership_billing (membership_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, last_payment_status)
				values ('${membershipId}', 'cus_pg_1', 'sub_pred_1', 'price_pg_1', 'paid');
				insert into public.group_membership_tier_change_requests (id, membership_id, requested_tier_id, status)
				values ('${tierChangeReqId}', '${membershipId}', '${freeTierId}', 'pending');

				${fs.readFileSync('supabase/migrations/20261202061000_serialize_membership_billing_replacements.sql', 'utf8')}
				`
			);

			// 0. Migration-before-code ordering: pre-cutover `main` CRUD on group_memberships and group_membership_billing
			//    continues to work identically after applying the additive migration before rolling out updated app code.
			const preCutoverUserId = '00000000-0000-0000-0000-000000000031';
			const preCutoverMembershipId = '00000000-0000-0000-0000-000000000021';
			const preCutoverCheck = run(
				testDbUrl,
				`
				insert into auth.users (id) values ('${preCutoverUserId}');
				grant usage on schema auth to service_role;
				grant select on auth.users, public.groups, public.group_membership_tiers to service_role;
				grant select, insert, update, delete on
					public.group_memberships,
					public.group_membership_billing,
					public.group_membership_applications,
					public.group_membership_tier_change_requests
				to service_role;
				set role service_role;
				insert into public.group_memberships (id, group_id, user_id, status)
				values ('${preCutoverMembershipId}', '${groupId}', '${preCutoverUserId}', 'active');
				insert into public.group_membership_billing (membership_id, stripe_subscription_id)
				values ('${preCutoverMembershipId}', 'sub_pre_cutover_1');
				update public.group_membership_billing
				set stripe_subscription_id = 'sub_pre_cutover_2'
				where membership_id = '${preCutoverMembershipId}';
				select m.status || ':' || b.stripe_subscription_id
				from public.group_memberships m
				join public.group_membership_billing b on b.membership_id = m.id
				where m.id = '${preCutoverMembershipId}';
				delete from public.group_memberships where id = '${preCutoverMembershipId}';
				`
			).trim();
			assert.equal(preCutoverCheck, 'active:sub_pre_cutover_2');
			assert.equal(
				run(
					testDbUrl,
					`set role service_role; select count(*) from public.group_membership_payment_transitions;`
				).trim(),
				'0'
			);

			// 1. Verify anon and authenticated roles cannot read/write table or execute any of the 6 RPCs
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
							`set role ${role}; select public.reserve_group_membership_zero_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_tier_id := '${freeTierId}'::uuid
							);`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.release_group_membership_zero_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_payment_key := 'zero:unauth'
							);`
						),
					/permission denied/
				);
				assert.throws(
					() =>
						run(
							testDbUrl,
							`set role ${role}; select public.finalize_group_membership_zero_transition(
								p_group_id := '${groupId}'::uuid,
								p_user_id := '${userId}'::uuid,
								p_payment_key := 'zero:unauth',
								p_tier_id := '${freeTierId}'::uuid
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
				p_application_id: '::uuid',
				p_expected_predecessor_seq: '::bigint',
				p_amount_cents: '::integer',
				p_force_loser: '::boolean',
				p_is_one_time: '::boolean',
				p_renews_at: '::timestamptz'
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

			// 3. Zero-payment reservation conflicts while paid winner_pending is active
			const zeroBlocked = await reserveZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				tierId: freeTierId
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

			// Reconcile the concurrent loser end-to-end via reconcileLosingMembershipPayment against real Postgres:
			// First simulate a partial refund (600 cents of loserAmountCents), confirming loser_pending + last_error persist;
			// then retry to refund the exact remainder, transition to loser_reconciled, and verify idempotent replay.
			const loserSubId = loserClaim.transition.stripe_subscription_id;
			const loserPiId = loserClaim.transition.stripe_payment_intent_id;
			const loserAmountCents = loserClaim.transition.amount_cents;
			/** @type {Array<{ id: string, amount: number, status: string }>} */
			const recordedLoserRefunds = [];
			let forcePartialFirstAttempt = true;
			let subCancelCount = 0;

			const mockLoserStripe = {
				paymentIntents: {
					retrieve: async (id) => ({
						id,
						status: 'succeeded',
						amount: loserAmountCents,
						amount_received: loserAmountCents
					})
				},
				refunds: {
					list: async () => ({
						data: [...recordedLoserRefunds],
						has_more: false
					}),
					create: async (params) => {
						const createdAmount = forcePartialFirstAttempt ? 600 : params.amount;
						forcePartialFirstAttempt = false;
						const refund = {
							id: `re_pg_${recordedLoserRefunds.length + 1}`,
							amount: createdAmount,
							status: 'succeeded'
						};
						recordedLoserRefunds.push(refund);
						return refund;
					}
				}
			};
			const cancelSubStub = async () => {
				subCancelCount += 1;
				return { alreadyCanceled: subCancelCount > 1 };
			};

			const partialLoserOutcome = await reconcileLosingMembershipPayment({
				serviceSupabase: pgServiceSupabase,
				stripe: mockLoserStripe,
				stripeAccountId: 'acct_pg_test',
				cancelStripeSubscriptionSafely: cancelSubStub,
				groupId,
				userId,
				paymentKey: loserClaim.transition.payment_key,
				transition: loserClaim.transition,
				subscriptionId: loserSubId,
				paymentIntentId: loserPiId,
				amountCents: loserAmountCents
			});
			assert.equal(partialLoserOutcome.ok, false);
			if (!partialLoserOutcome.ok) {
				assert.equal(partialLoserOutcome.retryable, true);
				assert.match(partialLoserOutcome.error, /Duplicate refund incomplete/);
			}

			const persistedPendingRow = JSON.parse(
				run(
					testDbUrl,
					`set role service_role; select row_to_json(t) from public.group_membership_payment_transitions t where payment_key = '${loserClaim.transition.payment_key}';`
				).trim()
			);
			assert.equal(persistedPendingRow.resolution, 'loser_pending');
			assert.equal(persistedPendingRow.stripe_refund_id, 're_pg_1');
			assert.match(persistedPendingRow.last_error, /Duplicate refund incomplete/);

			const retryPendingClaim = await claimMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: loserClaim.transition.payment_key,
				billingType: 'recurring',
				stripeSubscriptionId: loserSubId,
				stripePaymentIntentId: loserPiId,
				expectedPredecessorSubId: 'sub_pred_1',
				expectedPredecessorSeq: 0,
				tierId,
				intervalUnit: 'month',
				amountCents: loserAmountCents
			});
			assert.equal(retryPendingClaim.outcome, 'loser_pending');

			const reconciledLoser = await reconcileLosingMembershipPayment({
				serviceSupabase: pgServiceSupabase,
				stripe: mockLoserStripe,
				stripeAccountId: 'acct_pg_test',
				cancelStripeSubscriptionSafely: cancelSubStub,
				groupId,
				userId,
				paymentKey: loserClaim.transition.payment_key,
				transition: retryPendingClaim.transition,
				subscriptionId: loserSubId,
				paymentIntentId: loserPiId,
				amountCents: loserAmountCents
			});
			assert.equal(reconciledLoser.ok, true);
			if (reconciledLoser.ok) {
				assert.equal(reconciledLoser.reconciliation_action, 'canceled_and_refunded');
				assert.equal(reconciledLoser.stripe_refund_id, 're_pg_2');
			}
			assert.deepEqual(
				recordedLoserRefunds.map((r) => r.amount),
				[600, loserAmountCents - 600]
			);

			const replayReconciledClaim = await claimMembershipPaymentTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: loserClaim.transition.payment_key,
				billingType: 'recurring',
				stripeSubscriptionId: loserSubId,
				stripePaymentIntentId: loserPiId,
				expectedPredecessorSubId: 'sub_pred_1',
				expectedPredecessorSeq: 0,
				tierId,
				intervalUnit: 'month',
				amountCents: loserAmountCents
			});
			assert.equal(replayReconciledClaim.outcome, 'already_reconciled_loser');
			assert.equal(replayReconciledClaim.transition.reconciliation_action, 'canceled_and_refunded');
			assert.equal(replayReconciledClaim.transition.stripe_refund_id, 're_pg_2');
			assert.equal(replayReconciledClaim.transition.last_error, null);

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

			// 6. Release unfinalized zero reservation when Stripe cancel fails before canceling
			const abortedZero = await reserveZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				tierId: freeTierId
			});
			assert.equal(abortedZero.ok, true);
			assert.equal(abortedZero.observed_predecessor_sub_id, winningSub);
			const releaseRes = await releaseZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: abortedZero.transition.payment_key
			});
			assert.equal(releaseRes.ok, true);
			assert.equal(releaseRes.released, true);

			// 7. Parallel psql contention between zero reservation and paid claim:
			//    Reserve zero first -> concurrent paid claim MUST become loser_pending (`concurrent_winner_pending`),
			//    and defense-in-depth `predecessor_changed` guard refuses to null an unexpected subscription!
			const zeroReserved = await reserveZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				tierId: freeTierId
			});
			assert.equal(zeroReserved.ok, true);
			assert.equal(zeroReserved.reused, false);
			assert.equal(zeroReserved.observed_predecessor_sub_id, winningSub);

			const [zeroDoubleSubmit, paidDuringZero] = await Promise.all([
				reserveZeroMembershipTransition(pgServiceSupabase, {
					groupId,
					userId,
					tierId: freeTierId
				}),
				claimMembershipPaymentTransition(pgServiceSupabase, {
					groupId,
					userId,
					paymentKey: 'sub:sub_during_zero',
					billingType: 'recurring',
					stripeSubscriptionId: 'sub_during_zero',
					stripePaymentIntentId: 'pi_during_zero',
					expectedPredecessorSubId: winningSub,
					expectedPredecessorSeq: 1,
					tierId,
					intervalUnit: 'month',
					amountCents: 2000
				})
			]);
			assert.equal(zeroDoubleSubmit.ok, true);
			assert.equal(zeroDoubleSubmit.reused, true);
			assert.equal(zeroDoubleSubmit.transition.payment_key, zeroReserved.transition.payment_key);
			assert.equal(paidDuringZero.outcome, 'loser_pending');
			assert.equal(paidDuringZero.reason, 'concurrent_winner_pending');

			// Defense-in-depth: if billing points at an unexpected subscription, finalize_group_membership_zero_transition
			// aborts with `predecessor_changed` without overwriting stripe_subscription_id!
			run(
				testDbUrl,
				`update public.group_membership_billing set stripe_subscription_id = 'sub_unexpected_out_of_band' where membership_id = '${membershipId}';`
			);
			const blockedFinalize = await finalizeZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: zeroReserved.transition.payment_key,
				tierId: freeTierId
			});
			assert.equal(blockedFinalize.ok, false);
			assert.equal(blockedFinalize.reason, 'predecessor_changed');
			assert.equal(
				run(
					testDbUrl,
					`select stripe_subscription_id from public.group_membership_billing where membership_id = '${membershipId}';`
				).trim(),
				'sub_unexpected_out_of_band'
			);
			run(
				testDbUrl,
				`update public.group_membership_billing set stripe_subscription_id = '${winningSub}' where membership_id = '${membershipId}';`
			);

			// 8. Transactional atomicity of finalize_group_membership_zero_transition on mid-RPC failure:
			//    Install a temporary trigger on group_memberships that raises AFTER billing and tier_change_requests
			//    are updated inside the RPC, proving PostgreSQL rolls back ALL writes and preserves zero winner_pending.
			run(
				testDbUrl,
				`
				create or replace function public.temp_fail_membership_update()
				returns trigger
				language plpgsql
				as $$
				begin
					raise exception 'simulated mid-transaction crash in finalize_zero';
				end;
				$$;
				create trigger trg_temp_fail_membership_update
					before update on public.group_memberships
					for each row execute function public.temp_fail_membership_update();
				`
			);

			await assert.rejects(
				() =>
					finalizeZeroMembershipTransition(pgServiceSupabase, {
						groupId,
						userId,
						paymentKey: zeroReserved.transition.payment_key,
						tierId: freeTierId,
						renewsAt: '2026-12-31T00:00:00.000Z',
						applicationId,
						contactColumns: {
							contact_full_name: 'Riley Rider',
							contact_email: 'riley@example.org',
							contact_phone: '555-0144'
						}
					}),
				/simulated mid-transaction crash in finalize_zero/
			);

			// Prove 100% atomic rollback across billing, tier_change_requests, applications, memberships, and transitions!
			const postCrashState = JSON.parse(
				run(
					testDbUrl,
					`
					select json_build_object(
						'sub_id', (select stripe_subscription_id from public.group_membership_billing where membership_id = '${membershipId}'),
						'tier_id', (select tier_id from public.group_memberships where id = '${membershipId}'),
						'req_status', (select status from public.group_membership_tier_change_requests where id = '${tierChangeReqId}'),
						'app_status', (select status from public.group_membership_applications where id = '${applicationId}'),
						'zero_resolution', (select resolution from public.group_membership_payment_transitions where payment_key = '${zeroReserved.transition.payment_key}')
					);
					`
				).trim()
			);
			assert.deepEqual(postCrashState, {
				sub_id: winningSub,
				tier_id: tierId,
				req_status: 'pending',
				app_status: 'approved',
				zero_resolution: 'winner_pending'
			});

			// Drop trigger and retry -> all 5 tables commit atomically in one transaction and advance transition_seq to 2
			run(
				testDbUrl,
				`
				drop trigger trg_temp_fail_membership_update on public.group_memberships;
				drop function public.temp_fail_membership_update();
				`
			);

			const zeroSuccess = await finalizeZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: zeroReserved.transition.payment_key,
				tierId: freeTierId,
				renewsAt: '2026-12-31T00:00:00.000Z',
				applicationId,
				contactColumns: {
					contact_full_name: 'Riley Rider',
					contact_email: 'riley@example.org',
					contact_phone: '555-0144'
				}
			});
			assert.equal(zeroSuccess.ok, true);
			assert.equal(zeroSuccess.already_recorded ?? zeroSuccess.already_completed, false);
			assert.equal(zeroSuccess.action, 'changed_immediately');
			assert.equal(zeroSuccess.superseded_subscription_id, winningSub);
			assert.equal(zeroSuccess.transition.transition_seq, 2);
			assert.equal(zeroSuccess.membership.tier_id, freeTierId);
			assert.equal(zeroSuccess.membership.contribution_amount_cents, 0);
			assert.equal(zeroSuccess.membership.contact_full_name, 'Riley Rider');

			const postCommitState = JSON.parse(
				run(
					testDbUrl,
					`
					select json_build_object(
						'sub_id', (select stripe_subscription_id from public.group_membership_billing where membership_id = '${membershipId}'),
						'payment_status', (select last_payment_status from public.group_membership_billing where membership_id = '${membershipId}'),
						'tier_id', (select tier_id from public.group_memberships where id = '${membershipId}'),
						'req_status', (select status from public.group_membership_tier_change_requests where id = '${tierChangeReqId}'),
						'app_status', (select status from public.group_membership_applications where id = '${applicationId}'),
						'zero_resolution', (select resolution from public.group_membership_payment_transitions where payment_key = '${zeroReserved.transition.payment_key}')
					);
					`
				).trim()
			);
			assert.deepEqual(postCommitState, {
				sub_id: null,
				payment_status: 'canceled',
				tier_id: freeTierId,
				req_status: 'cancelled',
				app_status: 'completed',
				zero_resolution: 'winner_completed'
			});

			// Idempotent replay of finalizeZeroMembershipTransition returns already_completed: true
			const zeroReplay = await finalizeZeroMembershipTransition(pgServiceSupabase, {
				groupId,
				userId,
				paymentKey: zeroReserved.transition.payment_key,
				tierId: freeTierId
			});
			assert.equal(zeroReplay.ok, true);
			assert.equal(zeroReplay.already_completed, true);
			assert.equal(zeroReplay.action, 'changed_immediately');
		} finally {
			run(databaseUrl, `drop database ${name} with (force)`);
		}
	}
);
