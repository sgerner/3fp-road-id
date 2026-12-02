import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { buildImmediateBroadcastRecordPayload } from '../volunteer/attendance-workflows.js';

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
