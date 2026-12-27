import { createServer } from 'http';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { agent } from 'supertest';

// Local copy of the Toornament API: its address must be known before the app is loaded.
const toornament = { matches: {}, games: {}, tournaments: [], patches: [], tokens: 0, refuseMap: false };
const fakeApi = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const answer = (status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/oauth/v2/token") { toornament.tokens++; return answer(200, { access_token: "T", expires_in: 3600 }); }
    const path = url.pathname.replace("/organizer/v2", "");
    if (req.method === "PATCH") {
      const data = JSON.parse(body);
      if (toornament.refuseMap && data.properties) return answer(400, {});
      toornament.patches.push({ path, ...data });
      return answer(200, {});
    }
    /** One page of a list, as asked in the Range header. */
    const page = (items) => {
      const [first, last] = req.headers.range.split("=")[1].split("-").map(Number);
      res.setHeader("Content-Range", `items ${first}-${last}/${items.length}`);
      return answer(206, items.slice(first, last + 1));
    };
    if (path === "/tournaments") return page(toornament.tournaments);
    if (path.startsWith("/tournaments/")) {
      const tournament = toornament.tournaments.find((t) => t.id === path.split("/")[2]);
      return tournament ? answer(200, tournament) : answer(404, {});
    }
    if (path === "/participants") return page([{ id: "601", name: "Imported" }]);
    if (path.endsWith("/games")) return page(toornament.games[path.split("/")[2]] ?? []);
    if (path === "/matches") return answer(200, Object.values(toornament.matches));
    const match = toornament.matches[path.split("/")[2]];
    return match ? answer(200, match) : answer(404, {});
  });
});
await new Promise((resolve) => fakeApi.listen(0, "127.0.0.1", resolve));
process.env.TOORNAMENT_API_URL = `http://127.0.0.1:${fakeApi.address().port}`;

const { default: app } = await import('../app.js');
const { db } = await import('../src/services/db.js');
const { setSetting } = await import('../src/services/settings.js');
const { moveMatchToServer } = await import('../src/services/matchadmin.js');
const { default: update_toornament_match } = await import('../src/services/toornament.js');
const { parseTournamentId } = await import('../src/services/toornament.js');
const { readPauseReply } = await import('../src/utility/serverrcon.js');
const { buildMatchPutBody } = await import('../src/utility/challongeV2.js');
const { default: Utils } = await import('../src/utility/utils.js');

const MOCK_STEAM_ID = '76561198025644194';
const KEY = "ADMINTESTKEY";
let request, mockId, ownerId, teamIds, seasonId;

const loginAs = async (admin, super_admin) => {
  await db.query("UPDATE user SET admin = ?, super_admin = ? WHERE steam_id = ?", [admin, super_admin, MOCK_STEAM_ID]);
  request = agent(app);
  await request.get('/auth/steam/return').expect(302);
};
const insert = async (table, row) => (await db.query(`INSERT INTO ${table} SET ?`, [row])).insertId;
const insertMatch = (extra = {}) => insert("`match`", {
  user_id: ownerId, team1_id: teamIds[0], team2_id: teamIds[1], team1_string: "Adm A", team2_string: "Adm B",
  max_maps: 3, title: "Adm", skip_veto: 1, veto_mappool: "de_nuke de_mirage de_dust2", api_key: KEY,
  start_time: new Date(), plugin_version: "0.15.0", ...extra
});
const insertServer = (extra = {}) => insert("game_server", {
  user_id: ownerId, ip_string: "127.0.0.1", port: 1, display_name: "Adm", rcon_password: Utils.encrypt("rcon"), public_server: 1, ...extra
});
const rowsOf = async (table, id) =>
  Number((await db.query(`SELECT COUNT(*) AS cnt FROM ${table} WHERE match_id = ?`, [id]))[0].cnt);
const send = (matchid, body) => request.post('/v2').set('Authorization', KEY).send({ matchid, map_number: 0, ...body }).expect(200);
const toornamentMatch = (id, first = "501", second = "502") => {
  toornament.matches[id] = { id, opponents: [first, second].map((p, i) => ({ number: i + 1, participant: { id: p } })) };
};
/** Sent data of a Toornament match, once the reports in progress are over. */
const patchesOf = async (id, path = "") => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return toornament.patches.filter((p) => p.path === `/matches/${id}${path}`);
};
const scores = (patch) => patch.opponents.map((o) => [o.score, o.result]);

