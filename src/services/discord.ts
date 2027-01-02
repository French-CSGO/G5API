import { Client, GatewayIntentBits, TextChannel, REST, Routes, SlashCommandBuilder, EmbedBuilder } from "discord.js";
import { db } from "./db.js";
import { getSetting, setSetting, setSettingsCached } from "./settings.js";
import config from "config";
import { RowDataPacket } from "mysql2/typings/mysql";
import GlobalEmitter from "../utility/emitter.js";
import { CHALLONGE_V2_BASE, challongeHeaders, challongeFetch, parseV2Match, parseV2Participant } from "../utility/challongeV2.js";
import { listPendingMatches, maxMapsFromFormat } from "./toornament.js";

let client: Client | null = null;

// ─── Challonge bracket cache ──────────────────────────────────────────────────
// updateSchedule() runs every minute, but Challonge brackets rarely change that
// often, so cache each bracket's matches/participants for a few minutes to
// avoid hammering the Challonge API quota.
const CHALLONGE_CACHE_TTL_MS = 5 * 60 * 1000;
interface ChallongeBracketData {
  rawMatches: any[];
  participantMap: Map<number, string>;
}
const challongeBracketCache = new Map<string, { data?: ChallongeBracketData; error?: Error; expiresAt: number }>();

async function getChallongeBracketData(slug: string, headers: Record<string, string>): Promise<ChallongeBracketData> {
  const cached = challongeBracketCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) {
    // An error is kept too: asking again each minute would use up the requests of the key.
    if (cached.error) throw cached.error;
    return cached.data!;
  }

  const read = async (path: string): Promise<any[]> => {
    const response = await challongeFetch(`${CHALLONGE_V2_BASE}/tournaments/${slug}/${path}`, { headers });
    if (!response.ok) throw new Error(`Challonge: HTTP ${response.status}`);
    const body: any = await response.json();
    return Array.isArray(body?.data) ? body.data : (body?.data ? [body.data] : []);
  };
  const participantMap = new Map<number, string>();
  let rawMatches: any[];
  try {
    rawMatches = await read("matches.json?state=open&per_page=500");
    // Nothing to name without a match: one request less.
    for (const p of rawMatches.length ? await read("participants.json?per_page=500") : []) {
      const part = parseV2Participant(p);
      participantMap.set(part.id, part.display_name);
    }
  } catch (err) {
    challongeBracketCache.set(slug, { error: err as Error, expiresAt: Date.now() + CHALLONGE_CACHE_TTL_MS });
    throw err;
  }

  const data: ChallongeBracketData = { rawMatches, participantMap };
  challongeBracketCache.set(slug, { data, expiresAt: Date.now() + CHALLONGE_CACHE_TTL_MS });
  return data;
}

function isDiscordEnabled(): boolean {
  return getSetting("discord.enabled") === "true" || getSetting("discord.enabled") === "1";
}

// ─── Channel helpers ──────────────────────────────────────────────────────────

function getChannels(key: string): string[] {
  try {
    const val = getSetting(key);
    if (!val || val === "[]") return [];
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function getChannelsOrDefault(key: string): string[] {
  const channels = getChannels(key);
  return channels.length ? channels : getChannels("discord.channels.default");
}

function normalizeRoleName(s: string): string {
  return s.replace(/[^\p{L}\p{N}\s\-]/gu, "").trim().toLowerCase();
}

const WEBHOOK_PREFIX = "https://discord.com/api/webhooks/";
const DISCORD_WEBHOOK_HOSTS = new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
  "ptb.discordapp.com",
  "canary.discordapp.com",
]);
/** A webhook, or one of its messages. */
const DISCORD_WEBHOOK_PATH_RE = /^\/api\/webhooks\/(\d{17,20})\/([\w-]+)(?:\/messages\/(\w+))?$/;
/** Name of a target for the logs, without the token of a webhook. */
const targetLabel = (target: string): string => target.split("/").slice(0, 6).join("/");
const isWebhook = (target: string): boolean => target.startsWith(WEBHOOK_PREFIX);

function normalizeWebhookUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Expected a valid Discord webhook URL.");
  }
  if (parsed.protocol !== "https:" || !DISCORD_WEBHOOK_HOSTS.has(parsed.hostname)) {
    throw new Error("Expected a Discord webhook URL.");
  }
  const webhook = parsed.pathname.match(DISCORD_WEBHOOK_PATH_RE);
  if (!webhook) throw new Error("Expected a Discord webhook URL.");
  // Written again from its parts, so that the address is always the one of Discord.
  const [id, token, messageId] = webhook.slice(1).map((part) => part && encodeURIComponent(part));
  // "wait" gives the ID of the message, "thread_id" chooses a thread.
  const params: string = ["wait", "thread_id"]
    .filter((name) => parsed.searchParams.has(name))
    .map((name) => `${name}=${encodeURIComponent(parsed.searchParams.get(name)!)}`)
    .join("&");
  const message: string = messageId ? `/messages/${messageId}` : "";
  return `https://discord.com/api/webhooks/${id}/${token}${message}${params && `?${params}`}`;
}

/** A webhook may notify everyone: the name of a team must not. */
const NO_MENTIONS = { allowed_mentions: { parse: [] } };

