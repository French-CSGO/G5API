"use strict";

exports.setup = function () {};

exports.up = async function (db) {
  // Every team is public.
  await db.runSql("UPDATE team SET public_team = 1");
  await db.runSql("ALTER TABLE team ALTER COLUMN public_team SET DEFAULT 1");
};

exports.down = function (db) {
  // The teams that were private are not known any more.
  return db.runSql("ALTER TABLE team ALTER COLUMN public_team SET DEFAULT 0");
};

exports._meta = { version: 1 };
