const assert = require("node:assert/strict");
const cheerio = require("cheerio");
const {getPosts, getSearchPosts} = require("../dist/altadefinizionez/posts.js");
const {getMeta, getArtwork, getEpisodeThumbnail} = require("../dist/altadefinizionez/meta.js");

const base = "https://altadefinizionex.stream";
const page = `${base}/serie-tv/42-example-streaming.html`;
const savedLink = "https://altadefinizionex.fit/titles/42-example.html";
const poster = "https://img.altadefinizionex.stream/t/p/w500/poster.jpg";
const backdrop = "https://img.altadefinizionex.stream/t/p/w1280/backdrop.jpg";
const tile = "https://img.altadefinizionex.stream/t/p/w780/tile.jpg";
const item = {
  id: 42, kind: "series", title: "Example", slug: "example", year: 2026,
  plot: "Plot from the site.", imdbId: "tt12345678", tmdbId: 12, tvdbId: 34,
  wikidataId: "Q567", posterUrl: poster, backdropUrl: backdrop, tileUrl: tile,
  logoUrl: "https://img.altadefinizionex.stream/t/p/w500/logo.png",
  trailerKey: "ABCDEFGHIJK", cast: "Actor (Other, Jr.), Second Actor",
  genres: ["Azione", "Crime"], certification: "VM14", durationMin: 45,
};
const related = {...item, id: 43, kind: "movie", title: "Related", slug: "related"};
const props = {
  item,
  related: [{items: [related, related, item]}],
  seasons: [
    {number: 3, episodes: [{number: 2, title: "Second episode", plot: "Episode plot",
      still: "https://img.altadefinizionex.stream/t/p/w780/still.jpg"}]},
    {number: 0, name: "Specials", episodes: [{number: 1}]},
  ],
};
const flight = (value) => {
  const longText = "L’episodio 🎬\ncontinua.";
  const textRecord = `a:T${Buffer.byteLength(longText).toString(16)},${longText}`;
  const raw = `${textRecord}1:${JSON.stringify(["$", "div", null, {children: [
    ["$", "$L5", null, value],
  ]}])}\n`;
  const parts = [raw.slice(0, 80), raw.slice(80)];
  return parts.map(part => `<script>self.__next_f.push(${JSON.stringify([1, part])})</script>`).join("");
};
props.seasons[0].episodes[0].plot = "$a";
const html = `<h1>Wrong title</h1><meta property="og:image" content="${tile}">${flight(props)}`;
const signal = new AbortController().signal;
const calls = [];
const context = {
  axios: {
    async get(url) {
      calls.push(url);
      const request = new URL(url);
      if (request.pathname === "/api/v1/web/archive") {
        assert.equal(request.searchParams.get("limit"), "30");
        return {data: {ok: true, items: [item, item]}};
      }
      if (request.pathname === "/titles/42-example.html") {
        return {data: html, request: {responseURL: page}};
      }
      if (request.pathname === "/") {
        return {data: `<div id="trending"><div class="swiper-slide"><div class="movie-poster">
          <a href="/serie-tv/42-example-streaming.html"><img src="${tile}" alt="Example"></a>
          </div></div></div>${flight({items: [item]})}`};
      }
      throw new Error(`Unexpected request ${url}`);
    },
  },
  cheerio,
  getBaseUrl: async () => "https://altadefinizione.autos",
  commonHeaders: {},
};

