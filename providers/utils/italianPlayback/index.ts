import { ExternalEpisodeMapping, ProviderContext, Stream, TextTracks } from "../../types";
import { deduplicateStreams } from "../../streamDedup";
import { resolveVidSrcPk } from "./vidsrcPk";

export type ItalianPlaybackTitle = {
  imdbId?: string | number;
  tmdbId?: string | number;
  episode?: {season: number; episode: number};
};

const VIDRIFT = "https://embed.vidrift.net";
const SUBTITLE_TIMEOUT = 2400;

export function mappedItalianEpisode(mappings?: ExternalEpisodeMapping[]): ItalianPlaybackTitle | undefined {
  const tmdb = mappings?.filter(mapping => mapping.provider === "tmdb_show");
  if (tmdb?.length !== 1 || tmdb[0].episodeNumbers.length !== 1 ||
      tmdb[0].seasonNumber == null) return;
  return {
    tmdbId: tmdb[0].id,
    episode: {season: tmdb[0].seasonNumber, episode: tmdb[0].episodeNumbers[0]},
  };
}

async function verifiedSubtitle(
  context: ProviderContext,
  signal: AbortSignal,
  uri: string,
): Promise<TextTracks[number] | undefined> {
  try {
    const {data} = await context.axios.get<string>(uri, {
      responseType: "text",
      headers: {Accept: "text/vtt"},
      timeout: SUBTITLE_TIMEOUT,
      signal,
    });
    if (!signal?.aborted && typeof data === "string" && /^WEBVTT\b/.test(data.trimStart()) &&
        /\d{2}:\d{2}\.\d{3}\s+-->\s+/.test(data)) {
      return {title: "Italiano (VidRift)", language: "it", type: "text/vtt", uri};
    }
  } catch {
    // An unavailable subtitle leaves playback intact.
  }
}

export async function withItalianPlayback(
  streams: Stream[],
  title: ItalianPlaybackTitle | undefined,
  context: ProviderContext,
  signal: AbortSignal,
  {
    subtitlesOnly = false,
    resolveAdditionalSources,
  }: {
    subtitlesOnly?: boolean;
    resolveAdditionalSources?: (tmdb: string, episode: ItalianPlaybackTitle["episode"]) => Promise<Stream[]>;
  } = {},
): Promise<Stream[]> {
  if (!title || signal?.aborted || (subtitlesOnly && !resolveAdditionalSources && !streams.length)) return streams;
  const tmdb = String(title.tmdbId || "").trim();
  const imdb = String(title.imdbId || "").trim().toLowerCase();
  const episode = title.episode;
  if (episode && (!Number.isSafeInteger(episode.season) || episode.season < 0 ||
      !Number.isSafeInteger(episode.episode) || episode.episode < 1)) return streams;
  const id = /^[1-9]\d*$/.test(tmdb) ? tmdb : /^tt\d+$/.test(imdb) ? imdb : "";
  if (!id) return streams;

  const path = episode ? `tv/${tmdb}/${episode.season}/${episode.episode}` : `movie/${tmdb}`;
  const canLoadSubtitles = /^[1-9]\d*$/.test(tmdb);
  const [source, subtitle, directSources] = await Promise.all([
    subtitlesOnly ? undefined : resolveVidSrcPk(id, episode, context, signal),
    canLoadSubtitles ? verifiedSubtitle(context, signal, `${VIDRIFT}/api/subtitles/${path}/it`) : undefined,
    canLoadSubtitles ? resolveAdditionalSources?.(tmdb, episode) : undefined,
  ]);
  if (signal?.aborted) return streams;
  const output = source || directSources?.length
    ? deduplicateStreams([...streams, ...(directSources || []), ...(source ? [source] : [])]) : streams;
  if (!subtitle) return output;
  return output.map(stream => {
    if (!/^(?:m3u8|mp4)$/i.test(stream.type) ||
        stream.subtitles?.some(track => track.uri === subtitle.uri)) return stream;
    return {...stream, subtitles: [...(stream.subtitles || []), subtitle]};
  });
}
