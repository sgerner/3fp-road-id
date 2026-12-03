-- Idempotently clear false 2-letter and prose state tags (such as English "or" -> 'OR',
-- "co-sponsor" -> 'CO', statistical labels like "Odds Ratio, OR", street names like
-- "Washington Street", equipment items like "PA system", and external resource links or
-- example lists like "[Missouri Livable Streets Advocacy Manual](...)") and repair
-- content_type classifications on Learn articles (sarahs-law -> 'policy',
-- ghost-bikes -> 'safety', event-marketing-guide -> 'guide', and
-- safer-cycling-better-messages -> 'safety' with global geo_scope).
--
-- State and city classifications require article-level scope evidence (both when inferring
-- a replacement state and when validating an existing state/city tag):
--   1. Explicit header/metadata scope: structured "Location: ..." metadata line, valid
--      City, ST or state name in title/summary, or a valid body City, ST whose city name
--      also appears in title/summary (e.g. "Portland Protected Bike Lane Study" + "Portland, OR").
--   2. Scoped single-state body evidence: after stripping Markdown links, reference/example
--      sections, inline template callouts, street/landmark suffixes, and statistical labels,
--      the body references exactly one US state and the article does not use general
--      locality-agnostic resource framing ("your city", "your community", "[Your City]", etc.).
--
-- Mixed-context articles containing both "Odds Ratio, OR" (or "Washington Street") and
-- genuine Oregon scope ("Portland, OR" or "Oregon") preserve valid Oregon metadata.
-- If an earlier draft run backed up a genuinely state-scoped row in
-- public.learn_articles_metadata_backup_20261128 and cleared its geo_state, re-running
-- this migration idempotently restores the valid state/city metadata.
--
-- Snapshot table preserves original values (including updated_at) on first run via
-- ON CONFLICT (id) DO NOTHING and is locked down with RLS + revoked client grants.
--
-- Pre-apply verification checklist (staging / production):
--   1. Take a verified database backup/snapshot before applying data changes.
--   2. Preview affected rows and resulting classifications in a read-only CTE or
--      ROLLBACK transaction and compare row counts by (content_type, geo_scope, geo_state).
--   3. Verify public.learn_articles_metadata_backup_20261128 row count matches updated rows.

create table if not exists public.learn_articles_metadata_backup_20261128 (
	id uuid primary key,
	slug text not null,
	import_source_path text,
	content_type text not null,
	geo_scope text not null,
	geo_city text,
	geo_state text,
	updated_at timestamptz not null,
	backed_up_at timestamptz not null default timezone('utc', now())
);

alter table public.learn_articles_metadata_backup_20261128 enable row level security;

revoke all on table public.learn_articles_metadata_backup_20261128 from public, anon, authenticated;
grant all on table public.learn_articles_metadata_backup_20261128 to postgres, service_role;

