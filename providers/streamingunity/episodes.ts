import { applyEpisodeHint, matchingEpisodeHint, type StreamingCatalogHints, type StreamingEpisodeHint } from "./catalogHints";
import { catalogEpisodeHints, composedSeasons, workHints } from "./catalogIndex";
import { loadCatalog } from "./catalogStore";
import { readArtworkQuality, resizeTmdbArtwork } from "./artworkQuality";
import { parseStreamingUnityPlaybackLink } from "./playback";
import { EpisodeInventory, EpisodeLink, ProviderContext } from "../types";
import {
  DEFAULT_LOCALE,
  REQUEST_TIMEOUT,
  extractInertiaPage,
  extractTitleId,
  getTranslationValue,
  normalizeText,
  pickImageByType,
  resolveCdnUrl,
  resolveBaseUrl,
  resolveUrl,
} from "./utils";
import { buildStreamingUnityPlaybackLink } from "./playback";
import { resolveTmdbEpisodeSeasonMetadata } from "../animeunity/tmdb";
import { resolveTvdbEpisodeFallbacks } from "../animeunity/tvdb";
import { resolveStreamingUnityExternalIds } from "./externalMappings";

const fetchHtml = async (
  url: string,
  providerContext: ProviderContext
): Promise<string> => {
  const { axios, commonHeaders } = providerContext;
  const res = await axios.get(url, {
    headers: {
      ...commonHeaders,
      Referer: url,
    },
    timeout: REQUEST_TIMEOUT,
  });
  return typeof res.data === "string" ? res.data : String(res.data ?? "");
};

const toSeasonNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  return Math.floor(parsed);
};

const parseSeasonNumberFromUrl = (url: string): number | undefined => {
  const match = String(url || "").match(/\/season-(\d+)\b/i);
  if (!match?.[1]) {
    return undefined;
  }
  return toSeasonNumber(match[1]);
};

const mapEpisodes = (
  episodes: any[],
  titleId: string,
  seasonNumber: number | undefined,
  imdbId: string,
  tmdbId: string,
  cdnUrl: string
): EpisodeLink[] => {
  if (!Array.isArray(episodes) || episodes.length === 0 || !titleId) {
    return [];
  }

  return episodes
    .map((episode) => {
      const episodeId = String(episode?.id || "").trim();
      if (!episodeId) return null;

      const rawNumber = episode?.number != null ? String(episode.number) : "";
      const parsedEpisodeNumber = Number.parseInt(rawNumber, 10);
      const translatedName = getTranslationValue(
        episode?.translations,
        "name",
        DEFAULT_LOCALE
      );
      const translatedPlot = getTranslationValue(
        episode?.translations,
        "plot",
        DEFAULT_LOCALE
      );
      const name = normalizeText(translatedName || episode?.name || "");
      const synopsis = normalizeText(translatedPlot || episode?.plot || "");
      const thumbnail =
        pickImageByType(episode?.images, cdnUrl, [
          "cover",
          "background",
          "still",
          "poster",
        ]) || "";
      const title = name || (rawNumber ? `Episode ${rawNumber}` : "Episode");
      const titleKey = !name && rawNumber ? "Episode {{number}}" : undefined;

      return {
        title,
        titleKey,
        titleParams: titleKey ? { number: rawNumber } : undefined,
        episodeNumber: Number.isFinite(parsedEpisodeNumber)
          ? parsedEpisodeNumber
          : undefined,
        seasonNumber,
        synopsis: synopsis || undefined,
        thumbnail: thumbnail || undefined,
        link: buildStreamingUnityPlaybackLink(titleId, {
          episodeId,
          mediaType: "series",
          imdbId,
          tmdbId,
          seasonNumber,
          episodeNumber: Number.isFinite(parsedEpisodeNumber)
            ? parsedEpisodeNumber
            : undefined,
        }),
      } as EpisodeLink;
    })
    .filter((episode): episode is EpisodeLink => !!episode && !!episode.link);
};

