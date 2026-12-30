export const MAX_NXSHA_LIVE_CASES = 12;

const UPSTREAM_UNAVAILABLE_FAILURES = new Set([
  'unsupported-matroska-container',
  'relay-http-403',
  'relay-http-404',
  'relay-http-408',
  'relay-http-425',
  'relay-http-429',
  'relay-http-500',
  'relay-http-502',
  'relay-http-503',
  'relay-http-504',
]);

/** Keep provider inventory/outages diagnostic, but fail on actual app playback regressions. */
export function classifyNxshaUhdAudit(caseResults) {
  if (!Array.isArray(caseResults) || !caseResults.length ||
      !caseResults.some(result => result.source3OptionCount > 0)) return 'application-regression';
  const uhdCandidates = caseResults.flatMap(result => result.candidates ?? []);
  if (!uhdCandidates.length) {
    return caseResults.every(result => result.discovery === 'no-uhd-option')
      ? 'provider-no-uhd-offer'
      : 'application-regression';
  }
  const attempts = caseResults.flatMap(result => result.attempts ?? []);
  if (attempts.length && attempts.every(attempt => UPSTREAM_UNAVAILABLE_FAILURES.has(attempt.failure))) {
    return 'provider-upstream-unavailable';
  }
  return 'application-regression';
}

/**
 * Keep movie and TV coverage inside the shared audit cap. When both lists have
 * cases, alternate them until one list is exhausted, then use the remaining
 * capacity on the other media type.
 */
export function selectNxshaLiveCases(movieIds, tvEpisodes) {
  const movies = movieIds.map(tmdbId => ({ mediaType: 'movie', tmdbId }));
  const episodes = tvEpisodes.map(episode => ({ mediaType: 'tv', ...episode }));
  const selected = [];
  let movieIndex = 0;
  let episodeIndex = 0;
  let nextType = 'movie';

  while (selected.length < MAX_NXSHA_LIVE_CASES &&
         (movieIndex < movies.length || episodeIndex < episodes.length)) {
    if (nextType === 'movie' && movieIndex < movies.length) {
      selected.push(movies[movieIndex++]);
      nextType = 'tv';
    } else if (nextType === 'tv' && episodeIndex < episodes.length) {
      selected.push(episodes[episodeIndex++]);
      nextType = 'movie';
    } else if (movieIndex < movies.length) {
      selected.push(movies[movieIndex++]);
      nextType = 'tv';
    } else {
      selected.push(episodes[episodeIndex++]);
      nextType = 'movie';
    }
  }

  return selected;
}

/** Give the audit's sanitized failure summary the most actionable relay evidence. */
export function classifyNxshaUhdAttemptFailure(attempt, candidateId) {
  const responses = [
    ...(attempt.relayPrefix ? [attempt.relayPrefix] : []),
    ...(attempt.relayResponses ?? []).filter(response =>
      !candidateId || response.candidateId === candidateId),
  ];
  const mediaError = attempt.finalState?.mediaEvents?.find(event =>
    event.id === candidateId && event.kind === 'video:error');
  const matroskaResponse = responses.some(response => [
    'video/mkv',
    'video/x-matroska',
    'application/mkv',
    'application/x-matroska',
    'application/matroska',
  ].includes(String(response.contentType ?? '').toLowerCase()));

  // The Source 3 relay emits 415 when an MP4 ticket resolves to Matroska or
  // another unsupported/ambiguous Matroska payload.
  if (responses.some(response => response.status === 415) || (mediaError && matroskaResponse)) {
    return 'unsupported-matroska-container';
  }

  const failedResponse = responses.find(response => Number(response.status) >= 400);
  if (failedResponse) return `relay-http-${Number(failedResponse.status)}`;
  if (mediaError) return `media-error-${mediaError.errorCode ?? 'unknown'}`;
  return null;
}
