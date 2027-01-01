-- 1) Only an amministratore may (re)assign apartment owners
CREATE OR REPLACE FUNCTION public.enforce_apartment_owner_assignment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF; -- service role / scheduled jobs
  IF (TG_OP = 'INSERT' AND NEW.owner_id IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND NEW.owner_id IS DISTINCT FROM OLD.owner_id) THEN
    IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = 'amministratore') THEN
      RAISE EXCEPTION 'Solo un amministratore può assegnare i proprietari' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.enforce_apartment_owner_assignment() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_apartment_owner_assignment_trg ON public.apartments;
CREATE TRIGGER enforce_apartment_owner_assignment_trg
  BEFORE INSERT OR UPDATE ON public.apartments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_apartment_owner_assignment();

-- 2) has_role answers only about the caller (service role and jobs keep full use)
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
  SELECT (
    _user_id = auth.uid()
    OR (auth.uid() IS NULL AND coalesce(auth.role(), '') <> 'anon')
  ) AND EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _user_id
      AND (
        role = _role
        OR (_role = 'admin' AND role = 'amministratore')
      )
  )
$function$;

-- 3) Availability blocks: public read only for active apartments
DROP POLICY IF EXISTS "Anyone can view availability blocks" ON public.apartment_availability_blocks;
CREATE POLICY "Anyone can view availability blocks of active apartments"
  ON public.apartment_availability_blocks FOR SELECT TO anon, authenticated
  USING (EXISTS (SELECT 1 FROM public.apartments a WHERE a.id = apartment_id AND a.is_active));

-- 4) A cancelled modification request must still belong to the caller's booking
ALTER POLICY "Users can cancel own pending requests" ON public.booking_modification_requests
  WITH CHECK (
    status = 'cancelled'
    AND EXISTS (SELECT 1 FROM public.bookings b WHERE b.id = booking_id AND b.user_id = (select auth.uid()))
  );

-- 5) Inquiries sent from the site always start unread, dated now
CREATE OR REPLACE FUNCTION public.enforce_inquiry_defaults()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  IF coalesce(auth.role(), '') IN ('anon', 'authenticated') THEN
    NEW.read := false;
    NEW.created_at := now();
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS enforce_inquiry_defaults_trg ON public.project_inquiries;
CREATE TRIGGER enforce_inquiry_defaults_trg
  BEFORE INSERT ON public.project_inquiries
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inquiry_defaults();

-- 6) Owner of each apartment, readable only by admins and by the owner
CREATE OR REPLACE FUNCTION public.list_apartment_owners()
RETURNS TABLE(apartment_id uuid, owner_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT a.id, a.owner_id FROM public.apartments a
  WHERE a.owner_id IS NOT NULL
    AND (a.owner_id = auth.uid() OR public.has_role(auth.uid(), 'admin'::app_role))
$$;
REVOKE EXECUTE ON FUNCTION public.list_apartment_owners() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_apartment_owners() TO authenticated, service_role;

-- 7) Close open Stripe payment pages when a booking is cancelled
CREATE OR REPLACE FUNCTION public.expire_payment_links_on_cancel()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NEW.status = 'cancelled'::public.booking_status
     AND OLD.status IS DISTINCT FROM NEW.status
     AND (OLD.balance_session_id IS NOT NULL OR OLD.modification_session_id IS NOT NULL) THEN
    BEGIN
      PERFORM net.http_post(
        url := 'https://lreerhxykovhkfciffnu.supabase.co/functions/v1/expire-booking-payment-links',
        headers := jsonb_build_object('Content-Type', 'application/json'),
        body := jsonb_build_object('booking_id', NEW.id)
      );
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'expire_payment_links_on_cancel failed (cancel preserved): %', SQLERRM;
    END;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION public.expire_payment_links_on_cancel() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS expire_payment_links_on_cancel_trg ON public.bookings;
CREATE TRIGGER expire_payment_links_on_cancel_trg
  AFTER UPDATE OF status ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.expire_payment_links_on_cancel();

-- Self-checks: the migration fails (and rolls back) if a rule does not hold
DO $$
DECLARE
  v_admin uuid; v_plain uuid;
BEGIN
  SELECT user_id INTO v_admin FROM public.user_roles WHERE role IN ('admin','amministratore') LIMIT 1;
  v_plain := gen_random_uuid();
  IF v_admin IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_plain, 'role', 'authenticated')::text, true);
    IF public.has_role(v_admin, 'admin') THEN RAISE EXCEPTION 'has_role leaks other users'' roles'; END IF;
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
    IF public.has_role(v_admin, 'admin') THEN RAISE EXCEPTION 'has_role leaks roles to anon'; END IF;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    IF NOT public.has_role(v_admin, 'admin') THEN RAISE EXCEPTION 'has_role broke self check'; END IF;
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    IF NOT public.has_role(v_admin, 'admin') THEN RAISE EXCEPTION 'has_role broke service check'; END IF;
  END IF;
  PERFORM set_config('request.jwt.claims', NULL, true);
END $$;