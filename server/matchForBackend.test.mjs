// Run with: node server/matchForBackend.test.mjs
import assert from 'node:assert/strict';

import { needsFetch } from './matchForBackend.mjs';

const held = (short, over = {}) => ({
  fixture: { response: [{ fixture: { status: { short } } }] },
  events: { response: [{}] }, stats: { response: [{}] }, lineups: { response: [{}] }, players: { response: [{}] },
  ...over,
});

assert.equal(needsFetch(null), true, 'not held');
for (const s of ['FT', 'AET', 'PEN']) assert.equal(needsFetch(held(s)), false, `held and ${s}`);
for (const s of ['1H', 'HT', '2H', 'P']) assert.equal(needsFetch(held(s)), true, `copy from ${s}`);
assert.equal(needsFetch(held('FT', { lineups: [] })), true, 'a refused part');
assert.equal(needsFetch(held('FT', { lineups: { response: [] } })), false, 'a part the provider has nothing for');
assert.equal(needsFetch({ fixture: { response: [] }, events: [] }), true, 'no fixture');
console.log('matchForBackend: all ok');
