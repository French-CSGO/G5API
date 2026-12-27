/**
 * Pterodactyl panels: power management of the game servers via the Pterodactyl Client API.
 * @module services/pterodactyl
 */
import fetch, { Response } from "node-fetch";
import { RowDataPacket } from "mysql2";
import { db } from "./db.js";
import Utils from "../utility/utils.js";
import GameServer from "../utility/serverrcon.js";
import { getSetting, getSettingBool, getSettingInt, setSettings } from "./settings.js";

export interface PterodactylServer {
  identifier: string;
  name: string;
  description: string;
  status: string;
  panel_id: number;
  panel_name: string;
}

export function isEnabled(): boolean {
  return getSettingBool("pterodactyl.enabled");
}

/** Whether the API starts and stops this game server. */
export function isPterodactylServer(server: RowDataPacket): boolean {
  return isEnabled() && Boolean(server.pterodactyl_id);
}

async function callPanel(panel: RowDataPacket, path: string, signal?: "start" | "stop"): Promise<Response> {
  const response = await fetch(`${String(panel.url).replace(/\/+$/, "")}/api/client${path}`, {
    method: signal ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${panel.api_key ? Utils.decrypt(panel.api_key) : ""}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: signal ? JSON.stringify({ signal }) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Pterodactyl panel "${panel.name}": HTTP ${response.status}`);
  return response;
}

/** Panel of a game server. One linked before there were several panels has no panel: the only one is used. */
async function getPanel(server: RowDataPacket): Promise<RowDataPacket> {
  const panels: RowDataPacket[] = server.pterodactyl_panel_id
    ? await db.query("SELECT * FROM pterodactyl_panel WHERE id = ?", [server.pterodactyl_panel_id])
    : await db.query("SELECT * FROM pterodactyl_panel LIMIT 2");
  if (panels.length !== 1) throw new Error(`No Pterodactyl panel chosen for server ${server.pterodactyl_id}`);
  return panels[0];
}

async function getState(panel: RowDataPacket, identifier: string): Promise<string> {
  const data: any = await (await callPanel(panel, `/servers/${encodeURIComponent(identifier)}/resources`)).json();
  return data?.attributes?.current_state ?? "unknown";
}

/** Servers of a panel, with their state. */
export async function listPanelServers(panel: RowDataPacket): Promise<PterodactylServer[]> {
  const servers: PterodactylServer[] = [];
  for (let page = 1, pages = 1; page <= pages; page++) {
    const data: any = await (await callPanel(panel, `?per_page=100&page=${page}`)).json();
    pages = data.meta?.pagination?.total_pages ?? 1;
    for (const { attributes } of data.data ?? []) {
      servers.push({
        identifier: attributes?.identifier,
        name: attributes?.name,
        description: attributes?.description,
        status: "unknown",
        panel_id: panel.id,
        panel_name: panel.name
      });
    }
  }
  await Promise.all(
    servers.map(async (server) => {
      server.status = await getState(panel, server.identifier).catch(() => "unknown");
    })
  );
  return servers;
}

/**
 * Starts a game server managed by Pterodactyl and waits until it answers to RCON. Does nothing for the others.
 * @param server - Its row, with pterodactyl_id, pterodactyl_panel_id, ip_string, port and rcon_password
 * @param timeoutMs - Maximum wait time in milliseconds (default 3 minutes)
 */
export async function startAndWait(server: RowDataPacket, timeoutMs = 180000): Promise<void> {
  if (!isPterodactylServer(server)) return;
  const id: string = server.pterodactyl_id;
  const panel = await getPanel(server);
  if ((await getState(panel, id)) !== "running") {
    console.log(`[Pterodactyl] Starting server ${id}...`);
    await callPanel(panel, `/servers/${encodeURIComponent(id)}/power`, "start");
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      if ((await getState(panel, id)) !== "running") continue;
      if (await new GameServer(server.ip_string, server.port, server.rcon_password).isServerAlive()) {
        console.log(`[Pterodactyl] Server ${id} is ready`);
        return;
      }
    } catch {
      // transient errors during startup, continue polling
    }
  }
  throw new Error(`[Pterodactyl] Server ${id} did not become ready within ${timeoutMs / 1000}s`);
}

/** Stops a game server managed by Pterodactyl after a delay. */
export function stopAfterDelay(server: RowDataPacket, delayMs: number): void {
  if (!isPterodactylServer(server)) return;
  const id: string = server.pterodactyl_id;
  console.log(`[Pterodactyl] Scheduling stop of server ${id} in ${delayMs / 1000}s`);
  setTimeout(async () => {
    try {
      await callPanel(await getPanel(server), `/servers/${encodeURIComponent(id)}/power`, "stop");
      console.log(`[Pterodactyl] Server ${id} stopped`);
    } catch (err) {
      console.error(`[Pterodactyl] Failed to stop server ${id}: ${(err as Error).message}`);
    }
  }, delayMs);
}

/** Delay before a server is stopped, in milliseconds. The setting is in seconds, but its default used to be 300000 ms. */
export function getShutdownDelay(): number {
  const delay = getSettingInt("pterodactyl.shutdownDelay") || 300;
  return delay >= 86400 ? delay : delay * 1000;
}

/** Moves the panel that was in the settings, before there were several, to the list of panels. */
export async function importPanelFromSettings(): Promise<void> {
  try {
    const url: string = getSetting("pterodactyl.url");
    if (!url) return;
    await db.transaction(async (query) => {
      const inserted: any = await query("INSERT INTO pterodactyl_panel SET ?", [
        { name: "Pterodactyl", url, api_key: Utils.encrypt(getSetting("pterodactyl.apiKey")) }
      ]);
      await query(
        "UPDATE game_server SET pterodactyl_panel_id = ? WHERE pterodactyl_id IS NOT NULL AND pterodactyl_panel_id IS NULL",
        [inserted.insertId]
      );
      await query("UPDATE settings SET setting_value = '' WHERE setting_key IN ('pterodactyl.url', 'pterodactyl.apiKey')");
    });
    await setSettings({ "pterodactyl.url": "", "pterodactyl.apiKey": "" });
    console.log("[Pterodactyl] Panel of the settings moved to the list of panels");
  } catch (err) {
    console.error(`[Pterodactyl] Could not import the panel of the settings: ${(err as Error).message}`);
  }
}
