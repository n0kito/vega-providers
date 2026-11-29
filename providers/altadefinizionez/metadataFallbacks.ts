import { resolveTmdbInfoFields } from "../animeunity/tmdb";
import { enrichEpisodesFromTmdb, enrichEpisodesFromTvdb, episodesMissingMetadata } from "../utils/episodeMetadata";
import { resolveCinemetaSupplement, tmdbTrailerUrls } from "../streamingunity/titleVideos";
import { resolveTvdbMediaTextMetadata } from "../animeunity/tvdb/mediaResolver";
import { EpisodeLink, Info, Link, ProviderContext } from "../types";
import { resolveMissingIds, TitleIdentity } from "./artworkFallbacks";

type InfoFields = Pick<Info, "title" | "synopsis" | "year" | "runtime" | "rating" | "genres" | "cast" | "trailers">;

export async function fillInfoFields(
  context: ProviderContext,
  identity: TitleIdentity,
  info: InfoFields,
  ids = resolveMissingIds(context, identity),
): Promise<InfoFields> {
  const type = identity.type === "series" ? "tv" : "movie";
  type TmdbField = NonNullable<Parameters<typeof resolveTmdbInfoFields>[0]["fields"]>[number];
  const fields: TmdbField[] = [];
  if (!info.title) fields.push("title");
  if (!info.synopsis) fields.push("overview");
  if (!info.year) fields.push("year");
  if (!info.runtime) fields.push("runtime");
  if (!info.rating) fields.push("rating");
  if (!info.genres?.length) fields.push("genres");
  if (!info.cast?.length) fields.push("cast");

  const [tmdb, tmdbTrailers] = await Promise.all([
    identity.tmdbId && fields.length ? resolveTmdbInfoFields({
      providerContext: context, id: identity.tmdbId, type, fields,
    }).catch(() => null) : undefined,
    !info.trailers?.length ? tmdbTrailerUrls(context, identity.tmdbId, type).catch(() => []) : undefined,
  ]);
  let title = info.title || tmdb?.title?.value;
  let synopsis = info.synopsis || tmdb?.overview?.value;
  let runtime = info.runtime || tmdb?.facts?.Runtime;
  let trailers = info.trailers?.length ? info.trailers : tmdbTrailers;
  const [tvdb, cinemeta] = await Promise.all([
    (!title || !synopsis) ? ids.tvdb().then(tvdbId => tvdbId ? resolveTvdbMediaTextMetadata({
      providerContext: context, tvdbId, mediaType: identity.type,
    }) : undefined).catch(() => undefined) : undefined,
    (!runtime || !trailers?.length) ? ids.imdb().then(imdbId =>
      resolveCinemetaSupplement(context, imdbId || "", identity.type)).catch(() => undefined) : undefined,
  ]);
  title ||= tvdb?.title;
  synopsis ||= tvdb?.synopsis;
  runtime ||= cinemeta?.runtime;
  if (!trailers?.length) trailers = cinemeta?.trailers;
  const releaseYear = (tmdb?.releaseDate || tmdb?.startDate || tmdb?.endDate)?.match(/^\d{4}/)?.[0];
  return {
    title: title || "",
    synopsis: synopsis || "",
    year: info.year || releaseYear,
    runtime,
    trailers: trailers?.length ? trailers : undefined,
    rating: info.rating || tmdb?.rating?.toString(),
    genres: info.genres?.length ? info.genres : tmdb?.genres || [],
    cast: info.cast?.length ? info.cast : tmdb?.cast?.map(person => person.name).filter(Boolean).slice(0, 12) || [],
  };
}

export async function fillEpisodeFields(
  context: ProviderContext,
  identity: TitleIdentity,
  seasons: Link[],
  ids = resolveMissingIds(context, identity),
  failedThumbnails: readonly string[] = [],
): Promise<Link[]> {
  const excludeFailedThumbnail = (episode: EpisodeLink): EpisodeLink =>
    episode.thumbnail && failedThumbnails.includes(episode.thumbnail)
      ? {...episode, thumbnail: undefined} : episode;
  const result: Link[] = [];
  for (const season of seasons) {
    // The repair entry point supplies only the requested episode.
    const available = failedThumbnails.length ? season.directLinks?.map(excludeFailedThumbnail) : season.directLinks;
    if (!available || season.seasonNumber == null || !episodesMissingMetadata(available).length) {
      result.push(season);
      continue;
    }
    const args = {providerContext: context, seasonNumber: season.seasonNumber};
    let episodes = available;
    if (identity.tmdbId) {
      episodes = await enrichEpisodesFromTmdb({...args, episodes, tmdbId: String(identity.tmdbId)})
        .catch(() => available);
      if (failedThumbnails.length) episodes = episodes.map(excludeFailedThumbnail);
    }
    if (episodesMissingMetadata(episodes).length) {
      const tvdbId = await ids.tvdb();
      episodes = await enrichEpisodesFromTvdb({...args, episodes, tvdbId}).catch(() => episodes);
    }
    result.push({...season, directLinks: failedThumbnails.length ? episodes.map(excludeFailedThumbnail) : episodes});
  }
  return result;
}
