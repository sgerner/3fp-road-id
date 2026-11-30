-- Add structured external registration URL, external group/listing URL, and external organizer name
-- fields to ride_details, create re-run-safe pre-update backup tables for overwritten columns, and
-- safely backfill imported rides without destroying content, overwriting concurrent edits, or
-- touching native rides.

do $$
begin
	if not exists (
		select 1
		from pg_attribute
		where attrelid = 'public.ride_details'::regclass
			and attname = 'external_event_url'
			and not attisdropped
	) then
		alter table public.ride_details
			add column external_event_url text null;
	end if;

	if not exists (
		select 1
		from pg_attribute
		where attrelid = 'public.ride_details'::regclass
			and attname = 'external_group_url'
			and not attisdropped
	) then
		alter table public.ride_details
			add column external_group_url text null;
	end if;

	if not exists (
		select 1
		from pg_attribute
		where attrelid = 'public.ride_details'::regclass
			and attname = 'external_organizer_name'
			and not attisdropped
	) then
		alter table public.ride_details
			add column external_organizer_name text null;
	end if;

	if not exists (
		select 1
		from pg_constraint
		where conname = 'ride_details_external_event_url_check'
			and conrelid = 'public.ride_details'::regclass
	) then
		alter table public.ride_details
			add constraint ride_details_external_event_url_check
			check (
				external_event_url is null
				or (
					external_event_url = btrim(external_event_url)
					and external_event_url ~* '^https?://[^[:space:]/#?]+([/?#][^[:space:]]*)?$'
				)
			) not valid;
	end if;

	if not exists (
		select 1
		from pg_constraint
		where conname = 'ride_details_external_group_url_check'
			and conrelid = 'public.ride_details'::regclass
	) then
		alter table public.ride_details
			add constraint ride_details_external_group_url_check
			check (
				external_group_url is null
				or (
					external_group_url = btrim(external_group_url)
					and external_group_url ~* '^https?://[^[:space:]/#?]+([/?#][^[:space:]]*)?$'
				)
			) not valid;
	end if;

	if exists (
		select 1
		from pg_constraint
		where conname = 'ride_details_external_event_url_check'
			and conrelid = 'public.ride_details'::regclass
			and not convalidated
	) then
		alter table public.ride_details
			validate constraint ride_details_external_event_url_check;
	end if;

	if exists (
		select 1
		from pg_constraint
		where conname = 'ride_details_external_group_url_check'
			and conrelid = 'public.ride_details'::regclass
			and not convalidated
	) then
		alter table public.ride_details
			validate constraint ride_details_external_group_url_check;
	end if;
end
$$;

-- Session-scoped helper functions in pg_temp (dropped at the end of this migration) so URL validation,
-- saved-URL-only footer stripping, and placeholder venue checks stay exact and readable.

create or replace function pg_temp.clean_external_http_url(p_raw text)
returns text
language plpgsql
immutable
as $$
declare
	v_trimmed text;
begin
	if p_raw is null then
		return null;
	end if;
	v_trimmed := btrim(regexp_replace(btrim(p_raw), '[.,;:]+$', ''));
	if v_trimmed = '' then
		return null;
	end if;
	if v_trimmed ~* '^https?://[^[:space:]/#?]+([/?#][^[:space:]]*)?$' then
		return v_trimmed;
	end if;
	return null;
end;
$$;

create or replace function pg_temp.extract_more_info_links(p_description text)
returns table (
	first_url text,
	first_label text,
	second_url text
)
language plpgsql
immutable
as $$
declare
	v_lines text[];
	v_more_idx integer := 0;
	v_idx integer;
	v_line text;
	v_match text[];
	v_url text;
	v_label text;
begin
	first_url := null;
	first_label := null;
	second_url := null;

	if p_description is null or btrim(p_description) = '' then
		return next;
		return;
	end if;

	v_lines := string_to_array(replace(p_description, E'\r\n', E'\n'), E'\n');
	for v_idx in 1..coalesce(array_length(v_lines, 1), 0) loop
		if v_lines[v_idx] ~* '^[[:space:]]*More information:[[:space:]]*$' then
			v_more_idx := v_idx;
		elsif v_lines[v_idx] ~* '^[[:space:]]*More information:[[:space:]]*(https?://.+)$' then
			v_match := regexp_match(v_lines[v_idx], '^[[:space:]]*More information:[[:space:]]*(https?://.+)$', 'i');
			v_url := pg_temp.clean_external_http_url(v_match[1]);
			if v_url is not null then
				if first_url is null then
					first_url := v_url;
				elsif second_url is null and lower(v_url) <> lower(first_url) then
					second_url := v_url;
				end if;
			end if;
		end if;
	end loop;

	if v_more_idx = 0 or v_more_idx >= array_length(v_lines, 1) then
		return next;
		return;
	end if;

	for v_idx in (v_more_idx + 1)..array_length(v_lines, 1) loop
		v_line := btrim(v_lines[v_idx]);
		if v_line = '' then
			continue;
		end if;

		v_url := pg_temp.clean_external_http_url(v_line);
		v_label := null;

		if v_url is null then
			v_match := regexp_match(v_line, '^(.+?):[[:space:]]*(https?://.+)$', 'i');
			if v_match is not null then
				v_url := pg_temp.clean_external_http_url(v_match[2]);
				v_label := nullif(btrim(v_match[1]), '');
			end if;
		end if;

		if v_url is not null then
			if first_url is null then
				first_url := v_url;
				first_label := v_label;
			elsif second_url is null and lower(v_url) <> lower(first_url) then
				second_url := v_url;
			end if;
		end if;
	end loop;

	return next;
end;
$$;

create or replace function pg_temp.strip_saved_external_footers(
	p_description text,
	p_saved_event_url text,
	p_saved_group_url text,
	p_saved_organizer text,
	p_allow_trailing_bare_url boolean
)
returns text
language plpgsql
immutable
as $$
declare
	v_event_url text := lower(nullif(btrim(p_saved_event_url), ''));
	v_group_url text := lower(nullif(btrim(p_saved_group_url), ''));
	v_organizer text := lower(nullif(btrim(p_saved_organizer), ''));
	v_lines text[];
	v_keep boolean[];
	v_len integer;
	v_idx integer;
	v_more_idx integer := 0;
	v_more_stripped integer := 0;
	v_more_kept_nonblank integer := 0;
	v_suffix_start integer;
	v_line text;
	v_match text[];
	v_candidate_url text;
	v_any_stripped boolean := false;
	v_last_nonblank integer := 0;
	v_prior_nonblank boolean := false;
	v_out_lines text[] := array[]::text[];
	v_prev_blank boolean := false;
	v_joined text;
