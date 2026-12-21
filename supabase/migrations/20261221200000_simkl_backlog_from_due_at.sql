-- Measure Simkl backlog from `due_at` rather than `detected_at`. Normal
-- untried writes have `due_at = detected_at`, while writes intentionally
-- deferred by `capPerDestination` (one user's bulk mark) are only late if they
-- miss their scheduled `due_at`.
CREATE OR REPLACE FUNCTION public.watch_simkl_backlog()
RETURNS double precision
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(extract(epoch FROM now() - min(w.due_at)), 0)::double precision
  FROM public.watch_writes w
  WHERE w.provider = 'simkl' AND w.due_at <= now() AND w.attempts = 0;
$$;

CREATE OR REPLACE FUNCTION public.watch_cron_preflight()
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
      SELECT coalesce(extract(epoch FROM now() - min(w.due_at)), 0)::double precision
      FROM public.watch_writes w
      WHERE w.provider = 'simkl' AND w.due_at <= now() AND w.attempts = 0
    )
  );
$$;
