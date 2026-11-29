"""Build the small provider indexes from verified local AnimeUnity checkpoints."""

import argparse
import json
from pathlib import Path
import subprocess


# Verified against the public CX title redirects. These legacy records do not
# share an unambiguous video ID with the active checkpoint.
VERIFIED_REDIRECTS = {
    '2487': [1419, 'ita'],
    '4980': [6488, 'ita'],
    '5583': [6537, 'ita'],
    '6116': [6117, 'ita'],
    '6206': [7144, 'ita'],
    '6366': [1378, 'ita'],
    '6879': [6878, 'ita'],
    '7259': [7304, 'jpn'],
    '7795': [7828, 'jpn'],
}


def build(database, legacy_ref, cx_ref, archive_override):
    command = ['git', '-C', str(database.resolve())]

    def show(spec):
        return json.loads(subprocess.check_output([*command, 'show', spec]))

    newest = f'{cx_ref}:providers/animeunity/data-v2/'
    legacy = f'{legacy_ref}:providers/animeunity/data/'
    manifest = show(newest + 'manifest.json')
    if not manifest['complete'] or len(manifest['ids']) != manifest['count']:
        raise ValueError('AnimeUnity v2 checkpoint is incomplete')
    archive = (
        json.loads(archive_override.read_text(encoding='utf-8'))
        if archive_override else show(f'{newest}archive/{manifest["archiveHash"]}.json')
    )
    titles, video_index, aliases, artwork = [], {}, {}, {}
    with subprocess.Popen(
        [*command, 'cat-file', '--batch'],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as git:
        def read_item(spec):
            git.stdin.write((spec + '\n').encode())
            git.stdin.flush()
            header = git.stdout.readline().split()
            if header[-1] == b'missing':
                return None
            raw = git.stdout.read(int(header[-1]))
            if git.stdout.read(1) != b'\n':
                raise ValueError('Invalid Git batch response')
            return json.loads(raw)

        for anime_id in manifest['ids']:
            digest = manifest['itemHashes'][str(anime_id)]
            wrapper = read_item(f'{newest}items/{anime_id}/{digest}.json')
            record = wrapper.get('record', wrapper)
            metadata = record.get('anime') or {}
            anilist, mal = metadata.get('anilist_id'), metadata.get('mal_id')
            if anilist or mal:
                artwork[str(anime_id)] = [anilist, mal]
            ids = []
            for episode in record['episodes']:
                for video in episode['videos']:
                    video_id = video['id']
                    identity = (anime_id, video['language'])
                    if video_id in video_index and video_index[video_id] != identity:
                        raise ValueError(f'Conflicting video ID {video_id}')
                    video_index[video_id] = identity
                    ids.append(video_id)
            if ids:
                titles.append([anime_id, ids])

        for row in show(legacy + 'final/catalog.json')['records']:
            anime_id = row['id']
            if not row.get('dubbed') and str(anime_id) in manifest['itemHashes']:
                continue
            record = read_item(f'{legacy}raw/items/{anime_id}.json')
            if not record:
                continue
            matches = {
                video_index[episode['id']] for episode in record.get('episodes', [])
                if episode.get('id') in video_index
            }
            if len(matches) == 1:
                resolved_id, language = matches.pop()
                if resolved_id != anime_id:
                    aliases[str(anime_id)] = [resolved_id, language]
        git.stdin.close()
        if git.wait():
            raise RuntimeError('Reading AnimeUnity checkpoint failed')

    for legacy_id, target in VERIFIED_REDIRECTS.items():
        if str(target[0]) in manifest['itemHashes']:
            aliases.setdefault(legacy_id, target)

    fields = (
        'id', 'slug', 'title', 'title_it', 'images', 'variants', 'score', 'favorites',
        'anilist_id', 'mal_id', 'type',
    )
    favorites = []
    rows = sorted(archive['rows'], key=lambda row: (-(row.get('favorites') or 0), row['id']))
    for row in rows:
        if (row.get('favorites') or 0) <= 0:
            continue
        item = {key: row[key] for key in fields if key in row}
        item['images'] = {
            key: value for key, value in (row.get('images') or {}).items()
            if key in ('poster', 'cover')
        }
        item['variants'] = [{'language': track['language']} for track in (row.get('variants') or [])]
        favorites.append(item)

    target = Path(__file__).resolve().parents[1] / 'catalogs/animeunity'
    target.mkdir(parents=True, exist_ok=True)
    results = {
        'cx-playback.json': {'schema': 1, 'titles': titles, 'aliases': aliases, 'artwork': artwork},
        'cx-favorites.json': {'schema': 1, 'checkedAt': archive.get('checkedAt'), 'titles': favorites},
    }
    for filename, result in results.items():
        file = target / filename
        file.write_text(
            json.dumps(result, ensure_ascii=False, separators=(',', ':')) + '\n',
            encoding='utf-8',
        )
        print(filename, file.stat().st_size)
    print(f'{len(video_index)} video IDs, {len(aliases)} legacy aliases, {len(favorites)} ranked titles')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--legacy-ref', default='origin/animeunity-data')
    parser.add_argument('--cx-ref', default='origin/animeunity-v2-data')
    parser.add_argument('--archive-json', type=Path)
    args = parser.parse_args()
    build(args.database, args.legacy_ref, args.cx_ref, args.archive_json)
