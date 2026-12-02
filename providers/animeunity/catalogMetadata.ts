import type { ArtworkSource, ExternalEpisodeMapping } from "../types";
import type { AnimeCatalogWork } from "./downloadedCatalog";
import { parseSeasonScope } from "./mappings";
import { normalizeTmdbImageUrl } from "./tmdb/images";
import type { AniBridgeTarget, AnimeMappingResolution, EpisodeMappingResolution } from "./mappings/types";

type Field = "poster" | "background" | "logo";
const knownSources = new Set(["tmdb", "tvdb", "cinemeta", "anizip"]);

export function catalogArtwork(work: AnimeCatalogWork | undefined, field: Field, failed: readonly string[] = [],
  imageSize?: "original" | "w300" | "w780") {
  const images = field === "background"
    ? [work?.artwork.background_neutral, work?.artwork.background_localized]
    : [work?.artwork[field]];
  const image = images.map(value => {
    if (!value || failed.includes(value.url)) return undefined;
    if (value.source === "tmdb" && imageSize && field !== "logo") {
      const url = normalizeTmdbImageUrl(value.url, imageSize) || value.url;
      return {...value, url};
    }
    return value;
  }).find(value => value && !failed.includes(value.url) &&
    !(value.source === "tvdb" && work?.reviewed?.tvdb?.length === 0) &&
    !(value.source === "tmdb" && work?.reviewed?.tmdb?.length === 0));
  return image && {
    url: image.url,
    source: (knownSources.has(image.source) ? image.source : "provider") as ArtworkSource,
  };
}

export function catalogArtworkIds(work?: AnimeCatalogWork) {
  const directId = (service: string) => {
    const ids = new Set(work?.ids.filter(([name, , association]) =>
      name === service && association === "direct").map(([, id]) => Number(id)));
    if (ids.size !== 1) return;
    const [id] = ids;
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  };
  return {anilistId: directId("anilist"), malId: directId("mal")};
}

function reviewedTargets(service: "tmdb" | "tvdb", rules: NonNullable<NonNullable<AnimeCatalogWork["reviewed"]>["tmdb"]>) {
  return rules.map(({id, type, season, episodes}): AniBridgeTarget => {
    const provider = service + (type === "movie" ? "_movie" : "_show") as AniBridgeTarget["provider"];
    const scope = season == null ? undefined : "s" + season;
    const range = (first: number, last: number) => first === last ? String(first) : first + "-" + last;
    return {
      provider, id: String(id), scope, raw: [provider, id, scope].filter(Boolean).join(":"),
      ranges: Object.fromEntries((episodes || []).map(([start, end, first]) => [range(start, end), range(first, first + end - start)])),
    };
  });
}

function applyRules(work: AnimeCatalogWork, base: AniBridgeTarget[]) {
  let targets = base;
  for (const service of ["tmdb", "tvdb"] as const) {
    const review = work.reviewed?.[service];
    if (review) targets = [...targets.filter(t => !t.provider.startsWith(service + "_")), ...reviewedTargets(service, review)];
  }
  const override = work.externalMetadata;
  if (override && !work.reviewed?.tmdb) {
    const provider = "tmdb_show", id = String(override.tmdbShowId), scope = "s" + override.seasonNumber;
    targets = [...targets.filter(t => t.provider !== provider), {
      provider, id, scope, raw: [provider, id, scope].join(":"),
      ranges: Object.fromEntries(Object.entries(override.episodeMap || {}).map(([n, mapped]) => [n, String(mapped)])),
    }];
  }
  return targets;
}

