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
import { getCxTitle, isPositiveId } from "./cxSource";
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
}: {
  link: string;
  type: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
  identifyAnime?: (anime: AnimeSubtitleIdentity) => void;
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
      const videoId = /^\d+$/.test(link) ? Number(link) : 0;
      if (!isPositiveId(videoId)) return [];
      const animeId = await readCxVideoTitle(providerContext, videoId) ?? legacyCxVideoTitle(videoId);
      if (!animeId) return [];
      const props = await getCxTitle(baseHost, animeId, providerContext, "", videoId, signal);
      if (props.video?.is_hidden) return [];
      const episode = props.episode;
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

export const getStream = async function (args: {
  link: string;
  type: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
  includeItalianSubtitles?: boolean;
}): Promise<Stream[]> {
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
  const subtitleTitle = anime && args.includeItalianSubtitles !== false
    ? resolveAnimeSubtitleTitle(anime, args.providerContext).catch(() => undefined)
    : undefined;
  const [extra, title] = await Promise.all([animeGG, subtitleTitle]);
  const streams = extra && !args.signal?.aborted ? deduplicateStreams([...primary, extra]) : primary;
  return withHttpPlayback(streams, title, args.providerContext, args.signal, true);
};