/** The selected season only; uses metadata already present on the provider page. */
export const getEpisodeInventory = async ({
  url,
  providerContext,
}: {
  url: string;
  providerContext: ProviderContext;
}): Promise<EpisodeInventory> => {
  const baseUrl = await resolveBaseUrl(providerContext);
  if (!baseUrl) throw new Error("StreamingUnity base URL unavailable");
  const seasonUrl = resolveUrl(url, baseUrl);
  if (!seasonUrl) throw new Error("Invalid StreamingUnity season URL");
  const html = await fetchHtml(seasonUrl, providerContext);
  const page = extractInertiaPage(html, providerContext.cheerio);
  const title = page?.props?.title;
  const titleId = String(title?.id || extractTitleId(seasonUrl) || "").trim();
  const loadedSeason = page?.props?.loadedSeason;
  if (!titleId || !Array.isArray(loadedSeason?.episodes)) {
    throw new Error("Incomplete StreamingUnity season inventory");
  }
  const seasonNumber =
    toSeasonNumber(loadedSeason?.number) ??
    parseSeasonNumberFromUrl(seasonUrl);
  const episodes = mapEpisodes(
    loadedSeason.episodes,
    titleId,
    seasonNumber,
    String(title?.imdb_id || "").trim(),
    String(title?.tmdb_id || "").trim(),
    resolveCdnUrl(page?.props, baseUrl)
  );
  if (episodes.length !== loadedSeason.episodes.length) {
    throw new Error("StreamingUnity episode inventory lost identifiers");
  }
  return { episodes, complete: true };
};

const hasEpisodeText = (value?: string): boolean =>
  typeof value === "string" && value.trim().length > 0;

const episodesMissingMetadata = (episodes: EpisodeLink[]): EpisodeLink[] =>
  episodes.filter(
    (episode) =>
      episode.episodeNumber != null &&
      (!hasEpisodeText(episode.title) ||
        episode.titleKey ||
        !hasEpisodeText(episode.synopsis) ||
        !hasEpisodeText(episode.thumbnail))
  );

const toNumber = (value: any): number | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
};

const enrichEpisodesFromTmdb = async ({
  episodes,
  tmdbId,
  seasonNumber,
  providerContext,
  sourceRevision,
}: {
  episodes: EpisodeLink[];
  tmdbId: string;
  seasonNumber?: number;
  providerContext: ProviderContext;
  sourceRevision?: string;
}): Promise<EpisodeLink[]> => {
  const mediaId = Number.parseInt(tmdbId, 10);
  if (
    !Number.isFinite(mediaId) ||
    mediaId <= 0 ||
    seasonNumber == null ||
    seasonNumber < 0 ||
    episodes.length === 0
  ) {
    return episodes;
  }

  const missing = episodesMissingMetadata(episodes);
  if (missing.length === 0) return episodes;

  const season = await resolveTmdbEpisodeSeasonMetadata({
    providerContext,
    mediaId,
    seasonNumber,
    episodeNumbers: missing
      .map((episode) => episode.episodeNumber)
      .filter((value): value is number => value != null),
    sourceRevision,
  });
  if (!season?.episodes?.length) return episodes;
  const tmdbEpisodes = season.episodes;

  return episodes.map((episode) => {
    if (episode.episodeNumber == null) return episode;
    const tmdbEpisode = tmdbEpisodes.find(
      (candidate) => candidate.episodeNumber === episode.episodeNumber
    );
    if (!tmdbEpisode) return episode;
    const tmdbTitle = tmdbEpisode.title?.value;
    return {
      ...episode,
      title:
        (!hasEpisodeText(episode.title) || episode.titleKey) && tmdbTitle
          ? tmdbTitle
          : episode.title,
      titleKey:
        (!hasEpisodeText(episode.title) || episode.titleKey) && tmdbTitle
          ? undefined
          : episode.titleKey,
      titleParams:
        (!hasEpisodeText(episode.title) || episode.titleKey) && tmdbTitle
          ? undefined
          : episode.titleParams,
      synopsis: hasEpisodeText(episode.synopsis)
        ? episode.synopsis
        : tmdbEpisode.overview?.value || episode.synopsis,
      thumbnail: hasEpisodeText(episode.thumbnail)
        ? episode.thumbnail
        : tmdbEpisode.thumbnail || episode.thumbnail,
    };
  });
};

