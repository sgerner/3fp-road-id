begin;

-- Mixed-context PostgreSQL verification for 20261202151500_recompute_learn_metadata_and_clear_false_geo_states.sql:
-- 1. Preserves genuine Oregon metadata when "Odds Ratio, OR" co-occurs with "Portland, OR", ", OR", or "Oregon".
-- 2. Repairs rows where a naive prior classifier stored geo_city = 'Odds Ratio' on a mixed "Portland, OR" + "Odds Ratio, OR" article.
-- 3. Clears false OR/CO/SD/MD/WA classifications when only statistical labels, prose "or"/"co-sponsor", or "Washington, D.C." appear.
-- 4. Verifies idempotent forward recovery if a prior run backed up a genuine Oregon row in learn_articles_metadata_backup_20261128 and cleared geo_state.

do $$
declare
	v_author uuid := '00000000-0000-0000-0000-00000000f181';
begin
	insert into auth.users (id, email)
	values (v_author, 'learn-mixed-context-test@3fp.invalid')
	on conflict (id) do nothing;

	insert into public.learn_categories (slug, name, sort_order)
	values ('test-mixed-geo', 'Test Mixed Geo', 999)
	on conflict (slug) do nothing;

	insert into public.learn_articles (
		created_by_user_id,
		updated_by_user_id,
		title,
		slug,
		summary,
		body_markdown,
		category_slug,
		category_name,
		import_source_path,
		is_published,
		geo_scope,
		geo_city,
		geo_state,
		content_type
	) values
		-- 1. Mixed context: state-scoped Oregon row mentioning both "Odds Ratio, OR" and "Portland, OR"
		(
			v_author, v_author,
			'Portland Protected Bike Lane Study',
			'test-mixed-portland-state-or',
			'Odds Ratio, OR, was 1.4 across intersections.',
			'Field observations in Portland, OR showed higher rider comfort after curb protection.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'OR', 'safety'
		),
		-- 2. Mixed context: city-scoped Oregon row where prior naive regex stored geo_city = 'Odds Ratio'
		(
			v_author, v_author,
			'Oregon Commuter Passing Evaluation',
			'test-mixed-bad-city-portland-or',
			'Adjusted Odds Ratio, OR, was 0.62 in multivariable crash models.',
			'Data were collected along neighborhood greenways in Portland, OR and Eugene, OR.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'city', 'Odds Ratio', 'OR', 'safety'
		),
		-- 3. Mixed context: "Odds Ratio, OR" alongside full state name "Oregon" (no city)
		(
			v_author, v_author,
			'Statewide Passing Distance Review',
			'test-mixed-oregon-name-and-odds-ratio',
			'The Odds Ratio, OR, was 0.71 for marked buffer zones.',
			'Across Oregon, drivers gave wider clearance on signed corridors.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'city', 'Odds Ratio', 'OR', 'policy'
		),
		-- 4. Pure false statistical OR classification (no real Oregon reference)
		(
			v_author, v_author,
			'Regression Crash Meta-Analysis',
			'test-false-statistical-only-or',
			'Odds Ratio, OR, was reported with Standard Deviation, SD, and Mean Difference, MD.',
			'Adjusted Odds Ratio, OR, was 1.3 across pooled urban cohorts.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'city', 'Odds Ratio', 'OR', 'safety'
		),
		-- 5. Pure false statistical SD classification vs mixed Rapid City, SD
		(
			v_author, v_author,
			'Speed Variance Summary',
			'test-false-statistical-only-sd',
			'Standard Deviation, SD, decreased by 2.1 mph.',
			'Traffic calming narrowed speed dispersion in local neighborhoods.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'SD', 'safety'
		),
		(
			v_author, v_author,
			'Black Hills Trail Counters',
			'test-mixed-rapid-city-sd',
			'Standard Deviation, SD, was 14 riders per day.',
			'Trail counts rose in Rapid City, SD after winter maintenance.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'SD', 'guide'
		),
		-- 6. Mixed Washington, D.C. + Seattle, Washington vs pure Washington, D.C.
		(
			v_author, v_author,
			'Federal Policy and Pacific Northwest Adoption',
			'test-mixed-dc-and-wa-state',
			'Briefings in Washington, D.C. highlighted state grants.',
			'Advocates across Washington state expanded safe routes to school.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'WA', 'policy'
		),
		(
			v_author, v_author,
			'Capitol Hill Briefing Notes',
			'test-false-dc-as-wa-state',
			'Advocates met in Washington, D.C. with committee staff.',
			'National coalition partners shared model safe-passing language.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'WA', 'policy'
		),
		-- 7. Mixed context with 5-digit ZIP code ("Portland, OR 97204") alongside "Odds Ratio (adjusted), OR" and "OR 1.4"
		(
			v_author, v_author,
			'Downtown Protected Intersection Audit',
			'test-mixed-portland-zip-and-odds-ratio',
			'Odds Ratio (adjusted), OR, was 0.58 (unadjusted OR 1.4).',
			'Curb extensions were installed near 1120 SW 5th Ave, Portland, OR 97204.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'city', 'Odds Ratio', 'OR', 'safety'
		),
		-- 8. Mixed context where prior naive regex stored geo_city = 'However' from "However, OR 1.4" alongside real "Portland, OR"
		(
			v_author, v_author,
			'Signal Timing Before-and-After Study',
			'test-mixed-however-ratio-and-portland-or',
			'However, OR 1.4 (95% CI 1.1-1.8) was observed at unimproved crossings.',
			'Leading bicycle intervals in Portland, OR reduced turning conflicts.',
			'test-mixed-geo', 'Test Mixed Geo', 'education/signal-study.md', true,
			'city', 'However', 'OR', 'safety'
		);