with state_catalog (code, exact_name, base_pattern, priority_order) as (
	values
		('DC', 'District of Columbia', '\mDistrict\s+of\s+Columbia\M', 1),
		('NC', 'North Carolina', '\mNorth\s+Carolina\M', 2),
		('ND', 'North Dakota', '\mNorth\s+Dakota\M', 3),
		('NH', 'New Hampshire', '\mNew\s+Hampshire\M', 4),
		('MA', 'Massachusetts', '\mMassachusetts\M', 5),
		('PA', 'Pennsylvania', '\mPennsylvania\M', 6),
		('RI', 'Rhode Island', '\mRhode\s+Island\M', 7),
		('SC', 'South Carolina', '\mSouth\s+Carolina\M', 8),
		('SD', 'South Dakota', '\mSouth\s+Dakota\M', 9),
		('WV', 'West Virginia', '\mWest\s+Virginia\M', 10),
		('CT', 'Connecticut', '\mConnecticut\M', 11),
		('MS', 'Mississippi', '\mMississippi\M', 12),
		('PR', 'Puerto Rico', '\mPuerto\s+Rico\M', 13),
		('CA', 'California', '\mCalifornia\M', 14),
		('NJ', 'New Jersey', '\mNew\s+Jersey\M', 15),
		('NM', 'New Mexico', '\mNew\s+Mexico\M', 16),
		('WA', 'Washington', '\mWashington\M', 17),
		('LA', 'Louisiana', '\mLouisiana\M', 18),
		('MN', 'Minnesota', '\mMinnesota\M', 19),
		('TN', 'Tennessee', '\mTennessee\M', 20),
		('WI', 'Wisconsin', '\mWisconsin\M', 21),
		('AR', 'Arkansas', '\mArkansas\M', 22),
		('CO', 'Colorado', '\mColorado\M', 23),
		('DE', 'Delaware', '\mDelaware\M', 24),
		('IL', 'Illinois', '\mIllinois\M', 25),
		('KY', 'Kentucky', '\mKentucky\M', 26),
		('MD', 'Maryland', '\mMaryland\M', 27),
		('MI', 'Michigan', '\mMichigan\M', 28),
		('MO', 'Missouri', '\mMissouri\M', 29),
		('NE', 'Nebraska', '\mNebraska\M', 30),
		('NY', 'New York', '\mNew\s+York\M', 31),
		('OK', 'Oklahoma', '\mOklahoma\M', 32),
		('VA', 'Virginia', '\mVirginia\M', 33),
		('AL', 'Alabama', '\mAlabama\M', 34),
		('AZ', 'Arizona', '\mArizona\M', 35),
		('FL', 'Florida', '\mFlorida\M', 36),
		('GA', 'Georgia', '\mGeorgia\M', 37),
		('IN', 'Indiana', '\mIndiana\M', 38),
		('MT', 'Montana', '\mMontana\M', 39),
		('VT', 'Vermont', '\mVermont\M', 40),
		('WY', 'Wyoming', '\mWyoming\M', 41),
		('AK', 'Alaska', '\mAlaska\M', 42),
		('HI', 'Hawaii', '\mHawaii\M', 43),
		('KS', 'Kansas', '\mKansas\M', 44),
		('NV', 'Nevada', '\mNevada\M', 45),
		('OR', 'Oregon', '\mOregon\M', 46),
		('ID', 'Idaho', '\mIdaho\M', 47),
		('ME', 'Maine', '\mMaine\M', 48),
		('TX', 'Texas', '\mTexas\M', 49),
		('IA', 'Iowa', '\mIowa\M', 50),
		('OH', 'Ohio', '\mOhio\M', 51),
		('UT', 'Utah', '\mUtah\M', 52)
),
state_patterns as (
	select
		sc.code,
		sc.exact_name,
		sc.priority_order,
		sc.base_pattern || '(?!\s*,?\s*D\.?C\.?|\s+(?:Area|Street|St\.?|Avenue|Ave\.?|Boulevard|Blvd\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?|Way|Court|Ct\.?|Place|Pl\.?|Parkway|Pkwy\.?|Highway|Hwy\.?|Circle|Cir\.?|Terrace|Ter\.?|Trail|Bridge|Park|Square|Elementary|Middle\s+School|High\s+School|University)\M)' as header_name_pattern,
		sc.base_pattern || '(?!\s*,?\s*D\.?C\.?|\s+(?:Area|Street|St\.?|Avenue|Ave\.?|Boulevard|Blvd\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?|Way|Court|Ct\.?|Place|Pl\.?|Parkway|Pkwy\.?|Highway|Hwy\.?|Circle|Cir\.?|Terrace|Ter\.?|Trail|Bridge|Park|Square|Elementary|Middle\s+School|High\s+School|University)\M|(?:\s+[A-Z][A-Za-z0-9''’-]*){0,5}\s+(?:Manual|Handbook|Toolkit|Coalition|Association|Club)\M)' as body_name_pattern
	from state_catalog as sc
),
raw_articles as (
	select
		la.id,
		la.slug,
		la.import_source_path,
		la.content_type,
		la.geo_scope,
		la.geo_city,
		la.geo_state,
		la.updated_at,
		coalesce(la.title, '') as raw_title,
		coalesce(la.summary, '') as raw_summary,
		coalesce(la.body_markdown, '') as raw_body,
		coalesce(la.title, '') || E'\n' || coalesce(la.summary, '') || E'\n' || coalesce(la.body_markdown, '') as full_text,
		btrim(
			regexp_replace(
				coalesce(la.title, '') || ' ' || coalesce(la.summary, ''),
				'!?\[[^\]]*\]\([^)\n]*\)',
				' ',
				'g'
			)
		) as header_text,
		(
			lower(coalesce(la.slug, '')) = 'safer-cycling-better-messages'
			or coalesce(la.import_source_path, '') = 'src/lib/content/safetyReport.json'
		) as is_safety_report,
		(
			la.geo_city is not null
			and (
				btrim(la.geo_city) = ''
				or lower(btrim(la.geo_city)) = any(array[
					'city', 'your city', 'anytown', 'town', 'state', 'example', 'sample',
					'municipality', 'municipality name', 'however', 'therefore', 'moreover',
					'furthermore', 'nevertheless', 'otherwise', 'instead', 'similarly',
					'specifically', 'notably', 'importantly'
				])
				or la.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
			)
		) as has_invalid_geo_city,
		(
			(coalesce(la.title, '') || E'\n' || coalesce(la.summary, '') || E'\n' || coalesce(la.body_markdown, '')) ~*
			'(\m(your|our)\s+(city|cities|town|towns|community|communities|neighborhood|neighborhoods|locality|localities|municipality|municipalities|state)\M|\mother\s+(cities|towns|communities|municipalities|states)\M|\[(your\s+city|city(/region)?|municipality(\s+name)?|neighborhood(\s+name)?|state(/district)?|location)\])'
		) as has_general_resource_framing,
		case
			when lower(coalesce(la.slug, '')) = 'safer-cycling-better-messages'
				or coalesce(la.import_source_path, '') = 'src/lib/content/safetyReport.json'
			then 'safety'
			when lower(coalesce(la.slug, '')) in ('sarahs-law', 'sarah-s-law')
				or coalesce(la.import_source_path, '') = 'policies/sarahs-law.md'
			then 'policy'
			when lower(coalesce(la.slug, '')) in ('ghost-bikes', 'ghost-bike')
				or coalesce(la.import_source_path, '') = 'community/ghost-bikes.md'
			then 'safety'
			when lower(coalesce(la.slug, '')) in ('event-marketing-guide', 'marketing-guide')
				or coalesce(la.import_source_path, '') = 'community/marketing-guide.md'
			then 'guide'
			when coalesce(la.import_source_path, '') in (
				'community/facilitation.md',
				'community/insurance.md',
				'community/resolution.md',
				'community/tools.md'
			) and la.content_type = 'policy'
			then 'guide'
			when coalesce(la.import_source_path, '') in (
				'community/events.md',
				'community/meetups.md',
				'community/neighborhood-events.md'
			) and la.content_type = 'policy'
			then 'event'
			else la.content_type
		end as next_content_type
	from public.learn_articles as la
),
source_articles as (
	select
		ra.*,
		btrim(
			regexp_replace(
				coalesce(scoped_sec.kept_body, ''),
				'!?\[[^\]]*\]\([^)\n]*\)',
				' ',
				'g'
			)
		) as scoped_body_text,
		string_to_array(ra.header_text, ',') as header_comma_parts,
		string_to_array(
			btrim(
				regexp_replace(
					coalesce(scoped_sec.kept_body, ''),
					'!?\[[^\]]*\]\([^)\n]*\)',
					' ',
					'g'
				)
			),
			','
		) as body_comma_parts,
		explicit_loc.loc_scope as explicit_geo_scope,
		explicit_loc.loc_city as explicit_geo_city,
		explicit_loc.loc_state as explicit_geo_state
	from raw_articles as ra
	left join lateral (
		select
			string_agg(filtered_lines.kept_section_lines, E'\n' order by sec.ord) as kept_body
		from unnest(
			string_to_array(
				regexp_replace(E'\n' || ra.raw_body, E'\n(#{1,3}\\s+)', E'\n\x1e\\1', 'g'),
				E'\x1e'
			)
		) with ordinality as sec(section_text, ord)
		cross join lateral (
			select
				string_agg(ln.line_text, E'\n' order by ln.line_ord) as kept_section_lines
			from unnest(string_to_array(sec.section_text, E'\n')) with ordinality as ln(line_text, line_ord)
			where not (
				ln.line_text ~* '^\s*([-*]\s*\*\*(press\s+release\s+template|media\s+advisory[^*]*|op-ed\s+framework|shareable\s+graphics|before/after\s+visualizations)\s*:?\*\*|>\s*\*\*(good|bad)\s+example\s*:?\*\*|\*\*example\s+post\s*:?\*\*)'
			)
		) as filtered_lines
		where not (
			btrim(sec.section_text) ~* '^#{1,3}\s+(examples?|practical\s+examples?|exemplary\M[^\n]*|sample\M[^\n]*|resources?|additional\s+resources?|support(ing)?\s+materials?|guides?\s*(&|and)\s*tools?|case\s+study\s+template|related\s+articles?)\s*:?\s*(\n|$)'
		)
	) as scoped_sec on true
	left join lateral (
		select
			resolved.loc_scope,
			resolved.loc_city,
			resolved.loc_state
		from unnest(string_to_array(ra.raw_body, E'\n')) with ordinality as ln(line_text, line_ord)
		cross join lateral (
			select
				btrim(
					regexp_replace(
						regexp_replace(
							coalesce((regexp_match(ln.line_text, '(?i)^\s*(?:[-*]\s*)?(?:\*\*|__)?location(?:\*\*|__)?\s*:\s*(.+)$'))[1], ''),
							'!?\[[^\]]*\]\([^)\n]*\)',
							' ',
							'g'
						),
						'[*_`~]',
						'',
						'g'
					)
				) as cleaned_loc
		) as clean_line
		cross join lateral (
			select
				(regexp_match(clean_line.cleaned_loc, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*,\s*([A-Z]{2})(?!\s+\d(?![0-9]{4}\M))(?!\s+systems?\M)\M')) as code_pair,
				(regexp_match(clean_line.cleaned_loc, '^([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*,\s*([A-Za-z .]+?)\s*$')) as name_pair
		) as parsed_pair
		left join state_patterns as sp_code
			on parsed_pair.code_pair is not null
			and sp_code.code = parsed_pair.code_pair[2]
		left join state_patterns as sp_name
			on parsed_pair.code_pair is null
			and parsed_pair.name_pair is not null
			and lower(btrim(parsed_pair.name_pair[2])) = lower(sp_name.exact_name)
		left join lateral (
			select sp_only.code
			from state_patterns as sp_only
			where parsed_pair.code_pair is null
				and sp_name.code is null
				and clean_line.cleaned_loc ~* sp_only.header_name_pattern
			order by sp_only.priority_order asc
			limit 1
		) as sp_single on true
		cross join lateral (
			select
				case
					when sp_code.code is not null then 'city'
					when sp_name.code is not null then 'city'
					when sp_single.code is not null then 'state'
					else null
				end as loc_scope,
				case
					when sp_code.code is not null then btrim(parsed_pair.code_pair[1])
					when sp_name.code is not null then btrim(parsed_pair.name_pair[1])
					else null
				end as loc_city,
				coalesce(sp_code.code, sp_name.code, sp_single.code) as loc_state
		) as resolved
		where clean_line.cleaned_loc <> ''
			and not (clean_line.cleaned_loc ~ '^[\[\(]')
			and not (clean_line.cleaned_loc ~* '\m(city|state|province|country|location|tbd|your\s+city|municipality)\M')
			and resolved.loc_state is not null
		order by ln.line_ord asc
		limit 1
	) as explicit_loc on true
),
header_city_matches as (
	select
		sa.id as article_id,
		gs.idx as comma_idx,
		btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1]) as candidate_city,
		raw_seg.candidate_state
	from source_articles as sa
	cross join lateral generate_series(
		1,
		greatest(coalesce(array_length(sa.header_comma_parts, 1), 1) - 1, 0)
	) as gs(idx)
	cross join lateral (
		select
			right(array_to_string(sa.header_comma_parts[1:gs.idx], ','), 56) as prefix,
			(regexp_match(sa.header_comma_parts[gs.idx + 1], '^\s*([A-Z]{2})(?!\s+\d(?![0-9]{4}\M))(?!\s+systems?\M)\M'))[1] as candidate_state
	) as raw_seg
	where raw_seg.candidate_state is not null
		and exists (
			select 1 from state_patterns as sp where sp.code = raw_seg.candidate_state
		)
		and (regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1] is not null
		and not (
			raw_seg.prefix ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
		)
		and not (
			lower(btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1])) = any(array[
				'city', 'your city', 'anytown', 'town', 'state', 'example', 'sample',
				'municipality', 'municipality name', 'however', 'therefore', 'moreover',
				'furthermore', 'nevertheless', 'otherwise', 'instead', 'similarly',
				'specifically', 'notably', 'importantly'
			])
		)
),
body_city_matches as (
	select
		sa.id as article_id,
		gs.idx as comma_idx,
		btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1]) as candidate_city,
		raw_seg.candidate_state
	from source_articles as sa
	cross join lateral generate_series(
		1,
		greatest(coalesce(array_length(sa.body_comma_parts, 1), 1) - 1, 0)
	) as gs(idx)
	cross join lateral (
		select
			right(array_to_string(sa.body_comma_parts[1:gs.idx], ','), 56) as prefix,
			(regexp_match(sa.body_comma_parts[gs.idx + 1], '^\s*([A-Z]{2})(?!\s+\d(?![0-9]{4}\M))(?!\s+systems?\M)\M'))[1] as candidate_state
	) as raw_seg
	where raw_seg.candidate_state is not null
		and exists (
			select 1 from state_patterns as sp where sp.code = raw_seg.candidate_state
		)
		and (regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1] is not null
		and not (
			raw_seg.prefix ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
		)
		and not (
			lower(btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1])) = any(array[
				'city', 'your city', 'anytown', 'town', 'state', 'example', 'sample',
				'municipality', 'municipality name', 'however', 'therefore', 'moreover',
				'furthermore', 'nevertheless', 'otherwise', 'instead', 'similarly',
				'specifically', 'notably', 'importantly'
			])
		)
),
header_state_matches as (
	select
		sa.id as article_id,
		sp.code as candidate_state,
		sp.priority_order
	from source_articles as sa
	join state_patterns as sp
		on sa.header_text <> ''
		and sa.header_text ~* sp.header_name_pattern
),
body_state_matches as (
	select
		sa.id as article_id,
		sp.code as candidate_state,
		sp.priority_order
	from source_articles as sa
	join state_patterns as sp
		on sa.scoped_body_text <> ''
		and sa.scoped_body_text ~* sp.body_name_pattern
),
body_distinct_state_counts as (
	select
		u.article_id,
		count(distinct u.candidate_state) as distinct_state_count
	from (
		select article_id, candidate_state from body_city_matches
		union
		select article_id, candidate_state from body_state_matches
	) as u
	group by u.article_id
),
scoped_candidates as (
	-- Priority 1: Explicit "Location: ..." metadata line
	select
		sa.id as article_id,
		1 as tier,
		1 as ord,
		sa.explicit_geo_scope as cand_scope,
		sa.explicit_geo_city as cand_city,
		sa.explicit_geo_state as cand_state
	from source_articles as sa
	where sa.explicit_geo_state is not null

	union all

	-- Priority 2: Direct City, ST in title or summary
	select
		hcm.article_id,
		2 as tier,
		hcm.comma_idx as ord,
		'city' as cand_scope,
		hcm.candidate_city as cand_city,
		hcm.candidate_state as cand_state
	from header_city_matches as hcm

	union all

	-- Priority 3: State name in title or summary (paired with matching body City, ST when present)
	select
		hsm.article_id,
		3 as tier,
		hsm.priority_order as ord,
		case when bcm_match.candidate_city is not null then 'city' else 'state' end as cand_scope,
		bcm_match.candidate_city as cand_city,
		hsm.candidate_state as cand_state
	from header_state_matches as hsm
	left join lateral (
		select bcm.candidate_city
		from body_city_matches as bcm
		where bcm.article_id = hsm.article_id
			and bcm.candidate_state = hsm.candidate_state
		order by bcm.comma_idx asc
		limit 1
	) as bcm_match on true

	union all

	-- Priority 4: Body City, ST corroborated by the city name in title or summary
	select
		bcm.article_id,
		4 as tier,
		bcm.comma_idx as ord,
		'city' as cand_scope,
		bcm.candidate_city as cand_city,
		bcm.candidate_state as cand_state
	from body_city_matches as bcm
	join source_articles as sa
		on sa.id = bcm.article_id
	where sa.header_text <> ''
		and sa.header_text ~* (
			'\m' || regexp_replace(bcm.candidate_city, '([.^$*+?()\[\]{}|\\])', '\\\1', 'g') || '\M'
		)

	union all

	-- Priority 5: Scoped single-state body City, ST (only when single-state and not general-resource framing)
	select
		bcm.article_id,
		5 as tier,
		bcm.comma_idx as ord,
		'city' as cand_scope,
		bcm.candidate_city as cand_city,
		bcm.candidate_state as cand_state
	from body_city_matches as bcm
	join source_articles as sa
		on sa.id = bcm.article_id
	join body_distinct_state_counts as bdsc
		on bdsc.article_id = bcm.article_id
	where bdsc.distinct_state_count = 1
		and not sa.has_general_resource_framing

	union all

	-- Priority 6: Scoped single-state body state name (only when single-state and not general-resource framing)
	select
		bsm.article_id,
		6 as tier,
		bsm.priority_order as ord,
		'state' as cand_scope,
		null as cand_city,
		bsm.candidate_state as cand_state
	from body_state_matches as bsm
	join source_articles as sa
		on sa.id = bsm.article_id
	join body_distinct_state_counts as bdsc
		on bdsc.article_id = bsm.article_id
	where bdsc.distinct_state_count = 1
		and not sa.has_general_resource_framing
),
resolved_locations as (
	select
		sa.*,
		primary_cand.cand_scope as primary_inferred_scope,
		primary_cand.cand_city as primary_inferred_city,
		primary_cand.cand_state as primary_inferred_state,
		(
			sa.geo_city is not null
			and not sa.has_invalid_geo_city
			and (
				exists (
					select 1
					from scoped_candidates as sc
					where sc.article_id = sa.id
						and sc.cand_city is not null
						and lower(sc.cand_city) = lower(btrim(sa.geo_city))
						and (sa.geo_state is null or sc.cand_state = sa.geo_state)
				)
				or (
					sa.import_source_path is null
					and (
						sa.geo_state is null
						or exists (
							select 1
							from scoped_candidates as sc
							where sc.article_id = sa.id
								and sc.cand_state = sa.geo_state
						)
					)
					and not (
						sa.geo_state is not null
						and sa.full_text ~ (
							'\m' ||
							regexp_replace(btrim(sa.geo_city), '([.^$*+?()\[\]{}|\\])', '\\\1', 'g') ||
							'\s*,\s*' ||
							sa.geo_state ||
							'\s+\d(?![0-9]{4}\M)'
						)
					)
				)
			)
		) as current_city_supported,
		(
			sa.geo_state is not null
			and exists (
				select 1
				from scoped_candidates as sc
				where sc.article_id = sa.id
					and sc.cand_state = sa.geo_state
			)
		) as current_state_supported,
		prev_backup.geo_scope as backup_geo_scope,
		prev_backup.geo_city as backup_geo_city,
		prev_backup.geo_state as backup_geo_state,
		(
			prev_backup.geo_city is not null
			and not (
				btrim(prev_backup.geo_city) = ''
				or lower(btrim(prev_backup.geo_city)) = any(array[
					'city', 'your city', 'anytown', 'town', 'state', 'example', 'sample',
					'municipality', 'municipality name', 'however', 'therefore', 'moreover',
					'furthermore', 'nevertheless', 'otherwise', 'instead', 'similarly',
					'specifically', 'notably', 'importantly'
				])
				or prev_backup.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
			)
		) as backup_has_valid_city
	from source_articles as sa
	left join lateral (
		select sc.cand_scope, sc.cand_city, sc.cand_state
		from scoped_candidates as sc
		where sc.article_id = sa.id
		order by sc.tier asc, sc.ord asc
		limit 1
	) as primary_cand on true
	left join public.learn_articles_metadata_backup_20261128 as prev_backup
		on prev_backup.id = sa.id
),
inferred_articles as (
	select
		rl.*,
		case
			when rl.primary_inferred_scope is not null then rl.primary_inferred_scope
			when rl.full_text ~* '\m(local|neighborhood|community|tempe|phoenix|mesa|tucson|scottsdale)\M' then 'metro'
			when rl.full_text ~* '\m(usa|united states|national|federal)\M' then 'national'
			else 'global'
		end as inferred_geo_scope,
		rl.primary_inferred_city as inferred_geo_city,
		rl.primary_inferred_state as inferred_geo_state
	from resolved_locations as rl
),
computed_updates as (
	select
		ia.id,
		ia.slug,
		ia.import_source_path,
		ia.content_type,
		ia.geo_scope,
		ia.geo_city,
		ia.geo_state,
		ia.updated_at,
		ia.next_content_type,
		case
			when ia.is_safety_report then 'global'
			when ia.geo_city is not null and ia.current_city_supported then ia.geo_scope
			when ia.geo_city is not null and not ia.current_city_supported then ia.inferred_geo_scope
			when ia.geo_state is not null and ia.current_state_supported then ia.geo_scope
			when ia.geo_state is not null and not ia.current_state_supported then ia.inferred_geo_scope
			when ia.geo_state is null
				and ia.backup_geo_state is not null
				and ia.inferred_geo_state is not null
			then
				case
					when ia.backup_geo_state = ia.inferred_geo_state
						and (ia.backup_geo_city is null or ia.backup_has_valid_city)
					then ia.backup_geo_scope
					else ia.inferred_geo_scope
				end
			else ia.geo_scope
		end as next_geo_scope,
		case
			when ia.is_safety_report then null
			when ia.geo_city is not null and ia.current_city_supported then ia.geo_city
			when ia.geo_city is not null and not ia.current_city_supported then ia.inferred_geo_city
			when ia.geo_state is not null and ia.current_state_supported then ia.geo_city
			when ia.geo_state is not null and not ia.current_state_supported then ia.inferred_geo_city
			when ia.geo_state is null
				and ia.backup_geo_state is not null
				and ia.inferred_geo_state is not null
			then
				case
					when ia.backup_geo_state = ia.inferred_geo_state
						and (ia.backup_geo_city is null or ia.backup_has_valid_city)
					then ia.backup_geo_city
					else ia.inferred_geo_city
				end
			else ia.geo_city
		end as next_geo_city,
		case
			when ia.is_safety_report then null
			when ia.geo_city is not null and ia.current_city_supported then ia.geo_state
			when ia.geo_city is not null and not ia.current_city_supported then ia.inferred_geo_state
			when ia.geo_state is not null and ia.current_state_supported then ia.geo_state
			when ia.geo_state is not null and not ia.current_state_supported then ia.inferred_geo_state
			when ia.geo_state is null
				and ia.backup_geo_state is not null
				and ia.inferred_geo_state is not null
			then
				case
					when ia.backup_geo_state = ia.inferred_geo_state
						and (ia.backup_geo_city is null or ia.backup_has_valid_city)
					then ia.backup_geo_state
					else ia.inferred_geo_state
				end
			else ia.geo_state
		end as next_geo_state
	from inferred_articles as ia
),
backed_up as (
	insert into public.learn_articles_metadata_backup_20261128 (
		id,
		slug,
		import_source_path,
		content_type,
		geo_scope,
		geo_city,
		geo_state,
		updated_at
	)
	select
		c.id,
		c.slug,
		c.import_source_path,
		c.content_type,
		c.geo_scope,
		c.geo_city,
		c.geo_state,
		c.updated_at
	from computed_updates as c
	where c.content_type is distinct from c.next_content_type
		or c.geo_scope is distinct from c.next_geo_scope
		or c.geo_city is distinct from c.next_geo_city
		or c.geo_state is distinct from c.next_geo_state
	on conflict (id) do nothing
	returning id
)
update public.learn_articles as la
set
	content_type = c.next_content_type,
	geo_scope = c.next_geo_scope,
	geo_city = c.next_geo_city,
	geo_state = c.next_geo_state
from computed_updates as c
where la.id = c.id
	and (
		la.content_type is distinct from c.next_content_type
		or la.geo_scope is distinct from c.next_geo_scope
		or la.geo_city is distinct from c.next_geo_city
		or la.geo_state is distinct from c.next_geo_state
	);

-- Rollback SQL (manual emergency restore if needed):
-- update public.learn_articles as la
-- set
--   content_type = b.content_type,
--   geo_scope = b.geo_scope,
--   geo_city = b.geo_city,
--   geo_state = b.geo_state,
--   updated_at = b.updated_at
-- from public.learn_articles_metadata_backup_20261128 as b
-- where la.id = b.id;
