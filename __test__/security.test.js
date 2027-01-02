import { agent } from 'supertest';
import app from '../app.js'
import { db } from '../src/services/db.js';
import { claimServer, releaseServer } from '../src/services/serverreservation.js';
import { importParticipants } from '../src/services/teamimport.js';
import Utils from '../src/utility/utils.js';

const MOCK_STEAM_ID = '76561198025644194';
let request;
let mockId;
let superAdminId;
let playerId;
let serverId;
let teamIds;

/** Logs the mock user in with the given roles. */
const loginAs = async (admin, super_admin) => {
  await db.query("UPDATE user SET admin = ?, super_admin = ? WHERE steam_id = ?", [admin, super_admin, MOCK_STEAM_ID]);
  request = agent(app);
  await request.get('/auth/steam/return').expect(302);
};

const insertUser = async (steam_id, super_admin) => {
  const res = await db.query("INSERT INTO user SET ?", [
    { steam_id, name: "Sec " + steam_id, admin: super_admin, super_admin, api_key: Utils.encrypt("K") }
  ]);
  return res.insertId;
};

const roles = async (id) =>
  (await db.query("SELECT admin, super_admin, cast, password, name FROM user WHERE id = ?", [id]))[0];

beforeAll(async () => {
  await agent(app).get('/auth/steam/return').expect(302);
  mockId = (await db.query("SELECT id FROM user WHERE steam_id = ?", [MOCK_STEAM_ID]))[0].id;
  superAdminId = await insertUser("900001", 1);
  playerId = await insertUser("900002", 0);
  serverId = (await db.query("INSERT INTO game_server SET ?", [
    { user_id: mockId, ip_string: "127.0.0.1", port: 1, display_name: "Sec", rcon_password: Utils.encrypt("rcon"), public_server: 1 }
  ])).insertId;
  teamIds = [];
  for (const name of ["Sec A", "Sec B"])
    teamIds.push((await db.query("INSERT INTO team SET ?", [{ user_id: mockId, name, tag: name }])).insertId);
});

describe("API keys", () => {
  it("Should refuse any key for a match that does not exist.", async () => {
    expect(await Utils.checkApiKey("undefined", 999999)).toEqual(1);
    expect(await Utils.checkApiKey("null", 999999)).toEqual(1);
  });
  it("Should only accept the exact key.", () => {
    expect(Utils.secretsMatch("ABC", "ABC")).toBe(true);
    expect(Utils.secretsMatch("ABCD", "ABC")).toBe(false);
    expect(Utils.secretsMatch("", "")).toBe(false);
    expect(Utils.secretsMatch(undefined, undefined)).toBe(false);
  });
});

describe("Teams", () => {
  const STEAM = "76561198025644210";
  let otherTeam;
  const players = (id) => db.query("SELECT auth, name FROM team_auth_names WHERE team_id = ?", [id]);
  const team = async (id) => (await db.query("SELECT user_id, name, public_team FROM team WHERE id = ?", [id]))[0];

  beforeAll(async () => {
    otherTeam = (await db.query("INSERT INTO team SET ?", [{ user_id: superAdminId, name: "Other", tag: "O" }])).insertId;
  });
  it("Should let an admin edit the team of someone else and its players.", async () => {
    await loginAs(1, 0);
    await request.put('/teams').send([{ id: otherTeam, auth_name: { [STEAM]: { name: "First" } } }]).expect(200);
    await request.put('/teams').send([{ id: otherTeam, name: "Edited", auth_name: { [STEAM]: { name: "Second" } } }]).expect(200);
    expect(await players(otherTeam)).toEqual([{ auth: STEAM, name: "Second" }]);
    expect(await team(otherTeam)).toEqual({ user_id: superAdminId, name: "Edited", public_team: 1 });
    await request.delete('/teams').send([{ team_id: otherTeam, steam_id: STEAM }]).expect(200);
    expect(await players(otherTeam)).toEqual([]);
  });
  it("Should not let an admin take or delete the team of someone else.", async () => {
    await request.put('/teams').send([{ id: otherTeam, user_id: mockId }]).expect(403);
    await request.delete('/teams').send([{ team_id: otherTeam }]).expect(403);
    expect((await team(otherTeam)).user_id).toEqual(superAdminId);
  });
  it("Should save nothing when a Steam ID is wrong.", async () => {
    const body = { name: "Half", auth_name: { [STEAM]: { name: "Good" }, "STEAM_bad": { name: "Bad" } } };
    const res = await request.put('/teams').send([{ id: otherTeam, ...body }]).expect(400);
    expect(res.body.message).toMatch(/STEAM_bad/);
    await request.post('/teams').send([body]).expect(400);
    expect(await players(otherTeam)).toEqual([]);
    expect(await db.query("SELECT id FROM team WHERE name = 'Half'")).toEqual([]);
  });
  it("Should keep every team public.", async () => {
    const created = await request.post('/teams').send([{ name: "Private?", tag: "P", public_team: 0 }]).expect(200);
    expect((await team(created.body.id)).public_team).toEqual(1);
    await request.put('/teams').send([{ id: created.body.id, public_team: 0 }]).expect(200);
    expect((await team(created.body.id)).public_team).toEqual(1);
  });
  it("Should not let a player edit the team of someone else.", async () => {
    await loginAs(0, 0);
    await request.put('/teams').send([{ id: otherTeam, auth_name: { [STEAM]: { name: "X" } } }]).expect(403);
    await request.delete('/teams').send([{ team_id: otherTeam, steam_id: STEAM }]).expect(403);
  });
});

