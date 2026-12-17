-- Private notes: a member's own notes on a line. Only the author ever receives a note or the
-- changes that carry it (see `shows.rs`), and only the author may edit or delete it.
CREATE TABLE show_notes (
    note_id UUID PRIMARY KEY,
    show_id UUID NOT NULL REFERENCES shows(show_id) ON DELETE CASCADE,
    author_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    line_id UUID NOT NULL REFERENCES show_lines(line_id) ON DELETE CASCADE,
    comment TEXT NOT NULL,
    deleted_at TIMESTAMPTZ
);
CREATE INDEX show_notes_author ON show_notes (show_id, author_id);

ALTER TABLE show_changes DROP CONSTRAINT show_changes_entity_check;
ALTER TABLE show_changes ADD CONSTRAINT show_changes_entity_check
    CHECK (entity IN ('show', 'role', 'line', 'comment', 'note'));
