import { ProviderContext } from "../types";
import { DEFAULT_HEADERS, TIMEOUTS } from "./config";
import { readInertia } from "./sourceOrigin";
import { legacyAliases } from "./cxLegacyAliases";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";

export type CxVideo = {
  id: number;
  language: string;
  is_hidden?: boolean;
  runtime?: number;
  has_timestamps?: boolean;
};

export type CxEpisode = {
  id: number;
  number: string;
  seq_number_start: number;
  seq_number_end: number;
  videos: CxVideo[];
  is_filler?: boolean;
  notices?: unknown[];
};

type CxInventory = {
  episodes: CxEpisode[];
  start: number;
  offset: number;
  total: number;
  tab_size: number;
};

type CxTitleSnapshot = {props: any; inventory: CxInventory};
type CxTitleCacheEntry = {
  pending: Promise<CxTitleSnapshot>;
  snapshot?: CxTitleSnapshot;
  expiresAt: number;
};

const CX_TITLE_CACHE_KEY = "animeunity:cx-title-snapshots";
const CX_TITLE_TTL_MS = 60_000;
const CX_TITLE_CACHE_LIMIT = 12;

export class CxInventoryChangedError extends Error {}

export const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export async function getCxJson(
  origin: string,
  path: string,
  context: ProviderContext,
  signal?: AbortSignal,
) {
  const response = await context.axios.get(origin + path, {
    headers: {...DEFAULT_HEADERS, Referer: origin + "/"},
    timeout: TIMEOUTS.LONG,
    signal,
  });
  return response.data;
}

function titlePath(animeId: number, slug: string, videoId?: number) {
  if (!isPositiveId(animeId) || (videoId !== undefined && !isPositiveId(videoId))) {
    throw new Error("Invalid AnimeUnity title or video");
  }
  return "/anime/" + animeId + "-" + encodeURIComponent(slug || "title") +
    (videoId === undefined ? "" : "/" + videoId);
}

export async function getCxTitle(
  origin: string,
  animeId: number,
  context: ProviderContext,
  slug = "",
  videoId?: number,
  signal?: AbortSignal,
) {
  const path = titlePath(animeId, slug, videoId);
  const response = await context.axios.get(origin + path, {
    headers: {...DEFAULT_HEADERS, Accept: "text/html", Referer: origin + "/"},
    timeout: TIMEOUTS.LONG,
    signal,
  });
  const page = readInertia(response.data, context);
  const anime = page?.props?.anime;
  const actual = new URL(response.request?.res?.responseUrl ||
    response.request?.responseURL || origin + titlePath(anime?.id, anime?.slug, videoId));
  if (page?.component !== "Anime" || !isPositiveId(anime?.id) || !anime.slug ||
      !/^https:$/.test(actual.protocol) || actual.origin !== origin ||
      actual.pathname.replace(/\/$/, "") !== titlePath(anime.id, anime.slug, videoId) ||
      (videoId !== undefined && page.props.video?.id !== videoId)) {
    throw new Error("Invalid AnimeUnity title response");
  }
  return page.props;
}

