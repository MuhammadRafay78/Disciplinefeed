import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractArticle,
  isWorthStoring,
  looksTruncated,
  stripComments,
  stripElements,
  textOf,
} from "../src/extract.ts";

const prose = (n: number, word = "sentence") => Array.from({ length: n }, () => `<p>A ${word} of ordinary prose that runs on for a while.</p>`).join("");

test("textOf strips tags, decodes entities and collapses whitespace", () => {
  assert.equal(textOf("<p>Rock  &amp;\n roll &#8212; yes</p>"), "Rock & roll — yes");
  assert.equal(textOf("<p>caf&eacute;</p>"), "caf&eacute;"); // unknown entity is left alone
  assert.equal(textOf("<p>&#x2026;</p>"), "…");
});

test("stripComments removes comments and CDATA", () => {
  assert.equal(stripComments("<p>a</p><!-- hidden --><p>b</p>"), "<p>a</p><p>b</p>");
  assert.equal(stripComments("<p>a</p><![CDATA[x]]>"), "<p>a</p>");
});

test("stripElements removes an element and everything in it", () => {
  assert.equal(stripElements("<p>keep</p><nav>drop <a>me</a></nav><p>keep</p>"), "<p>keep</p><p>keep</p>");
});

test("stripElements handles nesting of the same tag", () => {
  assert.equal(stripElements("<p>a</p><aside>x<aside>y</aside>z</aside><p>b</p>"), "<p>a</p><p>b</p>");
});

test("an unclosed dropped tag takes only its own tag, not the rest of the page", () => {
  const out = stripElements("<nav><p>body that follows a broken nav</p>");
  assert.equal(out, "<p>body that follows a broken nav</p>");
});

test("stripElements leaves a stray closing tag alone", () => {
  assert.equal(stripElements("<p>a</p></nav><p>b</p>"), "<p>a</p></nav><p>b</p>");
});

test("a '>' inside an attribute value doesn't end the tag", () => {
  const html = `<nav data-x="a > b"><a>menu</a></nav><p>body</p>`;
  assert.equal(stripElements(html), "<p>body</p>");
});

test("extractArticle picks the wrapper class over the page's chrome", () => {
  const page = `<html><body>
    <nav><a href="/">Home</a><a href="/about">About</a></nav>
    <div class="post-content">${prose(12)}</div>
    <div class="sidebar"><a href="/x">Related</a></div>
  </body></html>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.match(found.html, /ordinary prose/);
  assert.doesNotMatch(found.html, /Related/);
});

test("extractArticle prefers a body wrapper to the <main> that contains it", () => {
  const page = `<main>
    <h1>Title</h1>
    <div class="entry-content">${prose(10)}</div>
    <section class="comments">${Array.from({ length: 30 }, () => '<a href="/u">reply</a>').join("")}</section>
  </main>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.doesNotMatch(found.html, /reply/);
});

test("extractArticle falls back to <article> when no wrapper class is used", () => {
  const page = `<body><article>${prose(10)}</article></body>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.match(found.html, /ordinary prose/);
});

test("extractArticle finds Substack's available-content", () => {
  const page = `<div class="single-post"><div class="body markup available-content">${prose(9)}</div></div>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.equal(found.chars, textOf(prose(9)).length);
});

test("extractArticle matches itemprop=articleBody", () => {
  const page = `<div itemprop="articleBody">${prose(8)}</div>`;
  assert.ok(extractArticle(page));
});

test("script and style content never counts toward the body", () => {
  const page = `<main><script>${"x".repeat(5000)}</script><div class="post-body">${prose(8)}</div></main>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.doesNotMatch(found.html, /xxxx/);
});

test("a link-heavy block loses to shorter prose", () => {
  const links = Array.from({ length: 40 }, (_, i) => `<a href="/p/${i}">An older post with a reasonably long title</a>`).join("");
  const page = `<div class="archive-content">${links}</div><div class="entry-content">${prose(6)}</div>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.match(found.html, /ordinary prose/);
});

test("extractArticle returns null when the page has no article-shaped block", () => {
  assert.equal(extractArticle("<body><div><p>Too short.</p></div></body>"), null);
  assert.equal(extractArticle(""), null);
});

test("extractArticle ignores a candidate that is never closed", () => {
  const page = `<main><article class="post-content">${prose(8)}`;
  assert.equal(extractArticle(page), null);
});

test("the page's own <h1> is dropped, since the reader shows the title itself", () => {
  const page = `<div class="post-content"><h1>Deciding once</h1>${prose(10)}</div>`;
  const found = extractArticle(page);
  assert.ok(found);
  assert.doesNotMatch(found.html, /<h1|Deciding once/);
  assert.match(found.html, /ordinary prose/);
});

test("looksTruncated: a short body is an excerpt", () => {
  assert.equal(looksTruncated("Three sentences, no more.", "<p>Three sentences, no more.</p>"), true);
});

test("looksTruncated: a long body is not, on its own", () => {
  const text = textOf(prose(60));
  assert.equal(looksTruncated(text, prose(60)), false);
});

test("looksTruncated: a long body with a 'continue reading' tail is", () => {
  const html = `${prose(60)}<p><a href="/x">Continue reading</a></p>`;
  assert.equal(looksTruncated(textOf(html), html), true);
});

test("looksTruncated: a long body trailing off in an ellipsis is", () => {
  const html = `${prose(60)}<p>and then the whole thing just…</p>`;
  assert.equal(looksTruncated(textOf(html), html), true);
});

test("looksTruncated: an ellipsis in the middle is not a cut", () => {
  const html = `<p>He paused… then carried on.</p>${prose(60)}`;
  assert.equal(looksTruncated(textOf(html), html), false);
});

test("looksTruncated: nothing at all counts as truncated", () => {
  assert.equal(looksTruncated(null, null), true);
});

test("isWorthStoring needs both a ratio and a margin over the feed's copy", () => {
  assert.equal(isWorthStoring(4000, 500), true);
  assert.equal(isWorthStoring(900, 800), false); // longer, but not by enough
  assert.equal(isWorthStoring(1300, 800), false); // clears the margin, not the ratio
  assert.equal(isWorthStoring(500, 4000), false);
});
