alter table public.title_translations
  add column if not exists poster_path text;
