-- Keep the title of the last failed write, so the member and the
-- maintainers can see which title a Destination did not accept (STR-118).
ALTER TABLE public.watch_destinations ADD COLUMN last_error_title jsonb;

CREATE OR REPLACE FUNCTION public.finish_watch_writes(p_lease_token uuid, p_rows jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- Successes: the newest title of each Destination.
  UPDATE public.watch_destinations d
  SET last_kind = s.kind, last_success_at = now(), last_error = NULL, last_error_at = NULL,
    last_error_title = NULL,
    last_title = jsonb_strip_nulls(jsonb_build_object(
      'imdbId', s.imdb_id, 'type', s.item_type,
      'season', nullif(s.season, 0), 'episode', nullif(s.episode, 0)
    ))
  FROM (
    SELECT DISTINCT ON (w.account_id, w.provider) w.*
    FROM jsonb_to_recordset(p_rows) AS i(id bigint, done boolean)
    JOIN public.watch_writes w
      ON w.id = i.id AND w.lease_token = p_lease_token
    WHERE i.done
    ORDER BY w.account_id, w.provider, w.id DESC
  ) s
  WHERE d.account_id = s.account_id AND d.provider = s.provider;

  -- Failures that the member can act on, and given-up writes.
  UPDATE public.watch_destinations d
  SET last_error = f.error, last_error_at = now(), last_error_title = f.title
  FROM (
    SELECT DISTINCT ON (w.account_id, w.provider) w.account_id, w.provider,
      CASE WHEN i.next_due_at IS NULL AND i.error IS DISTINCT FROM 'not_found'
        THEN 'gave_up' ELSE i.error END AS error,
      -- Several episodes of one title fail together in one request, so the
      -- Provider's answer does not say which episode it did not find.
      jsonb_strip_nulls(jsonb_build_object(
        'imdbId', w.imdb_id, 'type', w.item_type
      ) || CASE WHEN count(*) OVER (
          PARTITION BY w.account_id, w.provider, w.imdb_id
        ) = 1
        THEN jsonb_build_object(
          'season', nullif(w.season, 0), 'episode', nullif(w.episode, 0))
        ELSE '{}'::jsonb END) AS title
    FROM jsonb_to_recordset(p_rows) AS i(
      id bigint, done boolean, next_due_at timestamptz, error text
    )
    JOIN public.watch_writes w
      ON w.id = i.id AND w.lease_token = p_lease_token
    WHERE NOT i.done
      AND (i.next_due_at IS NULL OR i.error IN ('not_found', 'needs_renewal'))
    ORDER BY w.account_id, w.provider, w.id DESC
  ) f
  WHERE d.account_id = f.account_id AND d.provider = f.provider;

  DELETE FROM public.watch_writes w
  USING jsonb_to_recordset(p_rows) AS i(
    id bigint, done boolean, next_due_at timestamptz
  )
  WHERE w.id = i.id AND w.lease_token = p_lease_token
    AND (i.done OR i.next_due_at IS NULL);

  UPDATE public.watch_writes w
  SET due_at = i.next_due_at, attempts = w.attempts + 1,
    first_failed_at = coalesce(w.first_failed_at, now()),
    uncertain = coalesce(i.uncertain, false),
    last_error = i.error, locked_until = '-infinity', lease_token = NULL
  FROM jsonb_to_recordset(p_rows) AS i(
    id bigint, done boolean, next_due_at timestamptz, error text,
    uncertain boolean
  )
  WHERE w.id = i.id AND w.lease_token = p_lease_token
    AND NOT i.done AND i.next_due_at IS NOT NULL;
END;
$$;
