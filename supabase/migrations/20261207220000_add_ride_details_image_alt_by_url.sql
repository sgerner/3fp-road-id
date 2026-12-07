alter table public.ride_details
	add column if not exists image_alt_by_url jsonb not null default '{}'::jsonb
		check (jsonb_typeof(image_alt_by_url) = 'object');
