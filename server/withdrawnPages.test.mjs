// Run with: node server/withdrawnPages.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { removeWithdrawnArticles, removeEmptyHubs } from './withdrawnPages.mjs';

let passed = 0;
const test = async (name, fn) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-withdrawn-'));
  try {
    await fn(root);
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const page = (root, file) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), 'html');
};
const has = (root, file) => fs.existsSync(path.join(root, file));
const refused = (message) => async () => ({ data: { newsBySlug: null }, errors: [{ message }] });
const unreachable = async () => { throw new Error('connect ECONNREFUSED'); };

console.log('removeWithdrawnArticles');

const articles = (root, backendQuery, published = ['live']) =>
  removeWithdrawnArticles({ newsDir: root, published: new Set(published), backendQuery });

await test('a listed article is kept without asking the backend', async (root) => {
  page(root, 'live.html');
  let asked = 0;
  await articles(root, async () => { asked++; return refused('Not available')(); });
  assert.ok(has(root, 'live.html'));
  assert.equal(asked, 0);
});

for (const message of ['Not available', 'News not found']) {
  await test(`a page is removed when the backend says "${message}"`, async (root) => {
    page(root, 'live.html');
    page(root, 'gone.html');
    await articles(root, refused(message));
    assert.ok(!has(root, 'gone.html'));
    assert.ok(has(root, 'live.html'));
  });
}

await test('an article missing from a cut-short list is kept when the backend still has it', async (root) => {
  page(root, 'older.html');
  await articles(root, async () => ({ data: { newsBySlug: { id: 7 } } }));
  assert.ok(has(root, 'older.html'));
});

await test('the check does not count a view', async (root) => {
  page(root, 'gone.html');
  let query = '';
  await articles(root, async (q) => { query = q; return refused('Not available')(); });
  assert.match(query, /newsBySlug\(slug: "gone", countView: false\)/);
});

for (const [name, backendQuery] of [
  ['an unreachable backend', unreachable],
  ['a database error', refused("Can't reach database server")],
  ['a GraphQL error with no data', async () => ({ errors: [{ message: 'Internal server error' }] })],
  ['an empty answer', async () => ({})],
]) {
  await test(`${name} removes nothing`, async (root) => {
    page(root, 'gone.html');
    await articles(root, backendQuery);
    assert.ok(has(root, 'gone.html'));
  });
}

await test('an empty published list removes nothing', async (root) => {
  page(root, 'gone.html');
  await articles(root, refused('Not available'), []);
  assert.ok(has(root, 'gone.html'));
});

console.log('removeEmptyHubs');

const SEGMENTS = { TEAM: 'team', PLAYER: 'player', LEAGUE: 'league' };
const hubs = (root, backendQuery, written = ['team/1']) =>
  removeEmptyHubs({
    distRoot: root, written: new Set(written), segments: SEGMENTS,
    minArticles: (kind) => (kind === 'PLAYER' ? 3 : 1), backendQuery,
  });
const about = (kind, externalId, count, total = count) => async () => ({
  data: {
    newss: {
      total,
      results: Array.from({ length: count }, (_, i) => ({
        slug: `s${i}`, title: `T${i}`, entities: [{ kind, externalId, name: 'Name' }],
      })),
    },
  },
});

for (const [kind, segment] of Object.entries(SEGMENTS)) {
  await test(`an empty ${segment} page is removed with its folder`, async (root) => {
    page(root, `${segment}/42/index.html`);
    await hubs(root, about(kind, 42, 0));
    assert.ok(!has(root, `${segment}/42`));
  });
}

await test('a hub written in this pass is kept without asking the backend', async (root) => {
  page(root, 'team/1/index.html');
  await hubs(root, async () => { throw new Error('should not be asked'); });
  assert.ok(has(root, 'team/1/index.html'));
});

await test('a hub the backend still has an article for is kept', async (root) => {
  page(root, 'team/42/index.html');
  await hubs(root, about('TEAM', 42, 1));
  assert.ok(has(root, 'team/42/index.html'));
});

await test('a player page that fell below three articles is removed', async (root) => {
  page(root, 'player/9/index.html');
  page(root, 'player/8/index.html');
  await hubs(root, async (q) => (q.includes('playerId: 9') ? about('PLAYER', 9, 2)() : about('PLAYER', 8, 3)()));
  assert.ok(!has(root, 'player/9'));
  assert.ok(has(root, 'player/8/index.html'));
});

await test('an article matched only by the old single-id column does not keep a page', async (root) => {
  page(root, 'team/42/index.html');
  await hubs(root, about('LEAGUE', 42, 1));
  assert.ok(!has(root, 'team/42'));
});

await test('a hub with more articles than one answer holds is kept', async (root) => {
  page(root, 'team/42/index.html');
  await hubs(root, about('LEAGUE', 42, 100, 250));
  assert.ok(has(root, 'team/42/index.html'));
});

for (const [name, backendQuery] of [
  ['an unreachable backend', unreachable],
  ['a GraphQL error', async () => ({ data: { newss: null }, errors: [{ message: 'boom' }] })],
  ['an empty answer', async () => ({})],
]) {
  await test(`${name} removes no hub`, async (root) => {
    page(root, 'team/42/index.html');
    await hubs(root, backendQuery);
    assert.ok(has(root, 'team/42/index.html'));
  });
}

await test('a pass that wrote no hubs removes nothing', async (root) => {
  page(root, 'team/42/index.html');
  await hubs(root, about('TEAM', 42, 0), []);
  assert.ok(has(root, 'team/42/index.html'));
});

console.log(`${passed} passed`);
