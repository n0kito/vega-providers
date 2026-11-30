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
import { resolveCxVideoTitle } from "./cxCompatibility";
import { ItalianPlaybackTitle, mappedItalianEpisode, withItalianPlayback } from "../utils/italianPlayback";
import { resolveAniBridgeEpisodeMappings } from "./mappings/ranges";
import { resolveAnimeMappings } from "./mappings/resolver";

type AnimeSubtitleIdentity = {
  anilistId?: number;
  malId?: number;
  isMovie: boolean;
  episodeNumber?: number;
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
      const animeId = await resolveCxVideoTitle(providerContext, videoId, signal);
      if (!animeId) return [];
      const props = await getCxTitle(baseHost, animeId, providerContext, "", videoId, signal);
      if (props.video?.is_hidden || !props.embedUrl) return [];
      const episode = props.episode;
      identifyAnime?.({
        anilistId: Number(props.anime.anilist_id) || undefined,
        malId: Number(props.anime.mal_id) || undefined,
        isMovie: props.anime.type === "movie",
        episodeNumber: episode?.seq_number_start === episode?.seq_number_end
          ? episode?.seq_number_start : undefined,
      });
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
  const streams = await getPrimaryStreams({
    ...args,
    identifyAnime: args.includeItalianSubtitles === false ? undefined : value => {anime = value;},
  });
  if (!anime || !streams.length || args.signal?.aborted) return streams;
  const title = await resolveAnimeSubtitleTitle(anime, args.providerContext).catch(() => undefined);
  return withItalianPlayback(streams, title, args.providerContext, args.signal, true);
};
