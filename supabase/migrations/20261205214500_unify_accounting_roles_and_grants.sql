-- Unify group accounting transaction-edit role guards and re-enforce client
-- privilege revokes across all 17 group_accounting_* tables and 16 internal RPCs.

create or replace function public.group_accounting_update_transaction(
	p_group_id uuid, p_entry_id uuid, p_patch jsonb, p_line_accounts jsonb
) returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
	original public.group_accounting_entries;
	updated public.group_accounting_entries;
	bank_account uuid;
begin
	perform pg_advisory_xact_lock(hashtextextended(p_group_id::text, 0));
	select * into original
	from public.group_accounting_entries
	where id = p_entry_id and group_id = p_group_id
	for update;
	if not found then
		raise exception 'Entry not found.';
	end if;
	if original.status <> 'posted' or original.locked_at is not null then
		raise exception 'Only an unlocked posted transaction can be edited.';
	end if;
	if coalesce(trim(p_patch->>'description'), '') = '' then
		raise exception 'Add a description.';
	end if;
	if jsonb_typeof(p_line_accounts) <> 'array' then
		raise exception 'Invalid transaction account data.';
	end if;
	if jsonb_array_length(p_line_accounts) > 0 then
		if (select count(*) from public.group_accounting_lines where entry_id = p_entry_id) <> jsonb_array_length(p_line_accounts)
			or (select count(distinct l->>'lineId') from jsonb_array_elements(p_line_accounts) l) <> jsonb_array_length(p_line_accounts)
			or exists (
				select 1
				from jsonb_array_elements(p_line_accounts) l
				left join public.group_accounting_lines line
					on line.id = (l->>'lineId')::uuid and line.entry_id = p_entry_id
				left join public.group_accounting_accounts a
					on a.id = (l->>'accountId')::uuid
				where line.id is null or a.id is null or a.group_id <> p_group_id or a.is_archived
			)
		then
			raise exception 'Transaction account data is incomplete or invalid.';
		end if;
		if exists (
			select 1
			from jsonb_array_elements(p_line_accounts) l
			join public.group_accounting_lines line
				on line.id = (l->>'lineId')::uuid and line.entry_id = p_entry_id
			join public.group_accounting_accounts old_account
				on old_account.id = line.account_id
			join public.group_accounting_accounts new_account
				on new_account.id = (l->>'accountId')::uuid
			where (
				(old_account.kind in ('asset', 'liability')) <> (new_account.kind in ('asset', 'liability'))
				or (old_account.kind not in ('asset', 'liability') and new_account.kind <> old_account.kind)
			)
		) then
			raise exception 'Cannot swap payment and category account roles or change money direction. Void this transaction and record a new entry instead.';
		end if;
	end if;
	if exists (
		select 1
		from public.group_accounting_lines l
		join public.group_accounting_reconciliations r on r.account_id = l.account_id
		where l.entry_id = p_entry_id and r.status = 'completed' and r.statement_ending_date >= original.entry_date
	)
		or exists (
			select 1
			from public.group_accounting_reconciliations r
			where r.group_id = p_group_id
				and r.status = 'completed'
				and r.statement_ending_date >= (p_patch->>'entry_date')::date
				and r.account_id in (
					select account_id from public.group_accounting_lines where entry_id = p_entry_id
					union
					select (l->>'accountId')::uuid from jsonb_array_elements(p_line_accounts) l
				)
		)
	then
		raise exception 'This date is locked by reconciliation.';
	end if;
	if original.source = 'bank_feed' and original.source_id is not null then
		select (mapping->>'accountId')::uuid into bank_account
		from public.group_accounting_bank_feed_items feed
		join public.group_accounting_lines line
			on line.entry_id = p_entry_id and line.account_id = feed.account_id
		join jsonb_array_elements(p_line_accounts) mapping
			on line.id = (mapping->>'lineId')::uuid
		join public.group_accounting_accounts a
			on a.id = (mapping->>'accountId')::uuid and a.kind in ('asset', 'liability')
		where feed.id::text = original.source_id and feed.group_id = p_group_id
		limit 1;
	end if;
	update public.group_accounting_entries
	set entry_date = (p_patch->>'entry_date')::date,
		description = p_patch->>'description',
		memo = p_patch->>'memo'
	where id = p_entry_id
	returning * into updated;
	update public.group_accounting_lines line
	set account_id = (l->>'accountId')::uuid
	from jsonb_array_elements(p_line_accounts) l
	where line.id = (l->>'lineId')::uuid and line.entry_id = p_entry_id;
	if original.source = 'bank_feed' and original.source_id is not null then
		-- Preserve the selected feed account unless its own ledger line was remapped.
		update public.group_accounting_bank_feed_items
		set transaction_date = updated.entry_date,
			description = updated.description,
			account_id = coalesce(bank_account, account_id)
		where group_id = p_group_id and id::text = original.source_id;
	end if;
	update public.group_accounting_bank_feed_items feed
	set status = 'needs_review',
		matched_entry_id = null,
		match_confidence = null,
		match_reason = null
	where feed.group_id = p_group_id
		and feed.matched_entry_id = p_entry_id
		and feed.status in ('posted', 'matched')
		and (
			abs(feed.transaction_date - updated.entry_date) > 7
			or feed.currency <> updated.currency
			or (
				select sum(l.debit_cents::bigint - l.credit_cents::bigint)
				from public.group_accounting_lines l
				where l.entry_id = p_entry_id and l.account_id = feed.account_id
			) is distinct from feed.amount_cents::bigint
		);
	insert into public.group_accounting_audit_events(
		group_id, actor_user_id, event_type, entity_type, entity_id, before_json, after_json
	)
	values(
		p_group_id,
		(p_patch->>'actor_user_id')::uuid,
		'update',
		'entry',
		p_entry_id,
		to_jsonb(original),
		to_jsonb(updated) || jsonb_build_object('line_accounts', p_line_accounts)
	);
	return to_jsonb(updated);
