// The TMDB route episode and AniList's series-wide episode are independent inputs.
import assert from 'node:assert/strict';
import { parseParams } from '../../src/core/params.ts';

const parsed = parseParams(new URLSearchParams(
  'tmdb=46260&mediaType=tv&season=1&episode=1&anilist=20&anilistEpisode=58',
));
assert.equal(parsed.config.season, 1);
assert.equal(parsed.config.episode, 1, 'the TMDB-local episode stays unchanged');
assert.equal(parsed.config.anilistEpisode, 58, 'the absolute AniList episode remains separate');
assert(parsed.seen.has('episode'));
assert(parsed.seen.has('anilistEpisode'));
assert.deepEqual(parsed.issues, []);

const withoutExplicitIdentity = parseParams(new URLSearchParams('tmdb=46260&season=1&episode=1&anilistEpisode=58'));
assert.equal(withoutExplicitIdentity.config.episode, 1);
assert.equal(withoutExplicitIdentity.config.anilist, undefined,
  'anilistEpisode can accompany an automatically resolved AniList identity');
assert.equal(withoutExplicitIdentity.config.anilistEpisode, 58);

const alias = parseParams(new URLSearchParams('tmdb=46260&anilist_ep=58'));
assert.equal(alias.config.anilistEpisode, 58, 'the established snake-case alias is accepted');
console.log('✓ separate TMDB episode and AniList absolute episode URL parameters');
