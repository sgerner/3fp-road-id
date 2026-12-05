insert into private.cron_secrets (name, secret)
values ('merch_sync_printful', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (name) do nothing;

do $$
declare
	v_job record;
begin
	for v_job in
		select jobid
		from cron.job
		where jobname = 'merch-sync-printful-hourly'
	loop
		perform cron.unschedule(v_job.jobid);
	end loop;
end;
$$;

select
	cron.schedule(
		'merch-sync-printful-hourly',
		'17 * * * *',
		$$
		select
			net.http_post(
				url := coalesce(
					(select value from private.app_settings where key = 'site_origin'),
					'https://3fp.org'
				) || '/api/cron/merch-sync-printful',
				headers := jsonb_build_object(
					'Content-Type', 'application/json',
					'x-cron-secret',
					(select secret from private.cron_secrets where name = 'merch_sync_printful')
				),
				body := jsonb_build_object('trigger', 'cron'),
				timeout_milliseconds := 120000
			) as request_id;
		$$
	);