function fallbackContext({complete = false, tmdbTrailer = false, tmdbRuntime = false, withKey = true,
  missingPlot = false, tmdbPlot} = {}) {
  const calls = [];
  const local = {
    ...item, imdbRating: "8.4", ...(complete ? {} : {logoUrl: "", durationMin: 0, trailerKey: ""}),
    ...(missingPlot ? {plot: ""} : {}),
  };
  const noPoster = {...related, posterUrl: "", tmdbId: 13};
  const still = props.seasons[0].episodes[0].still;
  const detail = flight({item: local, related: [{items: [noPoster]}], seasons: [{number: 3, episodes: [
    {number: 1, title: "Sito episodio 1", plot: "Sito trama", still},
    {number: 2, title: "Sito episodio 2"},
    {number: 3, plot: "Sito trama 3"},
  ]}]});
  const tvdbThumb = "https://artworks.thetvdb.com/banners/v4/episode/333/thumb.jpg";
  const tvdbBackdrop = "https://artworks.thetvdb.com/banners/v4/series/34/backgrounds/en.jpg";
  const providerContext = {
    ...context,
    kvStore: {get: async key => withKey && key === "tmdbApiKey" ? "test-api-key" : undefined},
    axios: {get: async (url, options) => {
      calls.push(url);
      const {hostname, pathname} = new URL(url);
      if (hostname === "altadefinizionex.stream") {
        if (pathname === "/api/v1/web/archive") return {data: {items: [local, noPoster]}};
        if (pathname === "/titles/42-example.html") return {data: detail};
        if (pathname === "/titles/43-related.html") return {data: flight({item: noPoster})};
        if (pathname === "/") return {data: `<div id="trending"><div class="swiper-slide"><div class="movie-poster">
          <a href="/titles/43-related.html" title="Related"></a></div></div></div>${flight({items: [noPoster]})}`};
      }
      if (hostname === "api.themoviedb.org") {
        if (pathname === "/3/tv/12") return {data: {id: 12, name: "TMDB title", original_language: "en",
          episode_run_time: tmdbRuntime ? [41] : []}};
        if (pathname === "/3/tv/12/translations") return {data: {translations: tmdbPlot ? [
          {iso_639_1: "it", iso_3166_1: "IT", data: {name: "TMDB title", overview: tmdbPlot}},
        ] : []}};
        if (pathname === "/3/movie/13") return {data: {id: 13, original_language: "en"}};
        if (pathname === "/3/tv/12/images") return {data: {logos: [
          {file_path: "/english-logo.png", iso_639_1: "en"},
          {file_path: "/italian-logo.png", iso_639_1: "it"},
        ]}};
        if (pathname === "/3/movie/13/images") return {data: {posters: [{file_path: "/related.jpg", iso_639_1: "it"}]}};
        if (pathname === "/3/tv/12/videos" && tmdbTrailer && options.params.language === "it-IT") {
          return {data: {results: [{site: "YouTube", type: "Trailer", key: "TMDBtest123"}]}};
        }
        if (pathname === "/3/tv/12/season/3") return {data: {episodes: [
          {episode_number: 1, name: "TMDB episode 1", overview: "TMDB plot 1", still_path: "/episode-1.jpg"},
          {episode_number: 2, name: "TMDB episode 2", overview: "TMDB plot 2", still_path: "/episode-2.jpg"},
        ]}};
      }
      if (hostname === "www.themoviedb.org" && pathname === "/tv/12/images/logos" &&
          new URL(url).searchParams.get("language") === "it-IT") {
        return {data: `The Movie Database<li class="card" data-image-id="logo"><div class="image_content">
          <a href="https://image.tmdb.org/t/p/original/web-logo.png"><img src="https://image.tmdb.org/t/p/w500/web-logo.png"></a>
          </div><input data-language="it"></li>`};
      }
      if (hostname === "www.thetvdb.com") {
        if (pathname === "/") return {data: `TheTVDB<a href="/series/example/edit">Edit</a>
          <div class="change_translation_text" data-language="ita" data-title="TVDB title"><p>TVDB plot</p></div>
          <div id="artwork-backgrounds"><a class="lightbox" rel="artwork_backgrounds" data-id="tvdb-bg" href="${tvdbBackdrop}"></a></div>`,
          request: {responseURL: "https://www.thetvdb.com/series/example"}};
        if (pathname === "/artwork/tvdb-bg") return {data: `TheTVDB<ul>
          <li class="list-group-item clearfix"><strong>Language</strong><span>English</span></li></ul>
          <img src="${tvdbBackdrop}">`};
        if (pathname === "/series/example/seasons/official/3") return {data: `TheTVDB
          <a href="/episodes/111">1</a><a href="/episodes/222">2</a><a href="/episodes/333">3</a>`};
        if (pathname === "/episodes/333") return {data: `TheTVDB
          <div class="change_translation_text" data-language="eng" data-title="TVDB episode 3"><p>TVDB plot 3</p></div>
          <img src="${tvdbThumb}">`};
      }
      if (hostname === "v3-cinemeta.strem.io") return {data: {meta: {
        runtime: "56 min", trailers: [{source: "CMETAtest12"}], name: "Do not replace the provider title",
      }}};
      throw new Error(`Unexpected request ${url}`);
    }},
  };
  return {calls, providerContext, tvdbThumb, tvdbBackdrop};
}

