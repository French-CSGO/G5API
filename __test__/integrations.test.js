import { createServer } from 'http';
import { createServer as createTcpServer } from 'net';
import { agent } from 'supertest';

// Local copies of the outside services: the address of DatHost must be known before the app is loaded.
const answers = {};
const calls = [];
const fakeApi = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    calls.push({ route: `${req.method} ${req.url.split("?")[0]}`, body, authorization: req.headers.authorization });
    const answer = answers[calls[calls.length - 1].route];
    const [status, data] = Array.isArray(answer) ? answer : [answer === undefined ? 404 : 200, answer ?? {}];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  });
});
await new Promise((resolve) => fakeApi.listen(0, "127.0.0.1", resolve));
const API = `http://127.0.0.1:${fakeApi.address().port}`;
process.env.DATHOST_API_URL = `${API}/dathost`;
process.env.TOORNAMENT_API_URL = `${API}/toornament`;
process.env.DATHOST_POLL_MS = "20";
process.env.MATCHZY_RELEASE_URL = `${API}/release`;

const tsCommands = [];
const fakeTeamSpeak = createTcpServer((socket) => {
  socket.on("error", () => {});
  socket.write("TS3\n\rWelcome to the TeamSpeak 3 ServerQuery interface.\n\r");
  socket.on("data", (data) => {
    for (const line of data.toString().split("\n").map((l) => l.trim()).filter(Boolean)) {
      tsCommands.push(line);
      const isRefused = line.startsWith("login") && !line.includes("good");
      if (line.startsWith("channellist")) {
        socket.write("cid=1 pid=0 channel_order=0 channel_name=Tournoi total_clients=0|cid=7 pid=1 channel_order=0 channel_name=Int\\sA total_clients=0\n\r");
      }
      socket.write(isRefused ? "error id=520 msg=invalid\\sloginname\\sor\\spassword\n\r" : "error id=0 msg=ok\n\r");
      if (line === "quit") socket.end();
    }
  });
});
await new Promise((resolve) => fakeTeamSpeak.listen(0, "127.0.0.1", resolve));
const TS = { name: "TS", host: "127.0.0.1", query_port: fakeTeamSpeak.address().port, voice_port: 9988, login: "admin" };

const { default: app } = await import('../app.js');
const { db } = await import('../src/services/db.js');
const { setSettings, getSetting } = await import('../src/services/settings.js');
const { getShutdownDelay, importPanelFromSettings, startAndWait } = await import('../src/services/pterodactyl.js');
const { createDathostServer, deleteDueDathostServers, getDathostServerStatus } = await import('../src/services/dathost.js');
const { claimServer, releaseServer } = await import('../src/services/serverreservation.js');
const { sendSeriesResultEvent, sendVetoCompleteEmbed, updateSchedule, updateScoreboard, announceNewMatch } = await import('../src/services/discord.js');
const { default: updateChallonge, mark_challonge_match_underway: markUnderway } = await import('../src/services/challonge.js');
const { default: Utils } = await import('../src/utility/utils.js');

const MOCK_STEAM_ID = '76561198025644194';
const KEY = "INTEGRATIONSKEY";
const HOOK = "https://discord.com/api/webhooks/123456789012345678/";
let request, userId, teamIds, seasonId, matchId, tsId;

const loginAs = async (admin, super_admin) => {
  await db.query("UPDATE user SET admin = ?, super_admin = ? WHERE id = ?", [admin, super_admin, userId]);
  request = agent(app);
  await request.get('/auth/steam/return').expect(302);
};
const insert = async (table, row) => (await db.query(`INSERT INTO ${table} SET ?`, [row])).insertId;
const rowOf = async (table, id) => (await db.query(`SELECT * FROM ${table} WHERE id = ?`, [id]))[0];
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("Did not happen in time");
};
const send = (body) => request.post('/v2').set('Authorization', KEY).send({ matchid: matchId, map_number: 0, ...body }).expect(200);
/** Talk powers sent to TeamSpeak since the last call, once "count" of them are there. */
const powers = async (count) => {
  const sent = () => tsCommands.filter((c) => c.startsWith("channeladdperm")).map((c) => [c.match(/cid=(\d+)/)[1], c.match(/permvalue=(\d+)/)[1]].join(":"));
  await until(() => sent().length >= count);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const result = sent().sort();
  tsCommands.length = 0;
  return result;
};

beforeAll(async () => {
  await agent(app).get('/auth/steam/return').expect(302);
  userId = (await db.query("SELECT id FROM user WHERE steam_id = ?", [MOCK_STEAM_ID]))[0].id;
  await loginAs(1, 1);
  teamIds = [await insert("team", { user_id: userId, name: "Int A" }), await insert("team", { user_id: userId, name: "Int B" })];
  seasonId = await insert("season", { user_id: userId, name: "Int season", start_date: new Date() });
  matchId = await insert("`match`", {
    user_id: userId, team1_id: teamIds[0], team2_id: teamIds[1], team1_string: "Int A", team2_string: "@everyone",
    max_maps: 1, title: "Int", skip_veto: 1, veto_mappool: "de_nuke", api_key: KEY, season_id: seasonId,
    start_time: new Date(), plugin_version: "0.15.0"
  });
  await insert("map_stats", { match_id: matchId, map_number: 0, map_name: "de_nuke", start_time: new Date() });
});

