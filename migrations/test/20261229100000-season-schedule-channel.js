"use strict";

exports.setup = function () {};

exports.up = function (db) {
  // Channel of the matches to start, next to the other channels of the season.
  return db.runSql("ALTER TABLE season_discord ADD COLUMN schedule VARCHAR(255) NULL AFTER announce");
};

exports.down = function (db) {
  return db.runSql("ALTER TABLE season_discord DROP COLUMN schedule");
};

exports._meta = { version: 1 };
