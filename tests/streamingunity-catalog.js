'use strict';

const {strict: assert} = require('node:assert');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {stageCatalog} = require('../scripts/stage-streamingunity-catalog');
const {applyEpisodeHint, matchingEpisodeHint} = require('../dist/streamingunity/catalogHints');

test('stages a changed catalog at an immutable path without changing the provider manifest', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'streamingunity-stage-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const input = path.join(root, 'input');
  const output = path.join(root, 'source');
  fs.mkdirSync(input);
  function candidate(contents, revision) {
    const sha256 = createHash('sha256').update(contents).digest('hex');
    fs.writeFileSync(path.join(input, 'manifest.json'), JSON.stringify({
      format: 'vega-cinema-streamingunity-v1', schemaVersion: 1, provider: 'streamingunity', revision,
      snapshot: {name: 'streamingunity.sqlite.gz', bytes: contents.length, sha256,
        uncompressedBytes: 100, uncompressedSha256: 'b'.repeat(64)},
    }));
    fs.writeFileSync(path.join(input, 'streamingunity.sqlite.gz'), contents);
  }
  candidate('one', '1'.repeat(64));
  const before = stageCatalog(input, output);
  candidate('two', '2'.repeat(64));
  const after = stageCatalog(input, output);
  assert.notEqual(before.path, after.path);
  assert.equal(fs.readFileSync(path.join(output, before.path), 'utf8'), 'one');
  const pointer = path.join(output, 'catalogs/streamingunity/manifest.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')), after);
  fs.writeFileSync(path.join(input, 'streamingunity.sqlite.gz'), 'bad');
  assert.throws(() => stageCatalog(input, output), /checksum/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')), after);
});

test('episode corrections respect the verified title and an explicit thumbnail removal', () => {
  const hint = {titleId: '12', episodeId: '24', sourceTitle: 'Città!', title: 'Titolo corretto', thumbnail: null};
  const episode = {title: 'Città', titleKey: 'episode', thumbnail: 'old', synopsis: 'live', link: '12::24'};
  assert.equal(matchingEpisodeHint(hint, ['Un altro titolo']), undefined);
  assert.deepEqual(applyEpisodeHint(episode, matchingEpisodeHint(hint, [episode.title])),
    {...episode, title: 'Titolo corretto', titleKey: undefined, titleParams: undefined, thumbnail: undefined});
});
