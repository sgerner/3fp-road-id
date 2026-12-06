import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { resolveLocalSupabaseApiStatus } from '../../../scripts/test-db.mjs';
import {
	countGroupUpdateEmailRecipients,
	processQueuedGroupUpdateEmails,
	queueGroupUpdateEmailBatch
} from './groupNewsCore.js';

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'live local Supabase PostgREST (api.max_rows=1000) queues and delivers published group update to all >1,000 eligible members',
	{ skip: !databaseUrl },
	async (t) => {
		if (!databaseUrl) return;
		const parsedDbUrl = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));

		const apiStatus = resolveLocalSupabaseApiStatus(t);
		if (!apiStatus) {
			return;
		}

		const runSql = (sql) =>
			execFileSync('psql', [databaseUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const pidHex = (process.pid % 0xffff).toString(16).padStart(4, '0');
		const groupId = `99999999-${pidHex}-4999-8999-999999999901`;
		const postId = `99999999-${pidHex}-4999-8999-999999999902`;
		const ownerId = `99999999-${pidHex}-4999-8999-000000000000`;
		const groupSlug = `pagination-regression-${process.pid}`;
		const emailDomain = `aud-${process.pid}.example.org`;
		const eligibleCount = 1045;
		const expiredCount = 15;
		const totalSeededUsers = eligibleCount + expiredCount;

		const serviceSupabase = createClient(apiStatus.apiUrl, apiStatus.serviceRoleKey, {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		try {
			runSql(`
				insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
				values (
					'${ownerId}'::uuid,
					'owner@${emailDomain}',
					'authenticated',
					'authenticated',
					'{}'::jsonb,
					'{}'::jsonb,
					timezone('utc', now()),
					timezone('utc', now())
				)
				on conflict (id) do nothing;

				insert into public.profiles (user_id, email, full_name)
				values ('${ownerId}'::uuid, 'owner@${emailDomain}', 'Organizer Owner')
				on conflict (user_id) do update
				set email = excluded.email, full_name = excluded.full_name;

				insert into public.groups (id, slug, name, state_region, country, is_published)
				values ('${groupId}'::uuid, '${groupSlug}', 'Large Audience Cycling Club', 'AZ', 'US', true);

				insert into public.group_news_posts (
					id, group_id, slug, title, summary, body_markdown, is_private, published_at, created_by_user_id, updated_by_user_id
				)
				values (
					'${postId}'::uuid,
					'${groupId}'::uuid,
					'thousand-member-bulletin',
					'Thousand Member Bulletin',
					'Important route notice for all club members.',
					'Roadwork starts Monday on Mill Ave.',
					false,
					timezone('utc', now()),
					'${ownerId}'::uuid,
					'${ownerId}'::uuid
				);

				insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
				select
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					'rider-' || lpad(i::text, 4, '0') || '@${emailDomain}',
					'authenticated',
					'authenticated',
					'{}'::jsonb,
					'{}'::jsonb,
					timezone('utc', now()),
					timezone('utc', now())
				from generate_series(1, ${totalSeededUsers}) as g(i);

				insert into public.profiles (user_id, email, full_name)
				select
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					'rider-' || lpad(i::text, 4, '0') || '@${emailDomain}',
					'Rider ' || i::text
				from generate_series(1, ${totalSeededUsers}) as g(i)
				on conflict (user_id) do update
				set email = excluded.email, full_name = excluded.full_name;

				insert into public.group_memberships (id, group_id, user_id, status, started_at, ends_at, created_at)
				select
					('99999999-${pidHex}-4999-8200-' || lpad(to_hex(i), 12, '0'))::uuid,
					'${groupId}'::uuid,
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					case
						when i <= 850 then 'active'
						when i <= 975 then 'past_due'
						else 'cancelled'
					end,
					timezone('utc', now()) - interval '10 days',
					case
						when i <= ${eligibleCount} then null
						else timezone('utc', now()) - interval '1 day'
					end,
					timezone('utc', now()) - interval '10 days'
				from generate_series(1, ${totalSeededUsers}) as g(i);
			`);

			// Confirm live PostgREST enforces api.max_rows=1000 on unpaginated reads
			const { data: cappedRows, error: cappedErr } = await serviceSupabase
				.from('group_memberships')
				.select('id')
				.eq('group_id', groupId);
			assert.equal(cappedErr, null);
			assert.equal(cappedRows?.length, 1000);

			const audienceStatuses = ['active', 'past_due', 'cancelled'];
			const recipientCount = await countGroupUpdateEmailRecipients(serviceSupabase, groupId, {
				statuses: audienceStatuses
			});
			assert.equal(recipientCount, eligibleCount);

			const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
				group: {
					id: groupId,
					slug: groupSlug,
					name: 'Large Audience Cycling Club'
				},
				post: {
					id: postId,
					slug: 'thousand-member-bulletin',
					title: 'Thousand Member Bulletin',
					summary: 'Important route notice for all club members.',
					body_markdown: 'Roadwork starts Monday on Mill Ave.',
					is_private: false
				},
				requestedByUserId: ownerId,
				origin: 'https://3fp.org',
				audienceStatuses
			});
			assert.equal(queued.queuedCount, eligibleCount);
			assert.ok(queued.emailId);

			/** @type {Map<string, number>} */
			const deliveredCounts = new Map();
			let safetyTicks = 0;
			while (safetyTicks < 60) {
				safetyTicks += 1;
				const [workerA, workerB, workerC] = await Promise.all([
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					}),
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					}),
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					})
				]);
				if (workerA.processed + workerB.processed + workerC.processed === 0) break;
			}

			assert.equal(deliveredCounts.size, eligibleCount);
			for (const [email, count] of deliveredCounts.entries()) {
				assert.equal(count, 1, `expected exactly 1 live Postgres delivery for ${email}`);
			}
			assert.equal(deliveredCounts.get(`rider-0001@${emailDomain}`), 1);
			assert.equal(deliveredCounts.get(`rider-1000@${emailDomain}`), 1);
			assert.equal(deliveredCounts.get(`rider-1045@${emailDomain}`), 1);
			assert.equal(deliveredCounts.has(`rider-1046@${emailDomain}`), false);

			const { data: finalCampaign, error: campaignErr } = await serviceSupabase
				.from('group_membership_emails')
				.select('status,sent_count,failed_count')
				.eq('id', queued.emailId)
				.single();
			assert.equal(campaignErr, null);
			assert.equal(finalCampaign?.status, 'sent');
			assert.equal(finalCampaign?.sent_count, eligibleCount);
			assert.equal(finalCampaign?.failed_count, 0);
		} finally {
			runSql(`
				delete from public.groups where id = '${groupId}'::uuid;
				delete from auth.users
				where id = '${ownerId}'::uuid
					or id::text like '99999999-${pidHex}-4999-8100-%';
			`);
		}
	}
);
