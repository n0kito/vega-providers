const assert = require("node:assert/strict");
const cheerio = require("cheerio");
const {resolveAnimeGG} = require("../dist/utils/animegg");

const origin = "https://www.animegg.org";
const episode = origin + "/episode-example-episode-1";
const card = (slug, name, alternative = "") =>
  `<a href="/series/${slug}"><h2>${name}</h2><div>Alt Titles : ${alternative}</div></a>`;
const embed = (id, quality) =>
  `var videoSources = [{file: "/play/${id}/video.mp4?for=public", label: "${quality}p"}];`;
const calls = [];
const context = {
  cheerio,
  axios: {
    async get(url) {
      calls.push(url);
      if (url.startsWith(origin + "/search/")) return {data:
        card("correct", "Example 2nd Season") +
        card("special", "Example 2nd Season Special") +
        card("wrong-dub", "Example 2nd Season (Korean Dub)", "Example 2")};
      if (url === origin + "/series/correct") return {data:
        '<h1>Example 2nd Season</h1><a href="/episode-example-episode-11">11</a>' +
        '<a href="/episode-example-episode-1">1</a>'};
      if (url === episode) return {data:
        '<div id="videos"><a data-mirror="Animegg" data-version="dubbed" data-id="31"></a>' +
        '<a data-mirror="Animegg" data-version="subbed" data-id="32"></a></div>'};
      if (url === origin + "/embed/31") return {data: embed(31, 1080)};
      if (url === origin + "/embed/32") return {data: embed(32, 720)};
      throw Error("Unexpected request " + url);
    },
    async head(url, options) {
      calls.push(url);
      assert.equal(options.headers.Referer, episode);
      if (url.includes("/31/")) throw Error("Unavailable");
      return {headers: {"content-type": "video/mp4"}};
    },
  },
};

(async () => {
  const signal = new AbortController().signal;
  const stream = await resolveAnimeGG({names: ["Example 2"], episode: 1}, context, signal);
  assert.deepEqual(stream, {
    server: "AnimeGG SUB", type: "mp4", quality: "720",
    link: origin + "/play/32/video.mp4?for=public",
    headers: {Referer: episode},
  });
  assert(calls.indexOf(origin + "/play/31/video.mp4?for=public") <
    calls.indexOf(origin + "/play/32/video.mp4?for=public"));
  assert(!calls.some(url => /wrong-dub|\/special|episode-11/.test(url)));
  const count = calls.length;
  const cancellation = new AbortController();
  cancellation.abort();
  assert.equal(await resolveAnimeGG({names: ["Example 2"], episode: 1}, context, cancellation.signal), undefined);
  assert.equal(calls.length, count);
  console.log("AnimeGG playback: OK");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
