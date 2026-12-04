import { strToU8 } from "fflate";
import { ProviderContext, ProviderKvStore } from "../types";
import { getProviderRuntimeCache } from "../animeunity/mappings/runtimeCache";
import { CatalogIndex, parseCatalog } from "./catalogIndex";
import { CardView, refreshCards, restoreCards } from "./catalogCards";
import { checksum, decodeCatalogUtf8, decompressCatalog, yieldToUi } from "./catalogProcessing";
import { ACTIVE, CatalogSelection, Snapshot, SnapshotView, deleteSnapshot, readSnapshot, saveSnapshot,
  validSnapshot } from "./catalogPersistence";

const MANIFEST_URL = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/streamingunity/index-manifest.json";
const FORMAT = "vega-cinema-streamingunity-json-v1";
const PREFIX = "streamingunity-catalog-v1:";
const RUNTIME = PREFIX + "runtime";
const DAY = 24 * 60 * 60 * 1000;
const CARDS_TTL = 6 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;
const CHUNK_SIZE = 200_000;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ASSET_URL = /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/catalogs-[a-f0-9]{12,64}\/cinema-catalog\.json\.zst$/;
const LEGACY_ASSET_URL = /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/streamingunity-catalog-([a-f0-9]{12,64})\/streamingunity-catalog\.json\.zst$/;

type Manifest = {
  revision: string;
  snapshot: { url: string; bytes: number; sha256: string; uncompressedBytes: number };
  cards?: unknown;
};
type Legacy = { revision: string; key: string; chunks: number; checkedAt: number };
type State = {
  view?: SnapshotView;
  nextCheck: number;
  restoring?: Promise<void>;
  pending?: Promise<SnapshotView>;
  lastError?: unknown;
  cards?: CardView;
  cardsRestore?: Promise<void>;
  cardsPending?: Promise<void>;
  nextCardsCheck: number;
};

const validSize = (value: number, max: number) => Number.isSafeInteger(value) && value > 0 && value <= max;

function parseManifest(value: unknown): Manifest {
  const manifest = value as Manifest & { format?: string; schemaVersion?: number;
    snapshot?: Manifest["snapshot"] & {compression?: string} };
  const snapshot = manifest?.snapshot;
  const url = snapshot?.url || "";
  const legacyTag = LEGACY_ASSET_URL.exec(url)?.[1];
  const validUrl = ASSET_URL.test(url) || (!!legacyTag && typeof manifest?.revision === "string" &&
    manifest.revision.startsWith(legacyTag));
  if (manifest?.format !== FORMAT || manifest.schemaVersion !== 1 || !HASH.test(manifest.revision) ||
      !snapshot || !validUrl || snapshot.compression !== "zstd" ||
      !HASH.test(snapshot.sha256) || !validSize(snapshot.bytes, MAX_ARCHIVE_BYTES) ||
      !validSize(snapshot.uncompressedBytes, MAX_JSON_BYTES)) {
    throw new Error("Invalid StreamingUnity catalog manifest");
  }
  return manifest;
}

function validLegacy(value: Legacy | undefined): value is Legacy {
  return !!value && HASH.test(value.revision) && value.key === PREFIX + value.revision + ":" &&
    validSize(value.chunks, Math.ceil(MAX_JSON_BYTES / CHUNK_SIZE)) && Number.isFinite(value.checkedAt);
}

async function restore(context: ProviderContext, state: State) {
  const store = context.kvStore;
  const saved = await store.get<Snapshot | Legacy>(ACTIVE);
  if (validSnapshot(saved as Snapshot)) {
    const active = saved as Snapshot;
    state.view = {active, reads: new Map(), readers: 0};
    state.nextCheck = active.checkedAt + DAY;
    return;
  }
  const legacy = saved as Legacy | undefined;
  if (!validLegacy(legacy)) return;
  const chunks: string[] = [];
  for (let index = 0; index < legacy.chunks; index++) {
    const chunk = await store.get<string>(legacy.key + index);
    if (typeof chunk !== "string" || !validSize(chunk.length, CHUNK_SIZE)) return;
    chunks.push(chunk);
    if (index % 8 === 7) await yieldToUi();
  }
  const json = chunks.join("");
  const digest = context.Crypto?.digestStringAsync
    ? await context.Crypto.digestStringAsync("SHA-256", json)
    : await checksum(context, strToU8(json));
  if (digest !== legacy.revision) return;
  const active = await saveSnapshot(store, await parseCatalog(json), legacy.revision, legacy.checkedAt);
  state.view = {active, reads: new Map(), readers: 0};
  state.nextCheck = active.checkedAt + DAY;
  void removeLegacy(store, legacy).catch(() => {});
}

async function removeLegacy(store: ProviderKvStore, legacy: Legacy) {
  if ((await store.get<Legacy>(ACTIVE))?.key === legacy.key) return;
  for (let i = 0; i < legacy.chunks; i++) {
    await store.delete(legacy.key + i);
    if (i % 8 === 7) await yieldToUi();
  }
}