const enrichEpisodesFromTvdb = async ({
  episodes,
  tvdbId,
  seasonNumber,
  providerContext,
  sourceRevision,
}: {
  episodes: EpisodeLink[];
  tvdbId?: number;
  seasonNumber?: number;
  providerContext: ProviderContext;
  sourceRevision?: string;
}): Promise<EpisodeLink[]> => {
  if (
    !Number.isFinite(tvdbId) ||
    !tvdbId ||
    seasonNumber == null ||
    seasonNumber < 0 ||
    episodes.length === 0
  ) {
    return episodes;
  }

  const missing = episodesMissingMetadata(episodes);
  if (missing.length === 0) return episodes;

  const fallbacks = await resolveTvdbEpisodeFallbacks({
    providerContext,
    tvdbShowId: tvdbId,
    seasonNumber,
    episodeNumbers: missing
      .map((episode) => episode.episodeNumber)
      .filter((value): value is number => value != null),
    sourceRevision,
  });
  if (fallbacks.length === 0) return episodes;

  return episodes.map((episode) => {
    if (episode.episodeNumber == null) return episode;
    const fallback = fallbacks.find(
      (candidate) => candidate.episodeNumber === episode.episodeNumber
    );
    if (!fallback) return episode;
    const shouldReplaceTitle =
      (!hasEpisodeText(episode.title) || episode.titleKey) &&
      hasEpisodeText(fallback.title);
    return {
      ...episode,
      title: shouldReplaceTitle ? fallback.title! : episode.title,
      titleKey: shouldReplaceTitle ? undefined : episode.titleKey,
      titleParams: shouldReplaceTitle ? undefined : episode.titleParams,
      synopsis: hasEpisodeText(episode.synopsis)
        ? episode.synopsis
        : fallback.synopsis || episode.synopsis,
      thumbnail: hasEpisodeText(episode.thumbnail)
        ? episode.thumbnail
        : fallback.thumbnail || episode.thumbnail,
    };
  });
};

async function enrichMappedEpisodes(
  episodes: EpisodeLink[],
  hintFor: (episode: EpisodeLink) => StreamingEpisodeHint | undefined,
  providerContext: ProviderContext,
  sourceRevision: string
) {
  const groups = new Map<string, {target: NonNullable<StreamingEpisodeHint["tmdb"]>; episodes: EpisodeLink[]}>();
  for (const episode of episodes) {
    const target = hintFor(episode)?.tmdb;
    if (!target) continue;
    const key = target.id + ":" + target.season;
    const group = groups.get(key) ?? {target, episodes: []};
    group.episodes.push({...episode, episodeNumber: target.episode});
    groups.set(key, group);
  }
  const results = await Promise.all([...groups.values()].map(({target, episodes}) =>
    enrichEpisodesFromTmdb({episodes, tmdbId: String(target.id), seasonNumber: target.season,
      providerContext, sourceRevision})));
  return results.flat();
}

