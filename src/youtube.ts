// Listing a YouTube channel's episodes, and fetching one's captions.
//
// Two ways to list, because they trade setup against completeness:
//
//   * The Data API (needs a free API key in the YOUTUBE_API_KEY secret) pages through the whole
//     back catalogue. For a podcast with hundreds of episodes this is the only way to get all of
//     them.
//   * The channel's public Atom feed needs no key and no setup, but YouTube only puts the latest
//     15 videos in it.
//
// So the key is optional: without it the section still works and simply stays shallow.

import { XMLParser } from "fast-xml-parser";
import { decodeEntities } from "./parse";
import {
  buildTranscript,
  captionTracksFrom,
  parseCaptions,
  pickCaptionTrack,
  type Transcript,
} from "./transcript";

export interface YoutubeDeps {
  fetchText: (url: string) => Promise<string>;
  fetchJson: (url: string) => Promise<unknown>;
}

export interface YoutubeVideo {
  videoId: string;
  title: string;
  publishedAt?: string;
  description?: string;
}

export interface ChannelRef {
  channelId?: string;
  handle?: string;
  path?: string;
}

const CHANNEL_ID_PATTERN = /^UC[\w-]{22}$/;

// Accepts what someone would actually paste: a channel URL in any of its forms, a bare @handle,
// or a raw channel id.
export function parseChannelRef(input: string): ChannelRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (CHANNEL_ID_PATTERN.test(trimmed)) return { channelId: trimmed };
  if (trimmed.startsWith("@")) return { handle: trimmed };

  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (!/(^|\.)youtube\.com$/.test(url.hostname) && url.hostname !== "youtu.be") return null;

  const fromQuery = url.searchParams.get("channel_id");
  if (fromQuery && CHANNEL_ID_PATTERN.test(fromQuery)) return { channelId: fromQuery };

  const [first, second] = url.pathname.split("/").filter(Boolean);
  if (first === "channel" && second && CHANNEL_ID_PATTERN.test(second)) return { channelId: second };
  if (first?.startsWith("@")) return { handle: first };
  if ((first === "c" || first === "user") && second) return { path: `${first}/${second}` };
  return null;
}

export function channelFeedUrl(channelId: string): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
}

export function channelPageUrl(ref: ChannelRef): string {
  if (ref.channelId) return `https://www.youtube.com/channel/${ref.channelId}`;
  if (ref.handle) return `https://www.youtube.com/${ref.handle}`;
  return `https://www.youtube.com/${ref.path}`;
}

// The channel page embeds its own id; this is the no-key way to turn a handle into one.
export function channelIdFromPage(html: string): string | null {
  const patterns = [
    /"channelId"\s*:\s*"(UC[\w-]{22})"/,
    /"externalId"\s*:\s*"(UC[\w-]{22})"/,
    /channel\/(UC[\w-]{22})/,
  ];
  for (const pattern of patterns) {
    const found = pattern.exec(html)?.[1];
    if (found) return found;
  }
  return null;
}

const API_ROOT = "https://www.googleapis.com/youtube/v3";

export async function resolveChannelId(deps: YoutubeDeps, ref: ChannelRef, apiKey?: string): Promise<string> {
  if (ref.channelId) return ref.channelId;

  if (apiKey && ref.handle) {
    try {
      const data = (await deps.fetchJson(
        `${API_ROOT}/channels?part=id&forHandle=${encodeURIComponent(ref.handle)}&key=${encodeURIComponent(apiKey)}`,
      )) as { items?: Array<{ id?: string }> };
      const id = data.items?.[0]?.id;
      if (id && CHANNEL_ID_PATTERN.test(id)) return id;
    } catch {
      // Fall through to reading the channel page.
    }
  }

  const html = await deps.fetchText(channelPageUrl(ref));
  const id = channelIdFromPage(html);
  if (!id) throw new Error("Couldn't work out the channel id for that URL");
  return id;
}

const channelFeedParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", trimValues: true });

