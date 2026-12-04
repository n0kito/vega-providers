const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const test = require("node:test");
const {getArtwork} = require("../dist/animeunity/meta");
const {getArtwork: getStreamCenterArtwork} = require("../dist/streamcenter/meta");
const {getPosts, getSearchPosts} = require("../dist/animeunity/posts");
const {getPosts: getStreamCenterPosts} = require("../dist/streamcenter/posts");
const {encodeFilterRoute} = require("../dist/streamcenter/routing");
const {loadAnimeCatalogWork} = require("../dist/animeunity/downloadedCatalog");
const {catalogEpisodeMapping, resolveCatalogMapping} = require("../dist/animeunity/catalogMetadata");
const {resolveAniBridgeEpisodeMappings} = require("../dist/animeunity/mappings");
const manifest = require("../catalogs/animeunity/index-manifest.json");
const {format, schemaVersion, revision, snapshot} = manifest;
const fullOnlyManifest = {format, schemaVersion, revision, snapshot};
const releaseBase = "https://github.com/n0kito/vega-providers/releases/download/";
const legacyUrl = releaseBase + "streamingunity-catalog-6588afa3889539a4bb5f/anime-catalog.json.zst";
const neutralUrl = releaseBase + "catalogs-6588afa3889539a4bb5f/anime-catalog.json.zst";
const hash = data => createHash("sha256").update(data).digest("hex");
const poster = "https://image.tmdb.org/t/p/original/poster.jpg";
const logo = "https://image.tmdb.org/t/p/original/logo.png";
const url = "https://animeunity.cv/anime/456-title";

function compressedFixture(posterUrl = poster, snapshotUrl = legacyUrl) {
  const table = (columns, rows) => ({columns: columns.split(","), rows});
  const tables = {
    provider_titles: table("work_id,provider,source_id,path,audio,availability,episode_resolution", [
      ["work-1","animeunity","456","/anime/456-title",["ita"],"present","snapshot"],
      ["work-2","animeunity","457","/anime/457-title",["ita"],"present","snapshot"],
      ["work-3","animeunity","457","/anime/457-title",["jpn"],"present","snapshot"],
    ]),
    artwork: table("work_id,role,url,source,language", [
      ["work-1","poster",posterUrl,"tmdb","it"],["work-1","logo",logo,"tmdb","it"],
      ["work-1","background_neutral","https://cdn.test/background.jpg","tvdb","xx"],
    ]),
    work_ids: table("work_id,service,external_id,association", [
      ["work-1","tmdb_show","123","reviewed"],["work-1","tmdb_show","999","historical"],
      ["work-1","tvdb_show","234","enriched"],
      ["work-1","anilist","21","direct"],["work-1","anilist","990","historical"],
      ["work-1","mal","22","direct"],["work-1","mal","23","direct"],
    ]),
    mapping_targets: table("work_id,service,external_id,scope,ranges", [
      ["work-1","tmdb_show","123","s1",{"1-5":"1-5"}],
      ["work-1","tvdb_show","234","s1",{"1-5":"1-5"}],
    ]),
    episode_mappings: table("work_id,service,external_id,scope,season,coordinates", [
      ["work-1","tvdb_show","234","s1",1,[[1,5,1]]],
      ["work-1","anilist","789",null,null,[[1,[2,3]]]],
    ]),
    overrides: table("kind,key,rule", [
      ["reviewedExternalMappings","work-1",{tmdb:[{id:123,type:"series",season:1,episodes:[[1,5,6]]}],tvdb:[]}],
    ]),
  };
  const raw = Buffer.from(JSON.stringify({format, schemaVersion:1, origins:{"animeunity:site":"https://animeunity.cv"},
    counts:Object.fromEntries(Object.entries(tables).map(([name,value])=>[name,value.rows.length])), tables}));
  const archive = execFileSync("zstd", ["-q","-c"], {input:raw});
  return {archive, spec:{...fullOnlyManifest,revision:hash(raw),
    snapshot:{...manifest.snapshot,url:snapshotUrl,bytes:archive.length,sha256:hash(archive),uncompressedBytes:raw.length}}};
}

