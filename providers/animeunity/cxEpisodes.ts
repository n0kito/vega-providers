import { ProviderContext } from "../types";
import { CxEpisode, CxInventoryChangedError, cxEpisodeLink, cxLegacyLanguage, getCxEpisodes, getCxTitleSnapshot, normalizeCxTitle, selectCxVideo } from "./cxSource";
import { rememberCxVideos } from "./cxVideoCache";
import { EpisodeRangeRequest } from "./episodeRanges";

function episodeRows(episodes: CxEpisode[], anime: number, language: string | undefined, unified: boolean) {
  return episodes.flatMap(episode => {
    // CX exposes some playable editions with is_hidden set, for example Super Cube E2.
    // For unified playback verify each listed edition on its own public video page.
    const video = selectCxVideo(episode, language, unified);
    if (!video) return [];
    return [{
      id: video.id,
      link: unified ? cxEpisodeLink(anime, episode) : String(video.id),
      number: episode.number,
      sourceStart: episode.seq_number_start,
      sourceEnd: episode.seq_number_end,
      runtime: video.runtime,
      metadata: {
        groupId: episode.id,
        ...(unified ? {unified: true} : {}),
        language: video.language,
        languages: [...new Set(episode.videos.filter(item => unified || !item.is_hidden).map(item => item.language))],
        filler: episode.is_filler,
        hasTimestamps: video.has_timestamps,
        notices: episode.notices,
      },
    }];
  });
}

async function withCxTitleInventory<T>(
  origin: string, animeId: number, context: ProviderContext, requiredEnd: number,
  read: (snapshot: Awaited<ReturnType<typeof getCxTitleSnapshot>>) => Promise<T>,
  fresh = false,
): Promise<T> {
  const snapshot = await getCxTitleSnapshot(origin, animeId, context, {requiredEnd, fresh});
  try {
    return await read(snapshot);
  } catch (error) {
    if (!(error instanceof CxInventoryChangedError)) throw error;
    const refreshed = await getCxTitleSnapshot(origin, animeId, context, {stale: snapshot});
    return read(refreshed);
  }
}

export function getCxEpisodeRange(
  origin: string, request: EpisodeRangeRequest, context: ProviderContext, fresh = false,
) {
  return withCxTitleInventory(origin, request.animeId, context, request.end ?? request.start, async ({props, inventory}) => {
    const anime = props.anime.id as number;
    const unified = context.animeUnityUnifiedEpisodes === true;
    const language = unified ? undefined : request.language || cxLegacyLanguage(request.animeId, anime);
    const last = inventory.offset + inventory.total - 1;
    const episodes = await getCxEpisodes(
      origin, anime, inventory, context, request.start <= 1 ? inventory.offset : request.start, request.end ?? last,
    );
    const rows = episodeRows(episodes, anime, language, unified);
    if (!unified) await rememberCxVideos(context, anime, rows.map(row => row.id));
    return {info: normalizeCxTitle(props, language, false, unified), rows};
  }, fresh);
}

/** Reuse the title and overlapping pages, then apply each original window. */
export function getCxEpisodeRanges(
  origin: string,
  requests: Array<EpisodeRangeRequest & {end: number}>,
  context: ProviderContext,
) {
  const first = requests[0];
  const requiredEnd = Math.max(...requests.map(({end}) => end));
  return withCxTitleInventory(origin, first.animeId, context, requiredEnd, async ({props, inventory}) => {
    const anime = props.anime.id as number;
    const last = inventory.offset + inventory.total - 1;
    const unified = context.animeUnityUnifiedEpisodes === true;
    const language = unified ? undefined : first.language || cxLegacyLanguage(first.animeId, anime);
    const windows = requests.map((request, index) => ({
      start: Math.max(inventory.offset, request.start <= 1 ? inventory.offset : request.start),
      end: Math.min(last, request.end),
      index,
    })).sort((left, right) => left.start - right.start);
    const blocks: Array<{start: number; end: number; windows: typeof windows}> = [];
    for (const window of windows) {
      if (window.end < window.start) continue;
      const previous = blocks[blocks.length - 1];
      if (previous && window.start <= previous.end + Math.max(1, inventory.tab_size - 12)) {
        previous.end = Math.max(previous.end, window.end);
        previous.windows.push(window);
      } else {
        blocks.push({start: window.start, end: window.end, windows: [window]});
      }
    }
    const result: Array<ReturnType<typeof episodeRows>> = requests.map(() => []);
    for (const block of blocks) {
      const episodes = await getCxEpisodes(origin, anime, inventory, context, block.start, block.end, undefined, 3);
      const rows = episodeRows(episodes, anime, language, unified);
      for (const window of block.windows) {
        result[window.index] = rows.filter(row => row.sourceEnd >= window.start && row.sourceStart <= window.end);
      }
    }
    if (!unified && result.every(rows => rows.length > 0)) {
      await rememberCxVideos(context, anime, [...new Set(result.flatMap(rows => rows.map(row => row.id)))]);
    }
    return result;
  }, true);
}