async function checkExternalFallbacks() {
  const {calls, providerContext, tvdbThumb} = fallbackContext();
  const args = {providerContext, link: savedLink, provider: "altadefinizionez"};
  const info = await getMeta(args);
  assert.equal(info.title, item.title);
  assert.equal(info.synopsis, item.plot);
  assert.equal(info.poster, "https://image.tmdb.org/t/p/w500/poster.jpg");
  assert.equal(info.background, "https://image.tmdb.org/t/p/w1280/backdrop.jpg");
  assert.equal(info.logo, "https://image.tmdb.org/t/p/original/italian-logo.png");
  assert.deepEqual(info.extra.artworkSources, {poster: "provider", background: "provider", logo: "tmdb"});
  assert.equal(info.runtime, "56 min");
  assert.deepEqual(info.trailers, ["https://www.youtube.com/watch?v=CMETAtest12"]);
  const [one, two, three] = info.linkList[0].directLinks;
  assert.equal(one.title, "Sito episodio 1");
  assert.equal(one.thumbnail, "https://image.tmdb.org/t/p/w780/still.jpg");
  assert.equal(two.title, "Sito episodio 2");
  assert.equal(two.synopsis, "TMDB plot 2");
  assert.match(two.thumbnail, /episode-2\.jpg$/);
  assert.equal(three.title, "TVDB episode 3");
  assert.equal(three.titleKey, undefined);
  assert.equal(three.synopsis, "Sito trama 3");
  assert.equal(three.thumbnail, tvdbThumb);

  const listArgs = {...args, providerValue: args.provider, signal, page: 1};
  const [archive, search, trending] = await Promise.all([
    getPosts({...listArgs, filter: "catalog/all"}),
    getSearchPosts({...listArgs, searchQuery: "Related"}),
    getPosts({...listArgs, filter: "trending"}),
  ]);
  for (const cards of [archive, search, trending, info.related]) {
    assert.equal(cards.find(card => card.title === "Related")?.image, "https://image.tmdb.org/t/p/original/related.jpg");
  }
  assert.equal(calls.filter(url => url.endsWith("/titles/43-related.html")).length, 1);

  const style = fallbackContext({complete: true});
  const styleArgs = {...args, providerContext: style.providerContext};
  const hero = await getMeta({...styleArgs, purpose: "hero"});
  assert.equal(hero.logo, "https://image.tmdb.org/t/p/w500/logo.png");
  assert.equal(hero.runtime, "45 min");
  assert(!style.calls.some(url => new URL(url).hostname !== "altadefinizionex.stream"));
  const repaired = await getArtwork({...styleArgs, fields: ["logo"], failedUrls: [hero.logo, info.logo]});
  assert.equal(repaired.logo, "https://image.tmdb.org/t/p/original/english-logo.png");
  const repairedBackground = await getArtwork({...styleArgs, fields: ["background"], failedUrls: [hero.background]});
  assert.equal(repairedBackground.background, style.tvdbBackdrop);
  const thumb = await getEpisodeThumbnail({...styleArgs, seasonNumber: 3, episodeNumber: 1, failedUrls: [one.thumbnail]});
  assert.match(thumb.thumbnail, /episode-1\.jpg$/);

  const tmdb = fallbackContext({tmdbTrailer: true, tmdbRuntime: true});
  const tmdbInfo = await getMeta({...args, providerContext: tmdb.providerContext, purpose: "hero"});
  assert.equal(tmdbInfo.runtime, "41m");
  assert.deepEqual(tmdbInfo.trailers, ["https://www.youtube.com/watch?v=TMDBtest123"]);
  assert(!tmdb.calls.some(url => url.includes("cinemeta")));

  const noKey = fallbackContext({withKey: false});
  const webInfo = await getMeta({...args, providerContext: noKey.providerContext, purpose: "hero"});
  assert.equal(webInfo.logo, "https://image.tmdb.org/t/p/original/web-logo.png");
  assert(!noKey.calls.some(url => url.includes("api.themoviedb.org")));

  const titleFromTmdb = fallbackContext({complete: true, missingPlot: true, tmdbPlot: "TMDB plot"});
  const titleFromTvdb = fallbackContext({complete: true, missingPlot: true});
  for (const [fixture, synopsis] of [[titleFromTmdb, "TMDB plot"], [titleFromTvdb, "TVDB plot"]]) {
    const enriched = await getMeta({...args, providerContext: fixture.providerContext, purpose: "hero"});
    assert.equal(enriched.title, item.title);
    assert.equal(enriched.synopsis, synopsis);
  }
}