function context(spec, archive, saved = new Map(), corrupt = false) {
  const requests = [];
  return {requests, providerContext:{
    kvStore:{get:async k=>saved.get(k),set:async(k,v)=>saved.set(k,v),delete:async k=>saved.delete(k)},
    axios:{get:async u=>{
      requests.push(u);
      if (u.endsWith("/index-manifest.json")) return {data:spec};
      if (u === spec.snapshot.url) return {data:corrupt ? Buffer.alloc(archive.length) : archive};
      throw new Error("Unexpected request: " + u);
    }},
  }};
}

test("snapshot serves AnimeUnity and StreamCenter, persists and respects reviewed mappings", async () => {
  const {spec, archive} = compressedFixture();
  const saved = new Map();
  const first = context(spec, archive, saved);
  const ctx = first.providerContext;
  const [a, b] = await Promise.all([
    getArtwork({link:url,fields:["poster","logo"],providerContext:ctx}),
    getStreamCenterArtwork({link:url,fields:["poster"],providerContext:ctx}),
  ]);
  assert.deepEqual(a,{poster,logo,resolved:true});
  assert.deepEqual(b,{poster,resolved:true});
  assert.equal(first.requests.length,2);
  assert.equal(await loadAnimeCatalogWork(ctx,457),undefined);
  const second = context(spec,archive,saved);
  const work = await loadAnimeCatalogWork(second.providerContext,456);
  assert.ok(work);
  assert.equal(second.requests.length,0);
  const resolution = await resolveCatalogMapping(work,false,()=>assert.fail("live mapping lookup"));
  assert.deepEqual(resolution.ids.tmdbShowIds,[123]);
  assert.deepEqual(resolution.ids.tvdbShowIds,[]);
  const episode = catalogEpisodeMapping(work,1,resolveAniBridgeEpisodeMappings(resolution,1));
  assert.equal(episode.seasonNumber,1);
  assert.deepEqual(episode.mappings.map(m=>[m.provider,m.episodeNumbers]),[["anilist",[2,3]],["tmdb_show",[6]]]);
  assert.ok(!(await getArtwork({link:url,fields:["background"],providerContext:ctx})).background);
  const corrupt = context(spec,archive,new Map(),true);
  assert.equal(await loadAnimeCatalogWork(corrupt.providerContext,456),undefined);
});

const actual = process.env.VEGA_ANIME_CATALOG_TEST_FILE;

test("literal artwork URLs and the general URL parser retain the existing HTTPS validation", async () => {
  const cases = [
    ["https://image.tmdb.org/t/p/original/poster.jpg", true],
    ["https://artworks.thetvdb.com/banners/posters/cover.jpg", true],
    ["https://image.tmdb.org/t/p/original/poster.jpg?width=300", true],
    ["https://cdn.test/background.jpg", true],
    ["https://image.tmdb.org@cdn.test/poster.jpg", false],
    ["https://user:pass@artworks.thetvdb.com/cover.jpg", false],
    ["http://image.tmdb.org/t/p/original/poster.jpg", false],
    ["https://", false],
  ];
  for (const [imageUrl, accepted] of cases) {
    const {spec, archive} = compressedFixture(imageUrl);
    const work = await loadAnimeCatalogWork(context(spec, archive).providerContext, 456);
    assert.ok(work);
    assert.equal(work.artwork.poster?.url, accepted ? imageUrl : undefined);
  }
});

test("Home and search return the selected poster on the card and preserve unresolved cards", async () => {
  const {spec, archive} = compressedFixture();
  const {providerContext, requests} = context(spec, archive);
  const livePoster = "https://img.animeunity.cx/live.jpg";
  const rows = [456, 457].map(id => ({
    id, slug: `anime-${id}`, title: `Anime ${id}`,
    images: {poster: livePoster}, variants: [{language: "jpn"}, {language: "ita"}],
  }));
  providerContext.getBaseUrl = async () => "https://animeunity.cv";
  const originalGet = providerContext.axios.get;
  providerContext.axios.get = url => url.startsWith("https://animeunity.cv/api/archive?")
    ? Promise.resolve({data: {data: rows}}) : originalGet(url);
  const args = {filter: encodeFilterRoute("animeunity", "archive"), page: 1, providerValue: "streamcenter", providerContext};
  const selectedPoster = poster.replace("/original/", "/w300/");
  for (const posts of await Promise.all([
    getPosts({...args, filter: "archive", providerValue: "animeunity"}),
    getSearchPosts({...args, searchQuery: "Anime", providerValue: "animeunity"}),
    getStreamCenterPosts(args),
  ])) {
    assert.equal(posts.length, 2);
    assert.equal(posts[0].image, selectedPoster);
    assert.equal(posts[0].posterResolved, true);
    assert.deepEqual(posts[0].artworkHints, {anilistId: 21, malId: undefined, isMovie: false});
    assert.deepEqual(posts[0].variants.map(variant => variant.image), [selectedPoster, selectedPoster]);
    assert.equal(posts[1].image, livePoster);
    assert.equal(posts[1].posterResolved, undefined);
  }
  assert.equal(requests.length, 2);
  assert.match(requests[0], /\/index-manifest\.json$/);
  assert.equal(requests[1], spec.snapshot.url);
});

