/**
 * Features switched off during the account cutover.
 *
 * Phase 1c moved the website's accounts from Supabase to the app backend, and
 * several features keyed to the Supabase user were hidden rather than deleted
 * so they could be restored by flipping a boolean.
 *
 * Predictions, the leaderboard and fantasy were removed outright on 9 December
 * 2026: they had seven, seven and three users, none active since October, and
 * the decision was to rebuild properly one day rather than reconnect these.
 * Their pages, routes, nav items, the match-page panel, the /api/leaderboard
 * endpoint and the prediction and fantasy scoring jobs all went with them --
 * the jobs were still running every five and thirty minutes against a quota
 * the live site competes for.
 *
 * What remains is hidden rather than removed, for the original reason: showing
 * a reader a feature that silently returns nothing is worse than hiding it,
 * and deleting means rebuilding rather than reconnecting.
 */

export const FEATURES = {
  /**
   * The notification bell in the header.
   *
   * Supabase `notifications` is keyed by a uuid user id, so after the cutover
   * it returned nothing. The backend has a Notification model and resolvers
   * ready -- but two rows exist across two users, newest 20 November, and
   * wiring it properly needs a backend change as well: the model stores a
   * newsId while the website routes articles by slug, so there is no way to
   * open the thing a notification is about without adding a field and
   * deploying. Not worth an afternoon for a feature nobody is using. Flip this
   * when notifications are actually carrying traffic.
   */
  notifications: false,

  /**
   * World Cup enrolment. Never really a feature -- it counted how many people
   * were using the site for World Cup content, which is a metric wearing a
   * table's clothes. Dropped outright, with no replacement wanted.
   */
  worldCupEnrolment: false,
} as const;
