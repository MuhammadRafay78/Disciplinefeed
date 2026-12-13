import { expect, test } from "vitest";
import {
  buildTranscript,
  captionTracksFrom,
  extractJsonObject,
  paragraphsFrom,
  parseCaptions,
  pickCaptionTrack,
} from "../../src/transcript.ts";
import { sanitizeHtml } from "../../src/parse.ts";
import {
  channelIdFromPage,
  fetchTranscript,
  listAllUploads,
  parseChannelRef,
  TranscriptUnavailable,
  videosFromChannelFeed,
  type YoutubeDeps,
} from "../../src/youtube.ts";

const CHANNEL_ID = "UCabcdefghijklmnopqrstuv";

function playerPage(captionTracks: unknown): string {
  // Shaped like the real watch page: the player response sits in a <script> among other JSON.
  return `<!doctype html><html><head><script nonce="x">var meta = {"other":{"nested":"}"}};
    var ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: { title: "Episode" },
      captions: { playerCaptionsTracklistRenderer: { captionTracks } },
    })};var after = 1;</script></head><body></body></html>`;
}

function deps(overrides: Partial<YoutubeDeps> = {}): YoutubeDeps {
  return {
    fetchText: async () => {
      throw new Error("not stubbed");
    },
    fetchJson: async () => {
      throw new Error("not stubbed");
    },
    ...overrides,
  };
}

test("extractJsonObject stops at the matching brace, not at one inside a string", () => {
  const source = 'var x = {"a":"}}}","b":{"c":1}}; var y = 2;';
  expect(extractJsonObject(source, "var x =")).toBe('{"a":"}}}","b":{"c":1}}');
});

test("extractJsonObject handles escaped quotes in strings", () => {
  const source = 'data = {"quote":"he said \\"hi\\" }","n":1} rest';
  expect(JSON.parse(extractJsonObject(source, "data =")!)).toEqual({ quote: 'he said "hi" }', n: 1 });
});

test("extractJsonObject returns null when the marker or object is missing", () => {
  expect(extractJsonObject("nothing here", "marker =")).toBeNull();
  expect(extractJsonObject("marker = {unclosed", "marker =")).toBeNull();
});

test("captionTracksFrom reads the tracks out of a watch page", () => {
  const tracks = captionTracksFrom(
    playerPage([
      { baseUrl: "https://yt.test/en-asr", languageCode: "en", kind: "asr", name: { simpleText: "English (auto)" } },
      { baseUrl: "https://yt.test/en", languageCode: "en", name: { simpleText: "English" } },
    ]),
  );
  expect(tracks).toHaveLength(2);
  expect(tracks[0].isAutomatic).toBe(true);
  expect(tracks[1].isAutomatic).toBe(false);
  expect(tracks[1].name).toBe("English");
});

test("captionTracksFrom returns nothing for a page with no captions", () => {
  expect(captionTracksFrom("<html>consent page</html>")).toEqual([]);
  expect(captionTracksFrom(playerPage(undefined))).toEqual([]);
});

test("pickCaptionTrack prefers a real transcript over auto-generated, and English over other languages", () => {
  const tracks = [
    { baseUrl: "a", languageCode: "es", isAutomatic: false },
    { baseUrl: "b", languageCode: "en", isAutomatic: true },
    { baseUrl: "c", languageCode: "en", isAutomatic: false },
  ];
  expect(pickCaptionTrack(tracks)?.baseUrl).toBe("c");
  // With only auto English, take it.
  expect(pickCaptionTrack([tracks[0], tracks[1]])?.baseUrl).toBe("b");
  // With no English at all, fall back rather than returning nothing.
  expect(pickCaptionTrack([tracks[0]])?.baseUrl).toBe("a");
  expect(pickCaptionTrack([])).toBeNull();
});

test("parseCaptions reads the legacy XML format and unescapes doubly-encoded text", () => {
  const segments = parseCaptions(
    `<?xml version="1.0"?><transcript>
      <text start="0.5" dur="1.2">it&amp;#39;s not about motivation</text>
      <text start="2.0" dur="1.0">it&amp;#39;s about showing up</text>
    </transcript>`,
  );
  expect(segments).toHaveLength(2);
  expect(segments[0].text).toBe("it's not about motivation");
  expect(segments[0].start).toBe(0.5);
});

test("parseCaptions reads the json3 format", () => {
  const segments = parseCaptions(
    JSON.stringify({
      events: [
        { tStartMs: 500, dDurationMs: 1200, segs: [{ utf8: "he read " }, { utf8: "every biography" }] },
        { tStartMs: 1700, dDurationMs: 900, segs: [{ utf8: "he could find" }] },
        { tStartMs: 2600, segs: [{ utf8: "\n" }] },
      ],
    }),
  );
  expect(segments.map((s) => s.text)).toEqual(["he read every biography", "he could find"]);
});

