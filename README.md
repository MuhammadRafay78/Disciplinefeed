# DisciplineFeed

A personal RSS reader for discipline, focus and self-improvement writing, plus a notebook (**My List**) for collecting snippets into short-form video scripts. Runs on Cloudflare Workers with a D1 database.

## Features

- Subscribe to any RSS/Atom feed or Substack (paste the site URL and the feed is found automatically). Feeds refresh every 30 minutes.
- **Rename** any subscription from the sidebar (✎); refreshes keep your name.
- Move subscriptions in or out with **Import / Export** (OPML, the format every RSS reader understands), next to the Subscriptions heading.
- Reader with reading progress, a **Continue Reading** list, saved articles, unread counts and mark-all-read.
- **Search** across everything you've read, ranked rather than listed by date. It stems, so
  searching `compounding` finds "compounds"; it prefix-matches the word you're still typing; and
  `"a quoted phrase"` stays a phrase, which is how you find one line in a two-hour transcript. A
  hit in a title outranks one buried in a body, and the excerpt marks the word that actually
  matched.
- A **reading streak** in the sidebar: consecutive days you've opened at least one article, plus the last 7 days at a glance.
- **Discover**: track topic keywords to surface the best-matching articles across your subscriptions, and find new Substacks for a topic.
- **For you**: authors you don't read yet, found from what you actually read. The app builds a
  taste profile from your behaviour — a line pulled into a script counts most, then saving, then
  finishing an article; opening something and leaving straight away counts against it — then asks
  the publications you read most who *they* recommend, fetches those feeds and ranks their recent
  articles against the profile. Each suggestion says who recommended it and which of your topics it
  matched. Subscribe or say "not interested" (which is remembered). It refreshes once a day, or on
  demand.
- **Full article text**: feeds that only publish an excerpt get filled in from the original page.
  Open one and the rest arrives while you read; the reader says where it came from. The feed's own
  copy is never overwritten, and a page that can't be read leaves the excerpt exactly as it was.
- **Podcasts**: read a YouTube channel instead of listening to it. Paste a channel URL or
  `@handle` (it comes pre-filled with **Founders**) and every episode becomes an ordinary article
  with its transcript, built from the channel's captions and broken into paragraphs on the pauses
  in speech, each one carrying the moment it starts at — click the timestamp in the margin to play
  the episode from that sentence. A line you pull into My List from an episode cites that moment
  too, so a script's sources point at the sentence rather than at a two-hour video. Episodes are
  searchable, readable offline, and behave like any other article. New episodes arrive with the normal 30-minute refresh; transcripts
  fill in behind them, a batch at a time. The card shows how far along that is, and an episode with
  no captions still opens with its description.
