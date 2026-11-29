import { Info, Link, ProviderContext } from "../types";
import { TmdbArtworkField } from "../animeunity/tmdb/types";
import { fillCardPosters } from "./cardArtwork";
import { artworkFields, readTitleIdentity, resolveArtwork, resolveMissingIds, TitleIdentity } from "./artworkFallbacks";
import { fillEpisodeFields, fillInfoFields } from "./metadataFallbacks";
import { artworkUrl, readTitlePage, records, titleUrl } from "./pageData";
import { structuredRelated, structuredSeasonLinks, titleMetadata } from "./titleMetadata";
import { REQUEST_TIMEOUT } from "./utils/constants";
import { resolveBaseUrl, resolveContentPageUrl, resolveUrl, responsePageUrl } from "./utils/url";

const cleanText = (value: string): string =>
  value
    .replace(/Leggi tutto/gi, "")
    .replace(/\.\.\./g, "")
    .replace(/\s+/g, " ")
    .trim();

const extractImdbId = (html: string): string => {
  const match = html.match(/tt\d{6,9}/i);
  return match ? match[0] : "";
};

const normalizeText = (value: string): string =>
  value.replace(/\s+/g, " ").trim().toLowerCase();

const extractJsonLdBlocks = (html: string): any[] => {
  const blocks = html.match(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );
  if (!blocks) return [];
  const entries: any[] = [];
  blocks.forEach((block) => {
    const jsonText = block
      .replace(/^[\s\S]*?<script[^>]*>/i, "")
      .replace(/<\/script>\s*$/i, "")
      .trim();
    if (!jsonText) return;
    try {
      const parsed = JSON.parse(jsonText);
      if (Array.isArray(parsed)) {
        entries.push(...parsed);
      } else if (parsed) {
        entries.push(parsed);
      }
    } catch (_) {
      // ignore invalid JSON-LD blocks
    }
  });
  return entries;
};

const pickJsonLd = (entries: any[]): any | null => {
  if (!entries || entries.length === 0) return null;
  const preferredTypes = new Set([
    "Movie",
    "TVSeries",
    "TVEpisode",
    "VideoObject",
  ]);
  const match = entries.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      preferredTypes.has(entry["@type"])
  );
  return match || entries[0];
};

const normalizeJsonLdArray = (value: any): any[] => {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return [value];
};

const extractPersonNames = (value: any): string[] => {
  const items = normalizeJsonLdArray(value);
  return items
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return item.trim();
      if (typeof item === "object") {
        return (item.name || item["@name"] || "").toString().trim();
      }
      return "";
    })
    .filter(Boolean);
};

const extractJsonLdTextList = (value: any): string[] => {
  const items = normalizeJsonLdArray(value);
  return items
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return item.trim();
      if (typeof item === "object") {
        return (item.name || item["@name"] || "").toString().trim();
      }
      return "";
    })
    .filter(Boolean);
};

const extractJsonLdYear = (value: string | undefined): string => {
  if (!value) return "";
  const match = value.match(/\d{4}/);
  return match ? match[0] : "";
};

const parseIsoDuration = (value: string | undefined): string => {
  if (!value) return "";
  const match = value.match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
  if (!match) return value;
  const hours = match[1] ? Number.parseInt(match[1], 10) : 0;
  const minutes = match[2] ? Number.parseInt(match[2], 10) : 0;
  if (hours && minutes) return `${hours}h ${minutes}m`;
  if (hours) return `${hours}h`;
  if (minutes) return `${minutes}m`;
  return value;
};

type AvailabilityPrecision = NonNullable<Link["availabilityPrecision"]>;

const UPCOMING_PATTERN = /\b(prossimamente|in arrivo|coming soon|upcoming)\b/i;

const hasUpcomingSignal = (values: Array<string | undefined>): boolean =>
  values.some((value) => {
    if (!value) return false;
    return UPCOMING_PATTERN.test(value);
  });

