import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { resolveLocalSupabaseApiStatus } from '../../../scripts/test-db.mjs';

import { buildImmediateBroadcastRecordPayload } from '../volunteer/attendance-workflows.js';
import { rescheduleShiftActionCore, uncancelShiftActionCore } from './volunteerShiftActionsCore.js';

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'PostgreSQL volunteer_email_type enum, RLS policies, and shift transition triggers support custom inactive broadcasts and cross-role reschedules without new migrations',
	{ skip: !databaseUrl },
	() => {
		assert.ok(databaseUrl);
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

		const run = (sql) =>
			execFileSync('psql', [databaseUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			});

		const hasVolunteerSchema =
			run("select to_regclass('public.volunteer_event_emails') is not null;").trim() === 't';
		assert.equal(
			hasVolunteerSchema,
			true,
			'Expected local Supabase PostgreSQL schema with volunteer_event_emails applied'
		);

		const payload = buildImmediateBroadcastRecordPayload({
			eventId: '00000000-0000-4000-8000-000000009101',
			subject: 'Gate 2 Check-In Open',
			body: 'Report to Gate 2 for vests.',
			requireConfirmation: false,
			timestamp: '2026-12-10T15:00:00.000Z'
		});

		const verificationSql = `
begin;

insert into auth.users (id, email)
values
	('00000000-0000-4000-8000-000000009001', 'host-workflow@example.com'),
	('00000000-0000-4000-8000-000000009002', 'volunteer-workflow@example.com'),
	('00000000-0000-4000-8000-000000009003', 'bystander-workflow@example.com')
on conflict (id) do nothing;

insert into public.profiles (user_id, email, full_name)
values
	('00000000-0000-4000-8000-000000009001', 'host-workflow@example.com', 'Host Organizer'),
	('00000000-0000-4000-8000-000000009002', 'volunteer-workflow@example.com', 'Taylor Volunteer'),
	('00000000-0000-4000-8000-000000009003', 'bystander-workflow@example.com', 'Other User')
on conflict (user_id) do nothing;

set local role service_role;

insert into public.volunteer_events (
	id,
	slug,
	title,
	status,
	host_user_id,
	created_by_user_id,
	event_start,
	event_end,
	timezone
) values (
	'00000000-0000-4000-8000-000000009101',
	'volunteer-workflow-db-test',
	'Volunteer Workflow DB Test',
	'published',
	'00000000-0000-4000-8000-000000009001',
	'00000000-0000-4000-8000-000000009001',
	now() + interval '5 days',
	now() + interval '5 days 6 hours',
	'UTC'
);

-- 1. Verify 'immediate' fails volunteer_email_type enum while buildImmediateBroadcastRecordPayload ('custom', is_active=false) succeeds
do $$
begin
	begin
		insert into public.volunteer_event_emails (
			event_id,
			email_type,
			subject,
			body,
			send_offset_minutes
		) values (
			'00000000-0000-4000-8000-000000009101',
			'immediate'::public.volunteer_email_type,
			'Bad Enum',
			'Should fail',
			0
		);
		raise exception 'Expected volunteer_email_type enum to reject immediate';
	exception
		when invalid_text_representation then
			null;
	end;
end $$;

insert into public.volunteer_event_emails (
	id,
	event_id,
	email_type,
	is_active,
	subject,
	body,
	send_offset_minutes,
	require_confirmation,
	survey_url,
	last_sent_at
) values (
	'00000000-0000-4000-8000-000000009401',
	'${payload.event_id}',
	'${payload.email_type}',
	${payload.is_active},
	'${payload.subject}',
	'${payload.body}',
	${payload.send_offset_minutes},
	${payload.require_confirmation},
	'${payload.survey_url}',
	'${payload.last_sent_at}'
);

-- 2. Create two roles (Role A requires approval, Role B auto-approves) and shifts
insert into public.volunteer_opportunities (
	id,
	event_id,
	title,
	opportunity_type,
	requires_approval
) values
	('00000000-0000-4000-8000-000000009201', '00000000-0000-4000-8000-000000009101', 'Packet Pickup', 'registration', true),
	('00000000-0000-4000-8000-000000009202', '00000000-0000-4000-8000-000000009101', 'Course Marshal', 'marshal', false);

insert into public.volunteer_opportunity_shifts (
	id,
	opportunity_id,
	starts_at,
	ends_at,
	timezone,
	capacity
) values
	('00000000-0000-4000-8000-000000009301', '00000000-0000-4000-8000-000000009201', now() + interval '1 day', now() + interval '1 day 2 hours', 'UTC', 5),
	('00000000-0000-4000-8000-000000009302', '00000000-0000-4000-8000-000000009202', now() + interval '1 day 3 hours', now() + interval '1 day 5 hours', 'UTC', 5);

-- Initial signup on Role A
insert into public.volunteer_signups (
	id,
	event_id,
	opportunity_id,
	volunteer_user_id,
	volunteer_name,
	volunteer_email,
	signed_waiver
) values (
	'00000000-0000-4000-8000-000000009501',
	'00000000-0000-4000-8000-000000009101',
	'00000000-0000-4000-8000-000000009201',
	'00000000-0000-4000-8000-000000009002',
	'Taylor Volunteer',
	'volunteer-workflow@example.com',
	true
);

insert into public.volunteer_signup_shifts (
	id,
	signup_id,
	shift_id,
	status
) values (
	'00000000-0000-4000-8000-000000009601',
	'00000000-0000-4000-8000-000000009501',
	'00000000-0000-4000-8000-000000009301',
	'approved'
);

-- Simulate cross-role reschedule via service_role: create Role B signup + approved shift, then cancel Role A shift
insert into public.volunteer_signups (
	id,
	event_id,
	opportunity_id,
	volunteer_user_id,
	volunteer_name,
	volunteer_email,
	signed_waiver,
	source
) values (
	'00000000-0000-4000-8000-000000009502',
	'00000000-0000-4000-8000-000000009101',
	'00000000-0000-4000-8000-000000009202',
	'00000000-0000-4000-8000-000000009002',
	'Taylor Volunteer',
	'volunteer-workflow@example.com',
	true,
	'rescheduled'
);

insert into public.volunteer_signup_shifts (
	id,
	signup_id,
	shift_id,
	status
) values (
	'00000000-0000-4000-8000-000000009602',
	'00000000-0000-4000-8000-000000009502',
	'00000000-0000-4000-8000-000000009302',
	'approved'
);

update public.volunteer_signup_shifts
set status = 'cancelled', cancelled_at = now(), confirmed_at = null
where id = '00000000-0000-4000-8000-000000009601';

-- 3. Switch to authenticated volunteer and verify RLS allows reading, confirming, and cancelling Role B shift
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000009002', true);

do $$
declare
	visible_count integer;
begin
	select count(*) into visible_count
	from public.volunteer_signup_shifts
	where id in ('00000000-0000-4000-8000-000000009601', '00000000-0000-4000-8000-000000009602');

	if visible_count <> 2 then
		raise exception 'Expected volunteer RLS to expose both prior and cross-role rescheduled shifts, got %', visible_count;
	end if;
end $$;

-- Volunteer can confirm the rescheduled cross-role shift under RLS + trigger
update public.volunteer_signup_shifts
set confirmed_at = now()
where id = '00000000-0000-4000-8000-000000009602';

-- Trigger still blocks authenticated client from self-reactivating cancelled Role A shift to approved
do $$
begin
	begin
		update public.volunteer_signup_shifts
		set status = 'approved', cancelled_at = null
		where id = '00000000-0000-4000-8000-000000009601';
		raise exception 'Expected protect_volunteer_signup_shift_transitions to block client self-approval';
	exception
		when insufficient_privilege then
			null;
	end;
end $$;

-- Bystander cannot see volunteer's shifts under RLS
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000009003', true);
do $$
declare
	bystander_count integer;
begin
	select count(*) into bystander_count
	from public.volunteer_signup_shifts
	where id in ('00000000-0000-4000-8000-000000009601', '00000000-0000-4000-8000-000000009602');

	if bystander_count <> 0 then
		raise exception 'Expected bystander RLS visibility to be 0, got %', bystander_count;
	end if;
end $$;

-- 4. Verify persisted revision increments monotonically across repeated statuses and revokes public execute
reset role;
select set_config('request.jwt.claim.sub', '', true);
do $$
declare
	rev_after_insert bigint;
	rev_after_waitlist bigint;
	rev_after_reapprove bigint;
	stale_updated_count integer;
	leaked_grantee text;
begin
	insert into public.volunteer_signups (
		id,
		event_id,
		opportunity_id,
		volunteer_name,
		volunteer_email,
		signed_waiver,
		source
	) values (
		'00000000-0000-4000-8000-000000009503',
		'00000000-0000-4000-8000-000000009101',
		'00000000-0000-4000-8000-000000009201',
		'Priya Nair',
		'priya-revision@example.com',
		true,
		'host-added'
	);

	insert into public.volunteer_signup_shifts (
		id,
		signup_id,
		shift_id,
		status,
		revision
	) values (
		'00000000-0000-4000-8000-000000009603',
		'00000000-0000-4000-8000-000000009503',
		'00000000-0000-4000-8000-000000009301',
		'approved',
		99
	)
	returning revision into rev_after_insert;

	if rev_after_insert <> 1 then
		raise exception 'Expected inserted volunteer_signup_shifts.revision to normalize to 1, got %', rev_after_insert;
	end if;

	update public.volunteer_signup_shifts
	set status = 'waitlisted', revision = 1
	where id = '00000000-0000-4000-8000-000000009603'
	returning revision into rev_after_waitlist;

	if rev_after_waitlist <> 2 then
		raise exception 'Expected waitlisted mutation to advance revision to 2, got %', rev_after_waitlist;
	end if;

	update public.volunteer_signup_shifts
	set status = 'approved', revision = 1
	where id = '00000000-0000-4000-8000-000000009603'
	returning revision into rev_after_reapprove;

	if rev_after_reapprove <> 3 then
		raise exception 'Expected re-approved mutation to advance revision to 3, got %', rev_after_reapprove;
	end if;

	update public.volunteer_signup_shifts
	set status = 'declined'
	where id = '00000000-0000-4000-8000-000000009603'
		and revision = 1
		and status = 'approved'
		and shift_id = '00000000-0000-4000-8000-000000009301';
	get diagnostics stale_updated_count = row_count;

	if stale_updated_count <> 0 then
		raise exception 'Expected stale revision=1 CAS update across approved -> waitlisted -> approved to match 0 rows, got %', stale_updated_count;
	end if;

	select acl.grantee::regrole::text
	into leaked_grantee
	from pg_proc proc,
		aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) as acl
	where proc.oid = 'public.bump_volunteer_signup_shift_revision()'::regprocedure
		and acl.privilege_type = 'EXECUTE'
		and acl.grantee not in (proc.proowner, 'postgres'::regrole, 'supabase_admin'::regrole)
	limit 1;

	if leaked_grantee is not null then
		raise exception 'Unexpected EXECUTE privilege on bump_volunteer_signup_shift_revision for %', leaked_grantee;
	end if;
end $$;

rollback;
select 'ok';
`;

		const output = run(verificationSql).trim();
		assert.match(output, /ok$/);
	}
);

