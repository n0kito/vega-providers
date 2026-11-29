export const PASTEBIN_URL = "https://pastebin.com/raw/KgQ4jTy6";

export type PastebinProviderConfig = {
  match: RegExp;
  fallback?: string;
};

export const PASTEBIN_PROVIDERS: Record<string, PastebinProviderConfig> = {
  animeunity: {
    match: /(?:^|\.)animeunity\./i,
    fallback: "https://www.animeunity.co",
  },
  streamingunity: {
    match: /(?:^|\.)streamingunity\./i,
  },
  guardaserietv: {
    match: /(?:^|\.)guardaserietv\./i,
    fallback: "https://guardaserietv.biz",
  },
  altadefinizionez: {
    match: /^(?:www\.)?altadefinizionex\.[a-z]{2,}$/i,
    fallback: "https://altadefinizionex.stream",
  },
};