const extractAvailabilityDate = (
  values: Array<string | undefined>
): { date?: string; precision?: AvailabilityPrecision } => {
  for (const value of values) {
    if (!value) continue;
    const text = value.trim();
    if (!text) continue;

    const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (isoMatch?.[1]) {
      return { date: isoMatch[1], precision: "day" };
    }

    const dayMonthYearMatch = text.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\b/);
    if (dayMonthYearMatch?.[1] && dayMonthYearMatch[2] && dayMonthYearMatch[3]) {
      const day = dayMonthYearMatch[1].padStart(2, "0");
      const month = dayMonthYearMatch[2].padStart(2, "0");
      const year = dayMonthYearMatch[3];
      return { date: `${year}-${month}-${day}`, precision: "day" };
    }

    const yearMatch = text.match(/\b(19\d{2}|20\d{2}|21\d{2})\b/);
    if (yearMatch?.[1]) {
      return { date: yearMatch[1], precision: "year" };
    }
  }

  return {};
};

const extractImage = (element: any, baseUrl: string): string => {
  const img = element.find("img").first();
  const src =
    img.attr("data-src") ||
    img.attr("data-lazy-src") ||
    img.attr("data-original") ||
    img.attr("src") ||
    "";
  return src ? resolveUrl(src, baseUrl) : "";
};

const isDetailLink = (href: string, baseUrl: string): boolean => {
  if (!href) return false;
  try {
    const resolved = new URL(href, baseUrl);
    const baseHost = new URL(baseUrl).hostname;
    if (!resolved.hostname.endsWith(baseHost)) return false;
    return /\/\d+[^/]*\.html\/?$/i.test(resolved.pathname);
  } catch (_) {
    return false;
  }
};


const GENRE_KEY_MAP: Record<string, string> = {
  azione: "Action",
  animazione: "Animation",
  commedia: "Comedy",
  drammatico: "Drama",
  fantascienza: "Science Fiction",
  thriller: "Thriller",
};

const resolveGenreKey = (value: string): string | undefined => {
  const normalized = value.trim().toLowerCase();
  return GENRE_KEY_MAP[normalized];
};

const buildTagKeys = (values: string[]): Record<string, string> => {
  const tags: Record<string, string> = {};
  values.forEach((value: string) => {
    const key = resolveGenreKey(value);
    if (key) {
      tags[value] = key;
    }
  });
  return tags;
};

const extractDetailRow = (
  $: any,
  label: string
): any => {
  const target = label.toLowerCase();
  let row: any = null;
  $(".movie_entry-details .row").each((_index: number, element: any) => {
    const labelText = $(element)
      .find(".label-text")
      .first()
      .text()
      .replace(/:$/, "")
      .trim()
      .toLowerCase();
    if (labelText === target) {
      row = $(element);
      return false;
    }
  });
  return row;
};

const extractDetailValue = (
  $: any,
  label: string
): string => {
  const row = extractDetailRow($, label);
  if (!row) return "";
  const value = row
    .find(".col-auto")
    .last()
    .text()
    .replace(/\s+/g, " ")
    .trim();
  return value;
};

const extractDetailList = (
  $: any,
  label: string
): string[] => {
  const row = extractDetailRow($, label);
  if (!row) return [];
  const linked = row
    .find("a")
    .map((_index: number, el: any) => $(el).text().trim())
    .get()
    .filter(Boolean);
  if (linked.length > 0) return linked;
  const raw = row
    .find(".col-auto")
    .last()
    .text()
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return [];
  return raw
    .split("/")
    .map((value: string) => value.trim())
    .filter(Boolean);
};