- **My List**: select text while reading and tap **+ Add to my list**, or jot your own notes. Drag snippets into order, check the word count and estimated speaking time, then **Copy all** (or download as Markdown) to get a script draft with a sources list. **Clear** empties a script, with Undo.
- **Multiple scripts**: keep a separate script per video. New snippets go to the script you last selected (the "+ Add to …" button names it, and it's the same on every device). Rename, duplicate (e.g. to cut a shorter version) or delete a script, and move a snippet between scripts.
- **Offline reading**: articles you've opened, plus everything Saved or in Continue Reading, stay readable without a connection, along with your lists and scripts. Changes still need a connection. Online, the app always loads fresh from the network, so a deploy shows up on the next reload.
- **Teleprompter**: read your My List script on camera. It scrolls at a words-per-minute pace you set, with a 3-2-1 countdown, tap or Space to pause, mirror mode for teleprompter glass, and keeps the phone screen awake while running.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `j` / `k` | Next / previous article |
| `o` | Open original in a new tab |
| `s` | Save / unsave |
| `m` | Mark read / unread |
| `/` | Search |
| `r` | Refresh all feeds |
| `Shift` + `A` | Mark all as read |
| `g` then `a` / `u` / `s` / `l` / `d` / `f` / `p` | Go to All / Unread / Saved / My List / Discover / For you / Podcasts |
| `?` | Show shortcuts |

In My List, focus a snippet's grip handle and press `↑` / `↓` to move it.

In the teleprompter: `Space` start/pause, `↑` / `↓` speed, `m` mirror, `r` back to the top, `Esc` close.

## Development

Requires Node 22.

```sh
npm install
npm run db:init:local      # creates a fresh local D1 schema from schema.sql
npm run dev                # http://localhost:8787
```

Checks (CI runs the same three):

```sh
npm run typecheck
npm run check:client
npm test
```

## Deploying

Merging to `main` deploys. Cloudflare **Workers Builds** is connected to this repository and
builds the `main` branch itself — there is no deploy secret in GitHub and no token to rotate.
Settings and build logs live in the Cloudflare dashboard under **Workers & Pages →
disciplinefeed → Settings → Builds**, and finished deploys are listed under **Deployments**.

CI still runs `typecheck`, `check:client` and `test` on every pull request, so a red branch is
visible before it merges. The deploy itself doesn't re-run them unless the build command on
Cloudflare does — setting that command to `npm ci && npm test && npx wrangler deploy` makes a
failing test block the deploy as well.

To deploy by hand instead:

```sh
npx wrangler login   # one-off, opens a browser
npm run deploy
```

Migrations are never run by a deploy. They're one-time and ordered, and re-running them would
fail on a duplicate column. Run them as below; the deployed app checks `/api/health` and shows
a banner naming any it's still missing.

### Database migrations

A **new** database only needs `schema.sql` (`npm run db:init:remote`). Don't run that on an existing database: it only creates what's missing from a blank slate, and fails on a database that still needs migrations.

An **existing** database needs each migration it hasn't had yet, in order, run right before deploying the code that uses it:

```sh
npx wrangler d1 execute disciplinefeed-db --remote --file=./migrations/<file>.sql
```

| Migration | Adds |
| --- | --- |
| `0002_add_reading_progress.sql` | Reading progress |
| `0003_add_topics.sql` | Discover topics |
| `0004_add_progress_updated_at.sql` | Continue Reading ordering |
| `0005_sort_at_and_conditional_get.sql` | Publish-date ordering, cheaper feed refreshes |
| `0006_highlight_position.sql` | Reordering in My List |
| `0007_article_text.sql` | Full-text search (older articles are indexed in the background, 50 per refresh) |
| `0008_reading_log.sql` | Reading streak |
| `0009_scripts.sql` | Multiple scripts (existing snippets become a script called "My List") |
| `0010_suggestions.sql` | Suggested authors and articles for **For you** |
| `0011_article_full_text.sql` | Full article text for feeds that only publish an excerpt |
| `0012_podcasts.sql` | **Podcasts**: YouTube channels and episode transcripts |
| `0013_search.sql` | Ranked search (FTS5). Indexes everything already stored as it runs |

These run with `d1 execute`, not `wrangler d1 migrations apply`, because the database predates migration tracking. Running one twice is harmless: it either does nothing or stops with a "duplicate column" error.

If the deployed database is missing a migration the code needs, the app shows a banner listing the exact commands to run (it checks `/api/health`).

**Adding a migration:** add the next-numbered file in `migrations/`, make the same change in `schema.sql` (`npm test` fails if a fresh `schema.sql` and the migration path ever differ), and add an entry to `REQUIRED_SCHEMA` in `src/index.ts` so the health check knows about it.

## Project layout

```
src/index.ts            API routes (Hono) and the scheduled refresh
src/feeds.ts            Fetching, autodiscovery, conditional GET, storing articles
src/parse.ts            RSS/Atom parsing and HTML sanitizing
src/discover.ts         Topic scoring for Discover
src/discoverSources.ts  Finding Substacks for a topic
src/taste.ts            Taste profile: engagement weighting and term scoring (pure)
src/suggest.ts          Finding new authors and ranking their articles (pure + fetch deps)
src/tasteStore.ts       The D1 side of the profile and suggestions
src/youtube.ts          Channel lookup, episode lists, caption fetching
src/transcript.ts       Turning captions into readable paragraphs (pure)
src/podcast.ts          The D1 side of podcasts: episodes as articles, transcript backfill
src/search.ts           Turning a search box into an FTS5 query (pure)
src/extract.ts          Finding the article body in a web page (pure)
src/fulltext.ts         Fetching and storing full text for truncated feeds
src/pagination.ts       Article list cursors
public/                 The web app (plain HTML/CSS/JS, no build step)
public/sw.js            Service worker for offline reading (network-first)
test/                   Unit tests for pure modules (node:test)
test/worker/            Route and integration tests (vitest, real workerd + D1)
```

Checks run as two suites: `npm run test:unit` for the pure modules, and `npm run test:worker`
for everything that needs a real Worker runtime — the API routes, the SQL they run, the
HTMLRewriter sanitizer, and the suggestion pipeline (with the network stubbed). `npm test` runs
both. A module that imports another `src/` module relatively belongs in `test/worker/`, because
Node's type stripping can't resolve extensionless imports.

### A note on search

`articles_fts` is a regular FTS5 table, not an external-content one, because what's indexed is a
computed value: the page's full text where there is one, otherwise the feed's copy — which is also
where an episode transcript lives. Three triggers keep it in step with `articles`, so no write
path has to remember the index exists. They fire on `title`, `author`, `content_text` and
`full_text` only, so reading an article (which writes `is_read` and `progress`) never touches it.

FTS5 has its own query language, where bare input can be a syntax error or quietly mean something
else (`AND`, `NEAR`, `title:x`). `ftsQuery` in `src/search.ts` wraps every word as a phrase, so
what you type is what's searched for and nothing can be injected; a `"quoted run"` survives as a
phrase, and the last word gets a prefix match.

Matches are marked with two control characters rather than HTML, so the client escapes the
excerpt first and only then turns them into `<mark>`. That also means the right word is marked:
the index stems, so searching `compounds` finds "compounding", which highlighting the raw query
would miss.

Ranked results can't use the `(sort_at, id)` keyset the date-ordered list pages by, so a search
pages by offset instead (`r:<n>` cursors, capped at 1000 — nobody scrolls to the thousandth best
match, and an unbounded offset makes SQLite walk the whole result set to find it).

### A note on full article text

Extraction works on the page's HTML as a string (`src/extract.ts`) rather than with HTMLRewriter,
because picking the body means comparing candidate blocks against each other and a streaming
rewriter only ever sees one element at a time. Candidates are the usual body wrappers
(`entry-content`, `available-content`, `itemprop="articleBody"`, …), then `<article>`, then
`<main>`; each is scored on how much prose it holds, discounting link text, with a bonus for how
specific the wrapper is. What wins still goes through `sanitizeHtml` before it is stored.

Two guards keep a bad extraction out of the database: it has to be half again as long as the
feed's copy **and** longer by 600 characters, and the feed's own words have to turn up in it. The
second catches the case length can't — a redirect, an index page or a paywall whose navigation is
the biggest article-shaped block on the page.

Every attempt is recorded in `full_status` (`ok`, `thin`, `error`), so a page that can't be read is
tried once rather than on every run. Clearing that column is what makes an article eligible again:

```sh
npx wrangler d1 execute disciplinefeed-db --remote \
  --command="UPDATE articles SET full_status = NULL, full_html = NULL, full_text = NULL WHERE id = 123"
```

### A note on YouTube transcripts

Episodes are stored as ordinary articles under an ordinary feed row marked `kind = 'youtube'`,
whose URL is the channel's Atom feed. The normal refresh then picks up new episodes with no
special case, and everything that works on an article — search, offline, progress, My List —
works on an episode for free.

Two things are worth knowing before you rely on it:

- **Captions can be refused.** YouTube increasingly blocks caption requests coming from
  datacenter IPs, which is what a Worker has. A refusal looks like an empty `200`, so it's
  recorded as `transcript_status = 'blocked'` rather than mistaken for a video with no captions.
  Either way the episode stays browsable with its description, and you can press **Fetch
  transcripts now** to retry a batch. This has not been exercised against YouTube from a deployed
  Worker — the sandbox this was built in can't reach `youtube.com`, so that path is covered by
  fixtures, not by a live call.
- **The back catalogue needs an API key.** A channel's Atom feed only carries its latest ~15
  videos. Without a key that's all you get, and the rest arrive as they're published. With one,
  **Import older episodes** walks the channel's uploads playlist and brings in everything:

  ```sh
  npx wrangler secret put YOUTUBE_API_KEY
  ```

  A free key from the Google Cloud console with the YouTube Data API v3 enabled is enough; a full
  back catalogue costs a handful of the daily quota. The button only appears when a key is set.

Auto-generated captions carry a short note at the top of the transcript saying so, because they
mis-hear names and have no punctuation of their own.

### A note on Substack's API

`src/discoverSources.ts` uses two endpoints that are stable and confirmed in production:
`/api/v1/categories` and `/api/v1/category/public/{id}/all`.

**For you** also tries the publication *recommendation* endpoints, which Substack does not
document. Those responses are parsed tolerantly (any publication-shaped object found anywhere in
the JSON), and every recommendation call is best-effort: if it 404s, changes shape or rate-limits,
discovery logs nothing and falls back to the category path, so the feature degrades instead of
breaking. If recommendations stop producing results, check `recommendations_found` on the latest
row in `suggestion_runs` — zero there, with suggestions still appearing, means the fallback is
carrying the feature.

## Privacy

There's no login: anyone who has the app's URL can use it. Keep the URL to yourself.
