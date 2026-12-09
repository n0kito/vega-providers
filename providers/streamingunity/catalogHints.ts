import type { EpisodeLink } from "../types";

export type StreamingCatalogHints = {
  titleId: string;
  ids?: {tmdb?: string | number | null; tvdb?: string | number | null; imdb?: string | null};
  fields?: {
    title?: string;
    synopsis?: string;
    age?: number;
    year?: number;
    runtime?: number;
    score?: string;
    country?: string;
    genres?: {name: string}[];
    keywords?: {name: string}[];
    main_actors?: {name: string; character?: string}[];
    main_directors?: {name: string}[];
  };
  fallback?: {age?: number; genres?: string[]; cast?: string[]; directors?: string[]};
  artwork?: {poster?: string; background?: string; logo?: string};
  providerArtworkOnly?: boolean;
  providerEpisodesOnly?: boolean;
};

export type StreamingEpisodeHint = {
  titleId: string;
  episodeId: string;
  sourceTitle?: string;
  title?: string;
  synopsis?: string;
  providerOnly?: boolean;
  thumbnail?: string | null;
  duration?: number;
  tmdb?: {id: number; season: number; episode: number};
};

const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase("it").replace(/[^\p{L}\p{N}]/gu, "");

export function matchingEpisodeHint(hint: StreamingEpisodeHint | undefined, titles: string[]) {
  return hint && (!hint.sourceTitle || titles.some(title => normalize(title) === normalize(hint.sourceTitle!)))
    ? hint : undefined;
}

export function applyEpisodeHint(episode: EpisodeLink, hint: StreamingEpisodeHint): EpisodeLink {
  return {
    ...episode,
    ...(hint.title !== undefined ? {title: hint.title, titleKey: undefined, titleParams: undefined} : {}),
    ...(hint.synopsis !== undefined ? {synopsis: hint.synopsis} : {}),
    ...(hint.thumbnail !== undefined ? {thumbnail: hint.thumbnail ?? undefined} : {}),
    ...(hint.duration !== undefined ? {duration: hint.duration} : {}),
  };
}
