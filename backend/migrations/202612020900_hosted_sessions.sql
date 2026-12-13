-- Sessions run by the cloud backend. Bookkeeping only: the live state (current cue, who is
-- connected) lives in the running engine. A show has at most one running session; rows of
-- sessions that ended stay as history. A restarted backend ends the sessions it was running.
CREATE TABLE hosted_session (
    session_id UUID PRIMARY KEY,
    show_id UUID NOT NULL REFERENCES shows(show_id) ON DELETE CASCADE,
    started_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX hosted_session_one_running ON hosted_session (show_id) WHERE ended_at IS NULL;
