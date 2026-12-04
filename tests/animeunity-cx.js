const assert = require("node:assert/strict");
const cheerio = require("cheerio");

const {getPosts} = require("../dist/animeunity/posts");
const {getMeta, getArtwork} = require("../dist/animeunity/meta");
const {getEpisodes, getEpisodeInventory, getSeriesEpisodeInventory} = require("../dist/animeunity/episodes");
const {getCxEpisodeRange} = require("../dist/animeunity/cxEpisodes");
const {getStream} = require("../dist/animeunity/stream");
const {resolveAnimeUnityOrigin} = require("../dist/animeunity/sourceOrigin");
const {getMeta: getStreamCenterMeta} = require("../dist/streamcenter/meta");
const {
  getEpisodes: getStreamCenterEpisodes,
  getEpisodeInventory: getStreamCenterInventory,
  getSeriesEpisodeInventory: getStreamCenterSeriesInventory,
} = require("../dist/streamcenter/episodes");
const {getStream: getStreamCenterStream} = require("../dist/streamcenter/stream");
const {encodeRoute} = require("../dist/streamcenter/routing");

const host = "https://animeunity.cx";
const anime = {
  id: 12, slug: "one-piece", title: "One Piece", year: 1999, type: "tv",
  images: {poster: "https://img.animeunity.cx/poster.jpg"},
  default_status: "completed",
  variants: [{language: "ita", status: "ongoing"}, {language: "jpn", status: "completed"}],
};
const title = (component, props) => '<div id="app" data-page="' +
  JSON.stringify({component, props}).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"></div>';
const episode = {
  id: 1205, number: "1", seq_number_start: 1, seq_number_end: 1, is_filler: false,
  videos: [{id: 50573, language: "ita", runtime: 1477}, {id: 5987, language: "jpn", runtime: 1477}],
};
const film = {
  id: 5308, slug: "one-piece-movie", title: "One Piece Movie", type: "movie",
  images: {poster: "https://img.animeunity.cx/related.jpg"},
};
const similar = {
  id: 4283, slug: "hells-paradise", title: "Hell's Paradise", type: "tv",
  images: {poster: "https://img.animeunity.cx/similar.jpg"},
};
const schedule = (isDub, releaseTime, nextEpisodeNumber) => ({
  anime, isDub, releaseTime, nextEpisodeNumber, airingDay: "wednesday",
  isAired: false, airedEpisodes: [],
});

