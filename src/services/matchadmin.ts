/** Tools for the admins of a match: complete deletion, end of its link with Toornament, move to another server.
 * @module services/matchadmin
 */
import config from "config";
import { existsSync } from "fs";
import { rm } from "fs/promises";
import path from "path";
import { RowDataPacket } from "mysql2";
import { db } from "./db.js";
import { getShutdownDelay, isEnabled as pterodactylEnabled, startAndWait, stopAfterDelay } from "./pterodactyl.js";
import { claimServer, releaseServer, SERVER_IN_USE } from "./serverreservation.js";
import { forgetToornamentMatch } from "./toornament.js";
import GameServer from "../utility/serverrcon.js";

export class MatchAdminError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

/** Tables with a match_id, children first. Most foreign keys only empty it when the match is deleted. */
const LINKED_TABLES = [
  "match_bomb_plants",
  "player_stat_extras",
  "player_stats",
  "veto_side",
  "veto",
  "veto_session",
  "map_stats", // with map_stats_ot and map_round
  "match_pause",
  "match_cvar",
  "match_spectator",
  "match_audit"
] as const;

/** Deletes a finished, cancelled or forfeited match with its stats, vetoes, pauses, demos and stored backups. */
export async function deleteFinishedMatch(matchId: number): Promise<void> {
  const matches: RowDataPacket[] = await db.query(
    "SELECT cancelled, forfeit, end_time FROM `match` WHERE id = ?",
    [matchId]
  );
  if (!matches.length) throw new MatchAdminError(404, "No match found.");
  const { cancelled, forfeit, end_time } = matches[0];
  if (!cancelled && !forfeit && end_time == null) {
    throw new MatchAdminError(403, "Cannot delete match as it is not cancelled.");
  }
  const demos: RowDataPacket[] = await db.query(
    "SELECT DISTINCT demoFile FROM map_stats WHERE match_id = ? AND demoFile IS NOT NULL AND demoFile <> ''",
    [matchId]
  );
  await db.transaction(async (query) => {
    for (const table of LINKED_TABLES) await query(`DELETE FROM ${table} WHERE match_id = ?`, [matchId]);
    await query("UPDATE obs_slot SET match_id = NULL WHERE match_id = ?", [matchId]);
    await query("DELETE FROM `match` WHERE id = ?", [matchId]);
  });
  forgetToornamentMatch(matchId);

  // The files go last: one left behind is harmless, a match without its files is not.
  const removeFile = async (target: string): Promise<void> => {
    try {
      await rm(target, { recursive: true, force: true });
    } catch (err) {
      console.error(`Could not remove ${target}: ${(err as Error).message}`);
    }
  };
  for (const { demoFile } of demos) {
    const name = String(demoFile);
    if (!/^[\w\- ][\w\-. ]*\.(zip|dem)$/i.test(name)) continue;
    const users: RowDataPacket[] = await db.query("SELECT id FROM map_stats WHERE demoFile = ? LIMIT 1", [name]);
    if (!users.length) await removeFile(path.join("public/demos", name));
  }
  await removeFile(path.join("public/backups", String(Number(matchId))));
}

/** Whether the results of a match go to a Toornament tournament. */
export async function isLinkedToToornament(matchId: number | string): Promise<boolean> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT m.id FROM `match` m JOIN season s ON s.id = m.season_id " +
      "WHERE m.id = ? AND m.toornament_unlinked = 0 AND s.is_challonge = 1 AND s.challonge_url LIKE 't:%'",
    [matchId]
  );
  return rows.length > 0;
}

/** The results of the match no longer go to Toornament, and its Toornament match can be created again. */
export async function unlinkFromToornament(matchId: number): Promise<void> {
  if (!(await isLinkedToToornament(matchId))) {
    throw new MatchAdminError(409, "The match is not linked to Toornament.");
  }
  await db.query("UPDATE `match` SET toornament_id = NULL, toornament_unlinked = 1 WHERE id = ?", [matchId]);
  forgetToornamentMatch(matchId);
}

/** Name of a backup of the match stored on the API, or null if there is none with this name. */
function getStoredBackup(matchId: number, backupFile: string): string | null {
  if (!/^[\w\-. ]+$/.test(backupFile) || /^\.+$/.test(backupFile)) return null;
  const name: string = path.basename(backupFile);
  return existsSync(path.join("public/backups", String(matchId), name)) ? name : null;
}

type ServerConnection = Pick<
  GameServer,
  "isServerAlive" | "isGet5Available" | "endMatchForServerMove" | "restoreBackupFromURL" | "prepareGet5Match"
>;
const connectTo = (row: RowDataPacket): ServerConnection =>
  new GameServer(row.ip_string, row.port, row.rcon_password);

