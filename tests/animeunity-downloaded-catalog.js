const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const test = require("node:test");
const {getArtwork} = require("../dist/animeunity/meta");
const {getArtwork: getStreamCenterArtwork} = require("../dist/streamcenter/meta");
const {loadAnimeCatalogWork} = require("../dist/animeunity/downloadedCatalog");
const {catalogEpisodeMapping, resolveCatalogMapping} = require("../dist/animeunity/catalogMetadata");
const {resolveAniBridgeEpisodeMappings} = require("../dist/animeunity/mappings");
const manifest = require("../catalogs/animeunity/index-manifest.json");
const hash = data => createHash("sha256").update(data).digest("hex");
const format = manifest.format;
const poster = "https://image.tmdb.org/t/p/original/poster.jpg";
const logo = "https://image.tmdb.org/t/p/original/logo.png";
const url = "https://animeunity.cv/anime/456-title";

function compressedFixture() {
  const table = (columns, rows) => ({columns: columns.split(","), rows});
  const tables = {
    provider_titles: table("work_id,provider,source_id,path,audio,availability,episode_resolution", [
      ["work-1","animeunity","456","/anime/456-title",["ita"],"present","snapshot"],
      ["work-2","animeunity","457","/anime/457-title",["ita"],"present","snapshot"],
      ["work-3","animeunity","457","/anime/457-title",["jpn"],"present","snapshot"],
    ]),
    artwork: table("work_id,role,url,source,language", [
      ["work-1","poster",poster,"tmdb","it"],["work-1","logo",logo,"tmdb","it"],
      ["work-1","background_neutral","https://cdn.test/background.jpg","tvdb","xx"],
    ]),
    work_ids: table("work_id,service,external_id,association", [
      ["work-1","tmdb_show","123","reviewed"],["work-1","tmdb_show","999","historical"],
      ["work-1","tvdb_show","234","enriched"],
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
  return {archive, spec:{...manifest,revision:hash(raw),
    snapshot:{...manifest.snapshot,bytes:archive.length,sha256:hash(archive),uncompressedBytes:raw.length}}};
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
test("real release asset is compatible with the runtime index", {skip:!actual}, async () => {
  const archive = fs.readFileSync(actual);
  const {providerContext,requests} = context(manifest,archive);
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
