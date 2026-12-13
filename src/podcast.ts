// A YouTube channel read as a feed of episode transcripts.
//
// Episodes are stored as ordinary articles under an ordinary feed row, marked kind='youtube'.
// That's the whole trick: everything the app already does to an article then works on an episode
// for free — the reader with its progress and Continue Reading, selecting a line into My List,
// search, offline reading, the taste profile, and the teleprompter. A transcript is just a long
// article that happens to have come from audio.
//
// The feed's url is the channel's public Atom feed, so the ordinary 30-minute refresh picks up new
// episodes with no special case. Transcripts are filled in afterwards by a backfill, because each
// one costs two more requests and they are the part most likely to fail.

import { htmlToText } from "./parse";
import {
  channelFeedUrl,
  fetchTranscript,
  listAllUploads,
  parseChannelRef,
  resolveChannelId,
  TranscriptUnavailable,
  videosFromChannelFeed,
  watchUrl,
  type YoutubeDeps,
  type YoutubeVideo,
} from "./youtube";

// Each transcript costs two requests, so a scheduled run takes a small bite and the backlog clears
// over a few hours rather than risking the invocation's subrequest budget.
export const TRANSCRIPTS_PER_SCHEDULED_RUN = 8;
// A manual "fetch transcripts now" does more, since someone is waiting and it's a single request.
export const TRANSCRIPTS_PER_MANUAL_RUN = 20;

const FETCH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

