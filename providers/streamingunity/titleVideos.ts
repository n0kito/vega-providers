import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { resolveTmdbTrailerKeys } from "../animeunity/tmdb/trailers";
import { TmdbMediaType } from "../animeunity/tmdb/types";
import { Info, ProviderContext } from "../types";

const youtubeKey = (value: unknown): string | undefined => {
  if (typeof value !== "string") return;
  const input = value.trim();
  if (/^[\w-]{11}$/.test(input)) return input;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    const key = url.hostname === "youtu.be" ? url.pathname.slice(1) :
      /^(?:www\.|m\.)?youtube\.com$/i.test(url.hostname)
        ? url.searchParams.get("v") || /^\/embed\/([^/]+)$/.exec(url.pathname)?.[1] : undefined;
    return key && /^[\w-]{11}$/.test(key) ? key : undefined;
  } catch (_) {
    return undefined;
  }
};

function trailerUrls(values: unknown[]): string[] {
  const keys = new Set(values.map(youtubeKey).filter((key): key is string => !!key));
  return [...keys].map(key => `https://www.youtube.com/watch?v=${key}`);
}

export function providerTrailerUrls(trailers: unknown): string[] {
  return Array.isArray(trailers) ? trailerUrls(trailers.map(trailer => trailer?.youtube_id)) : [];
}

export function buildHeroPreview(preview: any, pageUrl: string): Info["heroPreview"] {
  if (![true, 1, "1"].includes(preview?.is_viewable) ||
      typeof preview?.embed_url !== "string" || !/^\d+$/.test(String(preview?.video_id))) return;
  const videoId = Number(preview.video_id);
  if (!Number.isSafeInteger(videoId) || videoId <= 0) return;
  try {
    const embed = new URL(preview.embed_url, pageUrl);
    if (embed.protocol !== "https:" || !/^(?:www\.)?vixcloud\.(?:cc|co)$/i.test(embed.hostname) ||
        embed.username || embed.password || embed.port || embed.pathname !== `/embed/${videoId}`) return;
    const expires = Number(embed.searchParams.get("expires"));
    const zoom = Number(preview.zoom_factor);
    return {
      host: "vixcloud",
      embedUrl: embed.href,
      referer: pageUrl,
      videoId,
      // The site supplies Unix seconds in the public embed URL.
      ...(Number.isSafeInteger(expires) && expires > 0 ? {expiresAt: expires * 1000} : {}),
      ...(preview.zoom_factor != null && Number.isFinite(zoom) && zoom >= 0 ? {zoomFactor: zoom} : {}),
    };
  } catch (_) {
    return undefined;
  }
}

export async function tmdbTrailerUrls(
  context: ProviderContext, tmdbId: number | undefined, tmdbType: TmdbMediaType
): Promise<string[]> {
  return tmdbId ? trailerUrls(await resolveTmdbTrailerKeys(context, tmdbId, tmdbType)) : [];
}

type SupplementalInfo = {runtime?: string; trailers?: string[]};

export function resolveCinemetaSupplement(
  context: ProviderContext, imdbId: string, type: "movie" | "series"
): Promise<SupplementalInfo> {
  if (!/^tt\d+$/i.test(imdbId)) return Promise.resolve({});
  const cache = getProviderRuntimeCache(context);
  const key = `streamingunity:cinemeta-supplement:${type}:${imdbId}`;
  const cached = cache.get(key) as {result: Promise<SupplementalInfo>; expiresAt: number} | undefined;
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const entry = {
    expiresAt: Infinity,
    result: Promise.resolve().then(() => context.axios.get(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`, {
      timeout: 6000,
      headers: {Accept: "application/json"},
    })).then(({data}): SupplementalInfo => {
      const meta = data?.meta;
      const runtime = typeof meta?.runtime === "string" && /^[1-9]\d*\s*(?:min(?:utes)?|m)$/i.test(meta.runtime.trim())
        ? meta.runtime.trim() : undefined;
      const list = Array.isArray(meta?.trailers) ? meta.trailers.map((item: any) => item?.source) : [];
      const streams = Array.isArray(meta?.trailerStreams) ? meta.trailerStreams.map((item: any) => item?.ytId) : [];
      return {runtime, trailers: trailerUrls([...list, ...streams])};
    }).catch((): SupplementalInfo => ({})).then(result => {
      entry.expiresAt = Date.now() + (result.runtime || result.trailers?.length ? 3600000 : 300000);
      return result;
    }),
  };
  cache.set(key, entry);
  return entry.result;
}
