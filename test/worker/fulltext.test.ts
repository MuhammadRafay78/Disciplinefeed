import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { backfillFullText, fetchFullTextOnDemand, type FullTextDeps } from "../../src/fulltext";
import { call, resetDb, seedFeed } from "./helpers";

const db = env.DB;

const paragraph =
  "<p>The whole argument, written out at the length an article is actually written at, with enough " +
  "words in it that nobody could mistake this for a teaser or a summary of itself.</p>";

/** A page whose body is clearly longer than the excerpt and shares its opening words. */
function pageFor(excerpt: string, times = 8): string {
  return `<!doctype html><html><body>
    <nav><a href="/">Home</a></nav>
    <div class="entry-content"><p>${excerpt}</p>${paragraph.repeat(times)}</div>
    <footer>Subscribe for more</footer>
  </body></html>`;
}

const EXCERPT =
  "Discipline is mostly about deciding once, and the deciding once is the part everybody skips over.";

function depsReturning(page: string | null, seen: string[] = []): FullTextDeps {
  return {
    async fetchPage(url) {
      seen.push(url);
      return page;
    },
  };
}

beforeEach(async () => {
  await resetDb(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function seedExcerptArticle(overrides: Record<string, unknown> = {}) {
  await seedFeed(db, [
    {
      guid: "a1",
      title: "Deciding once",
      url: "https://example.com/deciding-once",
      html: `<p>${EXCERPT}</p>`,
      text: EXCERPT,
      sortAt: "2026-12-01T00:00:00Z",
      ...overrides,
    },
  ]);
  const row = await db.prepare("SELECT id FROM articles LIMIT 1").first<{ id: number }>();
  return row!.id;
}

describe("backfillFullText", () => {
  it("stores a page body that beats the feed's excerpt", async () => {
    await seedExcerptArticle();
    const seen: string[] = [];
    const result = await backfillFullText(db, depsReturning(pageFor(EXCERPT), seen));

    expect(result).toEqual({ attempted: 1, stored: 1, thin: 0, failed: 0 });
    expect(seen).toEqual(["https://example.com/deciding-once"]);
    const row = await db
      .prepare("SELECT full_status, full_html, full_text, full_fetched_at, content_html FROM articles LIMIT 1")
      .first<Record<string, string>>();
    expect(row!.full_status).toBe("ok");
    expect(row!.full_text).toContain("nobody could mistake this");
    expect(row!.full_fetched_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The feed's own copy is left exactly as it was.
    expect(row!.content_html).toBe(`<p>${EXCERPT}</p>`);
  });

  it("records 'thin' when the page is no better than the feed's copy", async () => {
    await seedExcerptArticle();
    const result = await backfillFullText(db, depsReturning(pageFor(EXCERPT, 1)));

    expect(result).toMatchObject({ stored: 0, thin: 1 });
    const row = await db.prepare("SELECT full_status, full_html FROM articles LIMIT 1").first<Record<string, unknown>>();
    expect(row!.full_status).toBe("thin");
    expect(row!.full_html).toBeNull();
  });

  it("records 'thin' when the page's body is a different article", async () => {
    await seedExcerptArticle();
    // A long, article-shaped page that shares none of the excerpt's words: a redirect to an index,
    // a paywall, the wrong permalink.
    const other = pageFor("Our weekly roundup of links from across the internet, with commentary.");
    const result = await backfillFullText(db, depsReturning(other));

    expect(result).toMatchObject({ stored: 0, thin: 1 });
    expect(await db.prepare("SELECT full_html FROM articles LIMIT 1").first<{ full_html: null }>()).toEqual({
      full_html: null,
    });
  });

  it("records 'error' when the page can't be fetched, and doesn't try it again", async () => {
    await seedExcerptArticle();
    const failing: FullTextDeps = {
      async fetchPage() {
        throw new Error("connection reset");
      },
    };
    expect(await backfillFullText(db, failing)).toMatchObject({ attempted: 1, failed: 1 });
    expect(await db.prepare("SELECT full_status FROM articles LIMIT 1").first()).toEqual({ full_status: "error" });

    // The second run finds nothing left to do.
    expect(await backfillFullText(db, depsReturning(pageFor(EXCERPT)))).toMatchObject({ attempted: 0 });
  });

  it("records 'error' when the fetch comes back with nothing usable", async () => {
    await seedExcerptArticle();
    expect(await backfillFullText(db, depsReturning(null))).toMatchObject({ failed: 1 });
  });

  it("leaves articles that already have a full body alone", async () => {
    await seedExcerptArticle({ text: "x".repeat(4000), html: `<p>${"x".repeat(4000)}</p>` });
    expect(await backfillFullText(db, depsReturning(pageFor(EXCERPT)))).toMatchObject({ attempted: 0 });
  });

  it("skips podcast episodes, whose body is a transcript", async () => {
    await seedFeed(
      db,
      [{ guid: "yt:video:x", title: "#1 Someone", url: "https://www.youtube.com/watch?v=x", text: "short" }],
      { title: "Founders", url: "https://youtube.com/feed", kind: "youtube" },
    );
    expect(await backfillFullText(db, depsReturning(pageFor(EXCERPT)))).toMatchObject({ attempted: 0 });
  });

  it("takes the newest articles first and stops at the limit", async () => {
    await seedFeed(
      db,
      [1, 2, 3].map((n) => ({
        guid: `a${n}`,
        title: `Post ${n}`,
        url: `https://example.com/${n}`,
        text: EXCERPT,
        html: `<p>${EXCERPT}</p>`,
        sortAt: `2026-12-0${n}T00:00:00Z`,
      })),
    );
    const seen: string[] = [];
    await backfillFullText(db, depsReturning(pageFor(EXCERPT), seen), 2);
    expect(seen).toEqual(["https://example.com/3", "https://example.com/2"]);
  });
});

describe("fetchFullTextOnDemand", () => {
  it("fetches and returns the body for an excerpt", async () => {
    const id = await seedExcerptArticle();
    const result = await fetchFullTextOnDemand(db, id, depsReturning(pageFor(EXCERPT)));
    expect(result.status).toBe("ok");
    expect(result.html).toContain("nobody could mistake this");
  });

  it("returns what is already stored instead of fetching again", async () => {
    const id = await seedExcerptArticle();
    await fetchFullTextOnDemand(db, id, depsReturning(pageFor(EXCERPT)));
    const seen: string[] = [];
    const again = await fetchFullTextOnDemand(db, id, depsReturning(pageFor(EXCERPT), seen));
    expect(again.status).toBe("ok");
    expect(seen).toEqual([]);
  });

  it("skips an article that doesn't read as an excerpt, and remembers that", async () => {
    const body = `<p>${"Long enough to be the whole thing. ".repeat(80)}</p>`;
    const id = await seedExcerptArticle({ html: body, text: body.replace(/<[^>]+>/g, "") });
    const seen: string[] = [];
    expect(await fetchFullTextOnDemand(db, id, depsReturning(pageFor(EXCERPT), seen))).toMatchObject({
      status: "skipped",
    });
    expect(seen).toEqual([]);
    expect(await db.prepare("SELECT full_status FROM articles WHERE id = ?").bind(id).first()).toEqual({
      full_status: "thin",
    });
  });

  it("returns 'skipped' for an article that isn't there", async () => {
    expect(await fetchFullTextOnDemand(db, 9999, depsReturning(pageFor(EXCERPT)))).toEqual({
      status: "skipped",
      html: null,
    });
  });
});

describe("the reader's view of full text", () => {
  it("sends the page's body in place of the excerpt, and says so", async () => {
    const id = await seedExcerptArticle();
    await backfillFullText(db, depsReturning(pageFor(EXCERPT)));

    const res = await call(`/api/articles/${id}`);
    expect(res.status).toBe(200);
    const article = res.json;
    expect(article.used_full_text).toBe(true);
    expect(article.content_html).toContain("nobody could mistake this");
    // Only one copy goes over the wire.
    expect(article.full_html).toBeUndefined();
    expect(article.full_text).toBeUndefined();
  });

  it("sends the feed's own copy when there is no page body", async () => {
    const id = await seedExcerptArticle();
    const article = (await call(`/api/articles/${id}`)).json;
    expect(article.used_full_text).toBe(false);
    expect(article.content_html).toContain(EXCERPT);
  });

  it("POST /api/articles/:id/full fetches the page and returns sanitized HTML", async () => {
    const id = await seedExcerptArticle();
    vi.stubGlobal("fetch", async () =>
      new Response(`${pageFor(EXCERPT)}<script>alert(1)</script>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    const res = await call(`/api/articles/${id}/full`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = res.json;
    expect(body.status).toBe("ok");
    expect(body.content_html).toContain("nobody could mistake this");
    expect(body.content_html).not.toContain("alert(1)");
  });

  it("POST /api/articles/:id/full reports a page it couldn't use", async () => {
    const id = await seedExcerptArticle();
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));

    const body = (await call(`/api/articles/${id}/full`, { method: "POST" })).json;
    expect(body).toEqual({ status: "error", content_html: null });
  });
});
