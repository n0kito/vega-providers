import { StreamingCatalogHints, StreamingEpisodeHint } from "./catalogHints";
import { extractTitleId } from "./utils";
import { ArtworkQuality, resizeTmdbArtwork } from "./artworkQuality";
import { yieldToUi } from "./catalogProcessing";

type Rule = Record<string, any>;
export type Title = {
  workId: number; active: boolean; name: string; type: string; year: number | null; age: number | null;
  ids?: Rule; policy?: Rule; correctedIds?: Rule; artwork?: Rule; seasons?: number[];
  episodes?: EpisodeReference[];
};
type EpisodeReference = {
  season: number; number: number; title: string | null; sourceSeason: number; sourceNumber: number;
  titleId: string; sourceId: string; mapping?: Rule;
};

const object = (value: unknown): Rule =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Rule : {};

export type CatalogIndex = {
  titles: Map<string, Title>;
  paths: Map<string, string>;
  rules: Map<string, Rule>;
  cards?: Map<string, CatalogCard>;
  recentPosters?: Map<string, string>;
  aliases?: Map<string, CatalogAlias>;
  repeatedWorks?: Set<number>;
};

export type CatalogCard = [titleId: string, workId: number, title: string | null, image: string | null];
export type CatalogAlias = {primaryId: string; path: string; title?: string};

