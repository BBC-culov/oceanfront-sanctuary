REVOKE SELECT ON public.apartments FROM anon;
GRANT SELECT (id, slug, name, tagline, description, category, price_per_night, guests, bedrooms, bathrooms, sqm,
              services, images, videos, address, map_query, is_active, check_in_time, check_out_time,
              display_order, is_featured, created_at, updated_at)
  ON public.apartments TO anon;

-- Self-check: fails (and rolls back) unless anon keeps public columns and loses owner_id
DO $$
DECLARE v_n int; v_denied boolean := false;
BEGIN
  IF NOT has_column_privilege('anon', 'public.apartments', 'name', 'SELECT') THEN
    RAISE EXCEPTION 'anon lost public apartment columns';
  END IF;
  IF has_column_privilege('anon', 'public.apartments', 'owner_id', 'SELECT') THEN
    RAISE EXCEPTION 'anon can still read owner_id';
  END IF;
END $$;