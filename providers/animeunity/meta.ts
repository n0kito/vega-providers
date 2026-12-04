import { ContentInventory, Info, ProviderContext } from "../types";
import {
  buildMetaFromInfo,
  extractAnimeId,
  mapRelatedBase,
  MetaPayload,
  parseAnimeFromHtml,
  RelatedItem,
} from "./parsers/meta";
import { buildAnimeLink, normalizeImageUrl } from "./utils";
import { DEFAULT_HEADERS, TIMEOUTS } from "./config";
import { isCxSource, resolveAnimeUnityOrigin } from "./sourceOrigin";
import { cxLanguageFromLink, cxLegacyLanguage, cxSlugFromLink, getCxTitle, normalizeCxTitle } from "./cxSource";
import { AnimeUnityArtwork, resolveAniZipArtwork } from "./artwork";
import { resolveAnimeUnityCinemetaMetadata } from "./cinemeta";
import { resolveAnimeUnityTrailer } from "./trailers";
import {
  buildAniBridgeExtra,
  parseSeasonScope,
  resolveAnimeMappings,
} from "./mappings";
import {
  resolveAnimeTmdbMetadata,
  resolveTmdbSeasonLayout,
  selectPrimaryTmdbId,
  selectTmdbPreferredArtwork,
  selectTmdbPreferredArtworkSources,
} from "./tmdb";
import { resolveTvdbArtworkMetadata } from "./tvdb";
import { deduplicateAnimeVariantPosts } from "./variants";
import { buildTmdbSeasonEpisodeLinks, getOfflineSeasonLayout } from "./seasonLinks";
import { fetchAnimeUnityEpisodeRecords } from "./episodeRecords";
import { resolveAnimeLogoFallback } from "./logoFallback";
import { hasConflictingArtworkTargets, verifyArtworkTargets } from "./artworkTargetValidation";
import { loadAnimeCatalogArtwork, loadAnimeCatalogWork } from "./downloadedCatalog";
import type { AnimeCatalogWork } from "./downloadedCatalog";
import { catalogArtwork, resolveCatalogMapping } from "./catalogMetadata";

async function readTitleInfo(
  baseHost: string, animeId: number, link: string, context: ProviderContext,
) {
  if (!isCxSource(baseHost)) {
    const response = await context.axios.get(`${baseHost}/info_api/${animeId}/`, {
      headers: DEFAULT_HEADERS, timeout: TIMEOUTS.LONG,
    });
    return response.data;
  }
  const slug = cxSlugFromLink(link);
  const props = await getCxTitle(baseHost, animeId, context, slug);
  const unified = context.animeUnityUnifiedEpisodes === true;
  const language = unified ? undefined : cxLanguageFromLink(link) || cxLegacyLanguage(animeId, props.anime.id);
  return normalizeCxTitle(props, language, true, unified);
}

/** Cheap status/count check that deliberately skips external metadata lookups. */
export const getContentInventory = async ({
  link,
  providerContext,
}: {
  link: string;
  providerContext: ProviderContext;
}): Promise<ContentInventory> => {
  const animeId = extractAnimeId(link);
  if (!animeId) throw new Error("Invalid AnimeUnity anime id");
  const baseHost = await resolveAnimeUnityOrigin(providerContext);
  const info = await readTitleInfo(baseHost, animeId, link, providerContext);
  const count = Number(info?.episodes_count);
  if (!info || !Number.isFinite(count) || count < 0) {
    throw new Error("Incomplete AnimeUnity content inventory");
  }
  const parsed = buildMetaFromInfo(info, baseHost, animeId);
  return {
    complete: true,
    status: String(info.status || "").trim(),
    episodesCount: info.sourceEpisodeCount ?? count,
    availabilityStatus: parsed.linkList[0]?.availabilityStatus,
  };
};

