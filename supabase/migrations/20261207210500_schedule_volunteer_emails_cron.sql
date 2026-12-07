-- Seed internal cron secret for scheduled volunteer emails and schedule a 5-minute pg_cron job.

insert into private.cron_secrets (name, secret)
values ('volunteer_emails', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (name) do nothing;

do $$
begin
	if exists (select 1 from pg_extension where extname = 'pg_cron') then
		perform cron.unschedule(jobid)
		from cron.job
		where jobname = 'volunteer-emails-5m';

		perform cron.schedule(
			'volunteer-emails-5m',
			'*/5 * * * *',
			$job$
			select
				net.http_post(
					url := coalesce(
						(select value from private.app_settings where key = 'site_origin'),
						'https://3fp.org'
					) || '/api/cron/volunteer-emails',
					headers := jsonb_build_object(
						'Content-Type', 'application/json',
						'x-cron-secret',
						(select secret from private.cron_secrets where name = 'volunteer_emails')
					),
					body := '{}'::jsonb,
					timeout_milliseconds := 120000
				)
			$job$
		);
	end if;
end
$$;