end;
$$;

do $$
declare
	table_name text;
	policy_row record;
	proc_row record;
	rpc_signature text;
begin
	-- 1. Lock down all 16 private group_accounting_* tables against anon/authenticated/public access.
	foreach table_name in array array[
		'group_accounting_accounts',
		'group_accounting_audit_events',
		'group_accounting_bank_connections',
		'group_accounting_bank_feed_items',
		'group_accounting_budgets',
		'group_accounting_entries',
		'group_accounting_exports',
		'group_accounting_lines',
		'group_accounting_provider_accounts',
		'group_accounting_receipts',
		'group_accounting_reconciliation_line_decisions',
		'group_accounting_reconciliation_line_matches',
		'group_accounting_reconciliation_statement_lines',
		'group_accounting_reconciliations',
		'group_accounting_settings',
		'group_accounting_sync_runs'
	] loop
		if to_regclass('public.' || table_name) is not null then
			execute format('alter table public.%I enable row level security', table_name);
			execute format('revoke all on table public.%I from anon, authenticated, public', table_name);
			for policy_row in
				select policyname from pg_policies
				where schemaname = 'public' and tablename = table_name
			loop
				execute format('drop policy if exists %I on public.%I', policy_row.policyname, table_name);
			end loop;
			execute format(
				'grant select, insert, update, delete on table public.%I to service_role',
				table_name
			);
		end if;
	end loop;

	-- 2. Enforce redacted public read access on the 17th table (group_accounting_public_reports),
	--    exposing only safe snapshot columns while hiding published_by_user_id and share_token.
	if to_regclass('public.group_accounting_public_reports') is not null then
		alter table public.group_accounting_public_reports enable row level security;
		revoke all on table public.group_accounting_public_reports from anon, authenticated, public;
		for policy_row in
			select policyname from pg_policies
			where schemaname = 'public' and tablename = 'group_accounting_public_reports'
		loop
			execute format(
				'drop policy if exists %I on public.group_accounting_public_reports',
				policy_row.policyname
			);
		end loop;
		create policy group_accounting_public_reports_public_select
			on public.group_accounting_public_reports
			for select
			using (published = true);
		grant select (
			id,
			group_id,
			slug,
			title,
			report_period_start,
			report_period_end,
			visibility,
			snapshot,
			notes,
			published,
			published_at,
			created_at
		) on table public.group_accounting_public_reports to anon, authenticated;
		grant select, insert, update, delete on table public.group_accounting_public_reports to service_role;
	end if;

	-- 3. Revoke client execution across all 16 internal accounting RPCs and accounting trigger helpers.
	for proc_row in
		select p.oid::regprocedure as proc_sig
		from pg_proc p
		join pg_namespace n on n.oid = p.pronamespace
		where n.nspname = 'public'
			and (
				p.proname in (
					'is_group_accounting_manager',
					'group_accounting_post_entry',
					'group_accounting_post_entry_idempotent',
					'group_accounting_public_snapshot',
					'group_accounting_update_transaction',
					'group_accounting_reconcile',
					'group_accounting_complete_reconciliation',
					'group_accounting_save_reconciliation_draft',
					'group_accounting_close_reconciliation',
					'group_accounting_reopen_reconciliation',
					'claim_group_accounting_provider_sync',
					'finish_group_accounting_provider_sync',
					'sync_group_accounting_feed_items',
					'resolve_group_accounting_provider_correction',
					'refresh_group_accounting_mercury_feed_raw',
					'post_group_accounting_mercury_internal_transfer_pair',
					'guard_accounting_feed_provider_status'
				)
				or p.proname like 'group_accounting_%'
			)
	loop
		execute format('revoke all on function %s from public, anon, authenticated', proc_row.proc_sig);
	end loop;

	if to_regprocedure('public.group_accounting_reconcile(uuid,uuid,date,integer,uuid[],uuid)') is not null then
		revoke all on function public.group_accounting_reconcile(uuid, uuid, date, integer, uuid[], uuid)
			from service_role;
	end if;
	if to_regprocedure('public.is_group_accounting_manager(uuid)') is not null then
		revoke all on function public.is_group_accounting_manager(uuid)
			from service_role;
	end if;

	-- 4. Grant execute to service_role only on active server-callable accounting RPCs.
	foreach rpc_signature in array array[
		'public.group_accounting_post_entry(uuid,jsonb,jsonb)',
		'public.group_accounting_post_entry_idempotent(uuid,uuid,jsonb,jsonb)',
		'public.group_accounting_update_transaction(uuid,uuid,jsonb,jsonb)',
		'public.group_accounting_public_snapshot(jsonb,jsonb)',
		'public.group_accounting_complete_reconciliation(uuid,uuid,date,integer,uuid[],uuid[],jsonb,uuid)',
		'public.group_accounting_save_reconciliation_draft(uuid,uuid,uuid,date,date,integer,integer,jsonb,text,jsonb,uuid,uuid[],uuid[])',
		'public.group_accounting_close_reconciliation(uuid,uuid,uuid[],uuid[],uuid)',
		'public.group_accounting_reopen_reconciliation(uuid,uuid,uuid,text)',
		'public.claim_group_accounting_provider_sync(uuid,text,uuid,text,boolean,integer)',
		'public.finish_group_accounting_provider_sync(uuid,text,integer,integer,integer,integer,text,text)',
		'public.sync_group_accounting_feed_items(jsonb)',
		'public.resolve_group_accounting_provider_correction(uuid,uuid,text,uuid)',
		'public.refresh_group_accounting_mercury_feed_raw(uuid,uuid,jsonb)',
		'public.post_group_accounting_mercury_internal_transfer_pair(uuid,uuid,uuid)'
	] loop
		if to_regprocedure(rpc_signature) is not null then
			execute format('grant execute on function %s to service_role', to_regprocedure(rpc_signature));
		end if;
	end loop;
end;
$$;
