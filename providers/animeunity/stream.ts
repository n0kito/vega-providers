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

export const getStream = async function ({
  link,
  signal,
  providerContext,
}: {
  link: string;
  type: string;
  signal: AbortSignal;
  providerContext: ProviderContext;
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