/** Share verified title data between independently bundled Info and episode modules. */
export function getCxTitleSnapshot(
  origin: string,
  animeId: number,
  context: ProviderContext,
  {slug = "", requiredEnd, stale, fresh = false}: {
    slug?: string; requiredEnd?: number; stale?: CxTitleSnapshot; fresh?: boolean;
  } = {},
): Promise<CxTitleSnapshot> {
  const runtime = getProviderRuntimeCache(context);
  const cache = (runtime.get(CX_TITLE_CACHE_KEY) as Map<string, CxTitleCacheEntry> | undefined)
    ?? new Map<string, CxTitleCacheEntry>();
  runtime.set(CX_TITLE_CACHE_KEY, cache);
  const key = `${origin}/${animeId}`;
  const cached = cache.get(key);
  const inventory = cached?.snapshot?.inventory;
  if (cached && (!cached.snapshot || (!fresh && cached.snapshot !== stale && cached.expiresAt > Date.now() &&
      (requiredEnd === undefined || !inventory || requiredEnd < inventory.offset + inventory.total)))) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.pending;
  }
  // Both the requested and canonical paths can point to the same snapshot.
  for (const [cachedKey, entry] of cache) {
    if (entry === cached) cache.delete(cachedKey);
  }

  const pending = getCxTitle(origin, animeId, context, slug).then(({
    anime, loadedEpisodes, relatedAnimes, recommendedAnimes,
  }) => {
    const snapshot = {
      props: {anime, loadedEpisodes, relatedAnimes, recommendedAnimes},
      inventory: readCxInventory(loadedEpisodes),
    };
    entry.snapshot = snapshot;
    entry.expiresAt = Date.now() + CX_TITLE_TTL_MS;
    const canonicalKey = `${origin}/${anime.id}`;
    if (cache.get(key) === entry && legacyAliases[animeId]?.[0] === anime.id && !cache.has(canonicalKey)) {
      cache.set(canonicalKey, entry);
    }
    for (const [cachedKey, cachedEntry] of cache) {
      if (cache.size <= CX_TITLE_CACHE_LIMIT) break;
      if (cachedEntry.snapshot && cachedEntry !== entry) cache.delete(cachedKey);
    }
    return snapshot;
  }).catch(error => {
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  });
  const entry: CxTitleCacheEntry = {pending, expiresAt: 0};
  cache.set(key, entry);
  return pending;
}

