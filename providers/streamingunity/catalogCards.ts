import { ProviderContext } from "../types";
import { CatalogAlias, CatalogCard, CatalogIndex, validAliasPath } from "./catalogIndex";
import { checksum, decodeCatalogUtf8, decompressCatalog, yieldToUi } from "./catalogProcessing";

const PREFIX = "streamingunity-cards-v1:";
const ACTIVE = PREFIX + "active";
const FORMAT = "vega-cinema-streamingunity-cards-v1";
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 12 * 1024 * 1024;
const CHUNK = 150_000;

type CardAsset = {
  url: string; compression: string; bytes: number; sha256: string;
  uncompressedBytes: number; uncompressedSha256: string;
};
type SavedCards = { revision: string; sha256: string; parts: number; checkedAt: number };
export type CardView = SavedCards & { index: CatalogIndex };

const partKey = (saved: SavedCards, part: number) => PREFIX + saved.revision + ":" + saved.sha256 + ":" + part;
const bounded = (value: number, max: number) => Number.isSafeInteger(value) && value > 0 && value <= max;
const imageUrl = (value: unknown) => typeof value === "string" && /^https?:\/\//i.test(value);

function parseIndex(json: string, revision: string): CatalogIndex {
  const payload = JSON.parse(json);
  if (payload?.format !== FORMAT || payload.schemaVersion !== 1 || payload.revision !== revision ||
      !Array.isArray(payload.cards) || !payload.cards.length) throw new Error("Invalid StreamingUnity card index");
  const cards = new Map<string, CatalogCard>();
  const hasAliases = Array.isArray(payload.aliases);
  const seenWorks = new Set<number>();
  const repeatedWorks = new Set<number>();
  for (const card of payload.cards) {
    if (!Array.isArray(card) || card.length !== 4 || typeof card[0] !== "string" ||
        !/^\d+$/.test(card[0]) || cards.has(card[0]) || !bounded(card[1], Number.MAX_SAFE_INTEGER) ||
        !(card[2] === null || typeof card[2] === "string") || !(card[3] === null || imageUrl(card[3]))) {
      throw new Error("Invalid StreamingUnity catalog card");
    }
    cards.set(card[0], card as CatalogCard);
    if (!hasAliases) {
      if (seenWorks.has(card[1])) repeatedWorks.add(card[1]);
      seenWorks.add(card[1]);
    }
  }
  const recentPosters = new Map<string, string>();
  if (Array.isArray(payload.recentPosters) && payload.recentPosters.length <= 250) {
    for (const entry of payload.recentPosters) {
      if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" &&
          /^\d+$/.test(entry[0]) && !cards.has(entry[0]) && imageUrl(entry[1])) {
        recentPosters.set(entry[0], entry[1]);
      }
    }
  }
  const aliases = new Map<string, CatalogAlias>();
  if (hasAliases) {
    for (const entry of payload.aliases) {
      if (!Array.isArray(entry) || entry.length !== 4) continue;
      const [id, primaryId, path, title] = entry;
      const card = cards.get(id);
      if (id === primaryId || !card || card[1] !== cards.get(primaryId)?.[1] ||
          !validAliasPath(path, primaryId) || !(title === null || typeof title === "string")) continue;
      aliases.set(id, {primaryId, path, title: title || undefined});
    }
    // A group has exactly one explicit primary. A chain or cycle cannot be such a group.
    const chained = [...aliases].filter(([, alias]) => aliases.has(alias.primaryId));
    for (const [id] of chained) aliases.delete(id);
  }
  return { cards, recentPosters, repeatedWorks, aliases: hasAliases ? aliases : undefined,
    titles: new Map(), paths: new Map(), rules: new Map() };
}

export async function restoreCards(context: ProviderContext): Promise<CardView | undefined> {
  const saved = await context.kvStore.get<SavedCards>(ACTIVE);
  if (!saved || !HASH.test(saved.revision) || !HASH.test(saved.sha256) ||
      !Number.isFinite(saved.checkedAt) || !bounded(saved.parts, Math.ceil(MAX_BYTES / (CHUNK - 1)))) return;
  const chunks: string[] = [];
  for (let part = 0; part < saved.parts; part++) {
    const chunk = await context.kvStore.get<string>(partKey(saved, part));
    if (typeof chunk !== "string" || !bounded(chunk.length, CHUNK)) return;
    chunks.push(chunk);
    if (part % 4 === 3) await yieldToUi();
  }
  return { ...saved, index: parseIndex(chunks.join(""), saved.revision) };
}

async function removeParts(context: ProviderContext, saved: SavedCards) {
  for (let part = 0; part < saved.parts; part++) await context.kvStore.delete(partKey(saved, part));
}

export async function refreshCards(context: ProviderContext, payload: unknown, revision: string,
  catalogUrl: string, previous?: CardView): Promise<CardView> {
  const asset = payload as CardAsset | undefined;
  const assetName = catalogUrl.endsWith("/cinema-catalog.json.zst")
    ? "cinema-images.json.zst" : "streamingunity-cards.json.zst";
  if (!asset || asset.url !== catalogUrl.replace(/[^/]+$/, assetName) ||
      asset.compression !== "zstd" || !bounded(asset.bytes, MAX_BYTES) || !bounded(asset.uncompressedBytes, MAX_BYTES) ||
      !HASH.test(asset.sha256) || !HASH.test(asset.uncompressedSha256)) throw new Error("Invalid StreamingUnity card asset");
  const checkedAt = Date.now();
  if (previous?.parts && previous.revision === revision && previous.sha256 === asset.sha256) {
    const {index, ...saved} = previous;
    await context.kvStore.set(ACTIVE, {...saved, checkedAt});
    return {...previous, checkedAt};
  }

  const response = await context.axios.get(asset.url, {responseType: "arraybuffer", timeout: 20_000, maxContentLength: asset.bytes});
  const bytes = new Uint8Array(response.data);
  if (bytes.length !== asset.bytes || await checksum(context, bytes) !== asset.sha256) {
    throw new Error("Invalid compressed StreamingUnity card index");
  }
  const raw = await decompressCatalog(bytes, asset.uncompressedBytes);
  if (await checksum(context, raw) !== asset.uncompressedSha256) throw new Error("Invalid StreamingUnity card checksum");
  const json = await decodeCatalogUtf8(raw);
  const index = parseIndex(json, revision);
  const saved: SavedCards = { revision, sha256: asset.sha256, parts: 0, checkedAt };
  try {
    for (let start = 0; start < json.length;) {
      let end = Math.min(json.length, start + CHUNK);
      if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
      await context.kvStore.set(partKey(saved, saved.parts++), json.slice(start, end));
      start = end;
      if (saved.parts % 4 === 0) await yieldToUi();
    }
    await context.kvStore.set(ACTIVE, saved);
  } catch {
    // The verified index can still serve this session if disk storage is unavailable.
    await removeParts(context, saved).catch(() => {});
    return {...saved, index, parts: 0};
  }
  if (previous) void removeParts(context, previous).catch(() => {});
  return {...saved, index};
}