async function callWebhook(url: string, method: "POST" | "PATCH" | "DELETE", body?: object): Promise<any> {
  const safeUrl = normalizeWebhookUrl(url);
  const response = await fetch(safeUrl, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  // The URL holds the token of the webhook: it stays out of the message.
  if (!response.ok) throw Object.assign(new Error(`webhook: HTTP ${response.status}`), { status: response.status });
  return response.status === 204 ? null : response.json();
}

// ─── Channels of the seasons ──────────────────────────────────────────────────

/** What a season can announce in channels of its own, in addition to the global ones. */
export const SEASON_CHANNELS = ["announce", "veto", "schedule", "live", "results"] as const;
export type SeasonChannel = (typeof SEASON_CHANNELS)[number];

/** Reads a channel: the ID of one the bot can write in, or the URL of a webhook. Null when empty.
 * Only the addresses of Discord are accepted, as the API sends requests to them. */
export function parseChannel(value: unknown): string | null {
  const channel = String(value ?? "").trim();
  if (!channel || /^\d{17,20}$/.test(channel)) return channel || null;
  const webhook = channel.match(/^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/(\d{17,20}\/[\w-]+)$/);
  if (!webhook) throw new Error("Expected a channel ID or the URL of a Discord webhook.");
  return WEBHOOK_PREFIX + webhook[1];
}

/** Adds the channel of the season of a match to the global ones. */
async function withSeasonChannel(channels: string[], matchId: number | string, kind: SeasonChannel): Promise<string[]> {
  const rows: RowDataPacket[] = await db.query(
    `SELECT sd.${kind} AS channel FROM \`match\` m JOIN season_discord sd ON sd.season_id = m.season_id WHERE m.id = ?`,
    [matchId]
  );
  return rows[0]?.channel ? [...new Set([...channels, rows[0].channel])] : channels;
}

/** Sends a test message, and throws if Discord refuses it. */
export async function sendSeasonTest(channel: string, seasonName: string): Promise<void> {
  const content = `✅ Test — ${seasonName}`;
  if (isWebhook(channel)) {
    await callWebhook(channel, "POST", { content, ...NO_MENTIONS });
    return;
  }
  if (!client?.isReady()) throw new Error("The Discord bot is not connected.");
  await ((await client.channels.fetch(channel)) as TextChannel).send({ content });
}

// Supporte channel ID (bot) et webhook URL — pour les types one-shot
// `content` est envoyé en dehors de l'embed : Discord ne notifie les mentions
// (<@id>, <@&roleId>) que si elles sont dans le texte du message, jamais
// depuis un champ d'embed.
async function sendEmbedToTargets(targets: string[], embed: EmbedBuilder, content?: string): Promise<void> {
  for (const target of targets) {
    try {
      if (isWebhook(target)) {
        await callWebhook(target, "POST", { content, embeds: [embed.toJSON()] });
      } else {
        if (!client?.isReady()) continue;
        const ch = await client.channels.fetch(target) as TextChannel;
        await ch.send({ content, embeds: [embed] });
      }
    } catch (err) {
      console.error(`Discord sendEmbedToTargets [${targetLabel(target)}]:`, (err as Error).message);
    }
  }
}

// ─── Message ID persistence (DB) ─────────────────────────────────────────────

/** Setting holding the ID of a message. A webhook is named by its ID: its whole URL is too long
 * for the key, and holds a token. */
function msgIdKey(type: "scoreboard" | "schedule", target: string): string {
  return `discord.msgid.${type}.${isWebhook(target) ? target.slice(WEBHOOK_PREFIX.length).split("/")[0] : target}`;
}

export async function initDiscord(): Promise<void> {
  // The webhooks of the seasons work without the bot.
  GlobalEmitter.on("matchUpdate", updateScoreboard);
  GlobalEmitter.on("mapStatUpdate", updateScoreboard);
  GlobalEmitter.on("matchUpdate", updateSchedule);
  updateSchedule();
  setInterval(updateSchedule, 60 * 1000);
  if (!isDiscordEnabled()) return;
  try {
    const token: string = getSetting("discord.token");
    if (!token) return;

    client = new Client({ intents: [GatewayIntentBits.Guilds] });
    client.once("clientReady", async (c) => {
      console.log(`Discord bot connected as ${c.user.tag}`);

      const commands = [
        new SlashCommandBuilder()
          .setName("refresh-schedule")
          .setDescription("Rafraîchit le message des matchs disponibles")
          .toJSON(),
        new SlashCommandBuilder()
          .setName("purge")
          .setDescription("Supprime tous les messages du channel actuel")
          .toJSON(),
        new SlashCommandBuilder()
          .setName("test-pings")
          .setDescription("Envoie un message taguant toutes les équipes d'une saison pour vérifier les pings")
          .addStringOption(option =>
            option
              .setName("saison")
              .setDescription("Saison à tester")
              .setRequired(true)
              .setAutocomplete(true)
          )
          .toJSON()
      ];
      const rest = new REST().setToken(token);
      const guildId: string = getSetting("discord.guildId");
      if (guildId) {
        await rest.put(Routes.applicationGuildCommands(c.user.id, guildId), { body: commands });
        await rest.put(Routes.applicationCommands(c.user.id), { body: [] });
      } else {
        await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
      }

      updateScoreboard();
      updateSchedule();
      checkStalledMatches();
      setInterval(checkStalledMatches, 60 * 1000);
    });

    client.on("interactionCreate", async (interaction) => {
      if (interaction.isAutocomplete()) {
        if (interaction.commandName === "test-pings") {
          const focused = interaction.options.getFocused();
          const seasons: RowDataPacket[] = await db.query(
            "SELECT id, name FROM season WHERE name LIKE ? ORDER BY id DESC LIMIT 25",
            [`%${focused}%`]
          );
          await interaction.respond(
            seasons.map(s => ({ name: s.name as string, value: String(s.id) }))
          );
        }
        return;
      }
      if (!interaction.isChatInputCommand()) return;
      if (interaction.commandName === "refresh-schedule") {
        await interaction.deferReply({ ephemeral: true });
        // Sent again even without a change: a message may have been deleted.
        seasonSchedules.clear();
        await updateSchedule();
        await interaction.editReply("✅ Schedule rafraîchi.");
      }
      if (interaction.commandName === "test-pings") {
        await interaction.deferReply({ ephemeral: true });
        try {
          const seasonId = parseInt(interaction.options.getString("saison", true), 10);
          const seasonRows: RowDataPacket[] = await db.query(
            "SELECT id, name FROM season WHERE id = ?",
            [seasonId]
          );
          if (!seasonRows.length) {
            await interaction.editReply("❌ Saison introuvable.");
            return;
          }

          const teamRows: RowDataPacket[] = await db.query(
            "SELECT t.id, t.name FROM team t " +
            "INNER JOIN teams_seasons ts ON ts.teams_id = t.id WHERE ts.season_id = ? ORDER BY t.name ASC",
            [seasonId]
          );
          if (!teamRows.length) {
            await interaction.editReply(`❌ Aucune équipe associée à la saison **${seasonRows[0].name}**.`);
            return;
          }

          const channelIds = getChannels("discord.channels.default");
          if (!channelIds.length) {
            await interaction.editReply("❌ Aucun salon configuré (discord.channels.default).");
            return;
          }

          let sentTo = 0;
          for (const channelId of channelIds) {
            try {
              const channel = await client!.channels.fetch(channelId) as TextChannel;
              const guild = channel.guild;
              const mentions = teamRows.map(t => {
                const norm = normalizeRoleName(t.name);
                const role = guild.roles.cache.find(r => normalizeRoleName(r.name) === norm);
                return role ? `<@&${role.id}>` : `**${t.name}**`;
              });
              await channel.send(
                `🔔 **Test de ping — Saison ${seasonRows[0].name}**\n${mentions.join(" ")}`
              );
              sentTo++;
            } catch (err) {
              console.error(`Discord test-pings [${channelId}]:`, (err as Error).message);
            }
          }

          await interaction.editReply(
            sentTo
              ? `✅ Message envoyé dans ${sentTo} salon(s) pour ${teamRows.length} équipe(s) de la saison **${seasonRows[0].name}**.`
              : "❌ Échec de l'envoi dans tous les salons configurés."
          );
        } catch (err) {
          console.error("Discord test-pings error:", (err as Error).message);
          await interaction.editReply("❌ Erreur lors de l'envoi du test de ping.");
        }
      }
      if (interaction.commandName === "purge") {
        await interaction.deferReply({ ephemeral: true });
        try {
          const channel = interaction.channel as TextChannel;
          let total = 0;
          let hasMore = true;
          while (hasMore) {
            const fetched = await channel.messages.fetch({ limit: 100 });
            if (!fetched.size) break;
            const bulk = await channel.bulkDelete(fetched, true);
            total += bulk.size;
            const remaining = fetched.filter(m => !bulk.has(m.id));
            for (const msg of remaining.values()) {
              await msg.delete().catch(() => {});
              total++;
            }
            hasMore = fetched.size === 100;
          }
          await interaction.editReply(`✅ ${total} message(s) supprimé(s).`);
        } catch (err) {
          console.error("Discord purge error:", (err as Error).message);
          await interaction.editReply("❌ Erreur lors de la suppression.");
        }
      }
    });

    await client.login(token);
  } catch (err) {
    console.error("Discord init failed:", (err as Error).message);
  }
}

// ─── Match Annonce ────────────────────────────────────────────────────────────

export async function announceNewMatch(matchId: number): Promise<void> {
  if (!isDiscordEnabled()) return;
  try {
    const sql =
      "SELECT m.team1_string, m.team2_string, gs.ip_string, gs.port " +
      "FROM `match` m LEFT JOIN game_server gs ON m.server_id = gs.id WHERE m.id = ?";
    const rows: RowDataPacket[] = await db.query(sql, [matchId]);
    if (!rows.length) {
      console.warn(`Discord announceNewMatch: match ${matchId} not found in DB, not announced.`);
      return;
    }

    const targets = await withSeasonChannel(getChannelsOrDefault("discord.channels.announce"), matchId, "announce");
    if (!targets.length) {
      console.warn(
        `Discord announceNewMatch: no channel configured (discord.channels.announce / discord.channels.default / season), match ${matchId} not announced.`
      );
      return;
    }

    const match = rows[0];
    const serverIP = match.ip_string ? `${match.ip_string}:${match.port}` : "N/A";
    const time = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });

    const buildText = (t1: string, t2: string): string =>
      `🎮 **Match lancé :** ${t1} vs ${t2}\n🕒 Heure de début : \`${time}\`\n🖥️ IP : \`connect ${serverIP}\``;

    for (const target of targets) {
      try {
        if (isWebhook(target)) {
          await callWebhook(target, "POST", { content: buildText(`**${match.team1_string}**`, `**${match.team2_string}**`), ...NO_MENTIONS });
          continue;
        }
        if (!client?.isReady()) {
          console.warn(`Discord announceNewMatch: client not ready, match ${matchId} not announced in ${target}.`);
          continue;
        }
        const channel = await client.channels.fetch(target) as TextChannel;
        const guild = channel.guild;
        const getRoleMention = (name: string) => {
          const norm = normalizeRoleName(name);
          const role = guild.roles.cache.find(r => normalizeRoleName(r.name) === norm);
          return role ? `<@&${role.id}>` : `**${name}**`;
        };
        await channel.send(buildText(getRoleMention(match.team1_string), getRoleMention(match.team2_string)));
      } catch (err) {
        console.error(`Discord announceNewMatch [${targetLabel(target)}]:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.error("Discord announceNewMatch error:", (err as Error).message);
  }
}

// ─── Suivi des matchs (Scoreboard) ───────────────────────────────────────────

/** Text of the matches being played, of one season or of all of them. */
async function buildScoreboard(seasonId?: number): Promise<string> {
  const bySeason = seasonId ? " AND m.season_id = ?" : "";
  const params = seasonId ? [seasonId] : [];
  const matchSql =
    "SELECT m.id, m.team1_string, m.team2_string, m.team1_score, m.team2_score, " +
    "m.pending_veto, gs.ip_string, gs.port " +
    "FROM `match` m LEFT JOIN game_server gs ON m.server_id = gs.id " +
    `WHERE m.end_time IS NULL AND m.cancelled = 0${bySeason} ORDER BY m.id ASC`;
  const matches: RowDataPacket[] = await db.query(matchSql, params);

  const recentSql =
    "SELECT m.id, m.team1_string, m.team2_string, m.team1_score, m.team2_score " +
    "FROM `match` m " +
    "WHERE m.end_time IS NOT NULL AND m.cancelled = 0 " +
    `AND m.end_time >= NOW() - INTERVAL 5 MINUTE${bySeason} ORDER BY m.end_time DESC`;
  const recentMatches: RowDataPacket[] = await db.query(recentSql, params);

  let content = "";
  if (matches.length === 0) {
    content = "🟡 Aucun match en cours actuellement.";
  } else {
    for (const match of matches) {
      if (match.pending_veto) {
        content +=
          `• **${match.team1_string}** vs **${match.team2_string}**` +
          ` | 🗳️ Véto en cours...\n\n`;
        continue;
      }
      const serverIP = match.ip_string ? `${match.ip_string}:${match.port}` : "N/A";
      const mapSql =
        "SELECT map_name, team1_score, team2_score FROM map_stats WHERE match_id = ? ORDER BY id ASC";
      const maps: RowDataPacket[] = await db.query(mapSql, [match.id]);
      const mapsFormatted = maps
        .map(m => ` | \`${m.map_name}\` : ${m.team1_score}-${m.team2_score}`)
        .join("");
      content +=
        `• **${match.team1_string}** vs **${match.team2_string}**` +
        ` | Série: **${match.team1_score}-${match.team2_score}**` +
        ` | 🖥️ \`connect ${serverIP}\`` +
        `${mapsFormatted}\n\n`;
    }
  }

  if (recentMatches.length > 0) {
    content = content.trimEnd();
    content += `\n\n**Terminés récemment**\n`;
    for (const m of recentMatches) {
      const winner = m.team1_score > m.team2_score ? m.team1_string
        : m.team2_score > m.team1_score ? m.team2_string : null;
      content += `✅ **${m.team1_string}** ${m.team1_score}–${m.team2_score} **${m.team2_string}**`;
      if (winner) content += ` | Victoire **${winner}**`;
      content += `\n`;
    }
  }
  // Discord refuses longer messages.
  return content.slice(0, 2000);
}