beforeAll(async () => {
  await agent(app).get('/auth/steam/return').expect(302);
  mockId = (await db.query("SELECT id FROM user WHERE steam_id = ?", [MOCK_STEAM_ID]))[0].id;
  ownerId = await insert("user", { steam_id: "910001", name: "Owner", api_key: Utils.encrypt("OWNER") });
  teamIds = [];
  for (const [name, challonge_team_id] of [["Adm A", 501], ["Adm B", 502]])
    teamIds.push(await insert("team", { user_id: ownerId, name, tag: name, challonge_team_id }));
  seasonId = await insert("season", { user_id: ownerId, name: "Adm", start_date: new Date(), is_challonge: 1, challonge_url: "t:777" });
  for (const key of ["clientId", "clientSecret", "apiKey"]) await setSetting(`toornament.${key}`, "x");
  await loginAs(1, 1);
});

describe("Toornament seasons", () => {
  it("Should read the ID of a tournament.", () => {
    expect(parseTournamentId("t:123")).toEqual("123");
    expect(parseTournamentId(" 123 ")).toEqual("123");
    expect(parseTournamentId("t:https://play.toornament.com/en_US/tournaments/456/stages/1/")).toEqual("456");
    expect(parseTournamentId("organizer.toornament.com/tournaments/456/settings")).toEqual("456");
    for (const value of ["", "t:", "abc", "12a", "https://example.com/tournaments/456", "https://toornament.com.example.com/tournaments/456",
      "https://play.toornament.com/456", "https://play.toornament.com/tournaments/", "toornament.com/".repeat(5000)]) expect(parseTournamentId(value)).toBe(null);
  });

  it("Should list the CS2 tournaments of every page, with the imported ones.", async () => {
    toornament.tournaments = Array.from({ length: 60 }, (_, i) => ({ id: String(1000 + i), name: `T${i}`, discipline: "counterstrike2" }));
    toornament.tournaments.push({ id: "777", name: "Short", full_name: "Imported one", discipline: "counterstrike2", scheduled_date_start: "2026-12-01" });
    toornament.tournaments.push({ id: "2000", name: "Other game", discipline: "leagueoflegends" });
    const { body } = await request.get("/seasons/toornament/tournaments").expect(200);
    expect(body.tournaments.length).toEqual(61);
    expect(body.hidden).toEqual(1);
    expect(body.tournaments.filter((t) => t.imported)).toEqual([
      { id: "777", name: "Imported one", status: null, start_date: "2026-12-01", imported: true }
    ]);
    expect((await request.get("/seasons/toornament/tournaments?all=1").expect(200)).body.tournaments.length).toEqual(62);
  });

  it("Should import a tournament from its URL.", async () => {
    const send = (tournament_id) => request.post("/seasons/challonge").send([{ tournament_id, import_teams: true }]);
    const { body } = await send("t:https://play.toornament.com/fr/tournaments/1003/").expect(200);
    const [season] = await db.query("SELECT name, challonge_url, start_date FROM season WHERE id = ?", [body.id]);
    expect([season.name, season.challonge_url]).toEqual(["T3", "t:1003"]);
    expect(new Date(season.start_date).getFullYear()).toBeGreaterThan(2000);
    expect((await db.query("SELECT id FROM team WHERE challonge_team_id = 601")).length).toEqual(1);
    const count = async () => Number((await db.query("SELECT COUNT(*) AS cnt FROM season"))[0].cnt);
    const before = await count();
    await send("t:999999").expect(500);
    expect(await count()).toEqual(before);
  });

  it("Should give the state of our match, and leave out a cancelled one.", async () => {
    toornamentMatch("8000");
    const stateOf = async () => {
      const { body } = await request.get(`/seasons/${seasonId}/toornament/matches`).expect(200);
      const match = body.matches.find((m) => m.id === "8000");
      return [match.g5_match_id, match.g5_live];
    };
    expect(await stateOf()).toEqual([null, false]);
    const id = await insertMatch({ season_id: seasonId, toornament_id: "8000" });
    expect(await stateOf()).toEqual([id, true]);
    await db.query("UPDATE `match` SET end_time = NOW() WHERE id = ?", [id]);
    expect(await stateOf()).toEqual([id, false]);
    await db.query("UPDATE `match` SET cancelled = 1 WHERE id = ?", [id]);
    expect(await stateOf()).toEqual([null, false]);
    delete toornament.matches["8000"];
  });

  it("Should give the maps of a match of the season only.", async () => {
    toornament.matches["8001"] = { id: "8001", tournament_id: "777", opponents: [] };
    toornament.matches["8002"] = { id: "8002", tournament_id: "778", opponents: [] };
    toornament.games["8001"] = [
      { number: 2, status: "pending", opponents: [{ number: 1 }, { number: 2 }] },
      { number: 1, status: "completed", properties: { map: "de_nuke" }, opponents: [{ number: 2, score: 9, result: "loss" }, { number: 1, score: 13, result: "win" }] }
    ];
    const { body } = await request.get(`/seasons/${seasonId}/toornament/matches/8001/games`).expect(200);
    expect(body.games).toEqual([
      { number: 1, status: "completed", map: "de_nuke", opponents: [{ score: 13, result: "win" }, { score: 9, result: "loss" }] },
      { number: 2, status: "pending", map: null, opponents: [{ score: null, result: null }, { score: null, result: null }] }
    ]);
    for (const id of ["8002", "8003", "x"]) await request.get(`/seasons/${seasonId}/toornament/matches/${id}/games`).expect(404);
    delete toornament.matches["8001"];
    delete toornament.matches["8002"];
  });

  it("Should list the tournaments for the admins only.", async () => {
    await loginAs(0, 0);
    await request.get("/seasons/toornament/tournaments").expect(403);
    await loginAs(1, 1);
  });
});

