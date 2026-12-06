alter table public.group_membership_applications
	add column if not exists billing_interval text
		check (billing_interval is null or billing_interval in ('month', 'year')),
	add column if not exists custom_amount_cents integer
		check (custom_amount_cents is null or custom_amount_cents >= 0);
