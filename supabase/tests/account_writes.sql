-- Run with psql -v ON_ERROR_STOP=1 against a migrated local database.
BEGIN;

INSERT INTO public.accounts (id, legacy_imdb_user_id, rpdb_api_key, new_titles_catalog)
VALUES
  ('sl_writeslegacy00000000000', 'ur7000001', 'legacy-key', true),
  ('sl_writesprivate0000000000', NULL, NULL, false);
INSERT INTO public.lists (
  id, account_id, provider, source_ref, catalog_title, sort_option,
  display_mode, position, catalog_settings, merged_sources, source_label
) VALUES
  ('71111111-1111-4111-8111-111111111111', 'sl_writeslegacy00000000000',
    'imdb', 'ur7000001', 'Second', 'title-asc', 'movie', 5, '{"minRating":7}',
    '[{"provider":"trakt","source_ref":"users/leo/watchlist","label":"Leo"}]',
    'Mine'),
  ('72222222-2222-4222-8222-222222222222', 'sl_writeslegacy00000000000',
    'imdb', 'ls100000001', 'First', 'added_at-desc', 'split', 2, '{}', '[]',
    NULL);

-- A new Account gets its first configuration in the same transaction.
DO $$
DECLARE
  accounts_before bigint;
  result record;
BEGIN
  SELECT count(*) INTO accounts_before FROM public.accounts;

  SELECT * INTO result FROM public.create_account_with_config('new-key',
    '[{"provider":"imdb","source_ref":"ur7000002","catalog_title":"","sort_option":"title-asc","display_mode":"split","position":0}]',
    true, NULL, '{"catalogTitle":"Recent releases","sortOption":"released-desc","displayMode":"movie","position":1}');
  ASSERT result.account_id ~ '^sl_[0-9A-Za-z]{22}$', 'A generated Account ID';
  ASSERT jsonb_array_length(result.lists) = 1;
  ASSERT result.lists->0->>'account_id' = result.account_id;
  ASSERT (SELECT rpdb_api_key FROM public.accounts WHERE id = result.account_id) = 'new-key';
  ASSERT (SELECT new_titles_catalog FROM public.accounts WHERE id = result.account_id);
  ASSERT (SELECT new_titles_settings->>'sortOption' FROM public.accounts WHERE id = result.account_id) = 'released-desc';
  ASSERT NOT (SELECT actions_enabled FROM public.accounts WHERE id = result.account_id);

  -- No Lists is allowed: Simkl and MDBList users connect first.
  SELECT * INTO result FROM public.create_account_with_config(NULL, '[]', NULL);
  ASSERT result.lists = '[]'::jsonb;
  ASSERT NOT (SELECT new_titles_catalog FROM public.accounts WHERE id = result.account_id);
  ASSERT (SELECT poster_source FROM public.accounts WHERE id = result.account_id) = 'imdb',
    'A new Account starts on IMDb posters';
  ASSERT (SELECT metadata_language FROM public.accounts WHERE id = result.account_id) = 'en-US',
    'A new Account starts on en-US metadata';
  ASSERT (SELECT catalog_name_prefix FROM public.accounts WHERE id = result.account_id),
    'A new Account starts with the Stremlist prefix';
  SELECT * INTO result FROM public.create_account_with_config(NULL, '[]', NULL, 'tmdb');
  ASSERT (SELECT poster_source FROM public.accounts WHERE id = result.account_id) = 'tmdb';
  SELECT * INTO result FROM public.create_account_with_config(NULL, '[]', NULL, NULL, NULL, false, 'it-IT');
  ASSERT NOT (SELECT catalog_name_prefix FROM public.accounts WHERE id = result.account_id);
  ASSERT (SELECT metadata_language FROM public.accounts WHERE id = result.account_id) = 'it-IT';
  ASSERT (SELECT count(*) FROM public.accounts) = accounts_before + 4;

  -- A configuration that cannot be saved leaves no Account behind.
  BEGIN
    PERFORM public.create_account_with_config(NULL,
      '[{"provider":"imdb","source_ref":"ur7000003","catalog_title":"","sort_option":"title-asc","display_mode":"split","position":0},
        {"provider":"imdb","source_ref":"ur7000003","catalog_title":"","sort_option":"title-asc","display_mode":"split","position":1}]',
      NULL);
    RAISE EXCEPTION 'Expected unique violation';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  ASSERT (SELECT count(*) FROM public.accounts) = accounts_before + 4,
    'A failed configuration must not leave an orphan Account';
  BEGIN
    PERFORM public.create_account_with_config(NULL, '{}', NULL);
    RAISE EXCEPTION 'Expected array rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Lists must be an array' THEN RAISE; END IF;
  END;
  ASSERT (SELECT count(*) FROM public.accounts) = accounts_before + 4;

  ASSERT NOT has_function_privilege('anon', 'public.create_account_with_config(text,jsonb,boolean,text,jsonb,boolean,text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.create_account_with_config(text,jsonb,boolean,text,jsonb,boolean,text)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.create_account_with_config(text,jsonb,boolean,text,jsonb,boolean,text)', 'EXECUTE');
