const assert = require("node:assert/strict");
const cheerio = require("cheerio");

const {getPosts} = require("../dist/animeunity/posts");
const {getMeta} = require("../dist/animeunity/meta");
const {getEpisodeInventory} = require("../dist/animeunity/episodes");
const {getStream} = require("../dist/animeunity/stream");
const {resolveAnimeUnityOrigin} = require("../dist/animeunity/sourceOrigin");
const {getMeta: getStreamCenterMeta} = require("../dist/streamcenter/meta");

const host = "https://animeunity.cx";
const anime = {
  id: 12, slug: "one-piece", title: "One Piece", year: 1999, type: "tv",
  images: {poster: "https://img.animeunity.cx/poster.jpg"},
  variants: [{language: "ita"}, {language: "jpn"}],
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
      if (url.endsWith("/catalogs/animeunity/cx-playback.json")) return {data: {
        schema: 1, titles: [[12, [50573, 5987]]], artwork: {12: [21, 21]},
      }};
      if (url.startsWith(host + "/anime/12-title")) {
        const isVideo = url.endsWith("/50573");
        return {data: title("Anime", {
          anime, episode, video: episode.videos[0],
          loadedEpisodes: {episodes: [episode], total: 1, start: 1, offset: 1, tab_size: 120},
          relatedAnimes,
          recommendedAnimes: [
            similar,
            {...film, images: {poster: "https://img.animeunity.cx/recommended.jpg"}},
          ],
          embedUrl: "https://vixcloud.cc/embed/1",
        }), request: {responseURL: host + "/anime/12-one-piece" + (isVideo ? "/50573" : "")}};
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
  assert.deepEqual(rows[0].artworkHints, {anilistId: 21, malId: 21, isMovie: false});
  await getPosts({filter: "calendar", page: 1, providerContext: ctx});
  assert.equal(requests.filter(url => url.endsWith("/cx-playback.json")).length, 1);
  assert.ok(!requests.some(url => url.startsWith(host + "/anime/")));
  const inventory = await getEpisodeInventory({url: "12|1|1|||ita", providerContext: ctx});
  assert.equal(inventory.episodes[0].link, "50573");
  assert.deepEqual(inventory.episodes[0].animeunity.languages, ["ita", "jpn"]);
  assert.equal(inventory.episodes[0].animeunity.groupId, 1205);
  const link = host + "/anime/12-title?audio=ita";
  const info = await getMeta({link, providerContext: ctx});
  assert.deepEqual(info.related.map(item => [item.link, item.image]), [
    [host + "/anime/5308-one-piece-movie", film.images.poster],
  ]);
  assert.deepEqual(info.recommendations.map(item => [item.link, item.image]), [
    [host + "/anime/4283-hells-paradise", similar.images.poster],
    [host + "/anime/5308-one-piece-movie", "https://img.animeunity.cx/recommended.jpg"],
  ]);
  assert.match(info.linkList[0].episodesLink, /\|ita$/);
  const streamCenter = await getStreamCenterMeta({link, providerContext: ctx});
  assert.deepEqual(streamCenter.related, info.related);
  assert.deepEqual(streamCenter.recommendations, info.recommendations);
  const hero = await getMeta({link, providerContext: ctx, purpose: "hero"});
  assert.deepEqual(hero.related, []);
  assert.equal(hero.recommendations, undefined);
  relatedAnimes = [];
  const noRelated = await getMeta({link, providerContext: ctx});
  assert.deepEqual(noRelated.related, []);
  assert.deepEqual(noRelated.recommendations, info.recommendations);
  const streams = await getStream({link: "50573", type: "series", providerContext: ctx});
  assert.ok(streams.some(stream => stream.type === "m3u8"));
  assert.ok(!requests.some(url => url.includes("/info_api/") || url.includes("/embed-url/")));
}

run().then(() => console.log("AnimeUnity CX migration: OK"))
  .catch(error => { console.error(error); process.exitCode = 1; });
