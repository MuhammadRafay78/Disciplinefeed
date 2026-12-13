// Turning YouTube captions into something readable.
//
// Captions arrive as a few hundred fragments of two or three words each, cut on timing rather than
// on sense. Dumped straight into the reader that's an unreadable wall, so the work here is putting
// the sentences back together and grouping them into paragraphs — the point of the whole feature is
// reading an episode in the same way as an article, including pulling lines out of it into a script.
//
// Auto-generated captions carry no punctuation or speaker labels, so paragraph breaks are inferred
// from pauses in the audio, which is the only structural signal the timing data actually gives.

import { decodeEntities } from "./parse";

export interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  name?: string;
  // Auto-generated ("asr") captions are worse than a human transcript, so they're a last resort.
  isAutomatic: boolean;
}

export interface CaptionSegment {
  start: number;
  duration: number;
  text: string;
}

// Pulls a JSON object out of a page by scanning for its matching close brace. A regex can't do this
// safely: the player response is megabytes of nested JSON containing braces inside strings.
export function extractJsonObject(source: string, marker: string): string | null {
  const markerAt = source.indexOf(marker);
  if (markerAt === -1) return null;
  const start = source.indexOf("{", markerAt + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

const PLAYER_RESPONSE_MARKERS = ["ytInitialPlayerResponse =", 'ytInitialPlayerResponse":'];

export function captionTracksFrom(watchPageHtml: string): CaptionTrack[] {
  for (const marker of PLAYER_RESPONSE_MARKERS) {
    const raw = extractJsonObject(watchPageHtml, marker);
    if (!raw) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const tracks = parsed?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(tracks)) continue;
    return tracks
      .filter((track: any) => typeof track?.baseUrl === "string")
      .map((track: any) => ({
        baseUrl: track.baseUrl as string,
        languageCode: typeof track.languageCode === "string" ? track.languageCode : "",
        name: track.name?.simpleText ?? track.name?.runs?.[0]?.text,
        isAutomatic: track.kind === "asr" || track.vssId?.startsWith("a.") === true,
      }));
  }
  return [];
}

// A human-written English track beats an auto-generated one; any English beats none.
export function pickCaptionTrack(tracks: CaptionTrack[], language = "en"): CaptionTrack | null {
  const inLanguage = tracks.filter((t) => t.languageCode.toLowerCase().startsWith(language));
  const candidates = inLanguage.length > 0 ? inLanguage : tracks;
  if (candidates.length === 0) return null;
  return candidates.find((t) => !t.isAutomatic) ?? candidates[0];
}

// YouTube's timedtext XML: <text start="12.5" dur="3.2">some words</text>
export function parseTimedText(xml: string): CaptionSegment[] {
  const segments: CaptionSegment[] = [];
  const pattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const attrs = match[1];
    const start = Number(/\bstart="([\d.]+)"/.exec(attrs)?.[1] ?? NaN);
    const duration = Number(/\bdur="([\d.]+)"/.exec(attrs)?.[1] ?? 0);
    // Caption text is double-escaped: XML entities wrapping HTML entities.
    const text = decodeEntities(decodeEntities(match[2]))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || Number.isNaN(start)) continue;
    segments.push({ start, duration: Number.isFinite(duration) ? duration : 0, text });
  }
  return segments;
}

// Also accept the JSON caption format, which YouTube serves for ?fmt=json3.
export function parseJson3(body: string): CaptionSegment[] {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed?.events)) return [];
  const segments: CaptionSegment[] = [];
  for (const event of parsed.events) {
    const text = (event?.segs ?? [])
      .map((seg: any) => (typeof seg?.utf8 === "string" ? seg.utf8 : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const start = Number(event.tStartMs) / 1000;
    if (Number.isNaN(start)) continue;
    segments.push({ start, duration: Number(event.dDurationMs ?? 0) / 1000, text });
  }
  return segments;
}

export function parseCaptions(body: string): CaptionSegment[] {
  const trimmed = body.trimStart();
  return trimmed.startsWith("{") ? parseJson3(body) : parseTimedText(body);
}

// A gap this long between the end of one caption and the start of the next reads as a new thought.
const PARAGRAPH_GAP_SECONDS = 2;
// Long enough to be worth a break even without a pause, so a fast talker still gets paragraphs.
const MAX_PARAGRAPH_WORDS = 110;
// Auto-captions duplicate the tail of the previous fragment often enough to be worth removing.
const MAX_OVERLAP_WORDS = 6;

function dropRepeatedOverlap(previous: string, next: string): string {
  const previousWords = previous.split(" ");
  const nextWords = next.split(" ");
  const limit = Math.min(MAX_OVERLAP_WORDS, previousWords.length, nextWords.length);
  for (let size = limit; size > 1; size--) {
    const tail = previousWords.slice(-size).join(" ").toLowerCase();
    const head = nextWords.slice(0, size).join(" ").toLowerCase();
    if (tail === head) return nextWords.slice(size).join(" ");
  }
  return next;
}

export interface TranscriptParagraph {
  text: string;
  /** Seconds into the video that this paragraph starts, for linking back to the moment. */
  start: number;
}

export function paragraphsFrom(segments: CaptionSegment[]): TranscriptParagraph[] {
  const paragraphs: TranscriptParagraph[] = [];
  let current: string[] = [];
  let currentStart = 0;
  let words = 0;
  let previousEnd: number | null = null;
  let previousText = "";

  const flush = () => {
    const text = current.join(" ").replace(/\s+/g, " ").trim();
    if (text) paragraphs.push({ text, start: currentStart });
    current = [];
    words = 0;
  };

  for (const segment of segments) {
    const gap = previousEnd === null ? 0 : segment.start - previousEnd;
    const text = previousText ? dropRepeatedOverlap(previousText, segment.text) : segment.text;
    if (text) {
      // A real pause, or a paragraph that has run long, ends the current one.
      if (current.length > 0 && (gap >= PARAGRAPH_GAP_SECONDS || words >= MAX_PARAGRAPH_WORDS)) flush();
      // The first caption kept decides where the paragraph starts, so the link lands on the
      // sentence you can see rather than a little before it.
      if (current.length === 0) currentStart = Math.max(0, Math.floor(segment.start));
      current.push(text);
      words += text.split(" ").length;
      previousText = text;
    }
    previousEnd = segment.start + segment.duration;
  }
  flush();

  return paragraphs;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export interface Transcript {
  html: string;
  text: string;
  wordCount: number;
  automatic: boolean;
}

export function buildTranscript(segments: CaptionSegment[], options: { automatic: boolean; watchUrl?: string }): Transcript | null {
  const paragraphs = paragraphsFrom(segments);
  if (paragraphs.length === 0) return null;
  const text = paragraphs.map((p) => p.text).join("\n\n");
  const parts: string[] = [];
  if (options.automatic) {
    // Said once, at the top, so a mangled name later isn't a surprise.
    parts.push(
      '<p class="transcript-note"><em>Auto-generated captions: no speaker labels, and names are often misspelled.</em></p>',
    );
  }
  // data-t is the paragraph's place in the episode. The reader turns it into a link to that
  // second of the video; stored as plain seconds so nothing has to parse a formatted time.
  parts.push(...paragraphs.map((p) => `<p data-t="${p.start}">${escapeHtml(p.text)}</p>`));
  return {
    html: parts.join("\n"),
    text,
    wordCount: text.split(/\s+/).filter(Boolean).length,
    automatic: options.automatic,
  };
}
