const assert = require("node:assert/strict");
const cheerio = require("cheerio");
const {getMeta} = require("../dist/streamingunity/meta.js");
const {getMeta: getStreamCenterMeta} = require("../dist/streamcenter/meta.js");

const base = "https://streamingunity.day";
const link = `${base}/it/titles/77-fixture`;
const tmdb = "https://api.themoviedb.org/3";
const cinemeta = "https://v3-cinemeta.strem.io/meta/movie/tt1234567.json";
const preview = {
  is_viewable: 1,
  video_id: 502,
  zoom_factor: 25,
  embed_url: "https://vixcloud.cc/embed/502?token=fixture&expires=4102444800&nogui=1",
};
const youtube = key => `https://www.youtube.com/watch?v=${key}`;
const nativeTrailers = [
  {youtube_id: "abcdefghijk"},
  {youtube_id: "bad"},
  {youtube_id: "https://youtu.be/abcdefghijk"},
  {youtube_id: "lmnopqrstuv"},
];

function setup(title = {}, {data = {}, apiTrailer = [], webTrailer, extra = {}} = {}) {
  const calls = [];
  const item = {
    id: 77, slug: "fixture", type: "movie", name: "Fixture", plot: "Trama provider",
    runtime: 95, score: 7, release_date: "2026-01-01", status: "released",
    imdb_id: "tt1234567", tmdb_id: 55, genres: [{name: "Drama"}],
    main_actors: [{name: "Actor"}], trailers: nativeTrailers, preview, ...title,
  };
  const providerContext = {
    cheerio,
    commonHeaders: {},
    kvStore: {get: async key => key === "tmdbApiKey" ? "fixture-key" : undefined},
    getBaseUrl: async () => base,
    axios: {get: async (url, options) => {
      calls.push([url, options?.params?.language]);
      if (url === link) {
        const props = JSON.stringify({props: {title: item}}).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        return {data: `<div id="app" data-page="${props}"></div>`};
      }
      if (url === `${tmdb}/movie/55/videos`) {
        return {data: {results: options.params.language === "it-IT" ? apiTrailer : []}};
      }
      if (webTrailer && url === "https://www.themoviedb.org/movie/55/videos?language=it-IT") {
        return {data: `The Movie Database <div class="video card">
          <a class="play_trailer" data-site="YouTube" data-id="${webTrailer}"></a>
          <h3 class="sub">Trailer</h3></div>`};
      }
      if (url === `${tmdb}/movie/55`) return {data: {id: 55, ...data}};
      if (url === `${tmdb}/movie/55/translations`) return {data: {translations: []}};
      if (url === cinemeta) return {data: {meta: extra}};
      throw new Error(`Unexpected request: ${url}`);
    }},
  };
  const hints = {
    titleId: "77", providerArtworkOnly: true, ids: {tvdb: null},
    artwork: {logo: "https://example.test/fixture.png"},
  };
  return {
    calls,
    providerContext,
    meta: (purpose = "full") => getMeta({link, purpose, providerContext, catalogHints: hints}),
  };
}

(async () => {
  const site = setup();
  const full = await site.meta();
  const hero = await site.meta("hero");
  assert.deepEqual(full.trailers, [youtube("abcdefghijk"), youtube("lmnopqrstuv")]);
  assert.equal(full.runtime, "1h 35m");
  assert.deepEqual(full.heroPreview, {
    host: "vixcloud", embedUrl: preview.embed_url, referer: link, videoId: 502,
    expiresAt: 4102444800000, zoomFactor: 25,
  });
  assert.deepEqual(hero.heroPreview, full.heroPreview);
  assert.deepEqual(hero.trailers, full.trailers);
  assert.equal(hero.linkList.length, 0);
  assert(!site.calls.some(([url]) => url.includes("/videos") || url === cinemeta));

  const viaStreamCenter = await getStreamCenterMeta({
    link, provider: "streamcenter", purpose: "hero", providerContext: site.providerContext,
  });
  assert.deepEqual(viaStreamCenter.heroPreview, full.heroPreview);
  assert.deepEqual(viaStreamCenter.trailers, full.trailers);
  assert.equal(viaStreamCenter.runtime, full.runtime);

  for (const unavailable of [null, {...preview, is_viewable: 0},
    {...preview, embed_url: "https://vixcloud.cc.example/embed/502"},
    {...preview, embed_url: "https://vixcloud.cc/embed/503"}]) {
    const value = await setup({preview: unavailable}).meta();
    assert.equal(value.heroPreview, undefined);
    assert.deepEqual(value.trailers, full.trailers);
  }

  const tmdbOnly = setup({trailers: [], runtime: null}, {
    data: {runtime: 110},
    apiTrailer: [
      {site: "YouTube", type: "Trailer", key: "TMDBtest123"},
      {site: "YouTube", type: "Clip", key: "NOTtrailer1"},
    ],
  });
  const tmdbInfo = await tmdbOnly.meta();
  assert.deepEqual(tmdbInfo.trailers, [youtube("TMDBtest123")]);
  assert.equal(tmdbInfo.runtime, "110m");
  assert(!tmdbOnly.calls.some(([url]) => url === cinemeta));
  assert(!tmdbOnly.calls.some(([url]) => /\/(images|episode_groups|watch)$/.test(url)));
  const tmdbWeb = setup({trailers: []}, {webTrailer: "TMDBtest456"});
  assert.deepEqual((await tmdbWeb.meta()).trailers, [youtube("TMDBtest456")]);
  assert(!tmdbWeb.calls.some(([url]) => url === cinemeta));

  const fromCinemeta = setup({trailers: [], runtime: 0}, {extra: {
    runtime: "56 min", name: "Do not use", logo: "https://example.test/cinemeta.png",
    trailers: [{source: "CMETAtest12"}, {source: "https://youtu.be/CMETAtest12"}],
  }});
  const results = await Promise.all([fromCinemeta.meta(), fromCinemeta.meta("hero")]);
  for (const info of results) {
    assert.equal(info.runtime, "56 min");
    assert.deepEqual(info.trailers, [youtube("CMETAtest12")]);
    assert.equal(info.title, "Fixture");
    assert.equal(info.logo, "https://example.test/fixture.png");
    assert.deepEqual(info.heroPreview, full.heroPreview);
  }
  assert.equal(fromCinemeta.calls.filter(([url]) => url === cinemeta).length, 1);
  const existing = setup({runtime: 90, trailers: []}, {extra: {
    runtime: "56 min", trailers: [{source: "CMETAtest12"}],
  }});
  assert.equal((await existing.meta()).runtime, "1h 30m");
  console.log("StreamingUnity title trailers, hero preview, runtime and StreamCenter forwarding: OK");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
