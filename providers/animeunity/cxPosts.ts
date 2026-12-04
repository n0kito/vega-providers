import { Post, ProviderContext } from "../types";
import { pickDailyStablePage } from "../utils/stableRandom";
import { ARCHIVE_GENRES } from "./filters";
import { getCxJson, isPositiveId } from "./cxSource";
import { readInertia } from "./sourceOrigin";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";
import { readCxFavorites } from "./cxFavorites";
import { catalogArtwork, catalogArtworkIds } from "./catalogMetadata";
import { loadAnimeCatalogArtwork, warmAnimeCatalogArtwork } from "./downloadedCatalog";
import { extractAnimeId } from "./parsers/meta";

const orders: Record<string, string> = {
  "a-z": "title_az",
  "z-a": "title_za",
  popularity: "members",
  rating: "score",
  most_viewed: "views",
};

function cxPost(anime: any, origin: string, extra: Partial<Post> = {}): Post | undefined {
  if (!isPositiveId(anime?.id) || !anime?.slug || !(anime.title || anime.title_it)) return;
  const root = origin + "/anime/" + anime.id + "-" + encodeURIComponent(anime.slug);
  const title = anime.title || anime.title_it;
  const image = anime.images?.poster || anime.images?.cover || "";
  const languages = new Set<string>(
    Array.isArray(anime.variants) ? anime.variants.map((entry: any) => entry.language) : [],
  );
  const ita = languages.has("ita");
  const sub = [...languages].find(language => language !== "ita");
  const rating = Number(anime.score);
  return {
    title, image, link: root,
    rating: Number.isFinite(rating) && rating > 0 ? String(rating) : undefined,
    dubStatus: ita && sub ? "both" : ita ? "dubbed" : sub ? "subbed" : undefined,
    dubStatusKey: ita && sub ? "Subbed and dubbed" : ita ? "Dubbed" : sub ? "Subbed" : undefined,
    artworkHints: {anilistId: anime.anilist_id, malId: anime.mal_id, isMovie: anime.type === "movie"},
    variants: ita && sub ? [
      {status: "subbed", statusKey: "Subbed", title, image, link: root + "?audio=" + sub},
      {status: "dubbed", statusKey: "Dubbed", title, image, link: root + "?audio=ita"},
    ] : undefined,
    ...extra,
  };
}

function posts(rows: unknown, origin: string): Post[] {
  if (!Array.isArray(rows)) throw new Error("Invalid AnimeUnity catalogue response");
  return rows.flatMap(anime => cxPost(anime, origin) ?? []);
}

function episodeLabel(number: unknown): Partial<Post> {
  if (typeof number !== "number" && (typeof number !== "string" || !number.trim())) return {};
  return {
    episodeLabel: "Ep. " + number,
    episodeLabelKey: "Ep. {{number}}",
    episodeLabelParams: {number},
  };
}

function audioLink(origin: string, anime: any, language: string): string {
  return origin + "/anime/" + anime.id + "-" + encodeURIComponent(anime.slug) + "?audio=" + language;
}

function latestPosts(rows: unknown, origin: string): Post[] {
  if (!Array.isArray(rows)) throw new Error("Invalid AnimeUnity latest episodes");
  return rows.flatMap(video => video.episode?.anime && !video.is_hidden ? cxPost(video.episode.anime, origin, {
    ...episodeLabel(video.episode?.number),
    episodeId: video.id,
    dubStatus: video.language === "ita" ? "dubbed" : "subbed",
    dubStatusKey: video.language === "ita" ? "Dubbed" : "Subbed",
    variants: undefined,
    link: audioLink(origin, video.episode.anime, video.language),
  }) ?? [] : []);
}

const calendarDays: Record<string, string> = {
  monday: "Monday", tuesday: "Tuesday", wednesday: "Wednesday", thursday: "Thursday",
  friday: "Friday", saturday: "Saturday", sunday: "Sunday",
};

function calendarPosts(data: Record<string, any[]>, origin: string): Post[] {
  if (!data || Array.isArray(data) || typeof data !== "object" ||
      Object.values(data).some(entries => !Array.isArray(entries))) {
    throw new Error("Invalid AnimeUnity calendar");
  }
  return Object.values(data).flatMap(entries => entries.flatMap(entry => {
    const aired = entry.airedEpisodes?.at(-1);
    const episode = entry.isAired && aired?.number ? aired.number : entry.nextEpisodeNumber;
    return cxPost(entry.anime, origin, {
      day: calendarDays[entry.airingDay] || "Undetermined",
      ...episodeLabel(episode),
      episodeId: entry.isAired ? aired?.videos?.[0]?.id : undefined,
      dubStatus: entry.isDub ? "dubbed" : "subbed",
      dubStatusKey: entry.isDub ? "Dubbed" : "Subbed",
      variants: undefined,
      ...(entry.isDub && entry.anime ? {link: audioLink(origin, entry.anime, "ita")} : {}),
      calendar: {
        releaseTime: entry.releaseTime ?? undefined,
        nextEpisode: entry.nextEpisodeNumber ?? undefined,
        airedEpisodes: Array.isArray(entry.airedEpisodes) ? entry.airedEpisodes : [],
        pausedUntil: entry.pausedUntil ?? undefined,
        isLate: entry.isLate === true,
        isAired: entry.isAired === true,
        isNextAiring: entry.isNextAiring === true,
        isDailyRelease: entry.isDailyRelease === true,
      },
    }) ?? [];
  }));
}