/** Discord refuses the texts of more than 2000 characters: a longer one goes in embeds, up to 6000 characters in all.
 * The lines after that are left out. */
function toMessage(text: string): { content: string; embeds: { description: string }[] } {
  if (text.length <= 2000) return { content: text, embeds: [] };
  const embeds: { description: string }[] = [{ description: "" }];
  let total = 0;
  for (const line of text.split("\n")) {
    if (total + line.length > 5990) {
      embeds[embeds.length - 1].description += "…";
      break;
    }
    if (embeds[embeds.length - 1].description.length + line.length > 4090) embeds.push({ description: "" });
    embeds[embeds.length - 1].description += `${line}\n`;
    total += line.length + 1;
  }
  return { content: "", embeds };
}

/** Deletes the message of a season whose channel is also a global one: the global message shows its matches already. */
async function removeMessage(target: string, key: string): Promise<void> {
  const existing: string = getSetting(key);
  if (!existing) return;
  try {
    if (isWebhook(target)) await callWebhook(`${target}/messages/${existing}`, "DELETE");
    else await ((await client!.channels.fetch(target)) as TextChannel).messages.delete(existing);
  } catch (err: any) {
    // Deleted already, or in the channel the season had before.
    if (err?.code !== 10008 && err?.code !== 50005 && err?.status !== 404) throw err;
  }
  await setSettingsCached({ [key]: "" });
}

