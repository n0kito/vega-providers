import { Post, ProviderContext } from "../types";
import { archivePosts, archiveQuery } from "./archive";
import { fillCardPosters } from "./cardArtwork";
import { readTitleIdentity, TitleIdentity } from "./artworkFallbacks";
import { artworkUrl, readPageProps, records, titleId } from "./pageData";
import { REQUEST_TIMEOUT } from "./utils/constants";
import { isModernAltadefinizione, resolveBaseUrl, resolveUrl, responsePageUrl } from "./utils/url";
import {
  normalizeArchiveCountry,
  normalizeArchiveGenre,
  normalizeArchiveLanguage,
  normalizeArchiveRating,
  normalizeArchiveSorting,
  normalizeArchiveType,
  normalizeArchiveYear,
} from "./filters";

const HERO_RANDOM_FLAG = "random";

const stripHash = (href: string): string => href.split("#")[0];

const parseBooleanFlag = (value?: string): boolean =>
  value === "1" || value === "true" || value === "yes";

const parseFilterRandom = (
  rawFilter: string
): { filter: string; random: boolean } => {
  const trimmed = (rawFilter || "").trim();
  const queryIndex = trimmed.indexOf("?");
  if (queryIndex === -1) {
    return { filter: trimmed, random: false };
  }
  const path = trimmed.slice(0, queryIndex);
  const rawQuery = trimmed.slice(queryIndex + 1);
  if (!rawQuery) {
    return { filter: trimmed, random: false };
  }
  const kept: string[] = [];
  let random = false;
  rawQuery
    .split("&")
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((part) => {
      const [rawKey, rawValue = ""] = part.split("=");
      const key = decodeURIComponent(rawKey || "").toLowerCase();
      const value = decodeURIComponent(rawValue || "");
      if (key === HERO_RANDOM_FLAG) {
        random = parseBooleanFlag(value);
      } else if (rawKey) {
        kept.push(part);
      }
    });
  const filter = kept.length > 0 ? `${path}?${kept.join("&")}` : path;
  return { filter, random };
};

type QueryParams = {
  get: (key: string) => string | null;
  getAll: (key: string) => string[];
  entries: () => Array<[string, string[]]>;
  has: (key: string) => boolean;
  size: number;
};

const decodeParam = (value: string): string => {
  if (!value) return "";
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch (_) {
    return value;
  }
};

const parseQueryParams = (rawQuery: string): QueryParams => {
  const map = new Map<string, string[]>();
  (rawQuery || "")
    .split("&")
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((part) => {
      const [rawKey, rawValue = ""] = part.split("=");
      if (!rawKey) return;
      const key = decodeParam(rawKey).trim().toLowerCase();
      if (!key) return;
      const value = decodeParam(rawValue);
      const existing = map.get(key) || [];
      existing.push(value);
      map.set(key, existing);
    });

  return {
    get: (key: string) => {
      const values = map.get(key.toLowerCase());
      return values && values.length > 0 ? values[0] : null;
    },
    getAll: (key: string) => {
      const values = map.get(key.toLowerCase());
      return values ? [...values] : [];
    },
    entries: () => Array.from(map.entries()),
    has: (key: string) => map.has(key.toLowerCase()),
    size: map.size,
  };
};

const parseFilterParams = (filter: string): { path: string; params: QueryParams } => {
  const queryIndex = filter.indexOf("?");
  const path = queryIndex >= 0 ? filter.slice(0, queryIndex) : filter;
  const rawQuery = queryIndex >= 0 ? filter.slice(queryIndex + 1) : "";
  return { path, params: parseQueryParams(rawQuery) };
};

const isArchiveFilter = (filter: string): boolean => {
  const [path] = (filter || "").split("?");
  const cleaned = path.replace(/^\/+/, "").replace(/\/+$/, "");
  return cleaned.toLowerCase() === "catalog/all";
};

const ARCHIVE_PARAM_KEYS = new Set([
  "tipo",
  "type",
  "category",
  "content",
  "media",
  "genere",
  "genre",
  "genres",
  "years",
  "year",
  "anno",
  "rating",
  "score",
  "valutazione",
  "language",
  "audio",
  "lang",
  "country",
  "paese",
  "nation",
  "sorting",
  "sort",
  "order",
]);

