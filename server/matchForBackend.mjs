// What the backend's report job is given when it asks to keep a finished match.

const FINAL = new Set(['FT', 'AET', 'PEN']);
const PARTS = ['events', 'stats', 'lineups', 'players'];

/**
 * Whether a held match is worth fetching again for the report job.
 *
 * The job only asks about matches that have finished, so a copy from mid-match
 * is out of date. A part that was refused is stored as a bare [], while one the
 * provider answered has a `response`, even an empty one: only the first is
 * worth another request.
 */
export function needsFetch(held) {
  const status = held?.fixture?.response?.[0]?.fixture?.status?.short;
  return !FINAL.has(status) || PARTS.some((part) => !Array.isArray(held[part]?.response));
}
