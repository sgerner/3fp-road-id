-- Materialized rollup for the public upcoming rides directory (/ride and /api/rides).
-- Pre-joins earliest future scheduled occurrence, ride_details, host group,
-- difficulty levels, riding disciplines, and recurrence status so directory reads
-- execute as a single indexed query instead of multi-chunk PostgREST joins.

DROP MATERIALIZED VIEW IF EXISTS public.ride_directory_upcoming_mv;

CREATE MATERIALIZED VIEW public.ride_directory_upcoming_mv AS
SELECT
	ae.id,
	ae.title,
	ae.slug,
	ae.summary,
	ae.description,
	ae.timezone,
	ae.status,
	ae.host_user_id,
	ae.host_group_id,
	ae.start_location_name,
	ae.start_location_address,
	ae.start_latitude,
	ae.start_longitude,
	occ.starts_at AS next_occurrence_start,
	occ.ends_at AS next_occurrence_end,
	EXISTS (
		SELECT 1
		FROM public.activity_recurrence_rules arr
		WHERE arr.activity_event_id = ae.id
	) AS recurrence_enabled,
	CASE
		WHEN g.id IS NOT NULL THEN jsonb_build_object(
			'id', g.id,
			'slug', g.slug,
			'name', g.name,
			'city', g.city,
			'state_region', g.state_region
		)
		ELSE NULL
	END AS group_json,
	to_jsonb(rd.*) AS ride_details_json,
	COALESCE(diff.levels_json, '[]'::jsonb) AS difficulty_levels_json,
	COALESCE(diff.level_keys, ARRAY[]::text[]) AS difficulty_keys,
	COALESCE(disc.disciplines_json, '[]'::jsonb) AS riding_disciplines_json,
	lower(
		concat_ws(
			' ',
			ae.title,
			ae.summary,
			ae.description,
			ae.start_location_name,
			ae.start_location_address,
			g.name,
			rd.pace_notes,
			COALESCE(diff.search_names, ''),
			COALESCE(disc.search_names, '')
		)
	) AS search_text
FROM public.activity_events ae
INNER JOIN LATERAL (
	SELECT ao.starts_at, ao.ends_at
	FROM public.activity_occurrences ao
	WHERE ao.activity_event_id = ae.id
		AND ao.status = 'scheduled'
		AND ao.starts_at >= now()
	ORDER BY ao.starts_at ASC
	LIMIT 1
) occ ON true
LEFT JOIN public.groups g ON g.id = ae.host_group_id
LEFT JOIN public.ride_details rd ON rd.activity_event_id = ae.id
LEFT JOIN LATERAL (
	SELECT
		jsonb_agg(to_jsonb(rdl.*) ORDER BY rdl.id) AS levels_json,
		array_agg(DISTINCT lower(val)) FILTER (WHERE val IS NOT NULL AND val <> '') AS level_keys,
		string_agg(DISTINCT rdl.name, ' ') AS search_names
	FROM public.activity_x_ride_difficulty_levels axd
	INNER JOIN public.ride_difficulty_levels rdl ON rdl.id = axd.difficulty_level_id
	CROSS JOIN LATERAL (VALUES (rdl.name), (rdl.slug)) AS v(val)
	WHERE axd.activity_event_id = ae.id
) diff ON true
LEFT JOIN LATERAL (
	SELECT
		jsonb_agg(to_jsonb(rdisc.*) ORDER BY rdisc.id) AS disciplines_json,
		string_agg(DISTINCT rdisc.name, ' ') AS search_names
	FROM public.activity_x_riding_disciplines axr
	INNER JOIN public.riding_disciplines rdisc ON rdisc.id = axr.riding_discipline_id
	WHERE axr.activity_event_id = ae.id
) disc ON true
WHERE ae.activity_type = 'ride'
	AND ae.status = 'published'
WITH DATA;

CREATE UNIQUE INDEX ride_directory_upcoming_mv_id_idx
	ON public.ride_directory_upcoming_mv (id);

CREATE INDEX ride_directory_upcoming_mv_next_start_idx
	ON public.ride_directory_upcoming_mv (next_occurrence_start ASC, id ASC);

CREATE INDEX ride_directory_upcoming_mv_host_group_idx
	ON public.ride_directory_upcoming_mv (host_group_id)
	WHERE host_group_id IS NOT NULL;

CREATE INDEX ride_directory_upcoming_mv_difficulty_keys_idx
	ON public.ride_directory_upcoming_mv USING gin (difficulty_keys);

DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
		EXECUTE 'CREATE INDEX ride_directory_upcoming_mv_search_trgm_idx ON public.ride_directory_upcoming_mv USING gin (search_text gin_trgm_ops)';
	END IF;
END
$$;

GRANT SELECT ON public.ride_directory_upcoming_mv TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.refresh_ride_directory_upcoming_mv()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
	REFRESH MATERIALIZED VIEW CONCURRENTLY public.ride_directory_upcoming_mv;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_ride_directory_upcoming_mv() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refresh_ride_directory_upcoming_mv() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_ride_directory_upcoming_mv() TO service_role;

DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
		PERFORM cron.unschedule(jobid)
		FROM cron.job
		WHERE jobname = 'refresh-ride-directory-upcoming-mv-15m';

		PERFORM cron.schedule(
			'refresh-ride-directory-upcoming-mv-15m',
			'*/15 * * * *',
			'SELECT public.refresh_ride_directory_upcoming_mv();'
		);
	END IF;
END
$$;
