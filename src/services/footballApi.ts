import { Match, League, LeagueMatches, MatchEvent, MatchStats, TeamLineup, LineupPlayer, MatchPlayerData } from "@/types/football";
import { normalizeTeamName } from "@/utils/teamNames";

const API_BASE_URL = '/api';

// In-memory cache with TTL
const apiCache = new Map<string, { data: any; expiry: number }>();

function getCached(key: string): any | null {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiry) {
    apiCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key: string, data: any, ttlMs: number) {
  apiCache.set(key, { data, expiry: Date.now() + ttlMs });
  if (apiCache.size > 200) {
    const oldest = apiCache.keys().next().value;
    if (oldest) apiCache.delete(oldest);
  }
}

export async function callApi(endpoint: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams({ endpoint, ...params }).toString();
  const cacheKey = query;
  const isLive = params.live === "all";
  // Near-real-time for stats that change during matches; modest cache for static-ish data
  const liveStat = endpoint === "standings" || endpoint.startsWith("players/") || endpoint === "teams/statistics";
  const ttl = isLive ? 20_000 : liveStat ? 30_000 : 300_000;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${API_BASE_URL}/football?${query}`, {
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`API error: ${response.status}`);
    const data = await response.json();
    const result = data.response || [];
    setCache(cacheKey, result, ttl);
    return result;
  } finally {
    clearTimeout(timeoutId);
  }
}

function mapStatus(short: string): Match["status"] {
  const map: Record<string, Match["status"]> = {
    "1H": "1H", "2H": "2H", "HT": "HT", "FT": "FT",
    "NS": "NS", "LIVE": "LIVE", "PEN": "PEN", "AET": "AET",
    "PST": "PST", "CANC": "CANC", "ET": "LIVE", "BT": "LIVE",
    "P": "PEN", "SUSP": "PST", "INT": "LIVE", "ABD": "CANC",
  };
  return map[short] || "NS";
}

function mapMinute(status: string, elapsed: number | null, extra: number | null): string | undefined {
  if (status === "HT") return "HT";
  if (status === "FT" || status === "AET" || status === "PEN") return undefined;
  if (status === "NS") return undefined;
  if (elapsed === null) return undefined;
  if (extra) return `${elapsed}+${extra}'`;
  return `${elapsed}'`;
}

function mapTeam(team: any): Match["homeTeam"] {
  return {
    id: team.id,
    name: normalizeTeamName(team.name),
    shortName: normalizeTeamName(team.name).length > 3 ? team.name.substring(0, 3).toUpperCase() : team.name.toUpperCase(),
    logo: team.logo,
  };
}

function mapFixtureToMatch(fixture: any): Match {
  const f = fixture.fixture;
  const t = fixture.teams;
  const g = fixture.goals;
  const l = fixture.league;
  const statusShort = f.status?.short || "NS";
  // A match known only from its report has a day and no kick-off time.
  const dayOnly = f.date?.length === 10;

  return {
    id: f.id,
    homeTeam: mapTeam(t.home),
    awayTeam: mapTeam(t.away),
    homeScore: g.home,
    awayScore: g.away,
    penaltyHome: fixture.score?.penalty?.home ?? null,
    penaltyAway: fixture.score?.penalty?.away ?? null,
    homeWinner: t.home?.winner ?? null,
    awayWinner: t.away?.winner ?? null,
    status: mapStatus(statusShort),
    minute: mapMinute(statusShort, f.status?.elapsed, f.status?.extra),
    date: dayOnly ? f.date : f.date ? new Date(f.date).toLocaleDateString("en-CA") : "", // YYYY-MM-DD in local TZ
    time: f.date && !dayOnly ? new Date(f.date).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "",
    league: {
      id: l.id,
      name: l.name,
      country: l.country,
      logo: l.logo,
      season: l.season,
    },
  };
}

function mapStats(stats: any[]): MatchStats | undefined {
  if (!stats || stats.length < 2) return undefined;
  const home = stats[0]?.statistics || [];
  const away = stats[1]?.statistics || [];

  const getStat = (arr: any[], type: string): number => {
    const s = arr.find((s: any) => s.type === type);
    if (!s) return 0;
    const val = s.value;
    if (typeof val === "string" && val.includes("%")) return parseInt(val);
    return parseInt(val) || 0;
  };

  return {
    possession: [getStat(home, "Ball Possession"), getStat(away, "Ball Possession")],
    shots: [getStat(home, "Total Shots"), getStat(away, "Total Shots")],
    shotsOnTarget: [getStat(home, "Shots on Goal"), getStat(away, "Shots on Goal")],
    corners: [getStat(home, "Corner Kicks"), getStat(away, "Corner Kicks")],
    fouls: [getStat(home, "Fouls"), getStat(away, "Fouls")],
    offsides: [getStat(home, "Offsides"), getStat(away, "Offsides")],
  };
}

function mapLineup(lineup: any): TeamLineup | undefined {
  if (!lineup) return undefined;
  return {
    formation: lineup.formation || '',
    startXI: (lineup.startXI || []).map((p: any) => ({
      id: p.player?.id || 0,
      name: p.player?.name || 'Unknown',
      number: p.player?.number || 0,
      pos: p.player?.pos || '',
      grid: p.player?.grid || undefined,
    })),
    substitutes: (lineup.substitutes || []).map((p: any) => ({
      id: p.player?.id || 0,
      name: p.player?.name || 'Unknown',
      number: p.player?.number || 0,
      pos: p.player?.pos || '',
    })),
    coach: { id: lineup.coach?.id || 0, name: lineup.coach?.name || 'Unknown', photo: lineup.coach?.photo },
  };
}

