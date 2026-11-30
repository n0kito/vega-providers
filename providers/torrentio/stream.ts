import {ProviderContext, Stream} from "../types";
import {resolveVixsrcStream} from "../vixsrcExtractor";
import {parseAniZipMetadata} from "../animeunity/anizip/parser";
import {resolveAnimeGG} from "../utils/animegg";
import {ItalianPlaybackTitle, withItalianPlayback} from "../utils/italianPlayback";
import {readCinemetaMeta} from "./meta";

type TorrentioStream = {
  name?: string;
  title?: string;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
};

type TorrentioConfig = {
  baseUrl: string;
  debridService: string;
  debridApiKey: string;
  qualityFilter: string;
  sortBy: string;
  includeP2PFallback: boolean;
};

const readConfig = async (providerContext: ProviderContext): Promise<TorrentioConfig> => {
  const kv = providerContext.kvStore;
  const baseUrl = String(
    (await kv.get<string>("customInstanceUrl")) || "https://torrentio.strem.fun",
  )
    .trim()
    .replace(/\/+$/, "");
  return {
    baseUrl,
    debridService: (await kv.get<string>("debridService")) || "none",
    debridApiKey: String((await kv.get<string>("debridApiKey")) || "").trim(),
    qualityFilter: (await kv.get<string>("qualityFilter")) || "all",
    sortBy: (await kv.get<string>("sortBy")) || "qualitythenseeders",
    includeP2PFallback: (await kv.get<boolean>("includeP2PFallback")) ?? true,
  };
};

const parseWatchLink = (link: string, fallbackType: string) => {
  const match = link.match(/\/watch\/(movie|series)\/(tt\d+)(?:\/(\d+)\/(\d+))?/i);
  if (match) {
    return {
      type: match[1].toLowerCase(),
      imdbId: match[2],
      season: match[3] || "",
      episode: match[4] || "",
    };
  }
  const imdbId = link.match(/tt\d+/i)?.[0] || "";
  return {type: fallbackType || "movie", imdbId, season: "", episode: ""};
};

const qualityFrom = (value: string): Stream["quality"] => {
  const normalized = value.toLowerCase();
  const hasToken = (token: string) =>
    new RegExp(`(?:^|[\\s.()[\\]_-])${token}(?:p)?(?:$|[\\s.()[\\]_-])`, "i").test(
      normalized,
    );
  if (hasToken("2160") || hasToken("4k")) return "2160";
  if (hasToken("1080")) return "1080";
  if (hasToken("720")) return "720";
  if (hasToken("480")) return "480";
  if (hasToken("360")) return "360";
  return undefined;
};

const qualityAllowed = (quality: Stream["quality"], maximum: string) => {
  if (!quality || maximum === "all" || maximum === "2160") return true;
  const rank: Record<string, number> = {"360": 360, "480": 480, "720": 720, "1080": 1080, "2160": 2160};
  return (rank[quality] || 0) <= (rank[maximum] || 2160);
};

const magnetLink = (stream: TorrentioStream) => {
  if (!stream.infoHash) return undefined;
  const params = [
    `xt=urn:btih:${encodeURIComponent(stream.infoHash)}`,
    stream.title ? `dn=${encodeURIComponent(stream.title.split("\n")[0])}` : "",
    Number.isInteger(stream.fileIdx) ? `so=${stream.fileIdx}` : "",
  ].filter(Boolean);
  return `magnet:?${params.join("&")}`;
};

const languageLabel = (value: string) => {
  const upper = value.toUpperCase();
  if (upper.includes("ITALIAN") || upper.includes("🇮🇹")) return "IT";
  if (upper.includes("MULTI")) return "MULTI";
  if (upper.includes("ENGLISH") || upper.includes("🇬🇧") || upper.includes("🇺🇸")) return "EN";
  return "";
};

async function resolveTorrentioAnime(
  meta: Awaited<ReturnType<typeof readCinemetaMeta>>,
  title: ItalianPlaybackTitle,
  providerContext: ProviderContext,
  signal: AbortSignal,
): Promise<Stream | undefined> {
  const genres = meta?.genres || [];
  const countries = Array.isArray(meta?.country) ? meta.country.join(",") : meta?.country || "";
  if (!genres.some(genre => /^anime$/i.test(genre)) &&
      !(genres.some(genre => /^animation$/i.test(genre)) && /\bjapan\b/i.test(countries))) return;
  try {
    const {data} = await providerContext.axios.get("https://api.ani.zip/mappings", {
      params: {imdb_id: title.imdbId}, signal, timeout: 4500,
    });
    const mapping = parseAniZipMetadata(data);
    if (mapping.imdbId !== title.imdbId ||
        (title.tmdbId && String(mapping.tmdbId) !== String(title.tmdbId))) return;
    const entry = title.episode;
    const matches = entry && mapping.episodes.filter(episode =>
      episode.seasonNumber === entry.season && episode.episodeNumber === entry.episode,
    );
    const episode = matches?.length === 1 ? matches[0].sourceEpisodeNumber
      : !entry && mapping.mediaType === "movie" ? 1 : undefined;
    if (!episode) return;
    // Generic localized aliases are sometimes shared by a series and its specials.
    const names = [data.titles?.en, meta?.name]
      .filter((value): value is string => typeof value === "string" && !!value.trim());
    return resolveAnimeGG({names, episode}, providerContext, signal);
  } catch {
    return undefined;
  }
}

