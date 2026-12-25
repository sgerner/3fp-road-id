-- pg_cron never prunes cron.job_run_details, so keep a week of it.
-- Production applies this as supabase_admin, the role that owns the live jobs.
do $$
begin
	if exists (select 1 from pg_extension where extname = 'pg_cron') then
		perform cron.schedule(
			'purge-cron-run-history-daily',
			'30 4 * * *',
			$job$
			delete from cron.job_run_details where start_time < now() - interval '7 days';
			$job$
		);
	end if;
end
$$;
