const assert = require("assert");
const cheerio = require("cheerio");
const fs = require("node:fs");
const path = require("node:path");

const { extractVixsrcData } = require("../dist/altadefinizionez/hosts/vixsrc.js");
const { extractMixdropData } = require("../dist/altadefinizionez/hosts/mixdrop.js");
const {
  extractDroploadData,
  extractDroploadCookies,
} = require("../dist/altadefinizionez/hosts/dropload.js");
const { extractSuperVideoData } = require("../dist/altadefinizionez/hosts/supervideo.js");
const { extractStreamHgData } = require("../dist/altadefinizionez/hosts/streamhg.js");
const {
  buildStreamHgRedirectUrl,
  extractDirectMediaCandidates,
} = require("../dist/altadefinizionez/utils/streamhg.js");

function executeLikeVega(name) {
  const code = fs.readFileSync(path.join(__dirname, "../dist/altadefinizionez", name + ".js"), "utf8");
  return new Function(
    "context",
    `const exports = context.exports;
     const __awaiter = context.__awaiter;
     const Object = context.Object;
     const console = context.console;
     const Promise = context.Promise;
     ${code}
     return exports;`,
  )({exports: {}, __awaiter: () => {}, Object, console, Promise});
}

const {getStream} = executeLikeVega("stream");

function createPackedHtml(payload) {
  return `eval(function(p,a,c,k,e,d){return p}('${payload}',36,0,'|'.split('|')))`;
}

async function checkCurrentSiteFallback() {
  const base = "https://altadefinizionex.stream";
  const cases = [
    {kind: "movie", input: "42-example.html", query: "/movie/tt12345678"},
    {kind: "series", input: "42-example.html::0-2", query: "/tv/tt12345678/0/2",
      fallback: "/tv/1234/0/2"},
  ];
  for (const {kind, input, query, fallback} of cases) {
    const calls = [];
    const props = {item: {id: 42, kind, imdbId: "tt12345678", tmdbId: 1234}};
    const flight = `1:${JSON.stringify(["$", "$L7", null, props])}\n`;
    const html = `<a href="https://imdb.com/title/tt99999999/">Related title</a>
      <script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`;
    const stream = await getStream({
      link: `https://altadefinizionex.fit/titles/${input}`,
      type: kind,
      signal: new AbortController().signal,
      providerContext: {
        axios: {
          async get(url) {
            calls.push(url);
            if (url === `${base}/titles/42-example.html`) return {data: html};
            if (url === `https://vixsrc.to${fallback || query}`) {
              return {data: "window.masterPlaylist = {url: 'https://cdn.vix.test/playlist/42.m3u8'}"};
            }
            return {data: ""};
          },
        },
        cheerio,
        commonHeaders: {},
        getBaseUrl: async () => base,
      },
    });
    assert.deepEqual(stream.map(item => item.server), ["VixSrc 1"]);
    assert(calls.includes(`https://vixsrc.to${query}`));
    if (fallback) assert(calls.includes(`https://vixsrc.to${fallback}`));
    assert(calls.every(url => !url.includes("tt99999999") && !url.includes("guardahd.stream") &&
      !url.includes("mostraguarda.stream")));
  }
}

