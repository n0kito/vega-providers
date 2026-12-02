import { EpisodeInventory, EpisodeLink, ProviderContext, SeriesEpisodeInventory } from "../types";
import {
  getEpisodeInventory as getAnimeEpisodeInventory,
  getEpisodes as getAnimeEpisodes,
  getSeriesEpisodeInventory as getAnimeSeriesEpisodeInventory,
} from "../animeunity/episodes";
import {
  getEpisodeInventory as getStreamingEpisodeInventory,
  getEpisodes as getStreamingEpisodes,
} from "../streamingunity/episodes";
import { EpisodesRouteData } from "./content";
import { decodeRoute, encodeRoute } from "./routing";
import { ItalianPlaybackTitle, mappedItalianEpisode } from "../utils/italianPlayback";

type StreamRouteData = {
  url: string;
  title?: string;
  anilistId?: number;
  malId?: number;
  dubbed?: boolean;
  episodeNumber?: number;
  subtitleTitle?: ItalianPlaybackTitle;
};

const wrapAnimeEpisode = (
  episode: EpisodeLink,
  identity: EpisodesRouteData
): EpisodeLink => ({
  ...episode,
  link: encodeRoute<StreamRouteData>("stream", "animeunity", {
    url: episode.link,
    title: identity.title,
    anilistId: identity.anilistId,
    malId: identity.malId,
    dubbed: identity.dubbed,
    episodeNumber: episode.episodeNumber,
    subtitleTitle: episode.sourceEpisodeEndNumber == null
      ? mappedItalianEpisode(episode.externalMappings)
      : undefined,
  }),
});

export const getEpisodeInventory = ({
  url,
  providerContext,
}: {
  url: string;
  providerContext: ProviderContext;
}): Promise<EpisodeInventory> => {
  const route = decodeRoute<EpisodesRouteData>(url, "episodes");
  if (!route?.data?.url) {
    throw new Error("Invalid StreamCenter episode route");
  }
  const inventoryPromise =
    route.source === "animeunity"
      ? getAnimeEpisodeInventory({url: route.data.url, providerContext})
      : getStreamingEpisodeInventory({url: route.data.url, providerContext});
  return inventoryPromise.then((inventory): EpisodeInventory => ({
    complete: true,
    episodes: inventory.episodes.map((episode) => ({
      ...episode,
      link:
        route.source === "animeunity"
          ? wrapAnimeEpisode(episode, route.data).link
          : encodeRoute<StreamRouteData>("stream", "streamingunity", {
              url: episode.link,
            }),
    })),
  }));
};

export const getSeriesEpisodeInventory = ({
  urls, providerContext,
}: {
  urls: string[];
  providerContext: ProviderContext;
}): Promise<SeriesEpisodeInventory | undefined> => {
  if (!Array.isArray(urls) || urls.length < 2) return Promise.resolve(undefined);
  const routes = new Map<string, EpisodesRouteData>();
  for (const url of urls) {
    const route = decodeRoute<EpisodesRouteData>(url, "episodes");
    if (route?.source !== "animeunity" || !route.data?.url) return Promise.resolve(undefined);
    routes.set(url, route.data);
  }
  const sourceUrls = [...new Set([...routes.values()].map(route => route.url))];
  return getAnimeSeriesEpisodeInventory({urls: sourceUrls, providerContext}).then(inventory => {
    if (!inventory) return;
    const byUrl = new Map(inventory.seasons.map(season => [season.url, season.episodes]));
    const seasons: SeriesEpisodeInventory["seasons"] = [];
    for (const [url, route] of routes) {
      const episodes = byUrl.get(route.url);
      if (!episodes) return;
      seasons.push({url, episodes: episodes.map(episode => wrapAnimeEpisode(episode, route))});
    }
    return {complete: true, seasons};
  });
};

export const getEpisodes = function ({
  url,
  providerContext,
  knownEpisodes = [],
}: {
  url: string;
  providerContext: ProviderContext;
  knownEpisodes?: EpisodeLink[];
}): Promise<EpisodeLink[]> {
  const route = decodeRoute<EpisodesRouteData>(url, "episodes");
  if (!route?.data?.url) return Promise.resolve([]);

  const sourceKnown = knownEpisodes.flatMap((episode) => {
    const decoded = decodeRoute<StreamRouteData>(episode.link, "stream");
    return decoded?.source === route.source && decoded.data?.url
      ? [{...episode, link: decoded.data.url}]
      : [];
  });

  if (route.source === "streamingunity") {
    return getStreamingEpisodes({
      url: route.data.url,
      providerContext,
      knownEpisodes: sourceKnown,
    }).then((episodes) =>
      episodes.map((episode) => ({
        ...episode,
        link: encodeRoute<StreamRouteData>("stream", "streamingunity", {
          url: episode.link,
        }),
      }))
    );
  }

  return getAnimeEpisodes({
    url: route.data.url,
    providerContext,
    knownEpisodes: sourceKnown,
  }).then((episodes) =>
    episodes.map((episode) => wrapAnimeEpisode(episode, route.data))
  );
};
