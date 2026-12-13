// Finds authors you don't yet read, using the taste profile built from what you actually read.
//
// Two sources, best first:
//
//  1. The recommendation graph. Substack publications recommend each other, and a recommendation
//     from a writer you read closely is the strongest "you'll like this" signal available — it's
//     the writer's own judgement, not a keyword match. Seeded from the publications you engage
//     with most, so the better you know a writer, the more their taste counts.
//
//  2. Substack's category listings, the endpoint src/discoverSources.ts already uses in
//     production. Coarser, but it is known to work, so it's the floor this feature can't fall
//     below.
//
// IMPORTANT: the recommendation endpoints are not documented by Substack. The response shape is
// therefore read tolerantly (see publicationsFromJson) and every recommendation call is
// best-effort: if it 404s, changes shape or rate-limits, discovery carries on and the category
// path still produces suggestions. Candidate feeds are then fetched and parsed with the same
// proven feed code the rest of the app uses, and their recent articles scored against the profile.

import { parseFeed } from "./parse";
import { scoreAgainstProfile, type TasteProfile } from "./taste";

export interface CandidateAuthor {
  title: string;
  siteUrl: string;
  feedUrl: string;
  description?: string;
  origin: "recommendation" | "category";
  recommendedBy?: string;
}

export interface CandidateArticle {
  title: string;
  url: string;
  publishedAt?: string;
  summary?: string;
  score: number;
  matched: string[];
}

export interface SuggestionDeps {
  fetchJson: (url: string) => Promise<unknown>;
  fetchFeedXml: (url: string) => Promise<string>;
}

// Cloudflare counts every outbound call against a per-invocation subrequest budget, and Substack
// rate-limits Workers' shared egress IPs hard, so each run stays deliberately small.
export const MAX_SEED_PUBLICATIONS = 6;
export const MAX_CANDIDATE_FEEDS = 12;
export const MAX_ARTICLES_PER_AUTHOR = 4;
const MAX_CATEGORY_TERMS = 3;

export function normalizeHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "").toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function isSubstackFeedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

interface RawPublication {
  name?: unknown;
  subdomain?: unknown;
  custom_domain?: unknown;
  hero_text?: unknown;
  description?: unknown;
}

function sourceFromPublication(pub: RawPublication): Omit<CandidateAuthor, "origin"> | null {
  const subdomain = typeof pub.subdomain === "string" ? pub.subdomain.trim() : "";
  const customDomain = typeof pub.custom_domain === "string" ? pub.custom_domain.trim() : "";
  if (!subdomain && !customDomain) return null;
  const siteUrl = customDomain ? `https://${customDomain}` : `https://${subdomain}.substack.com`;
  const name = typeof pub.name === "string" && pub.name.trim() ? pub.name.trim() : subdomain || customDomain;
  const descriptionValue = [pub.hero_text, pub.description].find((v) => typeof v === "string" && v.trim());
  if (!isSubstackFeedUrl(siteUrl)) return null;
  return {
    title: name,
    siteUrl,
    feedUrl: `${siteUrl}/feed`,
    description: typeof descriptionValue === "string" ? descriptionValue.trim() : undefined,
  };
}

// Walks arbitrary JSON and pulls out anything publication-shaped, wherever it sits. Recommendation
// responses have been seen as a bare array, as { publications: [...] }, and as a list of wrappers
// like { publication: {...} }; reading the tree instead of one fixed path means a shape change
// doesn't silently return nothing.
export function publicationsFromJson(value: unknown, limit = 50): Array<Omit<CandidateAuthor, "origin">> {
  const found: Array<Omit<CandidateAuthor, "origin">> = [];
  const seen = new Set<string>();
  const queue: unknown[] = [value];
  let visited = 0;

  while (queue.length > 0 && found.length < limit && visited < 5000) {
    const node = queue.shift();
    visited++;
    if (Array.isArray(node)) {
      queue.push(...node);
      continue;
    }
    if (!node || typeof node !== "object") continue;

    const source = sourceFromPublication(node as RawPublication);
    if (source) {
      const host = normalizeHost(source.siteUrl);
      if (!seen.has(host)) {
        seen.add(host);
        found.push(source);
      }
      // A publication object can still hold nested ones (e.g. a recommendation's target), so keep
      // walking rather than stopping here.
    }
    for (const child of Object.values(node as Record<string, unknown>)) {
      if (child && typeof child === "object") queue.push(child);
    }
  }
  return found;
}