export function validAliasPath(path: unknown, primaryId: string): path is string {
  return typeof path === "string" && /^\/it\/titles\/\d+(?:-[^/?#\\\s]+)?$/.test(path) &&
    extractTitleId(path) === primaryId;
}

export function catalogAlias(index: CatalogIndex | undefined, id: string): CatalogAlias | undefined {
  if (!index) return;
  const compact = index.aliases?.get(id);
  if (compact) return compact;
  const work = index.titles.get(id);
  const catalog = work?.policy?.catalog;
  if (!work?.active || !index.paths.has(id) || !["variants", "seasons"].includes(catalog?.kind)) return;
  const primaryId = /^streamingunity:(\d+)$/.exec(catalog.primary)?.[1];
  if (!primaryId || primaryId === id || index.titles.get(primaryId)?.workId !== work.workId) return;
  const path = index.paths.get(primaryId);
  if (!validAliasPath(path, primaryId)) return;
  return {primaryId, path, title: catalog.kind === "seasons" ? catalog.title : undefined};
}

export async function parseCatalog(json: string): Promise<CatalogIndex> {
  const payload = JSON.parse(json);
  if (payload?.format !== "vega-cinema-streamingunity-json-v1" || payload.schemaVersion !== 1 ||
      payload.provider !== "streamingunity") throw new Error("Unsupported StreamingUnity catalog");

  function rows<T extends unknown[]>(table: string, columns: string): T[] {
    const data = payload.tables?.[table];
    if (!Array.isArray(data?.columns) || data.columns.join(",") !== columns ||
        !Array.isArray(data.rows) || data.rows.length !== payload.counts?.[table] ||
        data.rows.some((row: unknown[]) => !Array.isArray(row) || row.length !== data.columns.length)) {
      throw new Error("Invalid StreamingUnity catalog table " + table);
    }
    return data.rows;
  }

  const titles = new Map<string, Title>();
  const paths = new Map<string, string>();
  const works = new Map<number, Title>();
  let processed = 0;
  for (const [workId, active, , name, , type, year, age] of
    rows<[number, number, unknown, string, unknown, string, number | null, number | null]>(
      "works", "id,active,replaced_by,title,original_title,type,year,age")) {
    works.set(workId, {workId, active: active === 1, name, type, year, age});
    if (++processed % 2048 === 0) await yieldToUi();
  }
  if (!works.size || [...works.values()].filter(work => work.active).length !== payload.activeCount) {
    throw new Error("Invalid StreamingUnity work count");
  }
  for (const [workId, titleId, path, available] of rows<[number, string, string, number]>(
    "provider_titles", "work_id,title_id,path,available")) {
    const work = works.get(workId);
    if (!work || titles.has(titleId)) throw new Error("Invalid StreamingUnity title reference");
    titles.set(titleId, work);
    if (available === 1 && extractTitleId(path) === titleId && /^\/it\/titles\//.test(path)) {
      paths.set(titleId, path);
    }
    if (++processed % 2048 === 0) await yieldToUi();
  }
  for (const [source, id, workId] of rows<[string, string, number]>("work_ids", "source,source_id,work_id")) {
    const work = works.get(workId);
    if (!work) throw new Error("Invalid StreamingUnity external ID reference");
    const ids = work.ids ??= {};
    ids[source] = Object.prototype.hasOwnProperty.call(ids, source) && ids[source] !== id ? null : id;
    if (++processed % 2048 === 0) await yieldToUi();
  }
  for (const [workId, policy] of rows<[number, Rule]>("work_policy", "work_id,policy")) {
    works.get(workId)!.policy = policy;
  }
  for (const [workId, titleId, ids] of rows<[number, string, Rule]>(
    "provider_overrides", "work_id,title_id,ids")) {
    if (titles.get(titleId)?.workId !== workId) throw new Error("Invalid StreamingUnity override reference");
    (titles.get(titleId)!.correctedIds ??= {})[titleId] = ids;
  }
  for (const [workId, role, url] of rows<[number, string, string, number]>("artwork", "work_id,role,url,forced")) {
    if (/^https?:\/\//i.test(url)) (works.get(workId)!.artwork ??= {})[role] = url;
    if (++processed % 2048 === 0) await yieldToUi();
  }
  for (const [workId, number] of rows<[number, number, unknown, unknown, unknown]>(
    "seasons", "work_id,number,title,year,mappings")) {
    (works.get(workId)!.seasons ??= []).push(number);
    if (++processed % 2048 === 0) await yieldToUi();
  }
  const episodes = new Map(rows<[number, number, number, number, string | null]>(
    "episodes", "id,work_id,season,number,title").map(row => [row[0], row]));
  const mappings = new Map(rows<[number, Rule]>("episode_mappings", "episode_id,mappings"));
  for (const [episodeId, titleId, sourceSeason, sourceNumber, sourceId, available] of
    rows<[number, string, number, number, string | null, number]>(
      "provider_episodes", "episode_id,title_id,source_season,source_episode,source_episode_id,available")) {
    if (!sourceId || available !== 1) continue;
    const work = titles.get(titleId);
    const episode = episodes.get(episodeId);
    if (!work || !episode || episode[1] !== work.workId) throw new Error("Invalid StreamingUnity episode reference");
    const [, , season, number, title] = episode;
    (work.episodes ??= []).push({season, number, title, sourceSeason, sourceNumber, titleId, sourceId,
      mapping: mappings.get(episodeId)});
    if (++processed % 2048 === 0) await yieldToUi();
  }
  const rules = new Map(rows<[string, string, Rule]>("overrides", "kind,key,rule")
    .map(([kind, key, rule]) => [kind + ":" + key, rule]));
  return {titles, paths, rules};
}

export function workHints(index: CatalogIndex | undefined, titleId: string): StreamingCatalogHints | undefined {
  const work = index?.titles.get(titleId);
  if (!index || !work?.active) return;
  const rule = (kind: string) => index.rules.get(kind + ":work-" + work.workId);
  const identity = index.rules.get("id:streamingunity:" + titleId);
  const policy = {...work.policy, ...object(identity?.metadata)};
  const ids: Rule = {...work.ids, ...object(identity?.ids), ...work.correctedIds?.[titleId]};
  const artwork = rule("artwork");
  const artworkMatches = artwork && String(artwork.providerId) === titleId;
  if (artworkMatches && artwork.tvdb) ids.tvdb = artwork.tvdb;
  const fields = {...(work.age != null ? {age: work.age} : {}), ...object(policy.work),
    ...(policy.displayTitle ? {title: policy.displayTitle} : {}),
    ...(artworkMatches && artwork.releaseDate ? {year: Number(artwork.releaseDate.slice(0, 4))} : {})};
  const age = rule("age");
  const ageMatches = age && (age.tmdb === null
    ? !work.ids?.tmdb && age.title === work.name && age.year === work.year && age.type === work.type
    : String(age.tmdb) === String(work.ids?.tmdb));
  const identityMatches = (review: Rule | undefined) => review?.type === work.type &&
    String(review.providerId) === titleId &&
    Object.entries(object(review.identity)).every(([key, id]) => String(work.ids?.[key]) === String(id)) &&
    Object.entries(object(review.target)).every(([key, value]) => object(policy.tmdb)[key] === value);
  const cast = rule("cast");
  const direction = rule("direction");
  const genre = rule("genre");
  return {
    titleId,
    ids: Object.fromEntries(["tmdb", "tvdb", "imdb"].filter(key => key in ids).map(key => [key, ids[key]])),
    fields,
    fallback: {
      age: ageMatches ? age?.age : undefined,
      cast: identityMatches(cast) ? cast?.cast : undefined,
      directors: identityMatches(direction) && (!Array.isArray(direction?.seasonNumbers) ||
        work.seasons?.join(",") === [...direction.seasonNumbers].sort((a, b) => a - b).join(","))
        ? direction?.directors : undefined,
      genres: genre?.type === work.type && String(genre.tmdb) === String(work.ids?.tmdb) ? genre.genres : undefined,
    },
    artwork: {poster: work.artwork?.poster || work.artwork?.cover_mobile, logo: work.artwork?.logo,
      background: work.artwork?.background_neutral || work.artwork?.background_localized},
    providerArtworkOnly: !!(policy.providerArtworkOnly || policy.sourceOnly),
    providerEpisodesOnly: !!(policy.providerEpisodesOnly || policy.sourceOnly),
  };
}

export function withCatalogArtwork<T extends {link: string; title: string; image?: string}>(
  item: T, index?: CatalogIndex, quality?: ArtworkQuality
): T {
  const id = extractTitleId(item.link);
  const card = index && (index.cards?.get(id) ?? catalogCard(index, id));
  const image = resizeTmdbArtwork(card?.[3] || item.image, "poster", quality);
  const title = card?.[2];
  return image === item.image && !title ? item : {...item, ...(image ? {image} : {}), ...(title ? {title} : {})};
}

export function catalogCard(index: CatalogIndex, id: string): CatalogCard | undefined {
  const work = index.titles.get(id);
  if (!work?.active) return;
  const title = index.rules.get("id:streamingunity:" + id)?.metadata?.displayTitle ?? work.policy?.displayTitle;
  return [id, work.workId, title || null, work.artwork?.poster || work.artwork?.cover_mobile || null];
}

export function catalogEpisodeHints(index: CatalogIndex | undefined, titleId: string,
  sourceSeason: number | undefined, ids?: StreamingCatalogHints["ids"]): StreamingEpisodeHint[] {
  const work = index?.titles.get(titleId);
  if (!index || !work?.active) return [];
  const rule = index.rules.get("episode:streamingunity:" + titleId);
  return (work.episodes ?? []).filter(episode => episode.titleId === titleId && episode.sourceSeason === sourceSeason)
    .map(episode => {
      const target = object(episode.mapping?.tmdb);
      const scoped = object(rule?.tmdb);
      const manual = !("tmdb" in (ids ?? {}) && ids?.tmdb === null) && scoped.id != null &&
        String(scoped.id) === String(target.id ?? ids?.tmdb)
        ? object(object(scoped.episodes)[episode.sourceSeason + ":" + episode.sourceNumber]) : {};
      const verified = target.method === "verified-override" && Number.isInteger(target.id) &&
        Number.isInteger(target.season) && Number.isInteger(target.episode);
      const duration = index.rules.get("duration:work-" + work.workId + ":" + episode.season);
      const minutes = duration?.imdbId === work.ids?.imdb ? duration?.minutes?.[episode.number - 1] : undefined;
      return {
        titleId, episodeId: episode.sourceId,
        ...(verified && ids?.tmdb !== null && !manual.providerOnly ? {
          tmdb: {id: target.id, season: target.season, episode: target.episode},
        } : {}),
        ...object(manual.replacement),
        ...(manual.sourceTitle ? {sourceTitle: manual.sourceTitle} : {}),
        ...(manual.providerOnly ? {providerOnly: true} : {}),
        ...(Number.isFinite(minutes) ? {duration: minutes} : {}),
      };
    });
}

export function composedSeasons(index: CatalogIndex | undefined, titleId: string) {
  const work = index?.titles.get(titleId);
  const policy = object(work?.policy?.catalog);
  if (!index || !work?.active || policy.kind !== "seasons") return [];
  return Object.entries(object(policy.seasonMaps)).flatMap(([providerKey, seasons]) => {
    const source = /^streamingunity:(\d+)$/.exec(providerKey)?.[1];
    const path = source && index.paths.get(source);
    if (!source || !path || index.titles.get(source) !== work) return [];
    return Object.entries(object(seasons)).flatMap(([sourceSeason, season]) => {
      const number = Number(sourceSeason);
      if (!Number.isInteger(number) || number < 0 || !Number.isInteger(season) || season < 0) return [];
      const count = work.episodes?.filter(episode =>
        episode.titleId === source && episode.sourceSeason === number && episode.season === season).length ?? 0;
      if (!count) return [];
      const title = policy.seasonMetadata?.[season]?.name;
      return [{titleId: source, path, sourceSeason: number, season: season as number, title, count}];
    });
  }).sort((left, right) => left.season - right.season);
}
