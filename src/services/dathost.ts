/** Game servers rented on DatHost for a match, then deleted.
 * A rented server is a normal game_server row with a dathost_id. dathost_delete_at says when it has to be deleted: it is
 * kept in the database, so that a restart of the API never leaves a server that is paid for nothing.
 * @module services/dathost
 */
import fetch, { Blob, FormData, Response } from "node-fetch";
import { generate } from "randomstring";
import { RowDataPacket } from "mysql2";
import { db } from "./db.js";
import { getSetting, getSettingBool } from "./settings.js";
import Utils from "../utility/utils.js";
import GameServer from "../utility/serverrcon.js";

/** The tests replace them with a local server. */
const API_URL: string = process.env.DATHOST_API_URL ?? "https://dathost.net/api/0.1";
const PLUGIN_RELEASE_URL: string =
  process.env.MATCHZY_RELEASE_URL ?? "https://api.github.com/repos/French-CSGO/MatchZy/releases/latest";
const POLL_INTERVAL_MS = Number(process.env.DATHOST_POLL_MS ?? 5000);
/** The first start downloads the game. */
const READY_TIMEOUT_MS = 20 * 60 * 1000;
/** A server that no match uses is deleted after this time. */
const UNUSED_MINUTES = 60;

/** Why the servers that could not be created failed, for the page that waits for them. */
const failures: Map<number, string> = new Map();

export function isDathostEnabled(): boolean {
  return (
    getSettingBool("dathost.enabled") &&
    ["email", "password", "location"].every((key) => Boolean(getSetting(`dathost.${key}`)))
  );
}

async function callDathost(path: string, method: string = "GET", body?: URLSearchParams | FormData): Promise<Response> {
  const credentials = Buffer.from(`${getSetting("dathost.email")}:${getSetting("dathost.password")}`).toString("base64");
  const response = await fetch(`${API_URL}/game-servers${path}`, {
    method,
    headers: { Authorization: `Basic ${credentials}` },
    body,
    signal: AbortSignal.timeout(5 * 60 * 1000)
  });
  // Already deleted: nothing left to do.
  if (!response.ok && !(method === "DELETE" && response.status === 404)) {
    throw new Error(`DatHost ${method} ${path}: HTTP ${response.status} ${(await response.text()).substring(0, 200)}`);
  }
  return response;
}

/** Installs MatchZy and CounterStrikeSharp from our last release. */
async function installPlugin(dathostId: string): Promise<void> {
  const release: any = await (await fetch(PLUGIN_RELEASE_URL, { headers: { "User-Agent": "G5API" } })).json();
  const asset = release.assets?.find((a: any) => a.name.endsWith("with-cssharp-linux.zip"));
  if (!asset) throw new Error("No MatchZy archive with CounterStrikeSharp for Linux in the last release");
  const archive = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
  if (!archive.ok) throw new Error(`Download of ${asset.name}: HTTP ${archive.status}`);
  const form = new FormData();
  form.append("file", new Blob([await archive.arrayBuffer()], { type: "application/zip" }), "matchzy.zip");
  const server = `/${encodeURIComponent(dathostId)}`;
  await callDathost(`${server}/files/matchzy.zip`, "POST", form);
  await callDathost(`${server}/unzip/matchzy.zip`, "POST", new URLSearchParams({ destination: "/" }));
}

type ReadyCheck = (ip: string, port: number, rcon: string) => Promise<boolean>;
const hasPlugin: ReadyCheck = (ip, port, rcon) => new GameServer(ip, port, rcon).isGet5Available();

async function prepareServer(serverId: number, dathostId: string, rcon: string, isReady: ReadyCheck): Promise<void> {
  try {
    await installPlugin(dathostId);
    await callDathost(`/${encodeURIComponent(dathostId)}/start`, "POST");
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      const info: any = await (await callDathost(`/${encodeURIComponent(dathostId)}`)).json();
      if (!info.on || info.booting || !info.ip || !info.ports?.game) continue;
      if (!(await isReady(info.ip, info.ports.game, rcon).catch(() => false))) continue;
      await db.query("UPDATE game_server SET ?, dathost_delete_at = NOW() + INTERVAL ? MINUTE WHERE id = ?", [
        { ip_string: info.ip, port: info.ports.game, gotv_port: info.ports.gotv ?? null, in_use: 0 },
        UNUSED_MINUTES,
        serverId
      ]);
      return;
    }
    throw new Error("the server did not become ready in time");
  } catch (err) {
    console.error(`[DatHost] Server ${serverId}: ${(err as Error).message}`);
    failures.set(serverId, (err as Error).message);
    await db.query("UPDATE game_server SET dathost_delete_at = NOW() WHERE id = ?", [serverId]).catch(console.error);
  }
}

