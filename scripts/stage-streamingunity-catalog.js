'use strict';

const {createHash, randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const format = 'vega-cinema-streamingunity-v1';
const asset = 'streamingunity.sqlite.gz';
const sha256 = /^[0-9a-f]{64}$/;

function stageCatalog(input, distribution) {
  const manifest = JSON.parse(fs.readFileSync(path.join(input, 'manifest.json'), 'utf8'));
  const {revision, snapshot} = manifest;
  if (manifest.format !== format || manifest.schemaVersion !== 1 || manifest.provider !== 'streamingunity' ||
      !sha256.test(revision) || snapshot?.name !== asset ||
      !sha256.test(snapshot.sha256) || !sha256.test(snapshot.uncompressedSha256) ||
      !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes < 1 ||
      !Number.isSafeInteger(snapshot.uncompressedBytes) || snapshot.uncompressedBytes < 1) {
    throw new Error('Invalid StreamingUnity catalog manifest');
  }
  const source = path.join(input, asset);
  const content = fs.readFileSync(source);
  if (content.length !== snapshot.bytes || createHash('sha256').update(content).digest('hex') !== snapshot.sha256) {
    throw new Error('StreamingUnity catalog checksum or size mismatch');
  }

  const directory = path.join(distribution, 'catalogs', 'streamingunity');
  const relative = 'catalogs/streamingunity/' + snapshot.sha256 + '.sqlite.gz';
  const output = path.join(distribution, relative);
  fs.mkdirSync(directory, {recursive: true});
  writeAtomic(output, content);
  const pointer = {
    format, schemaVersion: 1, revision, path: relative,
    bytes: snapshot.bytes, sha256: snapshot.sha256,
    uncompressedBytes: snapshot.uncompressedBytes, uncompressedSha256: snapshot.uncompressedSha256,
  };
  writeAtomic(path.join(directory, 'manifest.json'), JSON.stringify(pointer) + '\n');
  return pointer;
}

function writeAtomic(destination, data) {
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, data, {flag: 'wx'});
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, {force: true});
  }
}

if (require.main === module) {
  const [input, distribution = path.join(__dirname, '..')] = process.argv.slice(2);
  if (!input) throw new Error('Usage: node scripts/stage-streamingunity-catalog.js INPUT [DISTRIBUTION]');
  console.log(JSON.stringify(stageCatalog(input, distribution)));
}
module.exports = {stageCatalog};
