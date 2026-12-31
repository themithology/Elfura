/**
 * Production source manifest. Only the two intentionally maintained sources
 * are registered: Nxsha for the native relay player and VidRift for direct
 * HLS/MP4 candidates returned by its TMDB-keyed boot API. Other adapter files
 * remain in the tree for test/history purposes but cannot serve production
 * traffic unless explicitly re-added here.
 */
import { createNxshaAdapter } from './nxsha.js';
import { createVidriftAdapter } from './vidrift.js';

/** Sources read settings from process.env after the dotenv overlay is loaded. */
export function sourceEnv() {
  return process.env;
}

/** The only adapters permitted to serve production traffic. */
export const APPROVED_SOURCES = [
  {
    id: 'source-3',
    envFlag: 'ELFURA_NXSHA_ENABLED',
    create: (fetchImpl?: typeof fetch) => createNxshaAdapter({ fetchImpl }),
    website: { name: 'Nxsha', url: 'https://nxsha.space' },
    probes: [
      { type: 'movie', tmdbId: '550' },
      { type: 'tv', tmdbId: '46260', season: 1, episode: 1 },
    ],
  },
  {
    id: 'source-9',
    envFlag: 'ELFURA_VIDRIFT_ENABLED',
    healthVersion: 'vidrift-public-boot-v1',
    create: (fetchImpl?: typeof fetch) => createVidriftAdapter({ fetchImpl }),
    website: { name: 'VidRift', url: 'https://vidrift.net' },
    // Public TMDB-addressed canaries; live availability is measured in Actions.
    probes: [
      { type: 'movie', tmdbId: '27205' },
      { type: 'tv', tmdbId: '84773', season: 1, episode: 1 },
    ],
  },
];

/** Ids of the approved sources, for logs and contract tests. */
export function approvedSourceIds() {
  return APPROVED_SOURCES.map(source => source.id);
}