begin
	if p_description is null then
		return null;
	end if;

	v_lines := string_to_array(replace(p_description, E'\r\n', E'\n'), E'\n');
	v_len := coalesce(array_length(v_lines, 1), 0);
	if v_len = 0 then
		return p_description;
	end if;

	v_keep := array_fill(true, array[v_len]);

	-- Pass 1: Trailing "More information:" block — strip a link line only if its URL was saved to a column.
	for v_idx in 1..v_len loop
		if v_lines[v_idx] ~* '^[[:space:]]*More information:[[:space:]]*$' then
			v_more_idx := v_idx;
		end if;
	end loop;

	if v_more_idx > 0 and v_more_idx < v_len then
		for v_idx in (v_more_idx + 1)..v_len loop
			v_line := btrim(v_lines[v_idx]);
			if v_line = '' then
				continue;
			end if;

			v_candidate_url := pg_temp.clean_external_http_url(v_line);
			if v_candidate_url is null then
				v_match := regexp_match(v_line, '^(.+?):[[:space:]]*(https?://.+)$', 'i');
				if v_match is not null then
					v_candidate_url := pg_temp.clean_external_http_url(v_match[2]);
				end if;
			end if;

			if v_candidate_url is not null
				and (lower(v_candidate_url) = v_event_url or lower(v_candidate_url) = v_group_url)
			then
				v_keep[v_idx] := false;
				v_more_stripped := v_more_stripped + 1;
				v_any_stripped := true;
			else
				v_more_kept_nonblank := v_more_kept_nonblank + 1;
			end if;
		end loop;

		if v_more_stripped > 0 and v_more_kept_nonblank = 0 then
			v_keep[v_more_idx] := false;
			for v_idx in (v_more_idx + 1)..v_len loop
				if btrim(v_lines[v_idx]) = '' then
					v_keep[v_idx] := false;
				end if;
			end loop;
		end if;
	end if;

	-- Pass 2a: Explicit labeled footer URL lines whose exact URL was saved to a column.
	for v_idx in 1..v_len loop
		if not v_keep[v_idx] then
			continue;
		end if;
		v_line := btrim(v_lines[v_idx]);
		if v_line = '' then
			continue;
		end if;

		if v_line ~* '^(Meetup event|Meetup group page|Event link|WeeklyRides listing|More information):[[:space:]]*(https?://.+)$' then
			v_match := regexp_match(
				v_line,
				'^(?:Meetup event|Meetup group page|Event link|WeeklyRides listing|More information):[[:space:]]*(https?://.+)$',
				'i'
			);
			v_candidate_url := pg_temp.clean_external_http_url(v_match[1]);
			if v_candidate_url is not null
				and (lower(v_candidate_url) = v_event_url or lower(v_candidate_url) = v_group_url)
			then
				v_keep[v_idx] := false;
				v_any_stripped := true;
			end if;
		end if;
	end loop;

	-- Pass 2b: Contiguous trailing Meetup group organizer lines when organizer + URL were saved.
	v_suffix_start := v_len + 1;
	for v_idx in reverse v_len..1 loop
		if not v_keep[v_idx] then
			v_suffix_start := v_idx;
			continue;
		end if;
		v_line := btrim(v_lines[v_idx]);
		if v_line = ''
			or v_line ~* '^(Meetup group|Meetup event|Meetup group page|Event link|WeeklyRides listing|More information):'
		then
			v_suffix_start := v_idx;
		else
			exit;
		end if;
	end loop;

	if v_suffix_start <= v_len then
		for v_idx in v_suffix_start..v_len loop
			if not v_keep[v_idx] then
				continue;
			end if;
			v_line := btrim(v_lines[v_idx]);
			if v_line ~* '^Meetup group:[[:space:]]*(.*)$' then
				v_match := regexp_match(v_line, '^Meetup group:[[:space:]]*(.*)$', 'i');
				if v_organizer is not null
					and lower(btrim(v_match[1])) = v_organizer
					and (v_event_url is not null or v_group_url is not null)
				then
					v_keep[v_idx] := false;
					v_any_stripped := true;
				end if;
			end if;
		end loop;
	end if;

	-- Pass 3: Trailing bare URL line on unclaimed imported rides when that exact URL was saved.
	if p_allow_trailing_bare_url and (v_event_url is not null or v_group_url is not null) then
		for v_idx in reverse v_len..1 loop
			if v_keep[v_idx] and btrim(v_lines[v_idx]) <> '' then
				v_last_nonblank := v_idx;
				exit;
			end if;
		end loop;

		if v_last_nonblank > 1 then
			for v_idx in 1..(v_last_nonblank - 1) loop
				if v_keep[v_idx] and btrim(v_lines[v_idx]) <> '' then
					v_prior_nonblank := true;
					exit;
				end if;
			end loop;

			if v_prior_nonblank and btrim(v_lines[v_last_nonblank]) ~* '^https?://[^[:space:]]+$' then
				v_candidate_url := pg_temp.clean_external_http_url(v_lines[v_last_nonblank]);
				if v_candidate_url is not null
					and (lower(v_candidate_url) = v_event_url or lower(v_candidate_url) = v_group_url)
				then
					v_keep[v_last_nonblank] := false;
					v_any_stripped := true;
				end if;
			end if;
		end if;
	end if;

	-- Preserve untouched text byte-for-byte if no saved footer line was stripped.
	if not v_any_stripped then
		return p_description;
	end if;

	for v_idx in 1..v_len loop
		if not v_keep[v_idx] then
			continue;
		end if;
		if btrim(v_lines[v_idx]) = '' then
			if coalesce(array_length(v_out_lines, 1), 0) = 0 or v_prev_blank then
				continue;
			end if;
			v_out_lines := array_append(v_out_lines, '');
			v_prev_blank := true;
		else
			v_out_lines := array_append(v_out_lines, v_lines[v_idx]);
			v_prev_blank := false;
		end if;
	end loop;

	v_joined := btrim(array_to_string(v_out_lines, E'\n'), E' \t\r\n');
	return nullif(v_joined, '');
end;
$$;

create or replace function pg_temp.segment_has_street_number(p_segment text)
returns boolean
language plpgsql
immutable
as $$
declare
	v_seg text := btrim(coalesce(p_segment, ''));
begin
	if v_seg = '' then
		return false;
	end if;
	if v_seg !~ '[0-9]' or v_seg !~ '[[:alpha:]]' then
		return false;
	end if;
	-- State/province + numeric postal code (e.g. "CA 92118", "NSW 2016")
	if v_seg ~* '^[a-z]{2,3}[[:space:]]+[0-9]{4,6}(-[0-9]{4})?$' then
		return false;
	end if;
	-- Canadian postal code (alone or prefixed by province)
	if v_seg ~* '^([a-z]{2}[[:space:]]+)?[a-z][0-9][a-z][[:space:]]*[0-9][a-z][0-9]$' then
		return false;
	end if;
	-- UK postcode / outward district code (e.g. "X5", "CF10 3AT", "SW1A 1AA")
	if v_seg ~* '^[a-z]{1,2}[0-9][a-z0-9]?([[:space:]]*[0-9][a-z]{2})?$' then
		return false;
	end if;
	-- City + state + US ZIP with no street number before it (e.g. "Lake Bluff IL 60044")
	if v_seg ~* '^[[:alpha:][:space:].''-]+?[[:space:]]+[a-z]{2}[[:space:]]+[0-9]{5}(-[0-9]{4})?$' then
		return false;
	end if;
	-- City + trailing 5/6-digit postal/PIN code with no street number before it (e.g. "Bengaluru 560001")
	if v_seg ~* '^[[:alpha:][:space:].''-]+?[[:space:]]+[0-9]{5,6}$' then
		return false;
	end if;
	return true;
end;
$$;

