import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCursor, decodeOffsetCursor, encodeCursor, encodeOffsetCursor } from "../src/pagination.ts";

test("cursor round-trips", () => {
  const raw = encodeCursor("2026-01-01T10:00:00.000Z", 42);
  assert.deepEqual(decodeCursor(raw), { sortAt: "2026-01-01T10:00:00.000Z", id: 42 });
});

test("malformed cursors are rejected", () => {
  for (const raw of ["", "bogus", "|5", "2026-01-01|abc", "2026-01-01|-3", "2026-01-01|1.5"]) {
    assert.equal(decodeCursor(raw), null, raw);
  }
});

test("offset cursors are told apart from keyset cursors", () => {
  assert.equal(decodeOffsetCursor(encodeOffsetCursor(30)), 30);
  assert.equal(decodeOffsetCursor(encodeOffsetCursor(0)), 0);
  // A keyset cursor must not read as an offset, and vice versa.
  assert.equal(decodeOffsetCursor(encodeCursor("2026-01-01T00:00:00Z", 7)), null);
  assert.equal(decodeCursor(encodeOffsetCursor(30)), null);
});

test("offset cursors refuse junk and refuse paging past where anyone looks", () => {
  assert.equal(decodeOffsetCursor("r:abc"), null);
  assert.equal(decodeOffsetCursor("r:-1"), null);
  assert.equal(decodeOffsetCursor("r:1.5"), null);
  assert.equal(decodeOffsetCursor("r:100000"), null);
  assert.equal(decodeOffsetCursor("30"), null);
});