// ---- Public API functions ----

export async function fetchLiveMatches(): Promise<Match[]> {
  try {
    const data = await callApi("fixtures", { live: "all" });
    return data.map(mapFixtureToMatch);
  } catch (err) {
    console.error("Failed to fetch live matches:", err);
    return [];
  }
}

export async function fetchMatchesByDate(date: string): Promise<Match[]> {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const [data, wcData] = await Promise.all([
      // All leagues, in the viewer's local timezone
      callApi("fixtures", { date, timezone: tz }),
      // World Cup: also fetch the OFFICIAL (US Eastern) slate for this date so
      // the full matchday is always visible regardless of viewer timezone
      callApi("fixtures", { date, league: "1", season: "2026", timezone: "America/New_York" }).catch(() => []),
    ]);
    let matches = data.map(mapFixtureToMatch).filter((m: Match) => m.date === date);
    const wcOfficial = (wcData || []).map(mapFixtureToMatch);
    const ids = new Set(matches.map((m: Match) => m.id));
    matches = [...matches, ...wcOfficial.filter((m: Match) => !ids.has(m.id))];
    return matches;
  } catch (err) {
    console.error("Failed to fetch matches by date:", err);
    return [];
  }
}

// All recent World Cup matches (for match reports — independent of timezone date drift)
export async function fetchRecentWorldCupMatches(): Promise<Match[]> {
  try {
    const data = await callApi("fixtures", { league: "1", season: "2026", timezone: "America/New_York" });
    return (Array.isArray(data) ? data : []).map(mapFixtureToMatch);
  } catch (err) {
    console.error("Failed to fetch WC matches:", err);
    return [];
  }
}

