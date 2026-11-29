import { ArtworkCandidate, ProviderContext } from "../types";
import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { originalLocale as tmdbLocale, readTmdbApiKey, resolveApiImageInventory } from "../animeunity/tmdb/api";
import { parseTmdbDetailsPage } from "../animeunity/tmdb/details";
import { fetchTmdbHtml } from "../animeunity/tmdb/http";
import { parseTmdbImageGallery } from "../animeunity/tmdb/images";
import { buildLocalePriority, buildLogoLocalePriority, languageCodeFromLocale, resolveOriginalLocale } from "../animeunity/tmdb/locales";
import { TmdbArtworkField, TmdbImageMetadata } from "../animeunity/tmdb/types";
import { fetchTvdbHtml } from "../animeunity/tvdb/http";
import { parseTvdbArtworkGrid } from "../animeunity/tvdb/parser";
import { ArtworkQuality, resizeTmdbArtwork } from "./artworkQuality";
import { CatalogIndex, withCatalogArtwork } from "./catalogIndex";
import { readStreamingUnityExternalIds, resolveStreamingUnityExternalIds } from "./externalMappings";
import { buildImageUrl, extractInertiaPage, extractTitleId, resolveCdnUrl } from "./utils";

type MediaType = "movie" | "series";
type Fields = Partial<Record<TmdbArtworkField, ArtworkCandidate>>;
type CachedField = { identity: string; listingIdentity?: string; expires: number; image?: ArtworkCandidate };
const artworkFields = {
  poster: { route: "posters", type: "poster" },
  background: { route: "backdrops", type: "backdrop" },
  logo: { route: "logos", type: "logo" },
} as const;
const day = 24 * 60 * 60 * 1000;

function originalLocale(language: unknown) {
  const key = typeof language === "string" ? language.trim().toLowerCase() : "";
  const locale = /^([a-z]{2})[-_]([a-z]{2})$/.exec(key);
  return locale ? `${locale[1]}-${locale[2].toUpperCase()}` : tmdbLocale(key) || resolveOriginalLocale(key);
}

function localesFor(field: TmdbArtworkField, original?: string) {
  if (field === "background") return ["xx-XX"];
  if (field === "logo") return buildLogoLocalePriority();
  return buildLocalePriority(original);
}

function selectTmdb(images: TmdbImageMetadata[], locale: string) {
  return images.find(image => image.language === languageCodeFromLocale(locale))?.url;
}

function providerImage(title: any, field: TmdbArtworkField, cdnUrl: string) {
  if (!Array.isArray(title?.images)) return undefined;
  const images = title.images.filter((image: any) =>
    String(image?.type || "").toLowerCase() === field);
  const candidates = field === "poster"
    ? images.filter((image: any) => originalLocale(image.lang)?.split("-")[0] === "it") : images;
  return candidates.map((image: unknown) => buildImageUrl(image, cdnUrl)).find(Boolean);
}

async function resolveTmdbImages(context: ProviderContext, id: number, type: MediaType,
  fields: TmdbArtworkField[], original?: string): Promise<Fields> {
  const media = type === "movie" ? "movie" : "tv";
  const apiKey = await readTmdbApiKey(context);
  const inventory = apiKey && await resolveApiImageInventory({providerContext: context, apiKey, id, type: media});
  const path = `/${media}/${id}`;
  if (!inventory && !original && fields.includes("poster")) {
    const html = await fetchTmdbHtml(context, path, "it-IT");
    if (html) original = resolveOriginalLocale(parseTmdbDetailsPage(html, context.cheerio, "it-IT")?.originalLanguageName);
  }
  const output: Fields = {};
  await Promise.all(fields.map(async field => {
    const {route, type: imageType} = artworkFields[field];
    for (const locale of localesFor(field, (inventory && inventory.originalLanguage) || original)) {
      const html = !inventory && await fetchTmdbHtml(context, `${path}/images/${route}`, locale);
      const images = inventory ? inventory.images[route]
        : html ? parseTmdbImageGallery(html, context.cheerio, imageType, "unknown") : [];
      const url = selectTmdb(images, locale);
      if (url) {
        output[field] = {source: "tmdb", url};
        return;
      }
    }
  }));
  return output;
}

// Bound concurrent enrichment across Home rows and search. Provider entry points
// receive the same context from Vega, so they can also reuse in-flight work.
type State = { running: number; waiting: Array<() => void>; pending: Map<string, Promise<Fields>> };
function artworkState(context: ProviderContext): State {
  const runtime = getProviderRuntimeCache(context);
  const key = "streamingunity:live-artwork:v1";
  let state = runtime.get(key) as State | undefined;
  if (!state) {
    state = {running: 0, waiting: [], pending: new Map()};
    runtime.set(key, state);
  }
  return state;
}

