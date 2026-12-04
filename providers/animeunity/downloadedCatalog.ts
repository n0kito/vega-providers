import { ProviderContext } from "../types";
import { checksum, decodeCatalogUtf8, decompressCatalog, yieldToUi } from "../streamingunity/catalogProcessing";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";
import type { AniBridgeTarget } from "./mappings/types";
import type { CatalogSeasonLayout } from "./catalogSeasons";

import {clearImageIndex, findCatalogArtwork, refreshImageIndex, restoreImageIndex, type ImageIndexView} from "./imageIndex";

const FORMAT = "vega-unified-anime-json-v1";
const MANIFEST_URL = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/animeunity/index-manifest.json";
const ASSET = /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/(?:catalogs|streamingunity-catalog)-[a-f0-9]{12,64}\/anime-catalog\.json\.zst$/;
const PREFIX = "animeunity:unified-catalog-v1:";
const HASH = /^[a-f0-9]{64}$/;
const DAY = 24 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_RAW = 64 * 1024 * 1024;
const CHUNK = 150_000;
const DIRECT_ARTWORK = /^https:\/\/(?:image\.tmdb\.org|artworks\.thetvdb\.com)\/[a-zA-Z0-9_/.%-]+$/;

type Role = "poster" | "background_neutral" | "background_localized" | "logo";
type Image = { url: string; source: string };
type Coordinate = [number, number, number] | [number | string, number[]];
type EpisodeMapping = [AniBridgeTarget["provider"], string, string | null, number | null, Coordinate[]];
type Reviewed = { id: number; type: "series" | "movie"; season?: number; episodes?: [number, number, number][] };
type MetadataOverride = { tmdbShowId: number; imdbId?: string; seasonNumber: number; episodeMap?: Record<string, number> };
export type AnimeCatalogWork = {
  ids: [string, string, string][];
  artwork: Partial<Record<Role, Image>>;
  targets: AniBridgeTarget[];
  episodes: EpisodeMapping[];
  reviewed?: { tmdb?: Reviewed[]; tvdb?: Reviewed[] };
  externalMetadata?: MetadataOverride;
  seasonLayout?: CatalogSeasonLayout;
};
export type CatalogAsset = { url: string; compression: string; bytes: number; sha256: string; uncompressedBytes: number };
type Manifest = {
  format: string; schemaVersion: number; revision: string;
  snapshot: CatalogAsset;
  images?: unknown;
};
type Bucket = Record<string, AnimeCatalogWork>;
type Snapshot = { revision: string; checkedAt: number; key: string; buckets: Record<string, number> };
type View = { snapshot: Snapshot; reads: Map<string, Promise<Bucket>> };
type State = {
  view?: View;
  images?: ImageIndexView;
  restore?: Promise<void>;
  imagesPending?: Promise<void>;
  pending?: Promise<View>;
  nextCheck: number;
};

const size = (n: unknown, max: number) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;
const bucketId = (id: number) => String(Math.floor(id / 32));
const roles = new Set(["poster", "background_neutral", "background_localized", "logo"]);
const mappingProviders = new Set(["anidb", "anilist", "mal", "imdb_movie", "imdb_show", "tmdb_movie",
  "tmdb_show", "tvdb_movie", "tvdb_show"]);

function parseManifest(data: unknown): Manifest {
  const m = data as Manifest;
  const s = m?.snapshot;
  if (m?.format !== FORMAT || m.schemaVersion !== 1 || !HASH.test(m.revision) || !s ||
      !ASSET.test(s.url) || s.compression !== "zstd" || !HASH.test(s.sha256) ||
      !size(s.bytes, MAX_ARCHIVE) || !size(s.uncompressedBytes, MAX_RAW)) {
    throw new Error("Invalid AnimeUnity catalog manifest");
  }
  return m;
}

function safeImage(url: unknown) {
  if (typeof url !== "string") return false;
  // These literal HTTPS authorities and paths cannot contain credentials.
  if (DIRECT_ARTWORK.test(url)) return true;
  try {
    const value = new URL(url);
    return value.protocol === "https:" && !value.username && !value.password;
  } catch {
    return false;
  }
}

