import {AES} from "@stablelib/aes";
import {ProviderContext} from "../../types";

type PlaybackHeaders = Record<string, string>;

export function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("https://")) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return value;
  } catch {}
}

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) || [], pair => Number.parseInt(pair, 16));
}

function playlistText(data: unknown): string | undefined {
  if (typeof data !== "string") return;
  const text = data.trimStart();
  if (/^#EXTM3U\b/.test(text) && /^#EXT(?:INF:|-X-STREAM-INF:)/m.test(text)) return text;
}

function firstPlaylistUri(playlist: string): RegExpExecArray | null {
  return /^[^\S\r\n]*([^#\s][^\r\n]*)/m.exec(playlist);
}

async function decryptMediaPrefix(
  bytes: Uint8Array,
  keyTag: string,
  playlistUrl: string,
  context: ProviderContext,
  options: {headers: PlaybackHeaders; timeout: number; signal: AbortSignal},
  sequence?: number,
): Promise<Uint8Array | undefined> {
  if (!/(?:^|,)METHOD=AES-128(?:,|$)/.test(keyTag)) return bytes;
  const keyUri = keyTag.match(/(?:^|,)URI="([^"]+)"/)?.[1];
  const explicitIv = keyTag.match(/(?:^|,)IV=0x([\da-f]{1,32})(?:,|$)/i)?.[1];
  const iv = explicitIv || (!/(?:^|,)IV=/.test(keyTag) && sequence != null && Number.isSafeInteger(sequence)
    ? sequence.toString(16) : undefined);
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
  const ivBytes = hexToBytes(iv.padStart(32, "0"));
  return prefix.map((byte, index) => byte ^ ivBytes[index]);
}

export async function verifyHls(
  link: string,
  headers: PlaybackHeaders,
  context: ProviderContext,
  signal: AbortSignal,
  timeout: number,
): Promise<string | undefined> {
  const options = {headers, timeout, signal};
  const load = (uri: string) => context.axios.get<string>(uri, {...options, responseType: "text"})
    .then(({data}) => playlistText(data));
  const master = await load(link);
  if (!master) return;
  let playlist = master;
  if (master.includes("#EXT-X-STREAM-INF:")) {
    const variant = firstPlaylistUri(master);
    const variantUrl = variant && mediaUrl(new URL(variant[1].trim(), link).href);
    if (!variantUrl) return;
    link = variantUrl;
    const media = await load(link);
    if (!media) return;
    playlist = media;
  }
  const map = /^#EXT-X-MAP:[^\r\n]*\bURI="([^"]+)"/m.exec(playlist);
  const segment = map || firstPlaylistUri(playlist);
  if (!segment) return;
  const beforeSegment = playlist.slice(0, segment.index);
  const offset = Number((map
    ? map[0].match(/\bBYTERANGE="\d+@(\d+)"/)
    : beforeSegment.match(/^#EXT-X-BYTERANGE:\d+@(\d+)/m))?.[1] || 0);
  const segmentUrl = mediaUrl(new URL(segment[1].trim(), link).href);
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
  const key = [...beforeSegment.matchAll(/^#EXT-X-KEY:([^\r\n]+)/gm)].pop()?.[1];
  if (key) {
    const sequence = map ? undefined : Number(playlist.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1] || 0);
    const prefix = await decryptMediaPrefix(bytes, key, link, context, options, sequence);
    if (!prefix) return;
    bytes = prefix;
  }
  const box = String.fromCharCode(...bytes.subarray(4, 8));
  // Some web players strip image containers before giving chunks to their decoder.
  if (bytes[0] === 0x47 || /^(?:ftyp|styp|moof|moov|sidx)$/.test(box)) {
    return master;
  }
}
