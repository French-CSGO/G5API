/** Express API router for the outside services: Pterodactyl panels, TeamSpeak servers, DatHost.
 * @module routes/integrations
 * @requires express
 * @requires db
 */
import { NextFunction, Request, Response, Router } from "express";
import { RowDataPacket } from "mysql2";
import { db } from "../services/db.js";
import { createDathostServer, getDathostServerStatus, isDathostEnabled } from "../services/dathost.js";
import { listPanelServers } from "../services/pterodactyl.js";
import { listTeamSpeakChannels } from "../services/teamspeak.js";
import { listParticipants } from "../services/toornament.js";
import Utils from "../utility/utils.js";

const router: Router = Router();

const allow =
  (check: (user: any) => boolean) =>
  (req: Request, res: Response, next: NextFunction): void => {
    if (req.user && check(req.user)) return next();
    res.status(403).json({ message: "User is not authorized to perform action." });
  };
const superAdmins = [Utils.ensureAuthenticated, allow((user) => Utils.superAdminCheck(user))];
const admins = [Utils.ensureAuthenticated, allow((user) => Utils.adminCheck(user))];

type Handler = (req: Request, res: Response) => Promise<unknown>;
/** Answers with the error of the outside service, which says what to correct. */
const handle = (run: Handler, status: number = 500) => async (req: Request, res: Response): Promise<void> => {
  try {
    await run(req, res);
  } catch (err) {
    console.error(err);
    res.status(status).json({ message: (err as Error).message });
  }
};

interface ConnectionType {
  path: string;
  table: "pterodactyl_panel" | "teamspeak_server";
  /** Column with the encrypted password or key. It is never sent back. */
  secret: string;
  /** Columns that say where the secret is sent: changing one needs the secret again. */
  address: string[];
  /** Reads the fields of the body, or throws what is wrong. */
  read: (body: any) => Record<string, string | number>;
  /** Connects to the service, and says what was found. */
  test: (row: RowDataPacket) => Promise<{ count: number }>;
}

const text = (value: unknown, field: string): string => {
  const result = String(value ?? "").trim();
  if (!result || result.length > 100) throw new Error(`Invalid ${field}.`);
  return result;
};
const port = (value: unknown, field: string, fallback: number): number => {
  const result = Number(value || fallback);
  if (!Number.isInteger(result) || result < 1 || result > 65535) throw new Error(`Invalid ${field}.`);
  return result;
};

const CONNECTIONS: ConnectionType[] = [
  {
    path: "/pterodactyl/panels",
    table: "pterodactyl_panel",
    secret: "api_key",
    address: ["url"],
    read: (body) => {
      const url = text(body.url, "url").replace(/\/+$/, "");
      if (!/^https?:\/\/[^\s/]+/.test(url)) throw new Error("Invalid url.");
      return { name: text(body.name, "name"), url };
    },
    test: async (row) => ({ count: (await listPanelServers(row)).length })
  },
  {
    path: "/teamspeak/servers",
    table: "teamspeak_server",
    secret: "password",
    address: ["host", "query_port"],
    read: (body) => ({
      name: text(body.name, "name"),
      host: text(body.host, "host"),
      query_port: port(body.query_port, "query_port", 10011),
      voice_port: port(body.voice_port, "voice_port", 9987),
      login: text(body.login || "serveradmin", "login")
    }),
    test: async (row) => ({ count: (await listTeamSpeakChannels(row)).length })
  }
];

/**
 * @swagger
 *
 * /integrations/pterodactyl/panels:
 *   get:
 *     description: Pterodactyl panels. Super admins only. The key is never sent, has_secret says whether there is one.
 *     tags: [integrations]
 *     responses:
 *       200:
 *         description: "{ items: [{ id, name, url, has_secret }] }"
 *   post:
 *     description: Adds a panel (name, url, api_key).
 *     tags: [integrations]
 *     responses:
 *       200:
 *         description: "{ message, id }"
 * /integrations/pterodactyl/panels/:id:
 *   put:
 *     description: Updates a panel. Without api_key, the one saved is kept, unless the address changes.
 *     tags: [integrations]
 *   delete:
 *     description: Removes a panel. Its game servers are kept, but no longer started and stopped.
 *     tags: [integrations]
 * /integrations/pterodactyl/panels/:id/test:
 *   post:
 *     description: Connects to the panel, and counts its servers.
 *     tags: [integrations]
 * /integrations/teamspeak/servers:
 *   get:
 *     description: TeamSpeak servers, with the same methods as the panels (name, host, query_port, voice_port, login, password).
 *     tags: [integrations]
 */
