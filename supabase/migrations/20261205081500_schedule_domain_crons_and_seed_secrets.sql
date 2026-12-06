-- Seed internal cron secrets for domain status polling (order recovery + DNS verification)
-- and scheduled domain renewals, then schedule both pg_cron jobs.

insert into private.cron_secrets (name, secret)
values
	('domain_status_poll', encode(extensions.gen_random_bytes(32), 'hex')),
	('domain_renewals', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (name) do nothing;

do $$
begin
	if exists (select 1 from pg_extension where extname = 'pg_cron') then
		perform cron.unschedule(jobid)
		from cron.job
		where jobname in ('domain-status-poll-10m', 'domain-renewals-daily');

		perform cron.schedule(
			'domain-status-poll-10m',
			'*/10 * * * *',
			$job$
			select
				net.http_post(
					url := coalesce(
						(select value from private.app_settings where key = 'site_origin'),
						'https://3fp.org'
					) || '/api/cron/domain-status-poll',
					headers := jsonb_build_object(
						'Content-Type', 'application/json',
						'x-cron-secret',
						(select secret from private.cron_secrets where name = 'domain_status_poll')
					),
					body := '{}'::jsonb,
					timeout_milliseconds := 60000
				)
			$job$
		);

		perform cron.schedule(
			'domain-renewals-daily',
			'15 9 * * *',
			$job$
			select
				net.http_post(
					url := coalesce(
						(select value from private.app_settings where key = 'site_origin'),
						'https://3fp.org'
					) || '/api/cron/domain-renewals',
					headers := jsonb_build_object(
						'Content-Type', 'application/json',
						'x-cron-secret',
						(select secret from private.cron_secrets where name = 'domain_renewals')
					),
					body := '{}'::jsonb,
					timeout_milliseconds := 120000
				)
			$job$
		);
	end if;
end
$$;