test(
	'PostgreSQL protect_volunteer_signup_shift_transitions enforces event approval, shift capacity, waitlist assignment, and host overrides',
	{ skip: !databaseUrl },
	() => {
		assert.ok(databaseUrl);
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

		const run = (sql) =>
			execFileSync('psql', [databaseUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			});

		const verificationSql = `
begin;

insert into auth.users (id, email)
values
	('00000000-0000-4000-8000-00000000a001', 'host-rules@example.com'),
	('00000000-0000-4000-8000-00000000a002', 'vol-one@example.com'),
	('00000000-0000-4000-8000-00000000a003', 'vol-two@example.com'),
	('00000000-0000-4000-8000-00000000a004', 'vol-three@example.com')
on conflict (id) do nothing;

insert into public.profiles (user_id, email, full_name)
values
	('00000000-0000-4000-8000-00000000a001', 'host-rules@example.com', 'Host Rules'),
	('00000000-0000-4000-8000-00000000a002', 'vol-one@example.com', 'Vol One'),
	('00000000-0000-4000-8000-00000000a003', 'vol-two@example.com', 'Vol Two'),
	('00000000-0000-4000-8000-00000000a004', 'vol-three@example.com', 'Vol Three')
on conflict (user_id) do nothing;

set local role service_role;

-- Event 1: event-level approval ON, waitlist ON
insert into public.volunteer_events (
	id, slug, title, status, host_user_id, created_by_user_id,
	event_start, event_end, timezone, require_signup_approval, waitlist_enabled
) values (
	'00000000-0000-4000-8000-00000000a101',
	'volunteer-rules-approval-waitlist',
	'Volunteer Rules Approval + Waitlist',
	'published',
	'00000000-0000-4000-8000-00000000a001',
	'00000000-0000-4000-8000-00000000a001',
	now() + interval '5 days',
	now() + interval '5 days 6 hours',
	'UTC',
	true,
	true
);

-- Event 2: approval OFF, waitlist OFF
insert into public.volunteer_events (
	id, slug, title, status, host_user_id, created_by_user_id,
	event_start, event_end, timezone, require_signup_approval, waitlist_enabled
) values (
	'00000000-0000-4000-8000-00000000a102',
	'volunteer-rules-no-waitlist',
	'Volunteer Rules No Waitlist',
	'published',
	'00000000-0000-4000-8000-00000000a001',
	'00000000-0000-4000-8000-00000000a001',
	now() + interval '6 days',
	now() + interval '6 days 6 hours',
	'UTC',
	false,
	false
);

-- Opportunities with role-level requires_approval = false
insert into public.volunteer_opportunities (id, event_id, title, opportunity_type, requires_approval)
values
	('00000000-0000-4000-8000-00000000a201', '00000000-0000-4000-8000-00000000a101', 'Approval Role', 'marshal', false),
	('00000000-0000-4000-8000-00000000a202', '00000000-0000-4000-8000-00000000a102', 'No Waitlist Role', 'marshal', false);

-- Shifts:
-- a301: capacity 1 on Event 1 (approval ON, waitlist ON)
-- a302: capacity 1 on Event 2 (approval OFF, waitlist OFF)
-- a303: unlimited capacity (0) on Event 2
insert into public.volunteer_opportunity_shifts (id, opportunity_id, starts_at, ends_at, timezone, capacity)
values
	('00000000-0000-4000-8000-00000000a301', '00000000-0000-4000-8000-00000000a201', now() + interval '5 days', now() + interval '5 days 2 hours', 'UTC', 1),
	('00000000-0000-4000-8000-00000000a302', '00000000-0000-4000-8000-00000000a202', now() + interval '6 days', now() + interval '6 days 2 hours', 'UTC', 1),
	('00000000-0000-4000-8000-00000000a303', '00000000-0000-4000-8000-00000000a202', now() + interval '6 days 3 hours', now() + interval '6 days 5 hours', 'UTC', 0);

-- Signups for Vol One, Vol Two, Vol Three on both events
insert into public.volunteer_signups (id, event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email, signed_waiver)
values
	('00000000-0000-4000-8000-00000000a501', '00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a201', '00000000-0000-4000-8000-00000000a002', 'Vol One', 'vol-one@example.com', true),
	('00000000-0000-4000-8000-00000000a502', '00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a201', '00000000-0000-4000-8000-00000000a003', 'Vol Two', 'vol-two@example.com', true),
	('00000000-0000-4000-8000-00000000a503', '00000000-0000-4000-8000-00000000a102', '00000000-0000-4000-8000-00000000a202', '00000000-0000-4000-8000-00000000a002', 'Vol One', 'vol-one@example.com', true),
	('00000000-0000-4000-8000-00000000a504', '00000000-0000-4000-8000-00000000a102', '00000000-0000-4000-8000-00000000a202', '00000000-0000-4000-8000-00000000a003', 'Vol Two', 'vol-two@example.com', true),
	('00000000-0000-4000-8000-00000000a505', '00000000-0000-4000-8000-00000000a102', '00000000-0000-4000-8000-00000000a202', '00000000-0000-4000-8000-00000000a004', 'Vol Three', 'vol-three@example.com', true);

-- 1. Event-level approval enforcement (opportunity.requires_approval is false, event.require_signup_approval is true)
-- Old-app clients that only checked opportunity.requires_approval send 'approved';
-- the trigger coerces it to 'pending' so applying the migration ahead of the app rollout
-- stays compatible while strictly preventing self-approval.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a002', true);

do $$
declare
	saved_status text;
begin
	insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
	values (
		'00000000-0000-4000-8000-00000000a601',
		'00000000-0000-4000-8000-00000000a501',
		'00000000-0000-4000-8000-00000000a301',
		'approved'
	)
	returning status::text into saved_status;

	if saved_status <> 'pending' then
		raise exception 'Expected event-level require_signup_approval to coerce approved insert to pending, got %', saved_status;
	end if;
end $$;

-- Host approves Vol One, filling shift a301 (capacity 1)
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a001', true);
update public.volunteer_signup_shifts
set status = 'approved'
where id = '00000000-0000-4000-8000-00000000a601';

-- 2. Full shift with waitlist_enabled = true enforces waitlisted even when approval is also required
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a003', true);
do $$
declare
	saved_status text;
begin
	insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
	values (
		'00000000-0000-4000-8000-00000000a602',
		'00000000-0000-4000-8000-00000000a502',
		'00000000-0000-4000-8000-00000000a301',
		'pending'
	)
	returning status::text into saved_status;

	if saved_status <> 'waitlisted' then
		raise exception 'Expected full waitlist-enabled shift to enforce waitlisted, got %', saved_status;
	end if;

	-- Cancel and reactivate while shift is still full -> stays waitlisted
	update public.volunteer_signup_shifts
	set status = 'cancelled', cancelled_at = now(), confirmed_at = null
	where id = '00000000-0000-4000-8000-00000000a602';

	update public.volunteer_signup_shifts
	set status = 'waitlisted', cancelled_at = null, confirmed_at = null
	where id = '00000000-0000-4000-8000-00000000a602'
	returning status::text into saved_status;

	if saved_status <> 'waitlisted' then
		raise exception 'Expected reactivated full waitlist-enabled shift to be waitlisted, got %', saved_status;
	end if;
end $$;

-- 3. Full shift with waitlist_enabled = false rejects non-host inserts and reactivations
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a002', true);
insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
values (
	'00000000-0000-4000-8000-00000000a603',
	'00000000-0000-4000-8000-00000000a503',
	'00000000-0000-4000-8000-00000000a302',
	'approved'
);

-- Vol Two cannot insert onto full shift a302 when waitlist_enabled = false
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a003', true);
do $$
begin
	begin
		insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
		values (
			'00000000-0000-4000-8000-00000000a604',
			'00000000-0000-4000-8000-00000000a504',
			'00000000-0000-4000-8000-00000000a302',
			'approved'
		);
		raise exception 'Expected full waitlist-disabled shift to reject insert';
	exception
		when raise_exception then
			if sqlerrm not ilike '%Shift is full%' then
				raise;
			end if;
	end;
end $$;

-- Seed a cancelled row for Vol Two on a302, then verify non-host reactivation is blocked while shift is full
select set_config('request.jwt.claim.sub', '', true);
set local role service_role;
insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status, cancelled_at)
values (
	'00000000-0000-4000-8000-00000000a604',
	'00000000-0000-4000-8000-00000000a504',
	'00000000-0000-4000-8000-00000000a302',
	'cancelled',
	now()
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a003', true);
do $$
begin
	begin
		update public.volunteer_signup_shifts
		set status = 'approved', cancelled_at = null
		where id = '00000000-0000-4000-8000-00000000a604';
		raise exception 'Expected full waitlist-disabled shift to reject reactivation';
	exception
		when raise_exception then
			if sqlerrm not ilike '%Shift is full%' then
				raise;
			end if;
	end;
end $$;

-- 4. Host override can still approve Vol Three over capacity and manually waitlist a non-full shift
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a001', true);
insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
values (
	'00000000-0000-4000-8000-00000000a605',
	'00000000-0000-4000-8000-00000000a505',
	'00000000-0000-4000-8000-00000000a302',
	'approved'
);

-- Host can also approve a waitlisted volunteer over capacity on shift a301
update public.volunteer_signup_shifts
set status = 'approved'
where id = '00000000-0000-4000-8000-00000000a602';

-- 5. Zero capacity shift (a303) is treated as unlimited for non-hosts
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a002', true);
insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
values (
	'00000000-0000-4000-8000-00000000a606',
	'00000000-0000-4000-8000-00000000a503',
	'00000000-0000-4000-8000-00000000a303',
	'approved'
);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a003', true);
insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status)
values (
	'00000000-0000-4000-8000-00000000a607',
	'00000000-0000-4000-8000-00000000a504',
	'00000000-0000-4000-8000-00000000a303',
	'approved'
);

-- Host can manually waitlist a volunteer even on a non-full shift (a303)
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a001', true);
update public.volunteer_signup_shifts
set status = 'waitlisted'
where id = '00000000-0000-4000-8000-00000000a607';

-- 6. Verify claim_volunteer_shift_assignment EXECUTE privilege is restricted to service_role
reset role;
select set_config('request.jwt.claim.sub', '', true);
do $$
declare
	fn_oid oid := 'public.claim_volunteer_shift_assignment(uuid, uuid, uuid)'::regprocedure;
begin
	if has_function_privilege('public', fn_oid, 'EXECUTE') then
		raise exception 'PUBLIC should not have EXECUTE on claim_volunteer_shift_assignment';
	end if;
	if has_function_privilege('anon', fn_oid, 'EXECUTE') then
		raise exception 'anon should not have EXECUTE on claim_volunteer_shift_assignment';
	end if;
	if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
		raise exception 'authenticated should not have EXECUTE on claim_volunteer_shift_assignment';
	end if;
	if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
		raise exception 'service_role must have EXECUTE on claim_volunteer_shift_assignment';
	end if;
end $$;

rollback;
select 'ok';
`;

		const output = run(verificationSql).trim();
		assert.match(output, /ok$/);
	}
);

