-- The Letterboxd rate experiments of October and November 2026 were created by
-- hand in production and never belonged to a migration. They hold only
-- experiment data (about 169 MB) and nothing reads them. Local and CI databases
-- never had them, so every statement is IF EXISTS.

DROP FUNCTION IF EXISTS public.letterboxd_lab_rpc(text, text, jsonb);
DROP FUNCTION IF EXISTS public.letterboxd_live_rpc(text, text, jsonb);
DROP FUNCTION IF EXISTS public.letterboxd_rps_rpc(text, text, jsonb);
DROP FUNCTION IF EXISTS public.letterboxd_rps40_rpc(text, text, jsonb);

DROP SCHEMA IF EXISTS letterboxd_lab_20261026 CASCADE;
DROP SCHEMA IF EXISTS letterboxd_live_20261102 CASCADE;
DROP SCHEMA IF EXISTS letterboxd_rps_20261108 CASCADE;
DROP SCHEMA IF EXISTS letterboxd_rps40_20261108 CASCADE;
