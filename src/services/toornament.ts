/** Reports of the matches to Toornament.
 * @module services/toornament
 */
import fetch, { Response } from "node-fetch";
import { RowDataPacket } from "mysql2";
import { db } from "../services/db.js";
import { getSetting } from "./settings.js";
import { ToornamentTokenResponse } from "../types/toornament/ToornamentTokenResponse.js";
import { ToornamentMatch } from "../types/toornament/ToornamentMatch.js";
import { ToornamentParticipant } from "../types/toornament/ToornamentParticipant.js";
import { ToornamentGame } from "../types/toornament/ToornamentGame.js";
import { ToornamentTournament } from "../types/toornament/ToornamentTournament.js";

type ToornamentResult = "win" | "loss" | "draw" | null;
/** Result of a series: null while it is played, or when it was stopped before its end. */
export type SeriesOutcome = "team1" | "team2" | "draw" | null;

interface ResolvedMatch {
  id: string;
  /** Whether our team1 is the first opponent of the Toornament match. */
  team1First: boolean;
}

/** The tests replace it with a local server. */
export const API_URL: string = process.env.TOORNAMENT_API_URL ?? "https://api.toornament.com";
const REQUEST_TIMEOUT_MS = 15000;
/** A token is renewed a little before it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

let cachedToken: { clientId: string; token: string; expiresAt: number } | null = null;
/** Toornament match of each match in progress, so that it is not looked for at every round. */
const resolvedMatches: Map<string, ResolvedMatch> = new Map();
/** Last data sent for each game and match, so that the same data is not sent twice. */
const sentPayloads: Map<string, string> = new Map();
/** The reports of a match are sent one after the other. */
const reportQueues: Map<string, Promise<void>> = new Map();
const pendingLiveReports: Set<string> = new Set();

/** Déduit le nombre de maps (max_maps) d'un objet `format` Toornament (match ou stage), sinon null. */
export function maxMapsFromFormat(fmt: any): number | null {
  if (fmt?.type === "best_of" && fmt.options?.nb_match_sets) {
    return fmt.options.nb_match_sets;
  } else if (fmt?.type === "single_set") {
    return 1;
  }
  return null;
}

/** MatchZy sends the winner "none" both for a draw and for a match stopped by an admin: it is only a draw when every
 * map was played to its end.
 */
export async function getSeriesOutcome(
  matchId: number | string,
  maxMaps: number,
  winner: string | null | undefined
): Promise<SeriesOutcome> {
  if (winner === "team1" || winner === "team2") return winner;
  if (winner == null) return null;
  const ended: RowDataPacket[] = await db.query(
    "SELECT COUNT(*) AS cnt FROM map_stats WHERE match_id = ? AND end_time IS NOT NULL",
    [matchId]
  );
  return Number(ended[0].cnt) >= (Number(maxMaps) || 1) ? "draw" : null;
}

