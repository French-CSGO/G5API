/** TeamSpeak of the teams: the talk power needed to speak in their channels follows their match.
 * It is set with channeladdperm, which notifies nobody, unlike channeledit.
 * @module services/teamspeak
 */
import { TeamSpeak } from "ts3-nodejs-library";
import { RowDataPacket } from "mysql2";
import { db } from "./db.js";
import Utils from "../utility/utils.js";

export const TS_POWER = {
  /** Round being played. */
  LIVE: 45,
  /** Between the rounds, tactical pause, and out of the matches. */
  FREEZE: 35,
  /** Technical or admin pause. */
  TECH: 55
} as const;

export interface TeamSpeakChannel {
  id: number;
  name: string;
  /** "Parent / Child". */
  path: string;
}

/** Talk powers to set on each server, by channel: only the last one asked for a channel is sent. */
const pending: Map<number, Map<number, number>> = new Map();
/** Talk power last set on each channel ("server:channel"). */
const current: Map<string, number> = new Map();
const running: Map<number, Promise<void>> = new Map();

async function withTeamSpeak<T>(server: RowDataPacket, run: (ts: TeamSpeak) => Promise<T>): Promise<T> {
  if (!server.password) throw new Error(`no password set for "${server.name}" (settings, TeamSpeak)`);
  const ts: TeamSpeak = await TeamSpeak.connect({
    host: server.host,
    queryport: server.query_port,
    serverport: server.voice_port,
    username: server.login,
    password: Utils.decrypt(server.password) ?? "",
    nickname: "G5API"
  });
  // Without a listener, a connection lost here would stop the API.
  ts.on("error", (err) => console.error(`[TS3] ${server.name}: ${err.message}`));
  try {
    return await run(ts);
  } finally {
    await ts.quit().catch(() => ts.forceQuit());
  }
}

async function sendPending(serverId: number): Promise<void> {
  let powers: Map<number, number> | undefined;
  while ((powers = pending.get(serverId))?.size) {
    pending.delete(serverId);
    const batch = powers;
    try {
      const servers: RowDataPacket[] = await db.query("SELECT * FROM teamspeak_server WHERE id = ?", [serverId]);
      if (!servers.length) return;
      await withTeamSpeak(servers[0], async (ts) => {
        for (const [cid, permvalue] of batch) {
          try {
            await ts.execute("channeladdperm", { cid, permsid: "i_client_needed_talk_power", permvalue });
            current.set(`${serverId}:${cid}`, permvalue);
          } catch (err) {
            console.error(`[TS3] ${servers[0].name}, channel ${cid}: ${(err as Error).message}`);
          }
        }
      });
    } catch (err) {
      console.error(`[TS3] ${(err as Error).message}`);
    }
  }
}

/** Sets the talk power needed in the channels of both teams of a match. Never throws, and does not wait for TeamSpeak:
 * the game server must not wait for it. */
export async function setMatchTalkPower(matchId: number | string, power: number): Promise<void> {
  try {
    const teams: RowDataPacket[] = await db.query(
      "SELECT t.ts_server_id, t.ts_channel_id FROM `match` m JOIN team t ON t.id IN (m.team1_id, m.team2_id) " +
        "WHERE m.id = ? AND t.ts_server_id IS NOT NULL AND t.ts_channel_id IS NOT NULL",
      [matchId]
    );
    for (const { ts_server_id: serverId, ts_channel_id: channelId } of teams) {
      const waiting = pending.get(serverId);
      if (!waiting?.has(channelId) && !running.has(serverId) && current.get(`${serverId}:${channelId}`) === power) continue;
      pending.set(serverId, (waiting ?? new Map()).set(channelId, power));
      if (!running.has(serverId)) {
        running.set(serverId, sendPending(serverId).finally(() => running.delete(serverId)));
      }
    }
  } catch (err) {
    console.error(`[TS3] Match ${matchId}: ${(err as Error).message}`);
  }
}

/** Channels of a server, with their parents in their path. */
export async function listTeamSpeakChannels(server: RowDataPacket): Promise<TeamSpeakChannel[]> {
  const channels = await withTeamSpeak(server, (ts) => ts.channelList());
  const byId = new Map(channels.map((channel) => [String(channel.cid), channel]));
  return channels.map((channel) => {
    const names: string[] = [channel.name];
    let parent = byId.get(String(channel.pid));
    while (parent && names.length < 20) {
      names.unshift(parent.name);
      parent = byId.get(String(parent.pid));
    }
    return { id: Number(channel.cid), name: channel.name, path: names.join(" / ") };
  });
}