END;
$$;

-- Connections are saved, and deleted with the statuses they own. The detection
-- history is in R2 (ADR 0008): it follows the Connection by its user and
-- `created_at`, so a renewal must keep `created_at`.
INSERT INTO public.lists (id, account_id, provider, source_ref, catalog_title, merged_sources)
VALUES
  ('73333333-3333-4333-8333-333333333333', 'sl_writesprivate0000000000',
    'trakt', 'me/watchlist', '',
    '[{"provider":"imdb","source_ref":"ur7000009"}]'),
  ('74444444-4444-4444-8444-444444444444', 'sl_writesprivate0000000000',
    'trakt', 'users/leo/watchlist', '', '[]'),
  ('75555555-5555-4555-8555-555555555555', 'sl_writeslegacy00000000000',
    'trakt', 'me/watchlist', '', '[]');
INSERT INTO public.list_sync_status (list_id, provider, source_ref, last_attempt_at)
VALUES
  ('73333333-3333-4333-8333-333333333333', 'trakt', 'me/watchlist', now()),
  ('73333333-3333-4333-8333-333333333333', 'imdb', 'ur7000009', now()),
  ('74444444-4444-4444-8444-444444444444', 'trakt', 'users/leo/watchlist', now()),
  ('75555555-5555-4555-8555-555555555555', 'trakt', 'me/watchlist', now());
DO $$
DECLARE
  acc constant text := 'sl_writesprivate0000000000';
  first_created timestamptz;
  first_authorization uuid;
  syncs text[];