/** Token of the organizer API, kept until it expires. */
export async function getToornamentToken(): Promise<string> {
  const clientId: string = getSetting("toornament.clientId");
  const clientSecret: string = getSetting("toornament.clientSecret");
  if (!clientId || !clientSecret || !getSetting("toornament.apiKey")) {
    throw new Error("Missing Toornament credentials in settings");
  }
  if (cachedToken?.clientId === clientId && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  const response: Response = await fetch(`${API_URL}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "organizer:admin organizer:view organizer:result organizer:participant"
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const data = await response.json() as ToornamentTokenResponse;
  if (!data.access_token) throw new Error("Toornament Auth Failed");
  cachedToken = {
    clientId,
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 - TOKEN_MARGIN_MS
  };
  return data.access_token;
}

/** Calls the organizer API. The token is renewed once if it is refused. */
async function callToornament(
  path: string,
  options: { body?: object; range?: string } = {},
  isRetry: boolean = false
): Promise<Response> {
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${await getToornamentToken()}`,
    "x-api-key": getSetting("toornament.apiKey"),
    "Content-Type": "application/json"
  };
  if (options.range) headers["Range"] = options.range;
  const response: Response = await fetch(`${API_URL}/organizer/v2${path}`, {
    method: options.body ? "PATCH" : "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (response.status === 401 && !isRetry) {
    cachedToken = null;
    return callToornament(path, options, true);
  }
  return response;
}

/** Reads every page of a list. */
async function listAll<T>(path: string, unit: string, pageSize: number): Promise<T[]> {
  const items: T[] = [];
  for (;;) {
    const response = await callToornament(path, { range: `${unit}=${items.length}-${items.length + pageSize - 1}` });
    if (!response.ok) throw new Error(`Toornament: HTTP ${response.status}`);
    const page = await response.json() as T[];
    items.push(...page);
    const total = Number(response.headers.get("Content-Range")?.split("/")[1]);
    if (!page.length || !(items.length < total)) return items;
  }
}

/** ID of a tournament given as "t:ID", its ID or the URL of one of its pages. Null when there is none. */
export function parseTournamentId(value: string): string | null {
  const text: string = String(value ?? "").trim().replace(/^t:/, "").trim();
  if (/^\d+$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.hostname !== "toornament.com" && !url.hostname.endsWith(".toornament.com")) return null;
  const parts: string[] = url.pathname.split("/");
  const id: string | undefined = parts[parts.indexOf("tournaments") + 1];
  return parts.includes("tournaments") && /^\d+$/.test(id ?? "") ? id : null;
}

/** Whether a tournament is one of Counter-Strike 2. */
export function isCs2Tournament(tournament: ToornamentTournament): boolean {
  return /counter[-_ ]?strike[-_ ]?2|^cs[-_ ]?2$/i.test(tournament.discipline ?? "");
}

/** Tournaments of the Toornament application, the latest first. */
export async function listTournaments(): Promise<ToornamentTournament[]> {
  return listAll<ToornamentTournament>("/tournaments?sort=scheduled_desc", "tournaments", 50);
}

/** Matches of a tournament that are not started, in the order of the bracket. */
export async function listPendingMatches(tournamentId: string): Promise<any[]> {
  return listAll<any>(
    `/matches?tournament_ids=${encodeURIComponent(tournamentId)}&statuses=pending&sort=structure`,
    "matches",
    100
  );
}

/** Teams registered in a tournament. */
export async function listParticipants(tournamentId: string): Promise<ToornamentParticipant[]> {
  return listAll<ToornamentParticipant>(
    `/participants?tournament_ids=${encodeURIComponent(tournamentId)}`,
    "participants",
    50
  );
}

/** Maps of a match with their score. Null when the match is not one of the tournament. */
export async function listMatchGames(tournamentId: string, matchId: string): Promise<ToornamentGame[] | null> {
  const path = `/matches/${encodeURIComponent(matchId)}`;
  const response = await callToornament(path);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Toornament: HTTP ${response.status}`);
  const match = await response.json() as ToornamentMatch;
  if (String(match.tournament_id) !== tournamentId) return null;
  return listAll<ToornamentGame>(`${path}/games`, "games", 50);
}

/** Sends the first body that Toornament accepts: some disciplines have no `map` property. */
async function patchToornament(path: string, bodies: object[]): Promise<void> {
  const key: string = path;
  const payload: string = JSON.stringify(bodies[0]);
  if (sentPayloads.get(key) === payload) return;
  let response: Response | null = null;
  for (const body of bodies) {
    response = await callToornament(path, { body });
    if (response.status !== 400) break;
  }
  if (!response!.ok) {
    throw new Error(`HTTP ${response!.status} for ${path}: ${(await response!.text()).substring(0, 300)}`);
  }
  sentPayloads.set(key, payload);
}

/** Finds the Toornament match of a match: the one it was created from, else the open match between its two teams. */
async function resolveMatch(
  tournamentId: string,
  matchId: string,
  toornamentId: string | null,
  team1Id: string,
  team2Id: string
): Promise<ResolvedMatch | null> {
  const known = resolvedMatches.get(matchId);
  if (known) return known;
  const hasBothTeams = (match: ToornamentMatch): boolean => {
    const ids: string[] = (match.opponents ?? []).map((opp) => String(opp.participant?.id ?? ""));
    return ids.includes(team1Id) && ids.includes(team2Id);
  };
  let target: ToornamentMatch | undefined;
  if (toornamentId) {
    const response = await callToornament(`/matches/${encodeURIComponent(toornamentId)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status} for match ${toornamentId}`);
    const linked = await response.json() as ToornamentMatch;
    if (hasBothTeams(linked)) target = linked;
  } else {
    const response = await callToornament(
      `/matches?tournament_ids=${tournamentId}&participant_ids=${team1Id},${team2Id}` +
        "&statuses=pending,running&sort=structure",
      { range: "matches=0-99" }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status} for the matches of tournament ${tournamentId}`);
    const open = (await response.json() as ToornamentMatch[]).filter(hasBothTeams);
    if (open.length) {
      // The teams can meet several times: leave out the matches that belong to another match of ours.
      const taken: RowDataPacket[] = await db.query(
        "SELECT toornament_id FROM `match` WHERE toornament_id IN (?) AND id <> ?",
        [open.map((match) => match.id), matchId]
      );
      const takenIds: Set<string> = new Set(taken.map((row) => String(row.toornament_id)));
      target = open.find((match) => !takenIds.has(String(match.id)));
    }
  }
  if (!target) {
    console.warn(`[Toornament] No match found for match ${matchId} with its 2 teams`);
    return null;
  }
  const resolved: ResolvedMatch = {
    id: String(target.id),
    team1First: String(target.opponents[0].participant?.id) === team1Id
  };
  resolvedMatches.set(matchId, resolved);
  return resolved;
}

