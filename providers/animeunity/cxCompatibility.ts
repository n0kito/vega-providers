import { Post, ProviderContext } from "../types";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";

const root = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/animeunity/";
const videoKey = (id: number) => "animeunity:cx:video:" + id;
type Playback = {
  videos: Map<number, number>;
  aliases: Record<string, [number, string]>;
};

async function readAsset(context: ProviderContext, name: string, signal?: AbortSignal) {
  const cache = getProviderRuntimeCache(context);
  const key = "animeunity:cx:assets:" + name;
  let request = cache.get(key) as Promise<any> | undefined;
  if (!request) {
    request = context.axios.get(root + name, {timeout: 12000, signal})
      .then(response => {
        const asset = response.data;
        if (asset?.schema !== 1 || !Array.isArray(asset.titles)) {
          throw new Error("Invalid AnimeUnity compatibility catalog");
        }
        return asset;
      }).catch(error => {cache.delete(key); throw error;});
    cache.set(key, request);
  }
  return request;
}

async function readPlayback(context: ProviderContext, signal?: AbortSignal): Promise<Playback> {
  const cache = getProviderRuntimeCache(context);
  const key = "animeunity:cx:compatibility";
  let pending = cache.get(key) as Promise<Playback> | undefined;
  if (!pending) {
    pending = readAsset(context, "cx-playback.json", signal).then(asset => {
      const videos = new Map<number, number>();
      for (const [anime, ids] of asset.titles as Array<[number, number[]]>) {
        for (const id of ids) videos.set(id, anime);
      }
      return {videos, aliases: asset.aliases || {}};
    }).catch(error => {cache.delete(key); throw error;});
    cache.set(key, pending);
  }
  return pending;
}

export async function readCxFavorites(context: ProviderContext, signal?: AbortSignal): Promise<any[]> {
  return (await readAsset(context, "cx-favorites.json", signal)).titles;
}

export async function withCxArtworkHints(posts: Post[], context: ProviderContext, signal?: AbortSignal) {
  const hasIds = (post: Post) => post.artworkHints?.anilistId || post.artworkHints?.malId;
  if (posts.every(hasIds)) return posts;
  const asset = await readAsset(context, "cx-playback.json", signal).catch(() => undefined);
  if (!asset?.artwork) return posts;
  return posts.map(post => {
    if (hasIds(post)) return post;
    const sourceId = post.link.match(/\/anime\/(\d+)-/)?.[1];
    const ids = sourceId ? asset.artwork[sourceId] : undefined;
    if (!Array.isArray(ids)) return post;
    const [anilistId, malId] = ids;
    return {...post, artworkHints: {
      ...post.artworkHints, anilistId: anilistId || undefined, malId: malId || undefined,
    }};
  });
}

export async function resolveCxLegacyAudio(
  context: ProviderContext, animeId: number,
): Promise<string | undefined> {
  try {
    return (await readPlayback(context)).aliases[String(animeId)]?.[1];
  } catch {
    return undefined;
  }
}

export async function rememberCxVideos(context: ProviderContext, animeId: number, ids: number[]) {
  const runtime = getProviderRuntimeCache(context);
  for (const id of ids) runtime.set(videoKey(id), animeId);
  const store = context.kvStore;
  if (!store || !ids.length) return;
  const grouped = new Map<number, number[]>();
  for (const id of ids) {
    const bucket = Math.floor(id / 128);
    const values = grouped.get(bucket) || [];
    values.push(id);
    grouped.set(bucket, values);
  }
  await Promise.all([...grouped].map(async ([bucket, bucketIds]) => {
    const key = "animeunity:cx:video-bucket:" + bucket;
    const taskKey = key + ":write";
    const previous = (runtime.get(taskKey) as Promise<void> | undefined) || Promise.resolve();
    const write = previous.then(async () => {
      const values = await store.get<Record<string, number>>(key) || {};
      if (bucketIds.every(id => values[id] === animeId)) return;
      for (const id of bucketIds) values[id] = animeId;
      await store.set(key, values);
    }).catch(() => {});
    runtime.set(taskKey, write);
    await write;
    if (runtime.get(taskKey) === write) runtime.delete(taskKey);
  }));
}

export async function resolveCxVideoTitle(
  context: ProviderContext, id: number, signal?: AbortSignal,
): Promise<number | undefined> {
  const runtime = getProviderRuntimeCache(context);
  const cached = runtime.get(videoKey(id));
  if (typeof cached === "number") return cached;
  const persisted = await context.kvStore?.get<Record<string, number>>(
    "animeunity:cx:video-bucket:" + Math.floor(id / 128),
  ).catch(() => undefined);
  return persisted?.[id] || (await readPlayback(context, signal)).videos.get(id);
}