// YouTube's per-channel Atom feed. Carries the latest 15 videos and needs no key.
export function videosFromChannelFeed(xml: string): { title?: string; videos: YoutubeVideo[] } {
  const doc = channelFeedParser.parse(xml);
  const feed = doc?.feed;
  if (!feed) return { videos: [] };
  const entries = Array.isArray(feed.entry) ? feed.entry : feed.entry ? [feed.entry] : [];
  const videos: YoutubeVideo[] = [];
  for (const entry of entries) {
    const videoId = entry["yt:videoId"];
    if (typeof videoId !== "string" || !videoId) continue;
    const media = entry["media:group"] ?? {};
    videos.push({
      videoId,
      title: decodeEntities(String(entry.title ?? media["media:title"] ?? "Untitled episode")).trim(),
      publishedAt: entry.published ? new Date(String(entry.published)).toISOString() : undefined,
      description: media["media:description"] ? decodeEntities(String(media["media:description"])) : undefined,
    });
  }
  const title = feed.title ? decodeEntities(String(feed.title)).trim() : undefined;
  return { title, videos };
}

interface PlaylistItemsResponse {
  items?: Array<{
    snippet?: { title?: string; description?: string; publishedAt?: string };
    contentDetails?: { videoId?: string; videoPublishedAt?: string };
  }>;
  nextPageToken?: string;
}

// Pages through the channel's uploads playlist. The uploads playlist id is the channel id with its
// "UC" prefix swapped for "UU" — a documented, stable property, so it needs no extra call.
export async function listAllUploads(
  deps: YoutubeDeps,
  channelId: string,
  apiKey: string,
  maxVideos = 1000,
): Promise<YoutubeVideo[]> {
  const playlistId = `UU${channelId.slice(2)}`;
  const videos: YoutubeVideo[] = [];
  let pageToken: string | undefined;

  do {
    const url =
      `${API_ROOT}/playlistItems?part=snippet,contentDetails&playlistId=${encodeURIComponent(playlistId)}` +
      `&maxResults=50&key=${encodeURIComponent(apiKey)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const data = (await deps.fetchJson(url)) as PlaylistItemsResponse;
    for (const item of data.items ?? []) {
      const videoId = item.contentDetails?.videoId;
      if (!videoId) continue;
      const title = item.snippet?.title?.trim();
      // Deleted and private videos stay in the playlist with a placeholder title.
      if (!title || title === "Private video" || title === "Deleted video") continue;
      videos.push({
        videoId,
        title,
        publishedAt: item.contentDetails?.videoPublishedAt ?? item.snippet?.publishedAt,
        description: item.snippet?.description,
      });
      if (videos.length >= maxVideos) return videos;
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return videos;
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export class TranscriptUnavailable extends Error {
  constructor(public readonly reason: "no-captions" | "blocked" | "empty") {
    super(
      reason === "no-captions"
        ? "This episode has no captions available"
        : reason === "empty"
          ? "The caption track was empty"
          : "YouTube refused the caption request",
    );
    this.name = "TranscriptUnavailable";
  }
}

// Fetches and cleans one episode's transcript.
//
// Caption URLs are increasingly refused for requests from datacenter IPs, which is what a Worker
// has. That shows up as an empty or non-XML body rather than an HTTP error, so it's reported as a
// distinct reason: the episode is still worth keeping for its title and description.
export async function fetchTranscript(deps: YoutubeDeps, videoId: string): Promise<Transcript> {
  const page = await deps.fetchText(watchUrl(videoId));
  const tracks = captionTracksFrom(page);
  if (tracks.length === 0) throw new TranscriptUnavailable("no-captions");

  const track = pickCaptionTrack(tracks);
  if (!track) throw new TranscriptUnavailable("no-captions");

  // json3 is more reliably served than the legacy XML and is easier to parse.
  const separator = track.baseUrl.includes("?") ? "&" : "?";
  const body = await deps.fetchText(`${track.baseUrl}${separator}fmt=json3`);
  const segments = parseCaptions(body);
  if (segments.length === 0) throw new TranscriptUnavailable(body.trim() === "" ? "blocked" : "empty");

  const transcript = buildTranscript(segments, { automatic: track.isAutomatic, watchUrl: watchUrl(videoId) });
  if (!transcript) throw new TranscriptUnavailable("empty");
  return transcript;
}
