#!/usr/bin/env node
/**
 * One-shot: copy Supabase `cache_snapshots` rows into server/.snapshots files.
 *
 * The snapshot cache became local files on 10 December 2026. Most of it would
 * refill by itself, but two parts would not come back for free: the 104
 * `fixplayers:*` rows are immutable finished-match data that costs an API call
 * each to re-fetch, and the 156 `quota_day:*` rows are five months of usage
 * history that exist nowhere else. So the rows are carried over rather than
 * dropped.
 *
 * Run with --dry first. Safe to re-run: a key already on disk is skipped, so an
 * interrupted run resumes where it stopped. Deletable once it has run.
 *
 *   cd /var/www/lastfootball
 *   set -a; . server/.env; set +a
 *   node server/migrate-snapshots.mjs --dry
 *   node server/migrate-snapshots.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

const DRY = process.argv.includes('--dry');
const SUPABASE_URL = 'https://ehfyctoaudhyrjxbftty.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '.snapshots');

if (!KEY) {
  console.error('SUPABASE_SERVICE_KEY is not set. Source server/.env first.');
  process.exit(1);
}

function fetchRows() {
  const url = new URL(`${SUPABASE_URL}/rest/v1/cache_snapshots?select=key,data,updated_at&limit=2000`);
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        try {
          const rows = JSON.parse(body);
          if (!Array.isArray(rows)) return reject(new Error(`expected an array, got ${typeof rows}`));
          resolve(rows);
        } catch (e) {
          reject(new Error(`unparseable response: ${e.message}`));
        }
      });
    }).on('error', reject);
  });
}

const rows = await fetchRows();
fs.mkdirSync(DIR, { recursive: true });

const tally = {};
const bump = (kind, outcome) => {
  tally[kind] ||= { written: 0, skipped: 0, bad: 0 };
  tally[kind][outcome]++;
};

for (const row of rows) {
  const kind = String(row.key || '').split(':')[0] || '(no key)';
  if (!row.key || !row.data) { bump(kind, 'bad'); continue; }

  const target = path.join(DIR, encodeURIComponent(row.key) + '.json');
  if (fs.existsSync(target)) { bump(kind, 'skipped'); continue; }

  if (!DRY) {
    const out = { key: row.key, data: row.data, updated_at: row.updated_at };
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(out));
    fs.renameSync(`${target}.tmp`, target);
  }
  bump(kind, 'written');
}

console.log(`${DRY ? 'DRY RUN — nothing written' : 'Wrote files'} to ${DIR}`);
let total = 0;
for (const [kind, t] of Object.entries(tally).sort()) {
  console.log(`  ${kind.padEnd(14)} ${String(t.written).padStart(4)} to write, ${t.skipped} already there, ${t.bad} unusable`);
  total += t.written + t.skipped + t.bad;
}
console.log(`  ${'TOTAL'.padEnd(14)} ${String(total).padStart(4)} rows read from Supabase`);
console.log(`  files in ${path.basename(DIR)} now: ${fs.readdirSync(DIR).filter((n) => n.endsWith('.json')).length}`);
process.exit(0);