const splitMultiValues = (value: string): string[] =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const normalizeArchiveFilter = (filter: string): string => {
  if (!isArchiveFilter(filter)) return filter;
  const parsed = parseFilterParams(filter);
  if (parsed.params.size === 0) return filter;

  const pairs: string[] = [];
  const addPair = (key: string, value: string): void => {
    if (!key) return;
    pairs.push(`${key}=${encodeURIComponent(value)}`);
  };

  const typeValue =
    parsed.params.get("tipo") ||
    parsed.params.get("type") ||
    parsed.params.get("category") ||
    parsed.params.get("content") ||
    parsed.params.get("media");
  const normalizedType = normalizeArchiveType(typeValue);
  if (normalizedType) {
    addPair("tipo", normalizedType);
  }

  const rawGenres = [
    ...parsed.params.getAll("genere"),
    ...parsed.params.getAll("genre"),
    ...parsed.params.getAll("genres"),
  ];
  const normalizedGenres = new Set<string>();
  rawGenres.forEach((raw) => {
    splitMultiValues(raw).forEach((value) => {
      const normalized = normalizeArchiveGenre(value);
      if (normalized) normalizedGenres.add(normalized);
    });
  });
  normalizedGenres.forEach((genreId) => {
    addPair("genere", genreId);
  });

  const yearValue =
    parsed.params.get("years") ||
    parsed.params.get("year") ||
    parsed.params.get("anno");
  const normalizedYear = normalizeArchiveYear(yearValue);
  if (normalizedYear) {
    addPair("years", normalizedYear);
  }

  const ratingValue =
    parsed.params.get("rating") ||
    parsed.params.get("score") ||
    parsed.params.get("valutazione");
  const normalizedRating = normalizeArchiveRating(ratingValue);
  if (normalizedRating) {
    addPair("rating", normalizedRating);
  }

  const languageValue =
    parsed.params.get("language") ||
    parsed.params.get("audio") ||
    parsed.params.get("lang");
  const normalizedLanguage = normalizeArchiveLanguage(languageValue);
  if (normalizedLanguage) {
    addPair("language", normalizedLanguage);
  }

  const countryValue =
    parsed.params.get("country") ||
    parsed.params.get("paese") ||
    parsed.params.get("nation");
  const normalizedCountry = normalizeArchiveCountry(countryValue);
  if (normalizedCountry) {
    addPair("country", normalizedCountry);
  }

  const sortingValue =
    parsed.params.get("sorting") ||
    parsed.params.get("sort") ||
    parsed.params.get("order");
  const normalizedSorting = normalizeArchiveSorting(sortingValue);
  if (normalizedSorting) {
    addPair("sorting", normalizedSorting);
  }

  parsed.params.entries().forEach(([key, values]) => {
    if (ARCHIVE_PARAM_KEYS.has(key)) return;
    values.forEach((value) => {
      if (!key) return;
      if (!value) {
        pairs.push(encodeURIComponent(key));
      } else {
        pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
    });
  });

  const query = pairs.join("&");
  return query ? `${parsed.path}?${query}` : parsed.path;
};

const isDetailLink = (href: string, baseUrl: string): boolean => {
  if (!href) return false;
  try {
    const resolved = new URL(href, baseUrl);
    if (resolved.origin !== new URL(baseUrl).origin) return false;
    return /\/\d+[^/]*\.html\/?$/i.test(resolved.pathname);
  } catch (_) {
    return false;
  }
};

const buildListUrl = (baseUrl: string, filter: string, page: number): string => {
  const normalized = (filter || "").trim();
  const safePage = page > 1 ? page : 1;

  if (!normalized || normalized === "latest") {
    return `${baseUrl}/`;
  }

  if (/^https?:\/\//i.test(normalized)) {
    return normalized;
  }

  const [pathPart, queryPart] = normalized.split("?");
  const cleanedPath = (pathPart || "").replace(/^\/+/, "").replace(/\/+$/, "");

  if (!cleanedPath) {
    return `${baseUrl}/`;
  }

  if (cleanedPath === "film") {
    if (safePage > 1) {
      return `${baseUrl}/film/page/${safePage}/${queryPart ? `?${queryPart}` : ""}`;
    }
    return `${baseUrl}/film/${queryPart ? `?${queryPart}` : ""}`;
  }

  if (cleanedPath.startsWith("catalog/")) {
    if (safePage > 1) {
      return `${baseUrl}/${cleanedPath}/page/${safePage}/${queryPart ? `?${queryPart}` : ""}`;
    }
    return `${baseUrl}/${cleanedPath}/${queryPart ? `?${queryPart}` : ""}`;
  }

  if (safePage > 1) {
    return `${baseUrl}/${cleanedPath}/page/${safePage}/`;
  }

  if (queryPart) {
    return `${baseUrl}/${cleanedPath}/?${queryPart}`;
  }

  return `${baseUrl}/${cleanedPath}/`;
};

const extractImage = (
  element: any,
  baseUrl: string
): string => {
  const img = element.find("img").first();
  const src =
    img.attr("data-src") ||
    img.attr("data-lazy-src") ||
    img.attr("data-original") ||
    img.attr("src") ||
    "";
  return artworkUrl(src, baseUrl);
};

const addPost = (
  posts: Post[],
  seen: Set<string>,
  post: Post
): void => {
  if (!post.title || !post.link) return;
  if (seen.has(post.link)) {
    const existing = post.image && posts.find(item => item.link === post.link);
    if (existing && !existing.image) existing.image = post.image;
    return;
  }
  posts.push(post);
  seen.add(post.link);
};

const parseGridPosts = (
  $: any,
  baseUrl: string,
  posts: Post[],
  seen: Set<string>
): void => {
  $(".movie").each((_index: number, element: any) => {
    const item = $(element);
    const anchor = item.find(".movie-poster a[href]").first();
    const href = anchor.attr("href") || "";
    const resolved = stripHash(resolveUrl(href, baseUrl));
    if (!isDetailLink(resolved, baseUrl)) return;

    const title =
      item.find(".movie-title a").first().text().trim() ||
      anchor.attr("data-title") ||
      anchor.attr("title") ||
      anchor.find("img").attr("alt") ||
      anchor.text().trim();
    const image = extractImage(item.find(".movie-poster").first(), baseUrl);
    const episodeLabel = item
      .find(".movie-label .label.episode")
      .first()
      .text()
      .trim();
    const episodeLabelText = episodeLabel || "";
    const isSeasonEpisodeLabel = /^\d+\s*x\s*\d+$/i.test(episodeLabelText);
    const episodeLabelKey =
      episodeLabelText && !isSeasonEpisodeLabel ? "EP {{number}}" : undefined;
    const episodeLabelParams = episodeLabelKey
      ? { number: episodeLabelText }
      : undefined;

    addPost(posts, seen, {
      title: title,
      link: resolved,
      image: image,
      episodeLabel: episodeLabelText || undefined,
      episodeLabelKey,
      episodeLabelParams,
    });
  });
};

const parseTablePosts = (
  $: any,
  baseUrl: string,
  posts: Post[],
  seen: Set<string>
): void => {
  $("table.catalog-table tr").each((_index: number, element: any) => {
    const row = $(element);
    const anchor = row.find("a[href]").first();
    const href = anchor.attr("href") || "";
    const resolved = stripHash(resolveUrl(href, baseUrl));
    if (!isDetailLink(resolved, baseUrl)) return;

    const title =
      row.find("h2 a").first().text().trim() ||
      anchor.attr("title") ||
      anchor.text().trim();
    const image = extractImage(row, baseUrl);

    addPost(posts, seen, {
      title: title,
      link: resolved,
      image: image,
    });
  });
};

const parseTrendingPosts = (
  $: any,
  baseUrl: string,
  posts: Post[],
  seen: Set<string>,
  posters: Map<number, string>,
): void => {
  const container = $("#trending").first();
  if (!container.length) return;
  container.find(".swiper-slide").each((_index: number, element: any) => {
    const item = $(element);
    const anchor = item.find("a[href]").first();
    const href = anchor.attr("href") || "";
    const resolved = stripHash(resolveUrl(href, baseUrl));
    if (!isDetailLink(resolved, baseUrl)) return;

    const title =
      anchor.attr("data-title") ||
      anchor.attr("title") ||
      anchor.text().trim() ||
      item.find(".movie-title a").first().text().trim() ||
      anchor.find("img").attr("alt");
    const id = titleId(new URL(resolved).pathname);
    const image = (id === undefined ? undefined : posters.get(id)) ||
      extractImage(item.find(".movie-poster").first(), baseUrl);

    addPost(posts, seen, {
      title: title,
      link: resolved,
      image: image,
    });
  });
};

const parseFallbackPosts = (
  $: any,
  baseUrl: string,
  posts: Post[],
  seen: Set<string>
): void => {
  $(".movie-poster a[href]").each((_index: number, element: any) => {
    const anchor = $(element);
    const href = anchor.attr("href") || "";
    const resolved = stripHash(resolveUrl(href, baseUrl));
    if (!isDetailLink(resolved, baseUrl)) return;

    const title = anchor.attr("data-title") || anchor.attr("title") ||
      anchor.find("img").attr("alt") || anchor.text().trim();
    const image = extractImage(anchor, baseUrl);

    addPost(posts, seen, {
      title: title,
      link: resolved,
      image: image,
    });
  });
};

const parsePostsFromHtml = (
  html: string,
  baseUrl: string,
  cheerio: ProviderContext["cheerio"]
): Post[] => {
  const $ = cheerio.load(html || "");
  const posts: Post[] = [];
  const seen = new Set<string>();

  parseGridPosts($, baseUrl, posts, seen);
  parseTablePosts($, baseUrl, posts, seen);

  if (posts.length === 0) {
    parseFallbackPosts($, baseUrl, posts, seen);
  }

  return posts;
};

const fetchTrendingPosts = async ({
  baseUrl,
  providerContext,
  signal,
}: {
  baseUrl: string;
  providerContext: ProviderContext;
  signal: AbortSignal;
}): Promise<Post[]> => {
  const { axios, commonHeaders, cheerio } = providerContext;
  const res = await axios.get(baseUrl, {
    headers: {
      ...commonHeaders,
      Referer: `${baseUrl}/`,
    },
    timeout: REQUEST_TIMEOUT,
    signal,
  });
  const html = typeof res.data === "string" ? res.data : String(res.data ?? "");
  const $ = cheerio.load(html || "");
  const pageUrl = responsePageUrl(res, baseUrl);
  const posters = new Map<number, string>();
  const byId = new Map<number, TitleIdentity>();
  for (const props of readPageProps($)) {
    for (const item of records(props.items)) {
      const id = item.legacyId ?? item.id;
      const poster = artworkUrl(item.posterUrl, pageUrl);
      if (typeof id === "number") {
        byId.set(id, readTitleIdentity(item));
        if (poster) posters.set(id, poster);
      }
    }
  }
  const posts: Post[] = [];
  const seen = new Set<string>();
  parseTrendingPosts($, pageUrl, posts, seen, posters);
  const identities = new Map<string, TitleIdentity>();
  for (const post of posts) {
    const id = titleId(new URL(post.link).pathname);
    const identity = id === undefined ? undefined : byId.get(id);
    if (identity) identities.set(post.link, identity);
  }
  return fillCardPosters(posts, providerContext, identities, signal);
};

const isTrendingFilter = (filter: string): boolean =>
  (filter || "").trim().toLowerCase() === "trending";

const extractMaxPageFromHtml = (
  html: string,
  cheerio: ProviderContext["cheerio"]
): number => {
  const $ = cheerio.load(html || "");
  const pageNumbers = $("a[href*=\"/page/\"]")
    .map((_index: number, element: any) => {
      const href = $(element).attr("href") || "";
      const match = href.match(/\/page\/(\d+)/i);
      return match ? Number.parseInt(match[1], 10) : null;
    })
    .get()
    .filter((value: number | null) => Number.isFinite(value)) as number[];
  if (pageNumbers.length === 0) return 1;
  const maxPage = Math.max(...pageNumbers);
  return Number.isFinite(maxPage) && maxPage > 0 ? maxPage : 1;
};

const fetchPostsPage = async ({
  baseUrl,
  filter,
  page,
  providerContext,
  signal,
}: {
  baseUrl: string;
  filter: string;
  page: number;
  providerContext: ProviderContext;
  signal: AbortSignal;
}): Promise<{ posts: Post[]; html: string }> => {
  const { axios, commonHeaders, cheerio } = providerContext;
  const url = buildListUrl(baseUrl, filter, page);
  const res = await axios.get(url, {
    headers: {
      ...commonHeaders,
      Referer: `${baseUrl}/`,
    },
    timeout: REQUEST_TIMEOUT,
    signal,
  });
  const html = typeof res.data === "string" ? res.data : String(res.data ?? "");
  return {
    posts: parsePostsFromHtml(html, responsePageUrl(res, url), cheerio),
    html,
  };
};

const fetchRandomArchivePosts = async ({
  baseUrl,
  filter,
  providerContext,
  signal,
}: {
  baseUrl: string;
  filter: string;
  providerContext: ProviderContext;
  signal: AbortSignal;
}): Promise<Post[]> => {
  const { cheerio } = providerContext;
  const firstPage = await fetchPostsPage({
    baseUrl,
    filter,
    page: 1,
    providerContext,
    signal,
  });
  const maxPage = extractMaxPageFromHtml(firstPage.html, cheerio);
  if (maxPage <= 1) {
    return firstPage.posts;
  }
  const randomPage = 1 + Math.floor(Math.random() * maxPage);
  if (randomPage === 1) {
    return firstPage.posts;
  }
  const randomPageData = await fetchPostsPage({
    baseUrl,
    filter,
    page: randomPage,
    providerContext,
    signal,
  });
  return randomPageData.posts.length > 0
    ? randomPageData.posts
    : firstPage.posts;
};

export const getPosts = async function ({
  filter,
  page,
  signal,
  providerContext,
}: {
  filter: string;
  page: number;
  providerValue: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
}): Promise<Post[]> {
  try {
    if (signal?.aborted) return [];
    const baseUrl = await resolveBaseUrl(providerContext);
    const parsedFilter = parseFilterRandom(filter);
    const normalizedFilter = normalizeArchiveFilter(parsedFilter.filter);

    if (isTrendingFilter(parsedFilter.filter)) {
      return await fetchTrendingPosts({
        baseUrl,
        providerContext,
        signal,
      });
    }

    const params = archiveQuery(parsedFilter.filter);
    if (params) {
      const posts = await archivePosts({
        baseUrl, params, page, random: parsedFilter.random, providerContext, signal,
      });
      if (posts) return posts;
    }

    if (parsedFilter.random && isArchiveFilter(normalizedFilter)) {
      const posts = await fetchRandomArchivePosts({
        baseUrl,
        filter: normalizedFilter,
        providerContext,
        signal,
      });
      return await fillCardPosters(posts, providerContext, undefined, signal);
    }

    const result = await fetchPostsPage({
      baseUrl,
      filter: normalizedFilter,
      page,
      providerContext,
      signal,
    });
    return await fillCardPosters(result.posts, providerContext, undefined, signal);
  } catch (err) {
    console.error("altadefinizionez posts error", err);
    return [];
  }
};

export const getSearchPosts = async function ({
  searchQuery,
  page,
  signal,
  providerContext,
}: {
  searchQuery: string;
  page: number;
  providerValue: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
}): Promise<Post[]> {
  try {
    if (signal?.aborted) return [];
    const normalized = (searchQuery || "").trim();
    if (!normalized) return [];
    const { axios, commonHeaders, cheerio } = providerContext;
    const baseUrl = await resolveBaseUrl(providerContext);
    const posts = await archivePosts({
      baseUrl, params: new URLSearchParams({q: normalized}), page, providerContext, signal,
    });
    if (posts) return posts;
    if (page > 1) return [];
    if (isModernAltadefinizione(baseUrl)) {
      const url = `${baseUrl}/archivio?search=${encodeURIComponent(normalized)}`;
      const res = await axios.get(url, {
        headers: {...commonHeaders, Referer: `${baseUrl}/`},
        timeout: REQUEST_TIMEOUT,
        signal,
      });
      const results = parsePostsFromHtml(String(res.data ?? ""), responsePageUrl(res, url), cheerio);
      return await fillCardPosters(results, providerContext, undefined, signal);
    }
    const body = `do=search&subaction=search&story=${encodeURIComponent(
      normalized
    )}`;

    const res = await axios.post(`${baseUrl}/`, body, {
      headers: {
        ...commonHeaders,
        Referer: `${baseUrl}/`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      timeout: REQUEST_TIMEOUT,
      signal,
    });

    const results = parsePostsFromHtml(
      typeof res.data === "string" ? res.data : String(res.data ?? ""),
      responsePageUrl(res, baseUrl),
      cheerio
    );
    return await fillCardPosters(results, providerContext, undefined, signal);
  } catch (err) {
    console.error("altadefinizionez search error", err);
    return [];
  }
};
