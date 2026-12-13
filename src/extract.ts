// Pulling the body of an article out of a whole web page.
//
// Many feeds publish an excerpt and a "read more" link. This finds the real body on the page the
// link points at. It works on the HTML as a string rather than with HTMLRewriter, because picking
// a subtree means comparing candidates against each other, and a streaming rewriter only ever sees
// one element at a time. What comes out still goes through sanitizeHtml before it is stored.
//
// Nothing here imports another module, so it can be unit tested under plain node:test.

// Elements whose content must never count toward a score or end up in the body.
const DROP_TAGS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "form",
  "nav",
  "aside",
  "header",
  "footer",
  "figcaption",
  // The page's own <h1> is the article's title, which the reader already shows above the body;
  // left in, it reads as a duplicate and takes the drop cap meant for the first paragraph.
  "h1",
];

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

// Wrapper classes and ids that sites actually use for the body of a post. Substack's is
// "available-content"; the rest are the common WordPress/Ghost/Medium shapes.
const BODY_ATTR =
  /\b(?:post|entry|article|story|blog)[-_]?(?:content|body|text)\b|\bavailable-content\b|\bpostbody\b|\barticlebody\b|\bbody-?copy\b/i;

// A match on one of those is worth more than a bare <article>, which is worth more than <main>:
// the more specific the wrapper, the less page chrome comes with it.
const TIER_WRAPPER = 300;
const TIER_ARTICLE = 150;
const TIER_MAIN = 0;

// Below this a candidate is page furniture, not an article.
const MIN_CANDIDATE_CHARS = 200;

// Links are mostly navigation, so text inside them counts for less than prose.
const LINK_TEXT_DISCOUNT = 0.75;

// A feed body shorter than this is treated as an excerpt worth replacing.
export const SHORT_BODY_CHARS = 1500;

// What the page has to beat to be worth storing: half again as long, and longer by a margin that
// a slightly different boilerplate can't account for on its own.
const GAIN_RATIO = 1.5;
const GAIN_CHARS = 600;

export interface Extraction {
  html: string;
  text: string;
  chars: number;
}

interface Tag {
  name: string;
  attrs: string;
  start: number;
  end: number;
  closing: boolean;
}

// Attribute values can hold ">", so quoted runs are consumed whole rather than stopping at one.
// Built fresh per scan: these walks nest, and a shared regex would have them clobber each other's
// position.
const TAG_SOURCE = '<(/?)([a-zA-Z][\\w:-]*)((?:"[^"]*"|\'[^\']*\'|[^>"\'])*)/?>';

function* scanTags(html: string): Generator<Tag> {
  const re = new RegExp(TAG_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    yield {
      name: match[2].toLowerCase(),
      attrs: match[3],
      start: match.index,
      end: match.index + match[0].length,
      closing: match[1] === "/",
    };
  }
}

export function stripComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
}

/**
 * Removes the named elements along with their content. An element that is never closed takes only
 * its own tag, so one stray `<nav>` can't swallow the rest of the page.
 */
export function stripElements(html: string, tags: string[] = DROP_TAGS): string {
  const wanted = new Set(tags);
  const cuts: Array<[number, number]> = [];
  const open: Tag[] = [];
  for (const tag of scanTags(html)) {
    if (VOID_TAGS.has(tag.name)) continue;
    if (!wanted.has(tag.name)) continue;
    if (tag.closing) {
      // Close the most recent matching open tag, dropping anything left unclosed inside it.
      let at = -1;
      for (let i = open.length - 1; i >= 0; i -= 1) {
        if (open[i].name === tag.name) {
          at = i;
          break;
        }
      }
      if (at === -1) continue;
      const start = open[at];
      for (const stray of open.splice(at)) if (stray !== start) cuts.push([stray.start, stray.end]);
      cuts.push([start.start, tag.end]);
    } else {
      open.push(tag);
    }
  }
  for (const stray of open) cuts.push([stray.start, stray.end]);

  cuts.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of cuts) {
    if (start < at) continue; // already inside a cut
    parts.push(html.slice(at, start));
    at = end;
  }
  parts.push(html.slice(at));
  return parts.join("");
}

/** Visible text of an HTML fragment, entities decoded and whitespace collapsed. */
export function textOf(html: string): string {
  return decode(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

const NAMED = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["rsquo", "’"],
  ["lsquo", "‘"],
  ["ldquo", "“"],
  ["rdquo", "”"],
]);

function decode(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED.get(body.toLowerCase()) ?? whole;
  });
}

