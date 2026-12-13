import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { MATCH_CLOSE, MATCH_OPEN } from "../../src/search";
import { call, resetDb, seedFeed } from "./helpers";

const db = env.DB;

const titles = (res: { json: any }) => res.json.articles.map((a: any) => a.title);

beforeEach(async () => {
  await resetDb(db);
});

describe("full-text search", () => {
  beforeEach(async () => {
    await seedFeed(db, [
      {
        guid: "a",
        title: "Deep work",
        author: "Cal Newport",
        text: "Focused, undistracted effort is what compounds over years.",
        sortAt: "2026-01-01T00:00:00Z",
      },
      {
        guid: "b",
        title: "On shallow days",
        author: "Someone Else",
        text: "Busywork feels like working, and the difference only shows up much later.",
        sortAt: "2026-01-02T00:00:00Z",
      },
      {
        guid: "c",
        title: "Motivation is a liar",
        author: "Someone Else",
        text: "Discipline is what remains once the feeling of wanting to has gone.",
        sortAt: "2026-01-03T00:00:00Z",
      },
    ]);
  });

  it("finds an article by a word in its body", async () => {
    expect(titles(await call("/api/articles?q=busywork"))).toEqual(["On shallow days"]);
  });

  it("stems, so a search finds a different form of the word", async () => {
    // "compounds" is in the text; the query is not.
    expect(titles(await call("/api/articles?q=compounding"))).toEqual(["Deep work"]);
  });

  it("prefix-matches the word still being typed", async () => {
    expect(titles(await call("/api/articles?q=undistract"))).toEqual(["Deep work"]);
  });

  it("ANDs the words: both have to be there", async () => {
    expect(titles(await call("/api/articles?q=discipline+feeling"))).toEqual(["Motivation is a liar"]);
    expect(titles(await call("/api/articles?q=discipline+busywork"))).toEqual([]);
  });

  it("ranks a title match above a body match", async () => {
    // "work" is in one title and in the other's body.
    expect(titles(await call("/api/articles?q=work"))).toEqual(["Deep work", "On shallow days"]);
  });

  it("searches the author", async () => {
    expect(titles(await call("/api/articles?q=newport"))).toEqual(["Deep work"]);
  });

  it("honours a quoted phrase", async () => {
    expect(titles(await call(`/api/articles?q=${encodeURIComponent('"feels like working"')}`))).toEqual([
      "On shallow days",
    ]);
    expect(titles(await call(`/api/articles?q=${encodeURIComponent('"working like feels"')}`))).toEqual([]);
  });

  it("marks the word that actually matched, not the word typed", async () => {
    const [article] = (await call("/api/articles?q=compounding")).json.articles;
    expect(article.match_excerpt).toContain(`${MATCH_OPEN}compounds${MATCH_CLOSE}`);
  });

  it("leaves the excerpt unmarked when the hit was in the title", async () => {
    const [article] = (await call("/api/articles?q=motivation")).json.articles;
    expect(article.match_excerpt).not.toContain(MATCH_OPEN);
  });

  it("combines with the other filters", async () => {
    const id = (await db.prepare("SELECT id FROM articles WHERE guid = 'b'").first<{ id: number }>())!.id;
    await db.prepare("UPDATE articles SET is_saved = 1 WHERE id = ?").bind(id).run();
    expect(titles(await call("/api/articles?q=work&saved=true"))).toEqual(["On shallow days"]);
  });

  it("returns nothing for a search with no searchable characters", async () => {
    const res = await call(`/api/articles?q=${encodeURIComponent("?? --")}`);
    expect(res.json).toMatchObject({ articles: [], nextCursor: null });
  });

  it("finds nothing rather than erroring on FTS5 syntax", async () => {
    for (const q of ['"', "*", "NEAR(", "a OR", "^", "()"]) {
      const res = await call(`/api/articles?q=${encodeURIComponent(q)}`);
      expect(res.status, `query ${q}`).toBe(200);
    }
  });

  it("pages ranked results, and rejects a junk cursor", async () => {
    const first = await call("/api/articles?q=the&limit=1");
    expect(first.json.articles.length).toBe(1);
    expect(first.json.nextCursor).toMatch(/^r:/);

    const second = await call(`/api/articles?q=the&limit=1&cursor=${encodeURIComponent(first.json.nextCursor)}`);
    expect(second.json.articles.length).toBe(1);
    expect(titles(second)).not.toEqual(titles(first));

    expect((await call("/api/articles?q=the&cursor=r:nope")).status).toBe(400);
  });
});

describe("the index keeps itself in step", () => {
  it("indexes an article as soon as it is stored", async () => {
    await seedFeed(db, [{ guid: "a", title: "Anything", text: "A word nobody else uses: zarquon." }]);
    expect(titles(await call("/api/articles?q=zarquon"))).toEqual(["Anything"]);
  });

  it("follows a transcript arriving on an episode", async () => {
    await seedFeed(db, [{ guid: "yt:video:x", title: "#401 Edwin Land", text: "" }], {
      title: "Founders",
      kind: "youtube",
    });
    expect(titles(await call("/api/articles?q=polaroid"))).toEqual([]);

    await db
      .prepare("UPDATE articles SET content_text = ?, transcript_status = 'ok' WHERE guid = 'yt:video:x'")
      .bind("He built Polaroid on the belief that a product should feel like magic.")
      .run();
    expect(titles(await call("/api/articles?q=polaroid"))).toEqual(["#401 Edwin Land"]);
  });

  it("prefers the page's full text once it has been fetched", async () => {
    await seedFeed(db, [{ guid: "a", title: "Excerpt", text: "The opening paragraph only." }]);
    expect(titles(await call("/api/articles?q=epilogue"))).toEqual([]);

    await db.prepare("UPDATE articles SET full_text = ? WHERE guid = 'a'").bind("And an epilogue, much later.").run();
    expect(titles(await call("/api/articles?q=epilogue"))).toEqual(["Excerpt"]);
    // The feed's own words are no longer what's indexed: the full text replaced them.
    expect(titles(await call("/api/articles?q=paragraph"))).toEqual([]);
  });

  it("drops an article from the index when it is deleted", async () => {
    const feedId = await seedFeed(db, [{ guid: "a", title: "Going", text: "zarquon" }]);
    expect(titles(await call("/api/articles?q=zarquon"))).toEqual(["Going"]);

    expect((await call(`/api/feeds/${feedId}`, { method: "DELETE" })).status).toBe(200);
    expect(titles(await call("/api/articles?q=zarquon"))).toEqual([]);
    const left = await db.prepare("SELECT COUNT(*) AS n FROM articles_fts").first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it("reading an article doesn't disturb the index", async () => {
    await seedFeed(db, [{ guid: "a", title: "Read me", text: "zarquon" }]);
    const id = (await db.prepare("SELECT id FROM articles LIMIT 1").first<{ id: number }>())!.id;
    await call(`/api/articles/${id}`);
    await call(`/api/articles/${id}/save`, { method: "POST" });
    await call(`/api/articles/${id}/progress`, { method: "PATCH", body: { progress: 0.5 } });

    expect(titles(await call("/api/articles?q=zarquon"))).toEqual(["Read me"]);
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM articles_fts").first<{ n: number }>();
    expect(rows!.n).toBe(1);
  });
});

describe("the health check", () => {
  it("names 0013 when the search index is missing", async () => {
    await db.exec("DROP TABLE articles_fts");
    const res = await call("/api/health");
    expect(res.json.ok).toBe(false);
    expect(res.json.missingMigrations).toContain("0013_search.sql");
  });
});
