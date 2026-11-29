import { decodeHtmlEntities } from "./utils";

const playerUrlPattern =
  /^https?:\/\/(?:www\.)?vixcloud\.(?:co|cc)\/(?:embed|playlist)(?:\/\d+(?:[/?#]|$)|\/?\?)/i;

export function findVixCloudPlayerUrl(html: string, iframeSrc = ""): string {
  const src = decodeHtmlEntities(iframeSrc);
  if (playerUrlPattern.test(src)) return src;

  const urls = html.match(/https?:\/\/[^"'\s<>]+/gi) || [];
  return decodeHtmlEntities(urls.find((url) => playerUrlPattern.test(url)) || "");
}