test("real release asset is compatible with the runtime index", {skip:!actual}, async () => {
  const archive = fs.readFileSync(actual);
  const {providerContext,requests} = context(fullOnlyManifest,archive);
  const work = await loadAnimeCatalogWork(providerContext,5667);
  assert.ok(work?.artwork.poster);
  assert.ok(work.targets.length > 0);
  assert.equal(requests.length,2);
  for (const id of [6342, 6343, 7808, 7828]) {
    assert.ok(await loadAnimeCatalogWork(providerContext,id), `AnimeUnity ${id} must have one catalog work`);
  }
  const special = await loadAnimeCatalogWork(providerContext,7655);
  assert.equal(special?.reviewed.tvdb[0].id,483427);
});

function imageFixture(posterUrl = poster, snapshotUrl = legacyUrl) {
  const {spec, archive} = compressedFixture(posterUrl, snapshotUrl);
  const raw = Buffer.from(JSON.stringify({
    format:"vega-animeunity-images-v1",revision:spec.revision,titles:{"456":{
      ids:[["anilist","21","direct"],["mal","22","direct"],["mal","23","direct"]],
      artwork:{poster:{url:posterUrl,source:"tmdb"},logo:{url:logo,source:"tmdb"},
        background_neutral:{url:"https://cdn.test/background.jpg",source:"tvdb"}},
      reviewed:{tmdb:1,tvdb:0},
    }},
  }));
  const image = execFileSync("zstd",["-q","-c"],{input:raw});
  const imageUrl = spec.snapshot.url.replace("anime-catalog.json.zst","anime-images.json.zst");
  const release = {...spec,images:{url:imageUrl,compression:"zstd",bytes:image.length,sha256:hash(image),
    uncompressedBytes:raw.length,uncompressedSha256:hash(raw)}};

  function makeContext(saved, {imageData = image, beforeFull, offline = false} = {}) {
    const entry = context(release,archive,saved);
    const baseGet = entry.providerContext.axios.get;
    entry.providerContext.getBaseUrl = async () => "https://animeunity.cv";
    entry.providerContext.axios.get = async url => {
      if (url.startsWith("https://animeunity.cv/api/archive?")) return {data:{data:[{
        id:456,slug:"title",title:"Anime",images:{poster:"https://img.animeunity.cx/live.jpg"},
      }]}};
      if (offline) {
        entry.requests.push(url);
        throw new Error("Offline");
      }
      if (url === imageUrl) {
        entry.requests.push(url);
        return {data:imageData};
      }
      if (url === spec.snapshot.url && beforeFull) await beforeFull();
      return baseGet(url);
    };
    return entry;
  }
  return {spec, archive, image, imageUrl, makeContext};
}

test("the neutral release serves both anime assets", async () => {
  const {makeContext,imageUrl} = imageFixture(poster,neutralUrl);
  const {providerContext,requests} = makeContext(new Map());
  const artwork = await getArtwork({link:url,fields:["poster"],providerContext});
  assert.equal(artwork.poster,poster);
  assert.ok(await loadAnimeCatalogWork(providerContext,456));
  assert.deepEqual(requests.slice(1),[imageUrl,neutralUrl]);
});