async function run() {
  const kv = new Map();
  const requests = [];
  let relatedAnimes = [anime, film, film, null];
  let liveEpisode = episode;
  let blockedVideo;
  const ctx = {
    getBaseUrl: async () => "https://www.animeunity.so",
    cheerio, commonHeaders: {},
    kvStore: {get: async key => kv.get(key), set: async (key, value) => kv.set(key, value)},
    axios: {get: async url => {
      requests.push(url);
      if (url === "https://www.animeunity.so/") {
        return {data: "<html><title>Parked domain</title></html>",
          request: {responseURL: "https://ww38.animeunity.so/"}};
      }
      if (url === "https://animeunity.co/") throw new Error("offline");
      if (url === "https://animeunity.it/") {
        return {data: title("Home", {latestEpisodes: {data: []}}), request: {responseURL: host + "/"}};
      }
      if (url === host + "/api/calendar") return {data: {
        "Mercoledì": [schedule(false, "2026-12-02T16:45:00+01:00", "9"),
          schedule(true, "2026-12-02T17:30:00+01:00", "6")],
      }};
      if (url.endsWith("/catalogs/animeunity/cx-favorites.json")) return {data: {schema: 1, titles: [anime]}};
      if (url.startsWith(host + "/anime/12-title") || url === host + "/anime/2998-title") {
        const videoId = Number(new URL(url).pathname.split("/").at(-1));
        return {data: title("Anime", {
          anime, episode: liveEpisode, video: liveEpisode.videos.find(video => video.id === videoId),
          loadedEpisodes: {episodes: [liveEpisode], total: 1, start: 1, offset: 1, tab_size: 120},
          relatedAnimes,
          recommendedAnimes: [
            similar,
            {...film, images: {poster: "https://img.animeunity.cx/recommended.jpg"}},
          ],
          embedUrl: videoId && videoId === blockedVideo ? undefined : "https://vixcloud.cc/embed/1",
        }), request: {responseURL: host + "/anime/12-one-piece" + (videoId ? `/${videoId}` : "")}};
      }
      if (url === "https://vixcloud.cc/embed/1") return {data:
        "window.masterPlaylist = {url: 'https://cdn.test/master.m3u8'};"};
      throw new Error("Unexpected request: " + url);
    }},
  };
  const redirected = {
    ...ctx,
    getBaseUrl: async () => host,
    axios: {get: async url => {
      assert.equal(url, host + "/");
      return {data: title("Home", {latestEpisodes: {data: []}}), request: {responseURL: "https://animeunity.cv/"}};
    }},
  };
  assert.equal(await resolveAnimeUnityOrigin(redirected), "https://animeunity.cv");
  assert.equal(await resolveAnimeUnityOrigin(ctx), host);
  assert.deepEqual(requests, ["https://www.animeunity.so/", "https://animeunity.co/", "https://animeunity.it/"]);
  const rows = await getPosts({filter: "calendar", page: 1, providerContext: ctx});
  assert.deepEqual(rows.map(row => [row.day, row.dubStatus, row.episodeLabel, row.calendar.releaseTime]), [
    ["Wednesday", "subbed", "Ep. 9", "2026-12-02T16:45:00+01:00"],
    ["Wednesday", "dubbed", "Ep. 6", "2026-12-02T17:30:00+01:00"],
  ]);
  assert.match(rows[1].link, /audio=ita$/);
  assert.deepEqual(rows[0].artworkHints, {anilistId: undefined, malId: undefined, isMovie: false});
  assert.deepEqual(requests.slice(3).filter(url => !url.endsWith("/index-manifest.json")), [host + "/api/calendar"]);
  assert.ok(!requests.some(url => url.startsWith(host + "/anime/")));
  const favorites = await getPosts({filter: "archive?order=favorites", page: 1, providerContext: ctx});
  assert.deepEqual(favorites.map(post => post.title), [anime.title]);
  assert.ok(requests.some(url => url.endsWith("/cx-favorites.json")));
  assert.equal(kv.size, 0);
  const cold = await getStream({link: "50573", type: "series", providerContext: ctx});
  assert.ok(cold.some(stream => stream.type === "m3u8"));
  const coldStreamCenter = await getStreamCenterStream({
    link: encodeRoute("stream", "animeunity", {url: "50573", fallbacks: []}),
    type: "series", providerContext: ctx,
  });
  assert.ok(coldStreamCenter.some(stream => stream.type === "m3u8"));
  const inventory = await getEpisodeInventory({url: "12|1|1|||ita", providerContext: ctx});
  assert.equal(inventory.episodes[0].link, "50573");
  assert.deepEqual(inventory.episodes[0].animeunity.languages, ["ita", "jpn"]);
  assert.equal(inventory.episodes[0].animeunity.groupId, 1205);
  assert.ok(kv.size > 0);
  const legacyInventory = await getEpisodeInventory({url: "2998|1|1", providerContext: ctx});
  assert.deepEqual(legacyInventory.episodes.map(episode => episode.link), ["50573"]);
  const legacyInfo = await getMeta({link: host + "/anime/2998-title", providerContext: ctx});
  assert.match(legacyInfo.linkList[0].episodesLink, /\|ita$/);
  const link = host + "/anime/12-title?audio=ita";
  const livePoster = await getArtwork({link, fields: ["poster"], providerContext: ctx});
  assert.deepEqual(livePoster, {poster: anime.images.poster, logo: undefined, background: undefined, resolved: true});
  const info = await getMeta({link, providerContext: ctx});
  assert.deepEqual(info.related.map(item => [item.link, item.image]), [
    [host + "/anime/5308-one-piece-movie", film.images.poster],
  ]);
  assert.deepEqual(info.recommendations.map(item => [item.link, item.image]), [
    [host + "/anime/4283-hells-paradise", similar.images.poster],
    [host + "/anime/5308-one-piece-movie", "https://img.animeunity.cx/recommended.jpg"],
  ]);
  assert.match(info.linkList[0].episodesLink, /\|ita$/);
  const isTitleRequest = url => url === host + "/anime/12-title";
  const beforeEpisodeLoads = requests.length;
  const loadedSeasons = await Promise.all([1, 2, 3].map(() =>
    getEpisodes({url: info.linkList[0].episodesLink, providerContext: ctx})));
  assert.ok(loadedSeasons.every(episodes => episodes.length === 1 && episodes[0].link === "50573"));
  assert.equal(requests.slice(beforeEpisodeLoads).filter(isTitleRequest).length, 0);
  const streamCenter = await getStreamCenterMeta({link, providerContext: ctx});
  assert.deepEqual(streamCenter.related, info.related);
  assert.deepEqual(streamCenter.recommendations, info.recommendations);
  const beforeWrappedEpisodes = requests.length;
  const wrappedSeason = await getStreamCenterEpisodes({url: streamCenter.linkList[0].episodesLink, providerContext: ctx});
  assert.equal(wrappedSeason[0].animeunity.groupId, 1205);
  assert.equal(requests.slice(beforeWrappedEpisodes).filter(isTitleRequest).length, 0);
  const hero = await getMeta({link, providerContext: ctx, purpose: "hero"});
  assert.deepEqual(hero.related, []);
  assert.equal(hero.recommendations, undefined);
  relatedAnimes = [];
  const noRelated = await getMeta({link, providerContext: ctx});
  assert.deepEqual(noRelated.related, []);
  assert.deepEqual(noRelated.recommendations, info.recommendations);
  const streams = await getStream({link: "50573", type: "series", providerContext: ctx});
  assert.ok(streams.some(stream => stream.type === "m3u8"));
  // A new video isn't in the bundled snapshot. A fresh runtime can play it
  // using the ownership that the live inventory saved before playback.
  liveEpisode = {...episode, videos: [{id: 300000, language: "ita"}]};
  const live = await getEpisodeInventory({url: "12|1|1|||ita", providerContext: ctx});
  assert.equal(live.episodes[0].link, "300000");
  const resumed = await getStream({link: "300000", type: "series", providerContext: {...ctx}});
  assert.ok(resumed.some(stream => stream.type === "m3u8"));

  // The CX site can still serve a public player for a listed edition with this flag.
  liveEpisode = {...episode, videos: episode.videos.map(video =>
    video.language === "jpn" ? {...video, language: "chn", is_hidden: true} : video)};
  const unified = {...ctx, animeUnityUnifiedEpisodes: true};
  const unifiedInfo = await getMeta({link, providerContext: unified});
  assert.equal(unifiedInfo.extra.animeunity.unifiedEpisodes, true);
  assert.equal(unifiedInfo.episodesCount, 1);
  assert.ok(unifiedInfo.tags.includes("Terminato"));
  assert.ok(info.tags.includes("In Corso"));
  const season = unifiedInfo.linkList[0].episodesLink;
  assert.match(season, /\|unified$/);
  const grouped = await getEpisodeInventory({url: season, providerContext: unified});
  assert.equal(grouped.episodes.length, 1);
  const group = grouped.episodes[0];
  assert.equal(group.link, "animeunity:episode:12:1205:1");
  assert.deepEqual(group.animeunity.languages, ["ita", "chn"]);
  const groupedPosts = await getPosts({filter: "calendar", page: 1, providerContext: unified});
  assert.equal(groupedPosts[0].link, groupedPosts[1].link);
  assert.equal(groupedPosts[1].variants, undefined);
  const playArgs = {link: group.link, type: "series", providerContext: unified, includeItalianSubtitles: false};
  const audioStreams = await getStream(playArgs);
  assert.deepEqual(new Set(audioStreams.map(stream => stream.audioLanguage)), new Set(["chn", "ita"]));
  assert.ok(audioStreams.every(stream => stream.server.endsWith(`(${stream.audioLanguage.toUpperCase()})`)));
  const wrappedInfo = await getStreamCenterMeta({link, providerContext: unified});
  const wrapped = await getStreamCenterInventory({url: wrappedInfo.linkList[0].episodesLink, providerContext: unified});
  assert.deepEqual(wrapped.episodes[0].animeunity, group.animeunity);
  const wrappedStreams = await getStreamCenterStream({
    ...playArgs, link: encodeRoute("stream", "animeunity", {url: group.link, fallbacks: []}),
  });
  assert.deepEqual(new Set(wrappedStreams.map(stream => stream.audioLanguage)), new Set(["chn", "ita"]));
  blockedVideo = 5987;
  const remainingStreams = await getStream(playArgs);
  assert.deepEqual(new Set(remainingStreams.map(stream => stream.audioLanguage)), new Set(["ita"]));
  assert.ok(!requests.some(url => url.includes("/info_api/") || url.includes("/embed-url/")));
  assert.ok(!requests.some(url => url.endsWith("/cx-playback.json")));
}

