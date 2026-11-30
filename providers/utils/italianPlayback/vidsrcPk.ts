import { ProviderContext, Stream, TextTracks } from "../../types";
import { verifyHls } from "./verifyHls";

const ORIGIN = "https://embed.vidsrc.pk";
const TIMEOUT = 3000;
const ACTION_TIMEOUT = 6000;
const PROBE_TIMEOUT = 7000;
const SUBTITLE_TIMEOUT = 4500;
const MAX_SUBTITLE_SIZE = 512 * 1024;
const ACTION_TTL = 15 * 60 * 1000;
const EXPORTS = /\.d\(\w+,\{TR:function\(\)\{return (\w+)\},mU:function\(\)\{return (\w+)\}/;

type Actions = { movie: string; tv: string };
let cached: { actions: Actions; expires: number } | undefined;

function readActions(script: string): Actions | undefined {
  // Next's public player bundle identifies its movie and TV server actions.
  const exports = EXPORTS.exec(script);
  if (!exports) return;
  const module = script.slice(exports.index, exports.index + 1400);
  const reference = (name: string) => module.match(
    new RegExp(`(?:var |,)${name}=\\(0,\\w+\\.\\$\\)\\("([a-f0-9]{40,})"\\)`)
  )?.[1];
  const movie = reference(exports[1]);
  const tv = reference(exports[2]);
  if (movie && tv) return {movie, tv};
}

async function loadActions(
  page: string,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Actions | undefined> {
  if (cached && cached.expires > Date.now()) return cached.actions;
  const response = await context.axios.get<string>(page, {timeout: TIMEOUT, signal});
  const $ = context.cheerio.load(response.data);
  const chunks = $("script[src]").toArray()
    .map(element => $(element).attr("src") || "")
    .filter(path => /^\/_next\/static\/chunks\/\d+-[a-f0-9]+\.js$/.test(path));
  if (!chunks.length) return;
  const results = await Promise.all(chunks.map(path =>
    context.axios.get<string>(ORIGIN + path, {timeout: TIMEOUT, signal})
      .then(response => readActions(response.data), () => undefined)
  ));
  const actions = results.find((value): value is Actions => !!value);
  if (actions && !signal?.aborted) cached = {actions, expires: Date.now() + ACTION_TTL};
  return actions;
}

function hasItalianTrack(tracks: unknown): boolean {
  return Array.isArray(tracks) && tracks.some(track =>
    /^(?:it|ita)(?:-[a-z]+)?$/i.test(track?.lang || track?.language || "") ||
    /^Italian\b/i.test(track?.label || "")
  );
}

function readPlayback(flight: string): {url: URL; italian: boolean; provider?: string} | undefined {
  for (const line of flight.split(/\r?\n/)) {
    if (!/^[a-f0-9]+:\{/i.test(line)) continue;
    try {
      const result = JSON.parse(line.slice(line.indexOf(":") + 1));
      if (result?.success !== true || typeof result.data?.link !== "string") continue;
      const url = new URL(result.data.link, ORIGIN);
      if (url.origin === ORIGIN && !url.username && !url.password &&
          /^\/__stream\/hls2?$/.test(url.pathname)) {
        return {
          url,
          italian: hasItalianTrack(result.data.audioTracks) || hasItalianTrack(result.data.subtitles),
          provider: typeof result.data.provider === "string" ? result.data.provider : undefined,
        };
      }
    } catch {
      // Other Flight rows are framework metadata.
    }
  }
}

function playbackPage(id: string, episode?: {season: number; episode: number}): string {
  return ORIGIN + (episode ? `/tv/${id}/${episode.season}/${episode.episode}` : `/movies/${id}`);
}

function requestPlayback(
  page: string,
  actions: Actions,
  id: string,
  episode: {season: number; episode: number} | undefined,
  context: ProviderContext,
  signal: AbortSignal,
  timeout: number,
) {
  return context.axios.post<string>(
    page,
    JSON.stringify(episode ? [id, episode.season, episode.episode, "", "auto"] : [id, "", "auto"]),
    {
      headers: {
        "Next-Action": episode ? actions.tv : actions.movie,
        "Content-Type": "text/plain;charset=UTF-8",
        Accept: "text/x-component",
      },
      responseType: "text",
      timeout,
      signal,
    },
  ).then(response => readPlayback(response.data));
}

export async function refreshVidSrcPkPlayback({
  stream,
  previousUrl,
  providerContext: context,
  signal,
}: {
  stream: Stream;
  previousUrl?: string;
  providerContext: ProviderContext;
  signal: AbortSignal;
}): Promise<Stream | undefined> {
  const source = stream.vidsrcPk;
  if (!source || signal?.aborted || !/^(?:tt\d+|[1-9]\d*)$/i.test(source.id)) return;
  const {id, episode, upstream, italianInPlaylist} = source;
  if (episode && (!Number.isSafeInteger(episode.season) || episode.season < 0 ||
      !Number.isSafeInteger(episode.episode) || episode.episode < 1)) return;
  const page = playbackPage(id, episode);
  try {
    const actions = await loadActions(page, context, signal);
    if (!actions || signal?.aborted) return;
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
      try {
        const fresh = await requestPlayback(page, actions, id, episode, context, signal, PROBE_TIMEOUT);
        if (signal?.aborted) return;
        if (fresh && fresh.url.href !== stream.link && fresh.url.href !== previousUrl &&
            fresh.provider === upstream && (italianInPlaylist || fresh.italian)) {
          return {...stream, link: fresh.url.href, headers: {Referer: page, Accept: "*/*"}};
        }
      } catch (error) {
        if (!isTransient(error)) throw error;
      }
    }
  } catch {
    cached = undefined;
  }
}

function hasItalianPlaylist(text: string): boolean {
  return /^#EXTM3U\r?\n/.test(text.trimStart()) && text.split(/\r?\n/).some(line =>
    /^#EXT-X-MEDIA:TYPE=(?:AUDIO|SUBTITLES),/i.test(line) &&
    /(?:^|,)(?:LANGUAGE="(?:it|ita)(?:-[^"]+)?"|NAME="Italian\b[^"]*")/i.test(line)
  );
}

async function resolveStandaloneSubtitles(
  master: string,
  masterUrl: URL,
  headers: Record<string, string>,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<TextTracks> {
  const tracks = master.split(/\r?\n/).flatMap(line => {
    if (!/^#EXT-X-MEDIA:TYPE=SUBTITLES,/i.test(line)) return [];
    const title = line.match(/(?:^|,)NAME="([^"]+)"/i)?.[1];
    const language = line.match(/(?:^|,)LANGUAGE="([^"]+)"/i)?.[1];
    const uri = line.match(/(?:^|,)URI="([^"]+)"/i)?.[1];
    if (!title || !language || !uri || !/^(?:forced-)?(?:it|ita)(?:-|$)/i.test(language)) return [];
    try {
      const url = new URL(uri, masterUrl);
      if (url.origin === ORIGIN && !url.username && !url.password) {
        return [{title, language, uri: url.href}];
      }
    } catch {}
    return [];
  });

  const subtitles = await Promise.all(tracks.slice(0, 4).map(async track => {
    try {
      const {data} = await context.axios.get<string>(track.uri, {
        headers, signal, timeout: SUBTITLE_TIMEOUT,
        responseType: "text", maxContentLength: MAX_SUBTITLE_SIZE,
      });
      if (typeof data === "string" && data.length <= MAX_SUBTITLE_SIZE &&
          /^WEBVTT\b/.test(data.trimStart())) {
        return {...track, type: "text/vtt" as const, inlineVtt: data};
      }
    } catch {
      // An unavailable caption must not prevent playback.
    }
  }));
  return subtitles.filter(track => !!track);
}