describe("User roles", () => {
  it("Should not let an admin make themselves super admin.", async () => {
    await loginAs(1, 0);
    await request.put('/users').send([{ id: mockId, steam_id: MOCK_STEAM_ID, super_admin: 1 }]).expect(403);
    expect((await roles(mockId)).super_admin).toEqual(0);
  });
  it("Should not let an admin create an admin.", async () => {
    await request.post('/users').send([{ steam_id: "900003", name: "X", admin: 1 }]).expect(403);
    await request.post('/users').send([{ steam_id: "900004", name: "Y", admin: 0, super_admin: 0 }]).expect(200);
  });
  it("Should not let an admin set the password of a super admin.", async () => {
    await request.put('/users').send([{ id: superAdminId, steam_id: "900001", password: "stolen" }]).expect(403);
    expect((await roles(superAdminId)).password).toBeNull();
  });
  it("Should still let an admin update a player.", async () => {
    await request.put('/users').send([{ steam_id: "900002", name: "Renamed" }]).expect(200);
    expect((await roles(playerId)).name).toEqual("Renamed");
  });
  it("Should not let a user update someone else with a mixed ID and Steam ID.", async () => {
    await loginAs(0, 0);
    await request.put('/users').send([{ id: mockId, steam_id: "900002", new_api: 1 }]).expect(400);
    await request.put('/users').send([{ id: playerId, steam_id: MOCK_STEAM_ID, new_api: 1 }]).expect(400);
    await request.put('/users').send([{ steam_id: "900002", new_api: 1 }]).expect(403);
    await request.put('/users').send([{ steam_id: MOCK_STEAM_ID, new_api: 1 }]).expect(200);
  });
  it("Should let a super admin change roles.", async () => {
    await loginAs(1, 1);
    await request.put('/users').send([{ id: playerId, steam_id: "900002", admin: 1, cast: 1 }]).expect(200);
    const updated = await roles(playerId);
    expect([updated.admin, updated.cast]).toEqual([1, 1]);
  });
});

describe("Server reservation", () => {
  const newMatch = () => [{
    server_id: serverId, team1_id: teamIds[0], team2_id: teamIds[1], max_maps: 1,
    title: "Sec", veto_mappool: "de_mirage", skip_veto: 1
  }];
  const inUse = async () => (await db.query("SELECT in_use FROM game_server WHERE id = ?", [serverId]))[0].in_use;

  it("Should give a server to a single claim.", async () => {
    const claims = await Promise.all([1, 2, 3, 4, 5].map(() => claimServer(serverId)));
    expect(claims.filter(Boolean).length).toEqual(1);
    await releaseServer(serverId);
    expect(await inUse()).toEqual(0);
  });
  it("Should create only one of two matches sent together on the same server, and release it on cancel.", async () => {
    const answers = await Promise.all([1, 2].map(() => request.post('/matches').send(newMatch())));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409).body.code).toEqual("SERVER_IN_USE");
    expect(await inUse()).toEqual(1);

    const match_id = answers.find((a) => a.status === 200).body.id;
    // Keeping its own server is not a conflict.
    await request.put('/matches').send([{ match_id, server_id: serverId, private_match: 0 }]).expect(200);
    // The game server cannot be reached here: the server must be released anyway.
    await request.put('/matches').send([{ match_id, cancelled: 1 }]).expect(200);
    expect(await inUse()).toEqual(0);
  });
  it("Should keep a match on its server when the new one does not answer.", async () => {
    const match_id = (await request.post('/matches').send(newMatch()).expect(200)).body.id;
    const other = (await db.query("INSERT INTO game_server SET ?", [
      { user_id: mockId, ip_string: "127.0.0.1", port: 2, display_name: "Sec 2", rcon_password: Utils.encrypt("rcon"), public_server: 1 }
    ])).insertId;
    await request.put('/matches').send([{ match_id, server_id: other }]).expect(412);
    const match = (await db.query("SELECT server_id FROM `match` WHERE id = ?", [match_id]))[0];
    expect(match.server_id).toEqual(serverId);
    expect(await inUse()).toEqual(1);
    expect((await db.query("SELECT in_use FROM game_server WHERE id = ?", [other]))[0].in_use).toEqual(0);
  });
});

describe("Tournament import", () => {
  it("Should not duplicate teams when a tournament is imported again.", async () => {
    const participants = [{ id: 880001, name: "Imp 1" }, { id: "880002", name: "Imp 2" }];
    expect(await importParticipants(mockId, participants, true)).toEqual(2);
    expect(await importParticipants(mockId, [...participants, { id: 880003, name: "Imp 3" }], true)).toEqual(1);
    const rows = await db.query("SELECT id FROM team WHERE challonge_team_id IN ('880001','880002','880003')");
    expect(rows.length).toEqual(3);
  });
});
