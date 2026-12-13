-- Full article text fetched from the original page, for feeds that only publish an excerpt.
-- Kept in its own columns so the feed's own version is never overwritten and a bad extraction
-- can be cleared without losing anything.
ALTER TABLE articles ADD COLUMN full_html TEXT;
ALTER TABLE articles ADD COLUMN full_text TEXT;
-- NULL = never attempted. 'ok' = extracted. 'thin' = fetched but no better than the feed's copy.
-- 'error' = the fetch or extraction failed; not retried, so one bad page can't be fetched forever.
ALTER TABLE articles ADD COLUMN full_status TEXT;
ALTER TABLE articles ADD COLUMN full_fetched_at TEXT;

-- Finds the articles still worth fetching: short body, never attempted.
CREATE INDEX IF NOT EXISTS idx_articles_needs_full ON articles(id) WHERE full_status IS NULL;
