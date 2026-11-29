import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { TmdbArtworkField } from "../animeunity/tmdb/types";
import { resolveWikidataExternalIds } from "../animeunity/wikidata";
import { originalLocale, resolveTmdbImages } from "../utils/tmdbTitleArtwork";
import { stringValue } from "./pageData";
import { resolveTvdbArtworkMetadata } from "../animeunity/tvdb/artworkResolver";
import { ArtworkCandidate, ProviderContext } from "../types";

export type TitleIdentity = {
  type: "movie" | "series";
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  originalLanguage?: string;
};

export const artworkFields: TmdbArtworkField[] = ["poster", "background", "logo"];
type Artwork = Partial<Record<TmdbArtworkField, string>>;
type ArtworkCandidates = Partial<Record<TmdbArtworkField, ArtworkCandidate[]>>;

const externalId = (value: unknown) => {
  const id = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

export function readTitleIdentity(item: Record<string, unknown>): TitleIdentity {
  const imdbId = stringValue(item.imdbId);
  return {
    type: item.kind === "series" ? "series" : "movie",
    tmdbId: externalId(item.tmdbId),
    tvdbId: externalId(item.tvdbId),
    imdbId: /^tt\d+$/i.test(imdbId) ? imdbId : undefined,
    originalLanguage: stringValue(item.originalLanguage) || undefined,
  };
}

export function resolveMissingIds(context: ProviderContext, identity: TitleIdentity) {
  const {tmdbId, type, tvdbId, imdbId} = identity;
  let pending: ReturnType<typeof resolveWikidataExternalIds> | undefined;
  const lookup = () => tmdbId && (pending ||= resolveWikidataExternalIds({
    providerContext: context, type: type === "series" ? "tv" : "movie", tmdbId,
  }).catch(() => null));
  return {
    tvdb: async () => tvdbId || ((await lookup()) || undefined)?.tvdbId,
    imdb: async () => imdbId || ((await lookup()) || undefined)?.imdbId,
  };
}

type TmdbImages = Awaited<ReturnType<typeof resolveTmdbImages>>;
type ImageCache = Map<string, {expires: number; result: Promise<TmdbImages>}>;

function cachedTmdbImages(context: ProviderContext, identity: TitleIdentity, fields: TmdbArtworkField[], failedUrls: readonly string[]) {
  const {tmdbId, type, originalLanguage} = identity;
  if (!tmdbId || !fields.length) return Promise.resolve({} as TmdbImages);
  const runtime = getProviderRuntimeCache(context);
  const cacheKey = "altadefinizionez:tmdb-artwork";
  const cache: ImageCache = (runtime.get(cacheKey) as ImageCache | undefined) || new Map();
  runtime.set(cacheKey, cache);
  const key = JSON.stringify([tmdbId, type, originalLanguage, fields, failedUrls]);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.result;
  cache.delete(key);
  if (cache.size >= 512) cache.delete(cache.keys().next().value!);
  const entry = {
    expires: Infinity,
    result: resolveTmdbImages(context, tmdbId, type, fields, originalLocale(originalLanguage), failedUrls)
      .catch((): TmdbImages => ({}))
      .then(result => {
        entry.expires = Date.now() + (Object.keys(result).length ? 60 : 5) * 60_000;
        return result;
      }),
  };
  cache.set(key, entry);
  return entry.result;
}

export async function resolveArtwork(
  context: ProviderContext,
  identity: TitleIdentity,
  local: Artwork,
  fields: TmdbArtworkField[],
  failedUrls: readonly string[] = [],
  ids = resolveMissingIds(context, identity),
): Promise<ArtworkCandidates> {
  const missing = fields.filter(field => !local[field] || failedUrls.includes(local[field]!));
  const tmdb = await cachedTmdbImages(context, identity, missing, failedUrls);
  const tvdbFields = missing.filter(field => !tmdb[field]);
  const tvdbId = tvdbFields.length ? await ids.tvdb() : undefined;
  const tvdb = tvdbId ? await resolveTvdbArtworkMetadata({
    providerContext: context, mediaType: identity.type, tvdbId, fields: tvdbFields,
  }).catch(() => null) : undefined;

  const result: ArtworkCandidates = {};
  for (const field of fields) {
    const candidates: {source: ArtworkCandidate["source"]; url?: string}[] = [
      {source: "provider", url: local[field]},
      {source: "tmdb", url: tmdb[field]?.url},
      {source: "tvdb", url: tvdb?.[field]},
    ];
    result[field] = candidates.filter((candidate, index): candidate is ArtworkCandidate =>
      !!candidate.url && !failedUrls.includes(candidate.url) && candidates.findIndex(other => other.url === candidate.url) === index);
  }
  return result;
}
