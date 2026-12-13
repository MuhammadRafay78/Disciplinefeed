import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTasteProfile,
  engagementWeight,
  scoreAgainstProfile,
  termsFrom,
  tokenize,
  type EngagedArticle,
} from "../src/taste.ts";

function article(overrides: Partial<EngagedArticle> = {}): EngagedArticle {
  return {
    id: 1,
    feed_id: 1,
    feed_title: "Feed",
    title: "Title",
    author: null,
    text: "",
    is_saved: 0,
    is_read: 1,
    progress: 0,
    snippet_count: 0,
    ...overrides,
  };
}

test("tokenize drops stopwords, short words and bare numbers", () => {
  assert.deepEqual(tokenize("The art of 2026 deep work is a big deal"), ["art", "deep", "work", "deal"]);
});

test("tokenize keeps letters from other alphabets", () => {
  assert.deepEqual(tokenize("Ikigai 生き甲斐 discipline"), ["ikigai", "生き甲斐", "discipline"]);
});

test("termsFrom pairs words that were actually next to each other", () => {
  assert.deepEqual(termsFrom("deep work focus"), ["deep", "work", "deep work", "focus", "work focus"]);
});

test("termsFrom does not invent a phrase across a dropped word", () => {
  // "motivation is a liar" must not become the phrase "motivation liar".
  assert.deepEqual(termsFrom("motivation is a liar"), ["motivation", "liar"]);
});

test("termsFrom does not pair across punctuation or a line break", () => {
  assert.deepEqual(termsFrom("focus, discipline"), ["focus", "discipline"]);
  assert.deepEqual(termsFrom("attention\nspan"), ["attention", "span"]);
});

test("termsFrom keeps a real two-word idea", () => {
  assert.ok(termsFrom("practising delayed gratification daily").includes("delayed gratification"));
});

test("engagementWeight ranks deliberate effort above passive reading", () => {
  const quoted = engagementWeight(article({ snippet_count: 2 }));
  const saved = engagementWeight(article({ is_saved: 1 }));
  const finished = engagementWeight(article({ progress: 0.95 }));
  const halfway = engagementWeight(article({ progress: 0.5 }));
  const bounced = engagementWeight(article({ progress: 0.01 }));

  assert.ok(quoted > saved, "a snippet should outrank a save");
  assert.ok(saved > halfway, "a save should outrank a half-read");
  assert.ok(finished > halfway, "finishing should outrank a half-read");
  assert.ok(bounced < 0, "opening and bailing out is a negative signal");
});

test("engagementWeight doesn't punish a short article that was saved or quoted", () => {
  assert.ok(engagementWeight(article({ progress: 0.01, is_saved: 1 })) > 0);
  assert.ok(engagementWeight(article({ progress: 0.01, snippet_count: 1 })) > 0);
});

test("engagementWeight ignores an unread article", () => {
  assert.equal(engagementWeight(article({ is_read: 0 })), 0);
});

test("buildTasteProfile surfaces what separates read articles from the rest of the library", () => {
  const engaged = [
    article({ id: 1, title: "The discipline of deep work", text: "deep work and focus", snippet_count: 1 }),
    article({ id: 2, title: "Deep work habits", text: "focus, discipline, deep work", is_saved: 1 }),
  ];
  // Every article in the library mentions "newsletter", so it should carry no weight, while
  // "deep work" appears in few of them and should rise.
  const background = [
    { title: "Deep work habits", text: "newsletter about deep work" },
    { title: "Market update", text: "newsletter about stocks and bonds" },
    { title: "Gardening in May", text: "newsletter about tomatoes" },
    { title: "Travel diary", text: "newsletter about trains" },
  ];

  const profile = buildTasteProfile(engaged, background);
  const terms = profile.terms.map((t) => t.term);
  assert.ok(terms.includes("deep work"), `expected the bigram, got ${terms.slice(0, 8).join(", ")}`);
  assert.ok(!terms.includes("newsletter"), "a word in every article says nothing about taste");
  assert.equal(profile.counts.engaged, 2);
  assert.equal(profile.counts.snippets, 1);
  assert.equal(profile.counts.saved, 1);
});

test("buildTasteProfile ranks the feeds and authors you engage with most", () => {
  const profile = buildTasteProfile(
    [
      article({ id: 1, feed_id: 7, feed_title: "Hard Lines", author: "Ada", snippet_count: 3 }),
      article({ id: 2, feed_id: 9, feed_title: "Soft Takes", author: "Bo", progress: 0.5 }),
    ],
    [{ title: "x", text: "y" }],
  );
  assert.equal(profile.feeds[0].title, "Hard Lines");
  assert.equal(profile.authors[0].name, "Ada");
});

test("buildTasteProfile counts a bounce without letting it invent interests", () => {
  const profile = buildTasteProfile(
    [article({ id: 1, title: "Crypto airdrop guide", text: "airdrop tokens", progress: 0.01 })],
    [{ title: "Crypto airdrop guide", text: "airdrop tokens" }],
  );
  assert.equal(profile.counts.bounced, 1);
  assert.equal(profile.counts.engaged, 0);
  assert.deepEqual(profile.terms, [], "a disliked article must not become a recommendation term");
});

test("buildTasteProfile on an empty history produces an empty profile rather than failing", () => {
  const profile = buildTasteProfile([], []);
  assert.deepEqual(profile.terms, []);
  assert.deepEqual(profile.feeds, []);
  assert.equal(profile.counts.engaged, 0);
});

test("scoreAgainstProfile scores a title match above a summary match and says what matched", () => {
  const profile = { terms: [{ term: "deep work", weight: 10 }, { term: "discipline", weight: 5 }] };

  const inTitle = scoreAgainstProfile({ title: "On deep work", summary: "unrelated" }, profile);
  const inSummary = scoreAgainstProfile({ title: "Unrelated", summary: "a note on deep work" }, profile);
  const neither = scoreAgainstProfile({ title: "Sourdough starters", summary: "bread" }, profile);

  assert.ok(inTitle.score > inSummary.score);
  assert.ok(inSummary.score > 0);
  assert.equal(neither.score, 0);
  assert.deepEqual(inTitle.matched, ["deep work"]);
});

test("scoreAgainstProfile returns nothing for an empty profile", () => {
  assert.deepEqual(scoreAgainstProfile({ title: "Anything" }, { terms: [] }), { score: 0, matched: [] });
});
