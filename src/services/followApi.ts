/**
 * Follows, from the app backend.
 *
 * Phase 1c, step 6. The website kept favourite teams in each browser's
 * localStorage while the app kept them in the backend's `Follow` table, so the
 * same account had two different lists depending on which one you opened. This
 * is the website half of joining them.
 *
 * Only teams are handled here. The backend's `Follow` also covers leagues and
 * players, which the app uses and the website has no interface for yet; adding
 * them later means another `type` and nothing structural.
 *
 * `gql` comes from authApi deliberately -- one endpoint, one token rule, one
 * error policy, rather than a second copy that drifts.
 */

import { gql, AuthError } from './authApi';

/** The backend's enum is spelled `FllowTypeEnum` in the schema. That typo is
 *  load-bearing: it is the published type name the app already sends, so it
 *  cannot be corrected without breaking the shipped release. */
const TEAM = 'TEAM';

/** The backend defaults `limit` to 10, so it must always be passed. 200 is
 *  comfortably more than any real follow list while staying one request; the
 *  loop below is there for correctness, not because it is expected to run. */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

interface FollowRow {
  teamId: number | null;
}

interface MyFollowsPage {
  myFollows: {
    nextPage: number | null;
    results: FollowRow[];
  } | null;
}

/**
 * Which teams the signed-in user follows.
 *
 * Asks for `teamId` and nothing else. The enriched `team` object on this type
 * costs one football-API call per row server-side, and all this needs is the
 * id -- which is why the scalar was exposed and why the enrichment was made
 * lazy on the backend.
 *
 * Throws `AuthError` when nobody is signed in, which is the caller's signal to
 * stay on the local list rather than an error worth showing anyone.
 */
export async function fetchFollowedTeamIds(): Promise<number[]> {
  const ids: number[] = [];
  let page = 1;

  for (let i = 0; i < MAX_PAGES; i++) {
    const d = await gql<MyFollowsPage>(
      `query MyTeamFollows($page: Int, $limit: Int, $type: FllowTypeEnum) {
         myFollows(page: $page, limit: $limit, type: $type) {
           nextPage
           results { teamId }
         }
       }`,
      { page, limit: PAGE_SIZE, type: TEAM },
      true,
    );

    const body = d.myFollows;
    if (!body) break;

    for (const row of body.results ?? []) {
      if (typeof row.teamId === 'number') ids.push(row.teamId);
    }

    if (!body.nextPage) break;
    page = body.nextPage;
  }

  return ids;
}

/**
 * Follows a team. Resolves either way when the row already exists.
 *
 * The mutation returns `false` rather than erroring when the user already
 * follows the team, and for a favourites toggle that is success: the desired
 * state is the one on the server. Telling them apart would only let a caller
 * report a problem that isn't one.
 */
export async function followTeam(teamId: number): Promise<void> {
  await gql<{ follow: boolean | null }>(
    `mutation FollowTeam($teamId: Int, $type: FllowTypeEnum!) {
       follow(teamId: $teamId, type: $type)
     }`,
    { teamId, type: TEAM },
    true,
  );
}

/** Unfollows a team. As above, a `false` for a row that was not there is the
 *  state the caller wanted. */
export async function unfollowTeam(teamId: number): Promise<void> {
  await gql<{ unfollow: boolean | null }>(
    `mutation UnfollowTeam($teamId: Int) {
       unfollow(teamId: $teamId)
     }`,
    { teamId },
    true,
  );
}

export { AuthError };
