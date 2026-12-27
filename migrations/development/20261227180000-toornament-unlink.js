"use strict";

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// A match without toornament_id is found on Toornament by its two teams: an unlinked match needs a mark of its own.
exports.up = function (db) {
  return db.runSql(
    "ALTER TABLE `match` ADD COLUMN toornament_unlinked TINYINT(1) NOT NULL DEFAULT 0"
  );
};

exports.down = function (db) {
  return db.runSql("ALTER TABLE `match` DROP COLUMN toornament_unlinked");
};

exports._meta = {
  version: 1,
};