end $$;

\i supabase/migrations/20261202151500_recompute_learn_metadata_and_clear_false_geo_states.sql

do $$
declare
	r record;
begin
	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-portland-state-or';
	if r.geo_scope <> 'state' or r.geo_city is not null or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-portland-state-or to preserve (state, null, OR), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-bad-city-portland-or';
	if r.geo_scope <> 'city' or r.geo_city <> 'Portland' or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-bad-city-portland-or to repair to (city, Portland, OR), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-oregon-name-and-odds-ratio';
	if r.geo_scope <> 'state' or r.geo_city is not null or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-oregon-name-and-odds-ratio to repair to (state, null, OR), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-false-statistical-only-or';
	if r.geo_scope <> 'global' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected test-false-statistical-only-or to clear to (global, null, null), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-false-statistical-only-sd';
	if r.geo_scope <> 'metro' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected test-false-statistical-only-sd to clear to (metro, null, null), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-rapid-city-sd';
	if r.geo_scope <> 'state' or r.geo_city is not null or r.geo_state <> 'SD' then
		raise exception 'Expected test-mixed-rapid-city-sd to preserve (state, null, SD), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-dc-and-wa-state';
	if r.geo_scope <> 'state' or r.geo_city is not null or r.geo_state <> 'WA' then
		raise exception 'Expected test-mixed-dc-and-wa-state to preserve (state, null, WA), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-false-dc-as-wa-state';
	if r.geo_scope <> 'national' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected test-false-dc-as-wa-state to clear to (national, null, null), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-portland-zip-and-odds-ratio';
	if r.geo_scope <> 'city' or r.geo_city <> 'Portland' or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-portland-zip-and-odds-ratio to repair to (city, Portland, OR), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-however-ratio-and-portland-or';
	if r.geo_scope <> 'city' or r.geo_city <> 'Portland' or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-however-ratio-and-portland-or to repair to (city, Portland, OR), got (%)', r;
	end if;
end $$;

-- Simulate forward recovery: if a prior whole-row-exclusion run backed up a genuine mixed Oregon row
-- in learn_articles_metadata_backup_20261128 and cleared geo_state to null, re-running restores OR idempotently.
do $$
declare
	v_id uuid;
begin
	select id into v_id from public.learn_articles where slug = 'test-mixed-portland-state-or';
	insert into public.learn_articles_metadata_backup_20261128 (
		id, slug, import_source_path, content_type, geo_scope, geo_city, geo_state, updated_at
	)
	select id, slug, import_source_path, content_type, 'state', null, 'OR', updated_at
	from public.learn_articles
	where id = v_id
	on conflict (id) do nothing;

	update public.learn_articles
	set geo_scope = 'global', geo_city = null, geo_state = null
	where id = v_id;
end $$;

\i supabase/migrations/20261202151500_recompute_learn_metadata_and_clear_false_geo_states.sql

do $$
declare
	r record;
begin
	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-portland-state-or';
	if r.geo_scope <> 'state' or r.geo_city is not null or r.geo_state <> 'OR' then
		raise exception 'Expected forward recovery to restore (state, null, OR), got (%)', r;
	end if;

	-- Ensure pure false row remained cleared after re-run
	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-false-statistical-only-or';
	if r.geo_state is not null or r.geo_city is not null then
		raise exception 'Expected false statistical row to stay cleared on re-run, got (%)', r;
	end if;
end $$;

rollback;