create or replace function pg_temp.resolve_placeholder_venue_name(
	p_current_name text,
	p_address text
)
returns text
language plpgsql
immutable
as $$
declare
	v_segs text[];
	v_seg1 text;
	v_seg2 text;
begin
	-- Only replace placeholder values (exactly "Meetup event" case-insensitive, or empty).
	-- Never overwrite a real venue or event name.
	if btrim(coalesce(p_current_name, '')) <> ''
		and lower(btrim(p_current_name)) <> 'meetup event'
	then
		return p_current_name;
	end if;

	select array_agg(btrim(seg) order by idx)
	into v_segs
	from unnest(string_to_array(coalesce(p_address, ''), ',')) with ordinality as parts(seg, idx)
	where btrim(seg) <> '';

	if coalesce(array_length(v_segs, 1), 0) = 0 then
		return p_current_name;
	end if;

	v_seg1 := v_segs[1];
	v_seg2 := case when array_length(v_segs, 1) >= 2 then v_segs[2] else null end;

	if v_seg1 = '' or lower(v_seg1) = 'meetup event' or v_seg1 ~* '^[a-z]{2}$' then
		return p_current_name;
	end if;

	-- Leave unchanged if the address has no street number (e.g. bare city, region, or country).
	if not pg_temp.segment_has_street_number(v_seg1)
		and not pg_temp.segment_has_street_number(v_seg2)
	then
		return p_current_name;
	end if;

	if array_length(v_segs, 1) >= 2
		and not pg_temp.segment_has_street_number(v_seg1)
		and lower(v_seg1) = lower(v_segs[array_length(v_segs, 1)])
	then
		return p_current_name;
	end if;

	return v_seg1;
end;
$$;

-- Precompute exact backfill plans from a single consistent source snapshot in pg_temp, lock and
-- verify live tuples against their observed planning version (ctid, xmin, updated_at, and source
-- columns) inside one atomic transaction block before snapshotting backups or executing UPDATEs,
-- assert 1:1 candidate ID/count parity, and record exact post-UPDATE migrated_* values so manual
-- rollback is conflict-aware.

do $$
declare
	v_migration_updated_at timestamptz;
	v_ae_expected_count integer := 0;
	v_ae_backed_up_count integer := 0;
	v_ae_updated_count integer := 0;
	v_rd_expected_count integer := 0;
	v_rd_backed_up_count integer := 0;
	v_rd_updated_count integer := 0;