(async () => {
  const args = {providerContext: context, providerValue: "altadefinizionez", signal, page: 2};
  const filtered = await getPosts({...args, filter: "catalog/all?type=series&genre=5&sorting=popserie"});
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].image, "https://image.tmdb.org/t/p/w500/poster.jpg");
  assert.equal(filtered[0].link, `${base}/titles/42-example.html`);
  const query = new URL(calls[0]).searchParams;
  assert.equal(query.get("offset"), "30");
  assert.equal(query.get("tipo"), "Serie TV");
  assert.equal(query.get("genere"), "Commedia");
  assert.equal(query.get("sort"), "Views");
  assert.equal((await getSearchPosts({...args, searchQuery: "Example & friends"})).length, 1);
  assert.equal(new URL(calls[1]).searchParams.get("q"), "Example & friends");
  const trending = await getPosts({...args, page: 1, filter: "trending"});
  assert.equal(trending[0].image, filtered[0].image);

  const meta = await getMeta({link: savedLink, provider: "altadefinizionez", providerContext: context});
  assert.equal(meta.title, item.title);
  assert.equal(meta.poster, filtered[0].image);
  assert.equal(meta.background, "https://image.tmdb.org/t/p/w1280/backdrop.jpg");
  assert.equal(meta.logo, "https://image.tmdb.org/t/p/w500/logo.png");
  assert.equal(meta.extra.altadefinizione.tile, "https://image.tmdb.org/t/p/w780/tile.jpg");
  assert.equal(meta.age, 14);
  assert.equal(meta.runtime, "45 min");
  assert.deepEqual(meta.cast, ["Actor (Other, Jr.)", "Second Actor"]);
  assert.deepEqual(meta.trailers, ["https://www.youtube.com/watch?v=ABCDEFGHIJK"]);
  assert.deepEqual(meta.extra.ids, {
    imdbShowIds: ["tt12345678"], tmdbShowIds: [12], tvdbShowIds: [34], wikidataIds: ["Q567"],
  });
  assert.deepEqual(meta.linkList.map(season => season.seasonNumber), [0, 3]);
  assert.equal(meta.episodesCount, 2);
  assert.equal(meta.related.length, 1);
  const episode = meta.linkList[1].directLinks[0];
  assert.equal(episode.title, "Second episode");
  assert.equal(episode.link, `${page}::3-2`);
  assert.equal(episode.synopsis, "L’episodio 🎬\ncontinua.");
  assert.equal(episode.thumbnail, "https://image.tmdb.org/t/p/w780/still.jpg");
  await checkExternalFallbacks();
  console.log("altadefinizionez metadata and external fallbacks: OK");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
