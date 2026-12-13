// Builds a "taste profile" from what you actually did with articles, not what you subscribed to.
//
// The signal is behavioural and ranked by how much deliberate effort each action took: pulling a
// line into a script is the strongest thing you can say about a piece of writing, saving is next,
// finishing it is next, and opening something then bailing out in the first few percent is the one
// clear negative signal the app can see.
//
// Terms are scored by weighted frequency against how common they are across the whole library, so
// words that show up in everything you subscribe to ("the", but also "newsletter") fall away and
// the ones that actually separate what you read from what you skip rise to the top. Bigrams are
// kept as well as single words, because this domain is full of two-word ideas — "deep work",
// "delayed gratification", "cold plunge" — that mean little as separate words.

export interface EngagedArticle {
  id: number;
  feed_id: number;
  feed_title: string | null;
  title: string;
  author: string | null;
  text: string | null;
  is_saved: number;
  is_read: number;
  progress: number;
  snippet_count: number;
}

export interface BackgroundArticle {
  title: string;
  text: string | null;
}

export interface TasteTerm {
  term: string;
  weight: number;
}

export interface TasteFeed {
  feedId: number;
  title: string;
  score: number;
}

export interface TasteProfile {
  terms: TasteTerm[];
  feeds: TasteFeed[];
  authors: Array<{ name: string; score: number }>;
  counts: {
    engaged: number;
    snippets: number;
    saved: number;
    finished: number;
    bounced: number;
  };
}

// Words that carry no signal about taste: ordinary English, plus the furniture of newsletters.
const STOPWORDS = new Set(
  (
    "the a an and or but if then than that this these those there here when while for with without within into onto " +
    "from upon about above below under over again further once all any both each few more most other some such only " +
    "own same so too very can will just should now also not no nor out off down up what which who whom whose why how " +
    "is are was were be been being have has had having do does did doing would could may might must shall its it i me " +
    "my we our us you your he him his she her they them their as at by of on to in it's don't doesn't didn't isn't " +
    "aren't wasn't weren't won't wouldn't couldn't shouldn't can't cannot ever never always often sometimes much many " +
    "one two three first second next last get gets got getting go goes going went make makes made making take takes " +
    "taken taking come comes came let lets like likes liked want wants wanted need needs needed know knows knew thing " +
    "things way ways time times day days year years week weeks month months people person someone something anything " +
    "everything nothing really actually probably maybe perhaps quite rather even still yet because since though " +
    "although however therefore thus hence been new old good bad better best worse worst little big small long short " +
    "high low right left same different " +
    // Newsletter and web chrome that appears in almost every body.
    "read reads reading reader article articles post posts newsletter newsletters subscribe subscribed subscriber " +
    "subscribers substack email emails click here link links share shares shared comment comments reply replies " +
    "podcast episode listen watch video free paid pricing unsubscribe copyright rights reserved privacy policy terms " +
    "sponsor sponsored advertisement thanks thank hi hello hey dear friends everyone writes writing written wrote " +
    "author authors publication published publish image photo credit source sources via continue website site page " +
    "www http https com org net"
  ).split(" "),
);

const MIN_TERM_LENGTH = 3;
// Tokenizing is the only expensive part, so each body is read up to a bound rather than in full.
// The opening of an article is also the most on-topic part of it.
const MAX_CHARS_PER_ENGAGED = 4000;
const MAX_CHARS_PER_BACKGROUND = 1500;
// A two-word idea is more telling than either of its words, so it counts for more.
const BIGRAM_WEIGHT = 1.6;

function isMeaningfulWord(word: string): boolean {
  return word.length >= MIN_TERM_LENGTH && !STOPWORDS.has(word) && !/^\d+$/.test(word) && !/^'/.test(word);
}

export function tokenize(text: string, maxChars = MAX_CHARS_PER_ENGAGED): string[] {
  return text.slice(0, maxChars).toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(isMeaningfulWord);
}

