import { ProviderKvStore } from "../types";
import { CatalogAlias, CatalogCard, CatalogIndex, Title, catalogAlias, catalogCard, validAliasPath } from "./catalogIndex";
import { yieldToUi } from "./catalogProcessing";

export const ACTIVE = "streamingunity-catalog-v1:active";
const DATA_PREFIX = "streamingunity-catalog-v2:";
const CHUNK = 150_000;
const CACHE_LIMIT = 24;
const HASH = /^[a-f0-9]{64}$/;
type Directory = CatalogCard[];
type WorkShard = {
  works: Title[]; titles: Array<[string, number, string | null]>;
  rules: Array<[string, Record<string, any>]>;
};
type Shard = Directory | WorkShard;
export type Snapshot = {
  storageVersion: 2; revision: string; key: string; checkedAt: number; shards: Record<string, number>;
  listingAliases?: Array<[string, CatalogAlias]>;
};
export type SnapshotView = {active: Snapshot; reads: Map<string, Promise<Shard>>; readers: number; retired?: boolean};

export function validSnapshot(value: Snapshot | undefined): value is Snapshot {
  return !!value && value.storageVersion === 2 && HASH.test(value.revision) &&
    typeof value.key === "string" && value.key.startsWith(DATA_PREFIX + value.revision + ":") &&
    Number.isFinite(value.checkedAt) && !!value.shards &&
    Object.entries(value.shards).every(([key, count]) =>
      /^[cw]\d+$/.test(key) && Number.isInteger(count) && count > 0 && count < 450);
}

const cardBucket = (id: string) => "c" + Math.floor(Number(id) / 256);
const workBucket = (id: number) => "w" + Math.floor(id / 64);

export async function deleteSnapshot(store: ProviderKvStore, snapshot: Snapshot) {
  if ((await store.get<Snapshot>(ACTIVE))?.key === snapshot.key) return;
  for (const [name, count] of Object.entries(snapshot.shards)) {
    for (let i = 0; i < count; i++) await store.delete(snapshot.key + name + ":" + i);
    await yieldToUi();
  }
}

export async function saveSnapshot(store: ProviderKvStore, index: CatalogIndex, revision: string, checkedAt: number) {
  const key = DATA_PREFIX + revision + ":" + Date.now() + "-" + Math.random().toString(36).slice(2) + ":";
  const snapshot: Snapshot = {storageVersion: 2, key, revision, checkedAt, shards: {}};
  const listingAliases: Array<[string, CatalogAlias]> = [];
  const directories = new Map<string, Directory>();
  const works = new Map<string, WorkShard>();
  const assigned = new Set<number>();
  function group(id: number) {
    const bucket = workBucket(id);
    let shard = works.get(bucket);
    if (!shard) { shard = {works: [], titles: [], rules: []}; works.set(bucket, shard); }
    return shard;
  }
  let processed = 0;
  for (const [id, work] of index.titles) {
    if (!/^\d+$/.test(id)) throw new Error("Invalid StreamingUnity catalogue title ID");
    const bucket = cardBucket(id);
    const cards = directories.get(bucket) ?? [];
    cards.push(catalogCard(index, id) ?? [id, work.workId, null, null]);
    directories.set(bucket, cards);
    const shard = group(work.workId);
    shard.titles.push([id, work.workId, index.paths.get(id) ?? null]);
    if (!assigned.has(work.workId)) {
      assigned.add(work.workId);
      shard.works.push(work);
    }
    const alias = catalogAlias(index, id);
    if (alias) listingAliases.push([id, alias]);
    if (++processed % 1024 === 0) await yieldToUi();
  }
  for (const [id, rule] of index.rules) {
    const target = /^[^:]+:(?:work-(\d+)(?::\d+)?|streamingunity:(\d+))$/.exec(id);
    const workId = target?.[1] ? Number(target[1]) : index.titles.get(target?.[2] ?? "")?.workId;
    if (workId !== undefined && assigned.has(workId)) group(workId).rules.push([id, rule]);
    if (++processed % 1024 === 0) await yieldToUi();
  }
  try {
    for (const [name, shard] of [...directories, ...works]) {
      const json = JSON.stringify(shard);
      let i = 0;
      for (let start = 0; start < json.length;) {
        let end = Math.min(json.length, start + CHUNK);
        if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
        snapshot.shards[name] = i + 1;
        await store.set(key + name + ":" + i++, json.slice(start, end));
        start = end;
      }
      if (++processed % 4 === 0) await yieldToUi();
    }
    snapshot.listingAliases = listingAliases;
    await store.set(ACTIVE, snapshot);
    return snapshot;
  } catch (error) {
    void deleteSnapshot(store, snapshot).catch(() => {});
    throw error;
  }
}