export async function parseCatalog(json: string): Promise<Map<string, Bucket>> {
  const c = JSON.parse(json);
  if (c?.format !== FORMAT || c.schemaVersion !== 1 || c.origins?.["animeunity:site"] !== "https://animeunity.cv") {
    throw new Error("Invalid AnimeUnity catalog schema");
  }
  const rows = <T>(name: string, columns: string) => {
    const table = c.tables?.[name];
    if (!Array.isArray(table?.columns) || table.columns.join(",") !== columns || !Array.isArray(table.rows) ||
        table.rows.length !== c.counts?.[name]) throw new Error("Invalid AnimeUnity catalog table " + name);
    return table.rows as T[];
  };
  const works = new Map<string, AnimeCatalogWork>();
  const entries = new Map<string, Set<string>>();
  for (const [work, provider, id, , , availability] of rows<[string, string, string, string, string[], string]>(
    "provider_titles", "work_id,provider,source_id,path,audio,availability,episode_resolution")) {
    if (provider !== "animeunity" || availability !== "present" || !/^[1-9]\d*$/.test(id)) continue;
    const candidates = entries.get(id) ?? new Set<string>();
    candidates.add(work);
    entries.set(id, candidates);
  }
  const rules = rows<[string, string, unknown]>("overrides", "kind,key,rule");
  const identities = new Map<string, string>();
  for (const [kind, key, rule] of rules) {
    if (kind === "identity" && /^animeunity:[1-9]\d*$/.test(key) && typeof rule === "string") {
      identities.set(key.slice("animeunity:".length), rule);
    }
  }
  const buckets = new Map<string, Bucket>();
  for (const [id, candidates] of entries) {
    if (candidates.size !== 1) continue;
    const workId = candidates.values().next().value!;
    if (identities.has(id) && identities.get(id) !== workId) continue;
    let work = works.get(workId);
    if (!work) {
      work = {ids: [], artwork: {}, targets: [], episodes: []};
      works.set(workId, work);
    }
    const key = bucketId(Number(id));
    const bucket = buckets.get(key) ?? {};
    bucket[id] = work;
    buckets.set(key, bucket);
  }

  let scanned = 0;
  for (const [id, service, externalId, association] of rows<[string, string, string, string]>(
    "work_ids", "work_id,service,external_id,association")) {
    works.get(id)?.ids.push([service, externalId, association]);
    if (++scanned % 8192 === 0) await yieldToUi();
  }
  for (const [id, role, url, source] of rows<[string, Role, string, string]>("artwork", "work_id,role,url,source,language")) {
    const work = works.get(id);
    if (work && roles.has(role) && safeImage(url)) work.artwork[role] = {url, source};
  }
  for (const [id, provider, externalId, scope, ranges] of rows<
    [string, AniBridgeTarget["provider"], string, string | null, Record<string, string>]>(
    "mapping_targets", "work_id,service,external_id,scope,ranges")) {
    if (mappingProviders.has(provider)) works.get(id)?.targets.push({
      provider, id: externalId, scope: scope ?? undefined, raw: [provider, externalId, scope].filter(Boolean).join(":"), ranges,
    });
  }
  for (const [id, ...mapping] of rows<[string, ...EpisodeMapping]>(
    "episode_mappings", "work_id,service,external_id,scope,season,coordinates")) {
    if (mappingProviders.has(mapping[0])) works.get(id)?.episodes.push(mapping);
  }
  for (const [kind, id, rule] of rules) {
    const work = works.get(id);
    if (!work || !rule || typeof rule !== "object") continue;
    if (kind === "reviewedExternalMappings") work.reviewed = rule as AnimeCatalogWork["reviewed"];
    if (kind === "externalMetadata") work.externalMetadata = rule as MetadataOverride;
  }
  if (c.tables?.animeunity_season_layouts) {
    for (const [rawId, episodeCount, tmdbId, groups] of rows<[string, number, number, CatalogSeasonLayout["groups"]]>(
      "animeunity_season_layouts", "source_id,episode_count,tmdb_id,groups")) {
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(episodeCount) || episodeCount <= 0 ||
          !Number.isSafeInteger(tmdbId) || tmdbId <= 0 || !Array.isArray(groups)) {
        throw new Error("Invalid AnimeUnity season layout");
      }
      const bucket = buckets.get(bucketId(id));
      const work = bucket?.[id];
      if (bucket && work) bucket[id] = {...work, seasonLayout: {episodeCount, tmdbId, groups}};
    }
  }
  if (!buckets.size) throw new Error("Empty AnimeUnity catalog");
  return buckets;
}

