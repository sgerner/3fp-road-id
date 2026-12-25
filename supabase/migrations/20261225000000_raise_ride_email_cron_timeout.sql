-- pg_net's default 5 second timeout cuts off slow runs and DNS lookups, so the call was
-- recorded as failed. Only timeout_milliseconds changes; cron.schedule updates the job by name.
do $$
begin
	if exists (select 1 from pg_extension where extname = 'pg_cron') then
		perform cron.schedule(
			'ride-email-reminders',
			'*/10 * * * *',
			$job$
			select net.http_post(
				url := (select value from private.app_settings where key = 'site_origin') || '/api/cron/ride-emails',
				headers := jsonb_build_object(
					'content-type', 'application/json',
					'x-cron-secret', (select secret from private.cron_secrets where name = 'ride_emails')
				),
				body := '{}'::jsonb,
				timeout_milliseconds := 60000
			);
			$job$
		);
	end if;
end
$$;
