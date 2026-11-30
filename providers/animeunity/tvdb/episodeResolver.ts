import { runMetadataTask } from "../metadataTasks";
import { ProviderContext } from "../../types";
import { readExternalCache, writeExternalCache } from "../externalCache";
import { getProviderRuntimeCache } from "../mappings/runtimeCache";
import { fetchTvdbHtml, TVDB_BASE_URL } from "./http";
import { extractTvdbEntityPath } from "./parser";

const CACHE_SCHEMA = "v3";
const SOFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEXT_LANGUAGE_PRIORITY = ["ita", "eng"];
const EPISODE_REQUEST_BATCH = 4;

type TvdbEpisodeFallback = {
  episodeNumber: number;
  title?: string;
  synopsis?: string;
  thumbnail?: string;
  titleLanguage?: string;
  synopsisLanguage?: string;
};

type TvdbEpisodeCacheValue = {
  episodes: TvdbEpisodeFallback[];
  sourceRevision?: string;
};

function cleanText(value: string): string | undefined {
  const text = value.replace(/\s+/g, " ").trim();
  return text || undefined;
}

function normalizeImageUrl(value?: string): string | undefined {
  const text = String(value || "").trim();
  return /^https:\/\/artworks\.thetvdb\.com\//i.test(text) ? text : undefined;
}

