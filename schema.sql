CREATE TABLE IF NOT EXISTS feeds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  site_url TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_fetched_at TEXT,
  last_status TEXT,
  etag TEXT,
  last_modified TEXT,
  -- 'rss', or 'youtube' for a channel read as episode transcripts (see src/podcast.ts).
  kind TEXT NOT NULL DEFAULT 'rss',
  -- The YouTube channel id, for looking up new episodes.
  external_id TEXT
);

CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  guid TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  author TEXT,
  published_at TEXT,
  summary TEXT,
  content_html TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_saved INTEGER NOT NULL DEFAULT 0,
  progress REAL NOT NULL DEFAULT 0,
  progress_updated_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Publish date clamped to fetch time (see sortKeyFor); what article lists are ordered by.
  sort_at TEXT,
  -- Plain text of content_html, for search ('' when there is no body).
  content_text TEXT,
  -- Full article fetched from the original page, for feeds that only publish an excerpt. Separate
  -- from content_html so the feed's own version is never overwritten (see src/fulltext.ts).
  full_html TEXT,
  full_text TEXT,
  -- NULL = never attempted, 'ok' = extracted, 'thin' = no better than the feed's copy,
  -- 'error' = fetch or extraction failed (not retried).
  full_status TEXT,
  full_fetched_at TEXT,
  -- For episode transcripts: NULL on ordinary articles, else 'pending', 'ok', 'none',
  -- 'blocked' or 'error'.
  transcript_status TEXT,
  UNIQUE(feed_id, guid)
);

CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_feed ON articles(feed_id);
CREATE INDEX IF NOT EXISTS idx_articles_sort ON articles(sort_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_articles_feed_sort ON articles(feed_id, sort_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_articles_needs_text ON articles(id) WHERE content_text IS NULL;
CREATE INDEX IF NOT EXISTS idx_articles_needs_full ON articles(id) WHERE full_status IS NULL;
CREATE INDEX IF NOT EXISTS idx_articles_needs_transcript ON articles(id) WHERE transcript_status = 'pending';

-- Snippets the user selects from articles, plus freeform notes, for drafting scripts.
-- No FK to articles: notes should survive even if the source feed/article is later removed.
CREATE TABLE IF NOT EXISTS highlights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  article_id INTEGER,
  article_title TEXT,
  article_url TEXT,
  feed_title TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Manual order within its script (ascending); new snippets go to the end.
  position INTEGER,
  -- The saved script this snippet belongs to (see scripts).
  script_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_highlights_script ON highlights(script_id, position);

-- Saved scripts, each an ordered list of highlights. New snippets go to the most recently selected one.
CREATE TABLE IF NOT EXISTS scripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  selected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Keywords the user wants "badass" articles surfaced for, across all subscriptions.
CREATE TABLE IF NOT EXISTS topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per article per (local) day it was opened; drives the reading streak.
CREATE TABLE IF NOT EXISTS reading_log (
  day TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  PRIMARY KEY (day, article_id)
);

-- Authors you don't read yet, found from the taste profile (see src/suggest.ts), plus their
-- best-matching articles.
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

-- Ranked full-text search over titles, authors and article bodies.
--
-- A regular FTS5 table rather than an external-content one, because what gets indexed is a
-- computed value: the page's full text where there is one, otherwise the feed's copy (which is
-- also where an episode transcript lives). An external-content table reads a column directly and
-- can't express that choice.
--
-- porter stemming means a search for "compounds" finds "compounding"; unicode61 folds accents.
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title,
  author,
  body,
  tokenize = 'porter unicode61'
);

-- Triggers keep the index in step wherever an article is written from — a feed refresh, an
-- episode import, a transcript, a full-text fetch — so no write path has to remember it exists.
-- Reading an article updates is_read and progress, which aren't listed here, so ordinary reading
-- never touches the index.
CREATE TRIGGER IF NOT EXISTS articles_fts_insert AFTER INSERT ON articles BEGIN
  INSERT INTO articles_fts(rowid, title, author, body)
  VALUES (new.id, new.title, COALESCE(new.author, ''), COALESCE(new.full_text, new.content_text, ''));
END;

CREATE TRIGGER IF NOT EXISTS articles_fts_delete AFTER DELETE ON articles BEGIN
  DELETE FROM articles_fts WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS articles_fts_update
AFTER UPDATE OF title, author, content_text, full_text ON articles BEGIN
  DELETE FROM articles_fts WHERE rowid = new.id;
  INSERT INTO articles_fts(rowid, title, author, body)
  VALUES (new.id, new.title, COALESCE(new.author, ''), COALESCE(new.full_text, new.content_text, ''));
END;
