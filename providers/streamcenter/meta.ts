import { ContentInventory, Info, Post, ProviderContext } from "../types";
import {
  getContentInventory as getAnimeContentInventory,
  getArtwork as getAnimeArtwork,
  getMeta as getAnimeMeta,
  getTrailer as getAnimeTrailer,
} from "../animeunity/meta";
import {
  getContentInventory as getStreamingContentInventory,
  getMeta as getStreamingMeta,
} from "../streamingunity/meta";
import { wrapInfo } from "./content";
import { resolveMetaRoute } from "./routing";

const emptyInfo = (): Info => ({
  title: "",
  synopsis: "",
  image: "",
  imdbId: "",
  type: "movie",
  linkList: [],
});

export const getContentInventory = ({
  link,
  providerContext,
}: {
  link: string;
  providerContext: ProviderContext;
}): Promise<ContentInventory> => {
  const route = resolveMetaRoute(link);
  if (!route?.data?.url) {
    return Promise.reject(new Error("Invalid StreamCenter metadata route"));
  }
  return route.source === "animeunity"
    ? getAnimeContentInventory({link: route.data.url, providerContext})
    : getStreamingContentInventory({link: route.data.url, providerContext});
};

export const getMeta = function ({
  link,
  provider,
  purpose = "full",
  deferTrailer = false,
  providerContext,
}: {
  link: string;
  provider: string;
  purpose?: "full" | "hero";
  deferTrailer?: boolean;
  providerContext: ProviderContext;
}): Promise<Info> {
  const route = resolveMetaRoute(link);
  if (!route?.data?.url) return Promise.resolve(emptyInfo());

  const infoPromise =
    route.source === "animeunity"
      ? getAnimeMeta({ link: route.data.url, purpose, deferTrailer, providerContext })
      : getStreamingMeta({
          link: route.data.url,
          provider,
          purpose,
          providerContext,
        });
  return infoPromise.then((info) => wrapInfo(info, route.source));
};

export const supportsTrailerLookup = (link: string) => resolveMetaRoute(link)?.source === "animeunity";

export const getTrailer = ({link, info, providerContext}: Parameters<typeof getAnimeTrailer>[0] & {link: string}) =>
  supportsTrailerLookup(link) ? getAnimeTrailer({info, providerContext}) : Promise.resolve(undefined);

/** Lazy artwork recovery for StreamCenter's AnimeUnity routes. */
export const getArtwork = ({
  link,
  fields,
  failedUrls,
  hints,
  imageSize,
  providerContext,
}: {
  link: string;
  fields?: Array<"logo" | "poster" | "background">;
  failedUrls?: string[];
  hints?: Post["artworkHints"];
  imageSize?: "original" | "w300" | "w780";
  providerContext: ProviderContext;
}): Promise<{logo?: string; poster?: string; background?: string; resolved?: boolean}> => {
  const route = resolveMetaRoute(link);
  if (route?.source !== "animeunity" || !route.data?.url) {
    return Promise.resolve({resolved: false});
  }
  return getAnimeArtwork({
    link: route.data.url,
    fields,
    failedUrls,
    hints,
    imageSize,
    providerContext,
  });
};
