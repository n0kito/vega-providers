"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {spawnSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const axios = require("axios");
const cheerio = require("cheerio");

// Follow Vega's module evaluator: no CommonJS require or Node buffers in provider code.
function moduleFor(provider, name) {
  const source = fs.readFileSync(path.join(__dirname, "../dist", provider, name + ".js"), "utf8");
  return new Function("TextDecoder", "TextEncoder", "Buffer",
    "const exports = {};" + source + "\nreturn exports;")(undefined, undefined, undefined);
}

const direct = moduleFor("streamingunity", "posts");
const directMeta = moduleFor("streamingunity", "meta");
const directEpisodes = moduleFor("streamingunity", "episodes");
const directStream = moduleFor("streamingunity", "stream");
const center = moduleFor("streamcenter", "posts");
const centerMeta = moduleFor("streamcenter", "meta");
const centerEpisodes = moduleFor("streamcenter", "episodes");
const centerStream = moduleFor("streamcenter", "stream");
const centerCatalog = moduleFor("streamcenter", "catalog");
const {loadCatalog} = require("../dist/streamingunity/catalogStore");
const {workHints, catalogEpisodeHints} = require("../dist/streamingunity/catalogIndex");
const {parseStreamingUnityPlaybackLink} = require("../dist/streamingunity/playback");
const publicManifest = require("../catalogs/streamingunity/index-manifest.json");
const {cards: publicCards, ...legacyManifest} = publicManifest;
const releaseBase = "https://github.com/n0kito/vega-providers/releases/download/";
const cardAsset = url => /\/(?:cinema-images|streamingunity-cards)\.json\.zst$/.test(url);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const poster = name => "https://images.example/" + name + ".webp";
const source = {id: 12, name: "Serie live", slug: "serie", type: "tv", plot: "Trama live",
  tmdb_id: 99, imdb_id: "tt99", genres: ["Drama"], images: [{url: poster("wrong"), type: "poster"}],
  seasons: [{number: 1, episodes_count: 1}]};
const inertia = props => '<div id="app" data-page="' +
  JSON.stringify({props}).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"></div>';

function fixture(name, image = poster(name), work, variants = false) {
  const tables = {};
  const table = (key, columns, rows) => { tables[key] = {columns: columns.split(","), rows}; };
  table("works", "id,active,replaced_by,title,original_title,type,year,age", [[1,1,null,"Serie locale",null,"tv",2020,16]]);
  table("work_ids", "source,source_id,work_id", [["tmdb","33",1], ["tvdb","22",1]]);
  const providerTitles = [[1,"12","/it/titles/12-serie",1]];
  if (variants) providerTitles.push([1,"13","/it/titles/13-alternativa",1]);
  table("provider_titles", "work_id,title_id,path,available", providerTitles);
  table("work_policy", "work_id,policy", [[1,{providerArtworkOnly:true, displayTitle:"Serie locale", work,
    catalog:variants ? {kind:"variants",primary:"streamingunity:12"} : undefined}]]);
  table("provider_overrides", "work_id,title_id,ids", [[1,"12",{imdb:null}]]);
  table("seasons", "work_id,number,title,year,mappings", [[1,1,null,null,null]]);
  table("episodes", "id,work_id,season,number,title", [[2,1,1,1,"Originale"]]);
  table("provider_episodes", "episode_id,title_id,source_season,source_episode,source_episode_id,available",
    [[2,"12",1,1,"55",1]]);
  table("episode_mappings", "episode_id,mappings", [[2,{tmdb:{method:"verified-override",id:33,season:0,episode:4}}]]);
  table("artwork", "work_id,role,url,forced", [[1,"poster",image,1],
    [1,"background_neutral","https://image.tmdb.org/t/p/original/background.jpg",1],
    [1,"logo","https://image.tmdb.org/t/p/original/logo.svg",1]]);
  table("overrides", "kind,key,rule", [["episode","streamingunity:12",{tmdb:{
    id:33,episodes:{"1:1":{sourceTitle:"Originale",replacement:{title:"Titolo corretto",thumbnail:null}}},
  }}]]);
  const raw = Buffer.from(JSON.stringify({format:publicManifest.format,schemaVersion:1,provider:"streamingunity",
    activeCount:1,counts:Object.fromEntries(Object.entries(tables).map(([key, data]) => [key,data.rows.length])),tables}));
  const result = spawnSync("zstd", ["-q","-c"], {input: raw});
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr.toString());
  const compressed = result.stdout;
  const revision = sha(raw);
  return {compressed, raw, manifest: {...legacyManifest, revision, snapshot: {...publicManifest.snapshot,
    url: releaseBase + `streamingunity-catalog-${revision.slice(0,12)}/streamingunity-catalog.json.zst`,
    bytes: compressed.length, sha256: sha(compressed), uncompressedBytes: raw.length}}};
}

