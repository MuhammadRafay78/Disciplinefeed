// Podcast transcripts end to end: a channel becomes a feed, episodes become articles, and the
// rest of the app treats them like any other article.
import { beforeEach, expect, test } from "vitest";
import { call, resetDb } from "./helpers.ts";
import {
  addYoutubeChannel,
  backfillTranscripts,
  insertEpisodes,
  listPodcasts,
  videoIdFromUrl,
} from "../../src/podcast.ts";
import type { YoutubeDeps } from "../../src/youtube.ts";

let db: D1Database;
beforeEach(async () => {
  db = await resetDb();
});

const CHANNEL_ID = "UCabcdefghijklmnopqrstuv";

function channelFeed(videoIds: string[], title = "Founders") {
  return `<?xml version="1.0"?>
    <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
      <title>${title}</title>
      ${videoIds
        .map(
          (id, i) => `<entry>
            <yt:videoId>${id}</yt:videoId>
            <title>#${400 + i} Episode ${id}</title>
            <published>2026-12-0${i + 1}T10:00:00+00:00</published>
            <media:group><media:description>Notes for ${id}.</media:description></media:group>
          </entry>`,
        )
        .join("")}
    </feed>`;
}

function playerPage(tracks: unknown[]) {
  return `<html><script>var ytInitialPlayerResponse = ${JSON.stringify({
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  })};</script></html>`;
}

const captionsJson = JSON.stringify({
  events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "he read every biography he could find" }] },
    { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: "and that is the whole lesson" }] },
  ],
});

function deps(overrides: Partial<YoutubeDeps> = {}): YoutubeDeps {
  return {
    fetchText: async (url) => {
      if (url.includes("/feeds/videos.xml")) return channelFeed(["v1", "v2"]);
      if (url.includes("/watch")) return playerPage([{ baseUrl: "https://yt.test/c", languageCode: "en", kind: "asr" }]);
      if (url.includes("yt.test")) return captionsJson;
      if (url.includes("youtube.com/@")) return `{"channelId":"${CHANNEL_ID}"}`;
      throw new Error(`unexpected fetch: ${url}`);
    },
    fetchJson: async () => {
      throw new Error("no api key expected");
    },
    ...overrides,
  };
}

test("videoIdFromUrl reads the id from both YouTube URL forms", () => {
  expect(videoIdFromUrl("https://www.youtube.com/watch?v=abc123")).toBe("abc123");
  expect(videoIdFromUrl("https://youtu.be/abc123")).toBe("abc123");
  expect(videoIdFromUrl("https://example.com/x")).toBeNull();
});

test("adding a channel without an API key imports what the public feed carries", async () => {
  const result = await addYoutubeChannel(db, "https://www.youtube.com/@FoundersPodcast", deps());
  expect(result.title).toBe("Founders");
  expect(result.episodes).toBe(2);
  expect(result.wholeCatalogue).toBe(false);

  const feed = await db.prepare("SELECT kind, external_id, url FROM feeds WHERE id = ?").bind(result.feedId).first<any>();
  expect(feed.kind).toBe("youtube");
  expect(feed.external_id).toBe(CHANNEL_ID);
  // The feed url is the channel's Atom feed, so the ordinary refresh picks up new episodes.
  expect(feed.url).toContain("/feeds/videos.xml");

  const episodes = await db.prepare("SELECT title, url, transcript_status FROM articles ORDER BY id").all<any>();
  expect(episodes.results.map((e: any) => e.transcript_status)).toEqual(["pending", "pending"]);
  expect(episodes.results[0].url).toBe("https://www.youtube.com/watch?v=v1");
});

test("adding a channel with an API key imports the whole back catalogue", async () => {
  const result = await addYoutubeChannel(
    db,
    "@FoundersPodcast",
    deps({
      fetchJson: async (url) => {
        expect(url).toContain(`playlistId=UU${CHANNEL_ID.slice(2)}`);
        return {
          items: Array.from({ length: 120 }, (_, i) => ({
            contentDetails: { videoId: `old${i}`, videoPublishedAt: "2024-01-01T00:00:00Z" },
            snippet: { title: `#${i} Back catalogue`, description: "old episode" },
          })),
        };
      },
    }),
    "API-KEY",
  );
  expect(result.wholeCatalogue).toBe(true);
  expect(result.episodes).toBe(120);
});

test("a broken API key doesn't stop the channel being added", async () => {
  const result = await addYoutubeChannel(
    db,
    "@FoundersPodcast",
    deps({
      fetchJson: async () => {
        throw new Error("HTTP 403 quota exceeded");
      },
    }),
    "BAD-KEY",
  );
  // Falls back to the public feed rather than failing outright.
  expect(result.episodes).toBe(2);
  expect(result.wholeCatalogue).toBe(false);
});

test("the same channel can't be added twice", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  await expect(addYoutubeChannel(db, `https://www.youtube.com/channel/${CHANNEL_ID}`, deps())).rejects.toThrow(
    /already in your list/,
  );
});

