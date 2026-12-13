-- What a restarted backend needs to bring a running session back: who started it, how access was
-- set (codes included) and where the show was. Written whenever the session changes. Grants and
-- resume tokens are not kept: devices claim access again.
ALTER TABLE hosted_session ADD COLUMN state JSONB;