describe("Pause from the panel", () => {
  it("Should read the reply of the server.", () => {
    expect(readPauseReply("[MatchZy] Match paused.")).toEqual({ done: true });
    expect(readPauseReply("")).toEqual({ done: true });
    expect(readPauseReply("[MatchZy] Refused: halftime\r\n")).toEqual({ done: false, reason: "halftime" });
  });
});

describe("Toornament scores", () => {
  let matchId;
  const round = (round_number, score1, score2) => send(matchId, {
    event: "round_end", round_number, reason: 8, winner: { team: "team1", side: "3" },
    team1: { id: teamIds[0], score: score1, score_ct: score1, score_t: 0, starting_side: "CT", players: [] },
    team2: { id: teamIds[1], score: score2, score_ct: 0, score_t: score2, starting_side: "T", players: [] }
  });
  const mapEnd = (map_number, winner, score1, score2, series1, series2) => send(matchId, {
    event: "map_result", map_number, winner: { team: winner, side: "3" },
    team1: { id: teamIds[0], name: "Adm A", score: score1, score_ct: 0, score_t: 0, series_score: series1 },
    team2: { id: teamIds[1], name: "Adm B", score: score2, score_ct: 0, score_t: 0, series_score: series2 }
  });

  it("Should send the running score to the linked match, in the order of Toornament.", async () => {
    toornamentMatch("9000");
    toornamentMatch("9001", "502", "501");
    matchId = await insertMatch({ season_id: seasonId, toornament_id: "9001" });
    await send(matchId, { event: "going_live" });
    await round(1, 1, 0);
    const [last] = (await patchesOf("9001", "/games/1")).slice(-1);
    expect(last.status).toEqual("running");
    expect(last.properties).toEqual({ map: "de_nuke" });
    expect(scores(last)).toEqual([[0, null], [1, null]]);
    expect((await patchesOf("9001", "/games/2"))).toEqual([{ path: "/matches/9001/games/2", properties: { map: "de_mirage" } }]);
    // Another match between the same teams is left alone.
    expect(await patchesOf("9000")).toEqual([]);
    expect(toornament.tokens).toEqual(1);
  });
  it("Should not send the same data twice.", async () => {
    const before = toornament.patches.length;
    await update_toornament_match("777", matchId);
    expect(toornament.patches.length).toEqual(before);
  });
  it("Should complete the map, then the match.", async () => {
    await mapEnd(0, "team1", 13, 5, 1, 0);
    const [game] = (await patchesOf("9001", "/games/1")).slice(-1);
    expect(game.status).toEqual("completed");
    expect(scores(game)).toEqual([[5, "loss"], [13, "win"]]);
    expect(scores((await patchesOf("9001")).slice(-1)[0])).toEqual([[0, null], [1, null]]);
    await send(matchId, { event: "series_end", winner: { team: "team1", side: "3" }, team1_series_score: 2, team2_series_score: 0 });
    expect(scores((await patchesOf("9001")).slice(-1)[0])).toEqual([[0, "loss"], [1, "win"]]);
  });
  it("Should send a draw as a draw, and no result for a match that was stopped.", async () => {
    toornamentMatch("9002");
    matchId = await insertMatch({ season_id: seasonId, toornament_id: "9002", max_maps: 1 });
    await send(matchId, { event: "going_live" });
    await mapEnd(0, "none", 15, 15, 0, 0);
    await send(matchId, { event: "series_end", winner: { team: "none", side: "" }, team1_series_score: 0, team2_series_score: 0 });
    expect(scores((await patchesOf("9002")).slice(-1)[0])).toEqual([[15, "draw"], [15, "draw"]]);

    toornamentMatch("9003");
    matchId = await insertMatch({ season_id: seasonId, toornament_id: "9003", max_maps: 1 });
    await send(matchId, { event: "going_live" });
    await round(1, 1, 0);
    await send(matchId, { event: "series_end", winner: { team: "none", side: "" }, team1_series_score: 0, team2_series_score: 0 });
    expect(scores((await patchesOf("9003")).slice(-1)[0])).toEqual([[1, null], [0, null]]);
  });
  it("Should still send the score when the discipline has no map.", async () => {
    toornament.refuseMap = true;
    toornamentMatch("9004");
    matchId = await insertMatch({ season_id: seasonId, toornament_id: "9004" });
    await send(matchId, { event: "going_live" });
    await round(1, 0, 1);
    toornament.refuseMap = false;
    expect(scores((await patchesOf("9004", "/games/1")).slice(-1)[0])).toEqual([[0, null], [1, null]]);
  });
  it("Should mark a tie on Challonge.", () => {
    const { match, tie } = buildMatchPutBody(1, 2, [15], [15], "draw").data.attributes;
    expect([tie, match[0].rank, match[1].rank, match[0].advancing, match[1].advancing]).toEqual([true, 1, 1, false, false]);
    const won = buildMatchPutBody(1, 2, [13], [5], "team1").data.attributes;
    expect([won.tie, won.match[0].rank, won.match[1].rank]).toEqual([false, 1, 2]);
  });
});

