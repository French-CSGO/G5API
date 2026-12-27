/**
 * Reservation of game servers for matches.
 */
import { db } from "./db.js";

/** Body of the 409 answer when another match holds the server. */
export const SERVER_IN_USE = {
  code: "SERVER_IN_USE",
  message: "This server is already used by another match. Please select a different server."
};

/** Reserves a game server. The check and the reservation are a single UPDATE,
 * so two matches created at the same time cannot both get the same server.
 * @param {number | string} serverId - The ID of the game server.
 * @returns true if the server was free and is now reserved.
 */
export async function claimServer(serverId: number | string): Promise<boolean> {
  const result: any = await db.query(
    "UPDATE game_server SET in_use = 1 WHERE id = ? AND (in_use IS NULL OR in_use = 0)",
    [serverId]
  );
  return Boolean(result?.affectedRows);
}

/** Gives a game server back. Never throws, so it can be used while handling another error.
 * @param {number | string} serverId - The ID of the game server.
 */
export async function releaseServer(serverId: number | string): Promise<void> {
  try {
    await db.query("UPDATE game_server SET in_use = 0 WHERE id = ?", [serverId]);
  } catch (err) {
    console.error(`Could not release server ${serverId}: ${(err as Error).toString()}`);
  }
}
