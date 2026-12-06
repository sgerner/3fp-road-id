import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'PostgreSQL 17 verifies atomic merch checkout RPCs, pg_proc service_role ACLs, merch_guest_order_tokens RLS, and rollout readiness DB check',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const { inspectMerchDatabaseReadiness } =
			await import('../../../scripts/check-merch-rollout-readiness.mjs');
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `merch_checkout_rpc_guard_${process.pid}`;

		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const runSync = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		runSync(
			databaseUrl,
			readFileSync(resolve(ROOT_DIR, 'supabase/tests/bootstrap_roles.sql'), 'utf8')
		);
		runSync(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		try {
			runSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto;
				create extension if not exists "uuid-ossp" with schema extensions;
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create or replace function auth.uid() returns uuid language sql stable as $$
					select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
				$$;
				create table public.profiles (
					user_id uuid primary key,
					admin boolean not null default false
				);
				create table public.groups (
					id uuid primary key
				);
				create or replace function public.is_admin() returns boolean language sql stable as $$
					select coalesce((select admin from public.profiles where user_id = auth.uid()), false);
				$$;
				`
			);
			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20260305074105_create_merch_store_tables.sql'),
					'utf8'
				)
			);
			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20260308053629_create_merch_partner_accounts.sql'),
					'utf8'
				)
			);
			runSync(
				testDbUrl,
				`
				alter table public.merch_orders
					add column if not exists manual_shipping_method_id uuid references public.merch_fulfillment_methods(id) on delete set null,
					add column if not exists manual_shipping_snapshot jsonb not null default '{}'::jsonb,
					add column if not exists manual_shipping_fee_cents integer not null default 0 check (manual_shipping_fee_cents >= 0),
					add column if not exists printful_shipping_option_id text,
					add column if not exists printful_shipping_snapshot jsonb not null default '{}'::jsonb,
					add column if not exists printful_shipping_fee_cents integer not null default 0 check (printful_shipping_fee_cents >= 0),
					add column if not exists shipping_breakdown jsonb not null default '{}'::jsonb;
				`
			);

			// Before 20261202235000 + 20261202235100 are applied, inspectMerchDatabaseReadiness must report missing schema/RPCs
			const preMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(preMigrationCheck.ok, false);
			assert.ok(
				preMigrationCheck.errors.some((msg) => msg.includes('merch_guest_order_tokens')),
				'Expected pre-migration readiness check to report missing merch_guest_order_tokens'
			);

			runSync(
				testDbUrl,
				readFileSync(
					resolve(
						ROOT_DIR,
						'supabase/migrations/20261202235000_harden_merch_checkout_and_reconciliation.sql'
					),
					'utf8'
				)
			);

			// Partial rollout skew (checkout applied without durable refund migration) must still fail closed
			const partialMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(partialMigrationCheck.ok, false);
			assert.ok(
				partialMigrationCheck.errors.some((msg) => msg.includes('claim_merch_order_refund')),
				'Expected partial migration readiness check to report missing claim_merch_order_refund'
			);

			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20261202235100_durable_merch_refund_claims.sql'),
					'utf8'
				)
			);

			// After both 20261202235000 and 20261202235100 are applied, inspectMerchDatabaseReadiness verifies table RLS, columns, trigger, and service_role-only pg_proc ACLs across all 13 functions
			const postMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(postMigrationCheck.ok, true, postMigrationCheck.errors.join('; '));

			runSync(
				testDbUrl,
				readFileSync(resolve(ROOT_DIR, 'supabase/tests/merch_checkout_integrity.sql'), 'utf8')
			);
		} finally {
			runSync(databaseUrl, `drop database if exists ${dbName} with (force)`);
		}
	}
);