function withCards(artifact = fixture("first"), recentPosters, extra = {}) {
  const {revision, snapshot} = artifact.manifest;
  const full = JSON.parse(artifact.raw);
  const image = full.tables.artwork.rows.find(row => row[1] === "poster")[2];
  const raw = Buffer.from(JSON.stringify({format:"vega-cinema-streamingunity-cards-v1",
    schemaVersion:1, revision, cards:[["12",1,"Serie locale",image]], recentPosters, ...extra}));
  const result = spawnSync("zstd", ["-q","-c"], {input:raw});
  assert.equal(result.status,0,result.stderr?.toString());
  const compressedCards = result.stdout;
  return {...artifact, compressedCards, manifest:{...artifact.manifest, cards:{
    url:snapshot.url.replace("streamingunity-catalog.json.zst","streamingunity-cards.json.zst"),
    compression:"zstd", bytes:compressedCards.length, sha256:sha(compressedCards),
    uncompressedBytes:raw.length, uncompressedSha256:sha(raw),
  }}};
}

const signal = new AbortController().signal;
const args = {providerValue:"streamingunity",filter:"browse/trending?suCatalog=1",page:1,signal};
const day = 24 * 60 * 60 * 1000;
const activeKey = "streamingunity-catalog-v1:active";
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Catalog operation did not reach its expected state");
}

function harness(initial = fixture("first"), store = new Map()) {
  let artifact = initial;
  const calls = [], reads = [], digests = [];
  const controls = {hold: undefined, corrupt: false, corruptCards: false, failWrite: false};
  function context() {
    return {
      getBaseUrl: async () => "https://streamingunity.test", commonHeaders: {}, cheerio,
      kvStore: {
        get: async key => {reads.push(key);return store.get(key);},
        set: async (key, value) => {
          if (controls.failWrite && key === activeKey) throw new Error("storage full");
          assert.ok(JSON.stringify(value).length <= 1_000_000);
          store.set(key,value);
        },
        keys: async () => [...store.keys()],
        delete: async key => store.delete(key),
      },
      Crypto: {
        digest: async (algorithm, data) => {
          assert.equal(algorithm, "SHA-256");
          digests.push(data.length);
          return Uint8Array.from(createHash("sha256").update(data).digest()).buffer;
        },
        digestStringAsync: async (algorithm, value) => {
          assert.equal(algorithm, "SHA-256");
          digests.push(value.length);
          return sha(value);
        },
      },
      axios: {get: async (url, options) => {
        calls.push(url);
        if (url.endsWith("/index-manifest.json")) return {data:artifact.manifest};
        if (cardAsset(url)) {
          assert.equal(options.responseType,"arraybuffer");
          const bytes = artifact.compressedCards;
          return {data:Uint8Array.from(controls.corruptCards ? Buffer.alloc(bytes.length) : bytes).buffer};
        }
        if (url.endsWith(".json.zst")) {
          assert.equal(options.responseType,"arraybuffer");
          if (controls.hold) await controls.hold;
          return {data:Uint8Array.from(controls.corrupt ? Buffer.alloc(artifact.compressed.length) : artifact.compressed).buffer};
        }
        if (url.includes("/browse/") || url.includes("/search?")) return {data:{titles:controls.liveTitles ?? [source]}};
        if (url.includes("/season-1") && url.includes("streamingunity.test")) {
          return {data:inertia({title:source,loadedSeason:{number:1,episodes:[{id:55,number:1,name:"Originale"}]}})};
        }
        if (url === "https://streamingunity.test/it/titles/12-serie") {
          if (controls.primaryUnavailable) throw new Error("Missing primary");
          return {data:inertia({title:source, sliders: controls.related && [{name:"related",titles:controls.related}]})};
        }
        if (url.includes("streamingunity.test/it/watch/12")) return {data:""};
        if (url === "https://vixsrc.to/tv/33/0/4") return {data:""};
        if (url.includes("themoviedb.org") && url.includes("/season/0")) {
          return {data:`<div class="episode_list"><div class="card">
            <a data-episode-number="4"></a><div class="overview"><p>Trama della stagione zero</p></div>
            </div></div>`};
        }
        throw new Error("Unexpected request " + url);
      }},
    };
  }
  return {context,store,calls,reads,digests,controls,use(value) { artifact = value; }};
}

