import type {Info, Link, ProviderContext} from "../types";
import {fetchAnimeUnityEpisodeRecords, type AnimeUnityEpisodeRecord} from "./episodeRecords";
import {parseSeasonScope, type AnimeMappingResolution} from "./mappings";
import {buildTmdbSeasonEpisodeLinks, getOfflineSeasonLayout} from "./seasonLinks";
import {resolveTmdbSeasonLayout, selectPrimaryTmdbId, type TmdbSeasonMetadata} from "./tmdb";

type Season = Pick<TmdbSeasonMetadata, "seasonNumber" | "episodeCount" | "name">;
type SeasonInput = {animeId: number; totalCount?: number; mappingResolution: AnimeMappingResolution};
export type CatalogSeasonLayout = {episodeCount: number; tmdbId: number; groups: Link[]};

/** Match the live provider's decision to consult TMDB for mapped season groups. */
export function planSeasonLayout(input: SeasonInput) {
  const mapped = buildTmdbSeasonEpisodeLinks(input);
  const target = mapped.length ? selectPrimaryTmdbId(input.mappingResolution, false) : null;
  return {mapped, tmdbId: target?.type === "tv" ? target.id : undefined};
}

export function needsSeasonSourceRecords(input: SeasonInput, tmdbId: number, seasons: Season[]) {
  const mappedNumbers = new Set(input.mappingResolution.targets.flatMap(target => {
    if (target.provider !== "tmdb_show" || target.id !== String(tmdbId) || !Object.keys(target.ranges || {}).length) return [];
    const season = parseSeasonScope(target.scope);
    return season != null && season > 0 ? [season] : [];
  }));
  const mapped = seasons.filter(season => mappedNumbers.has(season.seasonNumber));
  const tmdbCount = mapped.reduce((total, season) => total + Number(season.episodeCount || 0), 0);
  const difference = Math.abs(Number(input.totalCount || 0) - tmdbCount);
  return mapped.length > 1 && tmdbCount > 0 && difference > 0 && difference <= Math.max(10, Math.ceil(tmdbCount * 0.05));
}

export function buildCatalogSeasonGroups(input: SeasonInput, tmdbSeasons: Season[], sourceRecords?: AnimeUnityEpisodeRecord[]) {
  return buildTmdbSeasonEpisodeLinks({...input, tmdbSeasons, sourceRecords});
}

export async function resolveSeasonMappedLinks({
  animeId, baseHost, totalCount, isMovie, fallback, mappingResolution, providerContext, purpose, saved,
}: SeasonInput & {
  baseHost: string; isMovie: boolean; fallback: Info["linkList"]; providerContext: ProviderContext;
  purpose: "full" | "hero"; saved?: CatalogSeasonLayout;
}): Promise<Info["linkList"]> {
  const input = {animeId, totalCount, mappingResolution};
  const {mapped, tmdbId} = planSeasonLayout(input);
  if (purpose === "hero" || isMovie || !totalCount || !tmdbId) return mapped.length ? mapped : fallback;
  if (saved?.episodeCount === totalCount && saved.tmdbId === tmdbId) return saved.groups.length ? saved.groups : fallback;

  const live = await resolveTmdbSeasonLayout({providerContext, id: tmdbId});
  const seasons = live?.length ? live : getOfflineSeasonLayout(animeId, tmdbId);
  if (!seasons?.length) return mapped;
  const sourceRecords = needsSeasonSourceRecords(input, tmdbId, seasons)
    ? await fetchAnimeUnityEpisodeRecords({providerContext, baseHost, animeId, totalCount}).catch(() => undefined)
    : undefined;
  const groups = buildCatalogSeasonGroups(input, seasons, sourceRecords);
  return groups.length ? groups : fallback;
}
