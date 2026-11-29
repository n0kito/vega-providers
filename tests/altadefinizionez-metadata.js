const assert = require("node:assert/strict");
const cheerio = require("cheerio");
const {getPosts, getSearchPosts} = require("../dist/altadefinizionez/posts.js");
const {getMeta} = require("../dist/altadefinizionez/meta.js");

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
  console.log("altadefinizionez metadata: OK");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