test("legacy manifests keep Home on the verified full catalog and reuse it on restart", async () => {
  const h = harness();
  let release;
  h.controls.hold = new Promise(resolve => { release = resolve; });
  const ctx = h.context();
  const row = centerCatalog.catalog.find(item => item.title === "Film e serie · Di tendenza");
  let finished = false;
  const first = direct.getPosts({...args,providerContext:ctx}).then(value => { finished = true; return value; });
  const second = center.getPosts({...args,providerValue:"streamcenter",filter:row.filter,providerContext:ctx});
  await turn();
  assert.equal(finished,false);
  assert.equal(h.calls.filter(url => url.endsWith(".json.zst")).length,1);
  release();
  for (const result of await Promise.all([first,second])) {
    assert.equal(result[0].image, poster("first"));
    assert.equal(result[0].title, "Serie locale");
  }
  const persisted = h.store.get(activeKey);
  assert.equal(persisted?.storageVersion, 2);
  assert.equal(h.digests.length, 2);
  h.reads.length = 0;
  const later = await direct.getPosts({...args,providerContext:h.context()});
  assert.equal(later[0].image,poster("first"));
  assert.equal(h.calls.filter(url => url.endsWith("/index-manifest.json")).length,2);
  assert.equal(h.calls.filter(url => url.endsWith("streamingunity-catalog.json.zst")).length,1);
  assert.equal(h.digests.length, 2);
  assert.ok(h.reads.some(key => /:c\d+:\d+$/.test(key)));
  assert.ok(!h.reads.some(key => /:w\d+:\d+$/.test(key)));
});

test("both Homes publish the selected cards before the full catalog is available", async () => {
  const h = harness(withCards());
  let release;
  h.controls.hold = new Promise(resolve => { release = resolve; });
  const ctx = h.context();
  const row = centerCatalog.catalog.find(item => item.title === "Film e serie · Di tendenza");
  try {
    const [directRows, centerRows] = await Promise.all([
      direct.getPosts({...args,providerContext:ctx}),
      center.getPosts({...args,providerValue:"streamcenter",filter:row.filter,providerContext:ctx}),
    ]);
    for (const result of [directRows,centerRows]) {
      assert.equal(result[0].image,poster("first"));
      assert.equal(result[0].title,"Serie locale");
    }
    assert.equal(h.store.has(activeKey),false);
    await until(() => h.calls.some(url => url.endsWith("streamingunity-catalog.json.zst")));
    assert.equal(h.calls.filter(url => url.endsWith("streamingunity-cards.json.zst")).length,1);
    assert.equal(h.calls.filter(url => url.endsWith("/index-manifest.json")).length,1);
    release();
    await until(() => h.store.has(activeKey));
    const before = h.calls.length;
    const restored = await direct.getPosts({...args,providerContext:h.context()});
    assert.deepEqual(restored,directRows);
    assert.equal(h.calls.slice(before).filter(url => url.includes("github")).length,0);
    assert.equal(h.calls.filter(url => url.endsWith("streamingunity-catalog.json.zst")).length,1);
  } finally { release(); }
});