async function testSeriesInventory() {
  const rows = [
    episode,
    {...episode, id: 1206, number: "2", seq_number_start: 2, seq_number_end: 2},
    {...episode, id: 1207, number: "3-4", seq_number_start: 3, seq_number_end: 4},
    {...episode, id: 1208, number: "5", seq_number_start: 5, seq_number_end: 5},
  ];
  const calls = [];
  const inventory = start => ({
    episodes: rows.filter(row => row.seq_number_end >= start),
    total: 5, start, offset: 1, tab_size: 120,
  });
  const providerContext = {
    cheerio, animeUnityUnifiedEpisodes: true,
    getBaseUrl: async () => "https://animeunity.cv",
    axios: {get: async url => {
      const request = new URL(url);
      calls.push(request.pathname);
      if (request.pathname === "/anime/12-title") {
        return {data: title("Anime", {anime, loadedEpisodes: inventory(1)})};
      }
      if (request.pathname === "/api/anime/12/episodes") {
        return {data: inventory(Number(request.searchParams.get("start")))};
      }
      throw new Error("Unexpected request: " + request.pathname);
    }},
  };
  const urls = ["12|4|5", "12|1|1", "12|3|3"];
  const expected = await Promise.all(urls.map(async url => ({
    url, episodes: (await getEpisodeInventory({url, providerContext})).episodes,
  })));
  calls.length = 0;
  assert.deepEqual(await getSeriesEpisodeInventory({urls, providerContext}), {
    complete: true, seasons: expected,
  });
  assert.deepEqual(calls, ["/anime/12-title"]);
  assert.deepEqual(expected.map(season => season.episodes.map(item => item.sourceEpisodeNumber)), [
    [3, 5], [1], [3],
  ]);
  const wrappedUrls = urls.map(url => encodeRoute("episodes", "animeunity", {
    url, title: "Series fixture", dubbed: true, anilistId: 12,
  }));
  const wrappedExpected = await Promise.all(wrappedUrls.map(async url => ({
    url, episodes: (await getStreamCenterInventory({url, providerContext})).episodes,
  })));
  assert.deepEqual(await getStreamCenterSeriesInventory({urls: wrappedUrls, providerContext}), {
    complete: true, seasons: wrappedExpected,
  });
  assert.equal(await getStreamCenterSeriesInventory({
    urls: [wrappedUrls[0], encodeRoute("episodes", "streamingunity", {url: "https://example.test/season-1"})],
    providerContext,
  }), undefined);
  assert.equal(await getSeriesEpisodeInventory({urls: ["12|1|1", "12|2|2|||ita"], providerContext}), undefined);
  assert.equal(await getSeriesEpisodeInventory({urls: ["12|1|1", "12|99|99"], providerContext}), undefined);
  assert.equal(await getSeriesEpisodeInventory({
    urls, providerContext: {...providerContext, getBaseUrl: async () => "https://legacy.example"},
  }), undefined);
}