test("parseCaptions returns nothing for a body that isn't captions at all", () => {
  expect(parseCaptions("")).toEqual([]);
  expect(parseCaptions("<html>sign in to confirm</html>")).toEqual([]);
  expect(parseCaptions("{not json")).toEqual([]);
});

test("paragraphsFrom breaks on a pause in the audio", () => {
  const paragraphs = paragraphsFrom([
    { start: 0, duration: 1, text: "he started with nothing" },
    { start: 1, duration: 1, text: "and built it anyway" },
    // A four-second silence: a new thought.
    { start: 6, duration: 1, text: "the second lesson" },
    { start: 7, duration: 1, text: "is about focus" },
  ]);
  expect(paragraphs).toEqual([
    { text: "he started with nothing and built it anyway", start: 0 },
    { text: "the second lesson is about focus", start: 6 },
  ]);
});

test("paragraphsFrom drops the repeated overlap auto-captions produce", () => {
  const paragraphs = paragraphsFrom([
    { start: 0, duration: 1, text: "the thing about discipline" },
    { start: 1, duration: 1, text: "about discipline is that it compounds" },
  ]);
  expect(paragraphs).toEqual([{ text: "the thing about discipline is that it compounds", start: 0 }]);
});

test("paragraphsFrom splits a long unbroken stretch so it stays readable", () => {
  const segments = Array.from({ length: 80 }, (_, i) => ({
    start: i,
    duration: 1,
    text: `word${i} and then`,
  }));
  const paragraphs = paragraphsFrom(segments);
  expect(paragraphs.length).toBeGreaterThan(1);
  for (const paragraph of paragraphs) {
    expect(paragraph.text.split(" ").length).toBeLessThan(140);
  }
  // Each one points at where it actually starts, in order.
  const starts = paragraphs.map((p) => p.start);
  expect(starts[0]).toBe(0);
  expect([...starts].sort((a, b) => a - b)).toEqual(starts);
});

test("a paragraph's start is whole seconds, from the first caption kept", () => {
  const paragraphs = paragraphsFrom([
    { start: 12.84, duration: 1, text: "halfway through a second" },
    { start: 20, duration: 1, text: "after a long pause" },
  ]);
  expect(paragraphs.map((p) => p.start)).toEqual([12, 20]);
});

test("paragraphsFrom handles an empty transcript", () => {
  expect(paragraphsFrom([])).toEqual([]);
});

test("buildTranscript produces escaped paragraphs and flags auto-generated captions", () => {
  const transcript = buildTranscript(
    [
      { start: 0, duration: 1, text: "Ford said <this> & that" },
      { start: 5, duration: 1, text: "a second thought" },
    ],
    { automatic: true },
  );
  expect(transcript).not.toBeNull();
  expect(transcript!.html).toContain("&lt;this&gt; &amp; that");
  expect(transcript!.html).toContain("transcript-note");
  expect(transcript!.html).not.toContain("<this>");
  expect(transcript!.text).toBe("Ford said <this> & that\n\na second thought");
  expect(transcript!.wordCount).toBe(8);
});

test("buildTranscript omits the auto-caption note for a real transcript", () => {
  const transcript = buildTranscript([{ start: 0, duration: 1, text: "written by a person" }], { automatic: false });
  expect(transcript!.html).not.toContain("transcript-note");
});

test("buildTranscript returns null rather than an empty article", () => {
  expect(buildTranscript([], { automatic: false })).toBeNull();
});

test("parseChannelRef accepts the forms someone would actually paste", () => {
  expect(parseChannelRef("https://www.youtube.com/@FoundersPodcast")).toEqual({ handle: "@FoundersPodcast" });
  expect(parseChannelRef("@FoundersPodcast")).toEqual({ handle: "@FoundersPodcast" });
  expect(parseChannelRef(`https://www.youtube.com/channel/${CHANNEL_ID}`)).toEqual({ channelId: CHANNEL_ID });
  expect(parseChannelRef(CHANNEL_ID)).toEqual({ channelId: CHANNEL_ID });
  expect(parseChannelRef(`youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`)).toEqual({ channelId: CHANNEL_ID });
  expect(parseChannelRef("https://www.youtube.com/c/SomeName")).toEqual({ path: "c/SomeName" });
});

test("parseChannelRef rejects anything that isn't a YouTube channel", () => {
  expect(parseChannelRef("https://example.com/@someone")).toBeNull();
  expect(parseChannelRef("")).toBeNull();
  expect(parseChannelRef("not a url")).toBeNull();
});

test("channelIdFromPage finds the id however the page spells it", () => {
  expect(channelIdFromPage(`{"channelId":"${CHANNEL_ID}"}`)).toBe(CHANNEL_ID);
  expect(channelIdFromPage(`<link href="https://www.youtube.com/channel/${CHANNEL_ID}">`)).toBe(CHANNEL_ID);
  expect(channelIdFromPage("<html>no id here</html>")).toBeNull();
});

