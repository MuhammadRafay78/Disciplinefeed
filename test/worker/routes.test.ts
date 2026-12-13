// Route-level tests: the Worker's HTTP surface against a real local D1.
import { beforeEach, describe, expect, test } from "vitest";
import { call, resetDb, seedFeed, splitSql } from "./helpers.ts";

let db: D1Database;
beforeEach(async () => {
  db = await resetDb();
});

describe("health", () => {
  test("reports a fresh schema as complete", async () => {
    const res = await call("/api/health");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, missingMigrations: [] });
  });
});

describe("article list", () => {
  test("orders by sort_at and pages with an opaque cursor", async () => {
    await seedFeed(db, [
      { guid: "a", title: "Oldest", sortAt: "2026-01-01T00:00:00.000Z" },
      { guid: "b", title: "Middle", sortAt: "2026-02-01T00:00:00.000Z" },
      { guid: "c", title: "Newest", sortAt: "2026-03-01T00:00:00.000Z" },
    ]);

    const first = await call("/api/articles?limit=2");
    expect(first.json.articles.map((a: any) => a.title)).toEqual(["Newest", "Middle"]);
    expect(first.json.nextCursor).toBeTruthy();
    // The first page reports the newest id so mark-all-read can't sweep up later arrivals.
    expect(first.json.maxId).toBe(3);

    const second = await call(`/api/articles?limit=2&cursor=${encodeURIComponent(first.json.nextCursor)}`);
    expect(second.json.articles.map((a: any) => a.title)).toEqual(["Oldest"]);
    expect(second.json.nextCursor).toBeNull();
    // Only the first page carries maxId.
    expect(second.json.maxId).toBeUndefined();
  });

  test("rejects a malformed cursor instead of returning the first page again", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }]);
    const res = await call("/api/articles?cursor=not-a-cursor");
    expect(res.status).toBe(400);
  });

  test("filters by unread, saved and feed", async () => {
    const feedId = await seedFeed(db, [
      { guid: "a", title: "Read", read: true },
      { guid: "b", title: "Unread" },
      { guid: "c", title: "Saved", saved: true },
    ]);
    await seedFeed(db, [{ guid: "x", title: "Other feed" }], { url: "https://other.test/feed", title: "Other" });

    const unread = await call("/api/articles?unread=true");
    expect(unread.json.articles.map((a: any) => a.title).sort()).toEqual(["Other feed", "Saved", "Unread"]);

    const saved = await call("/api/articles?saved=true");
    expect(saved.json.articles.map((a: any) => a.title)).toEqual(["Saved"]);

    const scoped = await call(`/api/articles?feed_id=${feedId}`);
    expect(scoped.json.articles).toHaveLength(3);
  });

  test("in_progress returns partly-read articles, most recent first", async () => {
    await seedFeed(db, [
      { guid: "a", title: "Barely started", progress: 0.01 },
      { guid: "b", title: "Halfway", progress: 0.5 },
      { guid: "c", title: "Finished", progress: 0.99 },
    ]);
    await db.prepare("UPDATE articles SET progress_updated_at = datetime('now') WHERE guid = 'b'").run();
    const res = await call("/api/articles?in_progress=true");
    expect(res.json.articles.map((a: any) => a.title)).toEqual(["Halfway"]);
  });
});

describe("mark all read", () => {
  test("marks only articles that existed when the list was loaded, and can be undone", async () => {
    await seedFeed(db, [
      { guid: "a", title: "A" },
      { guid: "b", title: "B" },
    ]);
    const list = await call("/api/articles");
    const maxId = list.json.maxId;

    // An article that arrives after the user looked at the list.
    await db
      .prepare("INSERT INTO articles (feed_id, guid, title, url, content_text, sort_at) VALUES (1, 'late', 'Late', 'https://e.test/late', '', '2026-04-01T00:00:00.000Z')")
      .run();

    const marked = await call("/api/articles/mark-all-read", { method: "POST", body: { maxId } });
    expect(marked.json.marked).toBe(2);

    const stillUnread = await db.prepare("SELECT title FROM articles WHERE is_read = 0").all<{ title: string }>();
    expect(stillUnread.results.map((r) => r.title)).toEqual(["Late"]);

    const undone = await call("/api/articles/mark-unread", { method: "POST", body: { ids: marked.json.ids } });
    expect(undone.status).toBe(200);
    const unreadCount = await db.prepare("SELECT COUNT(*) AS n FROM articles WHERE is_read = 0").first<{ n: number }>();
    expect(unreadCount!.n).toBe(3);
  });

  test("requires maxId", async () => {
    const res = await call("/api/articles/mark-all-read", { method: "POST", body: {} });
    expect(res.status).toBe(400);
  });

  test("rejects non-integer ids", async () => {
    const res = await call("/api/articles/mark-unread", { method: "POST", body: { ids: [1, "2"] } });
    expect(res.status).toBe(400);
  });
});

