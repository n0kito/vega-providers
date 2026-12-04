const assert = require("assert");
const { parseAniZipArtwork } = require("../dist/animeunity/artwork.js");
const { parseCinemetaMetadata } = require("../dist/animeunity/cinemeta.js");
const { buildMetaFromInfo } = require("../dist/animeunity/parsers/meta.js");
const { getTrailer } = require("../dist/animeunity/meta.js");
const {
  normalizeAnimeTrailerUrl,
  resolveAnimeUnityTrailer,
} = require("../dist/animeunity/trailers.js");

assert.deepStrictEqual(
  parseAniZipArtwork({
    mappings: { imdb_id: "TT1234567" },
    images: [
      { coverType: "Poster", url: "https://img.test/poster.jpg" },
      { coverType: "Fanart", url: "https://img.test/background.jpg" },
      { coverType: "Clearlogo", url: "https://img.test/logo.png" },
      { coverType: "Logo", url: "http://unsafe.test/logo.png" },
    ],
  }),
  {
    imdbId: "tt1234567",
    logo: "https://img.test/logo.png",
    poster: "https://img.test/poster.jpg",
    background: "https://img.test/background.jpg",
  }
);

const providerImages = buildMetaFromInfo(
  {
    title: "Only a poster",
    cover: "https://img.test/poster-only.jpg",
    episodes_count: 1,
  },
  "https://anime.test",
  1,
  null
);
assert.strictEqual(providerImages.poster, "https://img.test/poster-only.jpg");
assert.strictEqual(
  providerImages.background,
  "",
  "a portrait cover must not masquerade as a provider background"
);

assert.deepStrictEqual(
  parseCinemetaMetadata({
    meta: {
      name: "  Naruto  ",
      logo: "https://img.test/logo.png",
      poster: "https://img.test/poster.jpg",
      background: "javascript:alert(1)",
    },
  }),
  {
    title: "Naruto",
    logo: "https://img.test/logo.png",
    poster: "https://img.test/poster.jpg",
    background: undefined,
  }
);

assert.strictEqual(
  normalizeAnimeTrailerUrl({ site: "youtube", id: "abc123" }),
  "https://www.youtube.com/watch?v=abc123"
);
assert.strictEqual(
  normalizeAnimeTrailerUrl({ embed_url: "https://www.youtube.com/embed/xyz789?x=1" }),
  "https://www.youtube.com/watch?v=xyz789"
);

const fallbackAxios = {
  post: async () => {
    throw new Error("AniList unavailable");
  },
  get: async () => ({
    data: { data: { trailer: { youtube_id: "jikan123" } } },
  }),
};

(async () => {
  const trailer = await resolveAnimeUnityTrailer({
    axios: fallbackAxios,
    anilistId: 999001,
    malId: 999002,
  });
  assert.strictEqual(trailer, "https://www.youtube.com/watch?v=jikan123");
  const calls = [];
  const providerContext = {
    axios: {
      get: async url => {
        calls.push(url);
        return {data: {meta: {
          trailers: [{type: "Clip", source: "CLIP0000001"}],
          trailerStreams: [{ytId: "OnePiece_X1"}],
        }}};
      },
      post: async () => assert.fail("Cinemeta trailer must take priority"),
    },
  };
  const info = {imdbId: "tt0388629", type: "series", extra: {ids: {anilistId: 21, malId: 21}}};
  const urls = await Promise.all([getTrailer({info, providerContext}), getTrailer({info, providerContext})]);
  assert.deepStrictEqual(urls, Array(2).fill("https://www.youtube.com/watch?v=OnePiece_X1"));
  assert.deepStrictEqual(calls, ["https://v3-cinemeta.strem.io/meta/series/tt0388629.json"]);

  const fallbackCalls = [];
  const fallback = {axios: {
    get: async url => {
      fallbackCalls.push(url);
      if (url.includes("v3-cinemeta")) throw new Error("Cinemeta unavailable");
      return {data: {data: {trailer: {youtube_id: "jikan456"}}}};
    },
    post: async url => {
      fallbackCalls.push(url);
      return {data: {data: {Media: {trailer: null}}}};
    },
  }};
  const movie = {...info, type: "movie", extra: {ids: {anilistId: 999003, malId: 999004}}};
  assert.strictEqual(await getTrailer({info: movie, providerContext: fallback}),
    "https://www.youtube.com/watch?v=jikan456");
  assert.deepStrictEqual(fallbackCalls, [
    "https://v3-cinemeta.strem.io/meta/movie/tt0388629.json",
    "https://graphql.anilist.co", "https://api.jikan.moe/v4/anime/999004/full",
  ]);
  console.log("animeunity artwork trailers: OK");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
