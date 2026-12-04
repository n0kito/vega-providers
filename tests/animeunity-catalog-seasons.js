const assert = require("node:assert/strict");
const {test} = require("node:test");
const {planSeasonLayout, buildCatalogSeasonGroups, resolveSeasonMappedLinks} = require("../dist/animeunity/catalogSeasons");

const id = 1306;
const tmdbId = 60572;
const target = (season, ranges) => ({provider:"tmdb_show", id:String(tmdbId), scope:"s" + season, ranges});
const input = {animeId:id, totalCount:5, mappingResolution:{targets:[
  target(6,{"1-2":"1-2"}), target(7,{"3-5":"1-3"}),
]}};
const seasons = [
  {seasonNumber:6, episodeCount:2, name:{value:"Advanced"}},
  {seasonNumber:7, episodeCount:2, name:{value:"Advanced Challenge"}},
];
const records = [[1,1],[2,2],[3,4],[5,5]].map(([start,end])=>({id:String(start),start,end}));

test("saved season groups preserve record-aligned episode ranges and skip live lookups", async () => {
  const groups = buildCatalogSeasonGroups(input,seasons,records);
  assert.equal(planSeasonLayout(input).tmdbId,tmdbId);
  assert.deepEqual(groups.map(group=>group.episodesLink),[
    "1306|1|2|tmdb_show%3A60572%3As6|records", "1306|3|5|tmdb_show%3A60572%3As7|records",
  ]);
  const args = {...input, baseHost:"https://animeunity.cv", isMovie:false, fallback:[],
    saved:{episodeCount:5,tmdbId,groups}, purpose:"full", providerContext:{
      axios:{get:async()=>assert.fail("Unexpected live request")},
    }};
  assert.deepEqual(await resolveSeasonMappedLinks(args),groups);
  assert.equal((await resolveSeasonMappedLinks({...args,purpose:"hero"}))[0].title,"Season 6");
});

test("changed episode count retries the live path and keeps new episodes available", async () => {
  const groups = buildCatalogSeasonGroups(input,seasons,records);
  const requested = [];
  const result = await resolveSeasonMappedLinks({...input,totalCount:6,purpose:"full",isMovie:false,
    fallback:[],baseHost:"https://animeunity.cv",saved:{episodeCount:5,tmdbId,groups},
    providerContext:{axios:{get:async url=>{
      requested.push(url);
      throw new Error("Offline");
    }}}});
  assert.ok(requested.some(url=>url.includes("/tv/60572")));
  assert.ok(result.some(group=>group.episodesLink.startsWith("1306|6|6")));
});
