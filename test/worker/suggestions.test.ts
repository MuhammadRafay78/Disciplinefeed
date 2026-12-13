// The taste profile and author suggestions end to end: real D1, stubbed network.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { call, resetDb, seedFeed } from "./helpers.ts";
import { excludedHosts, loadTasteProfile, runDiscovery, saveSuggestions, discoveryIsDue } from "../../src/tasteStore.ts";
import type { SuggestionDeps } from "../../src/suggest.ts";

let db: D1Database;
beforeEach(async () => {
  db = await resetDb();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function rss(items: Array<{ title: string; link: string }>, title: string) {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>https://x.test</link>${items
    .map((i) => `<item><title>${i.title}</title><link>${i.link}</link><guid>${i.link}</guid></item>`)
    .join("")}</channel></rss>`;
}

// A reading history with a clear shape: deep-work pieces engaged with, crypto skipped.
async function seedReadingHistory() {
  const feedId = await seedFeed(
    db,
    [
      { guid: "1", title: "The discipline of deep work", text: "deep work focus discipline every morning", read: true, progress: 0.98 },
      { guid: "2", title: "Deep work and attention", text: "attention discipline deep work practice", saved: true, read: true, progress: 0.95 },
      { guid: "3", title: "Crypto airdrop season", text: "airdrop token presale yield farming", read: true, progress: 0.02 },
      { guid: "4", title: "Sourdough basics", text: "flour water salt starter", read: false },
    ],
    { title: "Hard Lines", url: "https://hardlines.substack.com/feed" },
  );
  await db.prepare("UPDATE feeds SET site_url = 'https://hardlines.substack.com' WHERE id = ?").bind(feedId).run();
  // A line pulled into a script is the strongest signal there is.
  await call("/api/highlights", { method: "POST", body: { text: "the discipline is the point", articleId: 1 } });
  return feedId;
}

function deps(overrides: Partial<SuggestionDeps> = {}): SuggestionDeps {
  return {
    fetchJson: async () => {
      throw new Error("offline");
    },
    fetchFeedXml: async () => {
      throw new Error("offline");
    },
    ...overrides,
  };
}

test("GET /api/taste describes what you actually read", async () => {
  await seedReadingHistory();
  const res = await call("/api/taste");
  expect(res.status).toBe(200);

  const terms = res.json.terms.map((t: any) => t.term);
  expect(terms).toContain("deep work");
  // The article opened and abandoned must not become an interest.
  expect(terms).not.toContain("airdrop");
  expect(res.json.feeds[0].title).toBe("Hard Lines");
  expect(res.json.counts.snippets).toBe(1);
  expect(res.json.counts.bounced).toBe(1);
});

test("GET /api/taste on an empty library returns an empty profile, not an error", async () => {
  const res = await call("/api/taste");
  expect(res.status).toBe(200);
  expect(res.json.terms).toEqual([]);
});

test("discovery stores authors with the articles that matched, and says who recommended them", async () => {
  await seedReadingHistory();
  const outcome = await runDiscovery(
    db,
    deps({
      fetchJson: async (url) => {
        if (url.startsWith("https://hardlines.substack.com/api/v1/recommendations")) {
          return [{ name: "The Daily Rep", subdomain: "dailyrep", hero_text: "On doing hard things" }];
        }
        throw new Error("HTTP 404");
      },
      fetchFeedXml: async () =>
        rss([{ title: "Deep work is a skill", link: "https://dailyrep.substack.com/p/1" }], "The Daily Rep"),
    }),
  );

  expect(outcome.ok).toBe(true);
  expect(outcome.authorsFound).toBe(1);

  const res = await call("/api/suggestions");
  expect(res.json.authors).toHaveLength(1);
  const author = res.json.authors[0];
  expect(author.title).toBe("The Daily Rep");
  expect(author.origin).toBe("recommendation");
  expect(author.recommended_by).toBe("Hard Lines");
  expect(author.feed_url).toBe("https://dailyrep.substack.com/feed");
  expect(author.articles[0].title).toBe("Deep work is a skill");
  expect(author.articles[0].matched_terms).toContain("deep work");
  expect(res.json.lastRun.ok).toBe(1);
});

test("discovery never suggests a publication you already subscribe to", async () => {
  await seedReadingHistory();
  const outcome = await runDiscovery(
    db,
    deps({
      fetchJson: async () => [{ name: "Hard Lines", subdomain: "hardlines" }],
      fetchFeedXml: async () => rss([{ title: "Deep work" }].map((i) => ({ ...i, link: "https://h.test/1" })), "Hard Lines"),
    }),
  );
  expect(outcome.authorsFound).toBe(0);
  expect((await call("/api/suggestions")).json.authors).toEqual([]);
});

test("a dismissed author stays gone, even after another discovery run", async () => {
  await seedReadingHistory();
  const discover = () =>
    runDiscovery(
      db,
      deps({
        fetchJson: async (url) =>
          url.includes("/recommendations") ? [{ name: "The Daily Rep", subdomain: "dailyrep" }] : Promise.reject(new Error("404")),
        fetchFeedXml: async () => rss([{ title: "Deep work daily", link: "https://dailyrep.substack.com/p/1" }], "The Daily Rep"),
      }),
    );

  await discover();
  const id = (await call("/api/suggestions")).json.authors[0].id;

  const dismissed = await call(`/api/suggestions/authors/${id}/dismiss`, { method: "POST" });
  expect(dismissed.status).toBe(200);
  expect((await call("/api/suggestions")).json.authors).toEqual([]);

  // Dismissing twice is not an error the user caused, but it changes nothing.
  expect((await call(`/api/suggestions/authors/${id}/dismiss`, { method: "POST" })).status).toBe(404);

  await discover();
  expect((await call("/api/suggestions")).json.authors).toEqual([]);
  expect((await excludedHosts(db)).has("dailyrep.substack.com")).toBe(true);
});

test("dismissing a single article leaves the rest of the author's suggestions", async () => {
  await seedReadingHistory();
  await runDiscovery(
    db,
    deps({
      fetchJson: async (url) =>
        url.includes("/recommendations") ? [{ name: "Rep", subdomain: "rep" }] : Promise.reject(new Error("404")),
      fetchFeedXml: async () =>
        rss(
          [
            { title: "Deep work mornings", link: "https://rep.substack.com/p/1" },
            { title: "Discipline over motivation", link: "https://rep.substack.com/p/2" },
          ],
          "Rep",
        ),
    }),
  );

  const before = (await call("/api/suggestions")).json.authors[0];
  expect(before.articles).toHaveLength(2);

  await call(`/api/suggestions/articles/${before.articles[0].id}/dismiss`, { method: "POST" });
  const after = (await call("/api/suggestions")).json.authors[0];
  expect(after.articles).toHaveLength(1);
});

test("re-running discovery updates an author instead of duplicating them", async () => {
  await seedReadingHistory();
  const run = () =>
    runDiscovery(
      db,
      deps({
        fetchJson: async (url) =>
          url.includes("/recommendations") ? [{ name: "Rep", subdomain: "rep" }] : Promise.reject(new Error("404")),
        fetchFeedXml: async () => rss([{ title: "Deep work", link: "https://rep.substack.com/p/1" }], "Rep"),
      }),
    );
  await run();
  await run();
  const count = await db.prepare("SELECT COUNT(*) AS n FROM suggested_authors").first<{ n: number }>();
  expect(count!.n).toBe(1);
  const articles = await db.prepare("SELECT COUNT(*) AS n FROM suggested_articles").first<{ n: number }>();
  expect(articles!.n).toBe(1);
});

test("discovery with no reading history explains itself rather than failing", async () => {
  const outcome = await runDiscovery(db, deps());
  expect(outcome.ok).toBe(false);
  expect(outcome.detail).toContain("reading history");
  const run = await db.prepare("SELECT ok, detail FROM suggestion_runs").first<{ ok: number; detail: string }>();
  expect(run!.ok).toBe(0);
});

test("discovery records a run even when every source is unreachable", async () => {
  await seedReadingHistory();
  const outcome = await runDiscovery(db, deps());
  // Nothing found, but the run is not an error: Substack being down is not a bug in the app.
  expect(outcome.authorsFound).toBe(0);
  const res = await call("/api/suggestions");
  expect(res.json.lastRun).not.toBeNull();
  expect(res.json.authors).toEqual([]);
});

test("the scheduled run only looks for authors once a day", async () => {
  expect(await discoveryIsDue(db)).toBe(true);
  await db.prepare("INSERT INTO suggestion_runs (ok, detail) VALUES (1, NULL)").run();
  expect(await discoveryIsDue(db)).toBe(false);
  // A failed run doesn't count, so a transient outage doesn't block retrying for a day.
  await db.prepare("DELETE FROM suggestion_runs").run();
  await db.prepare("INSERT INTO suggestion_runs (ok, detail) VALUES (0, 'down')").run();
  expect(await discoveryIsDue(db)).toBe(true);
});

test("stored suggestions are capped so the table can't grow without end", async () => {
  await seedReadingHistory();
  const many = Array.from({ length: 260 }, (_, i) => ({
    title: `Deep work ${i}`,
    url: `https://rep.substack.com/p/${i}`,
    score: i,
    matched: ["deep work"],
  }));
  await saveSuggestions(db, {
    suggestions: [
      {
        author: { title: "Rep", siteUrl: "https://rep.substack.com", feedUrl: "https://rep.substack.com/feed", origin: "category" },
        score: 5,
        articles: many,
      },
    ],
    seedsUsed: 1,
    candidatesConsidered: 1,
    recommendationsFound: 0,
  });
  const count = await db.prepare("SELECT COUNT(*) AS n FROM suggested_articles").first<{ n: number }>();
  expect(count!.n).toBe(200);
  // The ones kept are the best-scoring, not an arbitrary slice.
  const lowest = await db.prepare("SELECT MIN(score) AS s FROM suggested_articles").first<{ s: number }>();
  expect(lowest!.s).toBe(60);
});

