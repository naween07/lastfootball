/**
 * Removes prerendered pages for articles that are no longer published.
 *
 * nginx serves these files off disk, so a page nobody deletes stays readable
 * until the next deploy, however long ago the article was withdrawn.
 *
 * Being absent from the published list is never enough to delete a page: an
 * outage, or an error halfway through the list, makes live articles look
 * withdrawn. The backend is asked about each one, and only a definite answer
 * counts. Anything else keeps the file and the next pass asks again.
 *
 * Kept in its own module so it can be tested without starting the server.
 */
import fs from 'node:fs';
import path from 'node:path';

// The backend's exact words for an unpublished article and a missing one.
const WITHDRAWN = new Set(['Not available', 'News not found']);

async function isWithdrawn(slug, backendQuery) {
  // countView: false, because this is not a reader.
  const res = await backendQuery(
    `{ newsBySlug(slug: ${JSON.stringify(slug)}, countView: false) { id } }`
  );
  return !res?.data?.newsBySlug && !!res?.errors?.some((e) => WITHDRAWN.has(e.message));
}

/** @param {{newsDir: string, published: Set<string>, backendQuery: Function}} options */
export async function removeWithdrawnArticles({ newsDir, published, backendQuery }) {
  if (!published.size) return;
  let removed = 0;
  try {
    for (const file of fs.readdirSync(newsDir)) {
      if (!file.endsWith('.html')) continue;
      const slug = file.slice(0, -'.html'.length);
      if (published.has(slug) || !(await isWithdrawn(slug, backendQuery))) continue;
      fs.unlinkSync(path.join(newsDir, file));
      removed++;
    }
  } catch (e) {
    console.error('[PRERENDER] stopped removing withdrawn articles:', e.message);
  }
  if (removed) console.log(`[PRERENDER] Removed ${removed} withdrawn article page(s)`);
}

const HUB_ARGS = { TEAM: 'teamId', PLAYER: 'playerId', LEAGUE: 'leagueId' };

async function isEmptyHub(kind, id, minArticles, backendQuery) {
  const res = await backendQuery(
    `{ newss(status: PUBLISHED, ${HUB_ARGS[kind]}: ${id}, limit: 100) {
      total results { slug title entities { kind externalId name } }
    } }`
  );
  const found = res?.data?.newss;
  if (res?.errors || !Array.isArray(found?.results)) return false;
  // More than one answer holds, so this is not the whole picture.
  if (!(found.total <= found.results.length)) return false;
  // The backend also matches on its older single-id columns, which hub pages
  // are not built from, so count the way writeHubFiles does.
  const articles = found.results.filter((a) => a.slug && a.title &&
    a.entities?.some((e) => e.kind === kind && Number(e.externalId) === id && e.name));
  return articles.length < minArticles;
}

/**
 * @param {{distRoot: string, written: Set<string>, segments: Record<string, string>,
 *   minArticles: (kind: string) => number, backendQuery: Function}} options
 *   `written` holds "team/33" for each page this pass has just written.
 */
export async function removeEmptyHubs({ distRoot, written, segments, minArticles, backendQuery }) {
  if (!written.size) return;
  let removed = 0;
  try {
    for (const [kind, segment] of Object.entries(segments)) {
      const parent = path.join(distRoot, segment);
      if (!fs.existsSync(parent)) continue;
      for (const id of fs.readdirSync(parent)) {
        if (!/^\d+$/.test(id) || written.has(`${segment}/${id}`)) continue;
        if (!(await isEmptyHub(kind, Number(id), minArticles(kind), backendQuery))) continue;
        // The folder as well: nginx would find it and answer 403 rather than
        // falling through to the live page.
        fs.rmSync(path.join(parent, id), { recursive: true });
        removed++;
      }
    }
  } catch (e) {
    console.error('[PRERENDER] stopped removing empty hub pages:', e.message);
  }
  if (removed) console.log(`[PRERENDER] Removed ${removed} empty hub page(s)`);
}