for (const { path, table, secret, address, read, test } of CONNECTIONS) {
  const find = async (id: string): Promise<RowDataPacket | undefined> =>
    (await db.query(`SELECT * FROM ${table} WHERE id = ?`, [id]))[0];

  router.get(
    path,
    superAdmins,
    handle(async (_req, res) => {
      const rows: RowDataPacket[] = await db.query(`SELECT * FROM ${table} ORDER BY name`);
      res.json({ items: rows.map(({ [secret]: value, ...row }) => ({ ...row, has_secret: Boolean(value) })) });
    })
  );

  const save = async (req: Request, res: Response): Promise<unknown> => {
    let values: Record<string, string | number>;
    try {
      values = read(req.body ?? {});
    } catch (err) {
      return res.status(400).json({ message: (err as Error).message });
    }
    const existing = req.params.id ? await find(req.params.id) : undefined;
    if (req.params.id && !existing) return res.status(404).json({ message: "Not found." });
    const newSecret: string = String(req.body[secret] ?? "");
    // The saved secret must not be sent to another address.
    if (!newSecret && (!existing || (existing[secret] && address.some((field) => existing[field] != values[field])))) {
      return res.status(400).json({ code: "SECRET_REQUIRED", message: `${secret} is required.` });
    }
    if (newSecret) values[secret] = Utils.encrypt(newSecret)!;
    if (existing) {
      await db.query(`UPDATE ${table} SET ? WHERE id = ?`, [values, existing.id]);
      return res.json({ message: "Saved.", id: existing.id });
    }
    const inserted: any = await db.query(`INSERT INTO ${table} SET ?`, [values]);
    return res.json({ message: "Saved.", id: inserted.insertId });
  };
  router.post(path, superAdmins, handle(save));
  router.put(`${path}/:id`, superAdmins, handle(save));

  router.delete(
    `${path}/:id`,
    superAdmins,
    handle(async (req, res) => {
      await db.query(`DELETE FROM ${table} WHERE id = ?`, [req.params.id]);
      res.json({ message: "Deleted." });
    })
  );

  router.post(
    `${path}/:id/test`,
    superAdmins,
    handle(async (req, res) => {
      const row = await find(req.params.id);
      if (!row) return res.status(404).json({ message: "Not found." });
      return res.json(await test(row));
    }, 502)
  );
}

/**
 * @swagger
 *
 * /integrations/teamspeak/options:
 *   get:
 *     description: Name of the TeamSpeak servers, to choose the one of a team. Admins only.
 *     tags: [integrations]
 * /integrations/teamspeak/servers/:id/channels:
 *   get:
 *     description: Channels of a TeamSpeak server. Admins only.
 *     tags: [integrations]
 *     responses:
 *       200:
 *         description: "{ channels: [{ id, name, path }] }"
 */
router.get(
  "/teamspeak/options",
  admins,
  handle(async (_req, res) => {
    res.json({ servers: await db.query("SELECT id, name FROM teamspeak_server ORDER BY name") });
  })
);

router.get(
  "/teamspeak/servers/:id/channels",
  admins,
  handle(async (req, res) => {
    const servers: RowDataPacket[] = await db.query("SELECT * FROM teamspeak_server WHERE id = ?", [req.params.id]);
    if (!servers.length) return res.status(404).json({ message: "Not found." });
    return res.json({ channels: await listTeamSpeakChannels(servers[0]) });
  }, 502)
);

/**
 * @swagger
 *
 * /integrations/teamspeak/teams/:team_id:
 *   get:
 *     description: TeamSpeak server and channel of a team. Admins only.
 *     tags: [integrations]
 *   put:
 *     description: >
 *       Sets the TeamSpeak server and channel of a team (server_id, channel_id), or none with null. A channel belongs to one
 *       team: 409 when another one has it.
 *     tags: [integrations]
 */