begin
	drop table if exists pg_temp.prior_backfill_edited_ids;
	create temp table prior_backfill_edited_ids (
		activity_event_id uuid primary key
	);

	if to_regclass('public.activity_events_backfill_20261124') is not null then
		alter table public.activity_events_backfill_20261124
			add column if not exists updated_at timestamptz,
			add column if not exists migrated_description text,
			add column if not exists migrated_summary text,
			add column if not exists migrated_start_location_name text,
			add column if not exists migrated_updated_at timestamptz;

		insert into pg_temp.prior_backfill_edited_ids (activity_event_id)
		select b.id
		from public.activity_events_backfill_20261124 b
		left join public.activity_events ae on ae.id = b.id
		left join public.ride_details rd on rd.activity_event_id = b.id
		where b.id is not null
			and (
				ae.id is null
				or (
					b.migrated_updated_at is not null
					and (
						ae.updated_at is distinct from b.migrated_updated_at
						or ae.description is distinct from b.migrated_description
						or ae.summary is distinct from b.migrated_summary
						or ae.start_location_name is distinct from b.migrated_start_location_name
						or (rd.activity_event_id is not null and rd.updated_at > b.migrated_updated_at)
					)
				)
			)
		on conflict (activity_event_id) do nothing;
	end if;

	if to_regclass('public.ride_details_backfill_20261124') is not null then
		alter table public.ride_details_backfill_20261124
			add column if not exists external_event_url text,
			add column if not exists external_group_url text,
			add column if not exists external_organizer_name text,
			add column if not exists updated_at timestamptz,
			add column if not exists migrated_pace_notes text,
			add column if not exists migrated_external_event_url text,
			add column if not exists migrated_external_group_url text,
			add column if not exists migrated_external_organizer_name text,
			add column if not exists migrated_updated_at timestamptz;

		insert into pg_temp.prior_backfill_edited_ids (activity_event_id)
		select b.activity_event_id
		from public.ride_details_backfill_20261124 b
		left join public.ride_details rd on rd.activity_event_id = b.activity_event_id
		left join public.activity_events ae on ae.id = b.activity_event_id
		where b.activity_event_id is not null
			and (
				rd.activity_event_id is null
				or (
					b.migrated_updated_at is not null
					and (
						rd.updated_at is distinct from b.migrated_updated_at
						or rd.pace_notes is distinct from b.migrated_pace_notes
						or rd.external_event_url is distinct from b.migrated_external_event_url
						or rd.external_group_url is distinct from b.migrated_external_group_url
						or rd.external_organizer_name is distinct from b.migrated_external_organizer_name
						or (ae.id is not null and ae.updated_at > b.migrated_updated_at)
					)
				)
			)
		on conflict (activity_event_id) do nothing;
	end if;

	drop table if exists pg_temp.ride_backfill_source_snapshot;
	create temp table ride_backfill_source_snapshot as
	select
		ae.id as activity_event_id,
		ae.ctid as ae_ctid,
		ae.xmin as ae_xmin,
		ae.updated_at as current_ae_updated_at,
		ae.source_event_id as current_source_event_id,
		ae.slug as current_slug,
		ae.title as current_title,
		ae.host_user_id as current_host_user_id,
		ae.host_group_id as current_host_group_id,
		ae.description as current_description,
		ae.summary as current_summary,
		ae.start_location_name as current_location_name,
		ae.start_location_address as current_location_address,
		(rd.activity_event_id is not null) as has_ride_details,
		rd.ctid as rd_ctid,
		rd.xmin as rd_xmin,
		rd.updated_at as current_rd_updated_at,
		rd.pace_notes as current_pace_notes,
		rd.external_event_url as current_event_url,
		rd.external_group_url as current_group_url,
		rd.external_organizer_name as current_organizer_name
	from public.activity_events ae
	left join public.ride_details rd on rd.activity_event_id = ae.id
	where ae.activity_type = 'ride'
		and ae.source_event_id is not null
		and btrim(ae.source_event_id) <> ''
		and not exists (
			select 1
			from pg_temp.prior_backfill_edited_ids p
			where p.activity_event_id = ae.id
		);

	drop table if exists pg_temp.ride_external_backfill_plan;
	create temp table ride_external_backfill_plan as
	with candidates as (
		select
			s.activity_event_id,
			s.current_event_url,
			s.current_group_url,
			s.current_organizer_name,
			s.current_source_event_id as source_event_id,
			s.current_slug as slug,
			s.current_title as title,
			s.current_description as description,
			s.current_host_user_id as host_user_id,
			s.current_host_group_id as host_group_id,
			pg_temp.clean_external_http_url(s.current_source_event_id) as source_url,
			pg_temp.clean_external_http_url(
				(regexp_match(coalesce(s.current_description, ''), '(?:^|\n)[[:space:]]*Meetup event:[[:space:]]*([^\r\n]+)', 'i'))[1]
			) as meetup_event_url,
			pg_temp.clean_external_http_url(
				(regexp_match(coalesce(s.current_description, ''), '(?:^|\n)[[:space:]]*Meetup group page:[[:space:]]*([^\r\n]+)', 'i'))[1]
			) as meetup_group_url,
			nullif(
				btrim((regexp_match(coalesce(s.current_description, ''), '(?:^|\n)[[:space:]]*Meetup group:[[:space:]]*([^\r\n]+)', 'i'))[1]),
				''
			) as meetup_group_name,
			pg_temp.clean_external_http_url(
				(regexp_match(coalesce(s.current_description, ''), '(?:^|\n)[[:space:]]*Event link:[[:space:]]*([^\r\n]+)', 'i'))[1]
			) as wr_event_url,
			pg_temp.clean_external_http_url(
				(regexp_match(coalesce(s.current_description, ''), '(?:^|\n)[[:space:]]*WeeklyRides listing:[[:space:]]*([^\r\n]+)', 'i'))[1]
			) as wr_listing_url,
			mi.first_url as more_info_first_url,
			mi.first_label as more_info_first_label,
			mi.second_url as more_info_second_url
		from pg_temp.ride_backfill_source_snapshot s
		left join lateral pg_temp.extract_more_info_links(s.current_description) mi on true
		where s.has_ride_details
	),
	extracted as (
		select
			c.activity_event_id,
			c.current_event_url,
			c.current_group_url,
			c.current_organizer_name,
			case
				when coalesce(c.source_event_id, '') ~* '(^meetup:|meetup\.com/)'
					or c.slug like 'meetup-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*(Meetup group:|Meetup event:|Meetup group page:)'
				then coalesce(c.meetup_event_url, c.source_url, c.more_info_first_url)
				when coalesce(c.source_event_id, '') ~* 'weeklyrides\.com'
					or c.slug like 'weeklyrides-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*WeeklyRides listing:'
				then coalesce(c.wr_event_url, c.wr_listing_url, c.source_url, c.more_info_first_url)
				when c.wr_event_url is not null
				then c.wr_event_url
				when c.more_info_first_url is not null
				then c.more_info_first_url
				when c.host_user_id is null
					and c.host_group_id is null
					and coalesce(c.description, '') ~* '(?:^|\n)[[:space:]]*(https?://[^[:space:]]+)[[:space:]]*$'
				then coalesce(
					pg_temp.clean_external_http_url(
						(regexp_match(coalesce(c.description, ''), '(?:^|\n)[[:space:]]*(https?://[^[:space:]]+)[[:space:]]*$', 'i'))[1]
					),
					c.source_url
				)
				else c.source_url
			end as extracted_event_url,
			case
				when coalesce(c.source_event_id, '') ~* '(^meetup:|meetup\.com/)'
					or c.slug like 'meetup-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*(Meetup group:|Meetup event:|Meetup group page:)'
				then coalesce(c.meetup_group_url, c.more_info_second_url)
				when coalesce(c.source_event_id, '') ~* 'weeklyrides\.com'
					or c.slug like 'weeklyrides-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*WeeklyRides listing:'
				then coalesce(
					case
						when c.wr_listing_url is not null
							and lower(c.wr_listing_url) is distinct from lower(
								coalesce(c.current_event_url, c.wr_event_url, c.wr_listing_url, c.source_url)
							)
						then c.wr_listing_url
						else null
					end,
					c.more_info_second_url
				)
				else c.more_info_second_url
			end as extracted_group_url,
			case
				when coalesce(c.source_event_id, '') ~* '(^meetup:|meetup\.com/)'
					or c.slug like 'meetup-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*(Meetup group:|Meetup event:|Meetup group page:)'
				then c.meetup_group_name
				when coalesce(c.source_event_id, '') ~* 'weeklyrides\.com'
					or c.slug like 'weeklyrides-%'
					or coalesce(c.description, '') ~* '(^|\n)[[:space:]]*WeeklyRides listing:'
				then (
					case
						when c.wr_event_url ~* '^https?://(?:www\.)?meetup\.com/([^/?#]+)'
						then initcap(replace((regexp_match(c.wr_event_url, '^https?://(?:www\.)?meetup\.com/([^/?#]+)', 'i'))[1], '-', ' '))
						when c.wr_event_url is not null
							and c.wr_event_url !~* '^https?://([^/]+\.)?(weeklyrides\.com|facebook\.com|fb\.me|instagram\.com|eventbrite\.com)(/|$)'
						then lower(regexp_replace((regexp_match(c.wr_event_url, '^https?://([^/?#:]+)', 'i'))[1], '^www\.', '', 'i'))
						else 'WeeklyRides'
					end
				)
				when c.more_info_first_label is not null
					and lower(c.more_info_first_label) not in (
						'meetup event',
						'meetup group',
						'meetup group page',
						'weeklyrides listing',
						'reference link',
						'event link',
						'more info',
						'more information',
						'website',
						'register',
						'click here'
					)
				then c.more_info_first_label
				else null
			end as extracted_organizer_name
		from candidates c
	)
	select
		e.activity_event_id,
		coalesce(e.current_event_url, e.extracted_event_url) as final_event_url,
		coalesce(
			e.current_group_url,
			case
				when e.extracted_group_url is not null
					and lower(e.extracted_group_url) is distinct from lower(coalesce(e.current_event_url, e.extracted_event_url))
				then e.extracted_group_url
				else null
			end
		) as final_group_url,
		coalesce(e.current_organizer_name, nullif(btrim(e.extracted_organizer_name), '')) as final_organizer_name,
		(
			(e.current_event_url is null and e.extracted_event_url is not null)
			or (
				e.current_group_url is null
				and e.extracted_group_url is not null
				and lower(e.extracted_group_url) is distinct from lower(coalesce(e.current_event_url, e.extracted_event_url))
			)
			or (e.current_organizer_name is null and nullif(btrim(e.extracted_organizer_name), '') is not null)
		) as needs_external_update
	from extracted e;

	drop table if exists pg_temp.activity_events_backfill_plan;
	create temp table activity_events_backfill_plan as
	with candidate_activities as (
		select
			s.activity_event_id as id,
			s.ae_ctid,
			s.ae_xmin,
			s.current_ae_updated_at,
			s.current_source_event_id,
			s.current_slug,
			s.current_title,
			s.current_host_user_id,
			s.current_host_group_id,
			s.current_summary,
			s.current_description,
			s.current_location_name,
			s.current_location_address,
			pg_temp.strip_saved_external_footers(
				s.current_description,
				coalesce(ep.final_event_url, s.current_event_url),
				coalesce(ep.final_group_url, s.current_group_url),
				coalesce(ep.final_organizer_name, s.current_organizer_name),
				(s.current_host_user_id is null and s.current_host_group_id is null)
			) as next_description,
			pg_temp.resolve_placeholder_venue_name(
				s.current_location_name,
				s.current_location_address
			) as next_location_name,
			coalesce(ep.final_event_url, s.current_event_url) as saved_event_url,
			coalesce(ep.final_group_url, s.current_group_url) as saved_group_url,
			coalesce(ep.final_organizer_name, s.current_organizer_name) as saved_organizer_name
		from pg_temp.ride_backfill_source_snapshot s
		left join pg_temp.ride_external_backfill_plan ep on ep.activity_event_id = s.activity_event_id
	),
	resolved_activities as (
		select
			ca.id,
			ca.ae_ctid,
			ca.ae_xmin,
			ca.current_ae_updated_at,
			ca.current_source_event_id,
			ca.current_slug,
			ca.current_title,
			ca.current_host_user_id,
			ca.current_host_group_id,
			ca.current_description,
			ca.current_summary,
			ca.current_location_name,
			ca.current_location_address,
			ca.next_description,
			case
				when ca.current_summary is not null
					and ca.current_summary ~* '(^|\n)[[:space:]]*(Meetup group:|Meetup event:|Meetup group page:|Event link:|WeeklyRides listing:|More information:)'
				then coalesce(
					pg_temp.strip_saved_external_footers(
						ca.current_summary,
						ca.saved_event_url,
						ca.saved_group_url,
						ca.saved_organizer_name,
						false
					),
					ca.current_summary
				)
				else ca.current_summary
			end as next_summary,
			ca.next_location_name
		from candidate_activities ca
	)
	select
		ra.id,
		ra.ae_ctid,
		ra.ae_xmin,
		ra.current_ae_updated_at,
		ra.current_source_event_id,
		ra.current_slug,
		ra.current_title,
		ra.current_host_user_id,
		ra.current_host_group_id,
		ra.current_description,
		ra.current_summary,
		ra.current_location_name,
		ra.current_location_address,
		ra.next_description,
		ra.next_summary,
		ra.next_location_name
	from resolved_activities ra
	where ra.current_description is distinct from ra.next_description
		or ra.current_summary is distinct from ra.next_summary
		or ra.current_location_name is distinct from ra.next_location_name;

	drop table if exists pg_temp.ride_details_backfill_plan;
	create temp table ride_details_backfill_plan as
	with candidate_details as (
		select
			s.activity_event_id,
			s.rd_ctid,
			s.rd_xmin,
			s.current_rd_updated_at,
			s.current_pace_notes,
			s.current_event_url,
			s.current_group_url,
			s.current_organizer_name,
			s.current_summary,
			s.current_description,
			ap.next_summary,
			ap.next_description,
			coalesce(ep.final_event_url, s.current_event_url) as next_event_url,
			coalesce(ep.final_group_url, s.current_group_url) as next_group_url,
			coalesce(ep.final_organizer_name, s.current_organizer_name) as next_organizer_name,
			case
				when s.current_pace_notes is not null
					and s.current_pace_notes ~* '(^|\n)[[:space:]]*(Meetup group:|Meetup event:|Meetup group page:|Event link:|WeeklyRides listing:|More information:)'
				then pg_temp.strip_saved_external_footers(
					s.current_pace_notes,
					coalesce(ep.final_event_url, s.current_event_url),
					coalesce(ep.final_group_url, s.current_group_url),
					coalesce(ep.final_organizer_name, s.current_organizer_name),
					false
				)
				else s.current_pace_notes
			end as stripped_pace_notes
		from pg_temp.ride_backfill_source_snapshot s
		left join pg_temp.ride_external_backfill_plan ep on ep.activity_event_id = s.activity_event_id
		left join pg_temp.activity_events_backfill_plan ap on ap.id = s.activity_event_id
		where s.has_ride_details
	),
	resolved_details as (
		select
			cd.activity_event_id,
			cd.rd_ctid,
			cd.rd_xmin,
			cd.current_rd_updated_at,
			cd.current_pace_notes,
			cd.current_event_url,
			cd.current_group_url,
			cd.current_organizer_name,
			case
				when cd.current_pace_notes is null then null
				when btrim(cd.current_pace_notes) = '' then null
				when lower(btrim(cd.current_pace_notes)) = lower(btrim(coalesce(cd.current_summary, '')))
					or lower(btrim(cd.current_pace_notes)) = lower(btrim(coalesce(cd.current_description, '')))
					or lower(btrim(cd.current_pace_notes)) = lower(btrim(coalesce(cd.next_summary, cd.current_summary, '')))
					or lower(btrim(cd.current_pace_notes)) = lower(btrim(coalesce(cd.next_description, cd.current_description, '')))
				then null
				when cd.stripped_pace_notes is null or btrim(cd.stripped_pace_notes) = '' then null
				when lower(btrim(cd.stripped_pace_notes)) = lower(btrim(coalesce(cd.current_summary, '')))
					or lower(btrim(cd.stripped_pace_notes)) = lower(btrim(coalesce(cd.current_description, '')))
					or lower(btrim(cd.stripped_pace_notes)) = lower(btrim(coalesce(cd.next_summary, cd.current_summary, '')))
					or lower(btrim(cd.stripped_pace_notes)) = lower(btrim(coalesce(cd.next_description, cd.current_description, '')))
				then null
				else cd.stripped_pace_notes
			end as next_pace_notes,
			cd.next_event_url,
			cd.next_group_url,
			cd.next_organizer_name
		from candidate_details cd
	)
	select
		r.activity_event_id,
		r.rd_ctid,
		r.rd_xmin,
		r.current_rd_updated_at,
		r.current_pace_notes,
		r.current_event_url,
		r.current_group_url,
		r.current_organizer_name,
		r.next_pace_notes,
		r.next_event_url,
		r.next_group_url,
		r.next_organizer_name
	from resolved_details r
	where r.current_pace_notes is distinct from r.next_pace_notes
		or r.current_event_url is distinct from r.next_event_url
		or r.current_group_url is distinct from r.next_group_url
		or r.current_organizer_name is distinct from r.next_organizer_name;

	-- Establish an explicit per-row protected write window (FOR NO KEY UPDATE in deterministic PK order)
	-- held across backup creation and UPDATEs inside this transaction, and skip any coupled ride whose
	-- activity_events or ride_details row changed after planning.

	drop table if exists pg_temp.backfill_candidate_ids;
	create temp table backfill_candidate_ids as
	select ap.id as activity_event_id from pg_temp.activity_events_backfill_plan ap
	union
	select rp.activity_event_id from pg_temp.ride_details_backfill_plan rp;

	drop table if exists pg_temp.locked_activity_events;
	create temp table locked_activity_events as
	select ae.id as activity_event_id
	from public.activity_events ae
	join pg_temp.backfill_candidate_ids c on c.activity_event_id = ae.id
	join pg_temp.ride_backfill_source_snapshot s on s.activity_event_id = ae.id
	where ae.activity_type = 'ride'
		and ae.ctid = s.ae_ctid
		and (ae.xmin = s.ae_xmin or ae.xmin = '2'::xid)
		and ae.updated_at is not distinct from s.current_ae_updated_at
		and ae.source_event_id is not distinct from s.current_source_event_id
		and ae.slug is not distinct from s.current_slug
		and ae.title is not distinct from s.current_title
		and ae.host_user_id is not distinct from s.current_host_user_id
		and ae.host_group_id is not distinct from s.current_host_group_id
		and ae.description is not distinct from s.current_description
		and ae.summary is not distinct from s.current_summary
		and ae.start_location_name is not distinct from s.current_location_name
		and ae.start_location_address is not distinct from s.current_location_address
	order by ae.id
	for no key update of ae;

	drop table if exists pg_temp.locked_ride_details;
	create temp table locked_ride_details as
	select rd.activity_event_id
	from public.ride_details rd
	join pg_temp.locked_activity_events lae on lae.activity_event_id = rd.activity_event_id
	join pg_temp.ride_backfill_source_snapshot s
		on s.activity_event_id = rd.activity_event_id
		and s.has_ride_details
	where rd.ctid = s.rd_ctid
		and (rd.xmin = s.rd_xmin or rd.xmin = '2'::xid)
		and rd.updated_at is not distinct from s.current_rd_updated_at
		and rd.pace_notes is not distinct from s.current_pace_notes
		and rd.external_event_url is not distinct from s.current_event_url
		and rd.external_group_url is not distinct from s.current_group_url
		and rd.external_organizer_name is not distinct from s.current_organizer_name
	order by rd.activity_event_id
	for no key update of rd;

	drop table if exists pg_temp.verified_backfill_ids;
	create temp table verified_backfill_ids as
	select s.activity_event_id
	from pg_temp.ride_backfill_source_snapshot s
	join pg_temp.locked_activity_events lae on lae.activity_event_id = s.activity_event_id
	where (
			not s.has_ride_details
			and not exists (
				select 1
				from public.ride_details rd2
				where rd2.activity_event_id = s.activity_event_id
			)
		)
		or (
			s.has_ride_details
			and exists (
				select 1
				from pg_temp.locked_ride_details lrd
				where lrd.activity_event_id = s.activity_event_id
			)
		);

	drop table if exists pg_temp.verified_activity_events_plan;
	create temp table verified_activity_events_plan as
	select ap.*
	from pg_temp.activity_events_backfill_plan ap
	join pg_temp.verified_backfill_ids v on v.activity_event_id = ap.id;

	drop table if exists pg_temp.verified_ride_details_plan;
	create temp table verified_ride_details_plan as
	select rp.*
	from pg_temp.ride_details_backfill_plan rp
	join pg_temp.verified_backfill_ids v on v.activity_event_id = rp.activity_event_id;

	v_migration_updated_at := greatest(
		timezone('utc', clock_timestamp()),
		coalesce(
			(select max(ap.current_ae_updated_at) from pg_temp.verified_activity_events_plan ap),
			'-infinity'::timestamptz
		) + interval '1 microsecond',
		coalesce(
			(select max(rp.current_rd_updated_at) from pg_temp.verified_ride_details_plan rp),
			'-infinity'::timestamptz
		) + interval '1 microsecond'
	);

	-- Snapshot verified pre-update rows before executing any UPDATE.
	if to_regclass('public.activity_events_backfill_20261124') is null then
		create table public.activity_events_backfill_20261124 as
		select
			ae.id,
			ae.description,
			ae.summary,
			ae.start_location_name,
			ae.updated_at,
			ap.next_description as migrated_description,
			ap.next_summary as migrated_summary,
			ap.next_location_name as migrated_start_location_name,
			v_migration_updated_at as migrated_updated_at
		from public.activity_events ae
		join pg_temp.verified_activity_events_plan ap on ap.id = ae.id;
	else
		update public.activity_events_backfill_20261124 b
		set
			migrated_description = ap.next_description,
			migrated_summary = ap.next_summary,
			migrated_start_location_name = ap.next_location_name,
			migrated_updated_at = v_migration_updated_at
		from pg_temp.verified_activity_events_plan ap
		where b.id = ap.id;

		insert into public.activity_events_backfill_20261124 (
			id,
			description,
			summary,
			start_location_name,
			updated_at,
			migrated_description,
			migrated_summary,
			migrated_start_location_name,
			migrated_updated_at
		)
		select
			ae.id,
			ae.description,
			ae.summary,
			ae.start_location_name,
			ae.updated_at,
			ap.next_description,
			ap.next_summary,
			ap.next_location_name,
			v_migration_updated_at
		from public.activity_events ae
		join pg_temp.verified_activity_events_plan ap on ap.id = ae.id
		where ae.id not in (
			select b.id
			from public.activity_events_backfill_20261124 b
			where b.id is not null
		);
	end if;

	create unique index if not exists activity_events_backfill_20261124_id_uidx
		on public.activity_events_backfill_20261124 (id);

	if to_regclass('public.ride_details_backfill_20261124') is null then
		create table public.ride_details_backfill_20261124 as
		select
			rd.activity_event_id,
			rd.pace_notes,
			rd.external_event_url,
			rd.external_group_url,
			rd.external_organizer_name,
			rd.updated_at,
			rp.next_pace_notes as migrated_pace_notes,
			rp.next_event_url as migrated_external_event_url,
			rp.next_group_url as migrated_external_group_url,
			rp.next_organizer_name as migrated_external_organizer_name,
			v_migration_updated_at as migrated_updated_at
		from public.ride_details rd
		join pg_temp.verified_ride_details_plan rp on rp.activity_event_id = rd.activity_event_id;
	else
		update public.ride_details_backfill_20261124 b
		set
			migrated_pace_notes = rp.next_pace_notes,
			migrated_external_event_url = rp.next_event_url,
			migrated_external_group_url = rp.next_group_url,
			migrated_external_organizer_name = rp.next_organizer_name,
			migrated_updated_at = v_migration_updated_at
		from pg_temp.verified_ride_details_plan rp
		where b.activity_event_id = rp.activity_event_id;

		insert into public.ride_details_backfill_20261124 (
			activity_event_id,
			pace_notes,
			external_event_url,
			external_group_url,
			external_organizer_name,
			updated_at,
			migrated_pace_notes,
			migrated_external_event_url,
			migrated_external_group_url,
			migrated_external_organizer_name,
			migrated_updated_at
		)
		select
			rd.activity_event_id,
			rd.pace_notes,
			rd.external_event_url,
			rd.external_group_url,
			rd.external_organizer_name,
			rd.updated_at,
			rp.next_pace_notes,
			rp.next_event_url,
			rp.next_group_url,
			rp.next_organizer_name,
			v_migration_updated_at
		from public.ride_details rd
		join pg_temp.verified_ride_details_plan rp on rp.activity_event_id = rd.activity_event_id
		where rd.activity_event_id not in (
			select b.activity_event_id
			from public.ride_details_backfill_20261124 b
			where b.activity_event_id is not null
		);
	end if;

	create unique index if not exists ride_details_backfill_20261124_id_uidx
		on public.ride_details_backfill_20261124 (activity_event_id);

	alter table public.activity_events_backfill_20261124 enable row level security;
	alter table public.ride_details_backfill_20261124 enable row level security;

	revoke all on table
		public.activity_events_backfill_20261124,
		public.ride_details_backfill_20261124
	from public, anon, authenticated;

	select count(*) into v_rd_expected_count from pg_temp.verified_ride_details_plan;
	select count(distinct b.activity_event_id)
	into v_rd_backed_up_count
	from pg_temp.verified_ride_details_plan rp
	join public.ride_details_backfill_20261124 b on b.activity_event_id = rp.activity_event_id;

	if v_rd_backed_up_count <> v_rd_expected_count then
		raise exception 'ride_details backfill backup candidate mismatch: expected %, backed up %',
			v_rd_expected_count, v_rd_backed_up_count;
	end if;

	select count(*) into v_ae_expected_count from pg_temp.verified_activity_events_plan;
	select count(distinct b.id)
	into v_ae_backed_up_count
	from pg_temp.verified_activity_events_plan ap
	join public.activity_events_backfill_20261124 b on b.id = ap.id;

	if v_ae_backed_up_count <> v_ae_expected_count then
		raise exception 'activity_events backfill backup candidate mismatch: expected %, backed up %',
			v_ae_expected_count, v_ae_backed_up_count;
	end if;

	-- 1. Apply verified pace_notes and external_* updates with explicit source-version guards,
	--    recording exact post-trigger values in ride_details_backfill_20261124.
	with updated_rd as (
		update public.ride_details rd
		set
			pace_notes = rp.next_pace_notes,
			external_event_url = rp.next_event_url,
			external_group_url = rp.next_group_url,
			external_organizer_name = rp.next_organizer_name,
			updated_at = v_migration_updated_at
		from pg_temp.verified_ride_details_plan rp
		where rd.activity_event_id = rp.activity_event_id
			and rd.ctid = rp.rd_ctid
			and (rd.xmin = rp.rd_xmin or rd.xmin = '2'::xid)
			and rd.updated_at is not distinct from rp.current_rd_updated_at
			and rd.pace_notes is not distinct from rp.current_pace_notes
			and rd.external_event_url is not distinct from rp.current_event_url
			and rd.external_group_url is not distinct from rp.current_group_url
			and rd.external_organizer_name is not distinct from rp.current_organizer_name
			and (
				rd.pace_notes is distinct from rp.next_pace_notes
				or rd.external_event_url is distinct from rp.next_event_url
				or rd.external_group_url is distinct from rp.next_group_url
				or rd.external_organizer_name is distinct from rp.next_organizer_name
			)
		returning
			rd.activity_event_id,
			rd.pace_notes,
			rd.external_event_url,
			rd.external_group_url,
			rd.external_organizer_name,
			rd.updated_at
	)
	update public.ride_details_backfill_20261124 b
	set
		migrated_pace_notes = u.pace_notes,
		migrated_external_event_url = u.external_event_url,
		migrated_external_group_url = u.external_group_url,
		migrated_external_organizer_name = u.external_organizer_name,
		migrated_updated_at = u.updated_at
	from updated_rd u
	where b.activity_event_id = u.activity_event_id;

	get diagnostics v_rd_updated_count = row_count;
	if v_rd_updated_count <> v_rd_expected_count then
		raise exception 'ride_details backfill updated count (%) did not match verified candidate count (%)',
			v_rd_updated_count, v_rd_expected_count;
	end if;

	-- 2. Apply verified description, summary, and placeholder start_location_name updates with explicit
	--    source-version guards, recording exact post-trigger values in activity_events_backfill_20261124.
	with updated_ae as (
		update public.activity_events ae
		set
			description = ap.next_description,
			summary = ap.next_summary,
			start_location_name = ap.next_location_name,
			updated_at = v_migration_updated_at
		from pg_temp.verified_activity_events_plan ap
		where ae.id = ap.id
			and ae.activity_type = 'ride'
			and ae.ctid = ap.ae_ctid
			and (ae.xmin = ap.ae_xmin or ae.xmin = '2'::xid)
			and ae.updated_at is not distinct from ap.current_ae_updated_at
			and ae.source_event_id is not distinct from ap.current_source_event_id
			and ae.slug is not distinct from ap.current_slug
			and ae.title is not distinct from ap.current_title
			and ae.host_user_id is not distinct from ap.current_host_user_id
			and ae.host_group_id is not distinct from ap.current_host_group_id
			and ae.description is not distinct from ap.current_description
			and ae.summary is not distinct from ap.current_summary
			and ae.start_location_name is not distinct from ap.current_location_name
			and ae.start_location_address is not distinct from ap.current_location_address
			and (
				ae.description is distinct from ap.next_description
				or ae.summary is distinct from ap.next_summary
				or ae.start_location_name is distinct from ap.next_location_name
			)
		returning
			ae.id,
			ae.description,
			ae.summary,
			ae.start_location_name,
			ae.updated_at
	)
	update public.activity_events_backfill_20261124 b
	set
		migrated_description = u.description,
		migrated_summary = u.summary,
		migrated_start_location_name = u.start_location_name,
		migrated_updated_at = u.updated_at
	from updated_ae u
	where b.id = u.id;

	get diagnostics v_ae_updated_count = row_count;
	if v_ae_updated_count <> v_ae_expected_count then
		raise exception 'activity_events backfill updated count (%) did not match verified candidate count (%)',
			v_ae_updated_count, v_ae_expected_count;
	end if;

	drop table if exists pg_temp.verified_ride_details_plan;
	drop table if exists pg_temp.verified_activity_events_plan;
	drop table if exists pg_temp.verified_backfill_ids;
	drop table if exists pg_temp.locked_ride_details;
	drop table if exists pg_temp.locked_activity_events;
	drop table if exists pg_temp.backfill_candidate_ids;
	drop table if exists pg_temp.ride_details_backfill_plan;
	drop table if exists pg_temp.activity_events_backfill_plan;
	drop table if exists pg_temp.ride_external_backfill_plan;
	drop table if exists pg_temp.ride_backfill_source_snapshot;
	drop table if exists pg_temp.prior_backfill_edited_ids;
