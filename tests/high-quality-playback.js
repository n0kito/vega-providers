const assert = require("node:assert/strict");
const {createCipheriv} = require("node:crypto");
const {withHttpPlayback} = require("../dist/utils/italianPlayback/highQuality");

const film = {tmdbId: 27205};
const episode = {tmdbId: 1399, episode: {season: 0, episode: 1}};
const signal = new AbortController().signal;
const original = {server: "Original", link: "https://cdn.test/original.m3u8", type: "m3u8"};
const mp4 = "https://cdn.test/film.mp4?signature=valid";
const hls = "https://cdn.test/1080/movie.m3u8";
const dead = "https://cdn.test/expired.m3u8";
const zee = "https://vidzee.test/film.m3u8";
const png = "https://vidzee.test/image.m3u8";
const key = Buffer.alloc(32, 5);
const iv = Buffer.alloc(12, 8);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const encrypted = Buffer.concat([iv, cipher.update(hls), cipher.final(), cipher.getAuthTag()]).toString("base64url");
const initKey = Buffer.alloc(16, 9);
const initIv = Buffer.alloc(16, 4);
const init = Buffer.from("0000001c6674797069736f3500000000", "hex");
const initCipher = createCipheriv("aes-128-cbc", initKey, initIv);
const encryptedInit = Buffer.concat([initCipher.update(init), initCipher.final()]);

async function run() {
  const calls = [];
  let initializationKey = initKey;
  const context = {
    axios: {
      get: async (url, options) => {
        calls.push(url);
        assert.equal(options.signal, signal);
        if (url.startsWith("https://stream.hls.lol/mbox?")) {
          return {data: {tracks: [{kind: "mp4", mode: "original", quality: "1080p", url: mp4}]}};
        }
        if (url.startsWith("https://pal.hls.lol/bandit/streams?")) {
          return {data: {servers: [{cached: true, streams: [{quality: "1080p", url: dead}]}]}};
        }
        if (url.startsWith("https://vidrock.net/api/")) {
          return {data: {
            Broken: {url: dead, type: "hls", language: "English"},
            Lyra: {url: encrypted, type: "hls", language: "English"},
          }};
        }
        if (url.startsWith("https://core.vidzee.wtf/streams/languages/")) {
          return {data: {languages: ["Hindi", "English"]}};
        }
        if (url.startsWith("https://core.vidzee.wtf/streams/")) {
          return {data: {url: url.endsWith("s=v6%3AEnglish&e=1") ? zee : png}};
        }
        if (url === "https://vidrock.net") {
          return {data: '<script type="module" src="/assets/index-fixture.js"></script>'};
        }
        if (url === "https://vidrock.net/assets/index-fixture.js") {
          return {data: `let key="${key.toString("hex")}";function k() { return crypto.subtle.importKey("raw", key, {name:"AES-GCM"}); }`};
        }
        if (url.endsWith("/it")) return {data: "WEBVTT\n\n00:01.000 --> 00:02.000\nCiao!"};
        if (url === dead) return {data: "<html>Expired</html>"};
        if (url === png) return {data: "#EXTM3U\n#EXTINF:5,\nimage.ts"};
        if (url === "https://vidzee.test/image.ts") {
          return {status: 206, data: Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")};
        }
        if (url === zee) {
          assert.equal(options.headers.Origin, "https://player.vidzee.wtf");
          return {data: "#EXTM3U\n#EXTINF:5,\nsegment.ts"};
        }
        if (url === hls) {
          assert.equal(options.headers.Origin, "https://vidrock.net");
          return {data: "#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=3840x1600,BANDWIDTH=8000000\n4k.m3u8"};
        }
        if (url === "https://cdn.test/1080/4k.m3u8") {
          return {data: `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${initIv.toString("hex")}\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\n#EXT-X-BYTERANGE:1024@256\nsegment.m4s`};
        }
        if (url === "https://cdn.test/1080/key.bin") {
          assert.equal(options.headers.Origin, "https://vidrock.net");
          return {status: 200, data: initializationKey};
        }
        if (url === "https://cdn.test/1080/init.mp4") {
          assert.equal(options.headers.Range, "bytes=0-31");
          return {status: 200, data: encryptedInit};
        }
        if (url === "https://vidzee.test/segment.ts") {
          assert.equal(options.headers.Range, "bytes=0-31");
          return {status: 206, data: Buffer.alloc(32, 0x47)};
        }
        throw Error("Unexpected request " + url);
      },
      head: async (url, options) => {
        assert.equal(url, mp4);
        assert.equal(options.headers.Referer, "https://vidora.ac/");
        return {headers: {"content-type": "video/mp4"}};
      },
    },
  };
  const actual = await withHttpPlayback([original], film, context, signal, true);
  assert.deepEqual(actual.map(item => [item.server, item.type, item.quality]), [
    ["Original", "m3u8", undefined],
    ["Vidora MP4", "mp4", "1080"],
    ["VidRock Lyra", "m3u8", "2160"],
    ["VidZee", "m3u8", undefined],
  ]);
  assert(actual.every(item => item.subtitles[0].language === "it"));
  assert.equal(original.subtitles, undefined);

  const withoutPrimary = await withHttpPlayback([], episode, context, signal, true);
  assert.equal(withoutPrimary.length, 3);
  assert(calls.includes("https://vidrock.net/api/tv/1399/0/1"));
  assert(calls.some(url => url.includes("type=tv&season=0&episode=1")));

  initializationKey = Buffer.alloc(16, 6);
  const wrongKey = await withHttpPlayback([], film, context, signal, true);
  assert(!wrongKey.some(item => item.server === "VidRock Lyra"));

  const count = calls.length;
  assert.deepEqual(await withHttpPlayback([original], {...episode, tmdbId: "invalid"}, context, signal, true), [original]);
  assert.deepEqual(await withHttpPlayback([original], film, context, AbortSignal.abort(), true), [original]);
  assert.equal(calls.length, count);
  console.log("High-quality playback: OK");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
