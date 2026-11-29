import { ArtworkCandidate, ProviderContext } from "../types";
import { originalLocale as tmdbLocale, readTmdbApiKey, resolveApiImageInventory } from "../animeunity/tmdb/api";
import { parseTmdbDetailsPage } from "../animeunity/tmdb/details";
import { fetchTmdbHtml } from "../animeunity/tmdb/http";
import { parseTmdbImageGallery } from "../animeunity/tmdb/images";
import { buildLocalePriority, buildLogoLocalePriority, languageCodeFromLocale, resolveOriginalLocale } from "../animeunity/tmdb/locales";
import { TmdbArtworkField, TmdbImageMetadata } from "../animeunity/tmdb/types";

type MediaType = "movie" | "series";
type Fields = Partial<Record<TmdbArtworkField, ArtworkCandidate>>;

const artworkFields = {
  poster: { route: "posters", type: "poster" },
  background: { route: "backdrops", type: "backdrop" },
  logo: { route: "logos", type: "logo" },
} as const;

export function originalLocale(language: unknown) {
  const key = typeof language === "string" ? language.trim().toLowerCase() : "";
  const locale = /^([a-z]{2})[-_]([a-z]{2})$/.exec(key);
  return locale ? `${locale[1]}-${locale[2].toUpperCase()}` : tmdbLocale(key) || resolveOriginalLocale(key);
}

function localesFor(field: TmdbArtworkField, original?: string) {
  if (field === "background") return ["xx-XX"];
  if (field === "logo") return buildLogoLocalePriority();
  return buildLocalePriority(original);
}

function selectTmdb(images: TmdbImageMetadata[], locale: string, failedUrls: readonly string[]) {
  return images.find(image => image.language === languageCodeFromLocale(locale) && !failedUrls.includes(image.url))?.url;
}

export async function resolveTmdbImages(context: ProviderContext, id: number, type: MediaType,
  fields: TmdbArtworkField[], original?: string, failedUrls: readonly string[] = []): Promise<Fields> {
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
      const url = selectTmdb(images, locale, failedUrls);
      if (url) {
        output[field] = {source: "tmdb", url};
        return;
      }
    }
  }));
  return output;
}