export async function resolveLiveArtwork({context, title, titleId, type, cdnUrl, fields, detailUrl, signal}: {
  context: ProviderContext; title: any; titleId: string; type: MediaType; cdnUrl: string;
  fields: TmdbArtworkField[]; detailUrl?: string; signal?: AbortSignal;
}): Promise<Fields> {
  if (!fields.length || signal?.aborted) return {};
  const {tmdbId} = readStreamingUnityExternalIds(title, type);
  const original = originalLocale(title?.original_language_code || title?.original_language);
  const identity = (item: any, field: TmdbArtworkField, cdn: string) => JSON.stringify([
    readStreamingUnityExternalIds(item, type),
    originalLocale(item?.original_language_code || item?.original_language), providerImage(item, field, cdn),
  ]);
  const hydrate = !!detailUrl && !tmdbId;
  const storageKey = "streamingunity:live-artwork:v1:" + titleId;
  const read = (): Partial<Record<TmdbArtworkField, CachedField>> => {
    try { return JSON.parse(context.cache?.getString(storageKey) || "{}") ?? {}; }
    catch { return {}; }
  };
  const fieldIdentity = (field: TmdbArtworkField) => identity(title, field, cdnUrl);
  const saved = read();
  const result: Fields = {};
  const missing = fields.filter(field => {
    const record = saved[field];
    if (!record || record.expires <= Date.now() || (record.identity !== fieldIdentity(field) &&
        (!hydrate || record.listingIdentity !== fieldIdentity(field)))) return true;
    result[field] = record.image;
    return false;
  });
  if (!missing.length) return result;

  const state = artworkState(context);
  const pendingKey = JSON.stringify([titleId, hydrate, missing.map(field => [field, fieldIdentity(field)])]);
  let pending = state.pending.get(pendingKey);
  if (!pending) {
    pending = (async () => {
      if (state.running < 4) state.running++;
      else await new Promise<void>(resolve => state.waiting.push(resolve));
      try {
        let metadata = title;
        let artworkCdn = cdnUrl;
        if (hydrate) {
          const response = await context.axios.get(detailUrl, {
            headers: {...context.commonHeaders, Referer: detailUrl}, timeout: 6500,
          }).catch(() => undefined);
          const props = typeof response?.data === "string"
            ? extractInertiaPage(response.data, context.cheerio)?.props : undefined;
          if (String(props?.title?.id) === titleId) {
            metadata = {...title, ...props.title};
            artworkCdn = resolveCdnUrl(props, detailUrl, cdnUrl);
          }
        }
        const ids = readStreamingUnityExternalIds(metadata, type);
        const local = Object.fromEntries(missing.map(field => [field, providerImage(metadata, field, artworkCdn)]));
        const originalLanguage = originalLocale(metadata.original_language_code || metadata.original_language) || original;
        const selected = ids.tmdbId
          ? await resolveTmdbImages(context, ids.tmdbId, type, missing, originalLanguage).catch(() => ({} as Fields)) : {};
        if (missing.includes("logo") && !selected.logo && local.logo) {
          selected.logo = {source: "provider", url: local.logo};
        }
        const remaining = missing.filter(field => !selected[field]);
        const tvdb = remaining.length && (ids.tvdbId || (await resolveStreamingUnityExternalIds({
          providerContext: context, title: metadata, type, needTvdb: true,
        }).catch(() => undefined))?.tvdbId);
        // Cinema accepts TVDB artwork in any language. The anime resolver
        // restricts languages, so read the grid directly to retain its order.
        const fallback = tvdb ? await fetchTvdbHtml(context, type === "movie"
          ? `/dereferrer/movie/${tvdb}` : `/?id=${tvdb}&tab=series`).catch(() => undefined) : undefined;
        const tvdbRoot = fallback && context.cheerio.load(fallback.html);
        for (const field of remaining) {
          const url = fallback && parseTvdbArtworkGrid(fallback.html, context.cheerio, field, tvdbRoot)[0]?.url;
          if (url) selected[field] = {source: "tvdb", url};
          else if (local[field]) selected[field] = {source: "provider", url: local[field]};
        }
        const current = read();
        for (const field of missing) {
          const image = selected[field];
          const resolvedIdentity = identity(metadata, field, artworkCdn);
          current[field] = {identity: resolvedIdentity, image,
            listingIdentity: hydrate ? fieldIdentity(field) : current[field]?.identity === resolvedIdentity
              ? current[field]?.listingIdentity : undefined,
            expires: Date.now() + (image?.source === "tmdb" ? day : 10 * 60 * 1000)};
        }
        try { context.cache?.setString(storageKey, JSON.stringify(current)); } catch { /* Storage is optional. */ }
        return selected;
      } finally {
        const next = state.waiting.shift();
        if (next) next();
        else state.running--;
      }
    })().finally(() => state.pending.delete(pendingKey));
    state.pending.set(pendingKey, pending);
  }
  return {...result, ...await pending};
}

export async function applyArtworkToCard<T extends { link: string; title: string; image?: string }>(
  item: T, source: {title: any; cdnUrl: string} | undefined, context: ProviderContext,
  catalog: CatalogIndex | undefined, quality?: ArtworkQuality, signal?: AbortSignal,
): Promise<T> {
  const titleId = extractTitleId(item.link);
  if (!catalog || !titleId || !source || catalog.cards?.has(titleId) || catalog.titles.has(titleId)) {
    return withCatalogArtwork(item, catalog, quality);
  }
  const selected = await resolveLiveArtwork({context, ...source, titleId, signal,
    detailUrl: item.link,
    type: String(source.title.type).toLowerCase() === "tv" ? "series" : "movie", fields: ["poster"]});
  const image = selected.poster;
  return {...item, image: (image?.source === "tmdb" ? resizeTmdbArtwork(image.url, "poster", quality) : image?.url) ?? ""};
}
