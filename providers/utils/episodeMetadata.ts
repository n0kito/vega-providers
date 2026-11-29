import { EpisodeLink, ProviderContext } from "../types";
import { resolveTmdbEpisodeSeasonMetadata } from "../animeunity/tmdb/episodeResolver";
import { resolveTvdbEpisodeFallbacks } from "../animeunity/tvdb/episodeResolver";

const hasEpisodeText = (value?: string): boolean =>
  typeof value === "string" && value.trim().length > 0;

export const episodesMissingMetadata = (episodes: EpisodeLink[]): EpisodeLink[] =>
  episodes.filter(
    (episode) =>
      episode.episodeNumber != null &&
      (!hasEpisodeText(episode.title) ||
        episode.titleKey ||
        !hasEpisodeText(episode.synopsis) ||
        !hasEpisodeText(episode.thumbnail))
  );

export const enrichEpisodesFromTmdb = async ({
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

export const enrichEpisodesFromTvdb = async ({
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
