import { ProviderContext, Stream } from "../types";
import {
  buildStreamHeaders,
  extractDownloadUrl,
  extractFirstUrl,
  extractVixCloudStreams,
  normalizeUrl,
} from "./parsers/stream";
import { STREAM_HEADERS, TIMEOUTS } from "./config";
import { deduplicateStreams } from "../streamDedup";
import { isCxSource, resolveAnimeUnityOrigin } from "./sourceOrigin";
import { getCxEpisodes, getCxTitle, isPositiveId, parseCxEpisodeLink, readCxInventory, selectCxVideo } from "./cxSource";
import { readCxVideoTitle } from "./cxVideoCache";
import { legacyCxVideoTitle } from "./cxLegacyVideo";
import { ItalianPlaybackTitle, mappedItalianEpisode } from "../utils/italianPlayback";
import { withHttpPlayback } from "../utils/italianPlayback/highQuality";
import { resolveAniBridgeEpisodeMappings } from "./mappings/ranges";
import { resolveAnimeMappings } from "./mappings/resolver";
import { resolveAnimeGG } from "../utils/animegg";

type AnimeSubtitleIdentity = {
  anilistId?: number;
  malId?: number;
  isMovie: boolean;
  episodeNumber?: number;
  videoTitle?: Parameters<typeof resolveAnimeGG>[0];
};

type PlaybackRequest = {
  link: string;
  type: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
  includeItalianSubtitles?: boolean;
};

type EpisodeEdition = {animeId: number; groupId: number; videoId: number; language: string};

async function resolveAnimeSubtitleTitle(
  anime: AnimeSubtitleIdentity,
  providerContext: ProviderContext,
): Promise<ItalianPlaybackTitle | undefined> {
  if (!anime.isMovie && !isPositiveId(anime.episodeNumber)) return;
  const mappings = await resolveAnimeMappings({...anime, providerContext, includeLegacyImdb: false});
  if (anime.isMovie) {
    if (mappings.ids.tmdbMovieIds.length === 1) return {tmdbId: mappings.ids.tmdbMovieIds[0]};
    return;
  }
  return mappedItalianEpisode(
    resolveAniBridgeEpisodeMappings(mappings, anime.episodeNumber!).mappings,
  );
}

const getPrimaryStreams = async function ({
  link,
  signal,
  providerContext,
  identifyAnime,
  edition,
}: PlaybackRequest & {
  identifyAnime?: (anime: AnimeSubtitleIdentity) => void;
  edition?: EpisodeEdition;
}): Promise<Stream[]> {
  try {
    const { axios } = providerContext;
    if (signal?.aborted) return [];
    const baseHost = await resolveAnimeUnityOrigin(providerContext);
    const headers = {
      ...STREAM_HEADERS,
      Referer: `${baseHost}/`,
    };
    let referer = `${baseHost}/embed-url/${link}`;
    let embedCandidate: string;
    if (isCxSource(baseHost)) {
      const videoId = edition?.videoId ?? (/^\d+$/.test(link) ? Number(link) : 0);
      if (!isPositiveId(videoId)) return [];
      const animeId = edition?.animeId ?? await readCxVideoTitle(providerContext, videoId) ?? legacyCxVideoTitle(videoId);
      if (!animeId) return [];
      const props = await getCxTitle(baseHost, animeId, providerContext, "", videoId, signal);
      const episode = props.episode;
      if (edition ? props.anime.id !== animeId || episode?.id !== edition.groupId || props.video?.language !== edition.language
        : props.video?.is_hidden) return [];
      const singleEpisode = isPositiveId(episode?.seq_number_start) &&
        episode.seq_number_start === episode.seq_number_end;
      identifyAnime?.({
        anilistId: Number(props.anime.anilist_id) || undefined,
        malId: Number(props.anime.mal_id) || undefined,
        isMovie: props.anime.type === "movie",
        episodeNumber: singleEpisode ? episode.seq_number_start : undefined,
        videoTitle: singleEpisode ? {
          names: [props.anime.title, props.anime.title_ja, props.anime.title_it]
            .filter((name): name is string => typeof name === "string" && !!name.trim()),
          episode: Number(episode.number),
        } : undefined,
      });
      if (!props.embedUrl) return [];
      const player = new URL(props.embedUrl, baseHost);
      if (player.protocol !== "https:" || !/^(?:www\.)?vixcloud\.(?:co|cc)$/.test(player.hostname)) return [];
      embedCandidate = player.href;
      referer = `${baseHost}/anime/${props.anime.id}-${encodeURIComponent(props.anime.slug)}/${videoId}`;
    } else {
      const embedRes = await axios.get(referer, {
      headers,
      timeout: TIMEOUTS.LONG,
      validateStatus: () => true,
      maxRedirects: 0,
      signal,
      });

    const location = embedRes.headers?.location;
    const rawEmbed = typeof embedRes.data === "string" ? embedRes.data.trim() : "";
    embedCandidate =
      (location && location.startsWith("http") && location) ||
      extractFirstUrl(rawEmbed) ||
      rawEmbed;
    }
    const embedUrl = normalizeUrl(embedCandidate);

    if (!embedUrl || !embedUrl.startsWith("http")) {
      return [];
    }

    const pageRes = await axios.get(embedUrl, {
      headers: {
        ...headers,
        Referer: referer,
      },
      timeout: TIMEOUTS.LONG,
      signal,
    });

    const pageHtml = typeof pageRes.data === "string" ? pageRes.data : "";
    if (/window\.(?:masterPlaylist|streams)\s*=/.test(pageHtml)) {
      const streams = extractVixCloudStreams(
        pageHtml,
        embedUrl,
        STREAM_HEADERS["User-Agent"]
      );
      const downloadUrl = extractDownloadUrl(pageHtml);
      if (downloadUrl) {
        const type = downloadUrl.toLowerCase().includes(".m3u8")
          ? "m3u8"
          : "mp4";
        const streamHeaders = buildStreamHeaders(
          embedUrl,
          STREAM_HEADERS["User-Agent"]
        );
        const downloadStream: Stream = {
          server: "AnimeUnity Download",
          link: downloadUrl,
          type,
          headers: streamHeaders,
        };
        if (streams.length > 0) {
          return deduplicateStreams([...streams, downloadStream]);
        }
        return [downloadStream];
      }
      if (streams.length > 0) {
        return streams;
      }
    }

    const url = extractDownloadUrl(pageHtml);
    if (!url) {
      return [];
    }

    const type = url.toLowerCase().includes(".m3u8") ? "m3u8" : "mp4";
    const streamHeaders = buildStreamHeaders(
      embedUrl,
      STREAM_HEADERS["User-Agent"]
    );
    return deduplicateStreams([
      {
        server: "AnimeUnity",
        link: url,
        type,
        headers: streamHeaders,
      },
    ]);
  } catch (err) {
    console.error("animeunity stream error", err);
    return [];
  }
};

