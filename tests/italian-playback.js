const assert = require("node:assert/strict");
const {createCipheriv} = require("node:crypto");
const cheerio = require("cheerio");
const {mappedItalianEpisode, withItalianPlayback} = require("../dist/utils/italianPlayback");
const {refreshVidSrcPkPlayback} = require("../dist/utils/italianPlayback/vidsrcPk");

const input = {tmdbId: 1399, episode: {season: 0, episode: 2}};
const page = "https://embed.vidsrc.pk/tv/1399/0/2";
const manifest = "https://embed.vidsrc.pk/__stream/hls2?p=resolved";
const chunkPath = "/_next/static/chunks/99-aabbccdd.js";
const action = "a".repeat(40);
const script = `e.d(t,{TR:function(){return r},mU:function(){return s}});var r=(0,a.$)("${"b".repeat(40)}"),s=(0,a.$)("${action}")`;
const riftSubtitle = "https://embed.vidrift.net/api/subtitles/tv/1399/0/2/it";
const rawSubtitle = "https://embed.vidsrc.pk/italian-forced";
const hlsSubtitle = "https://embed.vidsrc.pk/italian-subtitle";
const goodVtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nCiao!";
const variant = "https://embed.vidsrc.pk/test-variant.m3u8";
const segment = "https://embed.vidsrc.pk/test-segment.ts";
const keyUrl = "https://embed.vidsrc.pk/test-key";
const key = Buffer.alloc(16, 5);
const iv = Buffer.alloc(16);
iv[15] = 7;
const cipher = createCipheriv("aes-128-cbc", key, iv);
const ciphertext = Buffer.concat([cipher.update(Buffer.alloc(32, 0x47)), cipher.final()]);
const master = language => `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="${language}"\n#EXT-X-STREAM-INF:BANDWIDTH=100000\n${variant}`;
const original = {server: "Original", link: "https://media.test/master.m3u8", type: "m3u8",
  subtitles: [{title: "Existing", language: "en", type: "text/vtt", uri: "https://media.test/en.vtt"}]};
const signal = new AbortController().signal;

async function test() {
  const calls = [];
  const actionTimeouts = [];
  let resolutions = 0;
  let captions = goodVtt;
  let playlist = master("ita");
  let declaredItalian = false;
  let segmentStatus = 206;
  let deniedMasters = 0;
  let repeatUrl = false;
  let provider = "primary";
  let forcedUrl;
  const context = {
    cheerio,
    axios: {
      get: async (url, options) => {
        calls.push(url);
        if (url === page) return {data: `<script src="${chunkPath}"></script>`};
        if (url === "https://embed.vidsrc.pk" + chunkPath) return {data: script};
        if (url.startsWith(manifest)) {
          if (deniedMasters > 0) {
            deniedMasters--;
            throw Object.assign(Error("Expired master"), {response: {status: 403}});
          }
          return {data: playlist};
        }
        if (url === variant) return {data: `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="${keyUrl}"\n#EXTINF:5,\n${segment}`};
        if (url === segment) {
          assert.equal(options.headers.Range, "bytes=0-31");
          return {status: segmentStatus, data: ciphertext};
        }
        if (url === keyUrl) return {data: key};
        if (url === riftSubtitle) return {data: captions};
        if (url === rawSubtitle) return {data: goodVtt};
        if (url === hlsSubtitle) return {data: "#EXTM3U\n#EXTINF:5,\n/subtitle-segment"};
        throw Error("Unexpected request " + url);
      },
      post: async (url, body, config) => {
        assert.equal(url, page);
        assert.deepEqual(JSON.parse(body), ["1399", 0, 2, "", "auto"]);
        assert.equal(config.headers["Next-Action"], action);
        actionTimeouts.push(config.timeout);
        const link = forcedUrl || manifest + (repeatUrl ? "repeat" : ++resolutions);
        forcedUrl = undefined;
        const data = {link, provider, audioTracks: declaredItalian ? [{lang: "it"}] : []};
        return {data: `0:{"flight":true}\n1:${JSON.stringify({success: true, data})}\n`};
      },
    },
  };
  const result = await withItalianPlayback([original], input, context, signal);
  assert.deepEqual(result.map(item => item.server), ["Original", "VidSrc.pk"]);
  assert.equal(result[1].link, manifest + "2");
  assert.deepEqual(actionTimeouts, [6000, 7000]);
  assert(!calls.includes(manifest + "2"));
  assert(calls.includes(variant) && calls.includes(segment) && calls.includes(keyUrl));
  assert.equal(result[0].subtitles[1].uri, riftSubtitle);
  assert.equal(result[1].subtitles[0].language, "it");
  assert.equal(original.subtitles.length, 1);

  playlist = master("eng");
  captions = "WEBVTT";
  const withoutItalian = await withItalianPlayback([original], input, context, signal);
  assert.deepEqual(withoutItalian, [original]);
  declaredItalian = true;
  segmentStatus = 403;
  assert.deepEqual(await withItalianPlayback([original], input, context, signal), [original]);
  segmentStatus = 206;
  const declared = await withItalianPlayback([original], input, context, signal);
  assert.equal(declared[1].link, manifest + "6");
  assert(!calls.includes(manifest + "6"));
  deniedMasters = 1;
  const recovered = await withItalianPlayback([original], input, context, signal);
  assert.equal(recovered[1].link, manifest + "9");
  assert(calls.includes(manifest + "7") && calls.includes(manifest + "8"));
  assert(!calls.includes(manifest + "9"));
  deniedMasters = 2;
  assert.deepEqual(await withItalianPlayback([original], input, context, signal), [original]);
  assert.equal(resolutions, 11);
  repeatUrl = true;
  assert.deepEqual(await withItalianPlayback([original], input, context, signal), [original]);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.deepEqual(await withItalianPlayback([original], input, context, cancelled.signal), [original]);
  assert.equal(calls.filter(url => url === page).length, 2);

  repeatUrl = false;
  forcedUrl = recovered[1].link;
  const getsBeforeRefresh = calls.length;
  const refreshOptions = {stream: recovered[1], previousUrl: manifest + "10", providerContext: context, signal};
  const refreshed = await refreshVidSrcPkPlayback(refreshOptions);
  assert.equal(refreshed.link, manifest + "12");
  assert.equal(calls.length, getsBeforeRefresh);
  provider = "other";
  assert.equal(await refreshVidSrcPkPlayback(refreshOptions), undefined);
  assert.equal(await refreshVidSrcPkPlayback({...refreshOptions, signal: cancelled.signal}), undefined);
  provider = "primary";
  playlist = master("ita") +
    '\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="forced-ita",NAME="Italian [Forced]",URI="/italian-forced"' +
    '\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="it",NAME="Italian",URI="/italian-subtitle"';
  const withRawSubtitle = await withItalianPlayback([original], input, context, signal);
  assert.deepEqual(withRawSubtitle[1].vidsrcPk.standaloneSubtitleNames, ["Italian [Forced]"]);
  assert.deepEqual(withRawSubtitle[1].subtitles, [{
    title: "Italian [Forced]", language: "forced-ita", uri: rawSubtitle,
    type: "text/vtt", inlineVtt: goodVtt,
  }]);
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