async function checkVidxgo() {
  const base = "https://altadefinizionex.stream";
  const vidxgo = "https://v.vidxgo.co";
  const page = base + "/titles/42-example.html";
  const manifest = "https://cdn.vidxgo.test/playlist?signature=a%2Bb%2Fc";
  const vixsrc = "https://cdn.vix.test/playlist/42.m3u8";
  const userAgent = "fixture browser";
  const cases = [
    {kind: "movie", path: "/12345678", suffix: "", result: "ok"},
    {kind: "series", path: "/12345678/1/1?se=0", suffix: "/2/3", result: "ok"},
    {kind: "series", path: "/12345678/1/1?se=0", suffix: "/0/4", result: "blocked"},
    {kind: "movie", path: "/12345678", suffix: "", result: "expired"},
    {kind: "movie", path: "/12345678", suffix: "", result: "non-manifest"},
    {kind: "movie", path: "/12345678?content=trailer", suffix: "", result: "trailer"},
    {kind: "movie", path: "/12345678", suffix: "", result: "ok", legacy: true},
    {kind: "series", path: "/12345678/1/1?se=0", suffix: "/2/3", result: "ok", legacy: true},
  ];
  for (const {kind, path, suffix, result, legacy} of cases) {
    const calls = [];
    const flight = `1:${JSON.stringify(["$", "$L7", null, {item: {id: 42, kind, imdbId: "tt12345678"}}])}\n`;
    const html = `<div class="ratio">
      <iframe src="${vidxgo}/12345678?content=trailer"></iframe>
      <iframe src="https://v.vidxgo.co.invalid${path}"></iframe>
      <iframe src="${vidxgo}${path}"></iframe>
      </div>${legacy ? '<div data-imdb-id="tt12345678"></div>' :
        `<script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`}`;
    const signal = new AbortController().signal;
    const tokenUrl = vidxgo + "/t/12345678" + suffix;
    const fallback = kind === "movie" ? "movie/tt12345678" : "tv/tt12345678" + suffix;
    const streams = await getStream({
      link: kind === "movie" ? page : page + "::" + suffix.slice(1).replace("/", "-"),
      type: kind,
      signal,
      providerContext: {
        async getBaseUrl() { return base; },
        cheerio,
        commonHeaders: {"User-Agent": userAgent},
        axios: {
          async get(url, options) {
            calls.push(url);
            if (url === page) return {data: html};
            if (url === tokenUrl) {
              assert.equal(options.signal, signal);
              assert.equal(options.headers.Accept, "application/json");
              if (result === "blocked") throw Object.assign(new Error("Forbidden"), {response: {status: 403}});
              return {data: {url: manifest, expire: Date.now() + (result === "expired" ? -1000 : 60000)}};
            }
            if (url === manifest) {
              assert.equal(options.signal, signal);
              assert.equal(options.headers.Referer, vidxgo + "/");
              assert.equal(options.headers.Origin, vidxgo);
              assert.equal(options.headers["User-Agent"], userAgent);
              return {data: result === "non-manifest" ? "<html>Error</html>" :
                "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvariant.m3u8\n"};
            }
            if (!legacy && url === "https://vixsrc.to/" + fallback) {
              return {data: `window.masterPlaylist = {url: '${vixsrc}'}`};
            }
            return {data: ""};
          },
        },
      },
    });
    assert.deepEqual(calls.filter(url => url.startsWith(vidxgo + "/")), result === "trailer" ? [] : [tokenUrl]);
    assert.equal(calls.includes(manifest), ["ok", "non-manifest"].includes(result));
    const expectedServers = legacy ? [] : ["VixSrc 1"];
    if (result === "ok") expectedServers.unshift("VidXGo");
    assert.deepEqual(streams.map(item => item.server), expectedServers);
    if (result === "ok") {
      assert.equal(streams[0].link, manifest);
      assert.equal(streams[0].type, "m3u8");
      assert.equal(streams[0].headers.Origin, vidxgo);
    }
  }
}