/** Maps of the series that are already known, in order: the picks of the veto, or the maps set without a veto. */
async function getPlannedMaps(matchId: string, match: RowDataPacket, maxMaps: number): Promise<string[]> {
  const pool: string[] = String(match.veto_mappool ?? "").split(/[\s,]+/).filter(Boolean);
  const vetoes: RowDataPacket[] = await db.query(
    "SELECT map, pick_or_veto FROM veto WHERE match_id = ? ORDER BY id",
    [matchId]
  );
  const picks: string[] = vetoes.filter((v) => v.pick_or_veto === "pick").map((v) => v.map);
  if (!picks.length && match.skip_veto) return pool.slice(0, maxMaps);
  return picks.slice(0, maxMaps);
}

/** Forgets what is known of the Toornament match of a match: it is over, or no longer linked. */
export function forgetToornamentMatch(matchId: number | string): void {
  const key: string = String(matchId);
  const resolved = resolvedMatches.get(key);
  if (!resolved) return;
  resolvedMatches.delete(key);
  const path = `/matches/${encodeURIComponent(resolved.id)}`;
  for (const sent of [...sentPayloads.keys()]) {
    if (sent === path || sent.startsWith(`${path}/`)) sentPayloads.delete(sent);
  }
}

async function reportMatch(tournamentId: string, matchId: string, winner: string | null): Promise<void> {
  const matches: RowDataPacket[] = await db.query(
    "SELECT team1_id, team2_id, max_maps, skip_veto, veto_mappool, toornament_id, toornament_unlinked, end_time, cancelled " +
      "FROM `match` WHERE id = ?",
    [matchId]
  );
  const match = matches[0];
  if (!match || match.toornament_unlinked) return;
  // A round that arrives late must not reopen a match whose result was sent.
  if (winner === null && (match.end_time || match.cancelled)) return;

  const teams: RowDataPacket[] = await db.query(
    "SELECT id, challonge_team_id FROM team WHERE id IN (?, ?)",
    [match.team1_id, match.team2_id]
  );
  const participantOf = (teamId: number): string | null => {
    const id = teams.find((team) => team.id == teamId)?.challonge_team_id;
    return id ? String(id) : null;
  };
  const team1Id = participantOf(match.team1_id);
  const team2Id = participantOf(match.team2_id);
  if (!team1Id || !team2Id) {
    console.warn(`[Toornament] A team of match ${matchId} has no Toornament participant`);
    return;
  }
  const target = await resolveMatch(
    tournamentId,
    matchId,
    match.toornament_id ? String(match.toornament_id) : null,
    team1Id,
    team2Id
  );
  if (!target) return;
  const matchPath = `/matches/${encodeURIComponent(target.id)}`;

  const maxMaps: number = Number(match.max_maps) || 1;
  const outcome: SeriesOutcome = await getSeriesOutcome(matchId, maxMaps, winner);
  const maps: RowDataPacket[] = await db.query(
    "SELECT map_name, team1_score, team2_score, map_number, winner, end_time FROM map_stats WHERE match_id = ? ORDER BY map_number ASC",
    [matchId]
  );
  const planned: string[] = await getPlannedMaps(matchId, match, maxMaps);

  /** Opponents in the order of Toornament. */
  const opponents = (score1: number, score2: number, result: SeriesOutcome): object[] => {
    const resultOf = (team: "team1" | "team2"): ToornamentResult =>
      result === null || result === "draw" ? result : result === team ? "win" : "loss";
    const both = [
      { score: score1, result: resultOf("team1") },
      { score: score2, result: resultOf("team2") }
    ];
    return target.team1First ? both : both.reverse();
  };
  /** A game that cannot be updated must not prevent the update of the others and of the match. */
  const updateGame = async (index: number, bodies: object[]): Promise<void> => {
    try {
      await patchToornament(`${matchPath}/games/${index + 1}`, bodies);
    } catch (err) {
      console.error(`[Toornament] Game ${index + 1} of match ${matchId}: ${(err as Error).message}`);
    }
  };

  let team1Maps = 0;
  let team2Maps = 0;
  for (const map of maps) {
    let result: SeriesOutcome = null;
    if (map.winner != null && map.winner == match.team1_id) result = "team1";
    else if (map.winner != null && map.winner == match.team2_id) result = "team2";
    else if (map.end_time) result = "draw";
    if (result === "team1") team1Maps++;
    if (result === "team2") team2Maps++;
    const score = { opponents: opponents(map.team1_score ?? 0, map.team2_score ?? 0, result) };
    const status = result === null ? "running" : "completed";
    const mapName = map.map_name || planned[map.map_number];
    await updateGame(map.map_number, [
      { status, ...score, ...(mapName && { properties: { map: mapName } }) },
      { status, ...score },
      score
    ]);
  }
  for (let index = 0; index < planned.length; index++) {
    if (maps.some((map) => map.map_number === index)) continue;
    await updateGame(index, [{ properties: { map: planned[index] } }]);
  }

  // The score of a BO1 is the one of its map, otherwise the number of maps won.
  const isSingleMap: boolean = maxMaps === 1;
  await patchToornament(matchPath, [{
    opponents: opponents(
      isSingleMap ? maps[0]?.team1_score ?? 0 : team1Maps,
      isSingleMap ? maps[0]?.team2_score ?? 0 : team2Maps,
      outcome
    )
  }]);
}

/** Reports a match to Toornament: the score of every map, round by round, then the result of the series.
 * It never throws. The reports of a match are sent in order, and the rounds that end while one is waiting share it.
 * @param {string} tournamentId - The Toornament tournament.
 * @param {number | string} match_id - The internal ID of the match.
 * @param {string | null} [winner = null] - Winner sent by the game server at the end of the series, null before that.
 */
export default function update_toornament_match(
  tournamentId: string,
  match_id: number | string,
  winner: string | null = null
): Promise<void> {
  const key: string = String(match_id);
  const isLive: boolean = winner === null;
  const last: Promise<void> = reportQueues.get(key) ?? Promise.resolve();
  if (isLive) {
    if (pendingLiveReports.has(key)) return last;
    pendingLiveReports.add(key);
  }
  const report: Promise<void> = last.then(async () => {
    if (isLive) pendingLiveReports.delete(key);
    try {
      await reportMatch(tournamentId, key, winner);
    } catch (err) {
      console.error(`[Toornament] Match ${key}: ${(err as Error).message}`);
    }
    if (!isLive) forgetToornamentMatch(key);
    if (reportQueues.get(key) === report) reportQueues.delete(key);
  });
  reportQueues.set(key, report);
  return report;
}