// One shared in-flight aggregate fetch per fixture so fetchMatchDetails and
// fetchMatchPlayers (called together) cost a single HTTP request, not two.
const _aggInflight = new Map<number, Promise<any>>();
async function fetchMatchAggregateFromServer(fixtureId: number): Promise<any | null> {
  const existing = _aggInflight.get(fixtureId);
  if (existing) return existing;
  const p = (async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/match?id=${fixtureId}`, {
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      // brief share window so the paired calls coalesce, then clear
      setTimeout(() => _aggInflight.delete(fixtureId), 2000);
    }
  })();
  _aggInflight.set(fixtureId, p);
  return p;
}

export async function fetchMatchDetails(fixtureId: number): Promise<Match | null> {
  try {
    // Single aggregated request. The server keeps this cache-only for users (the
    // background poller refreshes live matches), so match views never trigger
    // upstream API calls — the old 4-endpoint fan-out burned ~100 calls/hour per
    // watched live fixture and exhausted the daily quota on busy matchdays.
    const agg = await fetchMatchAggregateFromServer(fixtureId);
    if (!agg) return null;
    const fixtures = agg.fixture?.response || [];
    const events = agg.events?.response || [];
    const stats = agg.stats?.response || [];
    const lineups = agg.lineups?.response || [];

    if (!fixtures.length) return null;

    const match = mapFixtureToMatch(fixtures[0]);
    const homeTeamId = fixtures[0].teams.home.id;

    if (events.length > 0) {
      match.events = events
        .map((e: any, i: number) => {
          let type: MatchEvent["type"] | null = null;
          if (e.type === "Goal") {
            if (e.detail === "Missed Penalty") return null;
            type = "goal";
          } else if (e.type === "Card") {
            if (e.detail?.includes("Yellow")) type = "yellow_card";
            else if (e.detail?.includes("Red")) type = "red_card";
          } else if (e.type === "subst") {
            type = "substitution";
          }
          if (!type) return null;
          return {
            id: i, type,
            minute: e.time?.elapsed || 0,
            extraMinute: e.time?.extra || undefined,
            team: (e.team?.id === homeTeamId ? "home" : "away") as "home" | "away",
            playerName: e.player?.name || "Unknown",
            assistName: e.assist?.name || undefined,
            detail: e.detail || undefined,
            comments: e.comments || undefined,
          };
        })
        .filter((e): e is MatchEvent => e !== null);
    }

    match.stats = mapStats(stats);

    if (lineups && lineups.length >= 2) {
      const homeLineup = mapLineup(lineups[0]);
      const awayLineup = mapLineup(lineups[1]);
      if (homeLineup && awayLineup) {
        match.lineups = { home: homeLineup, away: awayLineup };
      }
    }

    return match;
  } catch (err) {
    console.error("Failed to fetch match details:", err);
    return null;
  }
}

export async function fetchMatchPlayers(fixtureId: number): Promise<MatchPlayerData[]> {
  try {
    const agg = await fetchMatchAggregateFromServer(fixtureId);
    const data = agg?.players?.response || [];
    if (!data || !data.length) return [];
    return data.map((team: any) => ({
      teamId: team.team.id,
      teamName: team.team.name,
      players: team.players.map((p: any) => {
        const s = p.statistics?.[0] || {};
        return {
          id: p.player.id, name: p.player.name, photo: p.player.photo,
          number: s.games?.number || 0, position: s.games?.position || '',
          rating: s.games?.rating || null, minutes: s.games?.minutes || null,
          captain: s.games?.captain || false, substitute: s.games?.substitute || false,
          goals: s.goals?.total || 0, assists: s.goals?.assists || 0,
          yellowCards: s.cards?.yellow || 0, redCards: s.cards?.red || 0,
          saves: s.goals?.saves || null, shots: s.shots?.total || null,
          shotsOn: s.shots?.on || null, passes: s.passes?.total || null,
          passAccuracy: s.passes?.accuracy || null, tackles: s.tackles?.total || null,
          duels: s.duels?.total || null, duelsWon: s.duels?.won || null,
          dribbles: s.dribbles?.attempts || null, dribblesSuccess: s.dribbles?.success || null,
        };
      }),
    }));
  } catch (err) {
    console.error("Failed to fetch match players:", err);
    return [];
  }
}

export async function fetchHeadToHead(team1Id: number, team2Id: number): Promise<Match[]> {
  try {
    const data = await callApi("fixtures/headtohead", { h2h: `${team1Id}-${team2Id}`, last: "10" });
    return data.map(mapFixtureToMatch);
  } catch (err) {
    console.error("Failed to fetch H2H:", err);
    return [];
  }
}

export interface SearchResult {
  teams: { id: number; name: string; logo: string; country: string }[];
  matches: Match[];
  selectedTeamId: number | null;
}

export async function searchTeamsAndLeagues(query: string, teamId?: number): Promise<SearchResult> {
  try {
    // If a specific team is requested, get last 3 results + next 3 fixtures
    if (teamId) {
      const [lastMatches, nextMatches] = await Promise.all([
        callApi("fixtures", { team: String(teamId), last: "3" }),
        callApi("fixtures", { team: String(teamId), next: "3" }),
      ]);
      const matches = [...lastMatches.map(mapFixtureToMatch), ...nextMatches.map(mapFixtureToMatch)];
      return { teams: [], matches, selectedTeamId: teamId };
    }

    // Search for teams
    let teams = await callApi("teams", { search: query });
    
    // If no results and query has multiple words, try each word
    if (!teams.length && query.includes(' ')) {
      const words = query.split(/\s+/).filter(w => w.length >= 3);
      for (const word of words) {
        teams = await callApi("teams", { search: word });
        if (teams.length) break;
      }
    }

    // Map all matched teams (up to 12)
    const q = query.toLowerCase();
    const mappedTeams = teams.slice(0, 12).map((t: any) => ({
      id: t.team?.id,
      name: t.team?.name || 'Unknown',
      logo: t.team?.logo || '',
      country: t.venue?.country || t.team?.country || '',
    })).filter((t: any) => t.id)
    .sort((a: any, b: any) => {
      const aStarts = a.name.toLowerCase().startsWith(q);
      const bStarts = b.name.toLowerCase().startsWith(q);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      // Within same group, sort by name length (shorter = more relevant)
      return a.name.length - b.name.length;
    });

    return { teams: mappedTeams, matches: [], selectedTeamId: null };
  } catch (err) {
    console.error("Search failed:", err);
    return { teams: [], matches: [], selectedTeamId: null };
  }
}

// Top league IDs for prioritization
export const TOP_LEAGUE_IDS = [1, 39, 2, 140, 135, 78, 61, 3, 94, 88, 307, 253];

export const TOP_LEAGUES = [
  { id: 1, name: 'FIFA World Cup', country: 'World' },
  { id: 39, name: 'Premier League', country: 'England' },
  { id: 2, name: 'Champions League', country: 'World' },
  { id: 140, name: 'La Liga', country: 'Spain' },
  { id: 135, name: 'Serie A', country: 'Italy' },
  { id: 78, name: 'Bundesliga', country: 'Germany' },
  { id: 61, name: 'Ligue 1', country: 'France' },
  { id: 3, name: 'Europa League', country: 'World' },
  { id: 45, name: 'FA Cup', country: 'England' },
  { id: 48, name: 'League Cup', country: 'England' },
  { id: 143, name: 'Copa del Rey', country: 'Spain' },
  { id: 137, name: 'Coppa Italia', country: 'Italy' },
  { id: 81, name: 'DFB Pokal', country: 'Germany' },
  { id: 66, name: 'Coupe de France', country: 'France' },
  { id: 848, name: 'Conference League', country: 'World' },
  { id: 94, name: 'Primeira Liga', country: 'Portugal' },
  { id: 88, name: 'Eredivisie', country: 'Netherlands' },
  { id: 307, name: 'Saudi Pro League', country: 'Saudi Arabia' },
  { id: 253, name: 'MLS', country: 'USA' },
];

export const CUP_LEAGUE_IDS = [2, 3, 848, 45, 48, 143, 137, 81, 66, 1, 4, 5, 6, 9, 15, 16];

const TOURNAMENT_SEASONS: Record<number, number[]> = {
  1:  [2026, 2022, 2018, 2014, 2010],
  4:  [2024, 2020, 2016, 2012, 2008],
  9:  [2024, 2021, 2019, 2016, 2015],
  5:  [2025, 2023, 2021, 2019, 2017],
  6:  [2025, 2023, 2021, 2019, 2017],
  15: [2023, 2019, 2015, 2011],
  16: [2024, 2021, 2019, 2017],
};

export function isSingleYearTournament(leagueId: number): boolean {
  return leagueId in TOURNAMENT_SEASONS;
}

export function getCurrentSeason(leagueId?: number): number {
  if (leagueId && TOURNAMENT_SEASONS[leagueId]) {
    return TOURNAMENT_SEASONS[leagueId][0];
  }
  const now = new Date();
  return now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
}

export function getSeasonOptions(leagueId?: number): number[] {
  if (leagueId && TOURNAMENT_SEASONS[leagueId]) {
    return TOURNAMENT_SEASONS[leagueId];
  }
  const current = getCurrentSeason();
  return [current, current - 1, current - 2, current - 3];
}

export function formatSeason(season: number, leagueId?: number): string {
  if (leagueId && isSingleYearTournament(leagueId)) {
    return String(season);
  }
  return season + '/' + String(season + 1).slice(-2);
}

// ---- Stats API functions ----

export interface StandingTeam {
  rank: number;
  team: { id: number; name: string; logo: string };
  points: number;
  goalsDiff: number;
  played: number;
  win: number;
  draw: number;
  lose: number;
  goalsFor: number;
  goalsAgainst: number;
  form: string;
  group?: string;
}

export interface LeagueInfo {
  id: number;
  name: string;
  type: string;
  logo: string;
  country: string;
  countryFlag: string | null;
  seasons: number[];
}

/**
 * A competition's own details.
 *
 * Standings carry the table and nothing about the competition itself, and the
 * hard-coded list in LeagueFilter covers a dozen leagues out of the hundreds
 * a match report can mention. A league page for the Coupe de France has to be
 * able to name it.
 */
export async function fetchLeagueInfo(leagueId: number): Promise<LeagueInfo | null> {
  try {
    const data = await callApi("leagues", { id: String(leagueId) });
    const row = data?.[0];
    if (!row?.league?.id) return null;
    const seasons = Array.isArray(row.seasons)
      ? row.seasons.map((s: any) => Number(s?.year)).filter((y: number) => Number.isFinite(y))
      : [];
    return {
      id: row.league.id,
      name: row.league.name,
      type: row.league.type ?? '',
      logo: row.league.logo ?? `https://media.api-sports.io/football/leagues/${leagueId}.png`,
      country: row.country?.name ?? '',
      countryFlag: row.country?.flag ?? null,
      seasons: seasons.sort((a: number, b: number) => b - a),
    };
  } catch {
    return null;
  }
}