/** Edits the message of a channel, or sends a new one if it was deleted. Its ID is kept in the setting `key`. */
async function publishMessage(target: string, key: string, text: string): Promise<void> {
  const message = toMessage(text);
  const webhook: boolean = isWebhook(target);
  const channel = webhook ? null : ((await client!.channels.fetch(target)) as TextChannel);
  const existing: string = getSetting(key) || "0";
  if (existing !== "0") {
    try {
      if (webhook) await callWebhook(`${target}/messages/${existing}`, "PATCH", { ...message, ...NO_MENTIONS });
      // Not read first: the bot may not be allowed to read the history of the channel.
      else await channel!.messages.edit(existing, message);
      return;
    } catch (err: any) {
      // Transient error (network, DNS...): the message is kept for the next update.
      // 10008: deleted. 50005: sent by someone else, such as the webhook used before the bot.
      if (err?.code !== 10008 && err?.code !== 50005 && err?.status !== 404) throw err;
    }
  }
  const sent: { id: string } = webhook
    ? await callWebhook(`${target}?wait=true`, "POST", { ...message, ...NO_MENTIONS })
    : await channel!.send(message);
  // Known at once, even if the database does not answer: the next update must not send another one.
  await setSettingsCached({ [key]: sent.id });
}

/** Last text shown for each season, not to send the same one again. */
const seasonScoreboards: Map<number, string> = new Map();

async function publishScoreboards(): Promise<void> {
  const channelIds: string[] = getChannels("discord.channels.scoreboard").filter((target) => isWebhook(target) || client?.isReady());
  if (channelIds.length) {
    const content = await buildScoreboard();
    for (const channelId of channelIds) {
      try {
        await publishMessage(channelId, msgIdKey("scoreboard", channelId), content);
      } catch (err) {
        console.error(`Discord updateScoreboard [${targetLabel(channelId)}]:`, (err as Error).message);
      }
    }
  }

  const seasons: RowDataPacket[] = await db.query(
    "SELECT season_id, live FROM season_discord WHERE live IS NOT NULL"
  );
  for (const { season_id: seasonId, live } of seasons) {
    if (!isWebhook(live) && !client?.isReady()) continue;
    try {
      if (channelIds.includes(live)) {
        await removeMessage(live, `discord.msgid.season.${seasonId}`);
        seasonScoreboards.delete(seasonId);
        continue;
      }
      const content = await buildScoreboard(seasonId);
      if (seasonScoreboards.get(seasonId) === live + content) continue;
      await publishMessage(live, `discord.msgid.season.${seasonId}`, content);
      seasonScoreboards.set(seasonId, live + content);
    } catch (err) {
      console.error(`Discord updateScoreboard [season ${seasonId}]:`, (err as Error).message);
    }
  }
}

