CREATE TABLE title_translations (
  language TEXT NOT NULL,
  imdb_id TEXT NOT NULL,
  title TEXT,
  description TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (language, imdb_id)
) WITHOUT ROWID;

CREATE TABLE title_posters (
  source TEXT NOT NULL CHECK (source IN ('tmdb', 'tvdb')),
  imdb_id TEXT NOT NULL,
  poster TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (source, imdb_id)
) WITHOUT ROWID;