describe("reader", () => {
  test("opening an article marks it read, logs the day once, and sanitizes on the way out", async () => {
    await seedFeed(db, [
      { guid: "a", title: "A", html: '<p onclick="steal()">Hi <a href="javascript:alert(1)">x</a></p><script>bad()</script>' },
    ]);

    const first = await call("/api/articles/1?day=2026-05-04");
    expect(first.status).toBe(200);
    // is_read is the state from before this fetch, so the client can fix its unread count.
    expect(first.json.is_read).toBe(0);
    expect(first.json.first_read_today).toBe(true);
    expect(first.json.content_html).not.toContain("onclick");
    expect(first.json.content_html).not.toContain("javascript:");
    expect(first.json.content_html).not.toContain("<script");

    const second = await call("/api/articles/1?day=2026-05-04");
    expect(second.json.is_read).toBe(1);
    // Already logged today, so the streak doesn't count it twice.
    expect(second.json.first_read_today).toBe(false);

    const log = await db.prepare("SELECT day FROM reading_log").all<{ day: string }>();
    expect(log.results).toEqual([{ day: "2026-05-04" }]);
  });

  test("peeking for offline use neither marks read nor touches the streak", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }]);
    const res = await call("/api/articles/1?peek=1&day=2026-05-04");
    expect(res.status).toBe(200);
    const row = await db.prepare("SELECT is_read FROM articles WHERE id = 1").first<{ is_read: number }>();
    expect(row!.is_read).toBe(0);
    const log = await db.prepare("SELECT COUNT(*) AS n FROM reading_log").first<{ n: number }>();
    expect(log!.n).toBe(0);
  });

  test("ignores an impossible day rather than logging it", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }]);
    await call("/api/articles/1?day=2026-02-31");
    const log = await db.prepare("SELECT COUNT(*) AS n FROM reading_log").first<{ n: number }>();
    expect(log!.n).toBe(0);
  });

  test("404s for an article that doesn't exist", async () => {
    expect((await call("/api/articles/999")).status).toBe(404);
  });
});

describe("feeds", () => {
  test("rename keeps the custom title and rejects an empty one", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }]);
    const ok = await call("/api/feeds/1", { method: "PATCH", body: { title: "  My   Name  " } });
    expect(ok.json.title).toBe("My Name");

    const empty = await call("/api/feeds/1", { method: "PATCH", body: { title: "   " } });
    expect(empty.status).toBe(400);

    const missing = await call("/api/feeds/999", { method: "PATCH", body: { title: "x" } });
    expect(missing.status).toBe(404);
  });

  test("listing reports unread counts per feed", async () => {
    await seedFeed(db, [
      { guid: "a", title: "A", read: true },
      { guid: "b", title: "B" },
    ]);
    const res = await call("/api/feeds");
    expect(res.json[0].unread_count).toBe(1);
  });

  test("deleting a feed removes its articles", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }]);
    await call("/api/feeds/1", { method: "DELETE" });
    const left = await db.prepare("SELECT COUNT(*) AS n FROM articles").first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  test("rejects a URL that isn't http(s)", async () => {
    const res = await call("/api/feeds", { method: "POST", body: { url: "javascript:alert(1)" } });
    expect(res.status).toBe(400);
  });

  test("exports OPML of every subscription", async () => {
    await seedFeed(db, [{ guid: "a", title: "A" }], { title: "Ryan & Co", url: "https://ryan.test/feed" });
    const res = await call("/api/opml");
    expect(res.headers.get("Content-Type")).toContain("opml");
    expect(res.text).toContain('xmlUrl="https://ryan.test/feed"');
    // Ampersands in a title must not break the XML.
    expect(res.text).toContain("Ryan &amp; Co");
  });
});