let scoreboardUpdate: Promise<void> | null = null;
let isScoreboardStale = false;

/** Updates the followed matches. One update at a time: two of them would each send a new message. */
export async function updateScoreboard(): Promise<void> {
  if (!isDiscordEnabled()) return;
  isScoreboardStale = true;
  scoreboardUpdate ??= (async () => {
    try {
      while (isScoreboardStale) {
        isScoreboardStale = false;
        await publishScoreboards();
      }
    } catch (err) {
      console.error("Discord updateScoreboard error:", (err as Error).message);
    } finally {
      scoreboardUpdate = null;
    }
  })();
  await scoreboardUpdate;
}

// ─── Match à Lancer (Schedule) ────────────────────────────────────────────────

/** Matches that can be started in a Toornament season. Empty when there is none. */
async function buildToornamentSchedule(season: RowDataPacket): Promise<string> {
  const matches: any[] = await listPendingMatches((season.challonge_url as string).replace(/^t:/, ""));
  if (!matches.length) return "";

  const challongeIds = matches.flatMap((m: any) =>
    m.opponents.map((o: any) => o.participant?.id).filter(Boolean)
  );
  const teamByChallongeId = new Map<string, any>();
  if (challongeIds.length > 0) {
    const localTeams: RowDataPacket[] = await db.query(
      `SELECT id, name, challonge_team_id FROM team WHERE challonge_team_id IN (${challongeIds.map(() => "?").join(",")})`,
      challongeIds
    );
    for (const t of localTeams) teamByChallongeId.set(String(t.challonge_team_id), t);
  }

  const firstRoundByGroup = new Map<string, string>();
  const toShow: any[] = [];
  for (const match of matches) {
    const groupId: string = match.group_id || "none";
    const roundId: string = match.round_id || "none";
    if (!firstRoundByGroup.has(groupId)) firstRoundByGroup.set(groupId, roundId);
    if (roundId !== firstRoundByGroup.get(groupId)) continue;

    const opp1 = match.opponents[0];
    const opp2 = match.opponents[1];
    const team1 = opp1?.participant
      ? (teamByChallongeId.get(String(opp1.participant.id)) ?? { name: opp1.participant.name })
      : null;
    const team2 = opp2?.participant
      ? (teamByChallongeId.get(String(opp2.participant.id)) ?? { name: opp2.participant.name })
      : null;
    if (team1 && team2) toShow.push({ match, team1, team2 });
  }

  if (!toShow.length) return "";

  const roundFormatRows: RowDataPacket[] = await db.query(
    "SELECT round_id, max_maps FROM season_round_format WHERE season_id = ?",
    [season.id]
  );
  const roundFormats = new Map<string, number>(roundFormatRows.map((r: any) => [String(r.round_id), r.max_maps]));

  let content = `**${season.name}**\n`;
  for (const { match, team1, team2 } of toShow) {
    const scheduled = match.scheduled_datetime
      ? new Date(match.scheduled_datetime).toLocaleString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })
      : null;
    const maxMaps = maxMapsFromFormat(match.settings?.format) ?? roundFormats.get(String(match.round_id)) ?? null;
    content += `• **${team1.name}** vs **${team2.name}**`;
    if (maxMaps) content += ` — \`BO${maxMaps}\``;
    if (scheduled) content += ` — match prévu pour le \`${scheduled}\``;
    content += `\n`;
  }
  return `${content}\n`;
}