describe("Unlink from Toornament", () => {
  it("Should stop the reports, also for the match found by its teams.", async () => {
    toornamentMatch("9005");
    const id = await insertMatch({ season_id: seasonId, toornament_id: "9005" });
    expect((await request.get(`/matches/${id}`).expect(200)).body.match.toornament_linked).toBe(true);
    await request.post(`/matches/${id}/toornament/unlink`).expect(200);
    expect((await request.get(`/matches/${id}`).expect(200)).body.match.toornament_linked).toBe(false);
    const before = toornament.patches.length;
    await send(id, { event: "going_live" });
    await patchesOf("9005");
    expect(toornament.patches.length).toEqual(before);
    await request.post(`/matches/${id}/toornament/unlink`).expect(409);
  });
  it("Should refuse a user who is not an admin or the owner, even without a server.", async () => {
    const id = await insertMatch({ season_id: seasonId });
    await loginAs(0, 0);
    await request.post(`/matches/${id}/toornament/unlink`).expect(403);
    await request.put('/matches').send([{ match_id: id, title: "Hacked", cancelled: 1 }]).expect(403);
    await loginAs(1, 1);
  });
});

describe("Complete deletion", () => {
  const TABLES = ["map_stats", "player_stats", "veto", "veto_side", "match_pause", "match_cvar", "match_spectator", "match_audit"];
  const fill = async (id, demoFile) => {
    const map_id = await insert("map_stats", { match_id: id, map_number: 0, map_name: "de_nuke", start_time: new Date(), demoFile });
    await insert("player_stats", { match_id: id, map_id, team_id: teamIds[0], steam_id: MOCK_STEAM_ID, name: "P" });
    const veto_id = await insert("veto", { match_id: id, team_name: "Adm A", map: "de_nuke", pick_or_veto: "pick" });
    await insert("veto_side", { match_id: id, veto_id, team_name: "Adm A", map: "de_nuke", side: "CT" });
    await insert("match_pause", { match_id: id, pause_type: "tech", paused: 1 });
    await insert("match_cvar", { match_id: id, cvar_name: "a", cvar_value: "1" });
    await insert("match_spectator", { match_id: id, auth: MOCK_STEAM_ID });
    await insert("match_audit", { match_id: id, user_id: ownerId, cmd_used: "x" });
    mkdirSync(`public/backups/${id}`, { recursive: true });
    writeFileSync(`public/backups/${id}/b.cfg`, "x");
    mkdirSync("public/demos", { recursive: true });
    writeFileSync(`public/demos/${demoFile}`, "x");
  };
  it("Should not delete a match in progress, nor the match of someone else.", async () => {
    const id = await insertMatch();
    await request.delete('/matches').send([{ match_id: id }]).expect(403);
    await db.query("UPDATE `match` SET end_time = NOW() WHERE id = ?", [id]);
    await loginAs(1, 0);
    await request.delete('/matches').send([{ match_id: id }]).expect(403);
    expect((await db.query("SELECT id FROM `match` WHERE id = ?", [id])).length).toEqual(1);
    await loginAs(1, 1);
  });
  it("Should delete a finished match with everything linked to it, and nothing else.", async () => {
    const id = await insertMatch({ end_time: new Date() });
    const other = await insertMatch({ end_time: new Date() });
    await fill(id, `jest_${id}.zip`);
    await fill(other, `jest_${other}.zip`);
    await request.delete('/matches').send([{ match_id: id }]).expect(200);
    for (const table of TABLES) expect([table, await rowsOf(table, id), await rowsOf(table, other)]).toEqual([table, 0, 1]);
    expect((await db.query("SELECT id FROM `match` WHERE id = ?", [id])).length).toEqual(0);
    expect([existsSync(`public/backups/${id}`), existsSync(`public/demos/jest_${id}.zip`)]).toEqual([false, false]);
    expect([existsSync(`public/backups/${other}/b.cfg`), existsSync(`public/demos/jest_${other}.zip`)]).toEqual([true, true]);
    await request.delete('/matches').send([{ match_id: other }]).expect(200);
    expect(existsSync(`public/backups/${other}`)).toBe(false);
  });
});