function parseSeasonEpisodeLinks(
  html: string,
  cheerio: any,
  seriesPath: string,
  seasonNumber: number,
): Array<{ episodeNumber: number; href: string }> {
  const $ = cheerio.load(html);
  const byNumber = new Map<number, Set<string>>();
  $('a[href*="/episodes/"]').each((_: number, element: any) => {
    const link = $(element);
    const href = String(link.attr("href") || "").trim()
      .replace(/^https:\/\/(?:www\.)?thetvdb\.com(?=\/)/i, "")
      .replace(/^\/index\.php\//, "/");
    if (!href.startsWith("/episodes/") && !href.startsWith(`${seriesPath}/episodes/`)) return;
    if (!/^\/(?:series\/[^/]+\/)?episodes\/\d+$/.test(href)) return;
    const code = /^S(\d+)E(\d+)\b/i.exec(link.closest("tr").find("td").first().text().trim());
    const explicitNumber = /^(?:Episode\s+)?(\d+)$/i.exec(link.text().trim());
    const episodeNumber = code ? Number(code[2]) : Number(explicitNumber?.[1]);
    if ((code && Number(code[1]) !== seasonNumber) || !Number.isSafeInteger(episodeNumber) || episodeNumber <= 0) return;
    const paths = byNumber.get(episodeNumber) || new Set<string>();
    paths.add(href);
    byNumber.set(episodeNumber, paths);
  });
  return Array.from(byNumber, ([episodeNumber, paths]) => ({episodeNumber, paths}))
    .flatMap(({episodeNumber, paths}) => paths.size === 1
      ? [{episodeNumber, href: Array.from(paths)[0]}]
      : []);
}

function parseEpisodePage(
  html: string,
  cheerio: any,
  episodeNumber: number
): TvdbEpisodeFallback {
  const $ = cheerio.load(html);
  const translations = new Map<string, { title?: string; synopsis?: string }>();

  $(".change_translation_text[data-language]").each((_: number, element: any) => {
    const container = $(element);
    const language = String(container.attr("data-language") || "")
      .trim()
      .toLowerCase();
    if (!TEXT_LANGUAGE_PRIORITY.includes(language)) return;
    translations.set(language, {
      title: cleanText(String(container.attr("data-title") || "")),
      synopsis: cleanText(container.find("p").first().text()),
    });
  });

  const titleLanguage = TEXT_LANGUAGE_PRIORITY.find(language => translations.get(language)?.title);
  const synopsisLanguage = TEXT_LANGUAGE_PRIORITY.find(language => translations.get(language)?.synopsis);
  const thumbnail = normalizeImageUrl(
    [
      ...html.matchAll(
        /https:\/\/artworks\.thetvdb\.com\/banners\/(?:v4\/episode\/[^"'\s<>]+|episodes\/\d+\/\d+\.(?:jpe?g|png|webp)\b)/gi
      ),
    ][0]?.[0]
  );

  return {
    episodeNumber,
    title: titleLanguage ? translations.get(titleLanguage)?.title : undefined,
    synopsis: synopsisLanguage ? translations.get(synopsisLanguage)?.synopsis : undefined,
    titleLanguage,
    synopsisLanguage,
    thumbnail,
  };
}

async function resolveTvdbEpisodeFallbacksUncached({
  providerContext,
  tvdbShowId,
  seasonNumber,
  episodeNumbers,
  sourceRevision,
}: {
  providerContext: ProviderContext;
  tvdbShowId?: number;
  seasonNumber?: number;
  episodeNumbers: number[];
  sourceRevision?: string;
}): Promise<TvdbEpisodeFallback[]> {
  const showId = Math.trunc(Number(tvdbShowId));
  if (
    !Number.isFinite(showId) ||
    showId <= 0 ||
    seasonNumber == null ||
    seasonNumber < 0 ||
    episodeNumbers.length === 0
  ) {
    return [];
  }

  const requested = Array.from(
    new Set(
      episodeNumbers
        .map((value) => Math.trunc(Number(value)))
        .filter((value) => Number.isFinite(value) && value > 0)
    )
  );
  if (requested.length === 0) return [];

  const persistentKey = `animeunity:tvdb:${CACHE_SCHEMA}:episodes:${showId}:season:${seasonNumber}`;
  const cached = readExternalCache<TvdbEpisodeCacheValue>(
    providerContext,
    persistentKey,
    SOFT_TTL_MS
  );
  const revisionChanged =
    !!sourceRevision && cached?.value.sourceRevision !== sourceRevision;
  if (cached && !revisionChanged) {
    const cachedEpisodes = cached.value.episodes.filter((episode) =>
      requested.includes(episode.episodeNumber)
    );
    if (cachedEpisodes.length === requested.length) return cachedEpisodes;
  }

  const runtimeCache = getProviderRuntimeCache(providerContext);
  const pendingKey = `${persistentKey}:pending:${sourceRevision || "none"}:${[...requested].sort((a, b) => a - b).join(",")}`;
  const pending = runtimeCache.get(pendingKey) as
    | Promise<TvdbEpisodeFallback[]>
    | undefined;
  if (pending) return pending;

  const request = (async (): Promise<TvdbEpisodeFallback[]> => {
    const seriesResponse = await fetchTvdbHtml(
      providerContext,
      `/?id=${encodeURIComponent(String(showId))}&tab=series`,
      revisionChanged
    );
    if (!seriesResponse) return cached?.value.episodes || [];
    const seriesPath = extractTvdbEntityPath(
      seriesResponse.html,
      "series",
      seriesResponse.url
    );
    if (!seriesPath) return cached?.value.episodes || [];

    const seasonPath = `${seriesPath}/seasons/official/${encodeURIComponent(
      String(seasonNumber)
    )}`;
    const seasonResponse = await fetchTvdbHtml(providerContext, seasonPath);
    if (!seasonResponse) return cached?.value.episodes || [];
    const previous = revisionChanged ? [] : cached?.value.episodes || [];
    const links = parseSeasonEpisodeLinks(
      seasonResponse.html,
      providerContext.cheerio,
      seriesPath,
      seasonNumber,
    ).filter((episode) => requested.includes(episode.episodeNumber) &&
      !previous.some(row => row.episodeNumber === episode.episodeNumber));

    const episodes: TvdbEpisodeFallback[] = [];
    for (let start = 0; start < links.length; start += EPISODE_REQUEST_BATCH) {
      const batch = await Promise.all(links.slice(start, start + EPISODE_REQUEST_BATCH).map(async (episode) => {
        const detail = await fetchTvdbHtml(providerContext, `${TVDB_BASE_URL}${episode.href}`);
        if (!detail) return undefined;
        return parseEpisodePage(detail.html, providerContext.cheerio, episode.episodeNumber);
      }));
      for (const row of batch) {
        if (row) episodes.push(row);
      }
    }

    const current = readExternalCache<TvdbEpisodeCacheValue>(providerContext, persistentKey, SOFT_TTL_MS)?.value;
    const merged = [
      ...(current?.sourceRevision === sourceRevision ? current?.episodes || previous : previous).filter(
        (episode) =>
          !episodes.some(
            (candidate) => candidate.episodeNumber === episode.episodeNumber
          )
      ),
      ...episodes,
    ];
    writeExternalCache(providerContext, persistentKey, {
      episodes: merged,
      sourceRevision,
    } as TvdbEpisodeCacheValue);
    return merged.filter(episode => requested.includes(episode.episodeNumber));
  })()
    .catch(() => cached?.value.episodes || [])
    .finally(() => runtimeCache.delete(pendingKey));

  runtimeCache.set(pendingKey, request);
  return request;
}


export function resolveTvdbEpisodeFallbacks(args: Parameters<typeof resolveTvdbEpisodeFallbacksUncached>[0]): ReturnType<typeof resolveTvdbEpisodeFallbacksUncached> {
  return runMetadataTask(args, "tvdb", "episodes", episodeNumbers =>
    resolveTvdbEpisodeFallbacksUncached({...args, episodeNumbers: episodeNumbers ?? args.episodeNumbers}));
}