function selectPrimaryTvdbTarget(
  mappingResolution: Awaited<ReturnType<typeof resolveAnimeMappings>>,
  isMovie: boolean,
): { id: number; mediaType: "series" | "movie"; seasonNumber?: number } | null {
  const metadataTargets =
    mappingResolution.metadataTargets || mappingResolution.targets;
  if (isMovie) {
    const selectedId =
      metadataTargets.find(target => target.provider === "tvdb_movie")?.id ||
      "";
    const id = Number.parseInt(selectedId, 10);
    return Number.isFinite(id) && id > 0 ? { id, mediaType: "movie" } : null;
  }

  const targets = metadataTargets.filter(
    (target) => target.provider === "tvdb_show",
  );
  const selectedId = targets[0]?.id ||
    (mappingResolution.metadataTargets ? "" : String(mappingResolution.ids.tvdbShowIds[0] || ""));
  const id = Number.parseInt(selectedId, 10);
  if (!Number.isFinite(id) || id <= 0) return null;

  const matchingTargets = targets.filter((target) => target.id === selectedId);
  const seasons = matchingTargets.map((target) =>
    parseSeasonScope(target.scope),
  );
  const scopedSeasons = Array.from(
    new Set(seasons.filter((season): season is number => season != null)),
  );
  const seasonNumber =
    matchingTargets.length > 0 &&
    seasons.every((season) => season != null) &&
    scopedSeasons.length === 1
      ? scopedSeasons[0]
      : undefined;

  return { id, mediaType: "series", seasonNumber };
}

async function resolveSeasonMappedLinks({
  animeId,
  baseHost,
  metaPayload,
  mappingResolution,
  providerContext,
  purpose,
}: {
  animeId: number;
  baseHost: string;
  metaPayload: MetaPayload;
  mappingResolution: Awaited<ReturnType<typeof resolveAnimeMappings>>;
  providerContext: ProviderContext;
  purpose: "full" | "hero";
}): Promise<Info["linkList"]> {
  let seasonMappedLinkList = buildTmdbSeasonEpisodeLinks({
    animeId,
    totalCount: metaPayload.episodesCount,
    mappingResolution,
  });
  const needsTmdbSeasonLayout =
    purpose !== "hero" &&
    !metaPayload.isMovie &&
    Number(metaPayload.episodesCount || 0) > 0 &&
    seasonMappedLinkList.length > 0;
  if (needsTmdbSeasonLayout) {
    const tmdbTarget = selectPrimaryTmdbId(mappingResolution, false);
    const liveLayout = tmdbTarget?.type === "tv"
      ? await resolveTmdbSeasonLayout({providerContext, id: tmdbTarget.id})
      : null;
    const tmdbSeasons = liveLayout?.length ? liveLayout
      : tmdbTarget?.type === "tv" ? getOfflineSeasonLayout(animeId, tmdbTarget.id) : undefined;
    if (tmdbSeasons?.length) {
      const mappedSeasonNumbers = new Set(
        mappingResolution.targets
          .filter(
            target =>
              target.provider === "tmdb_show" &&
              target.id === String(tmdbTarget?.id || "") &&
              Object.keys(target.ranges || {}).length > 0,
          )
          .map(target => parseSeasonScope(target.scope))
          .filter((season): season is number => season != null && season > 0),
      );
      const mappedTmdbSeasons = tmdbSeasons.filter(season =>
        mappedSeasonNumbers.has(season.seasonNumber),
      );
      const tmdbEpisodeCount = mappedTmdbSeasons
        .reduce((total, season) => total + Number(season.episodeCount || 0), 0);
      const declaredEpisodeCount = Number(metaPayload.episodesCount || 0);
      const shouldInspectSourceRecords =
        mappedTmdbSeasons.length > 1 &&
        tmdbEpisodeCount > 0 &&
        declaredEpisodeCount !== tmdbEpisodeCount &&
        Math.abs(declaredEpisodeCount - tmdbEpisodeCount) <=
          Math.max(10, Math.ceil(tmdbEpisodeCount * 0.05));
      const sourceRecords = shouldInspectSourceRecords
        ? await fetchAnimeUnityEpisodeRecords({
            providerContext,
            baseHost,
            animeId,
            totalCount: declaredEpisodeCount,
          }).catch(() => undefined)
        : undefined;
      seasonMappedLinkList = buildTmdbSeasonEpisodeLinks({
        animeId,
        totalCount: metaPayload.episodesCount,
        mappingResolution,
        tmdbSeasons,
        sourceRecords,
      });
    }
  }
  return seasonMappedLinkList.length > 0
    ? seasonMappedLinkList
    : metaPayload.linkList;
}

function captureAsync<T>(promise: Promise<T>): Promise<
  { value: T; error?: never } | { value?: never; error: unknown }
> {
  return promise.then(
    value => ({ value }),
    error => ({ error }),
  );
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const output: R[] = [];
  for (let index = 0; index < items.length; index += limit) {
    const batch = items.slice(index, index + limit);
    output.push(...(await Promise.all(batch.map(mapper))));
  }
  return output;
}

