REVOKE ALL ON public.ride_directory_upcoming_mv FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ride_directory_upcoming_mv TO service_role;
