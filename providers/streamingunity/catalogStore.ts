import { hash } from "fast-sha256";
import { strFromU8, strToU8 } from "fflate";
import { decompress } from "fzstd";
import { ProviderContext, ProviderKvStore } from "../types";
import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { CatalogIndex, parseCatalog } from "./catalogIndex";

const MANIFEST_URL = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/streamingunity/index-manifest.json";
const FORMAT = "vega-cinema-streamingunity-json-v1";
const PREFIX = "streamingunity-catalog-v1:";
const ACTIVE = PREFIX + "active";
const RUNTIME = PREFIX + "runtime";
const DAY = 24 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;
const CHUNK_SIZE = 200_000;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ASSET_URL = /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/streamingunity-catalog-([a-f0-9]{12,64})\/streamingunity-catalog\.json\.zst$/;

type Manifest = {
  revision: string;
  snapshot: { url: string; bytes: number; sha256: string; uncompressedBytes: number };
};
type Active = { revision: string; key: string; chunks: number; checkedAt: number };
type State = {
  catalog?: CatalogIndex; active?: Active; nextCheck: number;
  restoring?: Promise<void>; pending?: Promise<CatalogIndex>;
};

const checksum = (data: Uint8Array) =>
  Array.from(hash(data), byte => byte.toString(16).padStart(2, "0")).join("");
const validSize = (value: number, max: number) => Number.isSafeInteger(value) && value > 0 && value <= max;

function parseManifest(value: unknown): Manifest {
  const manifest = value as Manifest & { format?: string; schemaVersion?: number;
    snapshot?: Manifest["snapshot"] & {compression?: string} };
  const snapshot = manifest?.snapshot;
  const tag = ASSET_URL.exec(snapshot?.url || "")?.[1];
  if (manifest?.format !== FORMAT || manifest.schemaVersion !== 1 || !HASH.test(manifest.revision) ||
      !snapshot || !tag || !manifest.revision.startsWith(tag) || snapshot.compression !== "zstd" ||
      !HASH.test(snapshot.sha256) || !validSize(snapshot.bytes, MAX_ARCHIVE_BYTES) ||
      !validSize(snapshot.uncompressedBytes, MAX_JSON_BYTES)) {
    throw new Error("Invalid StreamingUnity catalog manifest");
  }
  return manifest;
}

function validActive(value: Active | undefined): value is Active {
  return !!value && HASH.test(value.revision) && value.key === PREFIX + value.revision + ":" &&
    validSize(value.chunks, Math.ceil(MAX_JSON_BYTES / CHUNK_SIZE)) && Number.isFinite(value.checkedAt);
}

async function restore(store: ProviderKvStore, state: State) {
  const active = await store.get<Active>(ACTIVE);
  if (!validActive(active)) return;
  const chunks: string[] = [];
  for (let index = 0; index < active.chunks; index++) {
    const chunk = await store.get<string>(active.key + index);
    if (typeof chunk !== "string" || !validSize(chunk.length, CHUNK_SIZE)) return;
    chunks.push(chunk);
  }
  const json = chunks.join("");
  if (checksum(strToU8(json)) !== active.revision) return;
  state.catalog = parseCatalog(json);
  state.active = active;
  state.nextCheck = active.checkedAt + DAY;
}

async function save(store: ProviderKvStore, json: string, revision: string): Promise<Active> {
  const key = PREFIX + revision + ":";
  let chunks = 0;
  try {
    for (let start = 0; start < json.length;) {
      let end = Math.min(start + CHUNK_SIZE, json.length);
      // Keep surrogate pairs together so storage can round-trip each UTF-8 chunk.
      if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
      await store.set(key + chunks++, json.slice(start, end));
      start = end;
    }
    const active = { revision, key, chunks, checkedAt: Date.now() };
    await store.set(ACTIVE, active);
    return active;
  } catch (error) {
    void removeSnapshot(store, {key, chunks}).catch(() => {});
    throw error;
  }
}

async function removeSnapshot(store: ProviderKvStore, snapshot: Pick<Active, "key" | "chunks">) {
  if ((await store.get<Active>(ACTIVE))?.key === snapshot.key) return;
  for (let index = 0; index < snapshot.chunks; index++) await store.delete(snapshot.key + index);
}

async function refresh(context: ProviderContext, state: State): Promise<CatalogIndex> {
  const manifest = parseManifest((await context.axios.get(MANIFEST_URL, { timeout: 12_000 })).data);
  if (state.catalog && state.active?.revision === manifest.revision) {
    const active = { ...state.active, checkedAt: Date.now() };
    await context.kvStore.set(ACTIVE, active);
    state.active = active;
    state.nextCheck = active.checkedAt + DAY;
    return state.catalog;
  }

  const response = await context.axios.get(manifest.snapshot.url, {
    responseType: "arraybuffer", timeout: 60_000, maxContentLength: MAX_ARCHIVE_BYTES,
  });
  const bytes = new Uint8Array(response.data);
  if (bytes.length !== manifest.snapshot.bytes || checksum(bytes) !== manifest.snapshot.sha256) {
    throw new Error("Invalid compressed StreamingUnity catalog");
  }
  const raw = decompress(bytes, new Uint8Array(manifest.snapshot.uncompressedBytes));
  if (raw.length !== manifest.snapshot.uncompressedBytes || checksum(raw) !== manifest.revision) {
    throw new Error("Invalid decompressed StreamingUnity catalog");
  }
  const json = strFromU8(raw);
  const catalog = parseCatalog(json);
  const previous = state.active;
  const active = await save(context.kvStore, json, manifest.revision);
  state.catalog = catalog;
  state.active = active;
  state.nextCheck = active.checkedAt + DAY;
  if (previous) void removeSnapshot(context.kvStore, previous).catch(() => {});
  return catalog;
}

export async function loadCatalog(context: ProviderContext, required = false): Promise<CatalogIndex | undefined> {
  if (context.metadataTasks || !context.kvStore?.get || !context.kvStore?.set) return;
  const cache = getProviderRuntimeCache(context);
  let state = cache.get(RUNTIME) as State | undefined;
  if (!state) {
    state = { nextCheck: 0 };
    state.restoring = restore(context.kvStore, state).catch(() => {});
    cache.set(RUNTIME, state);
  }
  const current = state;
  if (current.restoring) {
    await current.restoring;
    current.restoring = undefined;
  }
  if (!current.pending && current.nextCheck <= Date.now()) {
    current.pending = refresh(context, current).catch(error => {
      current.nextCheck = Date.now() + RETRY;
      throw error;
    }).finally(() => { current.pending = undefined; });
    void current.pending.catch(() => {});
  }
  if (current.catalog) return current.catalog;
  try {
    const result = await current.pending;
    if (!result && required) throw new Error("StreamingUnity catalog temporarily unavailable");
    return result;
  } catch (error) {
    if (current.catalog) return current.catalog;
    if (required) throw error;
    return undefined;
  }
}
