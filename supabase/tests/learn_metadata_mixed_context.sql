begin;

-- Mixed-context PostgreSQL verification for 20261202234500_recompute_learn_metadata_and_clear_false_geo_states.sql:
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
		),
		-- 9. General resource mentioning "Washington Street" in an example headline (replacing stale OR tag -> must clear to null, never WA)
		(
			v_author, v_author,
			'The Power of Stories',
			'the-power-of-stories',
			'Using the Power of Local Stories to Spark Meaningful Change',
			E'# 4. Engage Traditional Media\n\n- **Press release template:** "Family Demands Answers After Preventable Cycling Death on Washington Street" rather than "Cyclist Dies in Accident."\n\nRobert is the fifth cyclist killed on arterial roads without bike lanes in our city this year.',
			'test-mixed-geo', 'Test Mixed Geo', 'outreach/storytelling.md', true,
			'state', null, 'OR', 'policy'
		),
		-- 10. General resource with stale WA tag mentioning "Washington Street" -> must clear stale WA to null
		(
			v_author, v_author,
			'Storytelling Media Guide',
			'test-stale-wa-washington-street',
			'Reframing crash coverage in your community',
			'Example headline: "Neighbors Demand Action After Crash on Washington Street" in your city.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'WA', 'guide'
		),
		-- 11. General resource linking to "Missouri Livable Streets Advocacy Manual" (replacing stale OR tag -> must clear to null, never MO)
		(
			v_author, v_author,
			'Complete Streets Hub',
			'complete-streets-hub',
			null,
			E'# Resident''s Guide to Safer, Accessible Neighborhoods\n\nThink of it as making sure your neighborhood is safe.\n\n# Guides & Tools\n\n> Check out the [Missouri Livable Streets Advocacy Manual](https://www.mocompletestreets.com/wp-content/uploads/2021/01/fa762-website-ready-advocacy-manual-3_4.pdf) for even more resources.\n\n# Resources\n\n- [Missouri Complete Streets](https://www.mocompletestreets.com/)',
			'test-mixed-geo', 'Test Mixed Geo', 'policies/complete-streets.md', true,
			'state', null, 'OR', 'policy'
		),
		-- 12. General resource with stale MO tag citing Missouri manual in plain text -> must clear stale MO to null
		(
			v_author, v_author,
			'Livable Streets Policy Guide',
			'test-stale-mo-manual-reference',
			'How to pass Complete Streets in your town or city.',
			'Check out the Missouri Livable Streets Advocacy Manual for sample worksheets for your community.',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'state', null, 'MO', 'policy'
		),
		-- 13. Mixed-context Portland study that ALSO mentions Washington Street and links to Missouri manual -> preserves genuine Oregon metadata
		(
			v_author, v_author,
			'Portland Protected Intersection Study',
			'test-mixed-portland-with-washington-street-and-manual',
			'Odds Ratio, OR, was 0.64 after curb reconstruction.',
			'Counts at SE Washington Street in Portland, OR cited methods from the [Missouri Livable Streets Advocacy Manual](https://www.mocompletestreets.com/manual.pdf).',
			'test-mixed-geo', 'Test Mixed Geo', null, true,
			'city', 'Odds Ratio', 'OR', 'safety'
		);
end $$;

\i supabase/migrations/20261202234500_recompute_learn_metadata_and_clear_false_geo_states.sql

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

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'the-power-of-stories';
	if r.geo_scope <> 'metro' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected the-power-of-stories to clear to (metro, null, null) instead of WA, got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-stale-wa-washington-street';
	if r.geo_scope <> 'metro' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected test-stale-wa-washington-street to clear stale WA to (metro, null, null), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'complete-streets-hub';
	if r.geo_scope <> 'metro' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected complete-streets-hub to clear to (metro, null, null) instead of MO, got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-stale-mo-manual-reference';
	if r.geo_scope <> 'metro' or r.geo_city is not null or r.geo_state is not null then
		raise exception 'Expected test-stale-mo-manual-reference to clear stale MO to (metro, null, null), got (%)', r;
	end if;

	select geo_scope, geo_city, geo_state into r
	from public.learn_articles where slug = 'test-mixed-portland-with-washington-street-and-manual';
	if r.geo_scope <> 'city' or r.geo_city <> 'Portland' or r.geo_state <> 'OR' then
		raise exception 'Expected test-mixed-portland-with-washington-street-and-manual to preserve (city, Portland, OR), got (%)', r;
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

\i supabase/migrations/20261202234500_recompute_learn_metadata_and_clear_false_geo_states.sql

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
