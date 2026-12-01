import { ProviderContext } from "../types";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";
import { DEFAULT_BASE_HOST, DEFAULT_HEADERS, TIMEOUTS } from "./config";

const aliases = ["https://animeunity.co", "https://animeunity.it", "https://animeunity.cx", "https://animeunity.cv"];
const knownHost = /^(?:www\.)?animeunity\.(?:co|it|so|cx|cv)$/i;
const cacheKey = "animeunity:verified-origin";
const ttl = 60 * 60 * 1000;

export function isCxSource(origin: string): boolean {
  return /^(?:www\.)?animeunity\.(?:cv|cx)$/i.test(new URL(origin).hostname);
}

export function readInertia(html: unknown, context: ProviderContext) {
  if (typeof html !== "string") return undefined;
  const value = context.cheerio.load(html)("#app[data-page]").first().attr("data-page");
  return value ? JSON.parse(value) : undefined;
}

function httpsOrigin(value: string | undefined): string {
  try {
    const url = new URL(value || "");
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : "";
  } catch {
    return "";
  }
}

async function findOrigin(configured: string, context: ProviderContext): Promise<string> {
  for (const candidate of new Set([configured, ...aliases])) {
    if (!candidate) continue;
    try {
      const result = await context.axios.get(candidate + "/", {
        headers: {...DEFAULT_HEADERS, Accept: "text/html"},
        timeout: TIMEOUTS.SHORT,
      });
      const final = httpsOrigin(result.request?.res?.responseUrl || result.request?.responseURL || candidate);
      if (!final || !knownHost.test(new URL(final).hostname)) continue;
      const page = readInertia(result.data, context);
      if (page?.component === "Home" && Array.isArray(page.props?.latestEpisodes?.data)) {
        return final;
      }
      if (typeof result.data === "string" &&
          /<(?:anime-slider|latest-episodes|anime-card|calendario-item)\b/i.test(result.data)) {
        return final;
      }
    } catch {
      // Probe the next published alias if this candidate is unavailable.
    }
  }
  return configured && !/animeunity\.so$/i.test(configured) ? configured : DEFAULT_BASE_HOST;
}

export async function resolveAnimeUnityOrigin(context: ProviderContext): Promise<string> {
  const reported = httpsOrigin(await context.getBaseUrl("animeunity").catch(() => ""));
  const host = reported ? new URL(reported).hostname : "";
  const configured = /(?:^|\.)animeunity\.(?:co|it|so|cx|cv)$/i.test(host) && !knownHost.test(host)
    ? "" : reported;
  if (configured && (!knownHost.test(host) || /^(?:www\.)?animeunity\.cv$/i.test(host))) {
    return configured;
  }
  const cache = getProviderRuntimeCache(context);
  const entry = cache.get(cacheKey) as { configured: string; expiresAt: number; origin: Promise<string> } | undefined;
  if (entry?.configured === configured && entry.expiresAt > Date.now()) return entry.origin;
  const origin = findOrigin(configured, context);
  const pending = {configured, expiresAt: Date.now() + ttl, origin};
  cache.set(cacheKey, pending);
  void origin.then(value => {
    if (!isCxSource(value) && value === configured) {
      pending.expiresAt = Date.now() + 5 * 60 * 1000;
    }
  });
  return origin;
}