test("a corrupt card index uses the authoritative full catalog and a broken full download leaves cards usable", async () => {
  const fallback = harness(withCards());
  fallback.controls.corruptCards = true;
  const rows = await direct.getPosts({...args,providerContext:fallback.context()});
  assert.equal(rows[0].image,poster("first"));
  assert.equal(fallback.store.has("streamingunity-cards-v1:active"),false);
  assert.equal(fallback.store.has(activeKey),true);

  const cardsOnly = harness(withCards());
  cardsOnly.controls.corrupt = true;
  const context = cardsOnly.context();
  assert.equal((await direct.getPosts({...args,providerContext:context}))[0].image,poster("first"));
  await assert.rejects(loadCatalog(context,true),/Invalid compressed StreamingUnity catalog/);
  assert.equal(cardsOnly.store.has(activeKey),false);
  assert.equal((await direct.getPosts({...args,providerContext:context}))[0].image,poster("first"));
});

test("a fresh full-only cache discovers the newly published card index without reimporting the full catalog", async () => {
  const saved = fixture("first");
  const h = harness(saved);
  await loadCatalog(h.context(),true);
  const previous = h.store.get(activeKey);
  h.use(withCards(saved));
  const context = h.context();
  assert.equal((await direct.getPosts({...args,providerContext:context}))[0].image,poster("first"));
  await until(() => h.store.has("streamingunity-cards-v1:active"));
  assert.equal(h.store.get(activeKey).key,previous.key);
  assert.equal(h.calls.filter(url => url.endsWith("streamingunity-catalog.json.zst")).length,1);
  assert.equal(h.calls.filter(url => url.endsWith("streamingunity-cards.json.zst")).length,1);
});

test("the neutral release serves Cinema files even when its tag represents a different revision", async () => {
  const artifact = withCards();
  const directory = releaseBase + "catalogs-6588afa3889539a4bb5f/";
  artifact.manifest.snapshot.url = directory + "cinema-catalog.json.zst";
  artifact.manifest.cards.url = directory + "cinema-images.json.zst";
  const h = harness(artifact);
  const ctx = h.context();
  const rows = await direct.getPosts({...args,providerContext:ctx});
  assert.equal(rows[0].image,poster("first"));
  assert.equal(workHints(await loadCatalog(ctx,true),"12").artwork.poster,poster("first"));
  assert.deepEqual(h.calls.filter(url => url.startsWith(directory)),[
    artifact.manifest.cards.url,artifact.manifest.snapshot.url,
  ]);
});

test("Home limits artwork before enrichment and keeps the selected posters and full pages", async () => {
  const recent = {id: 31, name: "Recent", slug: "recent", type: "movie",
    images: [{type: "poster", lang: "it", url: poster("live-recent")}]};
  const tail = {id: 32, name: "Tail", slug: "tail", type: "movie",
    images: [{type: "poster", lang: "it", url: poster("tail")}]};
  const h = harness(withCards(fixture("first"), [
    ["31","https://image.tmdb.org/t/p/original/recent.jpg"], ["12",poster("wrong")],
  ]));
  const ctx = h.context();
  const original = ctx.axios.get;
  const details = [];
  ctx.axios.get = async (url, opts) => {
    if (url.includes("/browse/") || url.includes("/search?")) return {data:{titles:[source,recent,tail]}};
    if (/\/titles\/(31|32)-/.test(url)) {
      details.push(url);
      return {data:inertia({title:tail})};
    }
    return original(url, opts);
  };
  const home = await direct.getPosts({...args,limit:2,providerContext:ctx});
  assert.deepEqual(home.map(post => post.image),[poster("first"),"https://image.tmdb.org/t/p/w500/recent.jpg"]);
  const row = centerCatalog.catalog.find(item => item.title === "Film e serie · Di tendenza");
  const fromCenter = await center.getPosts({...args,filter:row.filter,limit:2,providerContext:ctx});
  assert.deepEqual(fromCenter.map(post => post.image),home.map(post => post.image));
  assert.deepEqual(details,[]);
  const archive = await direct.getPosts({...args,page:2,providerContext:ctx});
  assert.deepEqual(archive.slice(0,2),home);
  assert.equal(archive[2].image,poster("tail"));
  assert(details.some(url => url.includes("/32-")));
  const search = await direct.getSearchPosts({...args,limit:1,searchQuery:"film",providerContext:ctx});
  assert.deepEqual(search,archive);
});

