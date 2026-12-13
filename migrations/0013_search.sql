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

-- Index everything already stored. The guard makes a second run of this file do nothing, rather
-- than index every article twice.
INSERT INTO articles_fts(rowid, title, author, body)
SELECT id, title, COALESCE(author, ''), COALESCE(full_text, content_text, '')
FROM articles
WHERE NOT EXISTS (SELECT 1 FROM articles_fts);