async function refresh(context: ProviderContext, state: State, manifest: Manifest): Promise<SnapshotView> {
  const previous = state.view;
  if (previous?.active.revision === manifest.revision) {
    const active = { ...previous.active, checkedAt: Date.now() };
    await context.kvStore.set(ACTIVE, active);
    previous.active = active;
    state.nextCheck = active.checkedAt + DAY;
    return previous;
  }

  const response = await context.axios.get(manifest.snapshot.url, {
    responseType: "arraybuffer", timeout: 60_000, maxContentLength: MAX_ARCHIVE_BYTES,
  });
  const bytes = new Uint8Array(response.data);
  if (bytes.length !== manifest.snapshot.bytes || await checksum(context, bytes) !== manifest.snapshot.sha256) {
    throw new Error("Invalid compressed StreamingUnity catalog");
  }
  const raw = await decompressCatalog(bytes, manifest.snapshot.uncompressedBytes);
  if (await checksum(context, raw) !== manifest.revision) {
    throw new Error("Invalid decompressed StreamingUnity catalog");
  }
  const json = await decodeCatalogUtf8(raw);
  await yieldToUi();
  const catalog = await parseCatalog(json);
  const active = await saveSnapshot(context.kvStore, catalog, manifest.revision, Date.now());
  const view: SnapshotView = {active, reads: new Map(), readers: 0};
  state.view = view;
  state.nextCheck = active.checkedAt + DAY;
  if (previous) {
    previous.retired = true;
    if (!previous.readers) void deleteSnapshot(context.kvStore, previous.active).catch(() => {});
  }
  return view;
}

function prepareCards(context: ProviderContext, state: State) {
  return state.cardsRestore ??= restoreCards(context).then(cards => {
    state.cards = cards;
    state.nextCardsCheck = cards ? cards.checkedAt + CARDS_TTL : 0;
  }).catch(() => {});
}

async function prepare(context: ProviderContext, cachedOnly = false, prioritizeCards = false) {
  if (context.metadataTasks || !context.kvStore?.get || !context.kvStore?.set) return;
  const cache = getProviderRuntimeCache(context);
  let state = cache.get(RUNTIME) as State | undefined;
  if (!state) {
    state = { nextCheck: 0, nextCardsCheck: 0 };
    state.restoring = restore(context, state).catch(() => {});
    cache.set(RUNTIME, state);
  }
  const current = state;
  if (current.restoring) {
    await current.restoring;
    current.restoring = undefined;
  }
  if (prioritizeCards) await prepareCards(context, current);
  const now = Date.now();
  if (!cachedOnly && !current.pending && !current.cardsPending &&
      (current.nextCheck <= now || (prioritizeCards && current.nextCardsCheck <= now))) {
    current.lastError = undefined;
    const manifest = context.axios.get(MANIFEST_URL, {timeout: 12_000}).then(({data}) => parseManifest(data));
    const cardsPending = manifest.then(async spec => {
      if (spec.cards === undefined) {
        current.cards = undefined;
        current.nextCardsCheck = Date.now() + DAY;
        return;
      }
      await prepareCards(context, current);
      current.cards = await refreshCards(context, spec.cards, spec.revision, spec.snapshot.url, current.cards);
      current.nextCardsCheck = Date.now() + (current.cards.parts ? CARDS_TTL : RETRY);
    }).catch(() => {
      current.nextCardsCheck = Date.now() + RETRY;
    }).finally(() => { current.cardsPending = undefined; });
    current.cardsPending = cardsPending;
    current.pending = manifest.then(async spec => {
      if (prioritizeCards && spec.cards !== undefined) {
        await cardsPending;
        await yieldToUi();
      }
      return refresh(context, current, spec);
    }).catch(error => {
      current.lastError = error;
      current.nextCheck = Date.now() + RETRY;
      throw error;
    }).finally(() => { current.pending = undefined; });
    void current.pending.catch(() => {});
  }
  return current;
}

export async function loadCardCatalog(context: ProviderContext): Promise<CatalogIndex | undefined> {
  const current = await prepare(context, false, true);
  if (!current) return;
  if (!current.cards && !current.view) await current.cardsPending;
  return current.cards?.index;
}

export async function loadCatalog(context: ProviderContext, required = false,
  selection?: CatalogSelection, cachedOnly = false): Promise<CatalogIndex | undefined> {
  if (selection && !selection.ids.length && !required) return;
  const current = await prepare(context, cachedOnly);
  if (!current) return;
  let view: SnapshotView | undefined;
  try {
    view = current.view ?? (cachedOnly ? undefined : await current.pending);
    if (!view) throw current.lastError ?? new Error("StreamingUnity catalog temporarily unavailable");
    view.readers++;
    return await readSnapshot(context.kvStore, view, selection);
  } catch (error) {
    if (view && current.view === view) {
      current.view = undefined;
      current.nextCheck = 0;
    }
    if (required) throw error;
    return undefined;
  } finally {
    if (view && --view.readers === 0 && view.retired) {
      void deleteSnapshot(context.kvStore, view.active).catch(() => {});
    }
  }
}