/** Matches that can be started in a Challonge season. Empty when there is none. */
async function buildChallongeSchedule(season: RowDataPacket): Promise<string> {
  const frontendUrl: string = getSetting("discord.frontendUrl")?.replace(/\/$/, "") ?? "";
  const brackets: RowDataPacket[] = await db.query(
    "SELECT challonge_slug, label FROM season_challonge_tournament WHERE season_id = ? ORDER BY display_order ASC, id ASC",
    [season.id]
  );
  if (!brackets.length) return "";

  const existingChallongeIds: RowDataPacket[] = await db.query(
    "SELECT challonge_id FROM `match` WHERE season_id = ? AND cancelled = 0 AND challonge_id IS NOT NULL",
    [season.id]
  );
  const usedChallongeIds = new Set<number>(existingChallongeIds.map((r: any) => r.challonge_id));

  const challongeRoundFormatRows: RowDataPacket[] = await db.query(
    "SELECT challonge_slug, group_id, round, max_maps FROM season_challonge_round_format WHERE season_id = ?",
    [season.id]
  );
  const challongeRoundFormats = new Map<string, number>(
    challongeRoundFormatRows.map((r: any) => [`${r.challonge_slug}|${r.group_id}|${r.round}`, r.max_maps])
  );

  let content = "";
  let seasonHeader = false;

  for (const bracket of brackets) {
    const slug = bracket.challonge_slug as string;
    const label = (bracket.label as string) || slug;
    const headers = challongeHeaders(getSetting("challonge.apiKey"));

    const { rawMatches, participantMap } = await getChallongeBracketData(slug, headers);
    if (!rawMatches.length) continue;

    const allBracketMatches = rawMatches
      .map(m => parseV2Match(m))
      .filter(m => m.player1_id && m.player2_id)
      .sort((a, b) => (a.round - b.round) || ((a.suggested_play_order ?? 999) - (b.suggested_play_order ?? 999)));

    const seenParticipants = new Set<number>();
    for (const m of allBracketMatches) {
      if (usedChallongeIds.has(m.id)) {
        seenParticipants.add(m.player1_id!);
        seenParticipants.add(m.player2_id!);
      }
    }

    const bracketMatches = allBracketMatches.filter(m => !usedChallongeIds.has(m.id));
    const toShow = bracketMatches.filter(m => {
      if (seenParticipants.has(m.player1_id!) || seenParticipants.has(m.player2_id!)) return false;
      seenParticipants.add(m.player1_id!);
      seenParticipants.add(m.player2_id!);
      return true;
    });

    if (!toShow.length) continue;

    const bracketTabIndex = brackets.indexOf(bracket);

    if (!seasonHeader) {
      content += `**${season.name}**\n`;
      seasonHeader = true;
    }
    content += `__${label}__\n`;
    for (const m of toShow) {
      const team1Name = participantMap.get(m.player1_id!) ?? `#${m.player1_id}`;
      const team2Name = participantMap.get(m.player2_id!) ?? `#${m.player2_id}`;
      const maxMaps = challongeRoundFormats.get(`${slug}|${m.group_id ?? "none"}|${m.round}`) ?? 1;
      content += `• **${team1Name}** vs **${team2Name}** — Ronde ${m.round} — \`BO${maxMaps}\``;
      if (m.scheduled_time) {
        const scheduled = new Date(m.scheduled_time).toLocaleString("fr-FR", {
          timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit",
          day: "2-digit", month: "2-digit"
        });
        content += ` — \`${scheduled}\``;
      }
      if (frontendUrl) {
        const params = new URLSearchParams({ match: String(m.id) });
        if (bracketTabIndex > 0) params.set("tab", String(bracketTabIndex));
        content += ` [creer](${frontendUrl}/season/${season.id}/challonge?${params.toString()})`;
      }
      content += `\n`;
    }
    content += `\n`;
  }
  return content;
}

const NO_SCHEDULE = "🟡 Aucun match disponible actuellement.";
/** Last text shown for each season, not to send the same one again. */
const seasonSchedules: Map<number, string> = new Map();

async function publishSchedules(): Promise<void> {
  const channelIds: string[] = getChannels("discord.channels.schedule").filter((target) => isWebhook(target) || client?.isReady());
  const seasons: RowDataPacket[] = (await db.query(
    "SELECT s.id, s.name, s.challonge_url, sd.schedule FROM season s LEFT JOIN season_discord sd ON sd.season_id = s.id " +
      "WHERE s.is_challonge = 1 OR s.challonge_url LIKE 't:%' ORDER BY s.challonge_url LIKE 't:%' DESC, s.id"
  )).map((season) => ({
    ...season,
    schedule: season.schedule && (isWebhook(season.schedule) || client?.isReady()) ? season.schedule : null
  } as RowDataPacket));

  let content = "";
  for (const season of seasons) {
    // Toornament and Challonge are only asked for what is shown.
    if (!channelIds.length && !season.schedule) continue;
    const isToornament: boolean = String(season.challonge_url ?? "").startsWith("t:");
    if (!getSetting(isToornament ? "toornament.apiKey" : "challonge.apiKey")) continue;
    try {
      const text: string = await (isToornament ? buildToornamentSchedule(season) : buildChallongeSchedule(season));
      content += text;
      if (!season.schedule) continue;
      if (channelIds.includes(season.schedule)) {
        await removeMessage(season.schedule, `discord.msgid.season.${season.id}.schedule`);
        seasonSchedules.delete(season.id);
        continue;
      }
      const message: string = text.trim() || NO_SCHEDULE;
      if (seasonSchedules.get(season.id) === season.schedule + message) continue;
      await publishMessage(season.schedule, `discord.msgid.season.${season.id}.schedule`, message);
      seasonSchedules.set(season.id, season.schedule + message);
    } catch (err) {
      // The message of the season stays as it is.
      console.error(`Discord updateSchedule [season ${season.id}]:`, (err as Error).message);
    }
  }

  for (const channelId of channelIds) {
    try {
      await publishMessage(channelId, msgIdKey("schedule", channelId), content.trim() || NO_SCHEDULE);
    } catch (err) {
      console.error(`Discord updateSchedule [${targetLabel(channelId)}]:`, (err as Error).message);
    }
  }
}

let scheduleUpdate: Promise<void> | null = null;
let isScheduleStale = false;

/** Updates the matches to start. One update at a time: two of them would each send a new message. */
export async function updateSchedule(): Promise<void> {
  if (!isDiscordEnabled()) return;
  isScheduleStale = true;
  scheduleUpdate ??= (async () => {
    try {
      while (isScheduleStale) {
        isScheduleStale = false;
        await publishSchedules();
      }
    } catch (err) {
      console.error("Discord updateSchedule error:", (err as Error).message);
    } finally {
      scheduleUpdate = null;
    }
  })();
  await scheduleUpdate;
}

// ─── Événements de match (default channel) ───────────────────────────────────

export async function sendPauseEvent(data: {
  matchid: string;
  matchUrl: string;
  isPaused: boolean;
  teamName: string;
  side: string;
  pauseType: string;
}): Promise<void> {
  if (!isDiscordEnabled()) return;
  const embed = new EmbedBuilder()
    .setColor(data.isPaused ? 0xe74c3c : 0x2ecc71)
    .setTitle(data.isPaused ? "🔴 PAUSE" : "🟢 REPRISE")
    .setURL(data.matchUrl)
    .addFields(
      { name: "Match", value: `[#${data.matchid}](${data.matchUrl})`, inline: true },
      { name: "Équipe", value: data.teamName, inline: true },
      { name: "Côté", value: data.side, inline: true },
      { name: "Type", value: data.pauseType, inline: true }
    )
    .setTimestamp();
  await sendEmbedToTargets(getChannels("discord.channels.default"), embed);
}

