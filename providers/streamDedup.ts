import { Stream } from "./types";

const buildStreamIdentity = (link: string): string =>
  String(link || "").trim().replace(/&amp;/gi, "&");

export const deduplicateStreams = (streams: Stream[]): Stream[] => {
  const seen = new Set<string>();
  return (Array.isArray(streams) ? streams : []).filter((stream) => {
    const link = buildStreamIdentity(stream?.link);
    const identity = stream?.audioLanguage ? `${stream.audioLanguage}\n${link}` : link;
    if (!link || seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
};
