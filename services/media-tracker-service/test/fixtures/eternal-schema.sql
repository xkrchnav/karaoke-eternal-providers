-- Karaoke Eternal SQLite schema, reproduced verbatim from the upstream server.
--
-- Discovery (2026-12-06):
--   * upstream source: KaraokeEternal-main (CHANGELOG v2.1.0), server/lib/schemas/*.sql
--   * migration runner: server/lib/Database.ts (adds the `migrations` bookkeeping table)
--   * verified against a real Karaoke Eternal 2.1.0 database
--     (data/database.sqlite3, PRAGMA journal_mode=wal, 7 applied migrations)
--
-- This file is the exact final DDL after all 7 migrations, in the form SQLite stores
-- it in sqlite_master (ALTER TABLE additions are folded into the CREATE TABLE text),
-- followed by the `migrations` rows and the seed rows the migrations insert.
-- It is executed by test/fixtures/eternalDb.ts to build temporary fixture databases;
-- NEVER point it at a real Karaoke Eternal library database.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "artistStars" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "artistId" integer NOT NULL
);

CREATE TABLE "artists" (
  "artistId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL COLLATE NOCASE,
  "nameNorm" text NOT NULL COLLATE NOCASE
);

CREATE TABLE "media" (
  mediaId integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  songId integer NOT NULL REFERENCES songs(songId) DEFERRABLE INITIALLY DEFERRED,
  pathId integer NOT NULL,
  relPath text NOT NULL,
  duration integer NOT NULL,
  isPreferred integer(1) NOT NULL DEFAULT(0),
  dateAdded integer NOT NULL DEFAULT(0),
  dateUpdated integer NOT NULL DEFAULT(0)
, "rgTrackGain" REAL, "rgTrackPeak" REAL, "pitch" integer);

CREATE TABLE "migrations" (
      id INTEGER PRIMARY KEY,
      name TEXT,
      up TEXT,
      down TEXT
    );

CREATE TABLE "paths" (
  "pathId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "path" text NOT NULL,
  "priority" integer NOT NULL
, "data" text NOT NULL DEFAULT('{}'));

CREATE TABLE "prefs" (
  "key" text PRIMARY KEY NOT NULL,
  "data" text NOT NULL
);

CREATE TABLE "providers" (
  "providerId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "priority" integer NOT NULL DEFAULT 0,
  "data" text NOT NULL DEFAULT('{}')
);

CREATE TABLE "queue" (
  "queueId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "roomId" integer NOT NULL REFERENCES rooms(roomId) DEFERRABLE INITIALLY DEFERRED,
  "songId" integer NOT NULL,
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED
, "prevQueueId" INTEGER REFERENCES queue(queueId) DEFERRABLE INITIALLY DEFERRED);

CREATE TABLE "roles" (
  "roleId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL COLLATE NOCASE,
  "data" text NOT NULL DEFAULT('{}')
);

CREATE TABLE "rooms" (
  "roomId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL,
  "status" text NOT NULL,
  "password" text,
  "dateCreated" integer NOT NULL DEFAULT(0)
, "data" text NOT NULL DEFAULT('{}'));

CREATE TABLE "songStars" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "songId" integer NOT NULL
);

CREATE TABLE "songs" (
  "songId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "artistId" integer NOT NULL REFERENCES artists(artistId) DEFERRABLE INITIALLY DEFERRED,
  "title" text NOT NULL COLLATE NOCASE,
  "titleNorm" text NOT NULL COLLATE NOCASE
);

CREATE TABLE "userPitches" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "mediaId" integer NOT NULL,
  "pitch" integer NOT NULL
);

CREATE TABLE "users" (
  "userId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "username" text NOT NULL,
  "password" text NOT NULL,
  "name" text NOT NULL,
  "image" blob,
  "dateCreated" integer NOT NULL DEFAULT(0),
  "dateUpdated" integer NOT NULL DEFAULT(0)
, "roleId" integer NOT NULL DEFAULT 0 REFERENCES roles(roleId) DEFERRABLE INITIALLY DEFERRED);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX idxName ON "roles" ("name" ASC);

CREATE UNIQUE INDEX idxNameNorm ON "artists" ("nameNorm" ASC);

CREATE INDEX idxPrevQueueId ON "queue" ("prevQueueId" ASC);

CREATE INDEX idxRoom ON "queue" ("roomId" ASC);

CREATE INDEX idxSong ON "media" ("songId" ASC);

CREATE INDEX idxTitleNorm ON "songs" ("titleNorm" ASC);

CREATE UNIQUE INDEX idxUserArtist ON "artistStars" ("userId" ASC, "artistId" ASC);

CREATE UNIQUE INDEX idxUserMedia ON "userPitches" ("userId" ASC, "mediaId" ASC);

CREATE UNIQUE INDEX idxUserSong ON "songStars" ("userId" ASC, "songId" ASC);

CREATE UNIQUE INDEX idxUsername ON "users" ("username" ASC);

-- ---------------------------------------------------------------------------
-- Migration bookkeeping and seed rows (written by Database.ts / the migrations)
-- ---------------------------------------------------------------------------
-- migrations table is created by server/lib/Database.ts#applyMigrations
INSERT INTO "migrations" ("id", "name", "up", "down") VALUES
  (1, 'initial-schema', 'CREATE TABLE IF NOT EXISTS "artists" (
  "artistId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL COLLATE NOCASE,
  "nameNorm" text NOT NULL COLLATE NOCASE
);

CREATE UNIQUE INDEX IF NOT EXISTS idxNameNorm ON "artists" ("nameNorm" ASC);

CREATE TABLE IF NOT EXISTS "media" (
  mediaId integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  songId integer NOT NULL REFERENCES songs(songId) DEFERRABLE INITIALLY DEFERRED,
  pathId integer NOT NULL,
  relPath text NOT NULL,
  duration integer NOT NULL,
  isPreferred integer(1) NOT NULL DEFAULT(0),
  dateAdded integer NOT NULL DEFAULT(0),
  dateUpdated integer NOT NULL DEFAULT(0)
);

CREATE INDEX IF NOT EXISTS idxSong ON "media" ("songId" ASC);

CREATE TABLE IF NOT EXISTS "paths" (
  "pathId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "path" text NOT NULL,
  "priority" integer NOT NULL
);

CREATE TABLE IF NOT EXISTS "prefs" (
  "key" text PRIMARY KEY NOT NULL,
  "data" text NOT NULL
);

INSERT INTO prefs (key,data) VALUES (''isFirstRun'',''true'');

CREATE TABLE IF NOT EXISTS "queue" (
  "queueId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "roomId" integer NOT NULL REFERENCES rooms(roomId) DEFERRABLE INITIALLY DEFERRED,
  "songId" integer NOT NULL,
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS idxRoom ON "queue" ("roomId" ASC);

CREATE TABLE IF NOT EXISTS "rooms" (
  "roomId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL,
  "status" text NOT NULL,
  "password" text,
  "dateCreated" integer NOT NULL DEFAULT(0)
);

CREATE TABLE IF NOT EXISTS "songs" (
  "songId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "artistId" integer NOT NULL REFERENCES artists(artistId) DEFERRABLE INITIALLY DEFERRED,
  "title" text NOT NULL COLLATE NOCASE,
  "titleNorm" text NOT NULL COLLATE NOCASE
);

CREATE INDEX IF NOT EXISTS idxTitleNorm ON "songs" ("titleNorm" ASC);

CREATE TABLE IF NOT EXISTS "artistStars" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "artistId" integer NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idxUserArtist ON "artistStars" ("userId" ASC, "artistId" ASC);

CREATE TABLE IF NOT EXISTS "songStars" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "songId" integer NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idxUserSong ON "songStars" ("userId" ASC, "songId" ASC);

CREATE TABLE IF NOT EXISTS "users" (
  "userId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "username" text NOT NULL,
  "password" text NOT NULL,
  "name" text NOT NULL,
  "isAdmin" integer(1) NOT NULL,
  "image" blob,
  "dateCreated" integer NOT NULL DEFAULT(0),
  "dateUpdated" integer NOT NULL DEFAULT(0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idxUsername ON "users" ("username" ASC);', 'DROP TABLE artists;
DROP TABLE media;
DROP TABLE prefs;
DROP TABLE queue;
DROP TABLE rooms;
DROP TABLE songs;
DROP TABLE artistStars;
DROP TABLE songStars;
DROP TABLE users;'),
  (2, 'replaygain', 'ALTER TABLE "media" ADD COLUMN "rgTrackGain" REAL;
ALTER TABLE "media" ADD COLUMN "rgTrackPeak" REAL;

INSERT OR IGNORE INTO prefs (key,data) VALUES (''isReplayGainEnabled'',''false'');', 'ALTER TABLE "media" DROP COLUMN "rgTrackGain";
ALTER TABLE "media" DROP COLUMN "rgTrackPeak";'),
  (3, 'queue-linked-list', 'ALTER TABLE "queue" ADD COLUMN "prevQueueId" INTEGER REFERENCES queue(queueId) DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX IF NOT EXISTS idxPrevQueueId ON "queue" ("prevQueueId" ASC);

UPDATE queue
SET prevQueueId = (
	SELECT MAX(q.queueId)
	FROM queue q
	WHERE q.queueId < queue.queueId AND q.roomId = queue.roomId
);', 'DROP INDEX IF EXISTS idxPrevQueueId;

ALTER TABLE "queue" DROP COLUMN "prevQueueId";'),
  (4, 'paths-rooms-data', 'ALTER TABLE "paths" ADD COLUMN "data" text NOT NULL DEFAULT(''{}'');
ALTER TABLE "rooms" ADD COLUMN "data" text NOT NULL DEFAULT(''{}'');', 'ALTER TABLE "paths" DROP COLUMN "data";
ALTER TABLE "rooms" DROP COLUMN "data";'),
  (5, 'roles', 'CREATE TABLE IF NOT EXISTS "roles" (
  "roleId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL COLLATE NOCASE,
  "data" text NOT NULL DEFAULT(''{}'')
);

CREATE UNIQUE INDEX IF NOT EXISTS idxName ON "roles" ("name" ASC);

INSERT INTO roles (name) VALUES (''admin''), (''player''), (''standard''), (''guest'');

ALTER TABLE users ADD COLUMN "roleId" integer NOT NULL DEFAULT 0 REFERENCES roles(roleId) DEFERRABLE INITIALLY DEFERRED;

UPDATE users SET roleId = CASE
    WHEN isAdmin = 1 THEN (SELECT roleId FROM roles WHERE name = ''admin'')
    WHEN isAdmin = 0 THEN (SELECT roleId FROM roles WHERE name = ''standard'')
    ELSE (SELECT roleId FROM roles WHERE name = ''standard'')
END;

ALTER TABLE users DROP COLUMN isAdmin;', 'ALTER TABLE users ADD COLUMN isAdmin integer DEFAULT 0;

UPDATE users SET isAdmin = CASE
    WHEN roleId = (SELECT roleId FROM roles WHERE name = ''admin'') THEN 1
    ELSE 0
END;

ALTER TABLE users DROP COLUMN roleId;

DROP TABLE roles;'),
  (6, 'media-pitch', 'ALTER TABLE "media" ADD COLUMN "pitch" integer;

CREATE TABLE IF NOT EXISTS "userPitches" (
  "userId" integer NOT NULL REFERENCES users(userId) DEFERRABLE INITIALLY DEFERRED,
  "mediaId" integer NOT NULL,
  "pitch" integer NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idxUserMedia ON "userPitches" ("userId" ASC, "mediaId" ASC);', 'DROP TABLE userPitches;

ALTER TABLE "media" DROP COLUMN "pitch";'),
  (7, 'providers', 'CREATE TABLE IF NOT EXISTS "providers" (
  "providerId" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "priority" integer NOT NULL DEFAULT 0,
  "data" text NOT NULL DEFAULT(''{}'')
);', 'DROP TABLE IF EXISTS "providers";');

INSERT INTO "prefs" ("key", "data") VALUES ('isFirstRun', 'true');
INSERT INTO "prefs" ("key", "data") VALUES ('isReplayGainEnabled', 'false');
INSERT INTO "roles" ("roleId", "name", "data") VALUES (1, 'admin', '{}');
INSERT INTO "roles" ("roleId", "name", "data") VALUES (2, 'player', '{}');
INSERT INTO "roles" ("roleId", "name", "data") VALUES (3, 'standard', '{}');
INSERT INTO "roles" ("roleId", "name", "data") VALUES (4, 'guest', '{}');