test("unindexed cards and Info use Cinema priorities and share the selected poster", async () => {
  const h = harness();
  const ctx = h.context();
  const baseGet = ctx.axios.get;
  const persistent = new Map();
  ctx.cache = {getString: key => persistent.get(key), setString: (key, value) => persistent.set(key, value)};
  h.store.set("tmdbApiKey", "fixture-key");
  h.store.set("streamingunityArtworkQuality:poster", "w780");
  const sparse = {id: 31, name: "Nuovo film", slug: "nuovo-film", type: "movie", images: [
    {type: "poster", lang: "it", url: poster("live-it")}, {type: "logo", lang: "it", url: poster("live-logo")},
  ]};
  const title = {...sparse, tmdb_id: 131, tvdb_id: 221, imdb_id: "tt1234567", original_language: "ja",
    plot: "Trama", genres: ["Drama"], main_actors: [{name:"Attore"}], runtime: 100, score: 7, release_date: "2025-01-01"};
  const link = "https://streamingunity.test/it/titles/31-nuovo-film";
  const urls = [];
  const apiImage = (file, lang) => ({file_path: "/" + file, iso_639_1: lang});
  ctx.axios.get = async (url, options) => {
    urls.push(url);
    if (url.includes("/browse/") || url.includes("/search?")) return {data:{titles:[source,sparse]}};
    if (url === link) return {data: inertia({title})};
    if (url === "https://api.themoviedb.org/3/movie/131") return {data:{original_language:"ja"}};
    if (url === "https://api.themoviedb.org/3/movie/131/images") return {data:{
      posters:[apiImage("neutral.jpg",null), apiImage("original.jpg","ja"), apiImage("italian.jpg","it")],
      logos:[apiImage("foreign.png","fr")], backdrops:[apiImage("localized.jpg","en")],
    }};
    if (url.includes("thetvdb.com/")) return {data:`<a href="/movies/film/edit">Edit</a>
      <div id="artwork-backgrounds"><a class="lightbox" rel="artwork_15" data-id="background-en"
      href="https://artworks.thetvdb.com/banners/v4/movie/221/backgrounds/en.jpg"></a></div>`};
    return baseGet(url, options);
  };

  const row = centerCatalog.catalog.find(item => item.title === "Film e serie · Di tendenza");
  const selected = "https://image.tmdb.org/t/p/w780/italian.jpg";
  const home = await direct.getPosts({...args,providerContext:ctx});
  assert.deepEqual(home.map(post => post.image), [poster("first"), selected]);
  assert.equal(urls.filter(url => url === link).length,1,"sparse card hydrates the external IDs once");
  assert.equal(urls.filter(url => url.includes("/movie/131/images")).length,1);
  assert.equal(urls.some(url => url.includes("/33") || url.includes("/99")),false);

  const search = await direct.getSearchPosts({...args,searchQuery:"film",providerContext:ctx});
  const centerHome = await center.getPosts({...args,providerValue:"streamcenter",filter:row.filter,providerContext:ctx});
  assert.equal(search[1].image,selected);
  assert.equal(centerHome[1].image,selected);
  assert.equal(urls.filter(url => url === link).length,1,"search and StreamCenter reuse the saved choice");

  for (const [module, provider, target] of [[directMeta,"streamingunity",link],
    [centerMeta,"streamcenter",centerHome[1].link]]) {
    const info = await module.getMeta({link:target,provider,purpose:"hero",providerContext:ctx});
    assert.equal(info.poster,selected);
    assert.equal(info.logo,poster("live-logo"),"StreamingUnity precedes TVDB when TMDB has no eligible logo");
    assert.equal(info.background,"https://artworks.thetvdb.com/banners/v4/movie/221/backgrounds/en.jpg");
    assert.deepEqual(info.extra.artworkSources,{poster:"tmdb",logo:"provider",background:"tvdb"});
    assert.deepEqual(info.extra.artworkCandidates.logo,[{source:"catalog",url:info.logo}]);
  }
  assert.equal(urls.filter(url => url.includes("/movie/131/images")).length, 1,"Info shares TMDB inventory and the cached poster");
});

