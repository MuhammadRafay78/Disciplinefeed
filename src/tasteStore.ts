// The database side of the taste profile and author suggestions: what to read out of D1 to build a
// profile, and how to store what discovery found.

import {
  discoverAuthors,
  normalizeHost,
  type DiscoveryResult,
  type SuggestionDeps,
} from "./suggest";
import { buildTasteProfile, type BackgroundArticle, type EngagedArticle, type TasteProfile } from "./taste";

// How much history the profile reads. Both are bounded because tokenizing is the one part of this
// that costs real CPU, and a Worker invocation has a budget.
const ENGAGED_LIMIT = 400;
const BACKGROUND_LIMIT = 600;
// Suggestions accumulate across runs; this caps what's kept so the table can't grow forever.
const MAX_STORED_SUGGESTIONS = 200;

export async function loadTasteProfile(db: D1Database): Promise<TasteProfile> {
  const [engaged, background] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT a.id, a.feed_id, f.title AS feed_title, a.title, a.author,
         COALESCE(a.full_text, a.content_text) AS text,
         a.is_saved, a.is_read, a.progress,
         (SELECT COUNT(*) FROM highlights h WHERE h.article_id = a.id) AS snippet_count
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.is_read = 1 OR a.is_saved = 1 OR a.progress > 0
       ORDER BY a.id DESC
       LIMIT ?`,
    ).bind(ENGAGED_LIMIT),
    db.prepare(
      `SELECT title, COALESCE(full_text, content_text) AS text
       FROM articles ORDER BY id DESC LIMIT ?`,
    ).bind(BACKGROUND_LIMIT),
  ]);

  return buildTasteProfile(
    engaged.results as unknown as EngagedArticle[],
    background.results as unknown as BackgroundArticle[],
  );
}

// Hosts that must never be suggested: ones you already subscribe to, and ones you've turned down.
export async function excludedHosts(db: D1Database): Promise<Set<string>> {
  const [subscribed, dismissed] = await db.batch<{ url: string }>([
    db.prepare("SELECT url FROM feeds"),
    db.prepare("SELECT feed_url AS url FROM suggested_authors WHERE dismissed_at IS NOT NULL"),
  ]);
  const hosts = new Set<string>();
  for (const row of [...subscribed.results, ...dismissed.results]) hosts.add(normalizeHost(row.url));
  return hosts;
}

export async function saveSuggestions(db: D1Database, result: DiscoveryResult): Promise<void> {
  for (const suggestion of result.suggestions) {
    const { author, articles, score } = suggestion;
    // Re-running discovery should update an author's score, not duplicate them — and must never
    // resurrect one you dismissed.
    const stored = await db
      .prepare(
        `INSERT INTO suggested_authors (title, feed_url, site_url, description, origin, recommended_by, score)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_url) DO UPDATE SET
           title = excluded.title,
           site_url = excluded.site_url,
           description = COALESCE(excluded.description, suggested_authors.description),
           origin = excluded.origin,
           recommended_by = excluded.recommended_by,
           score = excluded.score
         RETURNING id`,
      )
      .bind(
        author.title,
        author.feedUrl,
        author.siteUrl,
        author.description ?? null,
        author.origin,
        author.recommendedBy ?? null,
        score,
      )
      .first<{ id: number }>();
    if (!stored || articles.length === 0) continue;

    await db.batch(
      articles.map((article) =>
        db
          .prepare(
            `INSERT INTO suggested_articles (author_id, title, url, published_at, summary, score, matched_terms)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(url) DO UPDATE SET
               score = excluded.score,
               matched_terms = excluded.matched_terms,
               title = excluded.title`,
          )
          .bind(
            stored.id,
            article.title,
            article.url,
            article.publishedAt ?? null,
            article.summary ?? null,
            article.score,
            article.matched.join(", "),
          ),
      ),
    );
  }

  // Keep the best; drop the long tail of older, weaker suggestions.
  await db
    .prepare(
      `DELETE FROM suggested_articles
       WHERE dismissed_at IS NULL AND id NOT IN (
         SELECT id FROM suggested_articles WHERE dismissed_at IS NULL
         ORDER BY score DESC, id DESC LIMIT ?
       )`,
    )
    .bind(MAX_STORED_SUGGESTIONS)
    .run();
}

export interface StoredSuggestions {
  authors: Array<Record<string, unknown>>;
  lastRun: Record<string, unknown> | null;
}

export async function readSuggestions(db: D1Database, limit = 30): Promise<StoredSuggestions> {
  const [authors, articles, lastRun] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT id, title, feed_url, site_url, description, origin, recommended_by, score
       FROM suggested_authors
       WHERE dismissed_at IS NULL
         AND EXISTS (SELECT 1 FROM suggested_articles sa WHERE sa.author_id = suggested_authors.id AND sa.dismissed_at IS NULL)
       ORDER BY score DESC, id DESC
       LIMIT ?`,
    ).bind(limit),
    db.prepare(
      `SELECT id, author_id, title, url, published_at, summary, score, matched_terms
       FROM suggested_articles
       WHERE dismissed_at IS NULL
       ORDER BY score DESC, id DESC`,
    ),
    db.prepare("SELECT ran_at, ok, detail, authors_found, recommendations_found FROM suggestion_runs ORDER BY id DESC LIMIT 1"),
  ]);

  const byAuthor = new Map<number, Array<Record<string, unknown>>>();
  for (const article of articles.results) {
    const authorId = article.author_id as number;
    const list = byAuthor.get(authorId) ?? [];
    list.push(article);
    byAuthor.set(authorId, list);
  }

  return {
    authors: authors.results.map((author) => ({
      ...author,
      articles: byAuthor.get(author.id as number) ?? [],
    })),
    lastRun: lastRun.results[0] ?? null,
  };
}

