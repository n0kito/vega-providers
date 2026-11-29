import { ProviderContext } from "../../types";
import { readTmdbApiKey, resolveApiTmdbTrailerKeys } from "./api";
import { parseTmdbVideosPage } from "./extended";
import { fetchTmdbHtml } from "./http";
import { TMDB_ENGLISH_LOCALE, TMDB_PRIMARY_LOCALE } from "./locales";
import { TmdbMediaType } from "./types";

export async function resolveTmdbTrailerKeys(
  context: ProviderContext, id: number, type: TmdbMediaType
): Promise<string[]> {
  const apiKey = await readTmdbApiKey(context);
  const path = `/${type}/${id}`;
  const groups = await Promise.all([TMDB_PRIMARY_LOCALE, TMDB_ENGLISH_LOCALE].map(async locale => {
    if (apiKey) {
      const keys = await resolveApiTmdbTrailerKeys(context, apiKey, path, locale);
      if (keys.length) return keys;
    }
    const html = await fetchTmdbHtml(context, `${path}/videos`, locale);
    return html ? parseTmdbVideosPage(html, context.cheerio, locale)
      .filter(video => /^youtube$/i.test(video.site) && /^trailer$/i.test(video.type || ""))
      .map(video => video.key)
      .filter(key => /^[\w-]{11}$/.test(key)) : [];
  }));
  return [...new Set(groups.flat())];
}
