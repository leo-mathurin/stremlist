-- Run with psql -v ON_ERROR_STOP=1 against a migrated local database.
BEGIN;
SET LOCAL ROLE service_role;

DO $$
DECLARE
  private_id text;
  legacy_id text;
  legacy_p_id text;
  legacy_ls_id text;
  list_a uuid;
  list_b uuid;
  res jsonb;
  etag_1 text;
  etag_prev text;
  etag_next text;
BEGIN
  -- Unknown and malformed keys return NULL.
  ASSERT public.stremio_account_context(NULL) IS NULL, 'NULL key must return NULL';
  ASSERT public.stremio_account_context('') IS NULL, 'empty key must return NULL';
  ASSERT public.stremio_account_context('potato') IS NULL, 'junk key must return NULL';
  ASSERT public.stremio_account_context('sl_0000000000000000000000') IS NULL, 'unknown private key must return NULL';
  ASSERT public.stremio_account_context('ur99999999') IS NULL, 'unknown legacy key must return NULL';
  ASSERT public.stremio_account_context('sl_0000000000000000000000' || E'\n') IS NULL, 'trailing newline must return NULL';

  -- Private Account with two Lists, one Connection, and no watch tracking.
  INSERT INTO public.accounts (rpdb_api_key, poster_source, metadata_language, actions_enabled, action_providers, new_titles_catalog, catalog_name_prefix)
  VALUES ('rpdb-1', 'rpdb', 'en-US', true, ARRAY['trakt'], false, true)
  RETURNING id INTO private_id;

  INSERT INTO public.lists (account_id, provider, source_ref, catalog_title, sort_option, display_mode, position, created_at)
  VALUES (private_id, 'imdb', 'ur11111111', 'Second', 'title-asc', 'movie', 2, now() - interval '1 hour')
  RETURNING id INTO list_b;

  INSERT INTO public.lists (account_id, provider, source_ref, catalog_title, sort_option, display_mode, position, created_at)
  VALUES (private_id, 'trakt', 'me/watchlist', 'First', 'added_at-desc', 'split', 0, now())
  RETURNING id INTO list_a;

  INSERT INTO public.connections (account_id, provider, provider_username, access_token, redirect_uri)
  VALUES (private_id, 'trakt', 'leo', 'enc-token', 'https://api.stremlist.test/oauth/trakt/callback');

  res := public.stremio_account_context(private_id);
  ASSERT res IS NOT NULL, 'private account must resolve';
  ASSERT res->'account'->>'id' = private_id, res::text;
  ASSERT NOT (res->'account' ? 'last_fetched_at'), 'last_fetched_at must not be returned';
  ASSERT NOT (res->'account' ? 'last_cache_served_at'), 'last_cache_served_at must not be returned';
  ASSERT NOT (res->'account' ? 'is_active'), 'is_active must not be returned';
  ASSERT NOT (res->'account' ? 'prewarm_lease_token'), 'bookkeeping columns must not be returned';
  ASSERT jsonb_array_length(res->'lists') = 2, res::text;
  ASSERT (res->'lists'->0->>'id')::uuid = list_a, 'lists must be ordered by position';
  ASSERT (res->'lists'->1->>'id')::uuid = list_b, 'lists must be ordered by position';
  ASSERT jsonb_array_length(res->'connections') = 1, res::text;
  ASSERT res->'connections'->0->>'provider' = 'trakt', res::text;
  ASSERT res->'connections'->0->>'provider_username' = 'leo', res::text;
  ASSERT (res->'connections'->0->>'authorization_version') IS NOT NULL, res::text;
  ASSERT (res->>'tracked')::boolean = false, res::text;

  -- Etag is stable for unchanged data and returns etag-only when matching.
  etag_1 := res->>'etag';
  ASSERT etag_1 IS NOT NULL AND length(etag_1) = 32, 'etag must be md5 hex';
  ASSERT public.stremio_account_context(private_id)->>'etag' = etag_1, 'etag must be stable';
  res := public.stremio_account_context(private_id, etag_1);
  ASSERT res = jsonb_build_object('etag', etag_1), 'matching etag must return etag-only: ' || res::text;

  -- Bookkeeping column changes do NOT change the etag.
  UPDATE public.accounts
  SET last_fetched_at = now() + interval '1 hour',
      last_cache_served_at = now(),
      is_active = false,
      prewarm_request_generation = 42
  WHERE id = private_id;
  ASSERT public.stremio_account_context(private_id, etag_1) = jsonb_build_object('etag', etag_1),
    'bookkeeping updates must not change etag';

  -- Changing each returned account field changes the etag.
  etag_prev := etag_1;

  UPDATE public.accounts SET rpdb_api_key = 'rpdb-2' WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'rpdb_api_key change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET poster_source = 'tmdb' WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'poster_source change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET metadata_language = 'fr-FR' WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'metadata_language change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET actions_enabled = false WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'actions_enabled change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET action_providers = ARRAY['trakt', 'simkl'] WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'action_providers change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET new_titles_catalog = true WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'new_titles_catalog change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET new_titles_settings = '{"displayMode":"movie"}'::jsonb WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'new_titles_settings change must change etag';
  etag_prev := etag_next;

  UPDATE public.accounts SET catalog_name_prefix = false WHERE id = private_id;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'catalog_name_prefix change must change etag';
  etag_prev := etag_next;

  -- Changing a list field changes the etag.
  UPDATE public.lists SET catalog_title = 'Renamed' WHERE id = list_a;
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'list change must change etag';
  etag_prev := etag_next;

  -- Changing a connection authorization_version changes the etag.
  UPDATE public.connections SET authorization_version = gen_random_uuid() WHERE account_id = private_id AND provider = 'trakt';
  etag_next := public.stremio_account_context(private_id, etag_prev)->>'etag';
  ASSERT etag_next <> etag_prev, 'authorization_version change must change etag';
  etag_prev := etag_next;

  -- Rotating access_token alone does NOT change the etag.
  UPDATE public.connections SET access_token = 'enc-token-2' WHERE account_id = private_id AND provider = 'trakt';
  ASSERT public.stremio_account_context(private_id, etag_prev) = jsonb_build_object('etag', etag_prev),
    'access_token rotation must not change etag';

  -- Deleting a connection changes the etag.
  DELETE FROM public.connections WHERE account_id = private_id AND provider = 'trakt';
  res := public.stremio_account_context(private_id, etag_prev);
  etag_next := res->>'etag';
  ASSERT etag_next <> etag_prev, 'connection deletion must change etag';
  ASSERT jsonb_array_length(res->'connections') = 0, res::text;
  etag_prev := etag_next;

  -- Enabling watch_tracking changes tracked and the etag.
  INSERT INTO public.watch_tracking (account_id, sweep_slot) VALUES (private_id, 1);
  res := public.stremio_account_context(private_id, etag_prev);
  etag_next := res->>'etag';
  ASSERT etag_next <> etag_prev, 'watch_tracking insert must change etag';
  ASSERT (res->>'tracked')::boolean = true, res::text;

  -- Legacy alias resolution: ur..., p.handle, ls..., and private ID blocked when legacy_imdb_user_id is set.
  INSERT INTO public.accounts (legacy_imdb_user_id) VALUES ('ur12345678') RETURNING id INTO legacy_id;
  INSERT INTO public.accounts (legacy_imdb_user_id) VALUES ('p.Ab3dEf9') RETURNING id INTO legacy_p_id;
  INSERT INTO public.accounts (legacy_imdb_user_id) VALUES ('ls987654321') RETURNING id INTO legacy_ls_id;

  res := public.stremio_account_context('ur12345678');
  ASSERT res->'account'->>'id' = legacy_id, res::text;
  ASSERT res->'account'->>'legacy_imdb_user_id' = 'ur12345678', res::text;

  res := public.stremio_account_context('p.Ab3dEf9');
  ASSERT res->'account'->>'id' = legacy_p_id, res::text;

  res := public.stremio_account_context('ls987654321');
  ASSERT res->'account'->>'id' = legacy_ls_id, res::text;

  -- An Account with a legacy alias must never resolve via its private ID.
  ASSERT public.stremio_account_context(legacy_id) IS NULL,
    'private id of a legacy account must return NULL';
END;
$$;

ROLLBACK;

-- Unauthenticated visitors cannot execute stremio_account_context.
BEGIN;
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM public.stremio_account_context('sl_0000000000000000000000');
    RAISE EXCEPTION 'anon must not call stremio_account_context';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END;
$$;
ROLLBACK;