async function testParallelInventoryPages() {
  const rows = Array.from({length: 92}, (_, index) => {
    const number = index + 1;
    return {...episode, id: 2000 + number, number: String(number),
      seq_number_start: number, seq_number_end: number};
  });
  let running = 0;
  let peak = 0;
  let inconsistent = false;
  let titleReads = 0;
  const inventory = start => ({
    episodes: rows.slice(start - 1, start + 23),
    total: rows.length, start, offset: 1, tab_size: 24,
  });
  const providerContext = {
    cheerio, animeUnityUnifiedEpisodes: true,
    getBaseUrl: async () => "https://animeunity.cv",
    axios: {get: async url => {
      const request = new URL(url);
      if (request.pathname === "/anime/12-title") {
        titleReads++;
        return {data: title("Anime", {anime, loadedEpisodes: inventory(1)})};
      }
      const start = Number(request.searchParams.get("start"));
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
      const page = inventory(start);
      if (inconsistent && start === 13) page.total++;
      return {data: page};
    }},
  };
  const urls = ["12|1|46", "12|47|92"];
  const result = await getSeriesEpisodeInventory({urls, providerContext});
  assert.deepEqual(result.seasons.flatMap(season => season.episodes.map(item => item.episodeNumber)),
    rows.map(row => row.seq_number_start));
  assert.equal(peak, 3);
  rows.push({...rows.at(-1), id: 2093, number: "93", seq_number_start: 93, seq_number_end: 93});
  const refreshed = await getCxEpisodeRange("https://animeunity.cv", {animeId: 12, start: 13, end: 22}, providerContext);
  assert.equal(titleReads, 2);
  assert.equal(refreshed.info.episodes_count, 93);
  assert.deepEqual(refreshed.rows.map(row => row.sourceStart), rows.slice(12, 22).map(row => row.seq_number_start));
  rows.push({...rows.at(-1), id: 2094, number: "94", seq_number_start: 94, seq_number_end: 94});
  const newlyAvailable = await getCxEpisodeRange("https://animeunity.cv", {animeId: 12, start: 94, end: 94}, providerContext);
  assert.equal(titleReads, 3);
  assert.deepEqual(newlyAvailable.rows.map(row => row.sourceStart), [94]);
  const normalNow = Date.now;
  try {
    Date.now = () => normalNow() + 61_000;
    assert.deepEqual((await getCxEpisodeRange("https://animeunity.cv", {animeId: 12, start: 94, end: 94}, providerContext)).rows,
      newlyAvailable.rows);
    assert.equal(titleReads, 4);
  } finally {
    Date.now = normalNow;
  }
  inconsistent = true;
  await assert.rejects(getSeriesEpisodeInventory({urls, providerContext}), /changed the inventory/);
  assert.equal(running, 0);
}

run().then(testSeriesInventory).then(testParallelInventoryPages).then(() => console.log("AnimeUnity CX migration: OK"))
  .catch(error => { console.error(error); process.exitCode = 1; });