router.get(
  "/teamspeak/teams/:team_id",
  admins,
  handle(async (req, res) => {
    const teams: RowDataPacket[] = await db.query("SELECT ts_server_id, ts_channel_id FROM team WHERE id = ?", [
      req.params.team_id
    ]);
    if (!teams.length) return res.status(404).json({ message: "Team does not exist." });
    return res.json({ server_id: teams[0].ts_server_id, channel_id: teams[0].ts_channel_id });
  })
);

router.put(
  "/teamspeak/teams/:team_id",
  admins,
  handle(async (req, res) => {
    const serverId: number | null = Number(req.body?.server_id) || null;
    const channelId: number | null = serverId ? Number(req.body?.channel_id) || null : null;
    if (serverId && !channelId) return res.status(400).json({ message: "Choose a channel." });
    if (serverId) {
      if (!(await db.query("SELECT id FROM teamspeak_server WHERE id = ?", [serverId])).length) {
        return res.status(404).json({ message: "TeamSpeak server not found." });
      }
      const owners: RowDataPacket[] = await db.query(
        "SELECT name FROM team WHERE ts_server_id = ? AND ts_channel_id = ? AND id <> ?",
        [serverId, channelId, req.params.team_id]
      );
      if (owners.length) {
        return res.status(409).json({ message: `This channel is already used by ${owners[0].name}.`, team: owners[0].name });
      }
    }
    const updated: any = await db.query("UPDATE team SET ts_server_id = ?, ts_channel_id = ? WHERE id = ?", [
      serverId,
      channelId,
      req.params.team_id
    ]);
    if (!updated.affectedRows) return res.status(404).json({ message: "Team does not exist." });
    return res.json({ message: "Saved." });
  })
);

class ChannelUsedError extends Error {
  constructor(public readonly team: string) {
    super(`This channel is already used by ${team}.`);
  }
}

interface TeamChannel {
  id: number;
  serverId: number | null;
  channelId: number | null;
}

/** Teams of a season: added to it, in one of its matches, or registered in its Toornament tournament. */
async function getSeasonTeamIds(season: RowDataPacket): Promise<number[]> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT teams_id AS id FROM teams_seasons WHERE season_id = ? " +
      "UNION SELECT team1_id FROM `match` WHERE season_id = ? UNION SELECT team2_id FROM `match` WHERE season_id = ?",
    [season.id, season.id, season.id]
  );
  const ids: Set<number> = new Set(rows.filter((row) => row.id).map((row) => Number(row.id)));
  const tournamentId: string | undefined = String(season.challonge_url ?? "").match(/^t:(\d+)$/)?.[1];
  if (tournamentId) {
    try {
      const participants = await listParticipants(tournamentId);
      if (participants.length) {
        const teams: RowDataPacket[] = await db.query("SELECT id FROM team WHERE challonge_team_id IN (?)", [
          participants.map((participant) => String(participant.id))
        ]);
        for (const team of teams) ids.add(team.id);
      }
    } catch (err) {
      // The teams already known are enough to go on.
      console.error(`[Toornament] Teams of season ${season.id}: ${(err as Error).message}`);
    }
  }
  return [...ids];
}

/**
 * @swagger
 *
 * /integrations/teamspeak/seasons/:season_id:
 *   get:
 *     description: >
 *       TeamSpeak server and channel of every team of a season, and in "others" the teams out of the season that have a
 *       channel. Admins only.
 *     tags: [integrations]
 * /integrations/teamspeak/teams:
 *   put:
 *     description: >
 *       Sets the TeamSpeak channel of several teams at once: { teams: [{ id, server_id, channel_id }] }, with null for none.
 *       All are saved, or none: 409 when a channel would have two teams. Admins only.
 *     tags: [integrations]
 */
