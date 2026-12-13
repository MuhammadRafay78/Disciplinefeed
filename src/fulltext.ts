// Filling in the full text of articles whose feed only published an excerpt.
//
// The feed's own copy is never touched: a page's body goes into its own columns, so a bad
// extraction can be cleared without losing what the feed gave. An attempt is recorded either way,
// so a page that can't be read is tried once rather than on every run.

import {
  extractArticle,
  isWorthStoring,
  looksLikeSameArticle,
  looksTruncated,
  SHORT_BODY_CHARS,
} from "./extract";
import { htmlToText, sanitizeHtml } from "./parse";

// Enough to keep up with a day's reading without making the scheduled run long; the reader
// fetches on demand for anything you open before its turn comes.
export const FULL_TEXT_PER_RUN = 6;

// Pages are much larger than feed entries, and a few sites stream something endless.
const MAX_PAGE_BYTES = 3_000_000;
const FETCH_TIMEOUT_MS = 12_000;

export type FullStatus = "ok" | "thin" | "error";

export interface FullTextDeps {
  fetchPage(url: string): Promise<string | null>;
}

export const liveFullTextDeps: FullTextDeps = {
  async fetchPage(url: string): Promise<string | null> {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        // A generic client name: the reader is personal, and nothing about who is running it
        // belongs in a request to someone else's site.
        "user-agent": "Mozilla/5.0 (compatible; RSS reader)",
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return null;
    if (!(res.headers.get("content-type") ?? "").includes("html")) return null;
    const body = await res.text();
    return body.length > MAX_PAGE_BYTES ? body.slice(0, MAX_PAGE_BYTES) : body;
  },
};

export interface CandidateArticle {
  id: number;
  url: string | null;
  content_html: string | null;
  content_text: string | null;
}

export interface BackfillResult {
  attempted: number;
  stored: number;
  thin: number;
  failed: number;
}

/**
 * Fetches one article's page and stores its body if it beats the feed's copy.
 *
 * Returns the status recorded. Every outcome is written, so nothing is retried on the next run.
 */
export async function fetchFullTextFor(
  db: D1Database,
  article: CandidateArticle,
  deps: FullTextDeps = liveFullTextDeps,
): Promise<FullStatus> {
  let status: FullStatus = "error";
  let html: string | null = null;
  let text: string | null = null;

  if (article.url) {
    try {
      const page = await deps.fetchPage(article.url);
      const found = page ? extractArticle(page) : null;
      if (found) {
        const feedChars = (article.content_text ?? "").trim().length;
        if (!isWorthStoring(found.chars, feedChars) || !looksLikeSameArticle(found.text, article.content_text)) {
          status = "thin";
        } else {
          html = await sanitizeHtml(found.html);
          text = htmlToText(html);
          // Sanitizing can cut a page down to very little — an "article" that was all embeds and
          // buttons. Re-check against the feed's copy rather than storing something worse.
          status = isWorthStoring(text.length, feedChars) ? "ok" : "thin";
          if (status === "thin") {
            html = null;
            text = null;
          }
        }
      }
    } catch {
      status = "error"; // a dead host, a timeout, a page that isn't HTML
    }
  }

  await db
    .prepare(
      `UPDATE articles SET full_html = ?, full_text = ?, full_status = ?,
         full_fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`,
    )
    .bind(html, text, status, article.id)
    .run();
  return status;
}

/**
 * Finds articles that still read as excerpts and fills them in, newest first — what you are most
 * likely to open next is worth having ready.
 */
export async function backfillFullText(
  db: D1Database,
  deps: FullTextDeps = liveFullTextDeps,
  limit = FULL_TEXT_PER_RUN,
): Promise<BackfillResult> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.url, a.content_html, a.content_text
       FROM articles a JOIN feeds f ON f.id = a.feed_id
       WHERE a.full_status IS NULL AND f.kind IS NOT 'youtube'
         AND LENGTH(COALESCE(a.content_text, '')) < ?
       ORDER BY a.sort_at DESC
       LIMIT ?`,
    )
    .bind(SHORT_BODY_CHARS, limit)
    .all<CandidateArticle>();

  const result: BackfillResult = { attempted: results.length, stored: 0, thin: 0, failed: 0 };
  // One at a time: these are other people's sites, and a batch of parallel page loads is rude.
  for (const article of results) {
    const status = await fetchFullTextFor(db, article, deps);
    if (status === "ok") result.stored += 1;
    else if (status === "thin") result.thin += 1;
    else result.failed += 1;
  }
  return result;
}

/**
 * Fills in one article on demand, for something opened before the scheduled run reached it.
 *
 * Does nothing if it has already been tried, or if the feed's copy doesn't look cut short.
 */
export async function fetchFullTextOnDemand(
  db: D1Database,
  id: number,
  deps: FullTextDeps = liveFullTextDeps,
): Promise<{ status: FullStatus | "skipped"; html: string | null }> {
  const article = await db
    .prepare("SELECT id, url, content_html, content_text, full_status, full_html FROM articles WHERE id = ?")
    .bind(id)
    .first<CandidateArticle & { full_status: string | null; full_html: string | null }>();
  if (!article) return { status: "skipped", html: null };
  if (article.full_status !== null) {
    return { status: article.full_status as FullStatus, html: article.full_html };
  }
  if (!looksTruncated(article.content_text, article.content_html)) {
    // Record it, so a complete article isn't reconsidered every time it's opened.
    await db.prepare("UPDATE articles SET full_status = 'thin' WHERE id = ?").bind(id).run();
    return { status: "skipped", html: null };
  }
  const status = await fetchFullTextFor(db, article, deps);
  if (status !== "ok") return { status, html: null };
  const row = await db.prepare("SELECT full_html FROM articles WHERE id = ?").bind(id).first<{ full_html: string }>();
  return { status, html: row?.full_html ?? null };
}