test(
	'PostgreSQL row lock in protect_volunteer_signup_shift_transitions prevents concurrent last-spot overbooking',
	{ skip: !databaseUrl },
	async () => {
		assert.ok(databaseUrl);
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

		/** @param {string} sql */
		const runPsql = (sql) =>
			new Promise((resolve, reject) => {
				const child = spawn(
					'psql',
					[databaseUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'],
					{
						stdio: ['pipe', 'pipe', 'pipe']
					}
				);
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', (chunk) => {
					stdout += chunk.toString('utf8');
				});
				child.stderr.on('data', (chunk) => {
					stderr += chunk.toString('utf8');
				});
				child.on('error', reject);
				child.on('close', (code) => {
					if (code === 0) {
						resolve({ stdout, stderr });
					} else {
						reject(Object.assign(new Error(stderr || `psql exited with ${code}`), { stderr }));
					}
				});
				child.stdin.end(sql);
			});

		const hostId = '00000000-0000-4000-8000-00000000b001';
		const volAId = '00000000-0000-4000-8000-00000000b002';
		const volBId = '00000000-0000-4000-8000-00000000b003';
		const eventNoWaitlistId = '00000000-0000-4000-8000-00000000b101';
		const eventWaitlistId = '00000000-0000-4000-8000-00000000b102';
		const oppNoWaitlistId = '00000000-0000-4000-8000-00000000b201';
		const oppWaitlistId = '00000000-0000-4000-8000-00000000b202';
		const shiftNoWaitlistId = '00000000-0000-4000-8000-00000000b301';
		const shiftWaitlistId = '00000000-0000-4000-8000-00000000b302';
		const signupA1Id = '00000000-0000-4000-8000-00000000b501';
		const signupB1Id = '00000000-0000-4000-8000-00000000b502';
		const signupA2Id = '00000000-0000-4000-8000-00000000b503';
		const signupB2Id = '00000000-0000-4000-8000-00000000b504';

		const cleanupSql = `
set role service_role;
delete from public.volunteer_events where id in ('${eventNoWaitlistId}', '${eventWaitlistId}');
reset role;
delete from public.profiles where user_id in ('${hostId}', '${volAId}', '${volBId}');
delete from auth.users where id in ('${hostId}', '${volAId}', '${volBId}');
`;

		await runPsql(cleanupSql);

		try {
			await runPsql(`
insert into auth.users (id, email)
values
	('${hostId}', 'host-race@example.com'),
	('${volAId}', 'vol-race-a@example.com'),
	('${volBId}', 'vol-race-b@example.com')
on conflict (id) do nothing;

insert into public.profiles (user_id, email, full_name)
values
	('${hostId}', 'host-race@example.com', 'Race Host'),
	('${volAId}', 'vol-race-a@example.com', 'Race Vol A'),
	('${volBId}', 'vol-race-b@example.com', 'Race Vol B')
on conflict (user_id) do nothing;

set role service_role;
insert into public.volunteer_events (
	id, slug, title, status, host_user_id, created_by_user_id,
	event_start, event_end, timezone, require_signup_approval, waitlist_enabled
) values
	('${eventNoWaitlistId}', 'volunteer-race-no-waitlist', 'Race No Waitlist', 'published', '${hostId}', '${hostId}', now() + interval '5 days', now() + interval '5 days 4 hours', 'UTC', false, false),
	('${eventWaitlistId}', 'volunteer-race-waitlist', 'Race Waitlist', 'published', '${hostId}', '${hostId}', now() + interval '6 days', now() + interval '6 days 4 hours', 'UTC', false, true);

insert into public.volunteer_opportunities (id, event_id, title, opportunity_type, requires_approval)
values
	('${oppNoWaitlistId}', '${eventNoWaitlistId}', 'Marshal', 'marshal', false),
	('${oppWaitlistId}', '${eventWaitlistId}', 'Marshal', 'marshal', false);

insert into public.volunteer_opportunity_shifts (id, opportunity_id, starts_at, ends_at, timezone, capacity)
values
	('${shiftNoWaitlistId}', '${oppNoWaitlistId}', now() + interval '5 days', now() + interval '5 days 2 hours', 'UTC', 1),
	('${shiftWaitlistId}', '${oppWaitlistId}', now() + interval '6 days', now() + interval '6 days 2 hours', 'UTC', 1);

insert into public.volunteer_signups (id, event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email, signed_waiver)
values
	('${signupA1Id}', '${eventNoWaitlistId}', '${oppNoWaitlistId}', '${volAId}', 'Race Vol A', 'vol-race-a@example.com', true),
	('${signupB1Id}', '${eventNoWaitlistId}', '${oppNoWaitlistId}', '${volBId}', 'Race Vol B', 'vol-race-b@example.com', true),
	('${signupA2Id}', '${eventWaitlistId}', '${oppWaitlistId}', '${volAId}', 'Race Vol A', 'vol-race-a@example.com', true),
	('${signupB2Id}', '${eventWaitlistId}', '${oppWaitlistId}', '${volBId}', 'Race Vol B', 'vol-race-b@example.com', true);
`);

			const attemptInsert = async (userId, signupId, shiftId, delaySec = 0) => {
				const sql = `
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '${userId}', true);
insert into public.volunteer_signup_shifts (signup_id, shift_id, status)
values ('${signupId}', '${shiftId}', 'approved')
returning status::text;
${delaySec > 0 ? `select pg_sleep(${delaySec});` : ''}
commit;
`;
				try {
					const { stdout } = await runPsql(sql);
					const lines = stdout
						.trim()
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter(Boolean);
					return { ok: true, status: lines[lines.length - 1] };
				} catch (err) {
					return { ok: false, stderr: String(err?.stderr || err?.message || '') };
				}
			};

			// Race 1: waitlist_enabled = false -> 1 succeeds with approved, 1 fails with "Shift is full"
			const raceNoWaitlist = await Promise.all([
				attemptInsert(volAId, signupA1Id, shiftNoWaitlistId, 0.25),
				new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
					attemptInsert(volBId, signupB1Id, shiftNoWaitlistId, 0)
				)
			]);
			const succeeded1 = raceNoWaitlist.filter((r) => r.ok);
			const failed1 = raceNoWaitlist.filter((r) => !r.ok);
			assert.equal(succeeded1.length, 1, 'Expected exactly one volunteer to claim the last spot');
			assert.equal(succeeded1[0].status, 'approved');
			assert.equal(failed1.length, 1, 'Expected second concurrent volunteer to fail');
			assert.match(failed1[0].stderr ?? '', /Shift is full/i);

			// Race 2: waitlist_enabled = true -> both succeed, 1 approved and 1 waitlisted
			const raceWaitlist = await Promise.all([
				attemptInsert(volAId, signupA2Id, shiftWaitlistId, 0.25),
				new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
					attemptInsert(volBId, signupB2Id, shiftWaitlistId, 0)
				)
			]);
			assert.equal(
				raceWaitlist.every((r) => r.ok),
				true,
				'Expected both volunteers to succeed when waitlist is enabled'
			);
			const statuses2 = raceWaitlist.map((r) => r.status).sort();
			assert.deepEqual(statuses2, ['approved', 'waitlisted']);
		} finally {
			await runPsql(cleanupSql).catch(() => {});
		}
	}
);