async function getEpisodeEditions(args: PlaybackRequest, route: NonNullable<ReturnType<typeof parseCxEpisodeLink>>) {
  const {providerContext, signal} = args;
  if (signal?.aborted || providerContext.animeUnityUnifiedEpisodes !== true) return [];
  const origin = await resolveAnimeUnityOrigin(providerContext);
  if (!isCxSource(origin)) return [];
  const props = await getCxTitle(origin, route.animeId, providerContext, "", undefined, signal);
  if (props.anime.id !== route.animeId) return [];
  const inventory = readCxInventory(props.loadedEpisodes);
  const group = inventory.episodes.find(episode => episode.id === route.groupId) ||
    (await getCxEpisodes(origin, route.animeId, inventory, providerContext, route.start, route.start + 1, signal))
      .find(episode => episode.id === route.groupId);
  if (!group || signal?.aborted) return [];

  const preferred = selectCxVideo(group, undefined, true);
  const videos = preferred ? [preferred, ...group.videos.filter(video => video.id !== preferred.id)] : group.videos;
  const results = await Promise.all(videos.map(async video => {
    let anime: AnimeSubtitleIdentity | undefined;
    const streams = await getPrimaryStreams({
      ...args,
      edition: {animeId: route.animeId, groupId: group.id, videoId: video.id, language: video.language},
      identifyAnime: value => {anime = value;},
    });
    return {anime, streams: streams.map(stream => ({
      ...stream, audioLanguage: video.language, server: `${stream.server} (${video.language.toUpperCase()})`,
    }))};
  }));
  const anime = results.find(result => result.anime)?.anime;
  const primary = deduplicateStreams(results.flatMap(result => result.streams));
  if (signal?.aborted) return primary;
  return completeStreams(args, primary, anime,
    anime?.videoTitle && resolveAnimeGG(anime.videoTitle, providerContext, signal));
}

async function completeStreams(args: PlaybackRequest, primary: Stream[], anime?: AnimeSubtitleIdentity, animeGG?: Promise<Stream | undefined>) {
  const subtitleTitle = anime && args.includeItalianSubtitles !== false
    ? resolveAnimeSubtitleTitle(anime, args.providerContext).catch(() => undefined)
    : undefined;
  const [extra, title] = await Promise.all([animeGG, subtitleTitle]);
  const streams = extra && !args.signal?.aborted ? deduplicateStreams([...primary, extra]) : primary;
  return withHttpPlayback(streams, title, args.providerContext, args.signal, true);
}

export const getStream = async function (args: PlaybackRequest): Promise<Stream[]> {
  const route = parseCxEpisodeLink(args.link);
  if (route) return getEpisodeEditions(args, route).catch(() => []);
  let anime: AnimeSubtitleIdentity | undefined;
  let animeGG: Promise<Stream | undefined> | undefined;
  const primary = await getPrimaryStreams({
    ...args,
    identifyAnime: value => {
      anime = value;
      if (value.videoTitle) {
        animeGG = resolveAnimeGG(value.videoTitle, args.providerContext, args.signal);
      }
    },
  });
  if (args.signal?.aborted) return primary;
  return completeStreams(args, primary, anime, animeGG);
};
