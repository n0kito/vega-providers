import { ProviderContext, Stream } from "../../types";
import { verifyHls } from "./verifyHls";

const ORIGIN = "https://embed.vidsrc.pk";
const TIMEOUT = 3000;
const PROBE_TIMEOUT = 7000;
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

function readPlayback(flight: string): {url: URL; italian: boolean; provider: unknown} | undefined {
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
          provider: result.data.provider,
        };
      }
    } catch {
      // Other Flight rows are framework metadata.
    }
  }
}

function hasItalianPlaylist(text: string): boolean {
  return /^#EXTM3U\r?\n/.test(text.trimStart()) && text.split(/\r?\n/).some(line =>
    /^#EXT-X-MEDIA:TYPE=(?:AUDIO|SUBTITLES),/i.test(line) &&
    /(?:^|,)(?:LANGUAGE="(?:it|ita)(?:-[^"]+)?"|NAME="Italian\b[^"]*")/i.test(line)
  );
}

export async function resolveVidSrcPk(
  id: string,
  episode: {season: number; episode: number} | undefined,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream | undefined> {
  if (signal?.aborted || typeof context.axios.post !== "function" ||
      !/^(?:tt\d+|[1-9]\d*)$/i.test(id)) return;
  const page = ORIGIN + (episode
    ? `/tv/${id}/${episode.season}/${episode.episode}`
    : `/movies/${id}`);
  try {
    const actions = await loadActions(page, context, signal);
    if (!actions || signal?.aborted) return;
    const requestPlayback = (timeout: number) => context.axios.post<string>(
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
    const playback = await requestPlayback(TIMEOUT);
    if (!playback || signal?.aborted) return;
    const headers = {Referer: page, Accept: "*/*"};
    const playlist = await verifyHls(playback.url.href, headers, context, signal, PROBE_TIMEOUT);
    if (!playlist || signal?.aborted) return;
    const italianInPlaylist = hasItalianPlaylist(playlist);
    if (!italianInPlaylist && !playback.italian) return;

    // Reading the master can consume its token. The player gets a separate URL.
    const fresh = await requestPlayback(PROBE_TIMEOUT);
    if (signal?.aborted || !fresh || fresh.url.href === playback.url.href ||
        fresh.provider !== playback.provider || (!italianInPlaylist && !fresh.italian)) return;
    return {server: "VidSrc.pk", link: fresh.url.href, type: "m3u8", headers};
  } catch {
    // A deployment can rotate the playback actions.
    cached = undefined;
  }
}
