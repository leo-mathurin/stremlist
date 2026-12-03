-- A grant belongs to the pending sign-outs until the Connection owns it.
-- New grants have a short window to attach. Displaced grants are due at once.
CREATE TABLE public.plex_grant_revocations (
  sealed_token text PRIMARY KEY,
  account_id text,
  attach_before timestamptz DEFAULT (now() + interval '15 minutes'),
  retry_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes')
);
ALTER TABLE public.plex_grant_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.plex_grant_revocations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.plex_grant_revocations TO service_role;
CREATE INDEX plex_grant_revocations_due ON public.plex_grant_revocations (retry_at);

-- Claim expired candidates and sign-outs under the same row lock as installation.
CREATE FUNCTION public.claim_plex_revocations(p_account_id text DEFAULT NULL)
RETURNS TABLE (sealed_token text)
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$
  WITH due AS (
    SELECT r.sealed_token FROM public.plex_grant_revocations r
    WHERE r.retry_at <= clock_timestamp()
      AND (p_account_id IS NULL OR r.account_id = p_account_id)
    ORDER BY r.retry_at LIMIT 10 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.plex_grant_revocations r
  SET attach_before = NULL, retry_at = clock_timestamp() + interval '10 minutes'
  FROM due WHERE r.sealed_token = due.sealed_token RETURNING r.sealed_token;
$$;
REVOKE ALL ON FUNCTION public.claim_plex_revocations(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_plex_revocations(text) TO service_role;

CREATE FUNCTION public.plex_grant_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.access_token = OLD.access_token THEN RETURN NULL; END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM public.plex_grant_revocations
    WHERE sealed_token = NEW.access_token AND attach_before > clock_timestamp();
    IF NOT FOUND THEN RAISE EXCEPTION 'Plex authorization expired'; END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO public.plex_grant_revocations(sealed_token, account_id, attach_before, retry_at)
    VALUES (OLD.access_token, OLD.account_id, NULL, now());
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER plex_grant_saved AFTER INSERT OR UPDATE OF access_token ON public.connections
  FOR EACH ROW WHEN (NEW.provider = 'plex') EXECUTE FUNCTION public.plex_grant_changed();
CREATE TRIGGER plex_grant_deleted AFTER DELETE ON public.connections
  FOR EACH ROW WHEN (OLD.provider = 'plex') EXECUTE FUNCTION public.plex_grant_changed();

-- Keep the denial across subsequent transient failures and cache-store outages.
ALTER TABLE public.list_sync_status ADD COLUMN access_denied_at timestamptz;
CREATE FUNCTION public.plex_source_denied() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  NEW.access_denied_at := NEW.last_attempt_at;
  RETURN NEW;
END;
$$;
CREATE TRIGGER plex_source_denied BEFORE INSERT OR UPDATE ON public.list_sync_status
  FOR EACH ROW WHEN (NEW.provider = 'plex' AND NEW.failure_reason IN ('not_found','private','needs_connection'))
  EXECUTE FUNCTION public.plex_source_denied();
