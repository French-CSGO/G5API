"use strict";

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

exports.up = async function (db) {
  // TeamSpeak servers, set in the panel. Their passwords have to be entered there after this migration.
  await db.runSql(
    "CREATE TABLE teamspeak_server (" +
      "id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, " +
      "name VARCHAR(100) NOT NULL, " +
      "host VARCHAR(255) NOT NULL, " +
      "query_port INT NOT NULL DEFAULT 10011, " +
      "voice_port INT NOT NULL DEFAULT 9987, " +
      "login VARCHAR(128) NOT NULL DEFAULT 'serveradmin', " +
      "password VARCHAR(512) NULL)"
  );
  await db.runSql(
    "ALTER TABLE team ADD COLUMN ts_server_id INT NULL, " +
      "ADD CONSTRAINT fk_team_teamspeak_server FOREIGN KEY (ts_server_id) REFERENCES teamspeak_server (id) ON DELETE SET NULL"
  );
  // team.ts_server was "host:query port", with the voice port 30 below the query port.
  await db.runSql(
    "INSERT INTO teamspeak_server (name, host, query_port, voice_port) " +
      "SELECT s.address, s.host, s.port, s.port - 30 FROM (" +
      "SELECT DISTINCT ts_server AS address, SUBSTRING_INDEX(ts_server, ':', 1) AS host, " +
      "IF(ts_server REGEXP ':[0-9]+$', CAST(SUBSTRING_INDEX(ts_server, ':', -1) AS UNSIGNED), 10011) AS port " +
      "FROM team WHERE ts_server IS NOT NULL AND ts_server <> '') s"
  );
  await db.runSql("UPDATE team t JOIN teamspeak_server s ON s.name = t.ts_server SET t.ts_server_id = s.id");

  // Pterodactyl panels. The one of the settings is imported when the API starts: its key has to be encrypted.
  await db.runSql(
    "CREATE TABLE pterodactyl_panel (" +
      "id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, " +
      "name VARCHAR(100) NOT NULL, " +
      "url VARCHAR(255) NOT NULL, " +
      "api_key VARCHAR(512) NULL)"
  );
  await db.runSql(
    "ALTER TABLE game_server ADD COLUMN pterodactyl_panel_id INT NULL, " +
      "ADD COLUMN dathost_id VARCHAR(64) NULL, " +
      "ADD COLUMN dathost_delete_at DATETIME NULL, " +
      "ADD CONSTRAINT fk_game_server_pterodactyl_panel FOREIGN KEY (pterodactyl_panel_id) REFERENCES pterodactyl_panel (id) ON DELETE SET NULL"
  );

  // In a table of its own: a webhook URL is a secret, and the seasons are public.
  await db.runSql(
    "CREATE TABLE season_discord (" +
      "season_id INT NOT NULL PRIMARY KEY, " +
      "announce VARCHAR(255) NULL, " +
      "live VARCHAR(255) NULL, " +
      "results VARCHAR(255) NULL, " +
      "CONSTRAINT fk_season_discord_season FOREIGN KEY (season_id) REFERENCES season (id) ON DELETE CASCADE)"
  );

  // NULL: the theme of the browser.
  await db.runSql("ALTER TABLE user ADD COLUMN theme VARCHAR(6) NULL");
};

exports.down = async function (db) {
  await db.runSql("ALTER TABLE user DROP COLUMN theme");
  await db.runSql("DROP TABLE season_discord");
  await db.runSql(
    "ALTER TABLE game_server DROP FOREIGN KEY fk_game_server_pterodactyl_panel, DROP COLUMN pterodactyl_panel_id, " +
      "DROP COLUMN dathost_id, DROP COLUMN dathost_delete_at"
  );
  await db.runSql("DROP TABLE pterodactyl_panel");
  await db.runSql("ALTER TABLE team DROP FOREIGN KEY fk_team_teamspeak_server, DROP COLUMN ts_server_id");
  await db.runSql("DROP TABLE teamspeak_server");
};

exports._meta = {
  version: 1,
};
