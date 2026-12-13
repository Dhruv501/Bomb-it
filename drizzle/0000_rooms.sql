CREATE TABLE rooms (code TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, state TEXT NOT NULL);
CREATE INDEX rooms_expiry ON rooms(expires);