test("a URL that isn't a YouTube channel is refused", async () => {
  await expect(addYoutubeChannel(db, "https://example.com/feed", deps())).rejects.toThrow(/doesn't look like/);
});

test("importing the same episodes again adds nothing", async () => {
  const { feedId } = await addYoutubeChannel(db, "@FoundersPodcast", deps());
  const again = await insertEpisodes(db, feedId, [
    { videoId: "v1", title: "#400 Episode v1" },
    { videoId: "v3", title: "#402 Episode v3" },
  ]);
  expect(again).toBe(1);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM articles").first<{ n: number }>();
  expect(count!.n).toBe(3);
});

test("the backfill turns captions into a readable transcript", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  const result = await backfillTranscripts(db, deps());
  expect(result).toEqual({ attempted: 2, stored: 2, unavailable: 0 });

  const episode = await db.prepare("SELECT content_html, content_text, transcript_status FROM articles WHERE id = 1").first<any>();
  expect(episode.transcript_status).toBe("ok");
  expect(episode.content_html).toContain('<p data-t="0">he read every biography he could find</p>');
  // A pause in the audio became a paragraph break, and the new paragraph carries where it starts,
  // so the reader can link back to that moment.
  expect(episode.content_html).toContain('<p data-t="6">and that is the whole lesson</p>');
  expect(episode.content_text).toContain("he read every biography");
});

test("an episode with no captions is marked, not retried forever", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  const result = await backfillTranscripts(db, deps({ fetchText: async (url) =>
    url.includes("/feeds/videos.xml") ? channelFeed(["v1", "v2"]) : playerPage([]) }));
  expect(result.stored).toBe(0);
  expect(result.unavailable).toBe(2);

  const statuses = await db.prepare("SELECT DISTINCT transcript_status FROM articles").all<any>();
  expect(statuses.results.map((r: any) => r.transcript_status)).toEqual(["none"]);

  // Nothing is pending any more, so the next run does no work.
  expect(await backfillTranscripts(db, deps())).toEqual({ attempted: 0, stored: 0, unavailable: 0 });
});

test("a caption request refused by YouTube is recorded as blocked, not as a missing transcript", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  await backfillTranscripts(
    db,
    deps({
      fetchText: async (url) => {
        if (url.includes("/feeds/videos.xml")) return channelFeed(["v1", "v2"]);
        if (url.includes("/watch")) return playerPage([{ baseUrl: "https://yt.test/c", languageCode: "en" }]);
        return ""; // What a datacenter-IP block looks like: a 200 with nothing in it.
      },
    }),
  );
  const statuses = await db.prepare("SELECT DISTINCT transcript_status FROM articles").all<any>();
  expect(statuses.results.map((r: any) => r.transcript_status)).toEqual(["blocked"]);
});

test("the backfill takes the newest episodes first and respects its batch size", async () => {
  const { feedId } = await addYoutubeChannel(db, "@FoundersPodcast", deps());
  await insertEpisodes(db, feedId, [
    { videoId: "newest", title: "Newest", publishedAt: "2027-01-01T00:00:00Z" },
    { videoId: "oldest", title: "Oldest", publishedAt: "2020-01-01T00:00:00Z" },
  ]);
  await backfillTranscripts(db, deps(), 1);
  const done = await db.prepare("SELECT title FROM articles WHERE transcript_status = 'ok'").all<any>();
  expect(done.results.map((r: any) => r.title)).toEqual(["Newest"]);
});

test("an episode behaves like any other article: readable, quotable, searchable", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  await backfillTranscripts(db, deps());

  // The reader opens it, marks it read and counts it toward the streak.
  const opened = await call("/api/articles/1?day=2026-12-13");
  expect(opened.status).toBe(200);
  expect(opened.json.content_html).toContain("he read every biography");
  expect(opened.json.first_read_today).toBe(true);

  // A line from it can go into a script.
  const snippet = await call("/api/highlights", {
    method: "POST",
    body: { text: "he read every biography he could find", articleId: 1, articleTitle: opened.json.title },
  });
  expect(snippet.status).toBe(201);

  // And it is findable by its transcript text, not just its title.
  const found = await call("/api/articles?q=biography");
  expect(found.json.articles.map((a: any) => a.id)).toContain(1);

  // It also feeds the taste profile, so podcast listening shapes suggestions too.
  const taste = await call("/api/taste");
  expect(taste.json.counts.engaged).toBeGreaterThan(0);
});

test("GET /api/podcasts summarises transcript progress", async () => {
  await addYoutubeChannel(db, "@FoundersPodcast", deps());
  let listed = await listPodcasts(db);
  expect(listed[0]).toMatchObject({ title: "Founders", episodes: 2, withTranscript: 0, pending: 2 });

  await backfillTranscripts(db, deps());
  listed = await listPodcasts(db);
  expect(listed[0]).toMatchObject({ episodes: 2, withTranscript: 2, pending: 0, unavailable: 0 });

  const res = await call("/api/podcasts");
  expect(res.status).toBe(200);
  expect(res.json.podcasts[0].title).toBe("Founders");
  // No key is configured in tests, and the UI needs to know to offer the shallow path.
  expect(res.json.hasApiKey).toBe(false);
});

test("POST /api/podcasts rejects an empty body", async () => {
  expect((await call("/api/podcasts", { method: "POST", body: {} })).status).toBe(400);
});

test("syncing the back catalogue without an API key says so plainly", async () => {
  const { feedId } = await addYoutubeChannel(db, "@FoundersPodcast", deps());
  const res = await call(`/api/podcasts/${feedId}/sync`, { method: "POST" });
  expect(res.status).toBe(422);
  expect(res.json.error).toContain("API key");
});