function readShard(store: ProviderKvStore, view: SnapshotView, name: string) {
  const cached = view.reads.get(name);
  if (cached) {
    view.reads.delete(name);
    view.reads.set(name, cached);
    return cached;
  }
  const pending = (async (): Promise<Shard> => {
    const count = view.active.shards[name];
    if (!count && name.startsWith("c")) return [];
    if (!count) throw new Error("Missing StreamingUnity catalog partition");
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const part = await store.get<string>(view.active.key + name + ":" + i);
      if (typeof part !== "string" || !part.length || part.length > CHUNK) throw new Error("Incomplete StreamingUnity catalog partition");
      parts.push(part);
    }
    const result = JSON.parse(parts.join(""));
    if (name.startsWith("c") ? !Array.isArray(result) :
      !Array.isArray(result?.works) || !Array.isArray(result.titles) || !Array.isArray(result.rules)) {
      throw new Error("Invalid StreamingUnity catalog partition");
    }
    return result;
  })().catch(error => {
    view.reads.delete(name);
    throw error;
  });
  view.reads.set(name, pending);
  if (view.reads.size > CACHE_LIMIT) view.reads.delete(view.reads.keys().next().value!);
  return pending;
}

export type CatalogSelection = {ids: readonly string[]; cardsOnly?: boolean; listings?: boolean};

export async function readSnapshot(store: ProviderKvStore, view: SnapshotView,
  selection?: CatalogSelection): Promise<CatalogIndex> {
  const index: CatalogIndex = {titles: new Map(), paths: new Map(), rules: new Map()};
  const workBuckets = new Set<string>();
  if (selection) {
    const ids = new Set(selection.ids.filter(id => /^\d+$/.test(id)));
    if (selection.listings && Array.isArray(view.active.listingAliases)) {
      index.aliases = new Map();
      for (const entry of view.active.listingAliases) {
        if (!Array.isArray(entry)) continue;
        const [id, alias] = entry;
        if (typeof id !== "string" || !/^\d+$/.test(id) || !alias || id === alias.primaryId ||
            !validAliasPath(alias.path, alias.primaryId)) continue;
        if (ids.has(id)) ids.add(alias.primaryId);
        index.aliases.set(id, alias);
      }
    }
    const buckets = new Set([...ids].map(cardBucket));
    index.cards = new Map();
    for (const bucket of buckets) {
      const cards = await readShard(store, view, bucket) as Directory;
      for (const card of cards) {
        if (!ids.has(card[0])) continue;
        index.cards.set(card[0], card);
        if (!selection.cardsOnly) workBuckets.add(workBucket(card[1]));
      }
    }
  } else {
    for (const name of Object.keys(view.active.shards)) if (name.startsWith("w")) workBuckets.add(name);
  }
  for (const bucket of workBuckets) {
    const shard = await readShard(store, view, bucket) as WorkShard;
    const works = new Map(shard.works.map(work => [work.workId, work]));
    for (const [id, workId, path] of shard.titles) {
      const work = works.get(workId);
      if (!work) throw new Error("Invalid StreamingUnity work reference");
      index.titles.set(id, work);
      if (path) index.paths.set(id, path);
    }
    for (const [id, rule] of shard.rules) index.rules.set(id, rule);
  }
  return index;
}