router.get(
  "/teamspeak/seasons/:season_id",
  admins,
  handle(async (req, res) => {
    const seasons: RowDataPacket[] = await db.query("SELECT id, name, challonge_url FROM season WHERE id = ?", [
      req.params.season_id
    ]);
    if (!seasons.length) return res.status(404).json({ message: "Season does not exist." });
    const ids: number[] = await getSeasonTeamIds(seasons[0]);
    const teams: RowDataPacket[] = await db.query(
      "SELECT id, name, tag, ts_server_id AS server_id, ts_channel_id AS channel_id FROM team " +
        "WHERE id IN (?) OR (ts_server_id IS NOT NULL AND ts_channel_id IS NOT NULL) ORDER BY name, id",
      [ids.length ? ids : [0]]
    );
    const inSeason: Set<number> = new Set(ids);
    return res.json({
      season: { id: seasons[0].id, name: seasons[0].name },
      teams: teams.filter((team) => inSeason.has(team.id)),
      others: teams.filter((team) => !inSeason.has(team.id))
    });
  })
);

router.put(
  "/teamspeak/teams",
  admins,
  handle(async (req, res) => {
    const body: any[] = Array.isArray(req.body?.teams) ? req.body.teams : [];
    if (!body.length || body.length > 1000) return res.status(400).json({ message: "No team to save." });
    const teams: TeamChannel[] = body.map((team) => {
      const serverId: number | null = Number(team?.server_id) || null;
      return { id: Number(team?.id), serverId, channelId: serverId ? Number(team?.channel_id) || null : null };
    });
    const ids: number[] = teams.map((team) => team.id);
    if (ids.some((id) => !Number.isInteger(id)) || new Set(ids).size !== ids.length) {
      return res.status(400).json({ message: "Invalid teams." });
    }
    if (teams.some((team) => team.serverId && !team.channelId)) {
      return res.status(400).json({ message: "Choose a channel." });
    }
    const found: RowDataPacket[] = await db.query("SELECT id FROM team WHERE id IN (?)", [ids]);
    if (found.length !== ids.length) return res.status(404).json({ message: "Team does not exist." });
    const chosen: TeamChannel[] = teams.filter((team) => team.serverId);
    const serverIds: number[] = [...new Set(chosen.map((team) => team.serverId!))];
    if (serverIds.length) {
      const servers: RowDataPacket[] = await db.query("SELECT id FROM teamspeak_server WHERE id IN (?)", [serverIds]);
      if (servers.length !== serverIds.length) {
        return res.status(404).json({ message: "TeamSpeak server not found." });
      }
    }

    try {
      await db.transaction(async (query) => {
        // All are cleared first: two teams can exchange their channels.
        await query("UPDATE team SET ts_server_id = NULL, ts_channel_id = NULL WHERE id IN (?)", [ids]);
        for (const team of chosen) {
          const owners: RowDataPacket[] = await query(
            "SELECT name FROM team WHERE ts_server_id = ? AND ts_channel_id = ?",
            [team.serverId, team.channelId]
          );
          if (owners.length) throw new ChannelUsedError(owners[0].name);
          await query("UPDATE team SET ts_server_id = ?, ts_channel_id = ? WHERE id = ?", [
            team.serverId,
            team.channelId,
            team.id
          ]);
        }
      });
    } catch (err) {
      if (!(err instanceof ChannelUsedError)) throw err;
      return res.status(409).json({ message: err.message, team: err.team });
    }
    return res.json({ message: "Saved." });
  })
);

/**
 * @swagger
 *
 * /integrations/dathost:
 *   get:
 *     description: Whether servers can be rented on DatHost. Admins only.
 *     tags: [integrations]
 * /integrations/dathost/servers:
 *   post:
 *     description: >
 *       Rents a server on DatHost. It is prepared in the background. It is deleted after the match that uses it, or after an
 *       hour without any. Admins only.
 *     tags: [integrations]
 *     responses:
 *       200:
 *         description: "{ id }"
 * /integrations/dathost/servers/:id:
 *   get:
 *     description: State of a rented server (starting, ready or failed).
 *     tags: [integrations]
 */
router.get("/dathost", admins, handle(async (_req, res) => res.json({ enabled: isDathostEnabled() })));

router.post(
  "/dathost/servers",
  admins,
  handle(async (req, res) => {
    if (!isDathostEnabled()) return res.status(503).json({ message: "DatHost is not set up." });
    return res.json({ id: await createDathostServer(req.user!.id) });
  }, 502)
);

router.get(
  "/dathost/servers/:id",
  admins,
  handle(async (req, res) => res.json(await getDathostServerStatus(Number(req.params.id))))
);

export default router;
