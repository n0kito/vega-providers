"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const axios = require("axios");
const cheerio = require("cheerio");
const {decompress} = require("fzstd");
const {getPosts} = require("../dist/streamingunity/posts");
const {extractTitleId} = require("../dist/streamingunity/utils");

const manifestUrl = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/streamingunity/index-manifest.json";
const hash = data => createHash("sha256").update(data).digest("hex");

async function refresh(output, site, verifiedRows) {
  assert(output, "Usage: node scripts/refresh-cinema-images.js OUTPUT [SITE] [VERIFIED_ROWS_JSON]");
  assert.equal(new URL(site).protocol, "https:");
  const {data: manifest} = await axios.get(manifestUrl, {timeout: 12_000});
  const spec = manifest.cards;
  assert.match(spec.url, /^https:\/\/github\.com\/n0kito\/vega-providers\/releases\/download\/catalogs-[a-f0-9]+\/cinema-images\.json\.zst$/);
  const {data} = await axios.get(spec.url, {timeout: 20_000, responseType: "arraybuffer"});
  const compressed = Buffer.from(data);
  assert.equal(compressed.length, spec.bytes);
  assert.equal(hash(compressed), spec.sha256);
  const raw = Buffer.from(decompress(compressed));
  assert.equal(raw.length, spec.uncompressedBytes);
  assert.equal(hash(raw), spec.uncompressedSha256);
  const index = JSON.parse(raw);
  assert.equal(index.revision, manifest.revision);
  assert.equal(index.format, "vega-cinema-streamingunity-cards-v1");
  const primaryIds = new Set(index.cards.map(([id]) => id));
  const values = new Map([["streamingunityArtworkQuality:poster", "original"]]);
  const cache = new Map();
  const providerContext = {
    cheerio, getBaseUrl: async () => site, commonHeaders: {},
    cache: {getString: key => cache.get(key), setString: (key, value) => cache.set(key, value)},
    kvStore: {get: async key => values.get(key), set: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key)},
    axios: {get: (url, options) => {
      if (url === manifestUrl) return Promise.resolve({data: manifest});
      if (url === spec.url) return Promise.resolve({data: compressed});
      return axios.get(url, options);
    }},
  };
  const groups = verifiedRows ? JSON.parse(fs.readFileSync(verifiedRows, "utf8")) :
    await Promise.all(["latest", "trending", "top10"].map(async row => {
    const posts = await getPosts({filter: "browse/" + row + "?suCatalog=1", page: 1, limit: 30,
      providerValue: "streamingunity", providerContext});
    return posts;
  }));
  assert(Array.isArray(groups) && groups.length === 3 &&
    groups.every(row => Array.isArray(row) && row.length > 0 && row.length <= 30), "Unexpected Home rows");
  const cdn = "cdn." + new URL(site).hostname.replace(/^www\./, "");
  const hosts = new Set([cdn, "image.tmdb.org", "media.themoviedb.org", "artworks.thetvdb.com"]);
  const posters = new Map();
  for (const post of groups.flat()) {
    const id = extractTitleId(post.link);
    if (!id || primaryIds.has(id) || !post.image) continue;
    const image = new URL(post.image);
    if (image.protocol !== "https:" || !hosts.has(image.hostname) || image.username || image.password ||
        image.port || image.search || image.hash) continue;
    if (image.hostname === "image.tmdb.org" || image.hostname === "media.themoviedb.org") {
      image.pathname = image.pathname.replace(/^\/t\/p\/w\d+\//, "/t/p/original/");
    }
    posters.set(id, image.href);
  }
  assert(posters.size || !groups.flat().some(post => !primaryIds.has(extractTitleId(post.link))),
    "No poster was resolved for out-of-catalog titles");
  const fresh = Buffer.from(JSON.stringify({...index, recentPosters: [...posters]}) + "\n");
  const next = execFileSync("zstd", ["-q", "-9", "-c"], {input: fresh, maxBuffer: 8 * 1024 * 1024});
  assert.deepEqual(Buffer.from(decompress(next)), fresh);
  fs.mkdirSync(output, {recursive: true});
  fs.writeFileSync(path.join(output, "cinema-images.json.zst"), next, {flag: "wx"});
  fs.writeFileSync(path.join(output, "cinema-images-manifest.json"), JSON.stringify({
    revision: index.revision, compression: "zstd", bytes: next.length, sha256: hash(next),
    uncompressedBytes: fresh.length, uncompressedSha256: hash(fresh),
    recentCount: posters.size,
  }) + "\n", {flag: "wx"});
  console.log(JSON.stringify({recentCount: posters.size, rows: groups.map(row => row.length), bytes: next.length}));
}

refresh(process.argv[2], process.argv[3] || "https://streamingunity.day", process.argv[4]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