/** Rents a server and prepares it in the background: it takes minutes.
 * @returns The ID of its game_server row, reserved until it is ready.
 */
export async function createDathostServer(userId: number, isReady: ReadyCheck = hasPlugin): Promise<number> {
  const rcon: string = generate({ length: 20, charset: "alphanumeric" });
  const name = `MatchZy ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  const created: any = await (
    await callDathost(
      "",
      "POST",
      new URLSearchParams({
        name,
        game: "cs2",
        location: getSetting("dathost.location"),
        autostop: "true",
        autostop_minutes: "30",
        "cs2_settings.rcon": rcon,
        "cs2_settings.steam_game_server_login_token": getSetting("dathost.gslt_token"),
        "cs2_settings.enable_metamod": "true"
      })
    )
  ).json();
  const encryptedRcon: string = Utils.encrypt(rcon)!;
  let serverId: number;
  try {
    const inserted: any = await db.query(
      "INSERT INTO game_server SET ?, dathost_delete_at = NOW() + INTERVAL ? MINUTE",
      [
        {
          user_id: userId,
          ip_string: "0.0.0.0",
          port: 0,
          rcon_password: encryptedRcon,
          display_name: name.replace("MatchZy", "DatHost"),
          public_server: 0,
          in_use: 1,
          dathost_id: created.id
        },
        UNUSED_MINUTES
      ]
    );
    serverId = inserted.insertId;
  } catch (err) {
    await callDathost(`/${encodeURIComponent(created.id)}`, "DELETE").catch(console.error);
    throw err;
  }
  prepareServer(serverId, created.id, encryptedRcon, isReady);
  return serverId;
}

/** Whether a rented server is ready, and why not. */
export async function getDathostServerStatus(
  serverId: number
): Promise<{ status: "starting" | "ready" | "failed"; message?: string }> {
  if (failures.has(serverId)) return { status: "failed", message: failures.get(serverId) };
  const rows: RowDataPacket[] = await db.query(
    "SELECT in_use FROM game_server WHERE id = ? AND dathost_id IS NOT NULL",
    [serverId]
  );
  if (!rows.length) return { status: "failed", message: "The server no longer exists." };
  return { status: rows[0].in_use ? "starting" : "ready" };
}

/** Deletes the rented servers that are due. One that DatHost does not delete is tried again the next time. */
export async function deleteDueDathostServers(): Promise<void> {
  const due: RowDataPacket[] = await db.query(
    "SELECT id, dathost_id FROM game_server WHERE dathost_id IS NOT NULL AND dathost_delete_at <= NOW()"
  );
  for (const { id, dathost_id } of due) {
    try {
      // A match may have taken it since the list was read.
      const reserved: any = await db.query(
        "UPDATE game_server SET in_use = 1 WHERE id = ? AND dathost_delete_at <= NOW()",
        [id]
      );
      if (!reserved.affectedRows) continue;
      await callDathost(`/${encodeURIComponent(dathost_id)}`, "DELETE");
      await db.query("UPDATE `match` SET server_id = NULL WHERE server_id = ?", [id]);
      await db.query("DELETE FROM game_server WHERE id = ?", [id]);
      console.log(`[DatHost] Server ${dathost_id} deleted`);
    } catch (err) {
      console.error(`[DatHost] Server ${dathost_id} NOT deleted, it is still paid for: ${(err as Error).message}`);
    }
  }
}

let isSweeping = false;
export function startDathostSweep(): void {
  setInterval(async () => {
    if (isSweeping) return;
    isSweeping = true;
    await deleteDueDathostServers().catch((err) => console.error(`[DatHost] ${(err as Error).message}`));
    isSweeping = false;
  }, 60 * 1000).unref();
}