test("POST /api/suggestions/refresh discovers through the real network layer", async () => {
  await seedReadingHistory();
  // Stubbing fetch exercises the live fetchJson/fetchFeedXml wiring the route actually uses,
  // rather than the injected test doubles.
  vi.stubGlobal("fetch", async (input: RequestInfo) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url.startsWith("https://hardlines.substack.com/api/v1/recommendations")) {
      return new Response(JSON.stringify([{ name: "The Daily Rep", subdomain: "dailyrep" }]), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "https://dailyrep.substack.com/feed") {
      return new Response(rss([{ title: "Deep work, daily", link: "https://dailyrep.substack.com/p/1" }], "The Daily Rep"));
    }
    return new Response("not found", { status: 404 });
  });

  const res = await call("/api/suggestions/refresh", { method: "POST" });
  expect(res.status).toBe(200);
  expect(res.json.ok).toBe(true);
  expect(res.json.authors.map((a: any) => a.title)).toEqual(["The Daily Rep"]);
});

test("POST /api/suggestions/refresh answers with a renderable shape when Substack is down", async () => {
  await seedReadingHistory();
  vi.stubGlobal("fetch", async () => new Response("rate limited", { status: 429 }));
  const res = await call("/api/suggestions/refresh", { method: "POST" });
  // An outage upstream must not surface as a 500 the client can't do anything with.
  expect(res.status).toBe(200);
  expect(res.json).toHaveProperty("authors");
  expect(res.json.authors).toEqual([]);
});

