-- Bingers can be a Destination of Watch tracking, like Trakt, Simkl and
-- MDBList.
ALTER TABLE public.watch_destinations
  DROP CONSTRAINT watch_destinations_provider_check,
  ADD CONSTRAINT watch_destinations_provider_check
    CHECK (provider IN ('trakt', 'simkl', 'mdblist', 'bingers'));
