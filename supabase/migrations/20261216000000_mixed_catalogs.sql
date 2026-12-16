ALTER TABLE public.lists
  DROP CONSTRAINT user_watchlists_display_mode_check,
  ADD CONSTRAINT lists_display_mode_check
    CHECK (display_mode IN ('split', 'movie', 'series', 'mixed'));