const buildSeriesLinks = (
  $: any,
  pageUrl: string,
  upcomingMeta?: {
    isUpcoming: boolean;
    availabilityDate?: string;
    availabilityPrecision?: AvailabilityPrecision;
  }
): { linkList: Link[]; episodesCount: number } => {
  const seasons = new Map<
    string,
    Array<{ key: string; label: string; episodeNumber: string }>
  >();

  $(".dropdown.episodes[data-season]").each((_index: number, element: any) => {
    const season = ($(element).attr("data-season") || "").trim();
    if (!season) return;
    if (!seasons.has(season)) {
      seasons.set(season, []);
    }

    $(element)
      .find(".dropdown-item[data-episode]")
      .each((_index: number, item: any) => {
        const episodeKey = ($(item).attr("data-episode") || "").trim();
        if (!episodeKey) return;
        const parts = episodeKey.split("-");
        const episodeNumber = parts[1] || parts[0] || "";
        const label =
          $(item).text().trim() ||
          (episodeNumber ? `Episode ${episodeNumber}` : "Episode");

        const list = seasons.get(season) || [];
        list.push({
          key: episodeKey,
          label,
          episodeNumber,
        });
        seasons.set(season, list);
      });
  });

  const linkList: Link[] = [];
  let episodesCount = 0;

  Array.from(seasons.entries())
    .sort(([a], [b]) => Number(a) - Number(b))
    .forEach(([season, episodes]) => {
      const directLinks = episodes.map((episode) => {
        const parsedEpisodeNumber = Number.parseInt(episode.episodeNumber, 10);
        const parsedSeasonNumber = Number.parseInt(season, 10);
        const titleKey = episode.episodeNumber
          ? "Episode {{number}}"
          : undefined;
        const titleParams = episode.episodeNumber
          ? { number: episode.episodeNumber }
          : undefined;
        return {
          title: episode.label,
          titleKey,
          titleParams,
          episodeNumber: Number.isFinite(parsedEpisodeNumber)
            ? parsedEpisodeNumber
            : undefined,
          seasonNumber: Number.isFinite(parsedSeasonNumber)
            ? parsedSeasonNumber
            : undefined,
          link: `${pageUrl}::${episode.key}`,
          type: "series" as const,
        };
      });

      episodesCount += episodes.length;

      const seasonLink: Link = {
        title: `Season ${season}`,
        titleKey: season ? "Season {{number}}" : undefined,
        titleParams: season ? { number: season } : undefined,
        seasonNumber: Number.isFinite(Number.parseInt(season, 10))
          ? Number.parseInt(season, 10)
          : undefined,
        directLinks,
      };

      if (episodes.length > 0) {
        seasonLink.availabilityStatus = "available";
      } else if (upcomingMeta?.isUpcoming) {
        seasonLink.availabilityStatus = "upcoming";
        seasonLink.availabilityDate = upcomingMeta.availabilityDate;
        seasonLink.availabilityPrecision = upcomingMeta.availabilityPrecision;
      }

      linkList.push(seasonLink);
    });

  return { linkList, episodesCount };
};

const extractRelatedItems = (
  $: any,
  baseUrl: string
): Info["related"] | undefined => {
  const relatedLabels = new Set([
    "correlati",
    "potrebbe piacerti",
    "consigliati",
    "simili",
  ]);
  const titleNode = $("h5.section-title, h4.section-title, h3.section-title")
    .filter((_idx: number, element: any) =>
      relatedLabels.has(normalizeText($(element).text()))
    )
    .first();

  let containers: any[] = [];
  if (titleNode.length) {
    const section = titleNode.closest("section");
    if (section.length) {
      containers = section.find(".movie_horizontal").toArray();
    } else {
      containers = titleNode
        .closest(".section-head")
        .nextAll(".movie_horizontal")
        .toArray();
    }
  }

  if (containers.length === 0) {
    containers = $(
      ".related-movies, .related-posts, .movie-related, .related, .movie_horizontal"
    ).toArray();
  }

  if (containers.length === 0) {
    return undefined;
  }

  const related: NonNullable<Info["related"]> = [];
  const seen = new Set<string>();

  containers.forEach((element: any) => {
    const item = $(element);
    const primaryAnchor = item.find(".movie_horizontal-title a[href]").first();
    const anchor = primaryAnchor.length ? primaryAnchor : item.find("a[href]").first();
    const href = anchor.attr("href") || "";
    const resolved = resolveUrl(href, baseUrl);
    if (!isDetailLink(resolved, baseUrl)) return;
    if (seen.has(resolved)) return;

    const title =
      anchor.text().trim() ||
      anchor.attr("aria-label") ||
      anchor.attr("title") ||
      "";
    if (!title) return;

    const image = extractImage(item, baseUrl);
    const type = /\/serie-tv\//i.test(resolved) ? "series" : "movie";

    related.push({
      title,
      link: resolved,
      image: image || undefined,
      type,
    });
    seen.add(resolved);
  });

  return related.length > 0 ? related : undefined;
};

