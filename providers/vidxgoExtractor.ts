import { ProviderContext, Stream } from "./types";

const VIDXGO_ORIGIN = "https://v.vidxgo.co";

export function parseVidxgoEmbed(value: string) {
  try {
    const url = new URL(value);
    const path = url.pathname.match(/^\/(?:tt)?(\d+)(?:\/(\d+)\/([1-9]\d*))?\/?$/i);
    const content = url.searchParams.get("content");
    if (url.origin !== VIDXGO_ORIGIN || url.username || url.password ||
        !path || (content && content !== "video") || url.searchParams.get("player") === "false") {
      return null;
    }
    const [, id, season, episode] = path;
    return {id, season, episode};
  } catch {
    return null;
  }
}

export async function resolveVidxgoStream({
  url,
  providerContext,
  signal,
  timeoutMs = 5000,
}: {
  url: string;
  providerContext: ProviderContext;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<Stream | null> {
  const embed = parseVidxgoEmbed(url);
  if (!embed || signal?.aborted) return null;
  const {axios, commonHeaders} = providerContext;
  const userAgent = commonHeaders["User-Agent"] || commonHeaders["user-agent"];
  const headers: Record<string, string> = {
    Referer: VIDXGO_ORIGIN + "/",
    Origin: VIDXGO_ORIGIN,
    Accept: "*/*",
  };
  if (userAgent) headers["User-Agent"] = userAgent;
  const path = embed.season === undefined ? embed.id : `${embed.id}/${embed.season}/${embed.episode}`;

  try {
    const {data} = await axios.get(`${VIDXGO_ORIGIN}/t/${path}`, {
      headers: {...headers, Accept: "application/json"},
      timeout: timeoutMs,
      signal,
    });
    if (typeof data?.url !== "string" || signal?.aborted) return null;
    const link = data.url.trim();
    const mediaUrl = new URL(link);
    if (mediaUrl.protocol !== "https:" || mediaUrl.username || mediaUrl.password) return null;

    const expiration = data.expire == null ? undefined : Number(data.expire);
    if (expiration !== undefined && (!Number.isFinite(expiration) || expiration <= Date.now())) {
      return null;
    }
    const manifest = await axios.get(link, {headers, timeout: timeoutMs, signal, responseType: "text"});
    if (typeof manifest.data !== "string" || !/^#EXTM3U\r?\n/.test(manifest.data.trim()) ||
        signal?.aborted || (expiration !== undefined && expiration <= Date.now())) {
      return null;
    }
    return {server: "VidXGo", link, type: "m3u8", headers};
  } catch {
    // A blocked, throttled or unavailable VidXGo response leaves other sources available.
    return null;
  }
}