test("AnimeUnity and StreamCenter Home show indexed artwork before the shared full download finishes", {timeout: 5000}, async () => {
  const {spec, archive, imageUrl, makeContext} = imageFixture();
  const saved = new Map();
  let releaseFull;
  let startFull;
  const fullGate = new Promise(resolve => {releaseFull = resolve;});
  const fullStarted = new Promise(resolve => {startFull = resolve;});
  const first = makeContext(saved,{beforeFull:()=>{startFull();return fullGate;}});
  const args = {page:1,providerContext:first.providerContext};
  const expectedPoster = poster.replace("/original/","/w300/");
  const expected = await loadAnimeCatalogWork(context(spec,archive).providerContext,456);
  try {
    const [anime, center] = await Promise.all([
      getPosts({...args,filter:"archive",providerValue:"animeunity"}),
      getStreamCenterPosts({...args,filter:encodeFilterRoute("animeunity","archive"),providerValue:"streamcenter"}),
    ]);
    for (const posts of [anime,center]) {
      assert.equal(posts[0].image,expectedPoster);
      assert.equal(posts[0].posterResolved,true);
      assert.equal(posts[0].artworkHints.anilistId,21);
    }
    await fullStarted;
    assert.equal(first.requests.length,2);
    assert.equal(first.requests[1],imageUrl);
    const artwork = await getArtwork({link:url,fields:["poster","logo"],providerContext:first.providerContext});
    assert.deepEqual(artwork,{poster,logo,resolved:true});

    const pending = Promise.all([456,456,457].map(id=>loadAnimeCatalogWork(first.providerContext,id)));
    releaseFull();
    assert.deepEqual(await pending,[expected,expected,undefined]);
    assert.deepEqual(first.requests.slice(1),[imageUrl,spec.snapshot.url]);
  } finally {
    releaseFull();
  }

  const offline = makeContext(saved,{offline:true});
  assert.deepEqual(await loadAnimeCatalogWork(offline.providerContext,456),expected);
  assert.deepEqual(await getArtwork({link:url,fields:["poster","logo"],providerContext:offline.providerContext}),
    {poster,logo,resolved:true});
  assert.equal(offline.requests.length,0);
});

test("corrupt image index falls back to the full catalog", async () => {
  const {spec, image, imageUrl, makeContext} = imageFixture();
  const fallback = makeContext(new Map(),{imageData:Buffer.alloc(image.length)});
  const posts = await getPosts({filter:"archive",page:1,providerValue:"animeunity",providerContext:fallback.providerContext});
  assert.equal(posts[0].image,poster.replace("/original/","/w300/"));
  assert.equal(posts[0].posterResolved,true);
  assert.deepEqual(fallback.requests.slice(1),[imageUrl,spec.snapshot.url]);
});

test("a failed full download leaves the verified index usable", async () => {
  const {makeContext} = imageFixture();
  const saved = new Map();
  const first = makeContext(saved,{beforeFull:()=>{throw new Error("Full catalog unavailable");}});
  assert.equal(await loadAnimeCatalogWork(first.providerContext,456),undefined);
  const offline = makeContext(saved,{offline:true});
  assert.deepEqual(await getArtwork({link:url,fields:["poster","logo"],providerContext:offline.providerContext}),
    {poster,logo,resolved:true});
});

test("a new image index does not replace artwork from an older full catalog mid-update", {timeout: 5000}, async () => {
  const {spec, archive} = compressedFixture();
  const saved = new Map();
  const installed = context(spec,archive,saved);
  assert.ok(await loadAnimeCatalogWork(installed.providerContext,456));
  const activeKey = "animeunity:unified-catalog-v1:active";
  saved.set(activeKey,{...saved.get(activeKey),checkedAt:0});

  const newPoster = poster.replace("poster.jpg","updated.jpg");
  const updated = imageFixture(newPoster);
  let releaseFull;
  let startFull;
  let activateFull;
  const fullGate = new Promise(resolve => {releaseFull = resolve;});
  const fullStarted = new Promise(resolve => {startFull = resolve;});
  const fullActivated = new Promise(resolve => {activateFull = resolve;});
  const {providerContext} = updated.makeContext(saved,{beforeFull:()=>{startFull();return fullGate;}});
  const set = providerContext.kvStore.set;
  providerContext.kvStore.set = async (key,value)=>{
    await set(key,value);
    if (key === activeKey) setImmediate(activateFull);
  };
  const request = {link:url,fields:["poster"],providerContext};
  try {
    assert.equal((await getArtwork(request)).poster,poster);
    await fullStarted;
    assert.equal((await getArtwork(request)).poster,poster);
    releaseFull();
    await fullActivated;
    assert.equal((await getArtwork(request)).poster,newPoster);
  } finally {
    releaseFull();
  }
});
