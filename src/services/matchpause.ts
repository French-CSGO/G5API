/**
 * Pause state of live matches: whether a match is paused, by whom and since
 * when, and the tactical timeouts each team has used (sent by MatchZy).
 * One row per match in match_pause.
 *
 * @module services/matchpause
 */

import { RowDataPacket } from "mysql2";
import { db } from "./db.js";
import GlobalEmitter from "../utility/emitter.js";

export type PauseType = "tactical" | "technical" | "admin" | "backup";

export interface TimeoutCount {
  used: number;
  max: number;
}

export interface TacticalTimeouts {
  team1: TimeoutCount;
  team2: TimeoutCount;
  overtime: boolean;
}

export interface PauseState {
  match_id: number;
  paused: boolean;
  /** Set while paused. */
  type: PauseType | null;
  /** "team1" / "team2" for a team pause, null for an admin or backup pause. */
  team: "team1" | "team2" | null;
  team_name: string | null;
  /** When the pause began (ISO), while paused. */
  since: string | null;
  /** Tactical timeouts used on the current map, once MatchZy has reported them. */
  tactical: TacticalTimeouts | null;
}

/** pause_type of our MatchZy ("tech") and of Get5 / official MatchZy ("technical"). */
const PAUSE_TYPES: Record<string, PauseType> = {
  tactical: "tactical",
  tech: "technical",
  technical: "technical",
  admin: "admin",
  backup: "backup"
};

function toCount(value: any): TimeoutCount | null {
  const used = Number(value?.used);
  const max = Number(value?.max);
  if (!Number.isFinite(used) || !Number.isFinite(max) || used < 0 || max < 0) return null;
  return { used: Math.trunc(used), max: Math.trunc(max) };
}

/** Validates the tactical_timeouts object of a MatchZy event. */
export function parseTacticalTimeouts(value: any): TacticalTimeouts | null {
  if (!value || typeof value !== "object") return null;
  const team1 = toCount(value.team1);
  const team2 = toCount(value.team2);
  if (!team1 || !team2) return null;
  return { team1, team2, overtime: Boolean(value.overtime) };
}

function tacticalColumns(tactical: TacticalTimeouts | null): Record<string, number | null> {
  if (!tactical) return {};
  return {
    team1_tactical_used: tactical.team1.used,
    team1_tactical_max: tactical.team1.max,
    team2_tactical_used: tactical.team2.used,
    team2_tactical_max: tactical.team2.max,
    tactical_overtime: tactical.overtime ? 1 : 0
  };
}

async function upsert(matchId: number | string, values: Record<string, any>): Promise<void> {
  const existing: RowDataPacket[] = await db.query("SELECT id FROM match_pause WHERE match_id = ?", [matchId]);
  if (existing.length) {
    await db.query("UPDATE match_pause SET ? WHERE match_id = ?", [values, matchId]);
  } else {
    await db.query("INSERT INTO match_pause SET ?", [{ paused: 0, ...values, match_id: matchId }]);
  }
}

/**
 * Records a game_paused / game_unpaused event. Returns false when it does not
 * change whether the match is paused (the end of a tactical timeout while a
 * technical pause has been called), so that nothing else is told about it.
 */
export async function recordPauseEvent(event: {
  event: string;
  matchid: number | string;
  team?: string;
  pause_type?: string;
  side?: string;
  tactical_timeouts?: unknown;
}): Promise<boolean> {
  const paused: boolean = event.event === "game_paused";
  const pauseTeam: "team1" | "team2" | null =
    event.team === "team1" || event.team === "team2" ? event.team : null;
  const match: RowDataPacket[] = await db.query(
    "SELECT team1_string, team2_string FROM `match` WHERE id = ?",
    [event.matchid]
  );
  if (!match.length) return true;
  const teamName: string =
    pauseTeam === "team1" ? match[0].team1_string : pauseTeam === "team2" ? match[0].team2_string : "Admin";
  const type: PauseType | undefined = PAUSE_TYPES[String(event.pause_type)];

  const values: Record<string, any> = {
    paused: paused ? 1 : 0,
    pause_type: event.pause_type ?? null,
    team_paused: teamName,
    pause_team: pauseTeam,
    side: event.side ?? null,
    ...tacticalColumns(parseTacticalTimeouts(event.tactical_timeouts))
  };
  if (paused) {
    values.paused_at = new Date();
  } else {
    // An unpause of another pause than the one in progress (they can overlap for a moment) does not end it.
    const current: RowDataPacket[] = await db.query(
      "SELECT paused, pause_type FROM match_pause WHERE match_id = ?",
      [event.matchid]
    );
    const currentType: PauseType | undefined = PAUSE_TYPES[current[0]?.pause_type];
    if (current[0]?.paused && type && currentType && currentType !== type) {
      await recordTacticalTimeouts(event.matchid, event.tactical_timeouts);
      return false;
    }
    values.paused_at = null;
  }
  await upsert(event.matchid, values);
  return true;
}

/** Records the tactical timeouts used by each team (MatchZy tactical_timeouts event). */
export async function recordTacticalTimeouts(matchId: number | string, value: unknown): Promise<boolean> {
  const tactical: TacticalTimeouts | null = parseTacticalTimeouts(value);
  if (!tactical) return false;
  await upsert(matchId, tacticalColumns(tactical));
  return true;
}

/** A map went live: a pause left over from before (e.g. a map change while paused) is over. */
export async function clearPause(matchId: number | string): Promise<void> {
  const cleared: any = await db.query(
    "UPDATE match_pause SET paused = 0, paused_at = NULL WHERE match_id = ? AND paused = 1",
    [matchId]
  );
  if (cleared.affectedRows) GlobalEmitter.emit("matchUpdate");
}

/**
 * A map ended (or the series): a pause does not carry over, and the timeouts
 * of the next map are reported by MatchZy once it is live.
 */
export async function resetPauseState(matchId: number | string): Promise<void> {
  await db.query(
    "UPDATE match_pause SET paused = 0, paused_at = NULL, team1_tactical_used = NULL, team1_tactical_max = NULL, " +
      "team2_tactical_used = NULL, team2_tactical_max = NULL, tactical_overtime = NULL WHERE match_id = ?",
    [matchId]
  );
}

function toState(row: RowDataPacket): PauseState {
  const paused: boolean = Boolean(row.paused);
  const tactical: TacticalTimeouts | null =
    row.team1_tactical_max != null && row.team2_tactical_max != null
      ? {
          team1: { used: row.team1_tactical_used ?? 0, max: row.team1_tactical_max },
          team2: { used: row.team2_tactical_used ?? 0, max: row.team2_tactical_max },
          overtime: Boolean(row.tactical_overtime)
        }
      : null;
  return {
    match_id: row.match_id,
    paused,
    type: paused ? PAUSE_TYPES[row.pause_type] ?? null : null,
    team: paused && (row.pause_team === "team1" || row.pause_team === "team2") ? row.pause_team : null,
    team_name: paused ? row.team_paused ?? null : null,
    since: paused && row.paused_at ? new Date(row.paused_at).toISOString() : null,
    tactical
  };
}

/** Pause state of the live matches (not finished, not cancelled). */
export async function getPauseStates(): Promise<PauseState[]> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT mp.* FROM match_pause mp JOIN `match` m ON m.id = mp.match_id " +
      "WHERE m.end_time IS NULL AND (m.cancelled IS NULL OR m.cancelled = 0)"
  );
  return rows.map(toState);
}
