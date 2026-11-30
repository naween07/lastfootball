/**
 * Favourite teams.
 *
 * Phase 1c, step 6. Until now these lived only in localStorage, so the same
 * account had one list in the app (the backend's `Follow` table) and a
 * different one in each browser it signed into. They are now the same list:
 * signed in, this hook reads and writes `Follow`; signed out, it behaves
 * exactly as it always did and keeps working offline.
 *
 * WHY THERE IS A STORE HERE. Eight components call this hook -- the header,
 * the tab bar, and six pages. Each one used to hold its own `useState` seeded
 * from localStorage, which had two consequences. Favouriting a team on the
 * fixtures page did not update the crest in the header until something
 * remounted, because the two copies only met through storage. And once a
 * backend fetch is involved, eight copies mean eight requests for one list.
 * So the list is held at module scope, fetched once, and every consumer
 * subscribes to it -- the same shape `useAuth` uses, for the same reasons.
 *
 * MERGE RULE: union, but only with the list's owner. On sign-in, anything
 * followed on this device is pushed up and anything followed elsewhere is
 * adopted here. Letting the server win instead would silently delete the
 * favourites of someone who had been reading signed out, which is most of this
 * site's history.
 *
 * The exception is a browser that has already been signed into a *different*
 * account. A plain union there would push one person's teams into the next
 * person's account -- sign out, hand the laptop over, and your friend now
 * follows your clubs without having asked. So the id of the last account
 * merged is remembered, and when it is somebody else the local list is treated
 * as theirs rather than merged: the arriving account's own follows replace it.
 * Nothing of theirs is lost, because those ids are on the server already.
 *
 * Team names and logos stay local. They are a display cache for the header
 * crest, not state worth a column; the Favourites page resolves names from
 * fixtures anyway, so an id adopted from the backend renders without them.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import {
  fetchFollowedTeamIds,
  followTeam,
  unfollowTeam,
} from '@/services/followApi';

const IDS_KEY = 'lastfootball_favorites';
const META_KEY = 'lastfootball_favorite_meta';
const OWNER_KEY = 'lastfootball_favorites_owner';

interface TeamMeta {
  name: string;
  logo: string;
}

type MetaMap = Record<string, TeamMeta>;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function readIds(): number[] {
  try {
    const raw = localStorage.getItem(IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number') : [];
  } catch {
    return [];
  }
}

function readMeta(): MetaMap {
  try {
    const raw = localStorage.getItem(META_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as MetaMap) : {};
  } catch {
    return {};
  }
}

function persist(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private window, or storage full: the list still works for this session */
  }
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

let ids: number[] = readIds();
let meta: MetaMap = readMeta();

/** Which account's follows the local list has been merged with in this tab.
 *  Null means nobody, so a sign-in triggers exactly one merge and a sign-out
 *  arms the next one. */
let mergedFor: number | null = null;
let merging = false;

/** Who the stored list belongs to, across reloads -- which `mergedFor` cannot
 *  answer, because it resets with the page while localStorage does not. Null
 *  for a list built up while signed out, which is the one case it is safe to
 *  push into whichever account signs in. */