test(
	'Server-backed uncancelShiftActionCore, rescheduleShiftActionCore, authenticated signup, and old-app paths enforce capacity, waitlist, and approval atomically against live local Supabase',
	{ skip: !databaseUrl },
	async (t) => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

		const apiStatus = resolveLocalSupabaseApiStatus(t);
		if (!apiStatus) {
			return;
		}

		const serviceSupabase = createClient(apiStatus.apiUrl, apiStatus.serviceRoleKey, {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		/** @param {string} sql */
		const runPsql = (sql) =>
			new Promise((resolve, reject) => {
				const child = spawn(
					'psql',
					[databaseUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'],
					{
						stdio: ['pipe', 'pipe', 'pipe']
					}
				);
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', (chunk) => {
					stdout += chunk.toString('utf8');
				});
				child.stderr.on('data', (chunk) => {
					stderr += chunk.toString('utf8');
				});
				child.on('error', reject);
				child.on('close', (code) => {
					if (code === 0) {
						resolve({ stdout, stderr });
					} else {
						reject(Object.assign(new Error(stderr || `psql exited with ${code}`), { stderr }));
					}
				});
				child.stdin.end(sql);
			});

		const hostId = '00000000-0000-4000-8000-00000000c001';
		const volAId = '00000000-0000-4000-8000-00000000c002';
		const volBId = '00000000-0000-4000-8000-00000000c003';
		const volCId = '00000000-0000-4000-8000-00000000c004';

		const eventNoWaitlistId = '00000000-0000-4000-8000-00000000c101';
		const eventWaitlistId = '00000000-0000-4000-8000-00000000c102';
		const eventApprovalId = '00000000-0000-4000-8000-00000000c103';

		const oppNwSourceId = '00000000-0000-4000-8000-00000000c201';
		const oppNwTargetId = '00000000-0000-4000-8000-00000000c202';
		const oppWlSourceId = '00000000-0000-4000-8000-00000000c203';
		const oppWlTargetId = '00000000-0000-4000-8000-00000000c204';
		const oppApprSourceId = '00000000-0000-4000-8000-00000000c205';
		const oppApprTargetId = '00000000-0000-4000-8000-00000000c206';

		const shiftNwSourceId = '00000000-0000-4000-8000-00000000c301';
		const shiftNwCap1UncancelId = '00000000-0000-4000-8000-00000000c302';
		const shiftNwCap1ReschedId = '00000000-0000-4000-8000-00000000c303';
		const shiftNwCap1CrossId = '00000000-0000-4000-8000-00000000c304';
		const shiftWlSourceId = '00000000-0000-4000-8000-00000000c305';
		const shiftWlCap1UncancelId = '00000000-0000-4000-8000-00000000c306';
		const shiftWlCap1ReschedId = '00000000-0000-4000-8000-00000000c307';
		const shiftApprSourceId = '00000000-0000-4000-8000-00000000c308';
		const shiftApprTargetId = '00000000-0000-4000-8000-00000000c309';

		const signupNwAId = '00000000-0000-4000-8000-00000000c501';
		const signupNwBId = '00000000-0000-4000-8000-00000000c502';
		const signupNwATargetId = '00000000-0000-4000-8000-00000000c503';
		const signupNwBTargetId = '00000000-0000-4000-8000-00000000c504';
		const signupNwCTargetId = '00000000-0000-4000-8000-00000000c505';
		const signupWlAId = '00000000-0000-4000-8000-00000000c506';
		const signupWlBId = '00000000-0000-4000-8000-00000000c507';
		const signupWlATargetId = '00000000-0000-4000-8000-00000000c508';
		const signupWlBTargetId = '00000000-0000-4000-8000-00000000c509';
		const signupApprAId = '00000000-0000-4000-8000-00000000c510';
		const signupApprBId = '00000000-0000-4000-8000-00000000c511';

		const assignNwUncancelAId = '00000000-0000-4000-8000-00000000c601';
		const assignNwUncancelBId = '00000000-0000-4000-8000-00000000c602';
		const assignNwSourceAId = '00000000-0000-4000-8000-00000000c603';
		const assignNwSourceBId = '00000000-0000-4000-8000-00000000c604';
		const assignWlUncancelAId = '00000000-0000-4000-8000-00000000c605';
		const assignWlUncancelBId = '00000000-0000-4000-8000-00000000c606';
		const assignWlSourceAId = '00000000-0000-4000-8000-00000000c607';
		const assignWlSourceBId = '00000000-0000-4000-8000-00000000c608';
		const assignApprUncancelAId = '00000000-0000-4000-8000-00000000c609';

		const cleanupSql = `
set role service_role;
delete from public.volunteer_events where id in ('${eventNoWaitlistId}', '${eventWaitlistId}', '${eventApprovalId}');
reset role;
delete from public.profiles where user_id in ('${hostId}', '${volAId}', '${volBId}', '${volCId}');
delete from auth.users where id in ('${hostId}', '${volAId}', '${volBId}', '${volCId}');
`;

		await runPsql(cleanupSql);

		const load404 = async () => {
			const err = new Error('Not found');
			/** @type {any} */ (err).status = 404;
			throw err;
		};
		const makeSession = (id, email) => async () => ({
			user: { id, email },
			verified: true
		});

		try {
			await runPsql(`
insert into auth.users (id, email)
values
	('${hostId}', 'host-srv@example.com'),
	('${volAId}', 'vol-srv-a@example.com'),
	('${volBId}', 'vol-srv-b@example.com'),
	('${volCId}', 'vol-srv-c@example.com')
on conflict (id) do nothing;

insert into public.profiles (user_id, email, full_name)
values
	('${hostId}', 'host-srv@example.com', 'Server Host'),
	('${volAId}', 'vol-srv-a@example.com', 'Server Vol A'),
	('${volBId}', 'vol-srv-b@example.com', 'Server Vol B'),
	('${volCId}', 'vol-srv-c@example.com', 'Server Vol C')
on conflict (user_id) do nothing;

set role service_role;
insert into public.volunteer_events (
	id, slug, title, status, host_user_id, created_by_user_id,
	event_start, event_end, timezone, require_signup_approval, waitlist_enabled
) values
	('${eventNoWaitlistId}', 'srv-no-waitlist', 'Server No Waitlist', 'published', '${hostId}', '${hostId}', now() + interval '5 days', now() + interval '5 days 6 hours', 'UTC', false, false),
	('${eventWaitlistId}', 'srv-waitlist', 'Server Waitlist', 'published', '${hostId}', '${hostId}', now() + interval '6 days', now() + interval '6 days 6 hours', 'UTC', false, true),
	('${eventApprovalId}', 'srv-approval', 'Server Approval', 'published', '${hostId}', '${hostId}', now() + interval '7 days', now() + interval '7 days 6 hours', 'UTC', true, false);

insert into public.volunteer_opportunities (id, event_id, title, opportunity_type, requires_approval)
values
	('${oppNwSourceId}', '${eventNoWaitlistId}', 'Source Role', 'marshal', false),
	('${oppNwTargetId}', '${eventNoWaitlistId}', 'Target Role', 'registration', false),
	('${oppWlSourceId}', '${eventWaitlistId}', 'WL Source Role', 'marshal', false),
	('${oppWlTargetId}', '${eventWaitlistId}', 'WL Target Role', 'registration', false),
	('${oppApprSourceId}', '${eventApprovalId}', 'Approval Source', 'marshal', false),
	('${oppApprTargetId}', '${eventApprovalId}', 'Approval Target', 'registration', false);

insert into public.volunteer_opportunity_shifts (id, opportunity_id, starts_at, ends_at, timezone, capacity)
values
	('${shiftNwSourceId}', '${oppNwSourceId}', now() + interval '5 days', now() + interval '5 days 2 hours', 'UTC', 5),
	('${shiftNwCap1UncancelId}', '${oppNwTargetId}', now() + interval '5 days 1 hour', now() + interval '5 days 3 hours', 'UTC', 1),
	('${shiftNwCap1ReschedId}', '${oppNwTargetId}', now() + interval '5 days 2 hours', now() + interval '5 days 4 hours', 'UTC', 1),
	('${shiftNwCap1CrossId}', '${oppNwTargetId}', now() + interval '5 days 3 hours', now() + interval '5 days 5 hours', 'UTC', 1),
	('${shiftWlSourceId}', '${oppWlSourceId}', now() + interval '6 days', now() + interval '6 days 2 hours', 'UTC', 5),
	('${shiftWlCap1UncancelId}', '${oppWlTargetId}', now() + interval '6 days 1 hour', now() + interval '6 days 3 hours', 'UTC', 1),
	('${shiftWlCap1ReschedId}', '${oppWlTargetId}', now() + interval '6 days 2 hours', now() + interval '6 days 4 hours', 'UTC', 1),
	('${shiftApprSourceId}', '${oppApprSourceId}', now() + interval '7 days', now() + interval '7 days 2 hours', 'UTC', 5),
	('${shiftApprTargetId}', '${oppApprTargetId}', now() + interval '7 days 2 hours', now() + interval '7 days 4 hours', 'UTC', 5);

insert into public.volunteer_signups (id, event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email, signed_waiver)
values
	('${signupNwAId}', '${eventNoWaitlistId}', '${oppNwSourceId}', '${volAId}', 'Server Vol A', 'vol-srv-a@example.com', true),
	('${signupNwBId}', '${eventNoWaitlistId}', '${oppNwSourceId}', '${volBId}', 'Server Vol B', 'vol-srv-b@example.com', true),
	('${signupNwATargetId}', '${eventNoWaitlistId}', '${oppNwTargetId}', '${volAId}', 'Server Vol A', 'vol-srv-a@example.com', true),
	('${signupNwBTargetId}', '${eventNoWaitlistId}', '${oppNwTargetId}', '${volBId}', 'Server Vol B', 'vol-srv-b@example.com', true),
	('${signupNwCTargetId}', '${eventNoWaitlistId}', '${oppNwTargetId}', '${volCId}', 'Server Vol C', 'vol-srv-c@example.com', true),
	('${signupWlAId}', '${eventWaitlistId}', '${oppWlSourceId}', '${volAId}', 'Server Vol A', 'vol-srv-a@example.com', true),
	('${signupWlBId}', '${eventWaitlistId}', '${oppWlSourceId}', '${volBId}', 'Server Vol B', 'vol-srv-b@example.com', true),
	('${signupWlATargetId}', '${eventWaitlistId}', '${oppWlTargetId}', '${volAId}', 'Server Vol A', 'vol-srv-a@example.com', true),
	('${signupWlBTargetId}', '${eventWaitlistId}', '${oppWlTargetId}', '${volBId}', 'Server Vol B', 'vol-srv-b@example.com', true),
	('${signupApprAId}', '${eventApprovalId}', '${oppApprSourceId}', '${volAId}', 'Server Vol A', 'vol-srv-a@example.com', true),
	('${signupApprBId}', '${eventApprovalId}', '${oppApprSourceId}', '${volBId}', 'Server Vol B', 'vol-srv-b@example.com', true);

insert into public.volunteer_signup_shifts (id, signup_id, shift_id, status, cancelled_at)
values
	('${assignNwUncancelAId}', '${signupNwATargetId}', '${shiftNwCap1UncancelId}', 'cancelled', now() - interval '1 hour'),
	('${assignNwUncancelBId}', '${signupNwBTargetId}', '${shiftNwCap1UncancelId}', 'cancelled', now() - interval '1 hour'),
	('${assignNwSourceAId}', '${signupNwAId}', '${shiftNwSourceId}', 'approved', null),
	('${assignNwSourceBId}', '${signupNwBId}', '${shiftNwSourceId}', 'approved', null),
	('${assignWlUncancelAId}', '${signupWlATargetId}', '${shiftWlCap1UncancelId}', 'cancelled', now() - interval '1 hour'),
	('${assignWlUncancelBId}', '${signupWlBTargetId}', '${shiftWlCap1UncancelId}', 'cancelled', now() - interval '1 hour'),
	('${assignWlSourceAId}', '${signupWlAId}', '${shiftWlSourceId}', 'approved', null),
	('${assignWlSourceBId}', '${signupWlBId}', '${shiftWlSourceId}', 'approved', null),
	('${assignApprUncancelAId}', '${signupApprAId}', '${shiftApprSourceId}', 'cancelled', now() - interval '1 hour');
`);

			// 1. Concurrent server-backed reactivation (uncancelShiftActionCore) on capacity=1, waitlist_enabled=false
			const uncancelNoWaitlistRace = await Promise.all([
				uncancelShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignNwUncancelAId,
					resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				}),
				uncancelShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignNwUncancelBId,
					resolveSessionFn: makeSession(volBId, 'vol-srv-b@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				})
			]);
			assert.equal(uncancelNoWaitlistRace.filter((r) => r.success).length, 1);
			const failedUncancel = uncancelNoWaitlistRace.filter((r) => !r.success);
			assert.equal(failedUncancel.length, 1);
			assert.equal(failedUncancel[0].reason, 'full');

			const { data: nwUncancelRows } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('id,status')
				.in('id', [assignNwUncancelAId, assignNwUncancelBId]);
			assert.deepEqual((nwUncancelRows ?? []).map((r) => r.status).sort(), [
				'approved',
				'cancelled'
			]);

			// 2. Concurrent server-backed reactivation on capacity=1, waitlist_enabled=true -> 1 approved, 1 waitlisted
			const uncancelWaitlistRace = await Promise.all([
				uncancelShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignWlUncancelAId,
					resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				}),
				uncancelShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignWlUncancelBId,
					resolveSessionFn: makeSession(volBId, 'vol-srv-b@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				})
			]);
			assert.equal(
				uncancelWaitlistRace.every((r) => r.success),
				true
			);
			const { data: wlUncancelRows } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('id,status')
				.in('id', [assignWlUncancelAId, assignWlUncancelBId]);
			assert.deepEqual((wlUncancelRows ?? []).map((r) => r.status).sort(), [
				'approved',
				'waitlisted'
			]);

			// 3. Concurrent server-backed reschedule (rescheduleShiftActionCore) on capacity=1, waitlist_enabled=false
			const reschedNoWaitlistRace = await Promise.all([
				rescheduleShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignNwSourceAId,
					newShiftId: shiftNwCap1ReschedId,
					resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchListFn: async () => [],
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				}),
				rescheduleShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignNwSourceBId,
					newShiftId: shiftNwCap1ReschedId,
					resolveSessionFn: makeSession(volBId, 'vol-srv-b@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchListFn: async () => [],
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				})
			]);
			const reschedWinner = reschedNoWaitlistRace.find((r) => r.success);
			const reschedLoser = reschedNoWaitlistRace.find((r) => !r.success);
			assert.ok(reschedWinner, 'Expected one concurrent reschedule to succeed');
			assert.ok(reschedLoser, 'Expected second concurrent reschedule to fail');
			assert.equal(reschedLoser.reason, 'full');

			// Loser's prior shift remains approved; winner's prior shift is cancelled
			const { data: nwSourceRows } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('id,status')
				.in('id', [assignNwSourceAId, assignNwSourceBId]);
			assert.deepEqual((nwSourceRows ?? []).map((r) => r.status).sort(), ['approved', 'cancelled']);

			// 4. Cross-path race: authenticated signup racing against server-backed reschedule on capacity=1
			const losingAssignmentId = reschedLoser.assignmentId;
			const losingUserId = losingAssignmentId === assignNwSourceAId ? volAId : volBId;
			const losingEmail =
				losingAssignmentId === assignNwSourceAId
					? 'vol-srv-a@example.com'
					: 'vol-srv-b@example.com';

			const authSignupAttempt = runPsql(`
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '${volCId}', true);
insert into public.volunteer_signup_shifts (signup_id, shift_id, status)
values ('${signupNwCTargetId}', '${shiftNwCap1CrossId}', 'approved')
returning status::text;
select pg_sleep(0.2);
commit;
`)
				.then(() => ({ ok: true, stderr: '' }))
				.catch((err) => ({ ok: false, stderr: String(err?.stderr || err?.message || '') }));

			const reschedCrossAttempt = new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
				rescheduleShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: losingAssignmentId,
					newShiftId: shiftNwCap1CrossId,
					resolveSessionFn: makeSession(losingUserId, losingEmail),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchListFn: async () => [],
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				})
			);

			const [authSignupResult, reschedCrossResult] = await Promise.all([
				authSignupAttempt,
				reschedCrossAttempt
			]);
			assert.equal(
				Number(authSignupResult.ok) + Number(reschedCrossResult.success),
				1,
				'Expected exactly one winner between authenticated signup and server-backed reschedule'
			);
			if (!reschedCrossResult.success) {
				assert.equal(reschedCrossResult.reason, 'full');
			} else {
				assert.match(authSignupResult.stderr ?? '', /Shift is full/i);
			}

			// 5. Concurrent server-backed reschedule on capacity=1, waitlist_enabled=true -> 1 approved, 1 waitlisted
			const reschedWaitlistRace = await Promise.all([
				rescheduleShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignWlSourceAId,
					newShiftId: shiftWlCap1ReschedId,
					resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchListFn: async () => [],
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				}),
				rescheduleShiftActionCore({
					event: { cookies: {}, fetch: async () => new Response() },
					assignmentId: assignWlSourceBId,
					newShiftId: shiftWlCap1ReschedId,
					resolveSessionFn: makeSession(volBId, 'vol-srv-b@example.com'),
					getServiceSupabaseFn: () => serviceSupabase,
					loadAssignmentContextFn: load404,
					callApiFn: async () => null,
					fetchListFn: async () => [],
					fetchSingleFn: async () => null,
					sendHostNotificationFn: async () => null
				})
			]);
			assert.equal(
				reschedWaitlistRace.every((r) => r.success),
				true
			);
			const { data: wlReschedRows } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('status')
				.eq('shift_id', shiftWlCap1ReschedId);
			assert.deepEqual((wlReschedRows ?? []).map((r) => r.status).sort(), [
				'approved',
				'waitlisted'
			]);

			// 6. Server-backed reactivation & cross-role reschedule on event with require_signup_approval=true (role requires_approval=false)
			const apprUncancel = await uncancelShiftActionCore({
				event: { cookies: {}, fetch: async () => new Response() },
				assignmentId: assignApprUncancelAId,
				resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
				getServiceSupabaseFn: () => serviceSupabase,
				loadAssignmentContextFn: load404,
				callApiFn: async () => null,
				fetchSingleFn: async () => null,
				sendHostNotificationFn: async () => null
			});
			assert.equal(apprUncancel.success, true);
			const { data: apprAfterUncancel } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('status')
				.eq('id', assignApprUncancelAId)
				.single();
			assert.equal(apprAfterUncancel?.status, 'pending');

			const apprReschedule = await rescheduleShiftActionCore({
				event: { cookies: {}, fetch: async () => new Response() },
				assignmentId: assignApprUncancelAId,
				newShiftId: shiftApprTargetId,
				resolveSessionFn: makeSession(volAId, 'vol-srv-a@example.com'),
				getServiceSupabaseFn: () => serviceSupabase,
				loadAssignmentContextFn: load404,
				callApiFn: async () => null,
				fetchListFn: async () => [],
				fetchSingleFn: async () => null,
				sendHostNotificationFn: async () => null
			});
			assert.equal(apprReschedule.success, true);
			const { data: apprAfterResched } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('status')
				.eq('id', apprReschedule.newAssignmentId)
				.single();
			assert.equal(apprAfterResched?.status, 'pending');

			// 7. Old-app compatibility before app rollout:
			// (a) Old authenticated client sends 'approved' on event with require_signup_approval=true -> succeeds as 'pending'
			const { stdout: oldAppAuthOut } = await runPsql(`
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '${volBId}', true);
insert into public.volunteer_signup_shifts (signup_id, shift_id, status)
values ('${signupApprBId}', '${shiftApprSourceId}', 'approved')
returning status::text;
commit;
`);
			const oldAppAuthLines = oldAppAuthOut
				.trim()
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean);
			assert.equal(oldAppAuthLines[oldAppAuthLines.length - 1], 'pending');

			// (b) Old volunteerShiftActionsCore direct service_role insert/update (before new app calls RPC) still succeeds
			const { data: legacyServiceRow, error: legacyServiceErr } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.update({ status: 'approved', cancelled_at: null, confirmed_at: null })
				.eq('id', assignApprUncancelAId)
				.select('id,status')
				.single();
			assert.equal(legacyServiceErr, null);
			assert.equal(legacyServiceRow?.status, 'approved');
		} finally {
			await runPsql(cleanupSql).catch(() => {});
		}
	}
);
