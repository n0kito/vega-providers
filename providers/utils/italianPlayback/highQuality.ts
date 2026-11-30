import {AES} from "@stablelib/aes";
import {GCM} from "@stablelib/gcm";
import {ProviderContext, Stream} from "../../types";
import {ItalianPlaybackTitle, withItalianPlayback} from "./index";

type PlaybackHeaders = Record<string, string>;
type VideoSource = Omit<Stream, "headers">;
type Episode = {season: number; episode: number};

const TIMEOUT = 2300;
const VIDORA = "https://vidora.ac";
const VIDROCK = "https://vidrock.net";
const VIDZEE_PLAYER = "https://player.vidzee.wtf";

function requestHeaders(origin: string, context: ProviderContext): PlaybackHeaders {
  return {Referer: `${origin}/`, "User-Agent": context.commonHeaders?.["User-Agent"] ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36"};
}

function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("https://")) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return value;
  } catch {}
}

function readQuality(value: unknown): Stream["quality"] {
  const quality = String(value || "").match(/^(360|480|720|1080|2160)p?$/i)?.[1];
  return quality as Stream["quality"];
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) || [], pair => Number.parseInt(pair, 16));
}

function base64ToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), char => char.charCodeAt(0));
}

function playlistText(data: unknown): string | undefined {
  if (typeof data !== "string") return;
  const text = data.trimStart();
  if (/^#EXTM3U\b/.test(text) && /^#EXT(?:INF:|-X-STREAM-INF:)/m.test(text)) return text;
}

function firstPlaylistUri(playlist: string): string | undefined {
  return playlist.split(/\r?\n/).map(line => line.trim()).find(line => !!line && !line.startsWith("#"));
}

async function readInitializationPrefix(
  bytes: Uint8Array,
  keyTag: string,
  playlistUrl: string,
  context: ProviderContext,
  options: {headers: PlaybackHeaders; timeout: number; signal: AbortSignal},
): Promise<Uint8Array | undefined> {
  if (!/(?:^|,)METHOD=AES-128(?:,|$)/.test(keyTag)) return bytes;
  const keyUri = keyTag.match(/(?:^|,)URI="([^"]+)"/)?.[1];
  const iv = keyTag.match(/(?:^|,)IV=0x([\da-f]{32})(?:,|$)/i)?.[1];
  if (!keyUri || !iv || bytes.length < 16) return;
  const keyUrl = mediaUrl(new URL(keyUri, playlistUrl).href);
  if (!keyUrl) return;
  const {data} = await context.axios.get<ArrayBuffer>(keyUrl, {
    ...options, maxContentLength: 16, responseType: "arraybuffer",
  });
  const key = new Uint8Array(data);
  if (key.length !== 16) return;
  const prefix = new Uint8Array(16);
  const cipher = new AES(key);
  cipher.decryptBlock(bytes, prefix);
  cipher.clean();
  const ivBytes = hexToBytes(iv);
  return prefix.map((byte, index) => byte ^ ivBytes[index]);
}

