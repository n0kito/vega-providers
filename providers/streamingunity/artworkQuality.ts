import { ProviderContext, SettingsField } from "../types";

const choices = {
  poster: ["w92", "w154", "w185", "w342", "w500", "w780", "original"],
  background: ["w300", "w780", "w1280", "original"],
  logo: ["w45", "w92", "w154", "w185", "w300", "w500", "original"],
  thumbnail: ["w92", "w185", "w300", "original"],
};

export type ArtworkRole = keyof typeof choices;
export type ArtworkQuality = Record<ArtworkRole, string>;

const defaults: ArtworkQuality = {poster: "w500", background: "w1280", logo: "original", thumbnail: "original"};
const labels: Record<ArtworkRole, string> = {
  poster: "Qualità poster TMDB",
  background: "Qualità sfondi TMDB",
  logo: "Qualità loghi TMDB",
  thumbnail: "Qualità miniature episodi TMDB",
};
const roles = Object.keys(choices) as ArtworkRole[];
const settingKey = (role: ArtworkRole) => "streamingunityArtworkQuality:" + role;

export function artworkQualitySettings(): SettingsField[] {
  return roles.map(role => ({
    type: "select",
    key: settingKey(role),
    label: labels[role],
    defaultValue: defaults[role],
    options: choices[role].map(value => ({value, label: value === "original" ? "Originale" : value})),
  }));
}

export async function readArtworkQuality(context: ProviderContext): Promise<ArtworkQuality | undefined> {
  if (context.metadataTasks || !context.kvStore?.set) return;
  const quality = {...defaults};
  await Promise.all(roles.map(async role => {
    const value = await context.kvStore.get<string>(settingKey(role)).catch(() => undefined);
    if (value && choices[role].includes(value)) quality[role] = value;
  }));
  return quality;
}

export function resizeTmdbArtwork(url: string | undefined, role: ArtworkRole, quality?: ArtworkQuality) {
  if (!url || !quality || !/\.(?:jpe?g|webp|png|avif)(?:[?#]|$)/i.test(url)) return url;
  return url.replace(/^(https:\/\/(?:image\.tmdb\.org|media\.themoviedb\.org)\/t\/p\/)(?:original|w\d+)(?=\/)/i,
    (_match, prefix) => prefix + quality[role]);
}
