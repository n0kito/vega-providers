import { runMetadataTask } from "./metadataTasks";
import { ProviderContext } from "../types";
import { readExternalCache, writeExternalCache } from "./externalCache";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";

const CINEMETA_BASE_URL = "https://v3-cinemeta.strem.io/meta";
const CINEMETA_TIMEOUT_MS = 10000;
const CINEMETA_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const CINEMETA_MISS_TTL_MS = 60 * 60 * 1000;
const CACHE_SCHEMA = "v2";

type CinemetaMetadata = {
  title?: string;
  logo?: string;
  poster?: string;
  background?: string;
  trailer?: string;
};

type CinemetaMetadataCacheEntry = {
  metadata: CinemetaMetadata;
  successful: boolean;
  trailerChecked?: boolean;
};

const normalizeHttpsUrl = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.trim() : "";
  return /^https:\/\//i.test(text) && text.length <= 2048 ? text : undefined;
};

function youtubeId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  let id = value.trim();
  if (/^[\w-]{11}$/.test(id)) return id;
  try {
    const url = new URL(id);
    if (url.protocol !== "https:" || url.username || url.password) return;
    if (url.hostname === "youtu.be") id = url.pathname.slice(1);
    else if (/^(?:www\.|m\.)?youtube\.com$/.test(url.hostname)) {
      id = url.searchParams.get("v") || /^\/embed\/([^/]+)$/.exec(url.pathname)?.[1] || "";
    } else return;
    return /^[\w-]{11}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export const parseCinemetaMetadata = (payload: any): CinemetaMetadata => {
  const meta = payload?.meta || {};
  const rawTitle = meta?.name;
  const trailers = Array.isArray(meta.trailers)
    ? meta.trailers.filter((item: any) => !item?.type || /^trailer$/i.test(item.type))
      .map((item: any) => item?.ytId || item?.source)
    : [];
  const streams = Array.isArray(meta.trailerStreams)
    ? meta.trailerStreams.map((item: any) => item?.ytId)
    : [];
  const trailerId = [...trailers, ...streams].map(youtubeId).find(Boolean);
  return {
    title:
      typeof rawTitle === "string" && rawTitle.trim()
        ? rawTitle.trim()
        : undefined,
    logo: normalizeHttpsUrl(meta?.logo),
    poster: normalizeHttpsUrl(meta?.poster),
    background: normalizeHttpsUrl(meta?.background),
    ...(trailerId ? {trailer: `https://www.youtube.com/watch?v=${trailerId}`} : {}),
  };
};

async function loadAnimeUnityCinemetaMetadata({
  providerContext,
  imdbId,
  isMovie,
  forTrailer = false,
}: {
  providerContext: ProviderContext;
  imdbId?: string;
  isMovie: boolean;
  forTrailer?: boolean;
}): Promise<CinemetaMetadata> {
  if (!imdbId || !/^tt\d+$/.test(imdbId)) return {};

  const type = isMovie ? "movie" : "series";
  const cacheKey = `animeunity:cinemeta:${CACHE_SCHEMA}:${type}:${imdbId}`;
  const cached = readExternalCache<CinemetaMetadataCacheEntry>(
    providerContext,
    cacheKey
  );
  const softTtl = (forTrailer ? cached?.value.metadata.trailer : cached?.value.successful)
    ? CINEMETA_SUCCESS_TTL_MS
    : CINEMETA_MISS_TTL_MS;
  if (cached && cached.ageMs <= softTtl && (!forTrailer || cached.value.trailerChecked)) {
    return cached.value.metadata;
  }

  const runtimeCache = getProviderRuntimeCache(providerContext);
  const pendingKey = `${cacheKey}:pending`;
  const existing = runtimeCache.get(pendingKey) as
    | Promise<CinemetaMetadata>
    | undefined;
  const request =
    existing ||
    Promise.resolve()
      .then(() => providerContext.axios.get(`${CINEMETA_BASE_URL}/${type}/${imdbId}.json`, {
        timeout: CINEMETA_TIMEOUT_MS,
        headers: { Accept: "application/json" },
      }))
      .then((response) => {
        const metadata = parseCinemetaMetadata(response?.data);
        writeExternalCache(providerContext, cacheKey, {
          metadata,
          successful: Object.values(metadata).some(Boolean),
          trailerChecked: true,
        } as CinemetaMetadataCacheEntry);
        return metadata;
      })
      .catch(() => cached?.value.metadata || {})
      .finally(() => runtimeCache.delete(pendingKey));
  if (!existing) runtimeCache.set(pendingKey, request);
  return request;
}

async function resolveAnimeUnityCinemetaMetadataUncached(
  args: Parameters<typeof loadAnimeUnityCinemetaMetadata>[0],
): Promise<{cinemetaTitle?: string; logo?: string; poster?: string; background?: string}> {
  const metadata = await loadAnimeUnityCinemetaMetadata(args);
  return {
    cinemetaTitle: metadata.title,
    logo: metadata.logo,
    poster: metadata.poster,
    background: metadata.background,
  };
}

export async function resolveAnimeUnityCinemetaTrailer(args: Omit<Parameters<typeof loadAnimeUnityCinemetaMetadata>[0], "forTrailer">) {
  return (await loadAnimeUnityCinemetaMetadata({...args, forTrailer: true})).trailer;
}

export function resolveAnimeUnityCinemetaMetadata(args: Parameters<typeof resolveAnimeUnityCinemetaMetadataUncached>[0]): ReturnType<typeof resolveAnimeUnityCinemetaMetadataUncached> {
  return runMetadataTask(args, "cinemeta", "artwork", episodeNumbers =>
    resolveAnimeUnityCinemetaMetadataUncached(args));
}
