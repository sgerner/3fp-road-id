-- SELECT policies called SECURITY DEFINER helpers once per row. Test the public case inline first so
-- the helpers only run for rows that are not public. Visibility is unchanged; see
-- supabase/tests/public_select_policy_equivalence.sql.
--
-- The child-table subqueries run under the caller's activity_events SELECT policy, which shows every
-- published row to every role. A future change that hides published events also hides their children.
--
-- Rollback: a forward migration that restores these USING clauses:
--   activity_events                    activity_is_published(id) or can_manage_activity(id)
--   activity_occurrences               (activity_is_published(activity_event_id) and status = 'scheduled')
--                                        or can_manage_activity(activity_event_id)
--   ride_details, activity_x_*         activity_is_published(activity_event_id)
--                                        or can_manage_activity(activity_event_id)
--   groups                             can_view_group(id)
--   group_x_group_types                can_view_group(group_id)

alter policy activity_events_select on public.activity_events using (
	status = 'published'
	or public.can_manage_activity(id)
);

alter policy activity_occurrences_select on public.activity_occurrences using (
	(
		status = 'scheduled'
		and exists (
			select 1
			from public.activity_events ae
			where ae.id = activity_occurrences.activity_event_id
				and ae.status = 'published'
		)
	)
	or public.can_manage_activity(activity_event_id)
);

alter policy ride_details_select on public.ride_details using (
	exists (
		select 1
		from public.activity_events ae
		where ae.id = ride_details.activity_event_id
			and ae.status = 'published'
	)
	or public.can_manage_activity(activity_event_id)
);

alter policy activity_x_ride_difficulty_levels_select on public.activity_x_ride_difficulty_levels using (
	exists (
		select 1
		from public.activity_events ae
		where ae.id = activity_x_ride_difficulty_levels.activity_event_id
			and ae.status = 'published'
	)
	or public.can_manage_activity(activity_event_id)
);

alter policy activity_x_riding_disciplines_select on public.activity_x_riding_disciplines using (
	exists (
		select 1
		from public.activity_events ae
		where ae.id = activity_x_riding_disciplines.activity_event_id
			and ae.status = 'published'
	)
	or public.can_manage_activity(activity_event_id)
);

alter policy groups_select on public.groups using (
	is_published
	or public.can_manage_group(id)
);

alter policy group_x_group_types_select on public.group_x_group_types using (
	exists (
		select 1
		from public.groups g
		where g.id = group_x_group_types.group_id
			and g.is_published
	)
	or public.can_manage_group(group_id)
);