export async function sendMapResultEvent(data: {
  matchid: string;
  matchUrl: string;
  mapName: string;
  mapNumber: number;
  team1Name: string;
  team2Name: string;
  team1Score: number;
  team2Score: number;
  team1SeriesScore: number;
  team2SeriesScore: number;
  winnerName: string | null;
}): Promise<void> {
  if (!isDiscordEnabled()) return;
  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setTitle(`🗺️ Fin de map — ${data.mapName} (Map ${data.mapNumber + 1})`)
    .setURL(data.matchUrl)
    .addFields(
      {
        name: "Score de la map",
        value: `**${data.team1Name}** ${data.team1Score} — ${data.team2Score} **${data.team2Name}**`,
        inline: false
      },
      { name: "Série", value: `${data.team1SeriesScore} — ${data.team2SeriesScore}`, inline: true },
      { name: "Vainqueur", value: data.winnerName ?? "Match nul", inline: true }
    )
    .setTimestamp();
  await sendEmbedToTargets(
    await withSeasonChannel(getChannels("discord.channels.default"), data.matchid, "results"),
    embed
  );
}

export async function sendSeriesResultEvent(data: {
  matchid: string;
  matchUrl: string;
  team1Name: string;
  team2Name: string;
  team1SeriesScore: number;
  team2SeriesScore: number;
  winnerName: string | null;
}): Promise<void> {
  if (!isDiscordEnabled()) return;
  const embed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle("🏆 Match terminé !")
    .setURL(data.matchUrl)
    .addFields(
      {
        name: "Équipes",
        value: `**${data.team1Name}** vs **${data.team2Name}**`,
        inline: false
      },
      { name: "Score final", value: `**${data.team1SeriesScore} — ${data.team2SeriesScore}**`, inline: true },
      { name: "Vainqueur", value: data.winnerName ?? "Match nul", inline: true }
    )
    .setTimestamp();
  await sendEmbedToTargets(
    await withSeasonChannel(getChannels("discord.channels.default"), data.matchid, "results"),
    embed
  );
}

// ─── Veto Finish ──────────────────────────────────────────────────────────────

export async function sendVetoCompleteEmbed(matchId: number): Promise<void> {
  if (!isDiscordEnabled()) return;
  try {
    const hostname: string = config.get("server.hostname");
    const matchUrl = `${hostname.replace(/\/$/, "")}/match/${matchId}`;

    const vetos: RowDataPacket[] = await db.query(
      `SELECT v.team_name, v.map, v.pick_or_veto,
              vs.side, vs.team_name AS side_team
       FROM veto v
       LEFT JOIN veto_side vs ON vs.veto_id = v.id
       WHERE v.match_id = ?
       ORDER BY v.id`,
      [matchId]
    );

    if (!vetos.length) return;

    let desc = "";
    for (const v of vetos) {
      const icon = v.pick_or_veto === "pick" ? "✅" : (v.pick_or_veto === "veto" ? "❌" : "🎯");
      const action = v.pick_or_veto === "pick" ? "Pick" : (v.pick_or_veto === "veto" ? "Ban" : "Decider");
      let line = `${icon} **${v.team_name}** — ${action} — \`${v.map}\``;
      if (v.pick_or_veto === "pick" && v.side && v.side_team) {
        line += ` | ${v.side_team} joue **${v.side.toUpperCase()}**`;
      }
      desc += line + "\n";
    }

    const embed = new EmbedBuilder()
      .setColor(0x9b59b6)
      .setTitle("🎯 Veto Finish")
      .setURL(matchUrl)
      .setDescription(desc)
      .setTimestamp();

    await sendEmbedToTargets(
      await withSeasonChannel(getChannelsOrDefault("discord.channels.veto"), matchId, "veto"),
      embed
    );
  } catch (err) {
    console.error("Discord sendVetoCompleteEmbed error:", (err as Error).message);
  }
}

// ─── Demo Available ───────────────────────────────────────────────────────────

export async function sendDemoReadyEmbed(data: {
  matchId: string;
  mapNumber: number;
  mapName: string | null;
  demoFile: string;
  matchUrl: string;
  downloadUrl: string;
}): Promise<void> {
  if (!isDiscordEnabled()) return;
  try {
    const mapLabel = data.mapName ?? `Map ${data.mapNumber + 1}`;
    const embed = new EmbedBuilder()
      .setColor(0x1abc9c)
      .setTitle(`📹 Demo Available — ${mapLabel}`)
      .setURL(data.matchUrl)
      .setDescription(`[⬇️ Download demo](${data.downloadUrl})`)
      .addFields(
        { name: "Match", value: `[#${data.matchId}](${data.matchUrl})`, inline: true },
        { name: "Map", value: mapLabel, inline: true },
        { name: "File", value: `\`${data.demoFile}\``, inline: false }
      )
      .setTimestamp();
    await sendEmbedToTargets(
      await withSeasonChannel(getChannelsOrDefault("discord.channels.demo"), data.matchId, "results"),
      embed
    );
  } catch (err) {
    console.error("Discord sendDemoReadyEmbed error:", (err as Error).message);
  }
}

// ─── Streamer (GOTV) ──────────────────────────────────────────────────────────

function computeGotvPort(serverIp: string, serverPort: number): number {
  const lastOctet = parseInt(serverIp.split(".").pop() || "0", 10);
  const lastDigit = lastOctet % 10;
  const hundredsDigit = Math.max(0, lastDigit - 1);
  const portRemainder = serverPort % 100;
  return 27000 + hundredsDigit * 100 + portRemainder;
}

