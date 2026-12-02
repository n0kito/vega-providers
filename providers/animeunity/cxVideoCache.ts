import { ProviderContext } from "../types";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";

const videoKey = (id: number) => "animeunity:cx:video:" + id;
const bucketKey = (bucket: number) => "animeunity:cx:video-bucket:" + bucket;
const bucketFor = (id: number) => Math.floor(id / 128);

export async function rememberCxVideos(context: ProviderContext, animeId: number, ids: number[]) {
  const runtime = getProviderRuntimeCache(context);
  for (const id of ids) runtime.set(videoKey(id), animeId);
  const store = context.kvStore;
  if (!store || !ids.length) return;
  const grouped = new Map<number, number[]>();
  for (const id of ids) {
    const bucket = bucketFor(id);
    const values = grouped.get(bucket) || [];
    values.push(id);
    grouped.set(bucket, values);
  }
  await Promise.all([...grouped].map(async ([bucket, bucketIds]) => {
    const key = bucketKey(bucket);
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

export async function readCxVideoTitle(context: ProviderContext, id: number): Promise<number | undefined> {
  const cached = getProviderRuntimeCache(context).get(videoKey(id));
  if (typeof cached === "number") return cached;
  const persisted = await context.kvStore?.get<Record<string, number>>(bucketKey(bucketFor(id)))
    .catch(() => undefined);
  return persisted?.[id];
}