describe("Move to another server", () => {
  let oldServer, newServer, matchId, calls;
  const inUse = async (id) => (await db.query("SELECT in_use FROM game_server WHERE id = ?", [id]))[0].in_use;
  const serverOf = async () => (await db.query("SELECT server_id FROM `match` WHERE id = ?", [matchId]))[0].server_id;
  /** Game servers: `free` says whether the new one has no match. */
  const connect = ({ free = true, loads = true } = {}) => (row) => ({
    isServerAlive: async () => true,
    isGet5Available: async () => { if (free === null) throw new Error("down"); return free; },
    endMatchForServerMove: async () => { calls.push(["end", row.id]); return true; },
    restoreBackupFromURL: async (url) => { calls.push(["backup", row.id, url]); if (loads) free = false; return ""; },
    prepareGet5Match: async (url) => { calls.push(["load", row.id, url]); return loads; }
  });
  beforeEach(async () => {
    calls = [];
    oldServer = await insertServer({ in_use: 1 });
    newServer = await insertServer({ in_use: 0 });
    matchId = await insertMatch({ server_id: oldServer });
    mkdirSync(`public/backups/${matchId}`, { recursive: true });
    writeFileSync(`public/backups/${matchId}/round3.cfg`, "x");
  });
  afterEach(async () => {
    await db.query("UPDATE `match` SET end_time = NOW() WHERE id = ?", [matchId]);
    await request.delete('/matches').send([{ match_id: matchId }]).expect(200);
  });
  it("Should end the match on the old server, then restore the backup on the new one.", async () => {
    const res = await moveMatchToServer(matchId, newServer, "round3.cfg", connect());
    expect(res.loaded).toBe(true);
    expect(calls.map((c) => c.slice(0, 2))).toEqual([["end", oldServer], ["backup", newServer]]);
    expect(calls[1][2]).toMatch(new RegExp(`/backups/${matchId}/round3.cfg$`));
    expect([await serverOf(), await inUse(oldServer), await inUse(newServer)]).toEqual([newServer, 0, 1]);
  });
  it("Should load the match from the start without a backup.", async () => {
    expect((await moveMatchToServer(matchId, newServer, null, connect())).loaded).toBe(true);
    expect(calls[1].slice(0, 2)).toEqual(["load", newServer]);
  });
  it("Should say when the new server did not load the backup.", async () => {
    expect((await moveMatchToServer(matchId, newServer, "round3.cfg", connect({ loads: false }))).loaded).toBe(false);
    expect([await serverOf(), await inUse(oldServer), await inUse(newServer)]).toEqual([newServer, 0, 1]);
  });
  it("Should wait for the new server while the restore changes its map.", async () => {
    let checks = 0;
    const res = await moveMatchToServer(matchId, newServer, "round3.cfg", (row) => ({
      ...connect()(row),
      isGet5Available: async () => {
        checks++;
        if (checks === 2) throw new Error("changing map");
        return checks === 1;
      }
    }));
    expect([res.loaded, checks]).toEqual([true, 3]);
  });
  it("Should change nothing when the new server is not ready, or the backup does not exist.", async () => {
    for (const free of [false, null])
      await expect(moveMatchToServer(matchId, newServer, "round3.cfg", connect({ free }))).rejects.toMatchObject({ status: 412 });
    await expect(moveMatchToServer(matchId, newServer, "../x.cfg", connect())).rejects.toMatchObject({ status: 412 });
    await expect(moveMatchToServer(matchId, oldServer, null, connect())).rejects.toMatchObject({ status: 412 });
    expect(calls).toEqual([]);
    expect([await serverOf(), await inUse(oldServer), await inUse(newServer)]).toEqual([oldServer, 1, 0]);
  });
  it("Should answer 409 when the new server is taken.", async () => {
    await db.query("UPDATE game_server SET in_use = 1 WHERE id = ?", [newServer]);
    const res = await request.post(`/matches/${matchId}/backup/remote`).send([{ server_id: newServer }]).expect(409);
    expect(res.body.code).toEqual("SERVER_IN_USE");
    expect(await serverOf()).toEqual(oldServer);
  });
});