test("reviewed catalog metadata reaches Info without replacing the live score", async () => {
  const work = {
    synopsis: "Sinossi italiana verificata", runtime: 28, country: "Regno Unito",
    genres: [{name:"Commedia"}, {name:"Documentario"}], keywords: [{name:"Mockumentary"}],
    main_actors: [{name:"Diane Morgan", character:"Philomena Cunk"}],
    main_directors: [{name:"Christian Watt"}],
  };
  const h = harness(fixture("first", poster("first"), work));
  const ctx = h.context();
  const get = ctx.axios.get;
  const link = "https://streamingunity.test/it/titles/12-serie";
  ctx.axios.get = (url, options) => url === link
    ? Promise.resolve({data:inertia({title:{...source, score:8.9}})})
    : get(url, options);
  const info = await directMeta.getMeta({link,provider:"streamingunity",purpose:"hero",providerContext:ctx});
  assert.equal(info.synopsis,work.synopsis);
  assert.equal(info.runtime,"28");
  assert.equal(info.country,"Regno Unito");
  assert.equal(info.rating,"8.9");
  assert.deepEqual(info.genres,["Commedia","Documentario"]);
  assert.deepEqual(info.tags,["Commedia","Documentario","Mockumentary"]);
  assert.deepEqual(info.cast,["Diane Morgan"]);
  assert.equal(info.director,"Christian Watt");
});

test("no-key TMDB lookup ignores an unlabeled backdrop and accepts a confirmed neutral one", async () => {
  const {resolveLiveArtwork} = require("../dist/streamingunity/liveArtwork");
  const gallery = (name, language) => `<title>The Movie Database</title><li class="card" data-image-id="${name}">
    ${language === undefined ? "" : `<input data-language="${language}">`}
    <a href="https://image.tmdb.org/t/p/original/${name}.jpg">image</a></li>`;
  const requests = [];
  const context = {cheerio, axios:{get: async url => {
    requests.push(url);
    if (url.includes("/images/backdrops")) return {data:`<ul>${gallery("unlabeled")}${gallery("english","en")}${gallery("neutral","xx")}</ul>`};
    throw new Error("Unexpected request");
  }}};
  const chosen = await resolveLiveArtwork({context,title:{tmdb_id:925},titleId:"19",type:"movie",
    cdnUrl:"https://cdn.streamingunity.test",fields:["background"]});
  assert.deepEqual(chosen.background,{source:"tmdb",url:"https://image.tmdb.org/t/p/original/neutral.jpg"});
  assert.deepEqual(requests,["https://www.themoviedb.org/movie/925/images/backdrops?language=xx-XX"]);
});

test("old snapshot remains active across corrupt and interrupted updates; valid revisions replace it", async () => {
  const h = harness();
  const old = await loadCatalog(h.context(), true);
  const initial = h.store.get(activeKey);
  h.use(fixture("second"));
  for (const failure of ["corrupt", "failWrite", undefined]) {
    h.store.set(activeKey, {...h.store.get(activeKey), checkedAt:Date.now() - day - 1000});
    h.controls.corrupt = failure === "corrupt";
    h.controls.failWrite = failure === "failWrite";
    const ctx = h.context();
    const restored = await loadCatalog(ctx,true);
    assert.equal(workHints(restored,"12").artwork.poster,workHints(old,"12").artwork.poster);
    if (!failure) await until(() => h.store.get(activeKey).revision !== initial.revision);
    else await new Promise(resolve => setTimeout(resolve, 50));
    if (failure) assert.equal(h.store.get(activeKey).revision,initial.revision);
    else assert.notEqual(h.store.get(activeKey).revision,initial.revision);
  }
  const replaced = await loadCatalog(h.context(),true);
  assert.equal(workHints(replaced,"12").artwork.poster,poster("second"));
});