BEGIN
  -- A new Connection for leo.
  PERFORM public.save_connection(acc, 'trakt', 'leo', 'enc-1', 'refresh-1',
    '2026-10-11T00:00:00Z', 'public', 'https://api.stremlist.test/oauth/trakt/callback');
  SELECT created_at, authorization_version INTO first_created, first_authorization FROM public.connections
  WHERE account_id = acc AND provider = 'trakt';

  UPDATE public.connections SET access_token = 'enc-refreshed', refresh_token = 'refresh-rotated'
  WHERE account_id = acc AND provider = 'trakt';
  ASSERT (SELECT authorization_version FROM public.connections
    WHERE account_id = acc AND provider = 'trakt') = first_authorization,
    'Token rotation preserves ownership of private caches';

  -- A refused Connection renewed by leo again keeps leo's history: same
  -- user, same `created_at`.
  UPDATE public.connections SET needs_renewal_since = now(),
    refresh_locked_until = '2030-01-01T00:00:00Z'
  WHERE account_id = acc AND provider = 'trakt';
  PERFORM public.save_connection(acc, 'trakt', 'leo', 'enc-2', NULL, NULL, NULL,
    'https://api.stremlist.test/oauth/trakt/callback');
  ASSERT (SELECT row(access_token, refresh_token, expires_at, scope, needs_renewal_since)
    FROM public.connections WHERE account_id = acc AND provider = 'trakt')
    IS NOT DISTINCT FROM row('enc-2'::text, NULL::text, NULL::timestamptz, NULL::text, NULL::timestamptz),
    'A new authorization replaces the tokens and the renewal mark';
  ASSERT (SELECT created_at FROM public.connections WHERE account_id = acc AND provider = 'trakt') = first_created;
  ASSERT (SELECT authorization_version FROM public.connections
    WHERE account_id = acc AND provider = 'trakt') <> first_authorization,
    'A new authorization invalidates old private data, including for the same user';
  ASSERT (SELECT refresh_locked_until FROM public.connections WHERE account_id = acc AND provider = 'trakt')
    = '2030-01-01T00:00:00Z', 'Saving leaves the refresh lease alone';

  -- Another Provider user: the history of leo no longer applies.
  PERFORM public.save_connection(acc, 'trakt', 'sam', 'enc-3', NULL, NULL, NULL,
    'https://api.stremlist.test/oauth/trakt/callback');
  ASSERT (SELECT provider_username FROM public.connections
    WHERE account_id = acc AND provider = 'trakt') = 'sam';

  -- A delete that fails half way keeps the Connection.
  CREATE FUNCTION pg_temp.refuse_delete() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN RAISE EXCEPTION 'status delete refused'; END; $f$;
  CREATE TRIGGER refuse_delete BEFORE DELETE ON public.list_sync_status
    FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_delete();
  BEGIN
    PERFORM public.delete_connection(acc, 'trakt',
      ARRAY['73333333-3333-4333-8333-333333333333']::uuid[], ARRAY['me/watchlist']);
    RAISE EXCEPTION 'Expected the status delete to fail';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'status delete refused' THEN RAISE; END IF;
  END;
  DROP TRIGGER refuse_delete ON public.list_sync_status;
  ASSERT EXISTS (SELECT 1 FROM public.connections WHERE account_id = acc AND provider = 'trakt'),
    'A failed delete keeps the Connection';

  BEGIN
    PERFORM public.delete_connection(acc, 'trakt',
      ARRAY['73333333-3333-4333-8333-333333333333']::uuid[], ARRAY[]::text[]);
    RAISE EXCEPTION 'Expected length rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'List IDs and Source list refs must have the same length' THEN RAISE; END IF;
  END;

  PERFORM public.delete_connection(acc, 'trakt',
    ARRAY['73333333-3333-4333-8333-333333333333', '75555555-5555-4555-8555-555555555555']::uuid[],
    ARRAY['me/watchlist', 'me/watchlist']);
  ASSERT NOT EXISTS (SELECT 1 FROM public.connections WHERE account_id = acc AND provider = 'trakt');
  SELECT array_agg(list_id || ':' || provider || ':' || source_ref ORDER BY list_id, provider) INTO syncs
  FROM public.list_sync_status;
  ASSERT syncs = ARRAY[
    '73333333-3333-4333-8333-333333333333:imdb:ur7000009',
    '74444444-4444-4444-8444-444444444444:trakt:users/leo/watchlist',
    '75555555-5555-4555-8555-555555555555:trakt:me/watchlist'
  ], format('Only the given statuses of this Account go, got %s', syncs);

  INSERT INTO public.plex_grant_revocations(sealed_token) VALUES ('first-device'), ('second-device');
  PERFORM public.save_connection(acc, 'plex', 'viewer', 'first-device', NULL, NULL, NULL, 'callback');
  ASSERT NOT EXISTS (SELECT 1 FROM public.plex_grant_revocations WHERE sealed_token = 'first-device');
  PERFORM public.save_connection(acc, 'plex', 'viewer', 'second-device', NULL, NULL, NULL, 'callback');
  ASSERT EXISTS (SELECT 1 FROM public.plex_grant_revocations WHERE sealed_token = 'first-device' AND retry_at <= now());
  PERFORM public.delete_connection(acc, 'plex', '{}', '{}');
  ASSERT EXISTS (SELECT 1 FROM public.plex_grant_revocations WHERE sealed_token = 'second-device' AND retry_at <= now());
  ASSERT (SELECT count(*) = 2 FROM public.claim_plex_revocations(acc));
  ASSERT (SELECT count(*) = 0 FROM public.claim_plex_revocations(acc));
  UPDATE public.plex_grant_revocations SET retry_at = clock_timestamp() WHERE sealed_token = 'first-device';
  ASSERT (SELECT sealed_token = 'first-device' FROM public.claim_plex_revocations(acc));
  BEGIN
    PERFORM public.save_connection(acc, 'plex', 'viewer', 'first-device', NULL, NULL, NULL, 'callback');
    RAISE EXCEPTION 'Installed a grant after it was claimed for sign-out';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM = 'Plex authorization expired';
  END;
  PERFORM public.record_list_refresh('73333333-3333-4333-8333-333333333333', 'plex', 'me/watchlist', 'private', NULL);
  PERFORM public.record_list_refresh('73333333-3333-4333-8333-333333333333', 'plex', 'me/watchlist', 'unavailable', NULL);
  ASSERT EXISTS (SELECT 1 FROM public.list_sync_status WHERE list_id = '73333333-3333-4333-8333-333333333333'
    AND provider = 'plex' AND access_denied_at IS NOT NULL AND failure_reason = 'unavailable');
  ASSERT NOT has_table_privilege('anon','public.plex_grant_revocations','SELECT');
  ASSERT NOT has_table_privilege('authenticated','public.plex_grant_revocations','SELECT');

  ASSERT NOT has_function_privilege('anon', 'public.save_connection(text,text,text,text,text,timestamptz,text,text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.save_connection(text,text,text,text,text,timestamptz,text,text)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.save_connection(text,text,text,text,text,timestamptz,text,text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.delete_connection(text,text,uuid[],text[])', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.delete_connection(text,text,uuid[],text[])', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.delete_connection(text,text,uuid[],text[])', 'EXECUTE');
END;
$$;

ROLLBACK;