end
$$;

drop function if exists pg_temp.resolve_placeholder_venue_name(text, text);
drop function if exists pg_temp.segment_has_street_number(text);
drop function if exists pg_temp.strip_saved_external_footers(text, text, text, text, boolean);
drop function if exists pg_temp.extract_more_info_links(text);
drop function if exists pg_temp.clean_external_http_url(text);

-- Preflight validation (read-only on a production-like copy before supabase db push):
-- begin;
-- \i supabase/migrations/20261126231500_add_structured_external_ride_fields.sql
-- select
-- 	(select count(*) from public.activity_events_backfill_20261124) as activity_events_candidates,
-- 	(select count(*) from public.activity_events_backfill_20261124 where description is distinct from migrated_description) as descriptions_changed,
-- 	(select count(*) from public.activity_events_backfill_20261124 where summary is distinct from migrated_summary) as summaries_changed,
-- 	(select count(*) from public.activity_events_backfill_20261124 where start_location_name is distinct from migrated_start_location_name) as venues_changed,
-- 	(select count(*) from public.ride_details_backfill_20261124) as ride_details_candidates,
-- 	(select count(*) from public.ride_details_backfill_20261124 where pace_notes is distinct from migrated_pace_notes) as pace_notes_changed,
-- 	(select count(*) from public.ride_details_backfill_20261124 where external_event_url is distinct from migrated_external_event_url) as event_urls_set,
-- 	(select count(*) from public.ride_details_backfill_20261124 where external_group_url is distinct from migrated_external_group_url) as group_urls_set,
-- 	(select count(*) from public.ride_details_backfill_20261124 where external_organizer_name is distinct from migrated_external_organizer_name) as organizers_set;
-- select id as candidate_activity_event_id from public.activity_events_backfill_20261124
-- union
-- select activity_event_id from public.ride_details_backfill_20261124
-- order by 1;
-- rollback;