async function resolveTitleCards(
  items: RelatedItem[],
  axios: ProviderContext["axios"],
  baseHost: string,
): Promise<Info["related"]> {
  const resolvedItems = await mapWithConcurrency(items, 6, async (item) => {
    if (!item.id || isCxSource(baseHost)) return item;
    try {
      const detailRes = await axios.get(`${baseHost}/info_api/${item.id}/`, {
        headers: DEFAULT_HEADERS,
        timeout: TIMEOUTS.RELATED,
      });
      const detail = detailRes.data || {};
      const image = normalizeImageUrl(
        detail?.imageurl || detail?.cover || detail?.imageurl_cover,
      );
      const slug = detail?.slug || item.slug;
      return {
        ...item,
        slug,
        title:
          item.title ||
          detail?.title_eng ||
          detail?.title ||
          detail?.title_it ||
          "",
        link: buildAnimeLink(baseHost, item.id, slug),
        image: image || item.image,
        raw: {
          ...(item.raw || {}),
          ...detail,
          id: detail?.id || item.id,
        },
      };
    } catch (_) {
      return item;
    }
  });

  const entries = resolvedItems.map((item) => ({
    anime: {
      ...(item.raw || {}),
      id: item.raw?.id || item.id,
      slug: item.raw?.slug || item.slug,
      title_eng: item.raw?.title_eng || item.title,
      title: item.raw?.title || item.title,
      imageurl: item.raw?.imageurl || item.image,
    },
    post: {
      title: item.title,
      link: item.link,
      image: item.image || "",
      provider: "animeunity",
    },
  }));
  const grouped = deduplicateAnimeVariantPosts(entries);
  const byLink = new Map(resolvedItems.map((item) => [item.link, item]));

  return grouped.map((post) => {
    const item = byLink.get(post.link);
    return {
      title: post.title,
      link: post.link,
      image: post.image || item?.image || "",
      type: item?.type,
      year: item?.year,
      dubStatus: post.dubStatus,
      dubStatusKey: post.dubStatusKey,
      variants: post.variants,
    };
  });
}

