import { Post, ProviderContext } from "../types";
import { fillCardPosters } from "./cardArtwork";
import { readTitleIdentity, TitleIdentity } from "./artworkFallbacks";
import {
  ARCHIVE_GENRES,
  normalizeArchiveCountry,
  normalizeArchiveGenre,
  normalizeArchiveLanguage,
  normalizeArchiveRating,
  normalizeArchiveSorting,
  normalizeArchiveType,
  normalizeArchiveYear,
} from "./filters";
import { artworkUrl, integer, record, records, stringValue, titleUrl } from "./pageData";
import { REQUEST_TIMEOUT } from "./utils/constants";
import { isModernAltadefinizione, responsePageUrl } from "./utils/url";

const PAGE_SIZE = 30;
const sorts: Record<string, string> = {toprating: "Valutazione", title: "Nome", popfilm: "Views", popserie: "Views", views: "Views"};
const countries: Record<string, string> = {
  Italia: "Italy", USA: "United States", "Regno Unito": "United Kingdom",
  Francia: "France", Germania: "Germany", Spagna: "Spain", Giappone: "Japan",
  "Corea del Sud": "South Korea", Cina: "China", Svezia: "Sweden",
  Danimarca: "Denmark", Norvegia: "Norway", Belgio: "Belgium",
  "Paesi Bassi": "Netherlands", Brasile: "Brazil", Messico: "Mexico",
};

export function archiveQuery(filter: string): URLSearchParams | undefined {
  const [route, query] = filter.split("?", 2);
  const path = route.replace(/^\/+|\/+$/g, "").toLowerCase();
  const source = new URLSearchParams(query);
  const params = new URLSearchParams();
  const genreForPath = normalizeArchiveGenre(path.replace(/-/g, " "));
  if (!["catalog/all", "archivio", "film", "serie-tv", "latest", ""].includes(path) && !genreForPath) {
    return undefined;
  }
  const get = (...keys: string[]) => keys.map(key => source.get(key)).find(Boolean);
  const set = (key: string, value?: string | null) => { if (value) params.set(key, value); };
  const sorting = normalizeArchiveSorting(get("sorting", "sort", "order"));
  const type = normalizeArchiveType(get("tipo", "type", "category", "content", "media"));
  const impliedType = sorting === "popserie" || path === "serie-tv" ? "2" :
    sorting === "popfilm" || path === "film" ? "1" : undefined;
  const kinds = {"1": "Film", "2": "Serie TV"};
  const kind = type || impliedType;
  set("tipo", kind === "1" || kind === "2" ? kinds[kind] : undefined);
  const genreIds = ["genere", "genre", "genres"].flatMap(key => source.getAll(key))
    .flatMap(value => value.split(",")).map(normalizeArchiveGenre);
  if (genreForPath) genreIds.push(genreForPath);
  set("genere", ARCHIVE_GENRES.filter(genre => genreIds.includes(String(genre.id)))
    .map(genre => genre.name === "Drammatico" ? "Dramma" : genre.name).join(","));
  set("anno", normalizeArchiveYear(get("anno", "year", "years")));
  set("valutazione", normalizeArchiveRating(get("valutazione", "rating", "score")));
  const country = normalizeArchiveCountry(get("paese", "country", "nation"));
  set("paese", country && (countries[country] || country));
  set("traduzione", normalizeArchiveLanguage(get("traduzione", "language", "audio", "lang")));
  if (sorting === "soon") set("sorting", "soon");
  else if (sorting && sorting !== "date") set("sort", sorts[sorting] || sorting);
  set("q", get("search", "q"));
  for (const key of ["letter", "cast", "regista", "cinema", "views", "servizio", "altro"]) {
    set(key, source.get(key));
  }
  return params;
}

export async function archivePosts(args: {
  baseUrl: string;
  params: URLSearchParams;
  page: number;
  random?: boolean;
  signal: AbortSignal;
  providerContext: ProviderContext;
}): Promise<Post[] | undefined> {
  const {baseUrl, params, page, random, signal, providerContext} = args;
  if (!isModernAltadefinizione(baseUrl)) return undefined;
  const request = async (offset: number, count = false) => {
    const query = new URLSearchParams(params.toString());
    query.set("offset", String(offset));
    query.set("limit", String(PAGE_SIZE));
    if (count) query.set("count", "1");
    const url = `${baseUrl}/api/v1/web/archive?${query}`;
    const response = await providerContext.axios.get(url, {
      headers: {...providerContext.commonHeaders, Accept: "application/json", Referer: `${baseUrl}/`},
      timeout: REQUEST_TIMEOUT,
      signal,
    });
    const payload = record(response.data);
    if (!Array.isArray(payload?.items)) return undefined;
    return {payload, base: new URL(responsePageUrl(response, url)).origin};
  };
  let result: Awaited<ReturnType<typeof request>>;
  try {
    result = await request((Math.max(1, Math.trunc(page) || 1) - 1) * PAGE_SIZE, random);
    const total = integer(result?.payload.count) ?? integer(result?.payload.total);
    if (random && total && total > PAGE_SIZE) {
      const offset = Math.floor(Math.random() * Math.ceil(total / PAGE_SIZE)) * PAGE_SIZE;
      if (offset) result = (await request(offset)) || result;
    }
  } catch (err) {
    if (signal?.aborted) return [];
    return undefined;
  }
  if (!result) return undefined;
  const {payload, base} = result;
  const seen = new Set<string>();
  const identities = new Map<string, TitleIdentity>();
  const posts = records(payload.items).flatMap(item => {
    const link = titleUrl(item, base);
    const title = stringValue(item.title);
    if (!link || !title || seen.has(link)) return [];
    seen.add(link);
    identities.set(link, readTitleIdentity(item));
    const season = integer(item.season);
    const episode = integer(item.episode);
    return [{
      title,
      link,
      image: artworkUrl(item.posterUrl, base),
      rating: stringValue(item.rating) || undefined,
      episodeLabel: season !== undefined && episode !== undefined ? `${season}x${episode}` : undefined,
    }];
  });
  return fillCardPosters(posts, providerContext, identities, signal);
}
