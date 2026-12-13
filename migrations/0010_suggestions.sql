-- Authors you don't read yet, found from the taste profile, plus their best-matching articles.
CREATE TABLE IF NOT EXISTS suggested_authors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  feed_url TEXT NOT NULL UNIQUE,
  site_url TEXT,
  description TEXT,
  -- 'recommendation' (a publication you read recommends them) or 'category' (directory browse).
  origin TEXT NOT NULL DEFAULT 'category',
  -- Which of your subscriptions recommended them, for "because you read X".
  recommended_by TEXT,
  score REAL NOT NULL DEFAULT 0,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Set when you say "not interested"; the row stays so they're never suggested again.
  dismissed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_suggested_authors_score ON suggested_authors(score DESC);

CREATE TABLE IF NOT EXISTS suggested_articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL REFERENCES suggested_authors(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  published_at TEXT,
  summary TEXT,
  score REAL NOT NULL DEFAULT 0,
  -- The profile terms this article matched, comma-separated, so the UI can say why.
  matched_terms TEXT,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  dismissed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_suggested_articles_author ON suggested_articles(author_id);
CREATE INDEX IF NOT EXISTS idx_suggested_articles_score ON suggested_articles(score DESC);

-- One row per discovery run, so the app can say when it last looked and what happened.
CREATE TABLE IF NOT EXISTS suggestion_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at TEXT NOT NULL DEFAULT (datetime('now')),
  ok INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  authors_found INTEGER NOT NULL DEFAULT 0,
  recommendations_found INTEGER NOT NULL DEFAULT 0
);