export async function fetchStandings(leagueId: number, season: number): Promise<StandingTeam[]> {
  try {
    const data = await callApi("standings", { league: String(leagueId), season: String(season) });
    if (!data.length) return [];
    const standings = data[0]?.league?.standings;
    if (!standings || !standings.length) return [];
    const isCup = CUP_LEAGUE_IDS.includes(leagueId);
    if (isCup && standings.length > 1) {
      const seen = new Set<number>();
      const allTeams: StandingTeam[] = [];
      standings.forEach((group, groupIdx) => {
        // Determine this block's group label
        const rawLabel = (group[0]?.group || '').trim();
        const lower = rawLabel.toLowerCase();
        // Skip aggregate / ranking blocks that re-list teams already in their groups
        // (e.g. "3rd Placed Teams", "Best third", "Ranking of ..."). These cause
        // duplicate teams + phantom extra "groups".
        const isAggregateBlock = !rawLabel ||
          lower.includes('third') || lower.includes('3rd') ||
          lower.includes('rank') || lower.includes('best') ||
          lower.includes('place') || !/group\s+[a-l]\b/i.test(lower);
        if (isAggregateBlock) return; // ignore — only keep real Group A–L blocks
        const label = rawLabel;
        group.forEach((s) => {
          if (seen.has(s.team.id)) return; // never list a team twice
          seen.add(s.team.id);
          allTeams.push({
            rank: s.rank,
            team: { id: s.team.id, name: normalizeTeamName(s.team.name), logo: s.team.logo },
            points: s.points, goalsDiff: s.goalsDiff, played: s.all.played,
            win: s.all.win, draw: s.all.draw, lose: s.all.lose,
            goalsFor: s.all.goals.for, goalsAgainst: s.all.goals.against,
            form: s.form || '',
            group: label,
          });
        });
      });
      return allTeams;
    }
    return standings[0].map((s) => ({
      rank: s.rank,
      team: { id: s.team.id, name: normalizeTeamName(s.team.name), logo: s.team.logo },
      points: s.points, goalsDiff: s.goalsDiff, played: s.all.played,
      win: s.all.win, draw: s.all.draw, lose: s.all.lose,
      goalsFor: s.all.goals.for, goalsAgainst: s.all.goals.against,
      form: s.form || '',
    }));
  } catch (err) {
    console.error("Failed to fetch standings:", err);
    return [];
  }
}

export interface PlayerStat {
  rank: number;
  player: { id: number; name: string; photo: string };
  team: { id: number; name: string; logo: string };
  goals: number;
  penalties: number;
  assists: number;
  yellowCards: number;
  redCards: number;
  shots: number;
  shotsOnTarget: number;
  dribbles: number;
  dribblesWon: number;
  fouls: number;
  keyPasses: number;
  passes: number;
  passAccuracy: number;
  tackles: number;
}

function mapPlayerStat(p: any, index: number): PlayerStat {
  const stats = p.statistics?.[0] || {};
  return {
    rank: index + 1,
    player: { id: p.player.id, name: p.player.name, photo: p.player.photo },
    team: { id: stats.team?.id || 0, name: stats.team?.name || '', logo: stats.team?.logo || '' },
    goals: stats.goals?.total || 0,
    penalties: stats.penalty?.scored || 0,
    assists: stats.goals?.assists || 0,
    yellowCards: stats.cards?.yellow || 0,
    redCards: stats.cards?.red || 0,
    shots: stats.shots?.total || 0,
    shotsOnTarget: stats.shots?.on || 0,
    dribbles: stats.dribbles?.attempts || 0,
    dribblesWon: stats.dribbles?.success || 0,
    fouls: stats.fouls?.committed || 0,
    keyPasses: stats.passes?.key || 0,
    passes: stats.passes?.total || 0,
    passAccuracy: stats.passes?.accuracy || 0,
    tackles: stats.tackles?.total || 0,
  };
}