// The publications whose recommendations are worth asking for: the ones you read most, as ranked by
// the taste profile, limited to those that look like Substacks (only Substack exposes this graph).
export function seedPublications(
  profile: TasteProfile,
  feeds: Array<{ id: number; title: string; site_url: string | null; url: string }>,
): Array<{ title: string; siteUrl: string }> {
  const byId = new Map(feeds.map((f) => [f.id, f]));
  const seeds: Array<{ title: string; siteUrl: string }> = [];
  const seen = new Set<string>();
  for (const feed of profile.feeds) {
    const row = byId.get(feed.feedId);
    if (!row) continue;
    const base = row.site_url || row.url;
    const host = normalizeHost(base);
    if (!host.endsWith("substack.com") && !host.includes(".")) continue;
    if (seen.has(host)) continue;
    seen.add(host);
    try {
      const origin = new URL(base).origin;
      seeds.push({ title: row.title, siteUrl: origin });
    } catch {
      continue;
    }
    if (seeds.length >= MAX_SEED_PUBLICATIONS) break;
  }
  return seeds;
}

const RECOMMENDATION_PATHS = ["/api/v1/recommendations", "/api/v1/publication/recommendations"];

// Best-effort: any failure here just means fewer candidates, never a failed run.
async function recommendationsFrom(
  deps: SuggestionDeps,
  seed: { title: string; siteUrl: string },
): Promise<CandidateAuthor[]> {
  for (const path of RECOMMENDATION_PATHS) {
    try {
      const data = await deps.fetchJson(`${seed.siteUrl}${path}`);
      const publications = publicationsFromJson(data);
      if (publications.length > 0) {
        return publications.map((pub) => ({ ...pub, origin: "recommendation" as const, recommendedBy: seed.title }));
      }
    } catch {
      // Try the next shape, then give up on this seed.
    }
  }
  return [];
}

interface SubstackCategory {
  id: number | string;
  name: string;
  slug: string;
  active?: boolean;
  subcategories?: SubstackCategory[];
}

const FALLBACK_CATEGORY_SLUGS = ["health", "business", "philosophy", "education"];

function categoryIdsFor(categories: SubstackCategory[], terms: string[]): Array<number | string> {
  const ids = new Set<number | string>();
  for (const term of terms) {
    const needle = term.toLowerCase();
    for (const cat of categories) {
      if (cat.active === false) continue;
      const hit =
        cat.name.toLowerCase().includes(needle) ||
        (cat.subcategories ?? []).some((sub) => sub.name.toLowerCase().includes(needle));
      if (hit) ids.add(cat.id);
    }
  }
  if (ids.size === 0) {
    for (const cat of categories.filter((c) => FALLBACK_CATEGORY_SLUGS.includes(c.slug))) ids.add(cat.id);
  }
  return [...ids].slice(0, MAX_CATEGORY_TERMS);
}

