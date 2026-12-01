-- Idempotently clear false 2-letter state tags (such as English "or" -> 'OR' and
-- "co-sponsor" -> 'CO') and repair content_type classifications on Learn articles
-- (sarahs-law -> 'policy', ghost-bikes -> 'safety', event-marketing-guide -> 'guide',
-- and safer-cycling-better-messages -> 'safety' with global geo_scope).
--
-- Snapshot table preserves original values (including updated_at) on first run via
-- ON CONFLICT (id) DO NOTHING and is locked down with RLS + revoked client grants.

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

with target_articles as (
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
		end as next_content_type,
		case
			when lower(coalesce(la.slug, '')) = 'safer-cycling-better-messages'
				or coalesce(la.import_source_path, '') = 'src/lib/content/safetyReport.json'
			then true
			when la.geo_city is not null
				and not (
					la.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?)\s*$'
				)
			then false
			when la.geo_city ~* '\m(odds\s+ratios?|relative\s+risks?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?)\s*$'
			then true
			when la.geo_state = 'OR'
				and not (
					(coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mOregon\M'
					or (
						(coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~ ',\s*OR\M'
						and not (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* 'odds\s+ratio,\s*(?:or\s+)?OR\M'
					)
				)
			then true
			when la.geo_state = 'CO'
				and not (
					(coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mColorado\M'
					or (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~ ',\s*CO\M'
				)
			then true
			when la.geo_state in ('AZ', 'CA', 'NM', 'NV', 'TX', 'UT', 'WA', 'NY', 'FL', 'IL')
				and la.geo_scope = 'state'
				and not (
					(coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~ (',\s*' || la.geo_state || '\M')
					or (la.geo_state = 'AZ' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mArizona\M')
					or (la.geo_state = 'CA' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mCalifornia\M')
					or (la.geo_state = 'NM' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mNew\s+Mexico\M')
					or (la.geo_state = 'NV' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mNevada\M')
					or (la.geo_state = 'TX' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mTexas\M')
					or (la.geo_state = 'UT' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mUtah\M')
					or (la.geo_state = 'WA' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mWashington\M' and not (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mWashington\s*,?\s*D\.?C\.?')
					or (la.geo_state = 'NY' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mNew\s+York\M')
					or (la.geo_state = 'FL' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mFlorida\M')
					or (la.geo_state = 'IL' and (coalesce(la.title, '') || ' ' || coalesce(la.summary, '') || ' ' || coalesce(la.body_markdown, '')) ~* '\mIllinois\M')
				)
			then true
			else false
		end as clear_false_geo_state
	from public.learn_articles as la
),
computed_updates as (
	select
		t.id,
		t.slug,
		t.import_source_path,
		t.content_type,
		t.geo_scope,
		t.geo_city,
		t.geo_state,
		t.updated_at,
		t.next_content_type,
		case
			when lower(coalesce(t.slug, '')) = 'safer-cycling-better-messages'
				or coalesce(t.import_source_path, '') = 'src/lib/content/safetyReport.json'
			then 'global'
			when t.clear_false_geo_state then
				case
					when t.full_text ~* '\m(local|neighborhood|community|tempe|phoenix|mesa|tucson|scottsdale)\M' then 'metro'
					when t.full_text ~* '\m(usa|united states|national|federal)\M' then 'national'
					else 'global'
				end
			else t.geo_scope
		end as next_geo_scope,
		case
			when lower(coalesce(t.slug, '')) = 'safer-cycling-better-messages'
				or coalesce(t.import_source_path, '') = 'src/lib/content/safetyReport.json'
				or t.clear_false_geo_state
			then null
			else t.geo_city
		end as next_geo_city,
		case
			when lower(coalesce(t.slug, '')) = 'safer-cycling-better-messages'
				or coalesce(t.import_source_path, '') = 'src/lib/content/safetyReport.json'
				or t.clear_false_geo_state
			then null
			else t.geo_state
		end as next_geo_state
	from target_articles as t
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
