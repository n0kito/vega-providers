import { Info, Link } from "../types";
import { artworkUrl, integer, readTitlePage, records, stringValue, titleUrl } from "./pageData";

type TitlePage = NonNullable<ReturnType<typeof readTitlePage>>;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(stringValue).filter(Boolean) : [];

export function structuredSeasonLinks(page: TitlePage, pageUrl: string): Link[] {
  const links = new Map<number, Link>();
  for (const season of page.seasons) {
    const seasonNumber = integer(season.number);
    if (seasonNumber === undefined || links.has(seasonNumber)) continue;
    const seen = new Set<number>();
    const directLinks = records(season.episodes).flatMap(episode => {
      const episodeNumber = integer(episode.number);
      if (episodeNumber === undefined || seen.has(episodeNumber)) return [];
      seen.add(episodeNumber);
      const name = stringValue(episode.title);
      return [{
        title: name || `Episode ${episodeNumber}`,
        ...(name ? {} : {titleKey: "Episode {{number}}", titleParams: {number: episodeNumber}}),
        episodeNumber,
        seasonNumber,
        synopsis: stringValue(episode.plot) || undefined,
        thumbnail: artworkUrl(episode.still, pageUrl) || undefined,
        duration: integer(episode.durationMin) || undefined,
        link: `${pageUrl}::${seasonNumber}-${episodeNumber}`,
        type: "series" as const,
      }];
    }).sort((a, b) => a.episodeNumber - b.episodeNumber);
    links.set(seasonNumber, {
      title: stringValue(season.name) || `Season ${seasonNumber}`,
      titleKey: "Season {{number}}",
      titleParams: {number: seasonNumber},
      seasonNumber,
      directLinks,
      availabilityStatus: directLinks.length ? "available" : "upcoming",
    });
  }
  return [...links.values()].sort((a, b) => a.seasonNumber! - b.seasonNumber!);
}

export function structuredRelated(page: TitlePage, pageUrl: string): Info["related"] {
  const seen = new Set<unknown>([page.item.id, page.item.legacyId]);
  return page.related.flatMap(section => records(section.items)).flatMap(item => {
    const id = item.legacyId ?? item.id;
    const link = titleUrl(item, pageUrl);
    const title = stringValue(item.title);
    if (!link || !title || seen.has(id)) return [];
    seen.add(id);
    return [{
      title,
      link,
      image: artworkUrl(item.posterUrl, pageUrl) || undefined,
      type: item.kind === "series" ? "series" : "movie",
      year: integer(item.year)?.toString(),
    }];
  });
}

export function titleMetadata(page: TitlePage, pageUrl: string) {
  const {item, kind} = page;
  const read = (key: string) => stringValue(item[key]) || undefined;
  const readList = (key: string) => {
    const values = strings(item[key]);
    return values.length ? values : undefined;
  };
  const imdbId = read("imdbId");
  const tmdbId = integer(item.tmdbId);
  const tvdbId = integer(item.tvdbId);
  const wikidataId = read("wikidataId");
  const imdb = imdbId && /^tt\d+$/i.test(imdbId) ? imdbId : undefined;
  const cast = read("cast")?.split(/,(?![^()]*\))/).map(name => name.trim()).filter(Boolean);
  const trailers = new Set<string>();
  const addTrailer = (key: unknown) => {
    const id = stringValue(key);
    if (/^[\w-]{11}$/.test(id)) trailers.add(`https://www.youtube.com/watch?v=${id}`);
  };
  addTrailer(item.trailerKey);
  for (const video of records(item.videos)) {
    if (video.site === "YouTube" && (video.type === "Trailer" || video.type === "Teaser")) {
      addTrailer(video.key);
    }
  }
  const duration = integer(item.durationMin);
  const certification = read("certification");
  const ageMatch = certification?.match(/^(?:VM\s*)?(\d{1,2})\+?$/i);
  const providerMetadata: NonNullable<NonNullable<Info["extra"]>["altadefinizione"]> = {
    originalTitle: read("originalTitle"),
    italianTitle: read("titleIt"),
    englishTitle: read("titleEn"),
    tagline: read("tagline"),
    releaseDate: read("releaseDate"),
    releaseStatus: read("releaseStatus"),
    originalLanguage: read("originalLanguage"),
    certification,
    spokenLanguages: readList("spokenLanguages"),
    productionCompanies: readList("productionCompanies"),
    productionCountries: readList("productionCountries"),
    creators: readList("creators"),
    networks: readList("networks"),
    keywords: readList("keywords"),
    tile: artworkUrl(item.tileUrl, pageUrl) || undefined,
    catalogQuality: read("quality"),
    inCinema: typeof item.inCinema === "boolean" ? item.inCinema : undefined,
    subIta: typeof item.subIta === "boolean" ? item.subIta : undefined,
    imdbVotes: integer(item.imdbVotes),
    userRating: read("userRating"),
    userVotes: integer(item.userVotes),
  };
  return {
    title: read("title"),
    synopsis: read("plot"),
    poster: artworkUrl(item.posterUrl, pageUrl),
    background: artworkUrl(item.backdropUrl, pageUrl),
    logo: artworkUrl(item.logoUrl, pageUrl),
    trailers: trailers.size ? [...trailers] : undefined,
    imdbId: imdb,
    year: integer(item.year),
    runtime: duration ? `${duration} min` : undefined,
    genres: readList("genres"),
    cast,
    country: read("country") || providerMetadata.productionCountries?.join(", "),
    director: read("director"),
    studio: providerMetadata.productionCompanies?.join(", "),
    rating: read("imdbRating") || read("rating"),
    age: ageMatch ? Number(ageMatch[1]) : undefined,
    ids: {
      ...(imdb && (kind === "series" ? {imdbShowIds: [imdb]} : {imdbMovieIds: [imdb]})),
      ...(tmdbId && (kind === "series" ? {tmdbShowIds: [tmdbId]} : {tmdbMovieIds: [tmdbId]})),
      ...(tvdbId && (kind === "series" ? {tvdbShowIds: [tvdbId]} : {tvdbMovieIds: [tvdbId]})),
      ...(wikidataId && /^Q\d+$/.test(wikidataId) ? {wikidataIds: [wikidataId]} : {}),
    },
    providerMetadata,
  };
}