function readOwner(): number | null {
  try {
    const raw = localStorage.getItem(OWNER_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

function writeOwner(userId: number): void {
  try {
    localStorage.setItem(OWNER_KEY, String(userId));
  } catch {
    /* as elsewhere: the list still works, the merge is simply retried */
  }
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Snapshots must be referentially stable between emits or
 *  `useSyncExternalStore` re-renders forever, so these return the held arrays
 *  and objects themselves and every mutation below replaces them. */
function getIds(): number[] {
  return ids;
}

function getMeta(): MetaMap {
  return meta;
}

function setIds(next: number[]): void {
  ids = next;
  persist(IDS_KEY, ids);
  emit();
}

function setMeta(next: MetaMap): void {
  meta = next;
  persist(META_KEY, meta);
  emit();
}

// ---------------------------------------------------------------------------
// Backend sync
// ---------------------------------------------------------------------------

/** Serialises backend calls per team so a quick double-tap on one star cannot
 *  land follow and unfollow out of order and leave the server disagreeing with
 *  the screen. */
const pending = new Map<number, Promise<unknown>>();

function queue(teamId: number, work: () => Promise<unknown>): Promise<unknown> {
  const prior = pending.get(teamId) ?? Promise.resolve();
  const next = prior.then(work, work);
  pending.set(teamId, next);

  // Only clear when this is still the newest link in the chain. Settled with
  // two handlers rather than `.finally`, which forwards the rejection to a
  // promise nobody holds and logs an unhandled rejection for a failure the
  // caller is already handling.
  const settle = () => {
    if (pending.get(teamId) === next) pending.delete(teamId);
  };
  next.then(settle, settle);

  return next;
}

/**
 * Merges the local list with the account's follows, once per sign-in.
 *
 * Failure is deliberately quiet. Someone who opens the site and has a network
 * blip has not asked for anything -- their local favourites still work, and
 * `mergedFor` stays null so the next page load tries again. A toast here would
 * report a problem about a list they were not looking at.
 */
async function mergeWithBackend(userId: number): Promise<void> {
  if (merging || mergedFor === userId) return;
  merging = true;

  try {
    const remote = await fetchFollowedTeamIds();
    const owner = readOwner();

    // Somebody else's list on this browser: adopt this account's follows and
    // push none of what is here. See the merge rule at the top of the file.
    if (owner !== null && owner !== userId) {
      setIds(remote);
      writeOwner(userId);
      mergedFor = userId;
      return;
    }

    const local = ids;

    const union = [...local];
    for (const id of remote) if (!union.includes(id)) union.push(id);

    const missingOnServer = local.filter((id) => !remote.includes(id));

    if (union.length !== local.length) setIds(union);

    // Push the device's own favourites up. Settled, not all -- one rejection
    // should not abandon the rest, and `follow` is idempotent enough that a
    // retry on the next sign-in costs nothing.
    if (missingOnServer.length) {
      await Promise.allSettled(
        missingOnServer.map((id) => queue(id, () => followTeam(id))),
      );
    }

    writeOwner(userId);
    mergedFor = userId;
  } catch {
    /* see the note above: silent on purpose, and retried on the next load */
  } finally {
    merging = false;
  }
}

function forgetMerge(): void {
  mergedFor = null;
}

/**
 * Records a team's name and crest without changing what is favourited.
 *
 * Ids adopted from the backend arrive bare -- the server stores a team id and
 * nothing else -- so a reader signing in on a new browser would see their
 * favourites listed with no crest in the header. The Favourites page resolves
 * names and logos from fixtures as it loads each team, which is exactly the
 * missing information, so it hands them back here.
 *
 * Writes only when something actually changed, because this is called from a
 * render-driven effect and an unconditional `setMeta` would emit on every pass.
 */
export function rememberTeamMeta(
  entries: Array<{ id: number; name: string; logo: string }>,
): void {
  let changed = false;
  const next: MetaMap = { ...meta };

  for (const e of entries) {
    const key = String(e.id);
    const have = next[key];
    const name = e.name || have?.name || '';
    const logo = e.logo || have?.logo || '';
    if (!name && !logo) continue;
    if (have?.name === name && have?.logo === logo) continue;
    next[key] = { name, logo };
    changed = true;
  }

  if (changed) setMeta(next);
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

export function useFavorites() {
  const favoriteTeamIds = useSyncExternalStore(subscribe, getIds, getIds);
  const metaMap = useSyncExternalStore(subscribe, getMeta, getMeta);
  const { user, loading } = useAuth();

  // `loading` matters: a null user while the session is still being read is
  // not a signed-out user, and merging on it would do nothing and then mark
  // the merge done.
  useEffect(() => {
    if (loading) return;
    if (user) void mergeWithBackend(user.id);
    else forgetMerge();
  }, [loading, user]);

  const toggleFavorite = useCallback(
    (teamId: number, teamName?: string, teamLogo?: string) => {
      const wasFavorite = ids.includes(teamId);
      const next = wasFavorite ? ids.filter((id) => id !== teamId) : [...ids, teamId];

      // Local first, always. The star responds immediately, and signed-out
      // readers never touch the network for this.
      setIds(next);

      // Keep what we were given even when removing: re-adding a team should
      // show its crest again without waiting for a page that knows it.
      if (teamName || teamLogo) {
        setMeta({
          ...meta,
          [String(teamId)]: {
            name: teamName || meta[String(teamId)]?.name || '',
            logo: teamLogo || meta[String(teamId)]?.logo || '',
          },
        });
      }

      if (!user) return;

      void queue(teamId, () =>
        (wasFavorite ? unfollowTeam(teamId) : followTeam(teamId)),
      ).catch(() => {
        // Put the list back rather than leave the screen claiming something
        // the account does not have. Read `ids` fresh: other teams may have
        // been toggled while this was in flight.
        const now = ids.includes(teamId);
        if (now !== wasFavorite) {
          setIds(wasFavorite ? [...ids, teamId] : ids.filter((id) => id !== teamId));
        }
        toast.error("Couldn't save that to your account. Try again shortly.");
      });
    },
    [user],
  );

  const isFavorite = useCallback(
    (teamId: number) => favoriteTeamIds.includes(teamId),
    [favoriteTeamIds],
  );

  /** The crest shown in the header and the tab bar: the first favourite we
   *  have a logo for. Null until the reader favourites a team from a page that
   *  passes one, which is every page that offers the control. */
  const primaryTeamLogo = useMemo(() => {
    for (const id of favoriteTeamIds) {
      const logo = metaMap[String(id)]?.logo;
      if (logo) return logo;
    }
    return null;
  }, [favoriteTeamIds, metaMap]);

  return { favoriteTeamIds, toggleFavorite, isFavorite, primaryTeamLogo };
}