/** Whether the server has a match. It does not answer for a few seconds when the restore changes the map. */
async function hasMatchLoaded(server: ServerConnection, retryDelayMs: number = 3000): Promise<boolean> {
  const maxTries = 6;
  for (let attempt = 1; ; attempt++) {
    try {
      return !(await server.isGet5Available());
    } catch (err) {
      if (attempt === maxTries) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

/** Moves a match to another server and loads it there, from a backup stored on the API or from the start.
 * Nothing changes on the current server until the new one is reserved and ready.
 * @param {number} matchId - The match, which must not be finished.
 * @param {number} serverId - The new server, or the current one to restore a backup on it.
 * @param {string | null} backupFile - The backup to restore, null to load the match from the start.
 * @param {Function} [connect] - Connection to a game server, replaced by the tests.
 * @returns The message to show, and whether the new server loaded the match.
 */
export async function moveMatchToServer(
  matchId: number,
  serverId: number,
  backupFile: string | null,
  connect: (row: RowDataPacket) => ServerConnection = connectTo
): Promise<{ message: string; loaded: boolean }> {
  const matches: RowDataPacket[] = await db.query("SELECT server_id, api_key FROM `match` WHERE id = ?", [matchId]);
  if (!matches.length) throw new MatchAdminError(404, "No match found.");
  const oldServerId: number | null = matches[0].server_id;
  const servers: RowDataPacket[] = await db.query(
    "SELECT id, ip_string, port, rcon_password, pterodactyl_id FROM game_server WHERE id IN (?)",
    [[serverId, oldServerId ?? serverId]]
  );
  const newRow = servers.find((row) => row.id == serverId);
  const oldRow = servers.find((row) => row.id == oldServerId);
  if (!newRow) throw new MatchAdminError(404, "Server not found.");
  const backup: string | null = backupFile ? getStoredBackup(matchId, backupFile) : null;
  if (backupFile && !backup) throw new MatchAdminError(412, "Backup name invalid.");
  const isMoving: boolean = oldServerId != serverId;
  if (!isMoving && !backup) throw new MatchAdminError(412, "The match is already on this server.");

  if (isMoving && !(await claimServer(serverId))) {
    throw new MatchAdminError(409, SERVER_IN_USE.message, SERVER_IN_USE.code);
  }
  const newServer = connect(newRow);
  try {
    if (pterodactylEnabled() && newRow.pterodactyl_id) {
      await startAndWait(newRow.pterodactyl_id, newRow.ip_string, newRow.port, newRow.rcon_password);
    }
    const isReady: boolean = isMoving ? await newServer.isGet5Available() : await newServer.isServerAlive();
    if (!isReady) throw new Error("not ready");
    // Starting a server can take minutes: the match may have ended meanwhile.
    const stillPlayed: RowDataPacket[] = await db.query(
      "SELECT id FROM `match` WHERE id = ? AND end_time IS NULL AND IFNULL(cancelled, 0) = 0 AND IFNULL(forfeit, 0) = 0",
      [matchId]
    );
    if (!stillPlayed.length) throw new MatchAdminError(422, "Match is already finished.");
    if (isMoving) await db.query("UPDATE `match` SET server_id = ? WHERE id = ?", [serverId, matchId]);
  } catch (err) {
    if (isMoving) await releaseServer(serverId);
    if (err instanceof MatchAdminError) throw err;
    console.error(`Match ${matchId} not moved to server ${serverId}: ${(err as Error).message}`);
    throw new MatchAdminError(
      412,
      "The new server does not answer, or already has a match loaded. The match stays on its current server."
    );
  }

  // The match belongs to the new server from here on: the old one is given back whatever it answers.
  if (isMoving && oldRow) {
    await connect(oldRow).endMatchForServerMove().catch(() => false);
    if (pterodactylEnabled() && oldRow.pterodactyl_id) {
      // As at the end of a match: given back once stopped, so that no match starts on it meanwhile.
      const delay: number = getShutdownDelay();
      stopAfterDelay(oldRow.pterodactyl_id, delay);
      setTimeout(() => releaseServer(oldRow.id), delay);
    } else await releaseServer(oldRow.id);
  }

  const apiURL: string = config.get("server.apiURL");
  let loaded: boolean;
  try {
    if (backup) {
      await newServer.restoreBackupFromURL(`${apiURL}/backups/${matchId}/${encodeURIComponent(backup)}`);
      // The plugin only answers with a translated text: check that it has the match.
      loaded = await hasMatchLoaded(newServer);
    } else {
      loaded = await newServer.prepareGet5Match(`${apiURL}/matches/${matchId}/config`, matches[0].api_key);
    }
  } catch (err) {
    console.error(`Match ${matchId} not loaded on server ${serverId}: ${(err as Error).message}`);
    loaded = false;
  }
  const what: string = backup ? `backup ${backup}` : "the match";
  return {
    loaded,
    message: loaded
      ? `Match moved: ${what} is loaded on the new server.`
      : `The match is now on the new server, but it did not load ${what}. Restore a backup or restart the match.`
  };
}
