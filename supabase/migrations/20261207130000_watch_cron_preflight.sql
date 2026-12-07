-- Read-only preflight for the per-minute Watch tracking cron: report which
-- queues have due work and the current Simkl backlog age in one round trip,
-- so idle lanes skip their claim and slot RPCs without delaying any work.
-- Copies the predicates of claim_watch_reads, claim_watch_writes and
-- watch_simkl_backlog without claiming, locking or updating any row.
CREATE FUNCTION public.watch_cron_preflight()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'reads_due', EXISTS (
      SELECT 1
      FROM public.watch_reads r
      WHERE r.due_at <= now() AND r.locked_until <= now()
    ),
    'writes_due', EXISTS (
      SELECT 1
      FROM public.watch_writes w
      WHERE w.provider <> 'simkl'
        AND w.due_at <= now() AND w.locked_until <= now()
    ),
    'simkl_writes_due', EXISTS (
      SELECT 1
      FROM public.watch_writes w
      WHERE w.provider = 'simkl'
        AND w.due_at <= now() AND w.locked_until <= now()
    ),
    'simkl_backlog_seconds', (
      SELECT coalesce(extract(epoch FROM now() - min(w.detected_at)), 0)::double precision
      FROM public.watch_writes w
      WHERE w.provider = 'simkl' AND w.due_at <= now() AND w.attempts = 0
    )
  );
$$;

REVOKE ALL ON FUNCTION public.watch_cron_preflight()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.watch_cron_preflight()
  TO service_role;
