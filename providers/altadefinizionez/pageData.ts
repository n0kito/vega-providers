import { ProviderContext } from "../types";
import { resolveUrl } from "./utils/url";

type RecordValue = Record<string, unknown>;

export const record = (value: unknown): RecordValue | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue
    : undefined;

export const records = (value: unknown): RecordValue[] =>
  Array.isArray(value) ? value.flatMap(item => {
    const entry = record(item);
    return entry ? [entry] : [];
  }) : [];

export const stringValue = (value: unknown): string =>
  typeof value === "string" && !value.startsWith("$undefined") ? value.trim() : "";

export const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

export const artworkUrl = (value: unknown, pageUrl: string): string => {
  const raw = stringValue(value);
  if (!raw) return "";
  try {
    const url = new URL(resolveUrl(raw, pageUrl));
    if (!["https:", "http:"].includes(url.protocol)) return "";
    // The site's image subdomain mirrors TMDB's image paths.
    if (/^img\.altadefinizionex\.[a-z]{2,}$/i.test(url.hostname) &&
        /^\/t\/p\/(?:w\d+|original)\/[\w.-]+$/i.test(url.pathname) &&
        !url.search) {
      return `https://image.tmdb.org${url.pathname}`;
    }
    return url.href;
  } catch (_) {
    return "";
  }
};

export function titleId(value: string): number | undefined {
  const match = value.match(/(?:^|\/)(\d+)(?=[-./]|$)/);
  return match ? Number(match[1]) : undefined;
}

export function titleUrl(item: RecordValue, baseUrl: string): string {
  const id = integer(item.legacyId) ?? integer(item.id);
  const slug = stringValue(item.slug).replace(/-streaming$/i, "");
  return id && slug ? resolveUrl(`/titles/${id}-${encodeURIComponent(slug)}.html`, baseUrl) : "";
}

function textRecordEnd(source: string, start: number, byteLength: number): number {
  let offset = start;
  while (byteLength > 0 && offset < source.length) {
    const point = source.codePointAt(offset)!;
    byteLength -= point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    offset += point < 0x10000 ? 1 : 2;
  }
  return byteLength === 0 ? offset : -1;
}

export function readPageProps($: ReturnType<ProviderContext["cheerio"]["load"]>): RecordValue[] {
  const chunks: string[] = [];
  $("script").each((_, node) => {
    const source = $(node).text().trim();
    const match = source.match(/^(?:self\.)?__next_f\.push\((\[[\s\S]*\])\);?$/);
    if (!match) return;
    try {
      const [channel, value] = JSON.parse(match[1]);
      if (channel === 1 && typeof value === "string") chunks.push(value);
    } catch (_) {
      // A non-JSON script is never evaluated.
    }
  });

  const props: RecordValue[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      const value = node[0] === "$" ? record(node[3]) : undefined;
      if (value) {
        props.push(value);
        visit(value.children);
      } else {
        node.forEach(visit);
      }
    }
  };
  const source = chunks.join("");
  const texts = new Map<string, string>();
  const textHeader = /([\da-f]+):T([\da-f]+),/iy;
  for (let offset = 0; offset < source.length;) {
    textHeader.lastIndex = offset;
    const text = textHeader.exec(source);
    if (text) {
      const start = textHeader.lastIndex;
      const end = textRecordEnd(source, start, Number.parseInt(text[2], 16));
      if (end < 0) break;
      texts.set(text[1], source.slice(start, end));
      offset = end;
      continue;
    }
    const next = source.indexOf("\n", offset);
    const end = next < 0 ? source.length : next;
    const match = source.slice(offset, end).match(/^[\da-f]+:(\[.*)$/i);
    offset = end + 1;
    if (!match) continue;
    try {
      visit(JSON.parse(match[1]));
    } catch (_) {
      // Other React Flight records can contain binary or length-prefixed values.
    }
  }
  if (!texts.size) return props;
  const resolveText = (value: unknown): unknown => {
    if (typeof value === "string") {
      const ref = value.match(/^\$([\da-f]+)$/i);
      return ref ? texts.get(ref[1]) ?? value : value;
    }
    if (Array.isArray(value)) return value.map(resolveText);
    const object = record(value);
    if (object) return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, resolveText(child)]));
    return value;
  };
  return props.map(value => resolveText(value) as RecordValue);
}

export function readTitlePage($: ReturnType<ProviderContext["cheerio"]["load"]>, pageUrl: string) {
  const id = titleId(new URL(pageUrl).pathname);
  for (const props of readPageProps($)) {
    const item = record(props.item);
    const kind = item?.kind;
    if (!item || id === undefined || (item.legacyId !== id && item.id !== id) ||
        (kind !== "movie" && kind !== "series")) continue;
    return {item, kind, seasons: records(props.seasons), related: records(props.related)};
  }
  return undefined;
}
