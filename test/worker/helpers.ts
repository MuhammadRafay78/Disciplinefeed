// Shared setup for the route-level tests: a real local D1 built from schema.sql, plus a small
// request helper so tests read as HTTP calls rather than Worker plumbing.
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import schemaSql from "../../schema.sql?raw";
import worker from "../../src/index.ts";

// D1's exec() wants one statement per line, which schema.sql isn't, so statements are split here.
// A trigger body contains its own semicolons, so those end only at the trigger's END.
export function splitSql(sql: string): string[] {
  const withoutComments = sql.replace(/--[^\n]*/g, "");
  const statements: string[] = [];
  let current = "";
  let inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i];
    if (ch === "'") inString = !inString;
    if (ch === ";" && !inString) {
      const trimmed = current.trim();
      const isTrigger = /\bCREATE\s+TRIGGER\b/i.test(trimmed);
      if (!isTrigger || /\bEND$/i.test(trimmed)) {
        if (trimmed) statements.push(trimmed);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

const SCHEMA_STATEMENTS = splitSql(schemaSql);

// Tables are dropped rather than deleted from, so each test starts from the real schema and a
// test can't be affected by one that ran before it.
export async function resetDb(): Promise<D1Database> {
  const db = env.DB as D1Database;
  const { results } = await db
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','trigger') AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string; type: string }>();
  for (const { name, type } of results) {
    await db.exec(`DROP ${type === "trigger" ? "TRIGGER" : "TABLE"} IF EXISTS "${name}"`);
  }
  for (const statement of SCHEMA_STATEMENTS) await db.prepare(statement).run();
  return db;
}

export interface CallOptions {
  method?: string;
  body?: unknown;
}

// Calls the Worker the way Cloudflare does, waiting for anything it deferred with waitUntil.
export async function call(path: string, options: CallOptions = {}) {
  const init: RequestInit = { method: options.method ?? "GET" };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers = { "Content-Type": "application/json" };
  }
  const request = new Request(`https://df.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not every route returns JSON (OPML export); tests that need the body use `text`.
  }
  return { status: response.status, json, text, headers: response.headers };
}

// A feed with articles, so list/reader/search tests have something to work on.
export async function seedFeed(
  db: D1Database,
  articles: Array<{
    guid: string;
    title: string;
    url?: string | null;
    text?: string;
    html?: string;
    sortAt?: string;
    read?: boolean;
    saved?: boolean;
    progress?: number;
    author?: string;
    summary?: string;
  }>,
  feed: { url?: string; title?: string; kind?: string } = {},
): Promise<number> {
  const inserted = await db
    .prepare("INSERT INTO feeds (url, title, kind) VALUES (?, ?, ?) RETURNING id")
    .bind(feed.url ?? "https://example.test/feed", feed.title ?? "Example Feed", feed.kind ?? "rss")
    .first<{ id: number }>();
  const feedId = inserted!.id;
  for (const [index, article] of articles.entries()) {
    await db
      .prepare(
        `INSERT INTO articles (feed_id, guid, title, url, author, summary, content_html, content_text, sort_at, is_read, is_saved, progress)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        feedId,
        article.guid,
        article.title,
        article.url === null ? null : (article.url ?? `https://example.test/${article.guid}`),
        article.author ?? null,
        article.summary ?? null,
        article.html ?? null,
        article.text ?? "",
        article.sortAt ?? `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
        article.read ? 1 : 0,
        article.saved ? 1 : 0,
        article.progress ?? 0,
      )
      .run();
  }
  return feedId;
}