test("migrates a verified v1 copy locally and exposes separate image quality settings", async () => {
  const saved = fixture("legacy", "https://image.tmdb.org/t/p/original/poster.jpg");
  const key = "streamingunity-catalog-v1:" + saved.manifest.revision + ":";
  const h = harness(saved, new Map([
    [activeKey, {revision:saved.manifest.revision,key,chunks:1,checkedAt:Date.now()}],
    [key + "0", saved.raw.toString("utf8")],
  ]));
  const ctx = h.context();
  const defaultPosts = await direct.getPosts({...args,providerContext:ctx});
  assert.equal(defaultPosts[0].image,"https://image.tmdb.org/t/p/w500/poster.jpg");
  assert.equal(h.calls.filter(url => url.endsWith(".json.zst")).length,0);
  assert.equal(h.store.get(activeKey).storageVersion,2);
  await until(() => !h.store.has(key + "0"));
  const names = ["streamingunity", "streamcenter"];
  for (const name of names) {
    const schema = await moduleFor(name,"settings").getSettingsSchema({providerContext:ctx});
    assert.deepEqual(schema.map(field=>field.defaultValue),["w500","w1280","original","original"]);
  }
  h.store.set("streamingunityArtworkQuality:poster","w780");
  h.store.set("streamingunityArtworkQuality:background","w780");
  const gold = await direct.getPosts({...args,providerContext:ctx});
  assert.equal(gold[0].image,"https://image.tmdb.org/t/p/w780/poster.jpg");
  const info = await directMeta.getMeta({link:gold[0].link,provider:"streamingunity",providerContext:ctx});
  assert.equal(info.poster,gold[0].image);
  assert.equal(info.background,"https://image.tmdb.org/t/p/w780/background.jpg");
  assert.equal(info.logo,"https://image.tmdb.org/t/p/original/logo.svg");
});

test("broken first downloads leave Home and search on the live source", async () => {
  const h = harness(withCards());
  h.controls.corrupt = true;
  h.controls.corruptCards = true;
  const providerContext = h.context();
  const [home, search] = await Promise.all([
    direct.getPosts({...args,providerContext}),
    direct.getSearchPosts({...args,searchQuery:"Serie live",providerContext}),
  ]);
  assert.equal(home[0].image, poster("wrong"));
  assert.equal(search[0].link, home[0].link);
  assert.equal(h.store.has(activeKey),false);
});

test("verified listing groups prefer the primary before the Home limit and in related titles", async () => {
  const alt = {...source,id:13,slug:"alternativa",name:"Alternativa"};
  const other = {...source,id:14,slug:"altra",name:"Altra"};
  const h = harness(withCards(fixture("first"), undefined, {
    cards:[["12",1,"Serie locale",poster("first")],["13",1,null,null],["14",2,null,null]],
    aliases:[["13","12","/it/titles/12-serie",null],["14","12","/it/titles/12-serie",null]],
  }));
  h.controls.liveTitles = [alt,source,other];
  h.controls.related = [alt,source,other];
  const providerContext = h.context();
  const home = await direct.getPosts({...args,limit:2,providerContext});
  assert.deepEqual(home.map(post => post.link.split("/").pop()),["12-serie","14-altra"]);
  assert.equal(home[0].catalogGroup,"12");
  assert.equal(home[0].catalogSourceId,"13");
  assert.equal(h.calls.filter(url => url.endsWith("/12-serie")).length,0);
  const info = await directMeta.getMeta({link:home[0].link,provider:"streamingunity",providerContext});
  assert.deepEqual(info.related.map(post => post.link.split("/").pop()),["12-serie","14-altra"]);
  h.controls.liveTitles = [alt];
  const search = await direct.getSearchPosts({...args,searchQuery:"Alternativa",providerContext});
  assert.equal(search[0].link,home[0].link);
  const unavailable = harness(withCards(fixture("first"), undefined, {
    cards:[["12",1,"Serie locale",poster("first")],["13",1,null,null]],
    aliases:[["13","12","/it/titles/12-serie",null]],
  }));
  unavailable.controls.liveTitles = [alt];
  unavailable.controls.primaryUnavailable = true;
  const fallback = await direct.getSearchPosts({...args,searchQuery:"Alternativa",providerContext:unavailable.context()});
  assert.ok(fallback[0].link.endsWith("/13-alternativa"));
  assert.equal(fallback[0].catalogGroup,undefined);
});