export async function resolveCatalogMapping(
  work: AnimeCatalogWork | undefined, isMovie: boolean,
  live: () => Promise<AnimeMappingResolution>, requireImdb = false,
): Promise<AnimeMappingResolution> {
  if (!work) return live();
  const pick = (service: string, scoped = false) => {
    const review = service.startsWith("tmdb_") ? work.reviewed?.tmdb : service.startsWith("tvdb_") ? work.reviewed?.tvdb : undefined;
    if (review) return reviewedTargets(service.startsWith("tmdb_") ? "tmdb" : "tvdb", review)
      .filter(t => t.provider === service).map(t => t.id);
    if (service === "tmdb_show" && work.externalMetadata) return [String(work.externalMetadata.tmdbShowId)];
    return [...new Set(work.ids.filter(row => row[0] === service &&
      (scoped ? ["metadata", "reviewed"].includes(row[2]) : !["historical", "reassigned", "unknown", "unavailable"].includes(row[2])))
      .map(row => row[1]))];
  };
  const imdb = work.externalMetadata?.imdbId || pick(isMovie ? "imdb_movie" : "imdb_show")[0] || pick("imdb")[0];
  const base = applyRules(work, work.targets);
  const expectedTmdb = isMovie ? "tmdb_movie" : "tmdb_show";
  const needsTmdb = !work.reviewed?.tmdb && !base.some(t => t.provider === expectedTmdb);
  const fallback = needsTmdb || requireImdb && !imdb ? await live() : undefined;
  const targets = applyRules(work, [...base, ...(fallback?.targets || []).filter(t => !base.some(a => a.provider === t.provider))]);
  const isMetadataTarget = (t: AniBridgeTarget) => {
    const scopedIds = pick(t.provider, true);
    if (scopedIds.length) return scopedIds.includes(t.id);
    const candidates = new Set(base.filter(candidate => candidate.provider === t.provider).map(candidate => candidate.id));
    return candidates.size === 1 && candidates.has(t.id);
  };
  const metadataTargets = applyRules(work, [
    ...targets.filter(t => /^(?:tmdb|tvdb)_/.test(t.provider) && isMetadataTarget(t)),
    ...(fallback?.metadataTargets || []).filter(t => !base.some(a => a.provider === t.provider)),
  ]);
  const numbers = (service: string, other: number[] = []) => [...new Set([...pick(service).map(Number), ...other])]
    .filter(n => Number.isSafeInteger(n) && n > 0);
  const externalIds = (service: "tmdb_show" | "tmdb_movie" | "tvdb_show" | "tvdb_movie", other: number[] = []) => {
    const review = service.startsWith("tmdb") ? work.reviewed?.tmdb : work.reviewed?.tvdb;
    return numbers(service, review || (service === "tmdb_show" && work.externalMetadata) ? [] : other);
  };
  const ids = fallback?.ids;
  return {
    schemaVersion: fallback?.schemaVersion || "3",
    generatedOn: fallback?.generatedOn,
    sourceDescriptors: fallback?.sourceDescriptors || [],
    targets,
    metadataTargets,
    imdbId: imdb || fallback?.imdbId,
    imdbSource: !imdb ? fallback?.imdbSource : undefined,
    ids: {
      anilistIds: numbers("anilist", ids?.anilistIds), malIds: numbers("mal", ids?.malIds),
      anidbIds: numbers("anidb", ids?.anidbIds),
      imdbMovieIds: [...new Set([...pick("imdb_movie"), ...(ids?.imdbMovieIds || [])])],
      imdbShowIds: [...new Set([...pick("imdb_show"), ...(ids?.imdbShowIds || [])])],
      tmdbShowIds: externalIds("tmdb_show", ids?.tmdbShowIds), tmdbMovieIds: externalIds("tmdb_movie", ids?.tmdbMovieIds),
      tvdbShowIds: externalIds("tvdb_show", ids?.tvdbShowIds), tvdbMovieIds: externalIds("tvdb_movie", ids?.tvdbMovieIds),
    },
  };
}

export function catalogEpisodeMapping(
  work: AnimeCatalogWork | undefined, number: number, base: EpisodeMappingResolution,
  preferred?: Pick<AniBridgeTarget, "provider" | "id" | "scope">,
): EpisodeMappingResolution {
  if (!work) return base;
  const stored: ExternalEpisodeMapping[] = [];
  for (const [provider, id, scope, season, coords] of work.episodes) {
    if (provider.startsWith("tmdb_") && (work.reviewed?.tmdb || work.externalMetadata) ||
        provider.startsWith("tvdb_") && work.reviewed?.tvdb) continue;
    if (provider === "tmdb_show" && preferred?.provider === "tmdb_show" &&
        (id !== preferred.id || (scope ?? undefined) !== preferred.scope)) continue;
    for (const coord of coords) {
      const episodes = coord.length === 3
        ? number >= coord[0] && number <= coord[1] && Number.isInteger(number) ? [coord[2] + number - coord[0]] : undefined
        : Number(coord[0]) === number ? coord[1] : undefined;
      if (episodes?.length) stored.push({provider, id, scope: scope ?? undefined,
        seasonNumber: season ?? parseSeasonScope(scope ?? undefined), episodeNumbers: episodes});
    }
  }
  const mappings = [...stored, ...base.mappings.filter(t => !stored.some(s => s.provider === t.provider))];
  const primary = stored.find(t => t.provider === "tmdb_show");
  return {mappings, seasonNumber: primary?.seasonNumber ?? base.seasonNumber};
}
