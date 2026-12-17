import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";
import { FakeWebSocket, installFakeBrowser, sessionState, show } from "./helpers/fake_browser.js";

const { storage, navigations } = installFakeBrowser();
globalThis.__dynamicPrompt = async () => ({ userName: "Alex", roleId: "7" });

const client = await import("../frontend/session/js/client.ts");
const [socket] = FakeWebSocket.instances;

test("a new client joins with the chosen role and stores the id the server confirms", async () => {
    socket.receive({ command: "get_session_data", session: sessionState() });
    socket.receive({ command: "get_show_data", data: show });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(socket.sent.at(-1), { user_name: "Alex", role_id: "7", command: "join_session" });
    assert.equal(client.session.roleId, "7");

    // Someone else joining must not be adopted as our identity.
    socket.receive({ command: "join_session", client_id: "other", client_name: "Sam", client_role: "7" });
    assert.equal(storage.get("client_id"), undefined);

    socket.receive({ command: "join_session", client_id: "mine", client_name: "Alex", client_role: "7" });
    assert.equal(storage.get("client_id"), "mine");
    assert.equal(client.session.clientId, "mine");
    assert.equal(client.session.sessionData.joined_users.length, 2);
});

test("becoming caller from the crew page keeps the device here and enables the cue keys", () => {
    socket.receive({
        command: "welcome", protocol: 3, session_id: "s9", show_id: "show-1", nonce: "n",
        policy: { open: true, code: false, request: false, account: false },
        view_policy: { open: true, code: false, request: false, account: false }
    });
    assert.equal(client.callerActive(), false);
    socket.receive({ command: "caller_status", state: "granted", reason: null, resume_token: "tok" });
    assert.equal(storage.get("showflow.caller.s9"), "tok");
    assert.equal(client.callerActive(), true);
    assert.equal(navigations.some(([kind]) => kind === "assign"), false);
});

test("a rehearsal is known from the welcome, and the run log follows the cue changes once each", () => {
    socket.receive({
        command: "welcome", protocol: 3, session_id: "s9", show_id: "show-1", nonce: "n",
        policy: { open: true, code: false, request: false, account: false },
        view_policy: { open: true, code: false, request: false, account: false },
        capabilities: { host: "desktop", features: [], mode: "rehearsal" }
    });
    assert.equal(client.session.capabilities.mode, "rehearsal");

    socket.receive({ command: "cue_change", current_cue: 1, next_cue: 2, show_started_at: 1000, cue_started_at: 1000, by: "Ann" });
    // A stale press is answered with the cue the show is on: not a new visit.
    socket.receive({ command: "cue_change", current_cue: 1, next_cue: 2, show_started_at: 1000, cue_started_at: 1000, by: null });
    socket.receive({ command: "cue_change", current_cue: 2, next_cue: 3, show_started_at: 1000, cue_started_at: 1030, by: "Ann" });
    assert.deepEqual(client.session.sessionData.run_log, [{ cue: 1, at: 1000 }, { cue: 2, at: 1030 }]);
});

test("a quick note goes on the cue the show is on, and says when it stayed on this device", async () => {
    // The tests above left the show on cue 2. Nobody is signed in on this fake page, so the
    // device keeps the note.
    globalThis.__dynamicPrompt = async () => ({ quickNote: "cue the fog early" });
    const lineId = show.lines[client.session.sessionData.current_cue - 1].id;
    assert.equal(client.privateNotesOn(lineId).length, 0);
    await client.addQuickNote();
    const mine = client.privateNotesOn(lineId);
    assert.deepEqual(mine.map(note => note.comment), ["cue the fog early"]);
    const stored = JSON.parse(storage.get("showflow.notes.show-1"));
    assert.equal(stored.at(-1).line_id, lineId);
    // A line that is not on now has none of it.
    assert.equal(client.privateNotesOn(show.lines[0].id).length, 0);
});
