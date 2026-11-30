import { ProviderContext, Stream } from "../types";

const ORIGIN = "https://www.animegg.org";
const PAGE_TIMEOUT = 4200;
const MEDIA_TIMEOUT = 6000;
const RENDITIONS = ["360", "480", "720", "1080", "2160"] as const;
const VERSIONS = ["raw", "dubbed", "subbed"] as const;

type Candidate = {
  link: string;
  quality: (typeof RENDITIONS)[number];
  version: (typeof VERSIONS)[number];
};

const titleKey = (title: string) => title.normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/\(\s*tv\s*\)/g, "")
  .replace(/\b(\d+)(?:st|nd|rd|th)?\s+season\b/g, "$1")
  .replace(/\bseason\s+(\d+)\b/g, "$1")
  .replace(/[\s'’"\-:?!.,&()]+/g, "");

function readCandidates(html: string, version: Candidate["version"]): Candidate[] {
  // Read only the URL and quality strings from the published player data.
  const sources = html.match(/\b(?:var|let|const)\s+videoSources\s*=\s*\[([\s\S]*?)\]/)?.[1];
  return (sources?.match(/\{[^{}]*\}/g) || []).flatMap(entry => {
    const file = entry.match(/\bfile["']?\s*:\s*["']([^"'\s]+)["']/)?.[1];
    const label = entry.match(/\blabel["']?\s*:\s*["'](\d+)p["']/i)?.[1];
    const quality = RENDITIONS.find(value => value === label);
    if (!file || !quality) return [];
    const url = new URL(file, ORIGIN);
    if (url.origin !== ORIGIN || url.username || url.password ||
        !/^\/play\/\d+\/video\.mp4$/.test(url.pathname)) return [];
    return [{link: url.href, quality, version}];
  });
}

export async function resolveAnimeGG(
  title: {names: string[]; episode: number},
  context: ProviderContext,
  signal: AbortSignal,
): Promise<Stream | undefined> {
  if (signal?.aborted || typeof context.axios.head !== "function" ||
      !Number.isSafeInteger(title.episode) || title.episode < 1) return;
  const names = title.names.map(name => name.trim()).filter(Boolean);
  if (!names.length) return;
  const keys = new Set(names.map(titleKey).filter(Boolean));
  const load = async (path: string, referer = ORIGIN + "/") => {
    const {data} = await context.axios.get<string>(ORIGIN + path, {
      headers: {Referer: referer}, timeout: PAGE_TIMEOUT, signal, responseType: "text",
    });
    return data;
  };
  try {
    const $results = context.cheerio.load(await load(`/search/?q=${encodeURIComponent(names[0])}`));
    const series = new Map<string, string>();
    $results('a[href^="/series/"]').each((_, element) => {
      const card = $results(element);
      const path = card.attr("href") || "";
      const name = card.find("h2").first().text().trim();
      const aliases = card.find("div").filter((_, div) =>
        /^Alt Titles\s*:/i.test($results(div).text().trim()) && !$results(div).children().length
      ).first().text().replace(/^\s*Alt Titles\s*:/i, "").split(/[;,]|\s{2,}/);
      // Some aliases spell both the localized title and the catalog title.
      const translated = aliases.flatMap(alias => {
        const [left, right, rest] = alias.split(":");
        return right && !rest && titleKey(right) === titleKey(name) ? [left] : [];
      });
      if (name && /^\/series\/[a-z0-9-]+$/i.test(path) &&
          !/\([^)]*\bdub(?:bed)?\s*\)\s*$/i.test(name) &&
          [name, ...aliases, ...translated].some(alias => keys.has(titleKey(alias)))) {
        series.set(path, name);
      }
    });
    if (series.size !== 1 || signal?.aborted) return;
    const [seriesPath, seriesName] = Array.from(series)[0];
    const $series = context.cheerio.load(await load(seriesPath));
    if (!$series("h1").toArray().some(heading => titleKey($series(heading).text()) === titleKey(seriesName))) return;
    const episodePath = $series('a[href$="-episode-' + title.episode + '"]').first().attr("href") || "";
    if (!/^\/[a-z0-9-]+-episode-\d+$/i.test(episodePath) || signal?.aborted) return;
    const episodeUrl = ORIGIN + episodePath;
    const $episode = context.cheerio.load(await load(episodePath, ORIGIN + seriesPath));
    const tabs = VERSIONS.flatMap(version => {
      const id = $episode(`#videos [data-version="${version}"][data-id]`)
        .filter((_, tab) => $episode(tab).attr("data-mirror")?.toLowerCase() === "animegg")
        .first().attr("data-id") || "";
      return /^\d+$/.test(id) ? [{id, version}] : [];
    });
    const streams = (await Promise.all(tabs.map(({id, version}) =>
      load(`/embed/${id}`, episodeUrl).then(html => readCandidates(html, version)).catch(() => [])
    ))).flat().sort((a, b) =>
      Number(b.quality) - Number(a.quality) || VERSIONS.indexOf(a.version) - VERSIONS.indexOf(b.version)
    );
    const headers = {Referer: episodeUrl};
    for (const candidate of streams.slice(0, 3)) {
      if (signal?.aborted) return;
      const response = await context.axios.head(candidate.link, {headers, timeout: MEDIA_TIMEOUT, signal})
        .catch(() => undefined);
      if (!signal?.aborted && /^video\/mp4\b/i.test(String(response?.headers?.["content-type"]))) {
        const label = candidate.version === "dubbed" ? "DUB" : candidate.version === "raw" ? "RAW" : "SUB";
        return {server: `AnimeGG ${label}`, link: candidate.link, type: "mp4", quality: candidate.quality, headers};
      }
    }
  } catch {
    // A missing title, episode or video leaves the other providers intact.
  }
}
