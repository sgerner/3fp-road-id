-- cron.job_run_details records "succeeded" even when the pg_net call fails; the real
-- outcomes are here. Returns the last hour's counts for GET /api/health/cron.
-- plpgsql resolves net._http_response only when called, so this installs without pg_net.
create or replace function public.cron_http_outcomes()
returns table (succeeded bigint, failed bigint)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
	return query
	select
		count(*) filter (where outcome.ok),
		count(*) filter (where not outcome.ok)
	from (
		select
			coalesce(response.status_code between 200 and 299, false)
				and response.timed_out is not true
				and response.error_msg is null as ok
		from net._http_response as response
		where response.created > now() - interval '1 hour'
	) as outcome;
end
$$;

revoke all on function public.cron_http_outcomes() from public, anon, authenticated;
grant execute on function public.cron_http_outcomes() to service_role;
