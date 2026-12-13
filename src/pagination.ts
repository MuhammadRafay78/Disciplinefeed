// Cursors for article lists. Opaque to the client: it just hands back whatever nextCursor the
// previous page returned, so the two shapes below can coexist on the same endpoint.
//
// The date-ordered list uses a keyset on (sort_at DESC, id DESC). A search is ordered by
// relevance, where a keyset has nothing stable to key on, so it counts off an offset instead.

export interface ArticleCursor {
  sortAt: string;
  id: number;
}

export function encodeCursor(sortAt: string, id: number): string {
  return `${sortAt}|${id}`;
}

export function decodeCursor(raw: string): ArticleCursor | null {
  const sep = raw.lastIndexOf("|");
  if (sep <= 0) return null;
  const sortAt = raw.slice(0, sep);
  const id = Number(raw.slice(sep + 1));
  if (!Number.isInteger(id) || id <= 0) return null;
  return { sortAt, id };
}

const OFFSET_PREFIX = "r:";
// Deep paging into a ranked search is pointless — nobody scrolls to the thousandth best match —
// and an unbounded offset makes SQLite walk the whole result set to find it.
const MAX_OFFSET = 1000;

export function encodeOffsetCursor(offset: number): string {
  return `${OFFSET_PREFIX}${offset}`;
}

/** Returns the offset, or null if the cursor isn't one of ours. */
export function decodeOffsetCursor(raw: string): number | null {
  if (!raw.startsWith(OFFSET_PREFIX)) return null;
  const offset = Number(raw.slice(OFFSET_PREFIX.length));
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) return null;
  return offset;
}
