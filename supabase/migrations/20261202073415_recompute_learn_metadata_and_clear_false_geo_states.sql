-- Idempotently clear false 2-letter state tags (such as English "or" -> 'OR',
-- "co-sponsor" -> 'CO', and statistical labels like "Odds Ratio, OR",
-- "Standard Deviation, SD", or "Mean Difference, MD") and repair content_type
-- classifications on Learn articles (sarahs-law -> 'policy', ghost-bikes -> 'safety',
-- event-marketing-guide -> 'guide', and safer-cycling-better-messages -> 'safety'
-- with global geo_scope).
--
-- Location validation runs per candidate occurrence (each comma-delimited segment
-- and word-bounded full state name) rather than applying a whole-row statistical
-- exclusion, so mixed-context articles containing both "Odds Ratio, OR" and a genuine
-- Oregon reference ("Portland, OR", ", OR", or "Oregon") preserve valid Oregon metadata.
-- If an earlier draft run backed up a mixed-context row in
-- public.learn_articles_metadata_backup_20261128 and cleared its geo_state, re-running
-- this migration also idempotently restores the valid state/city metadata.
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

with state_catalog (code, name_pattern, priority_order) as (
	values
		('DC', '\mDistrict\s+of\s+Columbia\M', 1),
		('NC', '\mNorth\s+Carolina\M', 2),
		('ND', '\mNorth\s+Dakota\M', 3),
		('NH', '\mNew\s+Hampshire\M', 4),
		('MA', '\mMassachusetts\M', 5),
		('PA', '\mPennsylvania\M', 6),
		('RI', '\mRhode\s+Island\M', 7),
		('SC', '\mSouth\s+Carolina\M', 8),
		('SD', '\mSouth\s+Dakota\M', 9),
		('WV', '\mWest\s+Virginia\M', 10),
		('CT', '\mConnecticut\M', 11),
		('MS', '\mMississippi\M', 12),
		('PR', '\mPuerto\s+Rico\M', 13),
		('CA', '\mCalifornia\M', 14),
		('NJ', '\mNew\s+Jersey\M', 15),
		('NM', '\mNew\s+Mexico\M', 16),
		('WA', '\mWashington\M(?!\s*,?\s*D\.?C\.?)', 17),
		('LA', '\mLouisiana\M', 18),
		('MN', '\mMinnesota\M', 19),
		('TN', '\mTennessee\M', 20),
		('WI', '\mWisconsin\M', 21),
		('AR', '\mArkansas\M', 22),
		('CO', '\mColorado\M', 23),
		('DE', '\mDelaware\M', 24),
		('IL', '\mIllinois\M', 25),
		('KY', '\mKentucky\M', 26),
		('MD', '\mMaryland\M', 27),
		('MI', '\mMichigan\M', 28),
		('MO', '\mMissouri\M', 29),
		('NE', '\mNebraska\M', 30),
		('NY', '\mNew\s+York\M', 31),
		('OK', '\mOklahoma\M', 32),
		('VA', '\mVirginia\M', 33),
		('AL', '\mAlabama\M', 34),
		('AZ', '\mArizona\M', 35),
		('FL', '\mFlorida\M', 36),
		('GA', '\mGeorgia\M', 37),
		('IN', '\mIndiana\M', 38),
		('MT', '\mMontana\M', 39),
		('VT', '\mVermont\M', 40),
		('WY', '\mWyoming\M', 41),
		('AK', '\mAlaska\M', 42),
		('HI', '\mHawaii\M', 43),
		('KS', '\mKansas\M', 44),
		('NV', '\mNevada\M', 45),
		('OR', '\mOregon\M', 46),
		('ID', '\mIdaho\M', 47),
		('ME', '\mMaine\M', 48),
		('TX', '\mTexas\M', 49),
		('IA', '\mIowa\M', 50),
		('OH', '\mOhio\M', 51),
		('UT', '\mUtah\M', 52)
),
source_articles as (
	select
		la.id,
		la.slug,
		la.import_source_path,
		la.content_type,
		la.geo_scope,
		la.geo_city,
		la.geo_state,
		la.updated_at,
		coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '') as full_text,
		string_to_array(
			coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, ''),
			','
		) as comma_parts,
		(
			lower(coalesce(la.slug, '')) = 'safer-cycling-better-messages'
			or coalesce(la.import_source_path, '') = 'src/lib/content/safetyReport.json'
		) as is_safety_report,
		(
			la.geo_city is not null
			and (
				btrim(la.geo_city) = ''
				or lower(btrim(la.geo_city)) = any(array['city', 'your city', 'anytown', 'town', 'state', 'example', 'sample'])
				or la.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
			)
		) as has_invalid_geo_city,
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
valid_comma_matches as (
	select
		sa.id as article_id,
		gs.idx as comma_idx,
		nullif(
			btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1]),
			''
		) as candidate_city,
		raw_seg.candidate_state
	from source_articles as sa
	cross join lateral generate_series(
		1,
		greatest(coalesce(array_length(sa.comma_parts, 1), 1) - 1, 0)
	) as gs(idx)
	cross join lateral (
		select
			right(array_to_string(sa.comma_parts[1:gs.idx], ','), 56) as prefix,
			(regexp_match(sa.comma_parts[gs.idx + 1], '^\s*([A-Z]{2})(?!\s+\d(?![0-9]{4}\M))\M'))[1] as candidate_state
	) as raw_seg
	where raw_seg.candidate_state is not null
		and exists (
			select 1
			from state_catalog as sc
			where sc.code = raw_seg.candidate_state
		)
		and not (
			raw_seg.prefix ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
		)
		and not (
			lower(
				coalesce(
					btrim((regexp_match(raw_seg.prefix, '\m([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*$'))[1]),
					''
				)
			) = any(array['city', 'your city', 'anytown', 'town', 'state', 'example', 'sample'])
		)
),
resolved_locations as (
	select
		sa.*,
		city_hit.candidate_city as inferred_city_from_comma,
		city_hit.candidate_state as inferred_state_from_city,
		state_comma_hit.candidate_state as inferred_state_from_comma,
		state_name_hit.code as inferred_state_from_name,
		(
			sa.geo_city is not null
			and not sa.has_invalid_geo_city
			and (
				exists (
					select 1
					from valid_comma_matches as vcm
					where vcm.article_id = sa.id
						and lower(coalesce(vcm.candidate_city, '')) = lower(btrim(sa.geo_city))
						and (sa.geo_state is null or vcm.candidate_state = sa.geo_state)
				)
				or (
					sa.import_source_path is null
					and (
						sa.geo_state is null
						or exists (
							select 1
							from valid_comma_matches as vcm
							where vcm.article_id = sa.id
								and vcm.candidate_state = sa.geo_state
						)
						or exists (
							select 1
							from state_catalog as sc
							where sc.code = sa.geo_state
								and sa.full_text ~* sc.name_pattern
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
			and (
				exists (
					select 1
					from valid_comma_matches as vcm
					where vcm.article_id = sa.id
						and vcm.candidate_state = sa.geo_state
				)
				or exists (
					select 1
					from state_catalog as sc
					where sc.code = sa.geo_state
						and sa.full_text ~* sc.name_pattern
				)
			)
		) as current_state_supported,
		prev_backup.geo_scope as backup_geo_scope,
		prev_backup.geo_city as backup_geo_city,
		prev_backup.geo_state as backup_geo_state,
		(
			prev_backup.geo_city is not null
			and not (
				btrim(prev_backup.geo_city) = ''
				or lower(btrim(prev_backup.geo_city)) = any(array['city', 'your city', 'anytown', 'town', 'state', 'example', 'sample'])
				or prev_backup.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(\s*\([^)]{1,24}\))?[*_"''`\s]*$'
			)
		) as backup_has_valid_city
	from source_articles as sa
	left join lateral (
		select vcm.candidate_city, vcm.candidate_state
		from valid_comma_matches as vcm
		where vcm.article_id = sa.id
			and vcm.candidate_city is not null
		order by vcm.comma_idx asc
		limit 1
	) as city_hit on true
	left join lateral (
		select vcm.candidate_state
		from valid_comma_matches as vcm
		where vcm.article_id = sa.id
		order by vcm.comma_idx asc
		limit 1
	) as state_comma_hit on true
	left join lateral (
		select sc.code
		from state_catalog as sc
		where sa.full_text ~* sc.name_pattern
		order by sc.priority_order asc
		limit 1
	) as state_name_hit on true
	left join public.learn_articles_metadata_backup_20261128 as prev_backup
		on prev_backup.id = sa.id
),
inferred_articles as (
	select
		rl.*,
		case
			when rl.inferred_state_from_city is not null then 'city'
			when rl.inferred_state_from_comma is not null or rl.inferred_state_from_name is not null then 'state'
			when rl.full_text ~* '\m(local|neighborhood|community|tempe|phoenix|mesa|tucson|scottsdale)\M' then 'metro'
			when rl.full_text ~* '\m(usa|united states|national|federal)\M' then 'national'
			else 'global'
		end as inferred_geo_scope,
		case
			when rl.inferred_state_from_city is not null then rl.inferred_city_from_comma
			else null
		end as inferred_geo_city,
		coalesce(
			rl.inferred_state_from_city,
			rl.inferred_state_from_comma,
			rl.inferred_state_from_name
		) as inferred_geo_state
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