async function loadTitle(link: string, context: ProviderContext) {
  const {axios, cheerio, commonHeaders} = context;
  const baseUrl = await resolveBaseUrl(context);
  const requestedUrl = resolveContentPageUrl(link, baseUrl);
  const res = await axios.get(requestedUrl, {
    headers: {...commonHeaders, Referer: `${baseUrl}/`},
    timeout: REQUEST_TIMEOUT,
  });
  const html = res.data || "";
  const $ = cheerio.load(html);
  const pageUrl = responsePageUrl(res, requestedUrl);
  const page = readTitlePage($, pageUrl);
  return {$, html, pageUrl, page, metadata: page && titleMetadata(page, pageUrl)};
}

function providerArtwork({$, pageUrl, metadata}: Awaited<ReturnType<typeof loadTitle>>) {
  const poster = $(".movie_entry-poster").first();
  const layer = $(".player .layer-image").first();
  return {
    poster: metadata?.poster || artworkUrl(poster.attr("data-src") || poster.attr("src"), pageUrl),
    background: metadata?.background || artworkUrl(layer.attr("data-src") || layer.attr("data-bg") || layer.attr("src"), pageUrl),
    logo: metadata?.logo,
  };
}

export const getArtwork = async function ({
  link, providerContext, fields = ["poster"], failedUrls = [],
}: {
  link: string;
  providerContext: ProviderContext;
  fields?: TmdbArtworkField[];
  failedUrls?: string[];
}): Promise<Partial<Record<TmdbArtworkField, string>> & {resolved?: boolean}> {
  try {
    const source = await loadTitle(link, providerContext);
    const identity = source.page ? readTitleIdentity(source.page.item) : {
      type: /\/serie-tv\//i.test(source.pageUrl) ? "series" as const : "movie" as const,
    };
    const candidates = await resolveArtwork(providerContext, identity, providerArtwork(source), fields, failedUrls);
    const result: Partial<Record<TmdbArtworkField, string>> = {};
    for (const field of fields) {
      const candidate = candidates[field]?.[0];
      if (candidate) result[field] = candidate.url;
    }
    return {...result, resolved: true};
  } catch {
    return {};
  }
};

export const getEpisodeThumbnail = async function ({
  link, seasonNumber, episodeNumber, providerContext, failedUrls = [],
}: {
  link: string;
  seasonNumber: number;
  episodeNumber: number;
  providerContext: ProviderContext;
  failedUrls?: string[];
}): Promise<{thumbnail?: string}> {
  try {
    const {page, pageUrl} = await loadTitle(link, providerContext);
    if (!page || page.kind !== "series") return {};
    const season = structuredSeasonLinks(page, pageUrl).find(item => item.seasonNumber === seasonNumber);
    const episode = season?.directLinks?.find(item => item.episodeNumber === episodeNumber);
    if (!season || !episode) return {};
    const [resolved] = await fillEpisodeFields(providerContext, {...readTitleIdentity(page.item), type: "series"},
      [{...season, directLinks: [episode]}], undefined, failedUrls);
    return {thumbnail: resolved?.directLinks?.[0]?.thumbnail};
  } catch {
    return {};
  }
};