describe("scripts and snippets", () => {
  test("a fresh database gets one script, and snippets land in the selected one", async () => {
    const listed = await call("/api/scripts");
    expect(listed.json.scripts).toHaveLength(1);
    expect(listed.json.scripts[0].title).toBe("My List");

    const created = await call("/api/scripts", { method: "POST", body: { title: "Short version" } });
    expect(created.status).toBe(201);
    // Creating a script makes it current, so new snippets go there.
    await call("/api/highlights", { method: "POST", body: { text: "first line" } });
    const snippets = await call(`/api/highlights?script_id=${created.json.id}`);
    expect(snippets.json.map((h: any) => h.text)).toEqual(["first line"]);
  });

  test("snippets keep their order and can be reordered", async () => {
    await call("/api/highlights", { method: "POST", body: { text: "one" } });
    await call("/api/highlights", { method: "POST", body: { text: "two" } });
    const before = await call("/api/highlights");
    expect(before.json.map((h: any) => h.text)).toEqual(["one", "two"]);

    const ids = before.json.map((h: any) => h.id).reverse();
    await call("/api/highlights/order", { method: "PUT", body: { ids } });
    const after = await call("/api/highlights");
    expect(after.json.map((h: any) => h.text)).toEqual(["two", "one"]);
  });

  test("duplicating a script copies its snippets", async () => {
    await call("/api/highlights", { method: "POST", body: { text: "keep me" } });
    const scripts = await call("/api/scripts");
    const sourceId = scripts.json.currentId;

    const copy = await call(`/api/scripts/${sourceId}/duplicate`, { method: "POST" });
    expect(copy.status).toBe(201);
    expect(copy.json.snippet_count).toBe(1);
    expect(copy.json.title).toContain("(copy)");

    const copied = await call(`/api/highlights?script_id=${copy.json.id}`);
    expect(copied.json.map((h: any) => h.text)).toEqual(["keep me"]);
  });

  test("moving a snippet to another script puts it at the end", async () => {
    await call("/api/highlights", { method: "POST", body: { text: "a" } });
    const target = await call("/api/scripts", { method: "POST", body: { title: "Target" } });
    await call("/api/highlights", { method: "POST", body: { text: "already there" } });

    const source = await call("/api/highlights?script_id=1");
    const moved = await call(`/api/highlights/${source.json[0].id}`, {
      method: "PATCH",
      body: { scriptId: target.json.id },
    });
    expect(moved.json.scriptTitle).toBe("Target");

    const inTarget = await call(`/api/highlights?script_id=${target.json.id}`);
    expect(inTarget.json.map((h: any) => h.text)).toEqual(["already there", "a"]);
  });

  test("a snippet for a deleted script falls back to the current one instead of vanishing", async () => {
    const res = await call("/api/highlights", { method: "POST", body: { text: "orphan", scriptId: 9999 } });
    expect(res.status).toBe(201);
    expect(res.json.script_id).toBe((await call("/api/scripts")).json.currentId);
  });

  test("deleting a script removes its snippets", async () => {
    await call("/api/highlights", { method: "POST", body: { text: "gone" } });
    const id = (await call("/api/scripts")).json.currentId;
    await call(`/api/scripts/${id}`, { method: "DELETE" });
    const left = await db.prepare("SELECT COUNT(*) AS n FROM highlights").first<{ n: number }>();
    expect(left!.n).toBe(0);
    expect((await call(`/api/scripts/${id}`, { method: "DELETE" })).status).toBe(404);
  });

  test("bulk re-add restores a cleared script in order", async () => {
    const res = await call("/api/highlights/bulk", {
      method: "POST",
      body: { items: [{ text: "one" }, { text: "two" }, { text: "three" }] },
    });
    expect(res.status).toBe(201);
    const listed = await call("/api/highlights");
    expect(listed.json.map((h: any) => h.text)).toEqual(["one", "two", "three"]);
  });

  test("bulk rejects a batch where any snippet has no text", async () => {
    const res = await call("/api/highlights/bulk", { method: "POST", body: { items: [{ text: "ok" }, { text: "  " }] } });
    expect(res.status).toBe(400);
  });

  test("a script needs a name", async () => {
    const id = (await call("/api/scripts")).json.currentId;
    expect((await call(`/api/scripts/${id}`, { method: "PATCH", body: { title: " " } })).status).toBe(400);
  });
});

describe("topics", () => {
  test("keywords are lowercased and can't be tracked twice", async () => {
    const created = await call("/api/topics", { method: "POST", body: { keyword: "Deep Work" } });
    expect(created.json.keyword).toBe("deep work");
    expect((await call("/api/topics", { method: "POST", body: { keyword: "deep work" } })).status).toBe(409);
    expect((await call("/api/topics", { method: "POST", body: { keyword: " " } })).status).toBe(400);
  });
});

describe("sql helpers", () => {
  test("splitSql keeps a trigger body together", () => {
    const statements = splitSql(`
      CREATE TABLE a (x);
      CREATE TRIGGER t AFTER INSERT ON a BEGIN
        INSERT INTO a (x) VALUES (1);
        DELETE FROM a WHERE x = 2;
      END;
      CREATE TABLE b (y);
    `);
    expect(statements).toHaveLength(3);
    expect(statements[1]).toContain("DELETE FROM a WHERE x = 2");
    expect(statements[1].endsWith("END")).toBe(true);
  });
});
