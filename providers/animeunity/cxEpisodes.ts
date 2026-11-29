import { ProviderContext } from "../types";
import { getCxEpisodes, getCxTitle, normalizeCxTitle, readCxInventory, selectCxVideo } from "./cxSource";
import { rememberCxVideos, resolveCxLegacyAudio } from "./cxCompatibility";
import { EpisodeRangeRequest } from "./episodeRanges";

export async function getCxEpisodeRange(
  origin: string, request: EpisodeRangeRequest, context: ProviderContext,
) {
  const props = await getCxTitle(origin, request.animeId, context);
  const anime = props.anime.id as number;
  const language = request.language ||
    (request.animeId !== anime ? await resolveCxLegacyAudio(context, request.animeId) : undefined);
  const inventory = readCxInventory(props.loadedEpisodes);
  const last = inventory.offset + inventory.total - 1;
  const episodes = await getCxEpisodes(
    origin, anime, inventory, context, request.start <= 1 ? inventory.offset : request.start, request.end ?? last,
  );
  const rows = episodes.flatMap(episode => {
    const video = selectCxVideo(episode, language);
    if (!video) return [];
    return [{
      id: video.id,
      number: episode.number,
      sourceStart: episode.seq_number_start,
      sourceEnd: episode.seq_number_end,
      runtime: video.runtime,
      metadata: {
        groupId: episode.id,
        language: video.language,
        languages: [...new Set(episode.videos.filter(item => !item.is_hidden).map(item => item.language))],
        filler: episode.is_filler,
        hasTimestamps: video.has_timestamps,
        notices: episode.notices,
      },
    }];
  });
  await rememberCxVideos(context, anime, rows.map(row => row.id));
  return {info: normalizeCxTitle(props, language, false), rows};
}