export const getMeta = async function ({
  link,
  purpose = "full",
  providerContext,
}: {
  link: string;
  purpose?: "full" | "hero";
  providerContext: ProviderContext;
}): Promise<Info> {
  try {
    const { axios, cheerio } = providerContext;
    const baseHost = await resolveAnimeUnityOrigin(providerContext);
    const requestedId = extractAnimeId(link);
    if (!requestedId) {
      throw new Error("Invalid anime id");
    }

    const info = await readTitleInfo(baseHost, requestedId, link, providerContext) || {};
    const animeId: number = isCxSource(baseHost) ? info.id : requestedId;
    const unifiedEpisodes = isCxSource(baseHost) && providerContext.animeUnityUnifiedEpisodes === true;
    let animeFromHtml: any = null;
    if (purpose !== "hero" && !isCxSource(baseHost)) {
      try {
        const htmlRes = await axios.get(
          `${baseHost}/anime/${animeId}-${info?.slug || ""}`,
          { headers: DEFAULT_HEADERS, timeout: TIMEOUTS.LONG },
        );
        animeFromHtml = parseAnimeFromHtml(htmlRes.data, cheerio);
      } catch (_) {
        // ignore html fallback errors
      }
    }
    const metaPayload = buildMetaFromInfo(
      info,
      baseHost,
      animeId,
      animeFromHtml,
    );
    const providerIds = metaPayload.extra?.ids || {};
    const catalog = isCxSource(baseHost) ? await loadAnimeCatalogWork(providerContext, animeId) : undefined;
    const savedPoster = catalogArtwork(catalog, "poster");
    const savedBackground = catalogArtwork(catalog, "background");
    const savedLogo = catalogArtwork(catalog, "logo");
    const tmdbFields = (["logo", "poster", "background"] as const)
      .filter(field => field === "logo" ? !savedLogo : field === "poster" ? !savedPoster : !savedBackground);
    const mappingPromise = resolveCatalogMapping(catalog, metaPayload.isMovie, () => resolveAnimeMappings({
      providerContext,
      anilistId: providerIds.anilistId,
      malId: providerIds.malId,
      isMovie: metaPayload.isMovie,
    }), purpose === "full");
    const supplementalPromise = purpose === "hero"
      ? null
      : captureAsync(Promise.all([
          resolveTitleCards(metaPayload.relatedBase, axios, baseHost),
          isCxSource(baseHost)
            ? resolveTitleCards(mapRelatedBase(info.recommendations, baseHost), axios, baseHost)
            : undefined,
          resolveAnimeUnityTrailer({
            axios,
            anilistId: providerIds.anilistId,
            malId: providerIds.malId,
          }),
        ]));
    const mappingResolution = await mappingPromise;
    const seasonLinksPromise = captureAsync(resolveSeasonMappedLinks({
      animeId,
      baseHost,
      metaPayload,
      mappingResolution,
      providerContext,
      purpose,
    }));
    const artworkMapping = tmdbFields.length ? await verifyArtworkTargets({
      providerContext,
      mappingResolution,
      isMovie: metaPayload.isMovie,
      titles: [info?.title_eng, info?.title, info?.title_it,
        animeFromHtml?.title_eng, animeFromHtml?.title, metaPayload.title],
    }) : mappingResolution;
    const providerArtwork = {
      poster: metaPayload.poster,
      background: metaPayload.background,
      logo: info.images?.logo || undefined,
    };
    const tmdbMetadata = tmdbFields.length ? await resolveAnimeTmdbMetadata({
      providerContext,
      mappingResolution: artworkMapping,
      isMovie: metaPayload.isMovie,
      fields: tmdbFields,
    }) : null;

    let aniZipArtwork: AnimeUnityArtwork = {};
    let imdbId = mappingResolution.imdbId || "";
    const needsCinemeta =
      !(savedLogo || tmdbMetadata?.logo) ||
      !(savedPoster || tmdbMetadata?.poster || providerArtwork.poster) ||
      !(savedBackground || tmdbMetadata?.background);
    if (needsCinemeta && !imdbId) {
      aniZipArtwork = await resolveAniZipArtwork({
        providerContext,
        anilistId: providerIds.anilistId,
        malId: providerIds.malId,
      });
      imdbId = aniZipArtwork.imdbId || "";
    }

    const cinemetaMetadata = needsCinemeta
      ? await resolveAnimeUnityCinemetaMetadata({
          providerContext,
          imdbId,
          isMovie: metaPayload.isMovie,
        })
      : {};
    const tvdbTarget = selectPrimaryTvdbTarget(
      artworkMapping,
      metaPayload.isMovie,
    );
    const tvdbFields: Array<"logo" | "poster" | "background"> = [];
    if (!(savedPoster || tmdbMetadata?.poster)) tvdbFields.push("poster");
    if (!(savedLogo || tmdbMetadata?.logo || cinemetaMetadata.logo)) tvdbFields.push("logo");
    if (!(savedBackground || tmdbMetadata?.background || cinemetaMetadata.background)) {
      tvdbFields.push("background");
    }
    const tvdbMetadata =
      tvdbTarget && tvdbFields.length > 0
        ? await resolveTvdbArtworkMetadata({
            providerContext,
            tvdbId: tvdbTarget.id,
            mediaType: tvdbTarget.mediaType,
            seasonNumber: tvdbTarget.seasonNumber,
            fields: tvdbFields,
          })
        : null;
    const needsAniZip =
      !(savedLogo || tmdbMetadata?.logo || cinemetaMetadata.logo || tvdbMetadata?.logo) ||
      !(
        savedPoster ||
        tmdbMetadata?.poster ||
        tvdbMetadata?.poster ||
        providerArtwork.poster ||
        cinemetaMetadata.poster
      ) ||
      !(
        savedBackground ||
        tmdbMetadata?.background ||
        cinemetaMetadata.background ||
        tvdbMetadata?.background
      );
    if (needsAniZip && !Object.values(aniZipArtwork).some(Boolean)) {
      aniZipArtwork = await resolveAniZipArtwork({
        providerContext,
        anilistId: providerIds.anilistId,
        malId: providerIds.malId,
      });
      imdbId = imdbId || aniZipArtwork.imdbId || "";
    }
    const aniBridgeExtra = buildAniBridgeExtra(mappingResolution);
    const seasonLinksResult = await seasonLinksPromise;
    if ("error" in seasonLinksResult) throw seasonLinksResult.error;
    const supplementalResult = supplementalPromise
      ? await supplementalPromise
      : null;
    if (supplementalResult && "error" in supplementalResult) {
      throw supplementalResult.error;
    }
    const [related, recommendations, trailer] = supplementalResult?.value || [[], undefined, undefined];
    const artwork = selectTmdbPreferredArtwork({
      tmdb: tmdbMetadata,
      tvdb: tvdbMetadata,
      provider: providerArtwork,
      cinemeta: cinemetaMetadata,
      aniZip: aniZipArtwork,
    });
    const title = metaPayload.title;
    const titleKey = metaPayload.titleKey;

    const artworkSources: NonNullable<Info["extra"]>["artworkSources"] =
      selectTmdbPreferredArtworkSources({
        tmdb: tmdbMetadata,
        tvdb: tvdbMetadata,
        provider: providerArtwork,
        cinemeta: cinemetaMetadata,
        aniZip: aniZipArtwork,
      });

    const poster = savedPoster?.url || artwork.poster;
    const logo = savedLogo?.url || artwork.logo;
    const background = savedBackground?.url || artwork.background;
    if (savedPoster) artworkSources.poster = savedPoster.source;
    if (savedBackground) artworkSources.background = savedBackground.source;
    if (savedLogo) artworkSources.logo = savedLogo.source;

    return {
      titleKey,
      seasonLoading: "eager",
      title,
      synopsis: metaPayload.synopsis,
      image: background || poster,
      poster: poster || undefined,
      logo: logo || undefined,
      background: background || undefined,
      trailers: trailer ? [trailer] : undefined,
      imdbId,
      type: metaPayload.isMovie ? "movie" : "series",
      tags: metaPayload.tags,
      tagKeys: metaPayload.tagKeys,
      genres: metaPayload.genres,
      rating: metaPayload.rating,
      year: isCxSource(baseHost) ? info.year : undefined,
      runtime: isCxSource(baseHost) && info.runtime > 0 ? `${Math.round(info.runtime / 60)} min` : undefined,
      studio: metaPayload.studio || "",
      episodesCount: info.sourceEpisodeCount ?? metaPayload.episodesCount,
      extra: {
        ...metaPayload.extra,
        ids: {
          ...metaPayload.extra?.ids,
          ...aniBridgeExtra.ids,
        },
        mappings: aniBridgeExtra.mappings,
        artworkSources,
        ...(isCxSource(baseHost) ? {animeunity: {
          ...(unifiedEpisodes ? {unifiedEpisodes: true} : {}),
          japaneseTitle: info.title_ja || undefined,
          italianTitle: info.title_it || undefined,
          nextEpisode: info.next_episode_number ?? undefined,
          declaredEpisodeCount: info.total_episodes ?? undefined,
          adult: typeof info.is_adult === "boolean" ? info.is_adult : undefined,
          posterColor: info.poster_color || undefined,
          audio: Array.isArray(info.variants) ? info.variants : undefined,
          imageVariants: info.image_variants || undefined,
        }} : {}),
      },
      related,
      ...(recommendations !== undefined ? {recommendations} : {}),
      linkList: seasonLinksResult.value.map(group => {
        if (!group.episodesLink || (!unifiedEpisodes && !info.preferredAudio)) return group;
        const parts = group.episodesLink.split("|");
        parts[5] = unifiedEpisodes ? "unified" : info.preferredAudio;
        return {...group, episodesLink: parts.map(part => part ?? "").join("|")};
      }),
    };
  } catch (err) {
    console.error("animeunity meta error", err);
    return {
      title: "",
      synopsis: "",
      image: "",
      imdbId: "",
      type: "series",
      linkList: [],
    };
  }
};

