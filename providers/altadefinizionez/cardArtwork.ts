import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { ProviderContext } from "../types";
import { readTitleIdentity, resolveArtwork, TitleIdentity } from "./artworkFallbacks";
import { artworkUrl, readTitlePage } from "./pageData";
import { REQUEST_TIMEOUT } from "./utils/constants";
import { responsePageUrl } from "./utils/url";

type Card = {link: string; image?: string};
type PendingPoster = {expires: number; result: Promise<string | undefined>};
type Queue = {active: number; waiting: (() => void)[]; posters: Map<string, PendingPoster>};

async function findPoster(context: ProviderContext, link: string, identity?: TitleIdentity) {
  try {
    const response = await context.axios.get(link, {
      headers: {...context.commonHeaders, Referer: new URL(link).origin},
      timeout: REQUEST_TIMEOUT,
    });
    const url = responsePageUrl(response, link);
    const $ = context.cheerio.load(typeof response.data === "string" ? response.data : "");
    const page = readTitlePage($, url);
    const image = artworkUrl(page?.item.posterUrl || $(".movie_entry-poster").attr("data-src") ||
      $(".movie_entry-poster").attr("src"), url);
    if (image) return image;
    if (page) {
      const detail = readTitleIdentity(page.item);
      identity = {
        type: page.kind === "series" ? "series" : "movie",
        tmdbId: detail.tmdbId || identity?.tmdbId,
        tvdbId: detail.tvdbId || identity?.tvdbId,
        originalLanguage: detail.originalLanguage || identity?.originalLanguage,
      };
    }
  } catch {
    // Archive and related cards can already have the external IDs.
  }
  if (!identity) return;
  return (await resolveArtwork(context, identity, {}, ["poster"])).poster?.[0]?.url;
}

export function fillCardPosters<T extends Card>(
  cards: T[],
  context: ProviderContext,
  identities?: ReadonlyMap<string, TitleIdentity>,
  signal?: AbortSignal,
): Promise<T[]> {
  const runtime = getProviderRuntimeCache(context);
  const key = "altadefinizionez:card-artwork";
  const queue: Queue = (runtime.get(key) as Queue | undefined) || {
    active: 0, waiting: [], posters: new Map(),
  };
  runtime.set(key, queue);

  return Promise.all(cards.map(async card => {
    if (card.image || signal?.aborted) return card;
    const identity = identities?.get(card.link);
    const cacheKey = JSON.stringify([card.link, identity]);
    let entry = queue.posters.get(cacheKey);
    if (!entry || entry.expires <= Date.now()) {
      queue.posters.delete(cacheKey);
      if (queue.posters.size >= 512) queue.posters.delete(queue.posters.keys().next().value!);
      const pending: PendingPoster = {
        expires: Infinity,
        result: (async () => {
          if (queue.active < 4) queue.active++;
          else await new Promise<void>(resolve => queue.waiting.push(resolve));
          try {
            return await findPoster(context, card.link, identity);
          } catch {
            return undefined;
          } finally {
            const next = queue.waiting.shift();
            if (next) next();
            else queue.active--;
          }
        })().then(image => {
          pending.expires = Date.now() + (image ? 60 : 5) * 60_000;
          return image;
        }),
      };
      queue.posters.set(cacheKey, pending);
      entry = pending;
    }
    const image = await entry.result;
    return image && !signal?.aborted ? {...card, image} : card;
  }));
}