test("videosFromChannelFeed reads the channel's Atom feed", () => {
  const xml = `<?xml version="1.0"?>
    <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
      <title>Founders</title>
      <entry>
        <yt:videoId>vid123</yt:videoId>
        <title>#400 Edwin Land</title>
        <published>2026-12-01T10:00:00+00:00</published>
        <media:group><media:description>On Polaroid and obsession.</media:description></media:group>
      </entry>
      <entry>
        <yt:videoId>vid124</yt:videoId>
        <title>#401 James Dyson</title>
        <published>2026-12-08T10:00:00+00:00</published>
      </entry>
    </feed>`;
  const { title, videos } = videosFromChannelFeed(xml);
  expect(title).toBe("Founders");
  expect(videos.map((v) => v.videoId)).toEqual(["vid123", "vid124"]);
  expect(videos[0].title).toBe("#400 Edwin Land");
  expect(videos[0].publishedAt).toBe("2026-12-01T10:00:00.000Z");
  expect(videos[0].description).toBe("On Polaroid and obsession.");
});

test("videosFromChannelFeed copes with a single entry and with junk", () => {
  const single = videosFromChannelFeed(
    `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><entry><yt:videoId>only</yt:videoId><title>One</title></entry></feed>`,
  );
  expect(single.videos).toHaveLength(1);
  expect(videosFromChannelFeed("<html>not a feed</html>").videos).toEqual([]);
});

test("listAllUploads pages through the whole back catalogue", async () => {
  const pages: Record<string, unknown> = {
    first: {
      items: [
        { contentDetails: { videoId: "a", videoPublishedAt: "2026-01-01T00:00:00Z" }, snippet: { title: "#1", description: "one" } },
        { contentDetails: { videoId: "b" }, snippet: { title: "Private video" } },
      ],
      nextPageToken: "page2",
    },
    page2: {
      items: [{ contentDetails: { videoId: "c" }, snippet: { title: "#2", description: "two" } }],
    },
  };
  const requested: string[] = [];
  const videos = await listAllUploads(
    deps({
      fetchJson: async (url) => {
        requested.push(url);
        return url.includes("pageToken=page2") ? pages.page2 : pages.first;
      },
    }),
    CHANNEL_ID,
    "KEY",
  );

  expect(videos.map((v) => v.videoId)).toEqual(["a", "c"]);
  expect(requested).toHaveLength(2);
  // The uploads playlist is the channel id with UC swapped for UU.
  expect(requested[0]).toContain(`playlistId=UU${CHANNEL_ID.slice(2)}`);
});

test("listAllUploads stops at the cap instead of paging forever", async () => {
  const videos = await listAllUploads(
    deps({
      fetchJson: async () => ({
        items: Array.from({ length: 50 }, (_, i) => ({ contentDetails: { videoId: `v${i}` }, snippet: { title: `#${i}` } })),
        nextPageToken: "always-more",
      }),
    }),
    CHANNEL_ID,
    "KEY",
    120,
  );
  expect(videos).toHaveLength(120);
});

test("fetchTranscript turns a video's captions into readable paragraphs", async () => {
  const transcript = await fetchTranscript(
    deps({
      fetchText: async (url) => {
        if (url.includes("/watch")) {
          return playerPage([{ baseUrl: "https://yt.test/caps", languageCode: "en", kind: "asr" }]);
        }
        expect(url).toContain("fmt=json3");
        return JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "he read everything" }] },
            { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: "that is the lesson" }] },
          ],
        });
      },
    }),
    "vid123",
  );
  expect(transcript.html).toContain('<p data-t="0">he read everything</p>');
  // The second paragraph starts six seconds in, which is what links back to that moment.
  expect(transcript.html).toContain('<p data-t="6">that is the lesson</p>');
  expect(transcript.automatic).toBe(true);
});

test("fetchTranscript reports why a transcript is unavailable rather than failing vaguely", async () => {
  const noCaptions = fetchTranscript(deps({ fetchText: async () => playerPage([]) }), "v");
  await expect(noCaptions).rejects.toThrow(TranscriptUnavailable);

  // An empty body is what a datacenter-IP block looks like: no HTTP error, just nothing.
  let blocked: unknown;
  try {
    await fetchTranscript(
      deps({
        fetchText: async (url) =>
          url.includes("/watch") ? playerPage([{ baseUrl: "https://yt.test/c", languageCode: "en" }]) : "",
      }),
      "v",
    );
  } catch (err) {
    blocked = err;
  }
  expect(blocked).toBeInstanceOf(TranscriptUnavailable);
  expect((blocked as TranscriptUnavailable).reason).toBe("blocked");
});

test("the sanitizer keeps data-t, which the reader needs to build the link", async () => {
  const transcript = buildTranscript(
    [{ start: 0, duration: 1, text: "first" }, { start: 90, duration: 1, text: "second" }],
    { automatic: false },
  )!;
  const clean = await sanitizeHtml(transcript.html);
  expect(clean).toContain('data-t="0"');
  expect(clean).toContain('data-t="90"');
});