// For the World Cup, the upstream topscorers aggregate lags hours behind finished
// matches. We compute it server-side from real match events instead.
let wcStatsCache: { data: any; expiry: number } | null = null;
async function fetchWorldCupTopStats(): Promise<any> {
  if (wcStatsCache && Date.now() < wcStatsCache.expiry) return wcStatsCache.data;
  const res = await fetch(`${API_BASE_URL}/wc-topstats`, { headers: { 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error(`WC stats error: ${res.status}`);
  const data = await res.json();
  wcStatsCache = { data, expiry: Date.now() + 30_000 };
  return data;
}

function mapComputedStat(p: any, index: number): PlayerStat {
  return {
    rank: index + 1,
    player: { id: p.player?.id, name: p.player?.name, photo: p.player?.photo },
    team: { id: p.team?.id || 0, name: p.team?.name || '', logo: p.team?.logo || '' },
    goals: p.goals || 0, penalties: p.penalties || 0, assists: p.assists || 0,
    yellowCards: p.yellow || 0, redCards: p.red || 0,
    shots: 0, shotsOnTarget: 0, dribbles: 0, dribblesWon: 0, fouls: 0,
    keyPasses: 0, passes: 0, passAccuracy: 0, tackles: 0,
  };
}

export async function fetchTopScorers(leagueId: number, season: number): Promise<PlayerStat[]> {
  try {
    if (leagueId === 1) {
      const s = await fetchWorldCupTopStats();
      if (s?.topscorers?.length) return s.topscorers.map(mapComputedStat);
      // fall through to aggregate if compute is empty
    }
    const data = await callApi("players/topscorers", { league: String(leagueId), season: String(season) });
    return data.map(mapPlayerStat);
  } catch (err) {
    console.error("Failed to fetch top scorers:", err);
    return [];
  }
}

export async function fetchTopAssists(leagueId: number, season: number): Promise<PlayerStat[]> {
  try {
    if (leagueId === 1) {
      const s = await fetchWorldCupTopStats();
      if (s?.topassists?.length) return s.topassists.map(mapComputedStat);
    }
    const data = await callApi("players/topassists", { league: String(leagueId), season: String(season) });
    return data.map(mapPlayerStat);
  } catch (err) {
    console.error("Failed to fetch top assists:", err);
    return [];
  }
}

export async function fetchTopYellowCards(leagueId: number, season: number): Promise<PlayerStat[]> {
  try {
    if (leagueId === 1) {
      const s = await fetchWorldCupTopStats();
      if (s?.topyellowcards?.length) return s.topyellowcards.map(mapComputedStat);
    }
    const data = await callApi("players/topyellowcards", { league: String(leagueId), season: String(season) });
    return data.map(mapPlayerStat);
  } catch (err) {
    console.error("Failed to fetch top yellow cards:", err);
    return [];
  }
}

export async function fetchTopRedCards(leagueId: number, season: number): Promise<PlayerStat[]> {
  try {
    if (leagueId === 1) {
      const s = await fetchWorldCupTopStats();
      if (s?.topredcards?.length) return s.topredcards.map(mapComputedStat);
    }
    const data = await callApi("players/topredcards", { league: String(leagueId), season: String(season) });
    return data.map(mapPlayerStat);
  } catch (err) {
    console.error("Failed to fetch top red cards:", err);
    return [];
  }
}

export async function fetchTeamsInLeague(leagueId: number, season: number): Promise<{ id: number; name: string; logo: string }[]> {
  try {
    const data = await callApi("teams", { league: String(leagueId), season: String(season) });
    return data.map((t: any) => ({ id: t.team.id, name: normalizeTeamName(t.team.name), logo: t.team.logo }));
  } catch (err) {
    console.error("Failed to fetch teams:", err);
    return [];
  }
}

export interface TeamStatSummary {
  team: { id: number; name: string; logo: string };
  form: string;
  fixtures: { played: number; wins: number; draws: number; losses: number };
  fixturesHome: { played: number; wins: number; draws: number; losses: number };
  fixturesAway: { played: number; wins: number; draws: number; losses: number };
  goals: { for: number; against: number };
  goalsHome: { for: number; against: number };
  goalsAway: { for: number; against: number };
  cleanSheets: number;
  failedToScore: number;
  penalty: { scored: number; missed: number };
  biggestWin: { home: string; away: string };
  biggestStreak: { wins: number; draws: number; loses: number };
  goalsAvgPerGame: number;
}

export async function fetchTeamStatistics(teamId: number, leagueId: number, season: number): Promise<TeamStatSummary | null> {
  try {
    const data = await callApi("teams/statistics", { team: String(teamId), league: String(leagueId), season: String(season) });
    if (!data) return null;
    const played = data.fixtures?.played?.total || 1;
    return {
      team: { id: data.team?.id || teamId, name: data.team?.name || '', logo: data.team?.logo || '' },
      form: data.form || '',
      fixtures: {
        played: data.fixtures?.played?.total || 0,
        wins: data.fixtures?.wins?.total || 0,
        draws: data.fixtures?.draws?.total || 0,
        losses: data.fixtures?.loses?.total || 0,
      },
      fixturesHome: {
        played: data.fixtures?.played?.home || 0,
        wins: data.fixtures?.wins?.home || 0,
        draws: data.fixtures?.draws?.home || 0,
        losses: data.fixtures?.loses?.home || 0,
      },
      fixturesAway: {
        played: data.fixtures?.played?.away || 0,
        wins: data.fixtures?.wins?.away || 0,
        draws: data.fixtures?.draws?.away || 0,
        losses: data.fixtures?.loses?.away || 0,
      },
      goals: {
        for: data.goals?.for?.total?.total || 0,
        against: data.goals?.against?.total?.total || 0,
      },
      goalsHome: {
        for: data.goals?.for?.total?.home || 0,
        against: data.goals?.against?.total?.home || 0,
      },
      goalsAway: {
        for: data.goals?.for?.total?.away || 0,
        against: data.goals?.against?.total?.away || 0,
      },
      cleanSheets: data.clean_sheet?.total || 0,
      failedToScore: data.failed_to_score?.total || 0,
      penalty: {
        scored: data.penalty?.scored?.total || 0,
        missed: data.penalty?.missed?.total || 0,
      },
      biggestWin: {
        home: data.biggest?.wins?.home || '',
        away: data.biggest?.wins?.away || '',
      },
      biggestStreak: {
        wins: data.biggest?.streak?.wins || 0,
        draws: data.biggest?.streak?.draws || 0,
        loses: data.biggest?.streak?.loses || 0,
      },
      goalsAvgPerGame: (data.goals?.for?.total?.total || 0) / played,
    };
  } catch (err) {
    console.error("Failed to fetch team statistics:", err);
    return null;
  }
}

export async function fetchLeagueFixtures(leagueId: number, season: number, round?: string): Promise<Match[]> {
  try {
    const params: Record<string, string> = { league: String(leagueId), season: String(season) };
    if (round) params.round = round;
    const data = await callApi("fixtures", params);
    return data.map(mapFixtureToMatch);
  } catch (err) {
    console.error("Failed to fetch league fixtures:", err);
    return [];
  }
}

export async function fetchLeagueRounds(leagueId: number, season: number): Promise<string[]> {
  try {
    const data = await callApi("fixtures/rounds", { league: String(leagueId), season: String(season) });
    return data || [];
  } catch (err) {
    console.error("Failed to fetch rounds:", err);
    return [];
  }
}

// ─── Team Profile ───────────────────────────────────────────────────────────

export interface TeamInfo {
  id: number;
  name: string;
  logo: string;
  country: string;
  founded: number | null;
  venue: { name: string; city: string; capacity: number | null; image: string | null };
}

export interface SquadPlayer {
  id: number;
  name: string;
  photo: string;
  age: number | null;
  number: number | null;
  position: string;
  nationality: string;
}

export async function fetchTeamInfo(teamId: number): Promise<TeamInfo | null> {
  try {
    const data = await callApi("teams", { id: String(teamId) });
    if (!data?.length) return null;
    const t = data[0];
    return {
      id: t.team?.id || teamId,
      name: t.team?.name || '',
      logo: t.team?.logo || '',
      country: t.team?.country || '',
      founded: t.team?.founded || null,
      venue: {
        name: t.venue?.name || '',
        city: t.venue?.city || '',
        capacity: t.venue?.capacity || null,
        image: t.venue?.image || null,
      },
    };
  } catch (err) {
    console.error("Failed to fetch team info:", err);
    return null;
  }
}

export async function fetchSquad(teamId: number): Promise<SquadPlayer[]> {
  try {
    const data = await callApi("players/squads", { team: String(teamId) });
    if (!data?.length || !data[0]?.players) return [];
    return data[0].players.map((p: any) => ({
      id: p.id || 0,
      name: p.name || '',
      photo: p.photo || '',
      age: p.age || null,
      number: p.number || null,
      position: p.position || 'Unknown',
      nationality: p.nationality || '',
    }));
  } catch (err) {
    console.error("Failed to fetch squad:", err);
    return [];
  }
}

export async function fetchTeamFixtures(teamId: number, last?: number, next?: number): Promise<Match[]> {
  try {
    const matches: Match[] = [];
    if (last) {
      const data = await callApi("fixtures", { team: String(teamId), last: String(last) });
      matches.push(...data.map(mapFixtureToMatch));
    }
    if (next) {
      const data = await callApi("fixtures", { team: String(teamId), next: String(next) });
      matches.push(...data.map(mapFixtureToMatch));
    }
    return matches;
  } catch (err) {
    console.error("Failed to fetch team fixtures:", err);
    return [];
  }
}

// ─── Player Comparison ──────────────────────────────────────────────────────

export interface PlayerProfile {
  id: number;
  name: string;
  firstname: string;
  lastname: string;
  photo: string;
  age: number;
  nationality: string;
  height: string;
  weight: string;
  team: { id: number; name: string; logo: string };
  position: string;
  stats: {
    appearances: number;
    minutes: number;
    goals: number;
    assists: number;
    rating: string;
    shots: number;
    shotsOn: number;
    passes: number;
    passAccuracy: number;
    keyPasses: number;
    dribbles: number;
    dribblesSuccess: number;
    tackles: number;
    interceptions: number;
    duelsWon: number;
    foulsDrawn: number;
    foulsCommitted: number;
    yellowCards: number;
    redCards: number;
    penaltyScored: number;
    penaltyMissed: number;
  };
}

export async function searchPlayers(query: string): Promise<{ id: number; name: string; photo: string; team: string; teamLogo: string }[]> {
  try {
    // API-Football players search needs league param
    // Search top leagues sequentially — stop when we find results
    const topLeagueIds = [39, 140, 135, 78, 61, 2, 3];

    for (const leagueId of topLeagueIds) {
      try {
        const data = await callApi("players", { search: query, league: String(leagueId), season: String(getCurrentSeason(leagueId)) });
        if (data?.length) {
          // These rows cover only the league searched, so someone who has left it
          // still carries his old club. The profile knows where he is now.
          const found = data.slice(0, 10).filter((p: any) => p.player?.id);
          return Promise.all(found.map(async (p: any) => {
            const team = (await fetchPlayerProfile(p.player.id))?.team || p.statistics?.[0]?.team;
            return {
              id: p.player.id,
              name: p.player.name || '',
              photo: p.player.photo || '',
              team: team?.name || '',
              teamLogo: team?.logo || '',
            };
          }));
        }
      } catch {}
    }

    return [];
  } catch {
    return [];
  }
}

// `season` defaulted to a literal 2025, so from July 2026 every player profile
// on the site described the player's PREVIOUS club: Enzo Fernandez as Chelsea,
// Bradley Barcola as PSG, Estevao Willian as Palmeiras. Nothing was stale in
// the cache or at the provider -- we were asking about the wrong year.
// getCurrentSeason already exists in this file and rolls over in July, which is
// when the European season the provider numbers by actually starts.
export async function fetchPlayerProfile(playerId: number, season: number = getCurrentSeason()): Promise<PlayerProfile | null> {
  try {
    const data = await callApi("players", { id: String(playerId), season: String(season) });
    if (!data?.length) return null;
    const p = data[0];
    // One statistics entry per COMPETITION, in the provider's own order, which
    // is not "club first". Taking [0] is arbitrary, and taking the entry with
    // the most appearances is worse than it looks: the provider files World
    // Cup qualification and the finals under a single entry, so Enzo
    // Fernandez's Argentina row carries ~15 appearances against ~13 in the
    // Premier League, and the country wins on volume. A reader asking which
    // club he plays for does not mean Argentina.
    //
    // International competitions carry country "World" -- the same convention
    // TOP_LEAGUES in this file already records for the World Cup, the
    // Champions League, the Europa League and the Conference League. So the
    // club is chosen from domestic entries, with appearances deciding between
    // them, and a player with nothing domestic falls back to the whole list
    // rather than showing no club at all.
    const stats: any[] = Array.isArray(p.statistics) ? p.statistics : [];
    const domestic = stats.filter((e: any) => (e?.league?.country ?? '') !== 'World');
    const pool: any[] = domestic.length > 0 ? domestic : stats;
    const s = pool.reduce(
      (best, cur) => ((cur?.games?.appearences ?? 0) > (best?.games?.appearences ?? 0) ? cur : best),
      pool[0]
    ) || {};

    // A transfer splits the league season in two. Enzo Fernandez has a
    // Manchester City Premier League row (10 appearances, 672 minutes) and a
    // Chelsea one (1, 25), and showing only the first drops the part of the
    // season he played before moving. FotMob and Sofascore both report 12
    // matches and 779 minutes for him -- the whole league season, badged with
    // the club he is at now -- and those are the numbers a reader checks us
    // against.
    //
    // So the shirt comes from `s`, the entry he played most for, while the
    // counting totals come from every entry in that same
    // competition. Rating, position and pass accuracy are an average, a label
    // and a percentage: not summable, so they stay as `s` reports them.
    const sameLeague = pool.filter((e: any) => e?.league?.id === s?.league?.id);
    const sum = (pick: (e: any) => number | undefined | null): number =>
      sameLeague.reduce((n: number, e: any) => n + (pick(e) ?? 0), 0);

    // Most appearances names the old club for weeks after a transfer. When the
    // season holds more than one club, the squad lists say which he is at now.
    const clubs = domestic.map((e: any) => e.team).filter((t: any) => t?.id && t.name !== p.player?.nationality);
    let team = s.team;
    if (new Set(clubs.map((t: any) => t.id)).size > 1) {
      const squads: any[] = await callApi("players/squads", { player: String(playerId) }).catch(() => []);
      const now = clubs.filter((t: any) => squads.some((q: any) => q.team?.id === t.id));
      if (now.length && !now.some((t: any) => t.id === team?.id)) team = now[0];
    }
    return {
      id: p.player?.id || playerId,
      name: p.player?.name || '',
      firstname: p.player?.firstname || '',
      lastname: p.player?.lastname || '',
      photo: p.player?.photo || '',
      age: p.player?.age || 0,
      nationality: p.player?.nationality || '',
      height: p.player?.height || '',
      weight: p.player?.weight || '',
      team: { id: team?.id || 0, name: team?.name || '', logo: team?.logo || '' },
      position: s.games?.position || '',
      stats: {
        appearances: sum((e) => e.games?.appearences),
        minutes: sum((e) => e.games?.minutes),
        goals: sum((e) => e.goals?.total),
        assists: sum((e) => e.goals?.assists),
        rating: s.games?.rating || '0',
        shots: sum((e) => e.shots?.total),
        shotsOn: sum((e) => e.shots?.on),
        passes: sum((e) => e.passes?.total),
        passAccuracy: parseInt(s.passes?.accuracy || '0'),
        keyPasses: sum((e) => e.passes?.key),
        dribbles: sum((e) => e.dribbles?.attempts),
        dribblesSuccess: sum((e) => e.dribbles?.success),
        tackles: sum((e) => e.tackles?.total),
        interceptions: sum((e) => e.tackles?.interceptions),
        duelsWon: sum((e) => e.duels?.won),
        foulsDrawn: sum((e) => e.fouls?.drawn),
        foulsCommitted: sum((e) => e.fouls?.committed),
        yellowCards: sum((e) => e.cards?.yellow),
        redCards: sum((e) => e.cards?.red),
        penaltyScored: sum((e) => e.penalty?.scored),
        penaltyMissed: sum((e) => e.penalty?.missed),
      },
    };
  } catch {
    return null;
  }
}

export function getMatchesGroupedByLeague(matches: Match[]): LeagueMatches[] {
  const groups = new Map<number, LeagueMatches>();
  for (const match of matches) {
    if (!groups.has(match.league.id)) {
      groups.set(match.league.id, { league: match.league, matches: [] });
    }
    groups.get(match.league.id)!.matches.push(match);
  }

  const all = Array.from(groups.values());
  all.sort((a, b) => {
    const aIdx = TOP_LEAGUE_IDS.indexOf(a.league.id);
    const bIdx = TOP_LEAGUE_IDS.indexOf(b.league.id);
    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
    if (aIdx !== -1) return -1;
    if (bIdx !== -1) return 1;
    return a.league.name.localeCompare(b.league.name);
  });
  return all;
}

export function formatDate(date: Date): string {
  return date.toLocaleDateString("en-CA"); // YYYY-MM-DD in local timezone
}

// ─── Aggregated Homepage Data (single server call) ──────────────────────────

export interface HomepageData {
  liveMatches: Match[];
  todayMatches: Match[];
  scorers: { league: string; scorers: PlayerStat[] }[];
  standings: { league: string; teams: { rank: number; name: string; logo: string; pts: number; played: number; gd: number }[] }[];
}

const LEAGUE_NAMES: Record<number, string> = { 1: 'World Cup 2026', 39: 'Premier League', 140: 'La Liga', 135: 'Serie A', 78: 'Bundesliga', 61: 'Ligue 1' };

export async function fetchHomepageData(): Promise<HomepageData> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12_000);
    let res;
    try {
      res = await fetch(`${API_BASE_URL}/homepage`, {
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    const data = await res.json();

    const liveMatches = (data.live?.response || []).map(mapFixtureToMatch);
    const todayMatches = (data.today?.response || []).map(mapFixtureToMatch);
    const wcActive = !!data.worldCupActive;

    const scorers: HomepageData['scorers'] = [];
    const standings: HomepageData['standings'] = [];

    if (wcActive) {
      // ── Top scorers: computed from real WC match events (not the lagging aggregate) ──
      const wcScorers = data.wcScorers || [];
      if (wcScorers.length > 0) {
        scorers.push({
          league: 'World Cup 2026',
          scorers: wcScorers.slice(0, 5).map((p: any) => ({
            player: { id: p.player?.id, name: p.player?.name, photo: p.player?.photo },
            team: { id: p.team?.id, name: p.team?.name, logo: p.team?.logo },
            goals: p.goals || 0,
            assists: p.assists || 0,
          })),
        });
      }

      // ── Standings: show WC as proper GROUP tables, never mixed with other leagues ──
      const blocks = data.wcStandings?.response?.[0]?.league?.standings || [];
      // Keep only real Group A–L blocks (dedupe handled by the group label)
      const groupBlocks = blocks.filter((g: any) => {
        const label = (g?.[0]?.group || '').toLowerCase();
        return /group\s+[a-l]\b/i.test(label);
      });
      for (const g of groupBlocks.slice(0, 12)) {
        const label = g[0]?.group || 'Group';
        standings.push({
          league: `World Cup · ${label}`,
          teams: g.slice(0, 4).map((t: any) => ({
            rank: t.rank,
            name: t.team?.name || '',
            logo: t.team?.logo || '',
            pts: t.points || 0,
            played: t.all?.played || 0,
            gd: t.goalsDiff || 0,
          })),
        });
      }
    } else {
      // ── Off-tournament: domestic league scorers + standings ──
      for (const [idStr, val] of Object.entries(data.scorers || {})) {
        const id = parseInt(idStr);
        const resp = (val as any)?.response || [];
        if (resp.length > 0) {
          scorers.push({
            league: LEAGUE_NAMES[id] || `League ${id}`,
            scorers: resp.slice(0, 5).map((p: any) => ({
              player: { id: p.player?.id, name: p.player?.name, photo: p.player?.photo },
              team: { id: p.statistics?.[0]?.team?.id, name: p.statistics?.[0]?.team?.name, logo: p.statistics?.[0]?.team?.logo },
              goals: p.statistics?.[0]?.goals?.total || 0,
              assists: p.statistics?.[0]?.goals?.assists || 0,
            })),
          });
        }
      }
      for (const [idStr, val] of Object.entries(data.standings || {})) {
        const id = parseInt(idStr);
        const block = (val as any)?.response?.[0]?.league?.standings?.[0] || [];
        if (block.length > 0) {
          standings.push({
            league: LEAGUE_NAMES[id] || `League ${id}`,
            teams: block.slice(0, 5).map((t: any) => ({
              rank: t.rank,
              name: t.team?.name || '',
              logo: t.team?.logo || '',
              pts: t.points || 0,
              played: t.all?.played || 0,
              gd: t.goalsDiff || 0,
            })),
          });
        }
      }
    }

    return { liveMatches, todayMatches, scorers, standings };
  } catch (err) {
    console.error('Failed to fetch homepage data:', err);
    return { liveMatches: [], todayMatches: [], scorers: [], standings: [] };
  }
}

export function getToday(): string {
  return formatDate(new Date());
}

export function getTomorrow(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return formatDate(d);
}

export function getYesterday(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return formatDate(d);
}

export function getDateLabel(dateStr: string): string {
  const today = getToday();
  const tomorrow = getTomorrow();
  const yesterday = getYesterday();

  if (dateStr === today) return 'Today';
  if (dateStr === tomorrow) return 'Tomorrow';
  if (dateStr === yesterday) return 'Yesterday';

  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}

export function getDateRange(): string[] {
  const dates: string[] = [];
  for (let i = -1; i <= 5; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    dates.push(formatDate(d));
  }
  return dates;
}