export const getEpisodes = async function ({
  url,
  providerContext,
  knownEpisodes = [],
  catalogHints,
  episodeHints = [],
}: {
  url: string;
  providerContext: ProviderContext;
  knownEpisodes?: EpisodeLink[];
  catalogHints?: StreamingCatalogHints;
  episodeHints?: StreamingEpisodeHint[];
}): Promise<EpisodeLink[]> {
  try {
    const baseUrl = await resolveBaseUrl(providerContext);
    if (!baseUrl) {
      console.error("streamingunity episodes error: missing base url");
      return [];
    }
    const seasonUrl = resolveUrl(url, baseUrl);
    if (!seasonUrl) return [];

    const requestedId = extractTitleId(seasonUrl);
    const [html, prefetched, quality] = await Promise.all([
      fetchHtml(seasonUrl, providerContext),
      catalogHints?.titleId === requestedId ? undefined : loadCatalog(providerContext, false, {ids: [requestedId]}),
      readArtworkQuality(providerContext),
    ]);
    const page = extractInertiaPage(html, providerContext.cheerio);
    const title = page?.props?.title;
    const titleId = String(title?.id || extractTitleId(seasonUrl) || "").trim();
    if (!titleId) return [];
    const catalog = titleId === requestedId ? prefetched : await loadCatalog(providerContext, false, {ids: [titleId]});
    const cdnUrl = resolveCdnUrl(page?.props, baseUrl);

    const loadedSeason = page?.props?.loadedSeason;
    const seasonNumber =
      toSeasonNumber(loadedSeason?.number) ??
      parseSeasonNumberFromUrl(seasonUrl);
    const episodes = Array.isArray(loadedSeason?.episodes)
      ? loadedSeason.episodes
      : [];

    const hints = catalogHints?.titleId === titleId ? catalogHints : workHints(catalog, titleId);
    const tmdbId = hints?.ids && "tmdb" in hints.ids ? hints.ids.tmdb : title?.tmdb_id;
    const imdbId = hints?.ids && "imdb" in hints.ids ? hints.ids.imdb : title?.imdb_id;
    const knownHints = new Map([...catalogEpisodeHints(catalog, titleId, seasonNumber, hints?.ids), ...episodeHints]
      .filter(hint => hint.titleId === titleId)
      .map(hint => [hint.episodeId, hint]));
    const mapped = mapEpisodes(
      episodes,
      titleId,
      seasonNumber,
      String(imdbId || "").trim(),
      String(tmdbId || "").trim(),
      cdnUrl
    );
    const knownByLink = new Map(knownEpisodes.map((episode) => [episode.link, episode]));
    const sourceTitles = new Map<string, string>(episodes.map((episode: any) => [String(episode?.id || ""), String(episode?.name || "")]));
    const hintsByLink = new Map<string, StreamingEpisodeHint>();
    for (const episode of mapped) {
      const id = parseStreamingUnityPlaybackLink(episode.link).episodeId || "";
      const saved = knownHints.get(id);
      const hint = matchingEpisodeHint(saved, [episode.title, sourceTitles.get(id) || ""]);
      if (hint) hintsByLink.set(episode.link, hint);
      else if (saved) hintsByLink.set(episode.link, {titleId, episodeId: id, providerOnly: true});
    }
    const hintFor = (episode: EpisodeLink) => {
      return hintsByLink.get(episode.link);
    };
    const newEpisodes = mapped.filter((episode) => {
      const hint = hintFor(episode);
      return (!knownByLink.has(episode.link) || !!hint?.tmdb) && !hint?.providerOnly &&
        !(hint?.title !== undefined && hint.synopsis !== undefined && hint.thumbnail !== undefined);
    });
    const sourceRevision = String(episodes.length || "");
    const [mappedMetadata, tmdbEnriched] = await Promise.all([
      enrichMappedEpisodes(newEpisodes, hintFor, providerContext, sourceRevision),
      enrichEpisodesFromTmdb({
      episodes: hints?.providerEpisodesOnly ? [] : newEpisodes.filter(episode => !hintFor(episode)?.tmdb),
      tmdbId: String(tmdbId || "").trim(),
      seasonNumber,
      providerContext,
      sourceRevision,
      }),
    ]);
    const directTvdbId = hints?.ids && "tvdb" in hints.ids ? toNumber(hints.ids.tvdb) :
      toNumber(title?.tvdb_id) ||
      toNumber(title?.thetvdb_id) ||
      toNumber(title?.tvdb_show_id);
    const needsTvdbFallback =
      hints?.ids?.tvdb !== null && !directTvdbId && tmdbEnriched.length > 0 &&
      episodesMissingMetadata(tmdbEnriched).length > 0;
    const resolvedExternalIds = needsTvdbFallback
      ? await resolveStreamingUnityExternalIds({
          providerContext,
          title,
          type: "series",
          needTvdb: true,
        })
      : undefined;

    const enrichedNew = await enrichEpisodesFromTvdb({
      episodes: tmdbEnriched,
      tvdbId: directTvdbId || resolvedExternalIds?.tvdbId,
      seasonNumber,
      providerContext,
      sourceRevision: String(episodes.length || ""),
    });
    const enrichedByLink = new Map([...enrichedNew, ...mappedMetadata].map(episode => [episode.link, episode]));
    const canonicalSeason = composedSeasons(catalog, titleId)
      .find(season => season.titleId === titleId && season.sourceSeason === seasonNumber)?.season;
    return mapped.map((episode) => {
      const hint = hintFor(episode);
      const previous = knownByLink.get(episode.link);
      const enriched = enrichedByLink.get(episode.link);
      const base = previous && !hint?.tmdb
        ? {
            ...episode,
            ...previous,
            link: episode.link,
            episodeNumber: episode.episodeNumber,
            seasonNumber: episode.seasonNumber,
          }
        : enriched ? {...enriched, episodeNumber: episode.episodeNumber, seasonNumber: episode.seasonNumber} : episode;
      const corrected = hint ? applyEpisodeHint(base, hint) : base;
      const thumbnail = resizeTmdbArtwork(corrected.thumbnail, "thumbnail", quality);
      return {...corrected, ...(thumbnail !== corrected.thumbnail ? {thumbnail} : {}),
        ...(canonicalSeason === undefined ? {} : {seasonNumber: canonicalSeason})};
    });
  } catch (err) {
    console.error("streamingunity episodes error", err);
    return [];
  }
};
