-- A completed request updates the gate and the request log in one round trip.
-- Keep the separate functions for slow response bodies and older deployments.
CREATE FUNCTION public.letterboxd_report_and_record(
  p_target double precision,
  p_outcome text,
  p_retry_after_ms integer,
  p_probe boolean,
  p_request jsonb,
  p_keep boolean,
  p_gate text DEFAULT 'production'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  edges jsonb;
BEGIN
  edges := public.letterboxd_report(
    p_target, p_outcome, p_retry_after_ms, p_probe, p_gate
  );
  -- An invalid log entry must not undo a slowdown, halt or recovery.
  BEGIN
    PERFORM public.letterboxd_record(p_request, p_keep);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'letterboxd_record failed (SQLSTATE %)', SQLSTATE;
  END;
  RETURN edges;
END;
$$;

REVOKE ALL ON FUNCTION public.letterboxd_report_and_record(
  double precision, text, integer, boolean, jsonb, boolean, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.letterboxd_report_and_record(
  double precision, text, integer, boolean, jsonb, boolean, text
) TO service_role;