async function resolveExtraStreams(
  request: ReturnType<typeof parseWatchLink>,
  providerContext: ProviderContext,
  signal: AbortSignal,
): Promise<{title?: ItalianPlaybackTitle; streams: Stream[]}> {
  const imdbId = request.imdbId.toLowerCase();
  const isEpisode = request.type === "series";
  if (signal.aborted || (request.type !== "movie" && !isEpisode) ||
      (isEpisode && (!request.season || Number(request.episode) < 1))) return {streams: []};
  const episode = isEpisode ? {season: Number(request.season), episode: Number(request.episode)} : undefined;
  const path = episode ? `tv/${imdbId}/${episode.season}/${episode.episode}` : `movie/${imdbId}`;
  const vixTask = resolveVixsrcStream({
    url: `https://vixsrc.to/${path}`, server: "VixSrc", providerContext, signal, timeoutMs: 4500,
  }).catch(() => null);
  const result = await readCinemetaMeta(request.type, imdbId, providerContext, signal).catch(() => undefined);
  const meta = (result?.imdb_id || result?.id)?.toLowerCase() === imdbId ? result : undefined;
  const tmdbId = meta?.moviedb_id;
  const title = {imdbId, tmdbId, episode};
  const [vix, anime] = await Promise.all([vixTask, resolveTorrentioAnime(meta, title, providerContext, signal)]);
  return {title, streams: [vix, anime].filter((stream): stream is Stream => !!stream)};
}

export {refreshVidSrcPkPlayback} from "../utils/italianPlayback/vidsrcPk";

export const getStream = async function ({
  link,
  type,
  signal,
  providerContext,
}: {
  link: string;
  type: string;
  signal?: AbortSignal;
  providerContext: ProviderContext;
}): Promise<Stream[]> {
  const request = parseWatchLink(link, type);
  if (!request.imdbId) throw new Error("Torrentio stream link does not contain an IMDb ID");
  const config = await readConfig(providerContext);
  const options: string[] = [];
  if (config.sortBy && config.sortBy !== "qualitythenseeders") {
    options.push(`sort=${encodeURIComponent(config.sortBy)}`);
  }
  if (
    config.debridService !== "none" &&
    /^[a-z0-9]+$/i.test(config.debridService) &&
    config.debridApiKey
  ) {
    options.push(
      `${config.debridService}=${encodeURIComponent(config.debridApiKey)}`,
    );
  }
  const optionPath = options.length ? `${options.join("|")}/` : "";
  const itemId =
    request.type === "series" && request.season && request.episode
      ? `${request.imdbId}:${request.season}:${request.episode}`
      : request.imdbId;
  const playbackSignal = signal || new AbortController().signal;
  if (playbackSignal.aborted) return [];
  const torrentioTask = providerContext.axios.get(
    `${config.baseUrl}/${optionPath}stream/${request.type}/${itemId}.json`,
    {signal, timeout: 15000},
  );

  const [torrentio, extras] = await Promise.allSettled([
    torrentioTask,
    resolveExtraStreams(request, providerContext, playbackSignal),
  ]);
  if (playbackSignal.aborted) return [];
  const response = torrentio.status === "fulfilled" ? torrentio.value : undefined;
  const torrents = ((response?.data?.streams || []) as TorrentioStream[])
    .map((item): Stream | undefined => {
      const combinedTitle = `${item.name || ""} ${item.title || ""}`.trim();
      const quality = qualityFrom(combinedTitle);
      if (!qualityAllowed(quality, config.qualityFilter)) return undefined;
      const direct = String(item.url || "").trim();
      const linkValue = direct || magnetLink(item);
      if (!linkValue) return undefined;
      const isTorrent = linkValue.startsWith("magnet:");
      if (isTorrent && !config.includeP2PFallback) return undefined;
      const language = languageLabel(combinedTitle);
      const size = item.title?.match(/💾\s*([\d.]+\s*(?:KB|MB|GB|TB))/i)?.[1];
      const seeders = item.title?.match(/(?:👤|S:)\s*(\d+)/i)?.[1];
      const labels = [item.name || "Torrentio", language, seeders ? `S:${seeders}` : "", size || ""]
        .filter(Boolean)
        .join(" • ");
      return {
        server: labels,
        link: linkValue,
        type: isTorrent ? "torrent" : /\.m3u8(?:$|\?)/i.test(linkValue) ? "m3u8" : "mp4",
        quality,
      };
    })
    .filter((stream): stream is Stream => Boolean(stream));
  const additional = extras.status === "fulfilled" ? extras.value : {streams: []};
  const streams = await withItalianPlayback(
    [...torrents, ...additional.streams], additional.title, providerContext, playbackSignal,
  );
  if (!streams.length && torrentio.status === "rejected" && !playbackSignal.aborted) {
    throw torrentio.reason;
  }
  return streams.filter(stream => qualityAllowed(stream.quality, config.qualityFilter));
};