async function categoryCandidates(deps: SuggestionDeps, profile: TasteProfile): Promise<CandidateAuthor[]> {
  try {
    const categories = (await deps.fetchJson("https://substack.com/api/v1/categories")) as SubstackCategory[];
    if (!Array.isArray(categories)) return [];
    // Single words only: Substack's categories are things like "Health", never "deep work".
    const terms = profile.terms
      .map((t) => t.term)
      .filter((t) => !t.includes(" "))
      .slice(0, 8);
    const ids = categoryIdsFor(categories, terms);
    const candidates: CandidateAuthor[] = [];
    for (const id of ids) {
      try {
        const page = await deps.fetchJson(`https://substack.com/api/v1/category/public/${id}/all?page=0`);
        for (const pub of publicationsFromJson(page)) candidates.push({ ...pub, origin: "category" });
      } catch {
        // One category failing shouldn't lose the others.
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

// Candidates you don't already read and haven't turned down, recommendations first.
export function filterCandidates(
  candidates: CandidateAuthor[],
  excludedHosts: Set<string>,
): CandidateAuthor[] {
  const seen = new Set<string>();
  const kept: CandidateAuthor[] = [];
  for (const candidate of [
    ...candidates.filter((c) => c.origin === "recommendation"),
    ...candidates.filter((c) => c.origin === "category"),
  ]) {
    const host = normalizeHost(candidate.siteUrl);
    if (!host || excludedHosts.has(host) || seen.has(host)) continue;
    seen.add(host);
    kept.push(candidate);
  }
  return kept;
}

export interface AuthorSuggestion {
  author: CandidateAuthor;
  score: number;
  articles: CandidateArticle[];
}

// Fetches a candidate's feed and keeps its best-matching recent articles. A candidate whose recent
// writing doesn't match the profile at all is dropped: being recommended isn't enough on its own.
export async function evaluateCandidate(
  deps: SuggestionDeps,
  candidate: CandidateAuthor,
  profile: TasteProfile,
): Promise<AuthorSuggestion | null> {
  let articles;
  try {
    const xml = await deps.fetchFeedXml(candidate.feedUrl);
    const parsed = parseFeed(xml);
    articles = parsed.articles;
    // Prefer the publication's own name over whatever the directory called it.
    if (parsed.title && parsed.title !== "Untitled feed") candidate = { ...candidate, title: parsed.title };
  } catch {
    return null;
  }

  const scored = articles
    .filter((article) => article.url)
    .map((article) => {
      const { score, matched } = scoreAgainstProfile({ title: article.title, summary: article.summary }, profile);
      return {
        title: article.title,
        url: article.url,
        publishedAt: article.publishedAt,
        summary: article.summary,
        score,
        matched,
      };
    })
    .filter((article) => article.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_ARTICLES_PER_AUTHOR);

  if (scored.length === 0) return null;
  // The author's score is their best piece plus a little credit for depth, so one strong match
  // beats nothing but a consistently relevant writer still rises.
  const best = scored[0].score;
  const depth = scored.slice(1).reduce((sum, a) => sum + a.score, 0) * 0.25;
  const recommendedBonus = candidate.origin === "recommendation" ? 1 : 0;
  return { author: candidate, score: Math.round((best + depth + recommendedBonus) * 100) / 100, articles: scored };
}

export interface DiscoveryResult {
  suggestions: AuthorSuggestion[];
  seedsUsed: number;
  candidatesConsidered: number;
  recommendationsFound: number;
}

export async function discoverAuthors(
  deps: SuggestionDeps,
  profile: TasteProfile,
  feeds: Array<{ id: number; title: string; site_url: string | null; url: string }>,
  excludedHosts: Set<string>,
): Promise<DiscoveryResult> {
  const seeds = seedPublications(profile, feeds);
  const fromRecommendations: CandidateAuthor[] = [];
  for (const seed of seeds) fromRecommendations.push(...(await recommendationsFrom(deps, seed)));

  const candidates = filterCandidates(
    [...fromRecommendations, ...(await categoryCandidates(deps, profile))],
    excludedHosts,
  ).slice(0, MAX_CANDIDATE_FEEDS);

  const suggestions: AuthorSuggestion[] = [];
  for (const candidate of candidates) {
    const evaluated = await evaluateCandidate(deps, candidate, profile);
    if (evaluated) suggestions.push(evaluated);
  }
  suggestions.sort((a, b) => b.score - a.score);

  return {
    suggestions,
    seedsUsed: seeds.length,
    candidatesConsidered: candidates.length,
    recommendationsFound: fromRecommendations.length,
  };
}
