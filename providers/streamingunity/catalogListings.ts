import {ProviderContext} from "../types";
import {CatalogAlias, CatalogIndex, catalogAlias} from "./catalogIndex";
import {loadCatalog} from "./catalogStore";
import {DEFAULT_LOCALE, extractInertiaPage, extractTitleId, resolveTitleName} from "./utils";

type Listing = {link: string; title: string; catalogGroup?: string; catalogSourceId?: string};
type Availability = {expires: number; pending: Promise<{title: string} | undefined>};
const availability = new WeakMap<ProviderContext, Map<string, Availability>>();

export async function listingCatalog(context: ProviderContext, ids: string[], cards?: CatalogIndex) {
  if (!ids.length) return;
  if (!cards) return loadCatalog(context, false, {ids, cardsOnly: true, listings: true});
  if (cards.aliases) return cards;
  const selected = ids.filter(id => {
    const card = cards.cards?.get(id);
    return card && cards.repeatedWorks?.has(card[1]);
  });
  if (!selected.length) return cards;
  const full = await loadCatalog(context, false, {ids: selected}, true);
  return full ? {...cards, titles: full.titles, paths: full.paths, rules: full.rules} : cards;
}

function checkPrimary(url: string, id: string, context: ProviderContext, signal?: AbortSignal) {
  let checks = availability.get(context);
  if (!checks) {
    checks = new Map();
    availability.set(context, checks);
  }
  const cached = checks.get(url);
  if (cached && cached.expires > Date.now()) return cached.pending;

  const pending = (async () => {
    try {
      const {data} = await context.axios.get(url, {
        headers: {...context.commonHeaders, Accept: "text/html", Referer: url},
        signal,
        timeout: 3000,
      });
      const title = extractInertiaPage(data, context.cheerio)?.props?.title;
      if (String(title?.id) === id) return {title: resolveTitleName(title, DEFAULT_LOCALE)};
    } catch {
      return undefined;
    }
  })();
  const check = {pending, expires: Date.now() + 60_000};
  checks.set(url, check);
  void pending.then(ok => {
    if (!ok && checks.get(url) === check) checks.delete(url);
  });
  return pending;
}

export async function groupListings<T extends Listing, Row>(
  rows: Row[],
  postOf: (row: Row) => T,
  index: CatalogIndex | undefined,
  context: ProviderContext,
  signal?: AbortSignal,
): Promise<Array<{row: Row; post: T}>> {
  if (!index || !rows.length) return rows.map(row => ({row, post: postOf(row)}));
  const entries = rows.map(row => ({row, post: postOf(row)}));
  const live = new Map(entries.map(entry => [extractTitleId(entry.post.link), entry]));
  const groups = new Map<string, CatalogAlias>();
  const members: Iterable<string> = index.aliases?.keys() ?? index.titles.keys();
  for (const id of members) {
    const alias = catalogAlias(index, id);
    if (alias && (live.has(id) || live.has(alias.primaryId))) groups.set(alias.primaryId, alias);
  }
  const canonical = new Map<string, {link: string; title: string}>();
  await Promise.all([...groups].map(async ([id, alias]) => {
    const primary = live.get(id);
    if (primary) {
      canonical.set(id, {link: primary.post.link, title: alias.title || primary.post.title});
      return;
    }
    const match = entries.find(entry => catalogAlias(index, extractTitleId(entry.post.link))?.primaryId === id);
    if (!match) return;
    const link = new URL(alias.path, match.post.link).href;
    const checked = await checkPrimary(link, id, context, signal);
    if (checked) canonical.set(id, {link, title: alias.title || checked.title || match.post.title});
  }));
  const emitted = new Set<string>();
  const results: Array<{row: Row; post: T}> = [];
  for (const entry of entries) {
    const id = extractTitleId(entry.post.link);
    const primaryId = catalogAlias(index, id)?.primaryId ?? id;
    const display = canonical.get(primaryId);
    if (!display) {
      results.push(entry);
      continue;
    }
    if (emitted.has(primaryId)) continue;
    emitted.add(primaryId);
    const selected = live.get(primaryId) ?? entry;
    results.push({row: selected.row, post: {...selected.post, ...display, catalogGroup: primaryId, catalogSourceId: id}});
  }
  return results;
}