afterAll(async () => {
  await Promise.all([fakeApi, fakeTeamSpeak].map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('TeamSpeak', () => {
  it('Is set by a super admin, and never gives the password back.', async () => {
    await loginAs(1, 0);
    await request.get('/integrations/teamspeak/servers').expect(403);
    await loginAs(1, 1);
    await request.post('/integrations/teamspeak/servers').send(TS).expect(400);
    tsId = (await request.post('/integrations/teamspeak/servers').send({ ...TS, password: "good" }).expect(200)).body.id;
    const { items } = (await request.get('/integrations/teamspeak/servers').expect(200)).body;
    expect(items.find((s) => s.id === tsId)).toEqual({ id: tsId, ...TS, has_secret: true });
    expect((await rowOf("teamspeak_server", tsId)).password).not.toContain("good");
  });

  it('Does not send the saved password to another address.', async () => {
    const res = await request.put(`/integrations/teamspeak/servers/${tsId}`).send({ ...TS, host: "elsewhere" }).expect(400);
    expect(res.body.code).toBe("SECRET_REQUIRED");
    await request.put(`/integrations/teamspeak/servers/${tsId}`).send({ ...TS, name: "TS 2" }).expect(200);
    await request.post(`/integrations/teamspeak/servers/${tsId}/test`).expect(200, { count: 2 });
  });

  it('Lists the channels, and gives each to one team.', async () => {
    await loginAs(1, 0);
    const { channels } = (await request.get(`/integrations/teamspeak/servers/${tsId}/channels`).expect(200)).body;
    expect(channels[1]).toEqual({ id: 7, name: "Int A", path: "Tournoi / Int A" });
    await request.put(`/integrations/teamspeak/teams/${teamIds[0]}`).send({ server_id: tsId }).expect(400);
    await request.put(`/integrations/teamspeak/teams/${teamIds[0]}`).send({ server_id: tsId, channel_id: 7 }).expect(200);
    await request.put(`/integrations/teamspeak/teams/${teamIds[1]}`).send({ server_id: tsId, channel_id: 7 }).expect(409);
    await request.put(`/integrations/teamspeak/teams/${teamIds[1]}`).send({ server_id: tsId, channel_id: 8 }).expect(200);
    await request.get(`/integrations/teamspeak/teams/${teamIds[0]}`).expect(200, { server_id: tsId, channel_id: 7 });
    await loginAs(0, 0);
    await request.put(`/integrations/teamspeak/teams/${teamIds[0]}`).send({ server_id: null }).expect(403);
  });

  it('Sets the channels of all the teams of a season.', async () => {
    await loginAs(1, 0);
    const [a, b] = teamIds;
    const out = await insert("team", { user_id: userId, name: "Out", ts_server_id: tsId, ts_channel_id: 9 });
    const added = await insert("team", { user_id: userId, name: "Added" });
    const registered = await insert("team", { user_id: userId, name: "Registered", challonge_team_id: 8801 });
    await insert("teams_seasons", { season_id: seasonId, teams_id: added });
    await db.query("UPDATE season SET is_challonge = 1, challonge_url = 't:88' WHERE id = ?", [seasonId]);
    const read = async () => (await request.get(`/integrations/teamspeak/seasons/${seasonId}`).expect(200)).body;
    // Without an answer from Toornament, the other teams are still there.
    expect((await read()).teams.map((t) => t.id)).toEqual([added, a, b]);
    await setSettings({ "toornament.clientId": "x", "toornament.clientSecret": "x", "toornament.apiKey": "x" });
    answers["POST /toornament/oauth/v2/token"] = { access_token: "T", expires_in: 3600 };
    answers["GET /toornament/organizer/v2/participants"] = [200, [{ id: "8801", name: "Registered" }]];
    const season = await read();
    expect(season.teams.map((t) => [t.id, t.channel_id])).toEqual([[added, null], [a, 7], [b, 8], [registered, null]]);
    expect(season.others).toEqual([{ id: out, name: "Out", tag: null, server_id: tsId, channel_id: 9 }]);
    await db.query("UPDATE season SET is_challonge = 0, challonge_url = NULL WHERE id = ?", [seasonId]);

    const save = (...teams) => request.put("/integrations/teamspeak/teams").send({ teams: teams.map(([id, channel_id, server_id = tsId]) => ({ id, server_id, channel_id })) });
    const channels = async () => (await db.query("SELECT ts_channel_id FROM team WHERE id IN (?) ORDER BY id", [[a, b, out, added]])).map((t) => t.ts_channel_id);
    // Two teams can exchange their channels.
    await save([a, 8], [b, 7]).expect(200);
    expect(await channels()).toEqual([8, 7, 9, null]);
    // Nothing is saved when one is refused.
    expect((await save([a, 7], [b, 8], [added, 9]).expect(409)).body.team).toBe("Out");
    await save([a, 7], [b, 7]).expect(409);
    await save([a, 7], [added, null]).expect(400);
    await save([a, 7], [a, 8]).expect(400);
    await save([a, 7], [999999, 10]).expect(404);
    await save([a, 7, 999999]).expect(404);
    await save().expect(400);
    expect(await channels()).toEqual([8, 7, 9, null]);
    // The channel of a team out of the season is taken by giving it up in the same request.
    await save([a, 7], [b, 8], [added, 9], [out, null, null]).expect(200);
    expect(await channels()).toEqual([7, 8, null, 9]);
    await request.get("/integrations/teamspeak/seasons/999999").expect(404);
    await loginAs(0, 0);
    await save([a, null, null]).expect(403);
    await request.get(`/integrations/teamspeak/seasons/${seasonId}`).expect(403);
  });

  it('Follows the match with channeladdperm, never channeledit.', async () => {
    tsCommands.length = 0;
    await send({ event: "round_start", round_number: 1 });
    expect(await powers(2)).toEqual(["7:35", "8:35"]);
    await send({ event: "round_freeze_end", round_number: 1 }).catch(() => {});
    const { default: MapFlowService } = await import('../src/services/mapflowservices.js');
    const res = { status: () => ({ send: () => {} }) };
    await MapFlowService.OnRoundLive({ matchid: String(matchId) }, res);
    expect(await powers(2)).toEqual(["7:45", "8:45"]);
    // A technical pause asked during the round waits for its end.
    await send({ event: "game_paused", team: "team1", pause_type: "tech", side: "CT" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(tsCommands).toEqual([]);
    await MapFlowService.OnRoundStart({ matchid: String(matchId), map_number: 0, round_number: 2 }, res);
    await send({ event: "game_paused", team: "team1", pause_type: "admin", side: "CT" });
    await until(() => tsCommands.some((c) => c.includes("permvalue=55")));
    expect(tsCommands.filter((c) => c.includes("channeledit"))).toEqual([]);
    expect(tsCommands.find((c) => c.startsWith("channeladdperm"))).toContain("permsid=i_client_needed_talk_power");
    await powers(2);
  });

  it('Gives the voice back when the match is cancelled.', async () => {
    await loginAs(1, 1);
    const cancelled = await insert("`match`", {
      user_id: userId, team1_id: teamIds[0], team2_id: teamIds[1], max_maps: 1, title: "x", api_key: KEY, skip_veto: 1,
      veto_mappool: "de_nuke", team1_string: "a", team2_string: "b", start_time: new Date()
    });
    await request.get(`/matches/${cancelled}/cancel`);
    expect(await powers(2)).toEqual(["7:35", "8:35"]);
  });

  it('Does not stop the match when TeamSpeak refuses.', async () => {
    await db.query("UPDATE teamspeak_server SET password = ? WHERE id = ?", [Utils.encrypt("wrong"), tsId]);
    await send({ event: "game_paused", team: "team1", pause_type: "tech", side: "CT" });
    await request.post(`/integrations/teamspeak/servers/${tsId}/test`).expect(502);
    await request.delete(`/integrations/teamspeak/servers/${tsId}`).expect(200);
    expect((await rowOf("team", teamIds[0])).ts_server_id).toBeNull();
  });
});

describe('Challonge keys', () => {
  const realFetch = globalThis.fetch;
  const [A, B, C, D] = ["key-aaaa-0001", "key-bbbb-0002", "key-cccc-0003", "key-dddd-0004"];
  let status, used, challongeFetch, CHALLONGE_V2_BASE, challongeHeaders;

  beforeAll(async () => {
    ({ challongeFetch, CHALLONGE_V2_BASE, challongeHeaders } = await import('../src/utility/challongeV2.js'));
    globalThis.fetch = async (url, options) => {
      const target = new URL(url);
      if (target.hostname !== "api.challonge.com") return realFetch(url, options);
      const key = target.searchParams.get("api_key") ?? new Headers(options.headers).get("Authorization");
      used.push(key);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(options?.body ?? "{}", { status: status[key] ?? 200 });
    };
  });
  beforeEach(async () => {
    used = [];
    status = {};
    await loginAs(1, 1);
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await setSettings({ "challonge.apiKey": "", "challonge.apiKeys": "[]" });
  });

  const setKeys = (first, ...spares) => setSettings({ "challonge.apiKey": first, "challonge.apiKeys": JSON.stringify(spares) });
  const saved = async () => {
    const rows = await db.query("SELECT setting_key, setting_value FROM settings WHERE setting_key LIKE 'challonge.apiKey%' ORDER BY setting_key");
    return [rows[0].setting_value, ...JSON.parse(rows[1].setting_value)];
  };
  const call = (options = {}) => challongeFetch(`${CHALLONGE_V2_BASE}/tournaments/x.json`, { headers: challongeHeaders(A), ...options });

  it('Are managed by the super admins, and never given back.', async () => {
    await setKeys("");
    const { body } = await request.post('/settings/challonge/keys').send({ keys: [A, B, A] }).expect(200);
    expect(body.added).toEqual(2);
    expect(body.keys.map((k) => [k.label, k.active])).toEqual([["…0001", true], ["…0002", false]]);
    expect(JSON.stringify(body)).not.toContain("aaaa");
    await request.post('/settings/challonge/keys').send({ keys: [C, "not a key"] }).expect(400);
    await request.post('/settings/challonge/keys').send({}).expect(400);
    expect((await request.get('/settings').expect(200)).body["challonge.apiKeys"]).toBeUndefined();
    await request.delete(`/settings/challonge/keys/${body.keys[0].id}`).expect(200);
    await request.delete(`/settings/challonge/keys/${body.keys[0].id}`).expect(404);
    expect(await saved()).toEqual([B]);
    await loginAs(1, 0);
    await request.get('/settings/challonge/keys').expect(403);
    await request.post('/settings/challonge/keys').send({ keys: [A] }).expect(403);
    await request.delete(`/settings/challonge/keys/${body.keys[1].id}`).expect(403);
  });

  it('Sends the request again with the next key, and deletes the used up one.', async () => {
    await setKeys(A, B, C);
    status = { [A]: 429 };
    const response = await call({ method: "PUT", body: "score" });
    expect([response.status, await response.text()]).toEqual([200, "score"]);
    expect(used).toEqual([A, B]);
    expect(await saved()).toEqual([B, C]);
    // The headers of the caller still have the old key.
    await call();
    await challongeFetch("https://api.challonge.com/v1/tournaments/x/matches.json?api_key=" + A);
    expect(used).toEqual([A, B, B, B]);
    expect((await request.get('/settings/challonge/keys').expect(200)).body.request_count).toEqual(2);
  });

  it('Deletes a key once when several requests reach its limit.', async () => {
    await setKeys(A, B, C, D);
    status = { [A]: 429, [B]: 429 };
    const responses = await Promise.all([call(), call(), call(), call()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await saved()).toEqual([C, D]);
  });

  it('Keeps the keys when none can do the request.', async () => {
    await setKeys(A, B);
    status = { [A]: 429, [B]: 429 };
    expect((await call()).status).toEqual(429);
    expect(await saved()).toEqual([A, B]);
    await setKeys(A);
    expect((await call()).status).toEqual(429);
    expect(await saved()).toEqual([A]);
    // Another error does not use the spare keys: the second request is the one to API v1.
    await setKeys(A, B);
    status = { [A]: 404 };
    used = [];
    expect((await call()).status).toEqual(404);
    expect(used).toEqual([A, A]);
  });

  it('Passes over a spare key without access to the tournament.', async () => {
    await setKeys(A, B, C);
    status = { [A]: 429, [B]: 403 };
    expect((await call()).status).toEqual(200);
    expect(await saved()).toEqual([C, B]);
  });
});

describe('Pterodactyl', () => {
  let linked;
  it('Moves the panel of the settings to the list.', async () => {
    linked = await insert("game_server", {
      user_id: userId, ip_string: "127.0.0.1", port: 1, display_name: "Ptero", rcon_password: Utils.encrypt("r"), pterodactyl_id: "abc", in_use: 0
    });
    await setSettings({ "pterodactyl.enabled": "true", "pterodactyl.url": `${API}/one`, "pterodactyl.apiKey": "key-one" });
    await importPanelFromSettings();
    await importPanelFromSettings();
    const panels = await db.query("SELECT * FROM pterodactyl_panel");
    expect(panels.length).toBe(1);
    expect(Utils.decrypt(panels[0].api_key)).toBe("key-one");
    expect((await rowOf("game_server", linked)).pterodactyl_panel_id).toBe(panels[0].id);
    expect([getSetting("pterodactyl.url"), getSetting("pterodactyl.apiKey")]).toEqual(["", ""]);
  });

  it('Lists the servers of all the panels, even when one does not answer.', async () => {
    const list = (identifier) => ({ data: [{ attributes: { identifier, name: identifier } }], meta: { pagination: { total_pages: 1 } } });
    answers["GET /one/api/client"] = list("abc");
    answers["GET /one/api/client/servers/abc/resources"] = { attributes: { current_state: "running" } };
    answers["GET /two/api/client"] = list("abc");
    const { id } = (await request.post('/integrations/pterodactyl/panels').send({ name: "Two", url: `${API}/two/`, api_key: "key-two" }).expect(200)).body;
    await request.post('/integrations/pterodactyl/panels').send({ name: "Bad", url: "ftp://x", api_key: "k" }).expect(400);
    let { servers } = (await request.get('/servers/pterodactyl-list').expect(200)).body;
    expect(servers.map((s) => [s.panel_name, s.identifier, s.status])).toEqual([["Pterodactyl", "abc", "running"], ["Two", "abc", "unknown"]]);
    answers["GET /two/api/client"] = [500, {}];
    servers = (await request.get('/servers/pterodactyl-list').expect(200)).body.servers;
    expect(servers.length).toBe(1);

    // The same identifier on two panels: only the right one is asked.
    await request.put('/servers').send([{ server_id: linked, pterodactyl_id: "abc", pterodactyl_panel_id: id }]).expect(200);
    calls.length = 0;
    answers["GET /two/api/client/servers/abc/resources"] = { attributes: { current_state: "offline" } };
    answers["POST /two/api/client/servers/abc/power"] = [204, {}];
    await expect(startAndWait(await rowOf("game_server", linked), 1)).rejects.toThrow("did not become ready");
    expect(calls.map((c) => c.route)).toContain("POST /two/api/client/servers/abc/power");
    expect(new Set(calls.map((c) => c.authorization))).toEqual(new Set(["Bearer key-two"]));
  });

  it('Can unlink a server, for admins only.', async () => {
    await request.put('/servers').send([{ server_id: linked, pterodactyl_id: null }]).expect(200);
    expect(await rowOf("game_server", linked)).toMatchObject({ pterodactyl_id: null, pterodactyl_panel_id: null });
    await loginAs(0, 0);
    await request.put('/servers').send([{ server_id: linked, display_name: "Renamed", pterodactyl_id: "abc" }]).expect(200);
    expect((await rowOf("game_server", linked)).pterodactyl_id).toBeNull();
    await loginAs(1, 1);
  });

  it('Reads the delay in seconds.', async () => {
    await setSettings({ "pterodactyl.shutdownDelay": "120" });
    expect(getShutdownDelay()).toBe(120000);
    // Former default, in milliseconds.
    await setSettings({ "pterodactyl.shutdownDelay": "300000" });
    expect(getShutdownDelay()).toBe(300000);
  });
});

describe('Discord channels of a season', () => {
  const sent = [];
  const challonge = {};
  let status = 200;
  const realFetch = globalThis.fetch;
  beforeAll(async () => {
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(API)) return realFetch(url, init);
      if (new URL(url).hostname === "api.challonge.com") {
        const answer = challonge[new URL(url).pathname.split("/").pop()];
        return new Response(JSON.stringify({ data: answer ?? [] }), { status: answer ? 200 : 500 });
      }
      sent.push({ url, method: init.method, body: JSON.parse(init.body ?? "null") });
      return new Response(JSON.stringify({ id: `m${sent.length}` }), { status });
    };
    await setSettings({ "discord.enabled": "true" });
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await setSettings({ "discord.enabled": "false" });
  });

  it('Accepts only Discord, from the admins.', async () => {
    const put = (body) => request.put(`/seasons/${seasonId}/discord`).send(body);
    for (const live of ["http://localhost/", "https://discord.com.evil.test/api/webhooks/123456789012345678/a", "42", `${HOOK}a/../../x`]) {
      expect((await put({ live }).expect(400)).body.field).toBe("live");
    }
    await put({ announce: `${HOOK}announce`, veto: `${HOOK}veto`, results: HOOK.replace("discord", "discordapp") + "results", live: "" }).expect(200);
    expect((await request.get(`/seasons/${seasonId}/discord`).expect(200)).body)
      .toEqual({ announce: `${HOOK}announce`, veto: `${HOOK}veto`, schedule: null, live: null, results: `${HOOK}results`, enabled: true });
    expect(JSON.stringify((await request.get(`/seasons/${seasonId}`)).body)).not.toContain("webhooks");
    await request.get("/seasons/999999/discord").expect(404);
    await loginAs(0, 0);
    await request.get(`/seasons/${seasonId}/discord`).expect(403);
    await loginAs(1, 1);
  });

  it('Announces the matches and the results, without notifying anyone.', async () => {
    sent.length = 0;
    await announceNewMatch(matchId);
    await sendSeriesResultEvent({ matchid: String(matchId), matchUrl: "http://x", team1Name: "A", team2Name: "B", team1SeriesScore: 1, team2SeriesScore: 0, winnerName: "A" });
    expect(sent.map((s) => s.url)).toEqual([`${HOOK}announce`, `${HOOK}results`]);
    expect(sent[0].body.content).toContain("@everyone");
    expect(sent[0].body.allowed_mentions).toEqual({ parse: [] });
    // The vetoes have a channel of their own.
    await insert("veto", { match_id: matchId, team_name: "A", map: "de_nuke", pick_or_veto: "pick" });
    sent.length = 0;
    await sendVetoCompleteEmbed(matchId);
    expect(sent.map((s) => s.url)).toEqual([`${HOOK}veto`]);
    await request.post(`/seasons/${seasonId}/discord/test`).send({ channel: `${HOOK}announce` }).expect(200);
    status = 404;
    await request.post(`/seasons/${seasonId}/discord/test`).send({ channel: `${HOOK}announce` }).expect(502);
    status = 200;
  });

  it('Keeps a single message for the matches being played.', async () => {
    await db.query("UPDATE season_discord SET live = ? WHERE season_id = ?", [`${HOOK}live`, seasonId]);
    sent.length = 0;
    await Promise.all([updateScoreboard(), updateScoreboard(), updateScoreboard()]);
    expect(sent.map((s) => [s.method, s.url])).toEqual([["POST", `${HOOK}live?wait=true`]]);
    const score = (n) => db.query("UPDATE map_stats SET team1_score = ? WHERE match_id = ?", [n, matchId]);
    await score(5);
    await updateScoreboard();
    expect(sent[1]).toMatchObject({ method: "PATCH", url: `${HOOK}live/messages/m1` });
    expect(sent[1].body.content).toContain("5-0");
    // Discord does not answer: tried again the next time, in the same message.
    await score(6);
    status = 500;
    await updateScoreboard();
    status = 200;
    await updateScoreboard();
    expect(sent[3]).toMatchObject({ method: "PATCH", url: `${HOOK}live/messages/m1` });
  });

  it('Keeps a message with the matches to start of the season.', async () => {
    const pending = (id, a, b, round_id = "r1") => ({
      id, group_id: "g", round_id, settings: { format: { type: "best_of", options: { nb_match_sets: 3 } } },
      opponents: [a, b].map((name) => ({ participant: name ? { id: name.length + "9", name } : null }))
    });
    const list = "GET /toornament/organizer/v2/matches";
    await setSettings({ "toornament.clientId": "x", "toornament.clientSecret": "x", "toornament.apiKey": "x" });
    await db.query("UPDATE season SET is_challonge = 1, challonge_url = 't:88' WHERE id = ?", [seasonId]);
    // Another season without a channel: it is neither asked nor shown.
    const other = await insert("season", { user_id: userId, name: "Other", start_date: new Date(), is_challonge: 1, challonge_url: "t:89" });
    answers[list] = [200, [pending("1", "Alpha", "Bravo!"), pending("2", "Charlie", null), pending("3", "Delta", "Echo", "r2")]];
    await request.put(`/seasons/${seasonId}/discord`).send({ schedule: `${HOOK}next` }).expect(200);
    expect((await request.get(`/seasons/${seasonId}/discord`).expect(200)).body.schedule).toEqual(`${HOOK}next`);
    await until(() => sent.some((s) => s.url.includes("next")));
    const first = sent.find((s) => s.url.includes("next"));
    expect([first.method, first.url]).toEqual(["POST", `${HOOK}next?wait=true`]);
    expect(first.body.content).toEqual("**Int season**\n• **Alpha** vs **Bravo!** — `BO3`");
    const id = `m${sent.indexOf(first) + 1}`;
    sent.length = 0;
    await Promise.all([updateSchedule(), updateSchedule()]);
    expect(sent).toEqual([]);
    // Toornament does not answer: the message stays as it is.
    answers[list] = [500, {}];
    await updateSchedule();
    expect(sent).toEqual([]);
    answers[list] = [200, Array.from({ length: 100 }, (_, i) => pending(String(i), `Team number ${i}`, "Another team"))];
    await updateSchedule();
    expect(sent.map((s) => [s.method, s.url])).toEqual([["PATCH", `${HOOK}next/messages/${id}`]]);
    // Too long for a text.
    const long = sent[0].body;
    const lines = long.embeds.map((e) => e.description).join("");
    expect([long.content, long.embeds.length, lines.match(/^•/gm).length]).toEqual(["", 2, 100]);
    expect(Math.max(...long.embeds.map((e) => e.description.length))).toBeLessThanOrEqual(4096);
    answers[list] = [200, Array.from({ length: 200 }, (_, i) => pending(String(i), `Team number ${i}`, "Another team"))];
    await updateSchedule();
    const longest = sent[1].body.embeds.map((e) => e.description).join("");
    expect([longest.length <= 6000, longest.endsWith("`BO3`\n…")]).toEqual([true, true]);
    answers[list] = [200, []];
    await updateSchedule();
    expect(sent[2].body).toMatchObject({ content: expect.stringContaining("Aucun match"), embeds: [] });
    // The same channel as the global one: a single message is kept there.
    sent.length = 0;
    await setSettings({ "discord.channels.schedule": JSON.stringify([`${HOOK}next`]) });
    await updateSchedule();
    await updateSchedule();
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ["DELETE", `${HOOK}next/messages/${id}`], ["POST", `${HOOK}next?wait=true`], ["PATCH", `${HOOK}next/messages/m2`]
    ]);
    await setSettings({ "discord.channels.schedule": "[]", "discord.msgid.schedule.123456789012345678": "" });
    await db.query("UPDATE season_discord SET schedule = NULL WHERE season_id = ?", [seasonId]);
    await db.query("DELETE FROM season WHERE id = ?", [other]);
  });

  it('Keeps one message in the global channels too, with a webhook as long as the real ones.', async () => {
    const hook = `${HOOK}${"a".repeat(68)}`;
    const channels = { "discord.channels.schedule": JSON.stringify([hook]), "discord.channels.scoreboard": JSON.stringify([hook]) };
    await setSettings(channels);
    sent.length = 0;
    for (const update of [updateSchedule, updateScoreboard]) {
      await update();
      await update();
    }
    const [first, again, board, boardAgain] = sent.filter((s) => s.url.startsWith(hook));
    expect([first, again].map((s) => [s.method, s.url])).toEqual([["POST", `${hook}?wait=true`], ["PATCH", `${hook}/messages/m1`]]);
    expect([board.method, boardAgain.method]).toEqual(["POST", "PATCH"]);
    // Kept after a restart, without the token of the webhook.
    const saved = await db.query("SELECT setting_key FROM settings WHERE setting_key LIKE 'discord.msgid.s%.123456789012345678'");
    expect(saved.length).toBe(2);
    await setSettings({ "discord.channels.schedule": "[]", "discord.channels.scoreboard": "[]" });
  });

  it('Shows the matches of a Challonge season too.', async () => {
    await setSettings({ "challonge.apiKey": "key-aaaa-0001" });
    const id = await insert("season", { user_id: userId, name: "Chal", start_date: new Date(), is_challonge: 1, challonge_url: "chal" });
    await insert("season_challonge_tournament", { season_id: id, challonge_slug: "chal", label: "Main", display_order: 0 });
    await insert("season_discord", { season_id: id, schedule: `${HOOK}chal` });
    challonge["matches.json"] = [{ id: "5", attributes: { state: "open", round: 1 }, relationships: { player1: { data: { id: "1" } }, player2: { data: { id: "2" } } } }];
    challonge["participants.json"] = [{ id: "1", attributes: { name: "One" } }, { id: "2", attributes: { name: "Two" } }];
    sent.length = 0;
    await updateSchedule();
    expect(sent.map((s) => s.url)).toEqual([`${HOOK}chal?wait=true`]);
    expect(sent[0].body.content).toEqual("**Chal**\n__Main__\n• **One** vs **Two** — Ronde 1 — `BO1`");
    await db.query("DELETE FROM season WHERE id = ?", [id]);
    await db.query("UPDATE season SET is_challonge = 0, challonge_url = NULL WHERE id = ?", [seasonId]);
    await setSettings({ "challonge.apiKey": "" });
  });
});

describe('Challonge tournaments of someone else', () => {
  const realFetch = globalThis.fetch;
  let calls, isAdmin, seasonOf;
  const participants = [{ id: 11, name: "One", group_player_ids: [91] }, { id: 12, name: null, display_name: "Two", group_player_ids: [92] }];
  const matches = [
    { id: 501, state: "open", round: 1, player1_id: 12, player2_id: 11, scores_csv: "", group_id: null, identifier: "A" },
    { id: 502, state: "complete", round: 1, player1_id: 91, player2_id: 92, winner_id: 92, scores_csv: "5-13,10-13", group_id: 7, identifier: "B" }
  ];
  const v1 = {
    "GET shared/participants/11": { participant: participants[0] },
    "GET shared/participants/12": { participant: participants[1] },
    "GET shared": { tournament: { id: 1, name: "Shared", start_at: "2027-02-01T10:00:00Z" } },
    "GET shared/participants": participants.map((participant) => ({ participant })),
    "GET shared/matches": matches.map((match) => ({ match })),
    "GET shared/matches/501": { match: matches[0] },
    "GET shared/matches/502": { match: matches[1] }
  };

  beforeAll(async () => {
    globalThis.fetch = async (url, options = {}) => {
      const target = new URL(url);
      if (target.hostname !== "api.challonge.com") return realFetch(url, options);
      const [, version, path] = target.pathname.match(/^\/(v[\d.]+)\/tournaments\/(.+)\.json$/);
      const route = `${options.method ?? "GET"} ${path}`;
      calls.push([version, route, options.body && version === "v1" ? JSON.parse(options.body) : undefined].filter(Boolean));
      if (version === "v2.1") return new Response("{}", { status: path.startsWith("mine") && !path.includes("matches/") ? 200 : 404 });
      if (!route.startsWith("GET")) return new Response("{}", { status: isAdmin ? 200 : 401 });
      return new Response(JSON.stringify(v1[route] ?? {}), { status: v1[route] ? 200 : 404 });
    };
    await setSettings({ "challonge.apiKey": "key-aaaa-0001", "challonge.apiKeys": "[]" });
    await loginAs(1, 1);
    seasonOf = await insert("season", { user_id: userId, name: "Shared", start_date: new Date(), is_challonge: 1, challonge_url: "shared" });
    await db.query("UPDATE team SET challonge_team_id = ? WHERE id = ?", [11, teamIds[0]]);
    await db.query("UPDATE team SET challonge_team_id = ? WHERE id = ?", [12, teamIds[1]]);
  });
  beforeEach(() => { calls = []; isAdmin = true; });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await db.query("DELETE FROM season WHERE id = ?", [seasonOf]);
    await db.query("UPDATE team SET challonge_team_id = NULL WHERE id IN (?)", [teamIds]);
    await setSettings({ "challonge.apiKey": "" });
  });

  it('Are added, and read with API v1 afterwards.', async () => {
    const add = (challonge_slug) => request.post(`/seasons/${seasonOf}/challonge/tournaments`).send({ challonge_slug });
    expect((await add("nothing").expect(400)).body.message).toContain("introuvable (HTTP 404)");
    calls = [];
    const { body } = await add("shared").expect(200);
    expect([body.name, body.message.includes("admin")]).toEqual(["Shared", true]);
    expect(calls.map((c) => c[0])).toEqual(["v2.1", "v1", "v1"]);
    calls = [];
    const list = (await request.get(`/seasons/${seasonOf}/challonge/matches`).expect(200)).body.matches;
    expect(calls.every((c) => c[0] === "v1")).toBe(true);
    expect(list.map((m) => [m.id, m.player1.name, m.player2.name, m.player1.local_team.id, m.winner_id, m.group_id]))
      .toEqual([[501, "Two", "One", teamIds[1], null, null], [502, "One", "Two", teamIds[0], 12, "7"]]);
    expect(list[1].score_in_sets).toEqual([[5, 13], [10, 13]]);
    const prefill = (await request.get(`/seasons/${seasonOf}/challonge/matches/502/prefill`).expect(200)).body;
    expect([prefill.team1.id, prefill.team2.id]).toEqual([teamIds[0], teamIds[1]]);
  });

  it('Receive the scores in the order of their players, and the end of the matches.', async () => {
    const id = await insert("`match`", { user_id: userId, team1_id: teamIds[0], team2_id: teamIds[1], season_id: seasonOf, max_maps: 1, title: "x", skip_veto: 1, challonge_id: 501, api_key: "k" });
    const map = await insert("map_stats", { match_id: id, map_number: 0, map_name: "de_nuke", team1_score: 13, team2_score: 5, start_time: new Date() });
    const update = (winner) => updateChallonge(id, seasonOf, teamIds[0], teamIds[1], 1, winner);
    await markUnderway(id, seasonOf);
    await update(null);
    expect(calls).toEqual([["v1", "POST shared/matches/501/mark_as_underway"], ["v1", "PUT shared/matches/501", { match: { scores_csv: "5-13" } }]]);
    calls = [];
    await update("team1");
    expect(calls[0]).toEqual(["v1", "PUT shared/matches/501", { match: { scores_csv: "5-13", winner_id: 11 } }]);
    // Group stage: the winner has another ID there.
    calls = [];
    await db.query("UPDATE `match` SET challonge_id = 502 WHERE id = ?", [id]);
    await update("team1");
    expect(calls[0]).toEqual(["v1", "PUT shared/matches/502", { match: { scores_csv: "13-5", winner_id: 91 } }]);
    // Not an admin.
    isAdmin = false;
    await update(null);
    await db.query("DELETE FROM map_stats WHERE id = ?", [map]);
    await db.query("DELETE FROM `match` WHERE id = ?", [id]);
  });

  it('Are not looked for when only a match is missing.', async () => {
    const { challongeFetch, CHALLONGE_V2_BASE } = await import('../src/utility/challongeV2.js');
    for (let i = 0; i < 2; i++) expect((await challongeFetch(`${CHALLONGE_V2_BASE}/tournaments/mine/matches/1.json`)).status).toBe(404);
    expect(calls).toEqual([["v2.1", "GET mine/matches/1"], ["v2.1", "GET mine"], ["v2.1", "GET mine/matches/1"]]);
  });
});