const SUBSTACK_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json",
};

const FEED_HEADERS = {
  "User-Agent": SUBSTACK_HEADERS["User-Agent"],
  Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
};

export const liveDeps: SuggestionDeps = {
  async fetchJson(url) {
    const res = await fetch(url, { headers: SUBSTACK_HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  async fetchFeedXml(url) {
    const res = await fetch(url, { headers: FEED_HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
};

export interface RunOutcome {
  ok: boolean;
  detail?: string;
  authorsFound: number;
  recommendationsFound: number;
}

// Runs discovery and records the outcome either way, so the UI can explain a run that found nothing
// instead of just showing an empty list.
export async function runDiscovery(db: D1Database, deps: SuggestionDeps = liveDeps): Promise<RunOutcome> {
  let outcome: RunOutcome;
  try {
    const profile = await loadTasteProfile(db);
    if (profile.terms.length === 0) {
      outcome = {
        ok: false,
        detail: "Not enough reading history yet — open, save or quote a few articles first.",
        authorsFound: 0,
        recommendationsFound: 0,
      };
    } else {
      const { results: feeds } = await db
        .prepare("SELECT id, title, site_url, url FROM feeds")
        .all<{ id: number; title: string; site_url: string | null; url: string }>();
      const result = await discoverAuthors(deps, profile, feeds, await excludedHosts(db));
      await saveSuggestions(db, result);
      outcome = {
        ok: true,
        detail:
          result.suggestions.length === 0
            ? `Looked at ${result.candidatesConsidered} publications, none matched closely enough.`
            : undefined,
        authorsFound: result.suggestions.length,
        recommendationsFound: result.recommendationsFound,
      };
    }
  } catch (err) {
    outcome = {
      ok: false,
      detail: err instanceof Error ? err.message : "Discovery failed",
      authorsFound: 0,
      recommendationsFound: 0,
    };
  }

  await db
    .prepare("INSERT INTO suggestion_runs (ok, detail, authors_found, recommendations_found) VALUES (?, ?, ?, ?)")
    .bind(outcome.ok ? 1 : 0, outcome.detail ?? null, outcome.authorsFound, outcome.recommendationsFound)
    .run();
  return outcome;
}

// Discovery makes a lot of outbound calls, so the scheduled run only does it once a day.
export async function discoveryIsDue(db: D1Database, hours = 24): Promise<boolean> {
  const last = await db
    .prepare(`SELECT ran_at FROM suggestion_runs WHERE ok = 1 AND ran_at > datetime('now', ?) LIMIT 1`)
    .bind(`-${hours} hours`)
    .first();
  return !last;
}