test("the full snapshot keeps verified listing aliases alongside cards without reading work shards", async () => {
  const h = harness(withCards(fixture("first", poster("first"), undefined, true)));
  h.controls.corruptCards = true;
  h.controls.liveTitles = [{...source,id:13,slug:"alternativa",name:"Alternativa"}];
  const posts = await direct.getSearchPosts({...args,searchQuery:"Alternativa",providerContext:h.context()});
  assert.ok(posts[0].link.endsWith("/12-serie"));
  assert.equal(posts[0].catalogGroup,"12");
  assert.equal(posts[0].image,poster("first"));
  assert.ok(!h.reads.some(key => /:w\d+:\d+$/.test(key)));
});

test("direct and StreamCenter details use corrected IDs, posters and mapped episode season", async () => {
  const h = harness();
  const ctx = h.context();
  const link = "https://streamingunity.test/it/titles/12-serie";
  for (const [name, meta, episodes] of [["streamingunity",directMeta,directEpisodes],["streamcenter",centerMeta,centerEpisodes]]) {
    const info = await meta.getMeta({link,provider:name,providerContext:ctx});
    assert.equal(info.image,poster("first"));
    assert.equal(info.age,16);
    assert.equal(info.imdbId,"");
    assert.deepEqual(info.extra.ids.tmdbShowIds,[33]);
    const list = await episodes.getEpisodes({url:info.linkList[0].episodesLink,providerContext:ctx});
    assert.equal(list[0].title,"Titolo corretto");
    assert.equal(list[0].thumbnail,undefined);
    assert.equal(list[0].seasonNumber,1);
    const playbackLink = name === "streamcenter"
      ? require("../dist/streamcenter/routing").decodeRoute(list[0].link,"stream").data.url
      : list[0].link;
    assert.equal(parseStreamingUnityPlaybackLink(playbackLink).episodeId,"55");
    const stream = name === "streamcenter" ? centerStream : directStream;
    await stream.getStream({link:list[0].link,type:"series",providerContext:ctx,signal});
  }
  assert.ok(h.calls.some(url => /\/tv\/33\/season\/0/.test(url)));
  assert.ok(!h.calls.some(url => /themoviedb.org.*\/season\/1/.test(url)));
  assert.equal(h.calls.filter(url => url === "https://vixsrc.to/tv/33/0/4").length,2);
  assert.ok(!h.calls.some(url => /vixsrc\.to\/tv\/.*\/1\/1/.test(url)));
  const episode = catalogEpisodeHints(await loadCatalog(ctx,true),"12",1,{tmdb:33})[0];
  assert.deepEqual(episode.tmdb,{id:33,season:0,episode:4});
});

test("the released Zstandard catalog works in the bundled Vega evaluator", {
  skip: process.env.STREAMINGUNITY_TEST_RELEASE !== "1",
}, async () => {
  assert.ok(publicCards?.url);
  const [response, cards] = await Promise.all([publicManifest.snapshot,publicCards]
    .map(asset => axios.get(asset.url,{responseType:"arraybuffer",timeout:60_000})));
  const h = harness({manifest:publicManifest,compressed:response.data,compressedCards:cards.data});
  const ctx = h.context();
  assert.ok((await direct.getPosts({...args,providerContext:ctx})).length);
  const index = await loadCatalog(ctx,true);
  const decoded = spawnSync("zstd", ["-d","-q","-c"], {
    input:cards.data, maxBuffer:publicCards.uncompressedBytes + 64 * 1024,
  });
  if (decoded.error) throw decoded.error;
  assert.equal(decoded.status,0,decoded.stderr?.toString());
  const listingIndex = JSON.parse(decoded.stdout);
  assert.equal(index.titles.size,listingIndex.cards.length);
  assert.ok(listingIndex.aliases.some(([alt,primary]) => alt === "17112" && primary === "8581"));
  assert.equal(h.store.get(activeKey).listingAliases.length,listingIndex.aliases.length);
  assert.ok(Object.keys(h.store.get(activeKey).shards).length > 1);
  const restored = await loadCatalog(h.context(),true);
  assert.equal(restored.titles.size,index.titles.size);
  assert.equal(h.calls.filter(url => url.endsWith(".json.zst")).length,2);
});