async function getLiveCxPosts(
  origin: string, filter: string, page: number, context: ProviderContext, signal?: AbortSignal,
): Promise<Post[]> {
  const [key, query] = String(filter || "latest").split("?", 2);
  const input = new URLSearchParams(query);
  if (key === "calendar") {
    return page <= 1 ? calendarPosts(await getCxJson(origin, "/api/calendar", context, signal), origin) : [];
  }
  if (key === "latest") {
    const payload = await getCxJson(origin, "/api/home/latest-episodes?page=" + page, context, signal);
    return latestPosts(payload?.data, origin);
  }
  const order = input.get("order") || "";
  if (order === "favorites") {
    const ranked = await readCxFavorites(context, signal);
    return posts(ranked.slice((page - 1) * 30, page * 30), origin);
  }
  const params = new URLSearchParams({page: String(Math.max(1, page))});
  const type = input.get("type");
  const status = input.get("status");
  const season = input.get("season");
  const year = input.get("year");
  const title = input.get("title") || input.get("query");
  if (type) params.set("type", type.replace(/-/g, "_"));
  if (status) params.set("status", status);
  if (season) params.set("season", season === "autumn" ? "fall" : season);
  if (year) {
    params.set("year_from", year);
    params.set("year_to", year);
  }
  if (title?.trim()) params.set("query", title.trim());
  if (["true", "1", "ita"].includes(input.get("dubbed") || "")) params.set("language", "ita");
  const oldGenres = input.getAll("genres").flatMap(value => value.split(","));
  if (oldGenres.length) {
    const cache = getProviderRuntimeCache(context);
    const key = "animeunity:cx:archive-genres";
    let entries = cache.get(key) as Promise<any[]> | undefined;
    if (!entries) {
      entries = context.axios.get(origin + "/archive", {timeout: 10000})
        .then(response => {
          const genres = readInertia(response.data, context)?.props?.animeGenres;
          if (!Array.isArray(genres)) throw new Error("Invalid AnimeUnity archive filters");
          return genres;
        }).catch(error => { cache.delete(key); throw error; });
      cache.set(key, entries);
    }
    const archiveGenres = await entries;
    for (const value of oldGenres) {
      const oldName = ARCHIVE_GENRES.find(genre => String(genre.id) === value)?.name ?? value;
      const genre = archiveGenres.find((entry: any) => entry.name.toLowerCase() === oldName.toLowerCase());
      if (!genre) return [];
      params.append("genres[]", String(genre.id));
    }
  }
  if (orders[order]) params.set("sort_by", orders[order]);
  const popular = key === "popular" || input.get("popular") === "true";
  if (popular) params.set("period", "day");
  const endpoint = popular ? "/api/top-anime" : "/api/archive";
  const load = () => getCxJson(origin, endpoint + "?" + params.toString(), context, signal);
  let result = await load();
  if (input.get("random") === "true" && result.last_page > 1) {
    const first = pickDailyStablePage(result.last_page, "animeunity:cx:" + filter);
    params.set("page", String(((first + page - 2) % result.last_page) + 1));
    if (params.get("page") !== String(result.current_page)) result = await load();
  }
  return posts(result?.data, origin);
}

export async function getCxPosts(
  origin: string, filter: string, page: number, context: ProviderContext, signal?: AbortSignal,
): Promise<Post[]> {
  if (signal?.aborted) return [];
  const [posts] = await Promise.all([
    getLiveCxPosts(origin, filter, page, context, signal),
    warmAnimeCatalogArtwork(context),
  ]);
  if (signal?.aborted || !posts.length) return [];

  const ids = posts.map(post => extractAnimeId(post.link));
  const works = new Map(await Promise.all([...new Set(ids)].map(async id => {
    const work = id === null ? undefined : await loadAnimeCatalogArtwork(context, id);
    return [id, {image: catalogArtwork(work, "poster", [], "w300")?.url, ids: catalogArtworkIds(work)}] as const;
  })));
  if (signal?.aborted) return [];

  return posts.map((post, index) => {
    if (context.animeUnityUnifiedEpisodes === true) {
      // Calendar and latest rows still describe the audio that was released.
      post = {...post, link: post.link.split("?", 1)[0], variants: undefined};
    }
    const catalog = works.get(ids[index]);
    const image = catalog?.image;
    const hints = post.artworkHints;
    const artworkHints = !hints?.anilistId && !hints?.malId && (catalog?.ids.anilistId || catalog?.ids.malId)
      ? {...hints, ...catalog.ids} : hints;
    if (!image) return artworkHints === hints ? post : {...post, artworkHints};
    return {
      ...post, image, artworkHints, posterResolved: true,
      variants: post.variants?.map(variant => ({...variant, image})),
    };
  });
}