function validSnapshot(data: Snapshot | undefined): data is Snapshot {
  return !!data && HASH.test(data.revision) && typeof data.key === "string" &&
    data.key.startsWith(PREFIX + data.revision + ":") && Number.isFinite(data.checkedAt) && !!data.buckets &&
    Object.entries(data.buckets).every(([key, count]) => /^\d+$/.test(key) && size(count, 100));
}

async function readBucket(context: ProviderContext, view: View, key: string) {
  const count = view.snapshot.buckets[key];
  if (!count) return {};
  const cached = view.reads.get(key);
  if (cached) return cached;
  const read = (async () => {
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const part = await context.kvStore.get<string>(view.snapshot.key + key + ":" + i);
      if (typeof part !== "string" || !size(part.length, CHUNK)) throw new Error("Incomplete AnimeUnity catalog cache");
      parts.push(part);
    }
    return JSON.parse(parts.join("")) as Bucket;
  })().catch(error => {
    view.reads.delete(key);
    throw error;
  });
  view.reads.set(key, read);
  if (view.reads.size > 24) view.reads.delete(view.reads.keys().next().value!);
  return read;
}

async function removeSnapshot(context: ProviderContext, snapshot: Snapshot) {
  if (!context.kvStore.delete) return;
  for (const [bucket, count] of Object.entries(snapshot.buckets)) {
    for (let i = 0; i < count; i++) await context.kvStore.delete(snapshot.key + bucket + ":" + i);
    await yieldToUi();
  }
}

async function refresh(context: ProviderContext, state: State, manifest: Manifest) {
  const old = state.view;
  if (old?.snapshot.revision === manifest.revision) {
    old.snapshot.checkedAt = Date.now();
    await context.kvStore.set(PREFIX + "active", old.snapshot);
    return old;
  }
  const spec = manifest.snapshot;
  const response = await context.axios.get(spec.url, {responseType: "arraybuffer", timeout: 60_000, maxContentLength: MAX_ARCHIVE});
  const compressed = new Uint8Array(response.data);
  if (compressed.length !== spec.bytes || await checksum(context, compressed) !== spec.sha256) {
    throw new Error("Invalid compressed AnimeUnity catalog");
  }
  const raw = await decompressCatalog(compressed, spec.uncompressedBytes);
  if (await checksum(context, raw) !== manifest.revision) throw new Error("Invalid AnimeUnity catalog checksum");
  const buckets = await parseCatalog(await decodeCatalogUtf8(raw));
  const snapshot: Snapshot = {
    revision: manifest.revision, checkedAt: Date.now(),
    key: PREFIX + manifest.revision + ":" + Date.now() + ":" + Math.random().toString(36).slice(2) + ":", buckets: {},
  };
  try {
    for (const [bucket, data] of buckets) {
      const json = JSON.stringify(data);
      let count = 0;
      for (let start = 0; start < json.length;) {
        let end = Math.min(json.length, start + CHUNK);
        if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
        snapshot.buckets[bucket] = count + 1;
        await context.kvStore.set(snapshot.key + bucket + ":" + count++, json.slice(start, end));
        start = end;
      }
      if (Number(bucket) % 8 === 0) await yieldToUi();
    }
    await context.kvStore.set(PREFIX + "active", snapshot);
  } catch (error) {
    void removeSnapshot(context, snapshot).catch(() => {});
    throw error;
  }
  const view: View = {snapshot, reads: new Map()};
  if (old) void Promise.allSettled(old.reads.values()).then(() => removeSnapshot(context, old.snapshot)).catch(() => {});
  return view;
}

