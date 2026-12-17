-- A session is the real show or a rehearsal, decided when it starts and never changed. Only live
-- sessions are billed; a rehearsal is free and runs out of time (see `protocol::session`).
ALTER TABLE hosted_session ADD COLUMN mode VARCHAR(12) NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'rehearsal'));