// Single words, plus pairs of words that were genuinely next to each other in the text.
//
// Adjacency has to be checked against the original wording, not against the filtered word list:
// joining whatever survived the stopword filter turns "motivation is a liar" into "motivation
// liar" and "focus, discipline" into "focus discipline" — phrases the author never wrote, which
// then compete with real ones like "deep work". So only a single space between two kept words
// makes a pair; a dropped word, a comma or a line break ends the run.
export function termsFrom(text: string, maxChars = MAX_CHARS_PER_ENGAGED): string[] {
  // Capturing the separators keeps what sat between each pair of words.
  const parts = text.slice(0, maxChars).toLowerCase().split(/([^\p{L}\p{N}']+)/u);
  const terms: string[] = [];
  let previous: string | null = null;
  for (let i = 0; i < parts.length; i += 2) {
    const word = parts[i];
    if (!isMeaningfulWord(word)) {
      previous = null;
      continue;
    }
    terms.push(word);
    if (previous !== null && parts[i - 1] === " ") terms.push(`${previous} ${word}`);
    previous = word;
  }
  return terms;
}

// How strongly this article says "more like this". A line pulled into a script is the clearest
// endorsement the app can observe; opening something and leaving almost immediately is the clearest
// rejection. Everything else sits in between.
export function engagementWeight(article: {
  snippet_count: number;
  is_saved: number;
  is_read: number;
  progress: number;
}): number {
  let weight = 0;
  // Several snippets from one piece say more than one, but one article shouldn't define the profile.
  if (article.snippet_count > 0) weight += Math.min(article.snippet_count, 3) * 4;
  if (article.is_saved) weight += 3;
  if (article.progress >= 0.9) weight += 3;
  else if (article.progress >= 0.4) weight += 1.5;
  else if (article.is_read && article.progress < 0.1 && !article.is_saved && article.snippet_count === 0) {
    // Opened, barely scrolled, never saved or quoted: the one thing that reads as a clear no.
    weight -= 1;
  } else if (article.is_read) weight += 0.5;
  return weight;
}

function documentFrequencies(background: BackgroundArticle[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const doc of background) {
    const terms = termsFrom(`${doc.title}. ${doc.text ?? ""}`, MAX_CHARS_PER_BACKGROUND);
    for (const term of new Set(terms)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  return df;
}

export interface TasteOptions {
  maxTerms?: number;
  maxFeeds?: number;
  maxAuthors?: number;
}

export function buildTasteProfile(
  engaged: EngagedArticle[],
  background: BackgroundArticle[],
  options: TasteOptions = {},
): TasteProfile {
  const { maxTerms = 40, maxFeeds = 8, maxAuthors = 8 } = options;
  const df = documentFrequencies(background);
  const corpusSize = Math.max(background.length, 1);

  const termScores = new Map<string, number>();
  const feedScores = new Map<number, { title: string; score: number }>();
  const authorScores = new Map<string, number>();
  const counts = { engaged: 0, snippets: 0, saved: 0, finished: 0, bounced: 0 };

  for (const article of engaged) {
    const weight = engagementWeight(article);
    if (article.snippet_count > 0) counts.snippets += article.snippet_count;
    if (article.is_saved) counts.saved += 1;
    if (article.progress >= 0.9) counts.finished += 1;
    if (weight < 0) counts.bounced += 1;
    if (weight > 0) counts.engaged += 1;
    if (weight === 0) continue;

    // The title is the most deliberate summary of a piece, so it counts for more than the body.
    const contributions = new Map<string, number>();
    for (const term of termsFrom(article.title)) contributions.set(term, (contributions.get(term) ?? 0) + 3);
    for (const term of termsFrom(article.text ?? "")) contributions.set(term, (contributions.get(term) ?? 0) + 1);

    // Frequency within one article is dampened so a piece that repeats a word 40 times doesn't
    // outweigh forty articles that each mention it once.
    for (const [term, rawCount] of contributions) {
      const tf = 1 + Math.log(rawCount);
      const idf = Math.log(1 + corpusSize / (1 + (df.get(term) ?? 0)));
      const bigram = term.includes(" ") ? BIGRAM_WEIGHT : 1;
      termScores.set(term, (termScores.get(term) ?? 0) + weight * tf * idf * bigram);
    }

    if (weight > 0) {
      const feed = feedScores.get(article.feed_id) ?? { title: article.feed_title ?? "Unknown", score: 0 };
      feed.score += weight;
      feedScores.set(article.feed_id, feed);
      const author = article.author?.trim();
      if (author) authorScores.set(author, (authorScores.get(author) ?? 0) + weight);
    }
  }

  const terms = [...termScores]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxTerms)
    .map(([term, weight]) => ({ term, weight: round(weight) }));

  const feeds = [...feedScores]
    .map(([feedId, { title, score }]) => ({ feedId, title, score: round(score) }))
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, maxFeeds);

  const authors = [...authorScores]
    .map(([name, score]) => ({ name, score: round(score) }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxAuthors);

  return { terms, feeds, authors, counts };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

// Scores a candidate article (from a publication you don't subscribe to) against the profile, and
// reports which terms it matched so the UI can say why it was suggested.
export function scoreAgainstProfile(
  article: { title: string; summary?: string | null },
  profile: Pick<TasteProfile, "terms">,
): { score: number; matched: string[] } {
  if (profile.terms.length === 0) return { score: 0, matched: [] };
  const topWeight = profile.terms[0].weight || 1;
  const titleTerms = new Set(termsFrom(article.title));
  const summaryTerms = new Set(termsFrom(article.summary ?? "", 1200));

  let score = 0;
  const matched: string[] = [];
  for (const { term, weight } of profile.terms) {
    const inTitle = titleTerms.has(term);
    const inSummary = summaryTerms.has(term);
    if (!inTitle && !inSummary) continue;
    // Normalized so a score is comparable between profiles of different sizes.
    score += (weight / topWeight) * (inTitle ? 3 : 1);
    matched.push(term);
  }
  return { score: round(score), matched: matched.slice(0, 5) };
}
