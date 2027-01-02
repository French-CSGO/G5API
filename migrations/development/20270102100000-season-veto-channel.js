"use strict";

exports.setup = function () {};

exports.up = async function (db) {
  // Channel of the vetoes, apart from the one of the matches started.
  await db.runSql("ALTER TABLE season_discord ADD COLUMN veto VARCHAR(255) NULL AFTER announce");
  // They were sent there until now.
  await db.runSql("UPDATE season_discord SET veto = announce");
};

exports.down = function (db) {
  return db.runSql("ALTER TABLE season_discord DROP COLUMN veto");
};

exports._meta = { version: 1 };