async function run() {
  assert.equal(typeof executeLikeVega("posts").getPosts, "function");
  assert.equal(typeof executeLikeVega("meta").getMeta, "function");
  assert.ok(Array.isArray(executeLikeVega("catalog").catalog));

  // vixsrc
  const vixHtml = `
    <script>
      window.masterPlaylist = {
        url: '/playlist/abc123.m3u8',
        params: {
          'token': 'tok-1',
          'expires': '9999'
        }
      };
      window.canPlayFHD = true;
    </script>
  `;
  const vixParsed = extractVixsrcData(
    vixHtml,
    "https://vixsrc.to/embed/abc?asn=it-1"
  );
  assert.ok(vixParsed.streamUrl.includes("/playlist/abc123.m3u8"));
  assert.ok(vixParsed.streamUrl.includes("token=tok-1"));
  assert.ok(vixParsed.streamUrl.includes("expires=9999"));
  assert.ok(vixParsed.streamUrl.includes("asn=it-1"));
  assert.ok(vixParsed.streamUrl.includes("h=1"));

  const vixFallback = extractVixsrcData(
    "window.downloadUrl='https://cdn.vix.test/movie.mp4'",
    "https://vixsrc.to/embed/abc"
  );
  assert.strictEqual(vixFallback.streamUrl, "");
  assert.strictEqual(vixFallback.fallbackUrl, "https://cdn.vix.test/movie.mp4");

  // mixdrop
  const mixdropPayload = String.raw`MDCore.wurl="https://cdn.mix.test/video.m3u8"`;
  const mixdropHtml = createPackedHtml(mixdropPayload);
  const mixdropParsed = extractMixdropData(mixdropHtml, "https://mixdrop.co/e/abc");
  assert.strictEqual(mixdropParsed.streamUrl, "https://cdn.mix.test/video.m3u8");

  // dropload
  const droploadPayload = String.raw`file:"https://cdn.drop.test/video.m3u8",tracks:[{file:"https://cdn.drop.test/sub_eng.vtt",label:"English",kind:"captions"}]`;
  const droploadHtml = createPackedHtml(droploadPayload);
  const droploadParsed = extractDroploadData(droploadHtml, "https://dr0pstream.com");
  assert.strictEqual(droploadParsed.streamUrl, "https://cdn.drop.test/video.m3u8");
  assert.ok(Array.isArray(droploadParsed.subtitles));
  assert.strictEqual(droploadParsed.subtitles.length, 1);
  assert.strictEqual(droploadParsed.subtitles[0].language, "en");

  const cookies = extractDroploadCookies(
    `$.cookie('token','abc123');document.cookie='session=xyz789; path=/';`
  );
  assert.strictEqual(cookies.token, "abc123");
  assert.strictEqual(cookies.session, "xyz789");

  // supervideo
  const superPayload = String.raw`file:"https://cdn.super.test/video.m3u8",tracks:[{file:"https://cdn.super.test/sub_ita.vtt",label:"Italian",kind:"captions"}]',36,0,'|`;
  const superHtml = `eval(function(p,a,c,k,e,d){return p}('${superPayload}'.split('|')))`;
  const superParsed = extractSuperVideoData(superHtml, "https://supervideo.tv");
  assert.strictEqual(superParsed.streamUrl, "https://cdn.super.test/video.m3u8");
  assert.strictEqual(superParsed.subtitles.length, 1);
  assert.strictEqual(superParsed.subtitles[0].language, "it");

  // streamhg: redirect
  const redirect = buildStreamHgRedirectUrl("https://dhcplay.com/e/abc123");
  assert.strictEqual(redirect, "https://vibuxer.com/e/abc123");

  // streamhg: direct candidates
  const directCandidates = extractDirectMediaCandidates(
    `const u='https://cdn.streamhg.test/main.m3u8?token=1';`,
    "https://streamhg.com/e/abc123"
  );
  assert.ok(directCandidates.length > 0);
  assert.ok(directCandidates[0].includes("main.m3u8"));

  // streamhg: extraction from external script (mocked axios)
  const streamhgUrl = await extractStreamHgData({
    html: `<html><head><script src="/assets/player.js"></script></head></html>`,
    pageUrl: "https://streamhg.com/e/abc123",
    signal: new AbortController().signal,
    providerContext: {
      axios: {
        get: async (url) => {
          if (String(url).includes("player.js")) {
            return {
              data: `var source="https://cdn.streamhg.test/from-script.m3u8";`,
            };
          }
          return { data: "" };
        },
      },
      cheerio,
      commonHeaders: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    },
  });
  assert.ok(streamhgUrl.includes("from-script.m3u8"));
  await checkCurrentSiteFallback();
  await checkVidxgo();

  console.log("altadefinizionez fixtures: OK");
}

run().catch((error) => {
  console.error("altadefinizionez fixtures: FAILED");
  console.error(error);
  process.exit(1);
});
