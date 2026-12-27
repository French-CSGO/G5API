"use strict";

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// Pause state shown on the panel (team, start of the pause, tactical timeouts used), and who chooses the veto order.
exports.up = function (db) {
  return db.runSql(
    "ALTER TABLE match_pause " +
      "ADD COLUMN pause_team VARCHAR(5) NULL, " +
      "ADD COLUMN paused_at DATETIME NULL, " +
      "ADD COLUMN team1_tactical_used INT NULL, " +
      "ADD COLUMN team1_tactical_max INT NULL, " +
      "ADD COLUMN team2_tactical_used INT NULL, " +
      "ADD COLUMN team2_tactical_max INT NULL, " +
      "ADD COLUMN tactical_overtime TINYINT(1) NULL;"
  )
    // veto_first was VARCHAR(5): "random" (rock-paper-scissors) did not fit.
    .then(() => db.runSql("ALTER TABLE `match` MODIFY veto_first VARCHAR(10) NULL;"))
    // The panel always sent "team1", which MatchZy ignored to play rock-paper-scissors: keep it that way for the
    // matches that are still to be played.
    .then(() => db.runSql(
      "UPDATE `match` SET veto_first = 'random' WHERE veto_first = 'team1' AND skip_veto = 0 " +
        "AND end_time IS NULL AND (cancelled IS NULL OR cancelled = 0);"
    ));
};

exports.down = function (db) {
  return db.runSql("UPDATE `match` SET veto_first = 'team1' WHERE veto_first = 'random';")
    .then(() => db.runSql("ALTER TABLE `match` MODIFY veto_first VARCHAR(5) NULL;"))
    .then(() => db.runSql(
      "ALTER TABLE match_pause DROP COLUMN pause_team, DROP COLUMN paused_at, " +
        "DROP COLUMN team1_tactical_used, DROP COLUMN team1_tactical_max, " +
        "DROP COLUMN team2_tactical_used, DROP COLUMN team2_tactical_max, DROP COLUMN tactical_overtime;"
    ));
};

exports._meta = {
  version: 1,
};