test("a profile prefers the full article text over the feed's excerpt", async () => {
  const feedId = await seedFeed(db, [{ guid: "1", title: "Untitled", text: "short excerpt", read: true, progress: 0.95 }]);
  await db
    .prepare("UPDATE articles SET full_text = 'kettlebell swings and deadlifts build grit' WHERE feed_id = ?")
    .bind(feedId)
    .run();
  const profile = await loadTasteProfile(db);
  expect(profile.terms.map((t) => t.term)).toContain("kettlebell");
});

test("Discover still works past the point where its keywords would overflow a D1 statement", async () => {
  // Each keyword binds two parameters and D1 caps a statement at 100, so 60 keywords must be
  // split across statements instead of failing.
  await seedFeed(db, [{ guid: "1", title: "A note on discipline", summary: "discipline and focus" }]);
  for (let i = 0; i < 60; i++) {
    const res = await call("/api/topics", { method: "POST", body: { keyword: `keyword${i}` } });
    expect(res.status).toBe(201);
  }
  await call("/api/topics", { method: "POST", body: { keyword: "discipline" } });

  const res = await call("/api/discover");
  expect(res.status).toBe(200);
  expect(res.json.articles.map((a: any) => a.title)).toEqual(["A note on discipline"]);
  expect(res.json.topics).toHaveLength(61);
});