describe("Creation and deletion of users", () => {
  const NEW_ID = "76561198000000001";
  let userId;
  const create = (body, status) => request.post('/users/new').send(body).expect(status);
  it("Should create a user with their roles, once.", async () => {
    await create({ steam_id: "123" + "abc/../", name: "X" }, 400);
    await create({ steam_id: NEW_ID, name: "New", username: "new", password: "short" }, 400);
    userId = (await create({ steam_id: `https://steamcommunity.com/profiles/${NEW_ID}`, name: "New", admin: 1, username: "new", password: "longenough" }, 200)).body.id;
    const [user] = await db.query("SELECT * FROM user WHERE id = ?", [userId]);
    expect([user.steam_id, user.name, user.admin, user.super_admin, user.username]).toEqual([NEW_ID, "New", 1, 0, "new"]);
    expect(user.password).not.toEqual("longenough");
    await create({ steam_id: NEW_ID, name: "Again" }, 409);
  });
  it("Should only let super admins do it.", async () => {
    await loginAs(1, 0);
    await create({ steam_id: "76561198000000002", name: "X" }, 403);
    await request.delete(`/users/${userId}`).expect(403);
    await loginAs(1, 1);
  });
  it("Should give what the user owns to the super admin, and delete the user.", async () => {
    const season = await insert("season", { user_id: userId, name: "Kept", start_date: new Date() });
    const server = await insertServer({ user_id: userId });
    const match = await insertMatch({ user_id: userId });
    await insert("map_list", { user_id: userId, map_name: "de_x", map_display_name: "X" });
    await request.delete(`/users/${userId}`).expect(200);
    expect((await db.query("SELECT id FROM user WHERE id = ?", [userId])).length).toEqual(0);
    for (const [table, id] of [["season", season], ["game_server", server], ["`match`", match]])
      expect((await db.query(`SELECT user_id FROM ${table} WHERE id = ?`, [id]))[0].user_id).toEqual(mockId);
    expect((await db.query("SELECT id FROM map_list WHERE map_name = 'de_x'")).length).toEqual(0);
    await request.delete(`/users/${userId}`).expect(404);
    await request.delete(`/users/${mockId}`).expect(400);
  });
  it("Should apply a removed role, and log out a deleted user, without waiting for the end of the session.", async () => {
    const session = agent(app);
    await session.get('/auth/steam/return').expect(302);
    await db.query("UPDATE user SET admin = 0, super_admin = 0 WHERE id = ?", [mockId]);
    await session.delete(`/users/${ownerId}`).expect(403);
    await db.query("UPDATE user SET steam_id = '910002' WHERE id = ?", [mockId]);
    const otherId = await insert("user", { steam_id: MOCK_STEAM_ID, name: "Tmp", api_key: Utils.encrypt("TMP") });
    const deleted = agent(app);
    await deleted.get('/auth/steam/return').expect(302);
    expect((await deleted.get('/isloggedin')).body.id).toEqual(otherId);
    await db.query("DELETE FROM user WHERE id = ?", [otherId]);
    expect((await deleted.get('/isloggedin')).body.id).toBeUndefined();
    await db.query("UPDATE user SET steam_id = ? WHERE id = ?", [MOCK_STEAM_ID, mockId]);
  });
});
