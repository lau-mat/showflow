import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";

const { createRestDataApi } = await import("../frontend/main/js/api/rest.ts");

/** A REST client that records what it is asked and answers `notes` for the notes list. */
function recordingClient(notes = []) {
    const calls = [];
    return {
        calls,
        client: {
            request: async (path, options) => {
                calls.push({ path, body: options?.body });
                if (path.endsWith("/ops")) return { results: options.body.ops.map(op => ({ status: "applied", op_id: op.op_id, rev: 1 })), rev: 1 };
                return notes;
            }
        }
    };
}
const bus = { subscribe: () => () => {}, emitLocalWrite() {} };

test("notes are read from their own endpoint, never from the shared show", async () => {
    const { client, calls } = recordingClient([{ id: "n1", line_id: "l1", comment: "mine" }]);
    const api = createRestDataApi(client, bus);
    assert.deepEqual(await api.getNotes("show-1"), [{ id: "n1", line_id: "l1", comment: "mine" }]);
    assert.equal(calls[0].path, "shows/show-1/notes");
});

test("adding, editing and deleting a note are note ops", async () => {
    const { client, calls } = recordingClient();
    const api = createRestDataApi(client, bus);
    const note = await api.addNote("show-1", "line-1", "cue early");
    await api.editNote("show-1", note.id, "cue later");
    await api.deleteNote("show-1", note.id);
    const ops = calls.map(call => call.body.ops[0]);
    assert.deepEqual(ops.map(op => [op.entity, op.kind]), [["note", "set"], ["note", "set"], ["note", "delete"]]);
    assert.deepEqual(ops[0].fields, { line_id: "line-1", comment: "cue early" });
    assert.deepEqual(ops[1].fields, { comment: "cue later" });
    assert.ok(ops.every(op => op.id === note.id));
});