export const liveYoutubeDeps: YoutubeDeps = {
  async fetchText(url) {
    const res = await fetch(url, { headers: FETCH_HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
  async fetchJson(url) {
    const res = await fetch(url, { headers: { ...FETCH_HEADERS, Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
};

export function videoIdFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1) || null;
    return parsed.searchParams.get("v");
  } catch {
    return null;
  }
}

// The episode body before its transcript arrives: YouTube's own description, so the entry is worth
// opening immediately rather than being blank until the backfill reaches it.
function descriptionHtml(video: YoutubeVideo): string {
  const description = (video.description ?? "").trim();
  if (!description) return "";
  const paragraphs = description
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br />")}</p>`);
  return paragraphs.join("\n");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export interface AddChannelResult {
  feedId: number;
  title: string;
  episodes: number;
  wholeCatalogue: boolean;
}

export async function addYoutubeChannel(
  db: D1Database,
  input: string,
  deps: YoutubeDeps = liveYoutubeDeps,
  apiKey?: string,
): Promise<AddChannelResult> {
  const ref = parseChannelRef(input);
  if (!ref) throw new Error("That doesn't look like a YouTube channel URL or @handle");

  const channelId = await resolveChannelId(deps, ref, apiKey);
  const feedUrl = channelFeedUrl(channelId);

  const existing = await db.prepare("SELECT id FROM feeds WHERE url = ? OR external_id = ?")
    .bind(feedUrl, channelId)
    .first<{ id: number }>();
  if (existing) throw new Error("This channel is already in your list");

  // The Atom feed names the channel and is the no-key source of episodes.
  const feedXml = await deps.fetchText(feedUrl);
  const fromFeed = videosFromChannelFeed(feedXml);
  const title = fromFeed.title ?? ref.handle ?? "YouTube channel";

  // With a key, take the whole back catalogue; without one, the 15 the feed carries.
  let videos = fromFeed.videos;
  let wholeCatalogue = false;
  if (apiKey) {
    try {
      const all = await listAllUploads(deps, channelId, apiKey);
      if (all.length > 0) {
        videos = all;
        wholeCatalogue = true;
      }
    } catch {
      // A bad or over-quota key shouldn't stop the channel being added at all.
    }
  }

  const inserted = await db
    .prepare(
      `INSERT INTO feeds (url, title, site_url, kind, external_id, last_fetched_at, last_status)
       VALUES (?, ?, ?, 'youtube', ?, datetime('now'), 'ok')
       RETURNING id`,
    )
    .bind(feedUrl, title, `https://www.youtube.com/channel/${channelId}`, channelId)
    .first<{ id: number }>();

  const episodes = await insertEpisodes(db, inserted!.id, videos);
  return { feedId: inserted!.id, title, episodes, wholeCatalogue };
}

// Episodes are keyed by the same guid YouTube's Atom feed uses, so an episode imported here and the
// same one arriving later through the ordinary refresh are one row, not two.
export async function insertEpisodes(db: D1Database, feedId: number, videos: YoutubeVideo[]): Promise<number> {
  if (videos.length === 0) return 0;
  let added = 0;
  // One statement per episode, in batches, so a whole back catalogue doesn't go out as one query.
  for (let i = 0; i < videos.length; i += 25) {
    const batch = videos.slice(i, i + 25);
    const results = await db.batch(
      batch.map((video) => {
        const html = descriptionHtml(video);
        return db
          .prepare(
            `INSERT INTO articles
               (feed_id, guid, title, url, author, published_at, summary, content_html, content_text, sort_at, transcript_status)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending')
             ON CONFLICT(feed_id, guid) DO NOTHING`,
          )
          .bind(
            feedId,
            `yt:video:${video.videoId}`,
            video.title,
            watchUrl(video.videoId),
            video.publishedAt ?? null,
            video.description ? video.description.slice(0, 500) : null,
            html || null,
            html ? htmlToText(html) : "",
            video.publishedAt ?? new Date().toISOString(),
          );
      }),
    );
    added += results.reduce((count, r) => count + (r.meta.changes > 0 ? 1 : 0), 0);
  }
  return added;
}

export interface TranscriptBackfillResult {
  attempted: number;
  stored: number;
  unavailable: number;
}

// Fills in transcripts for episodes still waiting for one. Newest first, because that's what you're
// most likely to want to read.
export async function backfillTranscripts(
  db: D1Database,
  deps: YoutubeDeps = liveYoutubeDeps,
  limit = TRANSCRIPTS_PER_SCHEDULED_RUN,
): Promise<TranscriptBackfillResult> {
  const { results } = await db
    .prepare(
      `SELECT id, url FROM articles
       WHERE transcript_status = 'pending'
       ORDER BY sort_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: number; url: string }>();

  let stored = 0;
  let unavailable = 0;
  for (const row of results) {
    const videoId = videoIdFromUrl(row.url);
    if (!videoId) {
      await setTranscriptStatus(db, row.id, "error");
      unavailable++;
      continue;
    }
    try {
      const transcript = await fetchTranscript(deps, videoId);
      await db
        .prepare(
          `UPDATE articles
             SET content_html = ?, content_text = ?, transcript_status = 'ok'
           WHERE id = ?`,
        )
        .bind(transcript.html, transcript.text, row.id)
        .run();
      stored++;
    } catch (err) {
      // Each outcome is recorded so an episode is never retried forever, and so the UI can say
      // whether a transcript is missing because the video has none or because YouTube said no.
      const status =
        err instanceof TranscriptUnavailable
          ? err.reason === "no-captions"
            ? "none"
            : err.reason === "blocked"
              ? "blocked"
              : "error"
          : "error";
      await setTranscriptStatus(db, row.id, status);
      unavailable++;
    }
  }
  return { attempted: results.length, stored, unavailable };
}

function setTranscriptStatus(db: D1Database, articleId: number, status: string) {
  return db.prepare("UPDATE articles SET transcript_status = ? WHERE id = ?").bind(status, articleId).run();
}

export interface PodcastSummary {
  feedId: number;
  title: string;
  siteUrl: string | null;
  episodes: number;
  withTranscript: number;
  pending: number;
  unavailable: number;
}

export async function listPodcasts(db: D1Database): Promise<PodcastSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT f.id AS feedId, f.title, f.site_url AS siteUrl,
         COUNT(a.id) AS episodes,
         SUM(CASE WHEN a.transcript_status = 'ok' THEN 1 ELSE 0 END) AS withTranscript,
         SUM(CASE WHEN a.transcript_status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN a.transcript_status IN ('none','blocked','error') THEN 1 ELSE 0 END) AS unavailable
       FROM feeds f
       LEFT JOIN articles a ON a.feed_id = f.id
       WHERE f.kind = 'youtube'
       GROUP BY f.id
       ORDER BY f.added_at DESC`,
    )
    .all<PodcastSummary>();
  return results;
}

// Re-checks the channel for episodes the Atom feed doesn't reach. Only useful with an API key;
// without one the ordinary refresh already covers everything available.
export async function syncBackCatalogue(
  db: D1Database,
  feedId: number,
  deps: YoutubeDeps = liveYoutubeDeps,
  apiKey?: string,
): Promise<number> {
  const feed = await db
    .prepare("SELECT external_id FROM feeds WHERE id = ? AND kind = 'youtube'")
    .bind(feedId)
    .first<{ external_id: string | null }>();
  if (!feed?.external_id) throw new Error("Not a YouTube channel");
  if (!apiKey) throw new Error("Importing the full back catalogue needs a YouTube API key");
  const videos = await listAllUploads(deps, feed.external_id, apiKey);
  return insertEpisodes(db, feedId, videos);
}