/** Text inside `<a>` elements, which counts for less than prose when scoring. */
function linkTextLength(html: string): number {
  let total = 0;
  let depth = 0;
  let from = 0;
  for (const tag of scanTags(html)) {
    if (tag.name !== "a") continue;
    if (tag.closing) {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0) total += textOf(html.slice(from, tag.start)).length;
    } else {
      if (depth === 0) from = tag.end;
      depth += 1;
    }
  }
  return total;
}

function tierOf(tag: Tag): number | null {
  if (BODY_ATTR.test(tag.attrs) || /itemprop\s*=\s*["']?articleBody/i.test(tag.attrs)) return TIER_WRAPPER;
  if (tag.name === "article") return TIER_ARTICLE;
  if (tag.name === "main") return TIER_MAIN;
  return null;
}

/** The index just past the element opened at `open`, or -1 if it is never closed. */
function endOfElement(html: string, open: Tag): number {
  if (VOID_TAGS.has(open.name)) return open.end;
  let depth = 0;
  for (const tag of scanTags(html)) {
    if (tag.start < open.start || tag.name !== open.name || VOID_TAGS.has(tag.name)) continue;
    if (tag.closing) {
      depth -= 1;
      if (depth === 0) return tag.start;
    } else {
      depth += 1;
    }
  }
  return -1;
}

/**
 * Finds the element on the page most likely to be the article body.
 *
 * Candidates are scored on how much prose they hold, discounting link text, with a bonus for how
 * specific the wrapper is. Returns null when nothing on the page looks like an article.
 */
export function extractArticle(pageHtml: string): Extraction | null {
  const clean = stripElements(stripComments(pageHtml));
  let best: (Extraction & { score: number }) | null = null;

  for (const tag of scanTags(clean)) {
    if (tag.closing || VOID_TAGS.has(tag.name)) continue;
    const tier = tierOf(tag);
    if (tier === null) continue;
    const end = endOfElement(clean, tag);
    if (end === -1) continue;

    const html = clean.slice(tag.end, end).trim();
    const text = textOf(html);
    if (text.length < MIN_CANDIDATE_CHARS) continue;

    const score = text.length - linkTextLength(html) * LINK_TEXT_DISCOUNT + tier;
    if (!best || score > best.score) best = { html, text, chars: text.length, score };
  }

  if (!best) return null;
  return { html: best.html, text: best.text, chars: best.chars };
}

/**
 * Whether a feed's copy of an article looks like an excerpt rather than the whole thing.
 *
 * Short bodies are the common case. A long one can still be cut, so the tail is checked for the
 * link or ellipsis that a truncating feed leaves behind.
 */
export function looksTruncated(contentText: string | null, contentHtml: string | null): boolean {
  const chars = (contentText ?? "").trim().length;
  if (chars < SHORT_BODY_CHARS) return true;
  const html = (contentHtml ?? "").trim();
  const tail = html.slice(-400);
  if (/\b(?:continue|keep)\s+reading\b|\bread\s+(?:the\s+)?(?:full|rest|more)\b|\bread\s+more\b/i.test(tail)) return true;
  return /(?:…|\.\.\.)\s*(?:<\/[a-zA-Z]+>\s*)*$/.test(html);
}

/** Whether a page's body is enough of an improvement on the feed's to be worth storing. */
export function isWorthStoring(extractedChars: number, feedChars: number): boolean {
  return extractedChars >= feedChars * GAIN_RATIO && extractedChars >= feedChars + GAIN_CHARS;
}

// How much of the feed's excerpt has to turn up in the page's body for them to be the same piece
// of writing. Not 1: a feed excerpt is often lightly rewritten, and the page may drop a pull quote.
const OVERLAP_RATIO = 0.6;
const OVERLAP_SAMPLE_WORDS = 40;

/**
 * Whether an extraction is plausibly the same article the feed gave an excerpt of.
 *
 * Scoring picks the biggest article-shaped block on the page, which on a page that isn't an
 * article at all (a redirect, an index, a login wall) can be navigation. Checking that the feed's
 * own words turn up in it catches that, where length alone can't.
 *
 * Returns true when the feed gave nothing to compare against, since then there is nothing to doubt.
 */
export function looksLikeSameArticle(extractedText: string, feedText: string | null): boolean {
  const sample = distinctiveWords(feedText ?? "").slice(0, OVERLAP_SAMPLE_WORDS);
  if (sample.length < 5) return true;
  const inPage = new Set(distinctiveWords(extractedText));
  const hits = sample.filter((word) => inPage.has(word)).length;
  return hits / sample.length >= OVERLAP_RATIO;
}

function distinctiveWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word.length > 4);
}