async function prepareAnimeCatalog(context: ProviderContext) {
  if (context.metadataTasks || !context.kvStore?.get || !context.kvStore?.set) return;
  const cache = getProviderRuntimeCache(context);
  let state = cache.get(PREFIX) as State | undefined;
  if (!state) {
    state = {nextCheck: 0};
    const current = state;
    current.restore = Promise.all([
      context.kvStore.get<Snapshot>(PREFIX + "active").catch(() => undefined),
      restoreImageIndex(context).catch(() => undefined),
    ]).then(([saved, images]) => {
      if (validSnapshot(saved)) {
        current.view = {snapshot: saved, reads: new Map()};
        current.nextCheck = saved.checkedAt + DAY;
      }
      current.images = images;
      if (images && images.revision !== current.view?.snapshot.revision) current.nextCheck = 0;
    });
    cache.set(PREFIX, current);
  }
  const current = state;
  await current.restore;
  current.restore = undefined;
  if (!current.pending && current.nextCheck <= Date.now()) {
    const manifest = context.axios.get(MANIFEST_URL, {timeout: 12_000}).then(({data}) => parseManifest(data));
    let imageFailed = false;
    current.imagesPending = manifest.then(async spec => {
      if (spec.images === undefined) {
        const previous = current.images;
        current.images = undefined;
        if (previous) await clearImageIndex(context, previous).catch(() => {});
      } else {
        try {
          current.images = await refreshImageIndex(context, spec.images, spec.revision, current.images);
        } catch {
          imageFailed = true;
        }
      }
    });
    current.pending = (async () => {
      const spec = await manifest;
      await current.imagesPending;
      if (current.images?.revision === spec.revision) await yieldToUi();
      return refresh(context, current, spec);
    })().then(view => {
      current.view = view;
      current.nextCheck = imageFailed ? Date.now() + RETRY : view.snapshot.checkedAt + DAY;
      return view;
    }).catch(error => {
      current.nextCheck = Date.now() + RETRY;
      throw error;
    }).finally(() => {
      current.pending = undefined;
      current.imagesPending = undefined;
    });
    void current.imagesPending.catch(() => {});
    void current.pending.catch(() => {});
  }
  return current;
}

async function prepareArtwork(context: ProviderContext) {
  const state = await prepareAnimeCatalog(context);
  if (!state?.images && !state?.view) {
    await state?.imagesPending?.catch(() => {});
    if (!state?.images) await state?.pending?.catch(() => {});
  }
  return state;
}

export async function warmAnimeCatalogArtwork(context: ProviderContext): Promise<void> {
  await prepareArtwork(context);
}

export async function loadAnimeCatalogArtwork(context: ProviderContext, animeId: number) {
  if (!Number.isSafeInteger(animeId) || animeId <= 0) return;
  const state = await prepareArtwork(context);
  if (!state) return;
  if (state.images && (!state.view || state.images.revision === state.view.snapshot.revision)) {
    return findCatalogArtwork(state.images, animeId);
  }
  return readCatalogWork(context, state, animeId);
}

export async function loadAnimeCatalogWork(context: ProviderContext, animeId: number): Promise<AnimeCatalogWork | undefined> {
  if (!Number.isSafeInteger(animeId) || animeId <= 0) return;
  const current = await prepareAnimeCatalog(context);
  if (!current) return;
  return readCatalogWork(context, current, animeId);
}

async function readCatalogWork(context: ProviderContext, current: State, animeId: number): Promise<AnimeCatalogWork | undefined> {
  const view = current.view;
  try {
    const active = view ?? await current.pending;
    if (active) return (await readBucket(context, active, bucketId(animeId)))[animeId];
  } catch {
    if (view && current.view === view) {
      current.view = undefined;
      current.nextCheck = 0;
    }
  }
}