export async function sendGotvMatchEmbed(data: {
  matchId: number;
  team1Name: string;
  team2Name: string;
  serverIp: string;
  serverPort: number;
  matchUrl: string;
}): Promise<void> {
  if (!isDiscordEnabled()) return;
  const channelIds = getChannelsOrDefault("discord.channels.streamer");
  if (!channelIds.length) return;
  try {
    const gotvPort = computeGotvPort(data.serverIp, data.serverPort);
    const embed = new EmbedBuilder()
      .setColor(0xe67e22)
      .setTitle("📡 Match créé — GOTV disponible")
      .setURL(data.matchUrl)
      .addFields(
        { name: "Match", value: `[#${data.matchId}](${data.matchUrl})`, inline: false },
        { name: "Équipes", value: `**${data.team1Name}** vs **${data.team2Name}**`, inline: false },
        { name: "URL", value: `https://broadcast.white-gaming.fr`, inline: false }
      )
      .setTimestamp();
    await sendEmbedToTargets(channelIds, embed);
  } catch (err) {
    console.error("Discord sendGotvMatchEmbed error:", (err as Error).message);
  }
}

// ─── Stalled Match Reminders ────────────────────────────────────────────────
// Pings admins in discord.channels.default when a match looks stuck. Both
// "not started" rules key off the same signal — no map_stats row for the
// match yet — since pending_veto only reflects the opt-in pre-match/lobby
// veto flow (veto_before_match=true at creation) and stays 0 for the
// standard in-game veto used by most matches:
//  - no map started 5 minutes after match creation → force veto
//  - still no map started 10 minutes after creation → force start
//  - in a BO3, the next map not started 10 minutes after the previous one
//    ended → force start
// Each occurrence is tracked via the settings key/value store so it only
// fires once (mirrors discord.msgid.* persistence used for scoreboard/schedule).

const STALLED_MATCH_ADMIN_IDS = ["286256551994458113", "1171449591833579557"];

function buildMatchUrl(matchId: number): string {
  const hostname: string = config.get("server.hostname");
  return `${hostname.replace(/\/$/, "")}/match/${matchId}`;
}

function alreadyNotified(key: string): boolean {
  return getSetting(key) === "1";
}

async function notifyStalledMatch(matchId: number, title: string, description: string): Promise<void> {
  const channelIds = getChannels("discord.channels.default");
  if (!channelIds.length) return;
  const matchUrl = buildMatchUrl(matchId);
  const content = STALLED_MATCH_ADMIN_IDS.map((id) => `<@${id}>`).join(" ");
  const embed = new EmbedBuilder()
    .setColor(0xe74c3c)
    .setTitle(title)
    .setURL(matchUrl)
    .setDescription(description)
    .addFields({ name: "Match", value: `[#${matchId}](${matchUrl})`, inline: true })
    .setTimestamp();
  await sendEmbedToTargets(channelIds, embed, content);
}

async function checkStalledMatches(): Promise<void> {
  if (!isDiscordEnabled() || !client?.isReady()) return;
  try {
    const pendingVetoMatches: RowDataPacket[] = await db.query(
      "SELECT m.id FROM `match` m WHERE m.cancelled = 0 AND m.forfeit = 0 AND m.end_time IS NULL " +
        "AND m.start_time IS NOT NULL AND m.start_time <= NOW() - INTERVAL 5 MINUTE " +
        "AND NOT EXISTS (SELECT 1 FROM map_stats ms WHERE ms.match_id = m.id)",
      []
    );
    for (const m of pendingVetoMatches) {
      const key = `discord.notified.forceveto.${m.id}`;
      if (alreadyNotified(key)) continue;
      await notifyStalledMatch(
        m.id,
        "⏳ Véto non démarré",
        "Le véto n'a pas démarré 5 minutes après la création du match — pensez à **forcer le véto**."
      );
      await setSetting(key, "1");
    }

    const notStartedMatches: RowDataPacket[] = await db.query(
      "SELECT m.id FROM `match` m WHERE m.cancelled = 0 AND m.forfeit = 0 AND m.end_time IS NULL " +
        "AND m.start_time IS NOT NULL AND m.start_time <= NOW() - INTERVAL 10 MINUTE " +
        "AND NOT EXISTS (SELECT 1 FROM map_stats ms WHERE ms.match_id = m.id)",
      []
    );
    for (const m of notStartedMatches) {
      const key = `discord.notified.forcestart.${m.id}`;
      if (alreadyNotified(key)) continue;
      await notifyStalledMatch(
        m.id,
        "⏳ Match non démarré",
        "Le match n'a pas démarré 10 minutes après sa création — pensez à **forcer le lancement**."
      );
      await setSetting(key, "1");
    }

    const staleBo3Maps: RowDataPacket[] = await db.query(
      "SELECT ms.id AS map_stats_id, ms.match_id FROM map_stats ms " +
        "INNER JOIN (SELECT match_id, MAX(id) AS max_id FROM map_stats GROUP BY match_id) latest " +
        "  ON latest.match_id = ms.match_id AND latest.max_id = ms.id " +
        "INNER JOIN `match` m ON m.id = ms.match_id " +
        "WHERE m.max_maps = 3 AND m.cancelled = 0 AND m.forfeit = 0 AND m.end_time IS NULL " +
        "AND ms.end_time IS NOT NULL AND ms.end_time <= NOW() - INTERVAL 10 MINUTE",
      []
    );
    for (const row of staleBo3Maps) {
      const key = `discord.notified.forcestart.map.${row.map_stats_id}`;
      if (alreadyNotified(key)) continue;
      await notifyStalledMatch(
        row.match_id,
        "⏳ Map suivante non démarrée",
        "La map suivante n'a pas démarré 10 minutes après la fin de la précédente — pensez à **forcer le lancement**."
      );
      await setSetting(key, "1");
    }
  } catch (err) {
    console.error("Discord checkStalledMatches error:", (err as Error).message);
  }
}
