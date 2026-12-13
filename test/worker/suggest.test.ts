import { expect, test } from "vitest";
import {
  discoverAuthors,
  evaluateCandidate,
  filterCandidates,
  normalizeHost,
  publicationsFromJson,
  seedPublications,
  type CandidateAuthor,
  type SuggestionDeps,
} from "../../src/suggest.ts";
import type { TasteProfile } from "../../src/taste.ts";

const profile: TasteProfile = {
  terms: [
    { term: "deep work", weight: 10 },
    { term: "discipline", weight: 8 },
    { term: "habits", weight: 4 },
  ],
  feeds: [
    { feedId: 1, title: "Hard Lines", score: 20 },
    { feedId: 2, title: "Custom Domain Co", score: 10 },
  ],
  authors: [],
  counts: { engaged: 5, snippets: 2, saved: 1, finished: 3, bounced: 1 },
};

const feedRows = [
  { id: 1, title: "Hard Lines", site_url: "https://hardlines.substack.com", url: "https://hardlines.substack.com/feed" },
  { id: 2, title: "Custom Domain Co", site_url: "https://www.example.com/blog", url: "https://www.example.com/feed" },
];

function rssFor(items: Array<{ title: string; link: string; description?: string }>, title = "Candidate Feed") {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>https://candidate.test</link>
    ${items
      .map(
        (i) =>
          `<item><title>${i.title}</title><link>${i.link}</link><guid>${i.link}</guid>${
            i.description ? `<description>${i.description}</description>` : ""
          }</item>`,
      )
      .join("")}
  </channel></rss>`;
}

function deps(overrides: Partial<SuggestionDeps> = {}): SuggestionDeps {
  return {
    fetchJson: async () => {
      throw new Error("not stubbed");
    },
    fetchFeedXml: async () => {
      throw new Error("not stubbed");
    },
    ...overrides,
  };
}

test("normalizeHost strips www and casing so the same site isn't suggested twice", () => {
  expect(normalizeHost("https://WWW.Example.com/path")).toEqual("example.com");
  expect(normalizeHost("https://a.substack.com")).toEqual("a.substack.com");
  expect(normalizeHost("not a url")).toEqual("not a url");
});

test("publicationsFromJson reads a bare array of publications", () => {
  const found = publicationsFromJson([
    { name: "A Letter", subdomain: "aletter", hero_text: "On focus" },
    { name: "B Letter", custom_domain: "bletter.com" },
  ]);
  expect(found.map((p) => [p.title, p.feedUrl])).toEqual([
      ["A Letter", "https://aletter.substack.com/feed"],
      ["B Letter", "https://bletter.com/feed"],
    ]);
  expect(found[0].description).toEqual("On focus");
});

test("publicationsFromJson reads publications nested under wrappers", () => {
  // The shape recommendation endpoints have been seen to use.
  const found = publicationsFromJson({
    recommendations: [
      { id: 1, publication: { name: "Nested", subdomain: "nested" } },
      { id: 2, publication: { name: "Deeper", subdomain: "deeper" } },
    ],
  });
  expect(found.map((p) => p.title)).toEqual(["Nested", "Deeper"]);
});

test("publicationsFromJson reads the { publications: [...] } shape and skips junk", () => {
  const found = publicationsFromJson({
    publications: [{ name: "Real", subdomain: "real" }, { name: "No home" }, null, "string", 42],
    more: true,
  });
  expect(found.map((p) => p.title)).toEqual(["Real"]);
});

test("publicationsFromJson dedupes the same publication found twice", () => {
  const found = publicationsFromJson([
    { name: "Same", subdomain: "same" },
    { publication: { name: "Same again", subdomain: "same" } },
  ]);
  expect(found.length).toEqual(1);
});

test("publicationsFromJson returns nothing for a shape it doesn't recognise", () => {
  expect(publicationsFromJson({ error: "unauthorized" })).toEqual([]);
  expect(publicationsFromJson(null)).toEqual([]);
  expect(publicationsFromJson("<html>404</html>")).toEqual([]);
});

test("seedPublications asks the publications you read most, best first", () => {
  const seeds = seedPublications(profile, feedRows);
  expect(seeds).toEqual([
    { title: "Hard Lines", siteUrl: "https://hardlines.substack.com" },
    { title: "Custom Domain Co", siteUrl: "https://www.example.com" },
  ]);
});

test("seedPublications ignores a profile feed that no longer exists", () => {
  const seeds = seedPublications(
    { ...profile, feeds: [{ feedId: 404, title: "Deleted", score: 99 }] },
    feedRows,
  );
  expect(seeds).toEqual([]);
});

test("filterCandidates drops what you already read and prefers recommendations", () => {
  const candidates: CandidateAuthor[] = [
    { title: "From a category", siteUrl: "https://cat.substack.com", feedUrl: "https://cat.substack.com/feed", origin: "category" },
    { title: "Recommended", siteUrl: "https://rec.substack.com", feedUrl: "https://rec.substack.com/feed", origin: "recommendation" },
    { title: "Already mine", siteUrl: "https://hardlines.substack.com", feedUrl: "https://hardlines.substack.com/feed", origin: "category" },
    { title: "Dupe", siteUrl: "https://www.rec.substack.com", feedUrl: "https://www.rec.substack.com/feed", origin: "category" },
  ];
  const kept = filterCandidates(candidates, new Set(["hardlines.substack.com"]));
  expect(kept.map((c) => c.title)).toEqual(["Recommended", "From a category"]);
});

test("evaluateCandidate keeps the articles that match and says which terms matched", async () => {
  const candidate: CandidateAuthor = {
    title: "Directory name",
    siteUrl: "https://candidate.test",
    feedUrl: "https://candidate.test/feed",
    origin: "recommendation",
    recommendedBy: "Hard Lines",
  };
  const result = await evaluateCandidate(
    deps({
      fetchFeedXml: async () =>
        rssFor(
          [
            { title: "A note on deep work", link: "https://candidate.test/1" },
            { title: "Sourdough", link: "https://candidate.test/2", description: "bread recipes" },
            { title: "Building habits", link: "https://candidate.test/3" },
          ],
          "Real Publication Name",
        ),
    }),
    candidate,
    profile,
  );

  expect(result).toBeTruthy();
  // The feed's own title wins over whatever the directory called it.
  expect(result.author.title).toEqual("Real Publication Name");
  expect(result.author.recommendedBy).toEqual("Hard Lines");
  expect(result.articles.map((a) => a.title)).toEqual(["A note on deep work", "Building habits"]);
  expect(result.articles[0].matched).toEqual(["deep work"]);
  expect(result.score > 0).toBeTruthy();
});

test("evaluateCandidate drops an author whose recent writing matches nothing", async () => {
  const result = await evaluateCandidate(
    deps({ fetchFeedXml: async () => rssFor([{ title: "Sourdough", link: "https://x.test/1" }]) }),
    { title: "Baker", siteUrl: "https://x.test", feedUrl: "https://x.test/feed", origin: "category" },
    profile,
  );
  expect(result).toEqual(null);
});

test("evaluateCandidate survives an unreachable or unparseable feed", async () => {
  const unreachable = await evaluateCandidate(
    deps({
      fetchFeedXml: async () => {
        throw new Error("HTTP 404");
      },
    }),
    { title: "Gone", siteUrl: "https://gone.test", feedUrl: "https://gone.test/feed", origin: "category" },
    profile,
  );
  expect(unreachable).toEqual(null);

  const garbage = await evaluateCandidate(
    deps({ fetchFeedXml: async () => "<html>not a feed</html>" }),
    { title: "Junk", siteUrl: "https://junk.test", feedUrl: "https://junk.test/feed", origin: "category" },
    profile,
  );
  expect(garbage).toEqual(null);
});

test("discoverAuthors uses recommendations when they work", async () => {
  const calls: string[] = [];
  const result = await discoverAuthors(
    deps({
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes("/api/v1/recommendations")) {
          return [{ name: "Recommended One", subdomain: "recone" }];
        }
        throw new Error("HTTP 404");
      },
      fetchFeedXml: async () => rssFor([{ title: "On discipline and deep work", link: "https://recone.test/1" }]),
    }),
    profile,
    feedRows,
    new Set(),
  );

  expect(result.suggestions.length).toEqual(1);
  expect(result.suggestions[0].author.title).toEqual("Candidate Feed");
  expect(result.suggestions[0].author.origin).toEqual("recommendation");
  expect(result.suggestions[0].author.recommendedBy).toEqual("Hard Lines");
  expect(calls.some((c) => c.startsWith("https://hardlines.substack.com/api/v1/recommendations"))).toBeTruthy();
});

test("discoverAuthors falls back to category browsing when recommendations fail", async () => {
  const result = await discoverAuthors(
    deps({
      fetchJson: async (url) => {
        if (url === "https://substack.com/api/v1/categories") {
          return [{ id: 4, name: "Health", slug: "health", active: true }];
        }
        if (url.includes("/category/public/4/all")) {
          return { publications: [{ name: "Category Pick", subdomain: "catpick" }], more: false };
        }
        // Every recommendation endpoint fails, as it would if the shape changed.
        throw new Error("HTTP 404");
      },
      fetchFeedXml: async () => rssFor([{ title: "Habits and discipline", link: "https://catpick.test/1" }]),
    }),
    profile,
    feedRows,
    new Set(),
  );

  expect(result.recommendationsFound).toEqual(0);
  expect(result.suggestions.length).toEqual(1);
  expect(result.suggestions[0].author.origin).toEqual("category");
});

test("discoverAuthors returns nothing rather than throwing when every source is down", async () => {
  const result = await discoverAuthors(
    deps({
      fetchJson: async () => {
        throw new Error("network down");
      },
      fetchFeedXml: async () => {
        throw new Error("network down");
      },
    }),
    profile,
    feedRows,
    new Set(),
  );
  expect(result.suggestions).toEqual([]);
  expect(result.candidatesConsidered).toEqual(0);
});

test("discoverAuthors ranks a recommended author above an equally relevant category find", async () => {
  const result = await discoverAuthors(
    deps({
      fetchJson: async (url) => {
        if (url.startsWith("https://hardlines.substack.com/api/v1/recommendations")) {
          return [{ name: "Rec", subdomain: "rec" }];
        }
        if (url === "https://substack.com/api/v1/categories") {
          return [{ id: 4, name: "Health", slug: "health" }];
        }
        if (url.includes("/category/public/4/all")) return { publications: [{ name: "Cat", subdomain: "cat" }] };
        throw new Error("HTTP 404");
      },
      fetchFeedXml: async (url) =>
        rssFor([{ title: "Deep work", link: `${url}/1` }], url.includes("rec") ? "Rec" : "Cat"),
    }),
    profile,
    feedRows,
    new Set(),
  );
  expect(result.suggestions.map((s) => s.author.title)).toEqual(["Rec", "Cat"]);
});
