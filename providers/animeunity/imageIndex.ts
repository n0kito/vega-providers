import type {ProviderContext} from "../types";
import type {AnimeCatalogWork, CatalogAsset} from "./downloadedCatalog";
import {checksum, decodeCatalogUtf8, decompressCatalog, yieldToUi} from "../streamingunity/catalogProcessing";

type ImageAsset = CatalogAsset & {uncompressedSha256: string};
type Entry = Pick<AnimeCatalogWork, "artwork" | "ids"> & {reviewed?: {tmdb?: number; tvdb?: number}};
type SavedIndex = {revision: string; key: string; count: number};
export type ImageIndexView = SavedIndex & {titles: Record<string, Entry>};

const PREFIX = "animeunity:images-v1:";
const ACTIVE = PREFIX + "active";
const FORMAT = "vega-animeunity-images-v1";
const RELEASE = /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/(?:catalogs|animeunity-catalog|streamingunity-catalog)-[a-f0-9]{12,64}\/anime-images\.json\.zst$/;
const HASH = /^[a-f0-9]{64}$/;
const CHUNK = 150_000;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_BYTES / (CHUNK - 1));
const bounded = (value: number, max: number) => Number.isSafeInteger(value) && value > 0 && value <= max;

function parseIndex(json: string, revision: string) {
  const index = JSON.parse(json) as {format: string; revision: string; titles: Record<string, Entry>};
  if (index?.format !== FORMAT || index.revision !== revision || !index.titles ||
      typeof index.titles !== "object" || Array.isArray(index.titles) ||
      !Object.entries(index.titles).every(([id, entry]) => /^[1-9]\d*$/.test(id) &&
        entry?.artwork && Array.isArray(entry.ids))) {
    throw new Error("Invalid AnimeUnity image index");
  }
  return index.titles;
}

export async function restoreImageIndex(context: ProviderContext): Promise<ImageIndexView | undefined> {
  const saved = await context.kvStore.get<SavedIndex>(ACTIVE);
  if (!saved || !HASH.test(saved.revision) || !saved.key.startsWith(PREFIX + saved.revision + ":") ||
      !bounded(saved.count, MAX_PARTS)) return;
  const parts: string[] = [];
  for (let i = 0; i < saved.count; i++) {
    const part = await context.kvStore.get<string>(saved.key + i);
    if (typeof part !== "string" || !bounded(part.length, CHUNK)) return;
    parts.push(part);
  }
  return {...saved, titles: parseIndex(parts.join(""), saved.revision)};
}

async function removeParts(context: ProviderContext, index: SavedIndex) {
  if (!context.kvStore.delete) return;
  for (let i = 0; i < index.count; i++) await context.kvStore.delete(index.key + i);
}

export async function clearImageIndex(context: ProviderContext, index: ImageIndexView) {
  if (!context.kvStore.delete) return;
  await context.kvStore.delete(ACTIVE);
  await removeParts(context, index);
}

export async function refreshImageIndex(
  context: ProviderContext, payload: unknown, revision: string, previous?: ImageIndexView,
): Promise<ImageIndexView> {
  const asset = payload as ImageAsset | undefined;
  if (!asset || !RELEASE.test(asset.url) || asset.compression !== "zstd" ||
      !bounded(asset.bytes, MAX_BYTES) || !bounded(asset.uncompressedBytes, MAX_BYTES) ||
      !HASH.test(asset.sha256) || !HASH.test(asset.uncompressedSha256)) {
    throw new Error("Invalid AnimeUnity image asset");
  }
  const key = PREFIX + revision + ":" + asset.sha256 + ":";
  if (previous?.key === key) return previous;
  const response = await context.axios.get(asset.url, {responseType: "arraybuffer", timeout: 20_000, maxContentLength: asset.bytes});
  const data = new Uint8Array(response.data);
  if (data.length !== asset.bytes || await checksum(context, data) !== asset.sha256) {
    throw new Error("Invalid compressed AnimeUnity image index");
  }
  const raw = await decompressCatalog(data, asset.uncompressedBytes);
  if (await checksum(context, raw) !== asset.uncompressedSha256) throw new Error("Invalid AnimeUnity image checksum");
  const json = await decodeCatalogUtf8(raw);
  const titles = parseIndex(json, revision);
  const saved = {revision, key, count: 0};
  try {
    for (let start = 0; start < json.length;) {
      let end = Math.min(json.length, start + CHUNK);
      if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
      await context.kvStore.set(key + saved.count++, json.slice(start, end));
      start = end;
      if (saved.count % 4 === 0) await yieldToUi();
    }
    await context.kvStore.set(ACTIVE, saved);
  } catch (error) {
    await removeParts(context, saved).catch(() => {});
    throw error;
  }
  if (previous) void removeParts(context, previous).catch(() => {});
  return {...saved, titles};
}

export function findCatalogArtwork(index: ImageIndexView, animeId: number): AnimeCatalogWork | undefined {
  const image = index.titles[animeId];
  if (!image) return;
  return {
    ids: image.ids, artwork: image.artwork, targets: [], episodes: [],
    reviewed: {
      tmdb: image.reviewed?.tmdb === 0 ? [] : undefined,
      tvdb: image.reviewed?.tvdb === 0 ? [] : undefined,
    },
  };
}