type ArtworkRequest = {
  link: string;
  fields?: Array<"logo" | "poster" | "background">;
  failedUrls?: string[];
  hints?: { anilistId?: number; malId?: number; isMovie?: boolean };
  imageSize?: "original" | "w300" | "w780";
  providerContext: ProviderContext;
};

export const getArtwork = async (request: ArtworkRequest) => {
  const {link, fields = ["poster"], providerContext, failedUrls = []} = request;
  const animeId = extractAnimeId(link);
  if (!animeId || !/^https:\/\/(?:www\.)?animeunity\.cv\//i.test(link)) return getLiveArtwork(request);
  const artwork = await loadAnimeCatalogArtwork(providerContext, animeId);
  if (!artwork) return getLiveArtwork(request);
  const saved = Object.fromEntries(fields.flatMap(field => {
    const value = catalogArtwork(artwork, field, failedUrls, request.imageSize);
    return value ? [[field, value.url]] : [];
  }));
  const missing = fields.filter(field => !saved[field]);
  if (!missing.length) return {...saved, resolved: true};
  const catalog = await loadAnimeCatalogWork(providerContext, animeId);
  const live = await getLiveArtwork({...request, fields: missing}, catalog ?? artwork);
  return {...live, ...saved, resolved: live.resolved || Object.keys(saved).length > 0};
};

const getLiveArtwork = async function ({
  link,
  fields = ["poster"],
  failedUrls = [],
  hints,
  imageSize = "original",
  providerContext,
}: ArtworkRequest, catalog?: AnimeCatalogWork): Promise<{
  logo?: string;
  poster?: string;
  background?: string;
  resolved?: boolean;
}> {
  try {
    const { axios } = providerContext;
    const animeId = extractAnimeId(link);
    if (!animeId) return { resolved: false };
    const hintedAnilistId = Number(hints?.anilistId) || undefined;
    const hintedMalId = Number(hints?.malId) || undefined;
    let info: any = null;
    let inferredIsMovie = hints?.isMovie;
    if (!hintedAnilistId && !hintedMalId) {
      const baseHost = await resolveAnimeUnityOrigin(providerContext);
      info = await readTitleInfo(baseHost, animeId, link, providerContext) || {};
      inferredIsMovie = buildMetaFromInfo(
        info,
        baseHost,
        animeId,
        null,
      ).isMovie;
    }
    const mappingResolution = await resolveCatalogMapping(catalog, inferredIsMovie === true, () => resolveAnimeMappings({
      providerContext,
      anilistId: hintedAnilistId || Number(info?.anilist_id) || undefined,
      malId: hintedMalId || Number(info?.mal_id) || undefined,
      isMovie: inferredIsMovie === true,
      includeLegacyImdb: false,
    }));
    const isMovie =
      typeof inferredIsMovie === "boolean"
        ? inferredIsMovie
        : mappingResolution.ids.tmdbShowIds.length === 0 &&
          mappingResolution.ids.tmdbMovieIds.length > 0;
    if (!info && hasConflictingArtworkTargets(mappingResolution, isMovie)) {
      try {
        const baseHost = await resolveAnimeUnityOrigin(providerContext);
        info = await readTitleInfo(baseHost, animeId, link, providerContext) || {};
      } catch (_) {
        // Without a title the conflicting IDs will be excluded below.
      }
    }
    const artworkMapping = await verifyArtworkTargets({
      providerContext,
      mappingResolution,
      isMovie,
      titles: [info?.title_eng, info?.title, info?.title_it],
    });
    const sourceImages = async () => {
      if (info?.images) return info.images;
      const origin = await resolveAnimeUnityOrigin(providerContext);
      if (!isCxSource(origin)) return {};
      try {
        return (await readTitleInfo(origin, animeId, link, providerContext))?.images || {};
      } catch {
        return {};
      }
    };
    if (fields.length === 1 && fields[0] === "logo" && failedUrls.length > 0) {
      const logo = await resolveAnimeLogoFallback({
        providerContext,
        mappingResolution: artworkMapping,
        anilistId: hintedAnilistId || Number(info?.anilist_id) || undefined,
        malId: hintedMalId || Number(info?.mal_id) || undefined,
        isMovie,
        tvdbTarget: selectPrimaryTvdbTarget(artworkMapping, isMovie),
        failedUrls,
      });
      const providerLogo = logo ? undefined : (await sourceImages()).logo;
      return {
        logo: logo || (providerLogo && !failedUrls.includes(providerLogo) ? providerLogo : undefined),
        resolved: true,
      };
    }
    const tmdb = await resolveAnimeTmdbMetadata({
      providerContext,
      mappingResolution: artworkMapping,
      isMovie,
      fields,
      imageSize,
    });
    const missingFields = fields.filter((field) => !tmdb?.[field]);
    const tvdbTarget = selectPrimaryTvdbTarget(artworkMapping, isMovie);
    const tvdb =
      tvdbTarget && missingFields.length > 0
        ? await resolveTvdbArtworkMetadata({
            providerContext,
            tvdbId: tvdbTarget.id,
            mediaType: tvdbTarget.mediaType,
            seasonNumber: tvdbTarget.seasonNumber,
            fields: missingFields,
          })
        : null;
    const images = missingFields.some(field => !tvdb?.[field]) ? await sourceImages() : {};
    return {
      logo: tmdb?.logo || tvdb?.logo || (fields.includes("logo") ? images.logo : undefined),
      poster: tmdb?.poster || tvdb?.poster || (fields.includes("poster") ? images.poster : undefined),
      background: tmdb?.background || tvdb?.background || (fields.includes("background") ? images.banner : undefined),
      resolved: true,
    };
  } catch (_) {
    return { resolved: false };
  }
};
