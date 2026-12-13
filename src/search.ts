// Turning what someone types in the search box into an FTS5 query, and shaping what comes back.

// FTS5 has its own query language: bare input can be a syntax error (an odd quote, a stray `*`)
// or silently mean something else (`AND`, `NEAR`, `col:term`). Every word is wrapped as a phrase
// instead, so whatever is typed is searched for literally, and nothing can be injected.
const MAX_TERMS = 12;

// Markers around a match in an excerpt. Control characters, so they can't occur in real text and
// the client can escape the excerpt first and only then turn these into <mark>.
export const MATCH_OPEN = "\u0002";
export const MATCH_CLOSE = "\u0003";

/**
 * Builds an FTS5 MATCH expression from a search box.
 *
 * Words are ANDed. A `"quoted run"` stays a phrase, for hunting an exact line in a transcript.
 * The last word gets a prefix match, so results narrow sensibly while it is still being typed.
 *
 * Returns null when there is nothing searchable, which the caller treats as "no results" rather
 * than as "no filter" — a search for `"` should not quietly list everything.
 */
export function ftsQuery(input: string): string | null {
  const terms: string[] = [];
  let lastWasPhrase = false;

  // Pull out "quoted runs" first; what's left is split into bare words.
  const parts = input.split('"');
  for (const [index, part] of parts.entries()) {
    const quoted = index % 2 === 1;
    // An unterminated final quote is a phrase the user is still typing, not a syntax error.
    if (quoted) {
      const phrase = words(part).join(" ");
      if (phrase) {
        terms.push(`"${phrase}"`);
        lastWasPhrase = true;
      }
      continue;
    }
    for (const word of words(part)) {
      terms.push(`"${word}"`);
      lastWasPhrase = false;
    }
  }

  if (terms.length === 0) return null;
  const capped = terms.slice(0, MAX_TERMS);
  // Prefix-match the word still being typed. Never a phrase: "deep work"* would be a prefix on
  // the last word of the phrase, which isn't what quoting asked for.
  if (!lastWasPhrase && capped.length === terms.length) {
    capped[capped.length - 1] = `${capped[capped.length - 1]}*`;
  }
  return capped.join(" ");
}

function words(text: string): string[] {
  return text.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}
