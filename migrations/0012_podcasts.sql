-- A subscription that isn't a normal RSS feed. 'youtube' means a channel read as episode
-- transcripts; 'rss' is everything that came before.
ALTER TABLE feeds ADD COLUMN kind TEXT NOT NULL DEFAULT 'rss';
-- The YouTube channel id, so new episodes can be looked up without re-resolving the URL.
ALTER TABLE feeds ADD COLUMN external_id TEXT;

-- Whether an episode's transcript has been fetched. NULL on ordinary articles.
-- 'pending' = waiting for the backfill, 'ok' = transcript stored, 'none' = the video has no
-- captions, 'blocked' = YouTube refused the caption request, 'error' = anything else.
ALTER TABLE articles ADD COLUMN transcript_status TEXT;
CREATE INDEX IF NOT EXISTS idx_articles_needs_transcript ON articles(id) WHERE transcript_status = 'pending';
