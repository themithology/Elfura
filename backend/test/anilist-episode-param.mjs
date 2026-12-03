// Keep TMDB route values and the AniList media ID/episode pair independent.
import assert from 'node:assert/strict';
import { parseParams } from '../../src/core/params.ts';

const parsed = parseParams(new URLSearchParams(
  'tmdb=95479&mediaType=tv&season=2&episode=1&anilist=145064&anilistEpisode=7',
));
assert.equal(parsed.config.tmdb, '95479');
assert.equal(parsed.config.season, 2);
assert.equal(parsed.config.episode, 1, 'the TMDB-local episode stays unchanged');
assert.equal(parsed.config.anilist, '145064');
assert.equal(parsed.config.anilistEpisode, 7, 'the AniList media episode stays separate');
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
console.log('✓ separate TMDB identity/episode and AniList identity/episode URL parameters');
