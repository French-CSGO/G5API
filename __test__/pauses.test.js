import http from 'http';
import { agent } from 'supertest';
import app from '../app.js';
import { db } from '../src/services/db.js';

const MOCK_STEAM_ID = '76561198025644194';
const KEY = "PAUSETESTKEY";
let request;
let userId;
let teamIds;
let matchId;

const newMatch = (extra = {}) => ({
  team1_id: teamIds[0], team2_id: teamIds[1], max_maps: 1, title: "Pauses", skip_veto: 0,
  veto_mappool: "de_dust2 de_mirage de_nuke", ignore_server: true, ...extra
});
const create = async (extra) => {
  const res = await request.post('/matches').send([newMatch(extra)]).expect(200);
  await db.query("UPDATE `match` SET api_key = ?, plugin_version = '0.15.0' WHERE id = ?", [KEY, res.body.id]);
  return res.body.id;
};
const send = (body, status = 200) =>
  request.post('/v2').set('Authorization', KEY).send({ matchid: matchId, map_number: 0, ...body }).expect(status);
const pauseOf = async (id) =>
  (await request.get('/matches/live/pauses').expect(200)).body.pauses.find((p) => p.match_id === id);
const count = (used1, used2, max = 3, overtime = false) => ({
  team1: { used: used1, max }, team2: { used: used2, max }, overtime
});

beforeAll(async () => {
  await agent(app).get('/auth/steam/return').expect(302);
  await db.query("UPDATE user SET admin = 1, super_admin = 1 WHERE steam_id = ?", [MOCK_STEAM_ID]);
  request = agent(app);
  await request.get('/auth/steam/return').expect(302);
  userId = (await db.query("SELECT id FROM user WHERE steam_id = ?", [MOCK_STEAM_ID]))[0].id;
  teamIds = [];
  for (const name of ["Pause A", "Pause B"])
    teamIds.push((await db.query("INSERT INTO team SET ?", [{ user_id: userId, name, tag: name }])).insertId);
  matchId = await create();
});

describe("Pauses", () => {
  it("Should leave out a match without pause information.", async () => {
    expect(await pauseOf(matchId)).toBeUndefined();
  });
  it("Should record a technical pause of team2, and its end.", async () => {
    const before = Date.now();
    await send({ event: "game_paused", team: "team2", pause_type: "tech", side: "T" });
    const pause = await pauseOf(matchId);
    expect(pause).toMatchObject({ paused: true, type: "technical", team: "team2", team_name: "Pause B", tactical: null });
    expect(Math.abs(new Date(pause.since).getTime() - before)).toBeLessThan(5000);
    await send({ event: "game_unpaused", team: "team2", pause_type: "tech", side: "T" });
    expect(await pauseOf(matchId)).toMatchObject({ paused: false, type: null, team: null, since: null });
  });
  it("Should show an admin pause without a team.", async () => {
    await send({ event: "game_paused", team: "none", pause_type: "admin", side: "Admin" });
    expect(await pauseOf(matchId)).toMatchObject({ paused: true, type: "admin", team: null });
    await send({ event: "game_unpaused", team: "none", pause_type: "admin", side: "Admin" });
  });
  it("Should send each pause to the cast page at once.", async () => {
    const server = app.listen(0);
    try {
      const login = await agent(server).get('/auth/steam/return').expect(302);
      const options = {
        port: server.address().port,
        path: '/matches/cast/stream',
        headers: { Cookie: login.headers['set-cookie'].map((cookie) => cookie.split(";")[0]).join("; ") }
      };
      const states = await new Promise((resolve, reject) => {
        const seen = [];
        const pauseEvents = ["game_paused", "game_unpaused"];
        const stream = http.get(options, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("error", () => {});
          res.on("data", (chunk) => {
            text += chunk;
            let end;
            while ((end = text.indexOf("\n\n")) >= 0) {
              const data = JSON.parse(text.slice(text.indexOf("data: ") + 6, end));
              text = text.slice(end + 2);
              seen.push(data.activeMatches.find((m) => m.id === matchId).pause);
              const event = pauseEvents.shift();
              if (event) send({ event, team: "team1", pause_type: "tech", side: "CT" }).catch(reject);
              else resolve(seen);
            }
          });
        });
        stream.on("error", reject);
      });
      expect(states[0]).toMatchObject({ paused: false });
      expect(states[1]).toMatchObject({ paused: true, type: "technical", team: "team1", team_name: "Pause A" });
      expect(states[2]).toMatchObject({ paused: false, since: null });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it("Should record the tactical timeouts used.", async () => {
    await send({ event: "tactical_timeouts", tactical_timeouts: count(0, 1) });
    await send({ event: "game_paused", team: "team1", pause_type: "tactical", side: "CT", tactical_timeouts: count(1, 1) });
    expect(await pauseOf(matchId)).toMatchObject({ paused: true, type: "tactical", team: "team1", tactical: count(1, 1) });
  });
  it("Should keep a technical pause when a tactical timeout ends.", async () => {
    await send({ event: "game_paused", team: "team2", pause_type: "tech", side: "T" });
    await send({ event: "game_unpaused", team: "team1", pause_type: "tactical", side: "CT", tactical_timeouts: count(2, 1) });
    expect(await pauseOf(matchId)).toMatchObject({ paused: true, type: "technical", team: "team2", tactical: count(2, 1) });
  });
  it("Should refuse invalid timeouts.", async () => {
    await send({ event: "tactical_timeouts", tactical_timeouts: { team1: { used: "x" } } }, 400);
  });
  it("Should end the pause when the map goes live, and reset the timeouts when it ends.", async () => {
    await send({ event: "going_live" });
    expect(await pauseOf(matchId)).toMatchObject({ paused: false, tactical: count(2, 1) });
    const team = (id) => ({ id, name: "x", series_score: 0, score: 5, score_ct: 2, score_t: 3 });
    await send({ event: "map_result", team1: team(teamIds[0]), team2: team(teamIds[1]), winner: { team: "team1", side: "3" } });
    expect(await pauseOf(matchId)).toMatchObject({ paused: false, tactical: null });
  });
  it("Should leave out a finished match.", async () => {
    await db.query("UPDATE `match` SET end_time = NOW() WHERE id = ?", [matchId]);
    expect(await pauseOf(matchId)).toBeUndefined();
  });
});

describe("Who chooses the veto order", () => {
  const config = async (id) => (await request.get(`/matches/${id}/config`).set('Authorization', KEY).expect(200)).body;
  it.each([[undefined, "rps"], ["random", "rps"], ["rps", "rps"], ["team1", "team1"], ["TEAM2", "team2"]])(
    "Should send veto_first %s as veto_choice %s.", async (veto_first, expected) => {
      expect(await config(await create({ veto_first }))).toMatchObject({ veto_choice: expected, veto_first: "team1" });
    });
  it("Should not send it without a veto.", async () => {
    expect((await config(await create({ skip_veto: 1, veto_first: "team2" }))).veto_choice).toBeUndefined();
  });
  it("Should refuse an unknown value.", async () => {
    await request.post('/matches').send([newMatch({ veto_first: "team3" })]).expect(400);
    await request.put('/matches').send([{ match_id: matchId, veto_first: "team3" }]).expect(400);
  });
});
