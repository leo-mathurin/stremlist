-- Only a successful interactive publication also advances account activity.
-- Lock the owning account first, in the same order as configuration saves.
CREATE FUNCTION public.record_catalog_refresh(
  p_account_id text,
  p_list_id uuid,
  p_provider text,
  p_source_ref text,
  p_title_count integer,
  p_fetched_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.accounts WHERE id = p_account_id FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM public.lists
    WHERE id = p_list_id AND account_id = p_account_id
      AND provider = p_provider AND source_ref = p_source_ref
  ) THEN
    RETURN false;
  END IF;

  IF NOT public.record_list_refresh(p_list_id, p_provider, p_source_ref, NULL, p_title_count) THEN
    RETURN false;
  END IF;

  UPDATE public.accounts SET last_fetched_at = p_fetched_at
  WHERE id = p_account_id AND last_fetched_at < p_fetched_at
    AND (last_fetched_at = created_at OR last_fetched_at <= p_fetched_at - interval '30 seconds');
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.record_catalog_refresh(text, uuid, text, text, integer, timestamptz)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_catalog_refresh(text, uuid, text, text, integer, timestamptz)
TO service_role;