export function cxSlugFromLink(link: string): string {
  const raw = String(link).match(/\/anime\/\d+-([^/?#]+)/)?.[1] || "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function cxLanguageFromLink(link: string): string | undefined {
  const language = String(link).match(/[?&]audio=([a-z]{3})(?:[&#]|$)/i)?.[1];
  return language?.toLowerCase();
}

export const cxEpisodeLink = (animeId: number, episode: CxEpisode): string =>
  `animeunity:episode:${animeId}:${episode.id}:${Math.floor(episode.seq_number_start)}`;

export function parseCxEpisodeLink(link: string) {
  const match = /^animeunity:episode:([1-9]\d*):([1-9]\d*):(\d+)$/.exec(link);
  if (!match) return;
  const [animeId, groupId, start] = match.slice(1).map(Number);
  if (isPositiveId(animeId) && isPositiveId(groupId) && Number.isSafeInteger(start)) {
    return {animeId, groupId, start};
  }
}

export function cxLegacyLanguage(requestedId: number, currentId: number): string | undefined {
  const alias = legacyAliases[requestedId];
  return alias?.[0] === currentId ? alias[1] : undefined;
}

export function readCxInventory(raw: any): CxInventory {
  if (!Array.isArray(raw?.episodes) ||
      [raw.start, raw.offset, raw.total].some(n => !Number.isSafeInteger(n) || n < 0) ||
      !isPositiveId(raw.tab_size) || raw.tab_size > 1000 || raw.total > 100000) {
    throw new Error("Invalid AnimeUnity episode inventory");
  }
  for (const episode of raw.episodes) {
    if (!isPositiveId(episode?.id) || typeof episode.number !== "string" || !episode.number.trim() ||
        !Number.isFinite(episode.seq_number_start) || !Number.isFinite(episode.seq_number_end) ||
        episode.seq_number_start < 0 || episode.seq_number_end < episode.seq_number_start ||
        !Array.isArray(episode.videos) ||
        episode.videos.some((video: CxVideo) => !isPositiveId(video?.id) || !/^[a-z]{3}$/.test(video.language))) {
      throw new Error("Invalid AnimeUnity episode record");
    }
  }
  return raw;
}

/** Keep playback language distinct from the stable episode group. */
export function selectCxVideo(episode: CxEpisode, language?: string, includeListedEditions = false): CxVideo | undefined {
  const available = includeListedEditions ? episode.videos : episode.videos.filter(video => !video.is_hidden);
  return language
    ? available.find(video => video.language === language)
    : available.find(video => video.language === "jpn") ||
      available.find(video => video.language !== "ita") || available[0];
}

export async function getCxEpisodes(
  origin: string,
  animeId: number,
  initial: CxInventory,
  context: ProviderContext,
  start: number,
  end: number,
  signal?: AbortSignal,
  pageConcurrency = 1,
) {
  if (!initial.total) return [];
  const begin = Math.max(initial.offset, start);
  const last = Math.min(initial.offset + initial.total - 1, end);
  if (last < begin) return [];
  const records = new Map<number, CxEpisode>();
  const advance = Math.max(1, initial.tab_size - 12);
  const loadPage = async (cursor: number) => {
    const page = cursor === initial.start ? initial : readCxInventory(
      await getCxJson(origin, "/api/anime/" + animeId + "/episodes?start=" + cursor, context, signal),
    );
    if (page.start !== cursor || page.total !== initial.total ||
        page.offset !== initial.offset || page.tab_size !== initial.tab_size) {
      throw new CxInventoryChangedError("AnimeUnity changed the inventory during pagination");
    }
    return page;
  };
  let cursor = begin;
  while (cursor <= last) {
    const batch: Array<Promise<CxInventory>> = [];
    for (let i = 0; i < pageConcurrency && cursor <= last; i++) {
      batch.push(loadPage(cursor));
      cursor = cursor + initial.tab_size - 1 >= last ? last + 1 : cursor + advance;
    }
    // Let the batch settle before the caller can retry an inconsistent inventory.
    for (const result of await Promise.allSettled(batch)) {
      if (result.status === "rejected") throw result.reason;
      for (const episode of result.value.episodes) {
        if (episode.seq_number_end >= begin && episode.seq_number_start <= last) {
          const previous = records.get(episode.id);
          if (previous && JSON.stringify(previous) !== JSON.stringify(episode)) {
            throw new CxInventoryChangedError("AnimeUnity changed an episode during pagination");
          }
          records.set(episode.id, episode);
        }
      }
    }
  }
  return [...records.values()].sort((a, b) =>
    a.seq_number_start - b.seq_number_start || a.seq_number_end - b.seq_number_end || a.id - b.id);
}

function asRelated(anime: any) {
  return {...anime, imageurl: anime.images?.poster || anime.images?.cover,
    imageurl_cover: anime.images?.banner,
    dub: anime.variants?.some((variant: any) => variant.language === "ita")};
}

function normalizeTitleCards(entries: unknown, currentId: number) {
  if (!Array.isArray(entries)) return [];
  return Array.from(new Map(
    entries
      .filter(entry => isPositiveId(entry?.id) && entry.id !== currentId)
      .map(entry => [entry.id, asRelated(entry)]),
  ).values());
}

export function normalizeCxTitle(props: any, language?: string, includeTitleCards = true, unified = false) {
  const {anime} = props;
  const inventory = readCxInventory(props.loadedEpisodes);
  const tracks: Array<{language: string; status: string; episodes_count?: number; airing_day?: string}> =
    Array.isArray(anime.variants) ? anime.variants : [];
  const track = tracks.find((entry: any) => entry.language === language);
  const first = inventory.episodes[0];
  const active = track?.status || anime.default_status;
  return {
    ...asRelated(anime),
    status: active === "completed" ? "Terminato" : active === "dropped" ? "Droppato" :
      active === "ongoing" ? "In Corso" : active,
    date: anime.year,
    episodes_count: inventory.total ? inventory.offset + inventory.total - 1 : 0,
    studio: Array.isArray(anime.studios) ? anime.studios.map((studio: any) => studio.name).filter(Boolean).join(", ") : "",
    visite: anime.views,
    related: includeTitleCards ? normalizeTitleCards(props.relatedAnimes, anime.id) : [],
    recommendations: includeTitleCards ? normalizeTitleCards(props.recommendedAnimes, anime.id) : [],
    dub: language ? language === "ita" : tracks.length > 0 && tracks.every(track => track.language === "ita"),
    preferredAudio: language,
    sourceEpisodeCount: unified && inventory.start === inventory.offset && inventory.total <= inventory.tab_size
      ? new Set(inventory.episodes.filter(episode => episode.videos.length).map(episode => episode.id)).size
      : inventory.total,
    runtime: anime.episode_runtime > 0
      ? anime.episode_runtime * 60 : first?.videos.find(video => video.runtime)?.runtime,
  };
}
