import { test } from "node:test";
import assert from "node:assert/strict";
import { ftsQuery } from "../src/search.ts";

test("words are ANDed, and the last one is a prefix so results narrow while typing", () => {
  assert.equal(ftsQuery("deep work"), '"deep" "work"*');
  assert.equal(ftsQuery("disc"), '"disc"*');
});

test("FTS5 operators are searched for literally, not obeyed", () => {
  assert.equal(ftsQuery("cats AND dogs"), '"cats" "AND" "dogs"*');
  assert.equal(ftsQuery("title:focus"), '"title" "focus"*');
  assert.equal(ftsQuery("a NEAR b"), '"a" "NEAR" "b"*');
});

test("a stray star or parenthesis can't reach the query language", () => {
  assert.equal(ftsQuery("work*"), '"work"*');
  assert.equal(ftsQuery("(focus OR drift)"), '"focus" "OR" "drift"*');
  assert.equal(ftsQuery("^start"), '"start"*');
});

test("a quoted run stays one phrase, and isn't prefix-matched", () => {
  assert.equal(ftsQuery('"deep work"'), '"deep work"');
  assert.equal(ftsQuery('discipline "deep work"'), '"discipline" "deep work"');
});

test("an unterminated quote is a phrase still being typed, not an error", () => {
  assert.equal(ftsQuery('"deep wor'), '"deep wor"');
});

test("a phrase followed by a word prefix-matches the word", () => {
  assert.equal(ftsQuery('"deep work" habi'), '"deep work" "habi"*');
});

test("punctuation inside and around words is dropped", () => {
  assert.equal(ftsQuery("  don't,  quit!  "), `"don't" "quit"*`);
  assert.equal(ftsQuery("e-mail"), '"e" "mail"*');
});

test("accented and non-Latin words survive", () => {
  assert.equal(ftsQuery("café"), '"café"*');
  assert.equal(ftsQuery("规律"), '"规律"*');
});

test("nothing searchable gives null, so the caller can say 'no results' rather than list everything", () => {
  assert.equal(ftsQuery(""), null);
  assert.equal(ftsQuery('"'), null);
  assert.equal(ftsQuery("   -- ??  "), null);
});

test("too many words are capped, and the cap drops the prefix match", () => {
  const query = ftsQuery(Array.from({ length: 20 }, (_, i) => `w${i}`).join(" "));
  assert.equal(query?.split(" ").length, 12);
  assert.doesNotMatch(query!, /\*/);
});
