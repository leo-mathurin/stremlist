-- Single-round-trip Account context for Stremio read routes, with an etag so
-- warm instances receive only {"etag": ...} when nothing changed.

CREATE FUNCTION public.stremio_account_context(
  p_key text,
  p_etag text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_account record;
  v_lists jsonb;
  v_connections jsonb;
  v_tracked boolean;
  v_payload jsonb;
  v_etag text;
BEGIN
  IF p_key IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_key ~ '\Asl_[0-9A-Za-z]{22}\Z' THEN
    SELECT
      a.id,
      a.legacy_imdb_user_id,
      a.rpdb_api_key,
      a.poster_source,
      a.metadata_language,
      a.actions_enabled,
      a.action_providers,
      a.new_titles_catalog,
      a.new_titles_settings,
      a.catalog_name_prefix
    INTO v_account
    FROM public.accounts a
    WHERE a.id = p_key
      AND coalesce(a.legacy_imdb_user_id, '') = '';
  ELSIF p_key ~ '\A(?:ur[0-9A-Za-z]+|p\.[a-zA-Z0-9]+|ls[0-9]+)\Z' THEN
    SELECT
      a.id,
      a.legacy_imdb_user_id,
      a.rpdb_api_key,
      a.poster_source,
      a.metadata_language,
      a.actions_enabled,
      a.action_providers,
      a.new_titles_catalog,
      a.new_titles_settings,
      a.catalog_name_prefix
    INTO v_account
    FROM public.accounts a
    WHERE a.legacy_imdb_user_id = p_key;
  ELSE
    RETURN NULL;
  END IF;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', l.id,
        'provider', l.provider,
        'source_ref', l.source_ref,
        'catalog_title', l.catalog_title,
        'sort_option', l.sort_option,
        'display_mode', l.display_mode,
        'position', l.position,
        'catalog_settings', l.catalog_settings,
        'merged_sources', l.merged_sources,
        'source_label', l.source_label
      )
      ORDER BY l.position, l.created_at, l.id
    ),
    '[]'::jsonb
  )
  INTO v_lists
  FROM public.lists l
  WHERE l.account_id = v_account.id;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'provider', c.provider,
        'provider_username', c.provider_username,
        'authorization_version', c.authorization_version
      )
      ORDER BY c.provider
    ),
    '[]'::jsonb
  )
  INTO v_connections
  FROM public.connections c
  WHERE c.account_id = v_account.id;

  SELECT EXISTS (
    SELECT 1
    FROM public.watch_tracking wt
    WHERE wt.account_id = v_account.id
  )
  INTO v_tracked;

  v_payload := jsonb_build_object(
    'account', jsonb_build_object(
      'id', v_account.id,
      'legacy_imdb_user_id', v_account.legacy_imdb_user_id,
      'rpdb_api_key', v_account.rpdb_api_key,
      'poster_source', v_account.poster_source,
      'metadata_language', v_account.metadata_language,
      'actions_enabled', v_account.actions_enabled,
      'action_providers', v_account.action_providers,
      'new_titles_catalog', v_account.new_titles_catalog,
      'new_titles_settings', v_account.new_titles_settings,
      'catalog_name_prefix', v_account.catalog_name_prefix
    ),
    'lists', v_lists,
    'connections', v_connections,
    'tracked', v_tracked
  );

  v_etag := md5(v_payload::text);

  IF p_etag IS NOT NULL AND p_etag = v_etag THEN
    RETURN jsonb_build_object('etag', v_etag);
  END IF;

  RETURN v_payload || jsonb_build_object('etag', v_etag);
END;
$$;

REVOKE ALL ON FUNCTION public.stremio_account_context(text, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stremio_account_context(text, text)
TO service_role;
