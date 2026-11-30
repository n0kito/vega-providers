const assert = require("node:assert/strict");
const cheerio = require("cheerio");
const {mappedItalianEpisode, withItalianPlayback} = require("../dist/utils/italianPlayback");

const input = {tmdbId: 1399, episode: {season: 0, episode: 2}};
const page = "https://embed.vidsrc.pk/tv/1399/0/2";
const manifest = "https://embed.vidsrc.pk/__stream/hls2?p=resolved";
const chunkPath = "/_next/static/chunks/99-aabbccdd.js";
const action = "a".repeat(40);
const script = `e.d(t,{TR:function(){return r},mU:function(){return s}});var r=(0,a.$)("${"b".repeat(40)}"),s=(0,a.$)("${action}")`;
const riftSubtitle = "https://embed.vidrift.net/api/subtitles/tv/1399/0/2/it";
const goodVtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nCiao!";
const original = {server: "Original", link: "https://media.test/master.m3u8", type: "m3u8",
  subtitles: [{title: "Existing", language: "en", type: "text/vtt", uri: "https://media.test/en.vtt"}]};
const signal = new AbortController().signal;

async function test() {
  const calls = [];
  let resolutions = 0;
  let captions = goodVtt;
  let playlist = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="ita",NAME="Italian"';
  const context = {
    cheerio,
    axios: {
      get: async (url) => {
        calls.push(url);
        if (url === page) return {data: `<script src="${chunkPath}"></script>`};
        if (url === "https://embed.vidsrc.pk" + chunkPath) return {data: script};
        if (url.startsWith(manifest)) return {data: playlist};
        if (url === riftSubtitle) return {data: captions};
        throw Error("Unexpected request " + url);
      },
      post: async (url, body, config) => {
        assert.equal(url, page);
        assert.deepEqual(JSON.parse(body), ["1399", 0, 2, "", "auto"]);
        assert.equal(config.headers["Next-Action"], action);
        return {data: `0:{"flight":true}\n1:{"success":true,"data":{"link":"${manifest}${++resolutions}"}}\n`};
      },
    },
  };
  const result = await withItalianPlayback([original], input, context, signal);
  assert.deepEqual(result.map(item => item.server), ["Original", "VidSrc.pk"]);
  assert.equal(result[1].link, manifest + "2");
  assert(!calls.includes(manifest + "2"));
  assert.equal(result[0].subtitles[1].uri, riftSubtitle);
  assert.equal(result[1].subtitles[0].language, "it");
  assert.equal(original.subtitles.length, 1);

  playlist = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="eng",NAME="English"';
  captions = "WEBVTT";
  const withoutItalian = await withItalianPlayback([original], input, context, signal);
  assert.deepEqual(withoutItalian, [original]);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.deepEqual(await withItalianPlayback([original], input, context, cancelled.signal), [original]);
  assert.equal(calls.filter(url => url === page).length, 1);
  assert.deepEqual(mappedItalianEpisode([
    {provider: "tmdb_show", id: "1399", seasonNumber: 0, episodeNumbers: [2]},
  ]), {tmdbId: "1399", episode: {season: 0, episode: 2}});
  assert.equal(mappedItalianEpisode([
    {provider: "tmdb_show", id: "1399", seasonNumber: 0, episodeNumbers: [2, 3]},
  ]), undefined);
  console.log("Italian playback: OK");
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