async function verifyHls(
  link: string,
  headers: PlaybackHeaders,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<string | undefined> {
  const options = {headers, timeout: TIMEOUT, signal};
  const load = (uri: string) => context.axios.get<string>(uri, {...options, responseType: "text"})
    .then(({data}) => playlistText(data));
  const master = await load(link);
  if (!master) return;
  let playlist = master;
  if (master.includes("#EXT-X-STREAM-INF:")) {
    const variant = firstPlaylistUri(master);
    if (!variant) return;
    link = new URL(variant, link).href;
    const media = await load(link);
    if (!media) return;
    playlist = media;
  }
  const map = /^#EXT-X-MAP:[^\r\n]*\bURI="([^"]+)"/m.exec(playlist);
  const segment = map?.[1] || firstPlaylistUri(playlist);
  if (!segment) return;
  const offset = Number((map
    ? map[0].match(/\bBYTERANGE="\d+@(\d+)"/)
    : playlist.match(/^#EXT-X-BYTERANGE:\d+@(\d+)/m))?.[1] || 0);
  const segmentUrl = mediaUrl(new URL(segment, link).href);
  if (!segmentUrl || !Number.isSafeInteger(offset)) return;
  const response = await context.axios.get<ArrayBuffer>(segmentUrl, {
    ...options,
    headers: {...headers, Range: `bytes=${offset}-${offset + 31}`},
    maxContentLength: 65536,
    responseType: "arraybuffer",
  });
  const body = new Uint8Array(response.data);
  if (response.status !== 206 && !(response.status === 200 && map && offset === 0 && body.length <= 65536)) return;
  let bytes = body.subarray(0, 16);
  if (bytes.length < 8) return;
  if (map?.index != null) {
    const key = [...playlist.slice(0, map.index).matchAll(/^#EXT-X-KEY:([^\r\n]+)/gm)].pop()?.[1];
    if (key) {
      const prefix = await readInitializationPrefix(bytes, key, link, context, options);
      if (!prefix) return;
      bytes = prefix;
    }
  }
  const box = String.fromCharCode(...bytes.subarray(4, 8));
  // Some web players strip image containers before giving chunks to their decoder.
  if (bytes[0] === 0x47 || /^(?:ftyp|styp|moof|moov|sidx)$/.test(box) ||
      (!map && /^#EXT-X-KEY:[^\r\n]*\bMETHOD=AES-128(?:,|$)/m.test(playlist))) {
    return master;
  }
}

async function verifySource(
  source: VideoSource,
  headers: PlaybackHeaders,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream | undefined> {
  try {
    if (signal?.aborted) return;
    const options = {headers, timeout: TIMEOUT, signal};
    if (source.type === "mp4") {
      const response = await context.axios.head(source.link, options);
      if (!/^video\/mp4\b/i.test(String(response.headers["content-type"]))) return;
    } else {
      const data = await verifyHls(source.link, headers, context, signal);
      if (!data) return;
      const sizes = Array.from(data.matchAll(/^#EXT-X-STREAM-INF:[^\r\n]*?\bRESOLUTION=(\d+)x(\d+)/gm));
      if (sizes.length) {
        const best = Math.max(...sizes.map(([, width, height]) => Number(width) >= 3840 ? 2160 :
          Number(width) >= 1920 || Number(height) >= 1080 ? 1080 :
            Number(width) >= 1280 || Number(height) >= 720 ? 720 : 480));
        source = {...source, quality: readQuality(best)};
      }
    }
    if (!signal?.aborted) return {...source, headers};
  } catch {
    // A source can expire or reject native clients.
  }
}

type VidoraTrack = {url?: unknown; kind?: string; quality?: string; lang?: string; mode?: string};

async function resolveVidoraMp4(
  tmdb: string,
  episode: Episode | undefined,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream[]> {
  const headers = requestHeaders(VIDORA, context);
  const query = new URLSearchParams({tmdbId: tmdb, type: episode ? "tv" : "movie"});
  if (episode) {
    query.set("season", String(episode.season));
    query.set("episode", String(episode.episode));
  }
  const {data} = await context.axios.get<{tracks?: VidoraTrack[]}>(`https://stream.hls.lol/mbox?${query}`, {
    headers, timeout: TIMEOUT, signal,
  });
  if (!Array.isArray(data?.tracks)) return [];
  const tracks = data.tracks.filter(track => track?.kind === "mp4" && mediaUrl(track.url));
  const preferredTracks = [
    tracks.filter(track => track.mode === "original"),
    tracks.filter(track => /^(?:it|ita|italian|italiano)$/i.test(track.lang || "")),
  ];
  const verified = await Promise.all(preferredTracks.map(async (candidates, index) => {
    const candidate = candidates.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))[0];
    if (!candidate) return;
    return verifySource({
      server: index === 0 ? "Vidora MP4" : "Vidora MP4 (Italiano)",
      type: "mp4", link: mediaUrl(candidate.url)!, quality: readQuality(candidate.quality),
    }, headers, context, signal);
  }));
  return verified.filter((stream): stream is Stream => !!stream);
}

function qualityRank(value: unknown): number {
  return Number(readQuality(value)) || 0;
}

async function resolveVidoraHls(
  tmdb: string,
  episode: Episode | undefined,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream[]> {
  const headers = requestHeaders(VIDORA, context);
  const query = new URLSearchParams({tmdb, type: episode ? "tv" : "movie"});
  if (episode) {
    query.set("season", String(episode.season));
    query.set("episode", String(episode.episode));
  }
  const {data} = await context.axios.get<{
    servers?: Array<{cached?: boolean; streams?: VidoraTrack[]}>;
  }>(`https://pal.hls.lol/bandit/streams?${query}`, {headers, timeout: TIMEOUT, signal});
  if (!Array.isArray(data?.servers)) return [];
  const tracks = data.servers
    .flatMap(server => server?.cached && Array.isArray(server.streams) ? server.streams : [])
    .filter(track => track && mediaUrl(track.url) && qualityRank(track.quality) >= 720)
    .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))
    .slice(0, 2);
  const verified = await Promise.all(tracks.map(track => verifySource({
    server: "Vidora HLS", type: "m3u8", link: mediaUrl(track.url)!, quality: readQuality(track.quality),
  }, headers, context, signal)));
  const best = verified.find((stream): stream is Stream => !!stream);
  return best ? [best] : [];
}

async function getVidRockKey(context: ProviderContext, signal: AbortSignal): Promise<Uint8Array | undefined> {
  const cacheKey = "playback:vidrock:public-client-key";
  const cached = context.cache?.getString(cacheKey)?.match(/^(\d+):([\da-f]{64})$/i);
  if (cached && Date.now() - Number(cached[1]) < 3600000) return hexToBytes(cached[2]);
  const headers = requestHeaders(VIDROCK, context);
  const options = {headers, timeout: TIMEOUT, signal, responseType: "text" as const};
  const {data: html} = await context.axios.get<string>(VIDROCK, options);
  const asset = typeof html === "string" && html.match(/<script\b[^>]*\bsrc=["'](\/assets\/index-[\w-]+\.js)["']/i)?.[1];
  if (!asset) return;
  const {data: script} = await context.axios.get<string>(VIDROCK + asset, options);
  const key = typeof script === "string" &&
    script.match(/=["']([\da-f]{64})["'];function\s+\w+\([^)]*\)[\s\S]{0,900}\.importKey\(["']raw["'][\s\S]{0,180}["']AES-GCM["']/i)?.[1];
  if (!key) return;
  context.cache?.setString(cacheKey, `${Date.now()}:${key}`);
  return hexToBytes(key);
}

type VidRockSource = {url?: unknown; type?: string; language?: string};

function readVidRockUrl(value: unknown, key?: Uint8Array): string | undefined {
  const plain = mediaUrl(value);
  if (plain) return plain;
  if (typeof value !== "string" || !key || value.length < 38 || value.length > 4096 ||
      !/^[\w-]+={0,2}$/.test(value)) return;
  try {
    const bytes = base64ToBytes(value);
    const url = new GCM(new AES(key, true)).open(bytes.subarray(0, 12), bytes.subarray(12));
    if (url) return mediaUrl(String.fromCharCode(...url));
  } catch {
    // Invalid source envelope.
  }
}

// VidZee's public player decodes the source metadata with RC4-drop2048.
const VIDZEE_METADATA_KEY = hexToBytes("e4f9b27d8c1a6ef5037db98ac54e21f0b9d6c3a781fe42ad65c0e9b73f148a2d");

function readVidZeeUrl(data: {url?: unknown; c?: unknown}): string | undefined {
  const plain = mediaUrl(data?.url);
  if (plain) return plain;
  if (typeof data?.c !== "string" || data.c.length > 16000) return;
  try {
    const bytes = base64ToBytes(data.c);
    const state = Uint8Array.from({length: 256}, (_, index) => index);
    let right = 0;
    for (let index = 0; index < state.length; index++) {
      right = (right + state[index] + VIDZEE_METADATA_KEY[index % VIDZEE_METADATA_KEY.length]) & 255;
      [state[index], state[right]] = [state[right], state[index]];
    }
    let left = 0;
    right = 0;
    for (let index = -2048; index < bytes.length; index++) {
      left = (left + 1) & 255;
      right = (right + state[left]) & 255;
      [state[left], state[right]] = [state[right], state[left]];
      if (index >= 0) bytes[index] ^= state[(state[left] + state[right]) & 255];
    }
    const decoded = JSON.parse(String.fromCharCode(...bytes));
    return mediaUrl(decoded?.url);
  } catch {
    // Ignore a source if the public player format has changed.
  }
}

async function resolveVidZee(path: string, context: ProviderContext, signal: AbortSignal): Promise<Stream[]> {
  const headers = requestHeaders(VIDZEE_PLAYER, context);
  const mediaHeaders = {...headers, Origin: VIDZEE_PLAYER};
  const api = "https://core.vidzee.wtf/streams";
  const options = {headers, timeout: TIMEOUT, signal};
  const {data} = await context.axios.get<{languages?: string[]}>(`${api}/languages/${path}`, options)
    .catch(() => ({data: undefined}));
  const languages = Array.isArray(data?.languages)
    ? data.languages.filter(language => typeof language === "string" && /^[a-zÀ-ÿ -]{1,28}$/i.test(language))
    : [];
  const preferred = ["Italian", "Original", "Japanese", "English"]
    .flatMap(name => languages.filter(language => name.toLowerCase() === language.toLowerCase()));
  const servers = ["peak", ...Array.from(new Set([...preferred, "English", ...languages]))
    .slice(0, 3).map(name => `v6:${name}`)];
  const candidates = await Promise.allSettled(servers.map(async server => {
    const query = `s=${encodeURIComponent(server)}&e=1`;
    const {data: source} = await context.axios.get<{url?: unknown; c?: unknown}>(`${api}/${path}?${query}`, options);
    const link = readVidZeeUrl(source);
    if (!link) return;
    return verifySource({server: "VidZee", type: "m3u8", link}, mediaHeaders, context, signal);
  }));
  const best = candidates.find(result => result.status === "fulfilled" && result.value);
  return best?.status === "fulfilled" && best.value ? [best.value] : [];
}

async function resolveVidRock(path: string, context: ProviderContext, signal: AbortSignal): Promise<Stream[]> {
  const headers = requestHeaders(VIDROCK, context);
  const mediaHeaders = {...headers, Origin: VIDROCK};
  const {data} = await context.axios.get<Record<string, VidRockSource>>(`${VIDROCK}/api/${path}`, {
    headers: {...headers, Referer: `${VIDROCK}/${path}`}, timeout: TIMEOUT, signal,
  });
  if (!data || typeof data !== "object") return [];
  const candidates = Object.entries(data).filter(([server, source]) =>
    /^[\w -]{1,35}$/.test(server) && typeof source?.url === "string" && !!source.url &&
    (source.type === "hls" || source.type === "mp4"));
  const key = candidates.some(([, source]) => !mediaUrl(source.url))
    ? await getVidRockKey(context, signal).catch(() => undefined) : undefined;
  const languagePriority = (source: VidRockSource): number => {
    if (/^(?:italian[oa]?|ita?)$/i.test(source.language || "")) return 2;
    if (/^(?:english|original(?: audio)?|en)$/i.test(source.language || "")) return 1;
    return 0;
  };
  const sources = await Promise.all(candidates
    .sort(([, a], [, b]) => languagePriority(b) - languagePriority(a))
    .slice(0, 4)
    .map(async ([server, source]) => {
      const link = readVidRockUrl(source.url, key);
      if (!link) return;
      return verifySource({
        server: `VidRock ${server}`, type: source.type === "mp4" ? "mp4" : "m3u8", link,
      }, mediaHeaders, context, signal);
    }));
  return sources.filter((stream): stream is Stream => !!stream)
    .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
}

async function resolveHighQualityPlayback(
  tmdb: string,
  episode: Episode | undefined,
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream[]> {
  const path = episode ? `tv/${tmdb}/${episode.season}/${episode.episode}` : `movie/${tmdb}`;
  const results = await Promise.allSettled([
    resolveVidoraMp4(tmdb, episode, context, signal),
    resolveVidoraHls(tmdb, episode, context, signal),
    resolveVidRock(path, context, signal),
    resolveVidZee(path, context, signal),
  ]);
  return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

export function withHttpPlayback(
  streams: Stream[],
  title: ItalianPlaybackTitle | undefined,
  context: ProviderContext,
  signal: AbortSignal,
  subtitlesOnly = false,
): Promise<Stream[]> {
  return withItalianPlayback(streams, title, context, signal, {
    subtitlesOnly,
    resolveAdditionalSources: (tmdb, episode) => resolveHighQualityPlayback(tmdb, episode, context, signal),
  });
}