describe('DatHost', () => {
  const server = "/dathost/game-servers";
  const ready = async () => true;

  beforeAll(async () => {
    answers["GET /release"] = { assets: [
      { name: "MatchZy-1-with-cssharp-windows.zip", browser_download_url: `${API}/windows` },
      { name: "MatchZy-1-with-cssharp-linux.zip", browser_download_url: `${API}/linux` }
    ] };
    answers["GET /linux"] = Buffer.from("PLUGIN");
    answers[`POST ${server}`] = { id: "dh1" };
    for (const path of ["files/matchzy.zip", "unzip/matchzy.zip", "start"]) answers[`POST ${server}/dh1/${path}`] = {};
    answers[`GET ${server}/dh1`] = { on: true, booting: false, ip: "1.2.3.4", ports: { game: 27100, gotv: 27101 } };
    answers[`DELETE ${server}/dh1`] = {};
  });

  it('Is refused until it is set up, and to the users.', async () => {
    await request.get('/integrations/dathost').expect(200, { enabled: false });
    await request.post('/integrations/dathost/servers').expect(503);
    await setSettings({ "dathost.enabled": "true", "dathost.email": "a@b.c", "dathost.password": "pw", "dathost.location": "paris" });
    await loginAs(0, 0);
    await request.post('/integrations/dathost/servers').expect(403);
    await loginAs(1, 1);
    expect((await request.get('/settings?safe=1')).body["dathost.password"]).toBe("****");
  });

  it('Rents a server, installs the plugin, then deletes it after the match.', async () => {
    calls.length = 0;
    const id = await createDathostServer(userId, ready);
    expect(await claimServer(id)).toBe(false);
    await until(async () => (await getDathostServerStatus(id)).status === "ready");
    expect(calls.map((c) => c.route)).toEqual([
      `POST ${server}`, "GET /release", "GET /linux", `POST ${server}/dh1/files/matchzy.zip`, `POST ${server}/dh1/unzip/matchzy.zip`,
      `POST ${server}/dh1/start`, `GET ${server}/dh1`
    ]);
    expect(calls[0].authorization).toBe("Basic " + Buffer.from("a@b.c:pw").toString("base64"));
    expect(calls[0].body).toContain("location=paris");
    expect(calls[3].body).toContain("PLUGIN");
    expect(await rowOf("game_server", id)).toMatchObject({ ip_string: "1.2.3.4", port: 27100, gotv_port: 27101, in_use: 0 });

    // Used by a match: never deleted, even an hour later.
    expect(await claimServer(id)).toBe(true);
    await db.query("UPDATE `match` SET server_id = ? WHERE id = ?", [id, matchId]);
    await deleteDueDathostServers();
    expect(await rowOf("game_server", id)).toBeDefined();
    // Given back: kept for the demo, but not for another match.
    await releaseServer(id);
    expect(await claimServer(id)).toBe(false);
    await deleteDueDathostServers();
    expect(await rowOf("game_server", id)).toBeDefined();

    // DatHost does not answer: the server is not forgotten.
    await db.query("UPDATE game_server SET dathost_delete_at = NOW() - INTERVAL 1 SECOND WHERE id = ?", [id]);
    answers[`DELETE ${server}/dh1`] = [500, {}];
    await deleteDueDathostServers();
    expect(await rowOf("game_server", id)).toBeDefined();
    answers[`DELETE ${server}/dh1`] = {};
    await deleteDueDathostServers();
    expect(await rowOf("game_server", id)).toBeUndefined();
    expect((await rowOf("`match`", matchId)).server_id).toBeNull();
  });

  it('Deletes a server that could not be prepared, and one removed by hand.', async () => {
    answers[`POST ${server}/dh1/start`] = [500, { error: "no slot" }];
    const failed = await createDathostServer(userId, ready);
    await until(async () => (await getDathostServerStatus(failed)).status === "failed");
    expect((await request.get(`/integrations/dathost/servers/${failed}`)).body.message).toContain("HTTP 500");
    answers[`POST ${server}/dh1/start`] = {};
    const unused = await createDathostServer(userId, ready);
    await until(async () => (await getDathostServerStatus(unused)).status === "ready");
    await request.delete('/servers').send([{ server_id: unused }]).expect(200);
    calls.length = 0;
    await deleteDueDathostServers();
    expect(calls.map((c) => c.route)).toEqual([`DELETE ${server}/dh1`, `DELETE ${server}/dh1`]);
    expect([await rowOf("game_server", failed), await rowOf("game_server", unused)]).toEqual([undefined, undefined]);
  });
});

describe('Theme', () => {
  it('Is saved with the account.', async () => {
    await request.put('/users/preferences').send({ theme: "pink" }).expect(400);
    await request.put('/users/preferences').send({ theme: "light" }).expect(200);
    expect((await request.get('/isloggedin')).body.theme).toBe("light");
    await agent(app).put('/users/preferences').send({ theme: "dark" }).expect(302);
  });
});