export const getMeta = async function ({
  link,
  providerContext,
  purpose = "full",
}: {
  link: string;
  provider: string;
  providerContext: ProviderContext;
  purpose?: "full" | "hero";
}): Promise<Info> {
  try {
    const source = await loadTitle(link, providerContext);
    const {$, html, pageUrl, page, metadata} = source;
    const localArtwork = providerArtwork(source);

    const title =
      metadata?.title ||
      $(".movie_entry-title").first().text().trim() ||
      $("meta[property='og:title']").attr("content")?.trim() ||
      $("h1").first().text().trim() ||
      "";


    const jsonLdEntries = extractJsonLdBlocks(html);
    const jsonLd = pickJsonLd(jsonLdEntries);
    const jsonLdDescription = jsonLd
      ? cleanText(jsonLd.description || "")
      : "";
    const jsonLdGenres = jsonLd ? extractJsonLdTextList(jsonLd.genre) : [];
    const jsonLdActors = jsonLd ? extractPersonNames(jsonLd.actor) : [];
    const jsonLdDirectors = jsonLd ? extractPersonNames(jsonLd.director) : [];
    const jsonLdYear = jsonLd
      ? extractJsonLdYear(
          jsonLd.datePublished ||
            jsonLd.dateCreated ||
            jsonLd.startDate ||
            jsonLd.releaseDate
        )
      : "";
    const jsonLdRuntime = jsonLd ? parseIsoDuration(jsonLd.duration) : "";
    const jsonLdRating =
      jsonLd?.aggregateRating?.ratingValue != null
        ? String(jsonLd.aggregateRating.ratingValue)
        : "";
    const jsonLdCountries = jsonLd
      ? extractJsonLdTextList(
          jsonLd.countryOfOrigin || jsonLd.contentLocation || jsonLd.location
        )
      : [];
    const jsonLdImages = jsonLd ? extractJsonLdTextList(jsonLd.image) : [];

    const image =
      localArtwork.poster ||
      (!page ? artworkUrl(jsonLdImages[0], pageUrl) : "") ||
      "";

    const synopsis =
      metadata?.synopsis || cleanText($(".movie_entry-plot").text() || "") || jsonLdDescription;
    const imdbId = metadata?.imdbId || (!page ? extractImdbId(html) : "");
    const rating = metadata?.rating || $(".label.imdb").first().text().trim() || jsonLdRating;

    const yearRaw = metadata?.year || extractDetailValue($, "Anno") || jsonLdYear;
    const runtime = metadata?.runtime || extractDetailValue($, "Durata") || jsonLdRuntime;
    const country = extractDetailValue($, "Paese") || metadata?.country || jsonLdCountries[0] || "";
    const director =
      metadata?.director ||
      extractDetailValue($, "Regista") ||
      extractDetailValue($, "Regia") ||
      jsonLdDirectors[0] ||
      "";
    let genres = metadata?.genres || extractDetailList($, "Genere");
    if (genres.length === 0 && jsonLdGenres.length > 0) {
      genres = jsonLdGenres;
    }
    const castRaw = extractDetailValue($, "Cast");
    const cast = metadata?.cast || (castRaw
      ? castRaw
          .split(",")
          .map((value: string) => value.trim())
          .filter(Boolean)
      : jsonLdActors);

    const isSeries = page ? page.kind === "series" :
      $(".series-select").length > 0 || /\/serie-tv\//i.test(pageUrl);
    const identity: TitleIdentity = {
      ...(page ? readTitleIdentity(page.item) : {}),
      type: isSeries ? "series" : "movie",
      imdbId: imdbId || undefined,
    };
    const ids = resolveMissingIds(providerContext, identity);

    const currentRelated = page && structuredRelated(page, pageUrl);
    const related = currentRelated?.length ? currentRelated : extractRelatedItems($, pageUrl);

    let linkList: Link[] = [];
    let episodesCount: number | undefined = undefined;
    const isUpcomingContent = page ? page.item.upcoming === true : hasUpcomingSignal([
      genres.join(" "),
      synopsis,
      title,
    ]);
    const availability = extractAvailabilityDate([
      metadata?.providerMetadata.releaseDate || "", String(yearRaw), synopsis, title,
    ]);

    if (isSeries) {
      const structured = page ? structuredSeasonLinks(page, pageUrl) : [];
      const seriesLinks = structured.length ? {
        linkList: structured,
        episodesCount: structured.reduce((total, season) => total + (season.directLinks?.length || 0), 0),
      } : buildSeriesLinks($, pageUrl, {
        isUpcoming: isUpcomingContent,
        availabilityDate: availability.date,
        availabilityPrecision: availability.precision,
      });
      linkList = seriesLinks.linkList;
      episodesCount = seriesLinks.episodesCount || undefined;
      if (linkList.length === 0 && isUpcomingContent) {
        linkList = [
          {
            title: "Upcoming",
            titleKey: "Upcoming",
            availabilityStatus: "upcoming",
            availabilityDate: availability.date,
            availabilityPrecision: availability.precision,
          },
        ];
      }
    } else {
      const movieLink: Link = {
        title: "Play",
        titleKey: "Play",
        availabilityStatus: isUpcomingContent ? "upcoming" : "available",
      };

      if (isUpcomingContent) {
        movieLink.availabilityDate = availability.date;
        movieLink.availabilityPrecision = availability.precision;
      } else {
        movieLink.directLinks = [
          {
            title: "Play",
            titleKey: "Play",
            link: pageUrl,
            type: "movie",
          },
        ];
      }

      linkList = [movieLink];
    }

    const relatedIdentities = new Map<string, TitleIdentity>();
    for (const section of page?.related || []) {
      for (const item of records(section.items)) {
        const relatedUrl = titleUrl(item, pageUrl);
        if (relatedUrl) relatedIdentities.set(relatedUrl, readTitleIdentity(item));
      }
    }
    const [fields, candidates, seasons, relatedWithPosters] = await Promise.all([
      fillInfoFields(providerContext, identity, {
        title, synopsis, year: yearRaw || undefined, runtime, rating, genres, cast, trailers: metadata?.trailers,
      }, ids),
      resolveArtwork(providerContext, identity, {...localArtwork, poster: image}, artworkFields, [], ids),
      isSeries && purpose === "full" ? fillEpisodeFields(providerContext, identity, linkList, ids) : linkList,
      related?.length && purpose === "full" ? fillCardPosters(related, providerContext, relatedIdentities) : related,
    ]);
    const poster = candidates.poster?.[0];
    const backdrop = candidates.background?.[0];
    const logo = candidates.logo?.[0];
    const tags = fields.genres?.length ? fields.genres : undefined;
    const tagKeys = buildTagKeys(tags || []);

    return {
      ...fields,
      image: poster?.url || "",
      background: backdrop?.url,
      poster: poster?.url,
      logo: logo?.url,
      age: metadata?.age,
      studio: metadata?.studio,
      imdbId,
      country: country || undefined,
      director: director || undefined,
      type: identity.type,
      tags,
      tagKeys: Object.keys(tagKeys).length > 0 ? tagKeys : undefined,
      episodesCount,
      extra: {
        ...(metadata ? {ids: metadata.ids, altadefinizione: metadata.providerMetadata} : {}),
        artworkSources: {
          poster: poster?.source,
          background: backdrop?.source,
          logo: logo?.source,
        },
        artworkCandidates: candidates,
      },
      related: relatedWithPosters,
      linkList: seasons,
    };
  } catch (err) {
    console.error("altadefinizionez meta error", err);
    return {
      title: "",
      synopsis: "",
      image: "",
      imdbId: "",
      type: "movie",
      linkList: [],
    };
  }
};