function isTransient(error: unknown): boolean {
  const failure = error as {response?: {status?: number}; code?: string} | undefined;
  const status = failure?.response?.status ?? 0;
  return status === 403 || status === 408 || status === 429 || status >= 500 ||
    /^(?:ECONNABORTED|ETIMEDOUT|ERR_NETWORK)$/.test(failure?.code ?? "");
}

export async function resolveVidSrcPk(
  id: string,
  episode: {season: number; episode: number} | undefined,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream | undefined> {
  if (signal?.aborted || typeof context.axios.post !== "function" ||
      !/^(?:tt\d+|[1-9]\d*)$/i.test(id)) return;
  const page = playbackPage(id, episode);
  try {
    const actions = await loadActions(page, context, signal);
    if (!actions || signal?.aborted) return;
    const request = (timeout: number) =>
      requestPlayback(page, actions, id, episode, context, signal, timeout);
    const headers = {Referer: page, Accept: "*/*"};
    let previousProbeUrl: string | undefined;
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
      try {
        const playback = await request(ACTION_TIMEOUT);
        if (!playback || signal?.aborted || playback.url.href === previousProbeUrl) return;
        previousProbeUrl = playback.url.href;
        const playlist = await verifyHls(playback.url.href, headers, context, signal, PROBE_TIMEOUT);
        if (!playlist || signal?.aborted) return;
        const italianInPlaylist = hasItalianPlaylist(playlist);
        if (!italianInPlaylist && !playback.italian) return;

        // Reading the master can consume its token. The player gets a separate URL.
        const [fresh, subtitles] = await Promise.all([
          request(PROBE_TIMEOUT),
          resolveStandaloneSubtitles(playlist, playback.url, headers, context, signal),
        ]);
        if (signal?.aborted || !fresh || fresh.url.href === playback.url.href ||
            fresh.provider !== playback.provider || (!italianInPlaylist && !fresh.italian)) return;
        return {
          server: "VidSrc.pk",
          link: fresh.url.href,
          type: "m3u8",
          headers,
          ...(subtitles.length ? {subtitles} : {}),
          vidsrcPk: {
            id, episode, upstream: playback.provider, italianInPlaylist,
            standaloneSubtitleNames: subtitles.map(track => track.title),
          },
        };
      } catch (error) {
        if (attempt > 0 || signal?.aborted || !isTransient(error)) throw error;
      }
    }
  } catch {
    // A deployment can rotate the playback actions.
    cached = undefined;
  }
}