-- Rollback (manual):
-- -- Conflict-aware restore from backup tables. Any ride modified after the migration (where live
-- -- columns or updated_at diverge from migrated_* on either activity_events or ride_details) is
-- -- skipped so post-migration edits and moved external_* URLs are preserved, and is surfaced in
-- -- pg_temp.backfill_restore_conflicts for manual operator resolution.
-- begin;
-- do $$
-- begin
-- 	perform 1
-- 	from public.activity_events ae
-- 	where ae.id in (
-- 		select id from public.activity_events_backfill_20261124
-- 		union
-- 		select activity_event_id from public.ride_details_backfill_20261124
-- 	)
-- 	order by ae.id
-- 	for no key update of ae;
--
-- 	perform 1
-- 	from public.ride_details rd
-- 	where rd.activity_event_id in (
-- 		select id from public.activity_events_backfill_20261124
-- 		union
-- 		select activity_event_id from public.ride_details_backfill_20261124
-- 	)
-- 	order by rd.activity_event_id
-- 	for no key update of rd;
-- end
-- $$;
--
-- drop table if exists pg_temp.backfill_restore_conflicts;
-- create temp table backfill_restore_conflicts as
-- with backed_up_ids as (
-- 	select id as activity_event_id from public.activity_events_backfill_20261124 where id is not null
-- 	union
-- 	select activity_event_id from public.ride_details_backfill_20261124 where activity_event_id is not null
-- )
-- select
-- 	ids.activity_event_id,
-- 	(
-- 		(
-- 			ba.id is not null and (
-- 				ae.id is null
-- 				or ba.migrated_updated_at is null
-- 				or ae.updated_at is distinct from ba.migrated_updated_at
-- 				or ae.description is distinct from ba.migrated_description
-- 				or ae.summary is distinct from ba.migrated_summary
-- 				or ae.start_location_name is distinct from ba.migrated_start_location_name
-- 			)
-- 		)
-- 		or (
-- 			ba.id is null
-- 			and brd.activity_event_id is not null
-- 			and brd.migrated_updated_at is not null
-- 			and ae.id is not null
-- 			and ae.updated_at > brd.migrated_updated_at
-- 		)
-- 	) as activity_events_modified_since_migration,
-- 	(
-- 		(
-- 			brd.activity_event_id is not null and (
-- 				rd.activity_event_id is null
-- 				or brd.migrated_updated_at is null
-- 				or rd.updated_at is distinct from brd.migrated_updated_at
-- 				or rd.pace_notes is distinct from brd.migrated_pace_notes
-- 				or rd.external_event_url is distinct from brd.migrated_external_event_url
-- 				or rd.external_group_url is distinct from brd.migrated_external_group_url
-- 				or rd.external_organizer_name is distinct from brd.migrated_external_organizer_name
-- 			)
-- 		)
-- 		or (
-- 			brd.activity_event_id is null
-- 			and ba.id is not null
-- 			and ba.migrated_updated_at is not null
-- 			and rd.activity_event_id is not null
-- 			and rd.updated_at > ba.migrated_updated_at
-- 		)
-- 	) as ride_details_modified_since_migration
-- from backed_up_ids ids
-- left join public.activity_events_backfill_20261124 ba on ba.id = ids.activity_event_id
-- left join public.ride_details_backfill_20261124 brd on brd.activity_event_id = ids.activity_event_id
-- left join public.activity_events ae on ae.id = ids.activity_event_id
-- left join public.ride_details rd on rd.activity_event_id = ids.activity_event_id
-- where (
-- 		ba.id is not null and (
-- 			ae.id is null
-- 			or ba.migrated_updated_at is null
-- 			or ae.updated_at is distinct from ba.migrated_updated_at
-- 			or ae.description is distinct from ba.migrated_description
-- 			or ae.summary is distinct from ba.migrated_summary
-- 			or ae.start_location_name is distinct from ba.migrated_start_location_name
-- 		)
-- 	)
-- 	or (
-- 		ba.id is null
-- 		and brd.activity_event_id is not null
-- 		and brd.migrated_updated_at is not null
-- 		and ae.id is not null
-- 		and ae.updated_at > brd.migrated_updated_at
-- 	)
-- 	or (
-- 		brd.activity_event_id is not null and (
-- 			rd.activity_event_id is null
-- 			or brd.migrated_updated_at is null
-- 			or rd.updated_at is distinct from brd.migrated_updated_at
-- 			or rd.pace_notes is distinct from brd.migrated_pace_notes
-- 			or rd.external_event_url is distinct from brd.migrated_external_event_url
-- 			or rd.external_group_url is distinct from brd.migrated_external_group_url
-- 			or rd.external_organizer_name is distinct from brd.migrated_external_organizer_name
-- 		)
-- 	)
-- 	or (
-- 		brd.activity_event_id is null
-- 		and ba.id is not null
-- 		and ba.migrated_updated_at is not null
-- 		and rd.activity_event_id is not null
-- 		and rd.updated_at > ba.migrated_updated_at
-- 	);
--
-- update public.activity_events ae
-- set
-- 	description = b.description,
-- 	summary = b.summary,
-- 	start_location_name = b.start_location_name,
-- 	updated_at = coalesce(b.updated_at, ae.updated_at)
-- from public.activity_events_backfill_20261124 b
-- where ae.id = b.id
-- 	and b.migrated_updated_at is not null
-- 	and ae.updated_at is not distinct from b.migrated_updated_at
-- 	and ae.description is not distinct from b.migrated_description
-- 	and ae.summary is not distinct from b.migrated_summary
-- 	and ae.start_location_name is not distinct from b.migrated_start_location_name
-- 	and not exists (
-- 		select 1
-- 		from pg_temp.backfill_restore_conflicts c
-- 		where c.activity_event_id = ae.id
-- 	);
--
-- update public.ride_details rd
-- set
-- 	pace_notes = b.pace_notes,
-- 	external_event_url = b.external_event_url,
-- 	external_group_url = b.external_group_url,
-- 	external_organizer_name = b.external_organizer_name,
-- 	updated_at = coalesce(b.updated_at, rd.updated_at)
-- from public.ride_details_backfill_20261124 b
-- where rd.activity_event_id = b.activity_event_id
-- 	and b.migrated_updated_at is not null
-- 	and rd.updated_at is not distinct from b.migrated_updated_at
-- 	and rd.pace_notes is not distinct from b.migrated_pace_notes
-- 	and rd.external_event_url is not distinct from b.migrated_external_event_url
-- 	and rd.external_group_url is not distinct from b.migrated_external_group_url
-- 	and rd.external_organizer_name is not distinct from b.migrated_external_organizer_name
-- 	and not exists (
-- 		select 1
-- 		from pg_temp.backfill_restore_conflicts c
-- 		where c.activity_event_id = rd.activity_event_id
-- 	);
-- -- Review any skipped post-migration conflicts before dropping external_* columns:
-- -- select * from pg_temp.backfill_restore_conflicts order by activity_event_id;
-- -- Optional schema rollback (run only after resolving all backfill_restore_conflicts):
-- -- alter table public.ride_details
-- -- 	drop column if exists external_event_url,
-- -- 	drop column if exists external_group_url,
-- -- 	drop column if exists external_organizer_name;
-- commit;
