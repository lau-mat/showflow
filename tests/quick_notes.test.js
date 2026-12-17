import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";
import { installFakeBrowser } from "./helpers/fake_browser.js";

installFakeBrowser();
const q = await import("../frontend/session/js/quick_notes.ts");
const { cueKeyAction, isNoteKey } = await import("../frontend/session/js/keys.ts");

const memory = () => {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), data };
};

test("a device keeps notes per show, and what it cannot read is ignored", async () => {
    const storage = memory();
    const device = q.deviceBackend(storage);
    assert.deepEqual(await device.list("show-1"), []);
    const note = await device.add("show-1", "line-1", "cue early");
    assert.deepEqual(await device.list("show-1"), [note]);
    assert.deepEqual(await device.list("show-2"), [], "another show has its own notes");
    storage.setItem("showflow.notes.show-3", "{not json");
    assert.deepEqual(await device.list("show-3"), []);
    storage.setItem("showflow.notes.show-4", JSON.stringify([{ id: "a", line_id: "l", comment: "ok" }, { nope: 1 }]));
    assert.equal((await device.list("show-4")).length, 1);
});

test("nobody signed in: the note stays on the device and the person is told to log in", async () => {
    const device = q.deviceBackend(memory());
    const account = { available: async () => false, list: async () => assert.fail("not asked"), add: async () => assert.fail("not asked") };
    const notes = new q.QuickNotes(account, device);
    const saved = await notes.add("show-1", "line-1", "  watch the lift  ");
    assert.equal(saved.note.comment, "watch the lift");
    assert.equal(saved.notice, q.NOT_SIGNED_IN);
    assert.match(saved.notice, /Log in/);
    assert.deepEqual(await notes.list("show-1"), [saved.note], "and it is recalled from the device");
    // No way to an account at all (a phone on the venue network) says the same.
    const venue = new q.QuickNotes(null, device);
    assert.equal((await venue.add("show-1", "line-2", "hi")).notice, q.NOT_SIGNED_IN);
});

test("signed in: the account keeps the note and nothing is stored on the device", async () => {
    const storage = memory();
    const kept = [];
    const account = {
        available: async () => true,
        list: async () => kept,
        add: async (showId, lineId, comment) => { const note = { id: "n1", line_id: lineId, comment }; kept.push(note); return note; }
    };
    const notes = new q.QuickNotes(account, q.deviceBackend(storage));
    const saved = await notes.add("show-1", "line-1", "mine");
    assert.equal(saved.notice, null);
    assert.equal(storage.data.size, 0);
    assert.deepEqual(await notes.list("show-1"), [saved.note]);
});

test("signed in but the account refuses: the device keeps it and says it is not in the account", async () => {
    const account = { available: async () => true, list: async () => [], add: async () => { throw new Error("Not found"); } };
    const originalError = console.error;
    console.error = () => {};
    try {
        const saved = await new q.QuickNotes(account, q.deviceBackend(memory())).add("show-1", "line-1", "x");
        assert.equal(saved.notice, q.NOT_IN_ACCOUNT);
    } finally {
        console.error = originalError;
    }
});

test("recalling mixes the account's notes with the device's, and survives an account that cannot be reached", async () => {
    const device = q.deviceBackend(memory());
    await device.add("show-1", "line-1", "on device");
    const both = new q.QuickNotes({ available: async () => true, list: async () => [{ id: "a", line_id: "line-1", comment: "in account" }], add: async () => assert.fail() }, device);
    assert.deepEqual((await both.list("show-1")).map(n => n.comment), ["in account", "on device"]);
    const down = new q.QuickNotes({ available: async () => true, list: async () => { throw new Error("offline"); }, add: async () => assert.fail() }, device);
    assert.deepEqual((await down.list("show-1")).map(n => n.comment), ["on device"]);
});

test("empty and oversized notes are refused", async () => {
    const notes = new q.QuickNotes(null, q.deviceBackend(memory()));
    await assert.rejects(notes.add("s", "l", "   "));
    await assert.rejects(notes.add("s", "l", "x".repeat(q.MAX_NOTE_CHARS + 1)));
});

test("the app asks its own database, and only counts as signed in with an account", async () => {
    const calls = [];
    const invoke = async (name, args) => {
        calls.push([name, args]);
        if (name === "sync_state") return { account: calls.signedOut ? null : "user-1" };
        if (name === "add_note") return { id: "n", line_id: args.lineId, comment: args.comment };
        return [];
    };
    const app = q.appBackend(invoke);
    assert.equal(await app.available(), true);
    await app.add("show-1", "line-1", "hello");
    assert.deepEqual(calls.at(-1), ["add_note", { lineId: "line-1", comment: "hello" }]);
    await app.list("show-1");
    assert.deepEqual(calls.at(-1), ["get_notes", { showId: "show-1" }]);
    calls.signedOut = true;
    assert.equal(await app.available(), false);
});

test("a signed-in browser sends the note as an op with its access token; no token means not signed in", async () => {
    const requests = [];
    const request = async (url, init) => {
        requests.push([url, init]);
        return { ok: true, json: async () => ({ results: [{ status: "applied" }] }) };
    };
    const web = q.webBackend(async () => "tok", request);
    const note = await web.add("show-1", "line-1", "from the booth");
    const [url, init] = requests[0];
    assert.equal(url, "/api/shows/show-1/ops");
    assert.equal(init.headers.Authorization, "Bearer tok");
    const op = JSON.parse(init.body).ops[0];
    assert.deepEqual([op.entity, op.kind, op.id, op.fields], ["note", "set", note.id, { line_id: "line-1", comment: "from the booth" }]);

    const refused = q.webBackend(async () => "tok", async () => ({ ok: true, json: async () => ({ results: [{ status: "rejected", error: "not yours" }] }) }));
    await assert.rejects(refused.add("show-1", "line-1", "x"), /not yours/);
    const signedOut = q.webBackend(async () => null, request);
    assert.equal(await signedOut.available(), false);
    await assert.rejects(signedOut.list("show-1"));
});

test("N opens a note, unless someone is typing", () => {
    assert.equal(isNoteKey({ key: "n" }), true);
    assert.equal(isNoteKey({ key: "N" }), true);
    assert.equal(isNoteKey({ key: "n", ctrlKey: true }), false);
    assert.equal(isNoteKey({ key: "n", target: { tagName: "TEXTAREA" } }), false);
    assert.equal(cueKeyAction({ key: "n" }), null, "and it is not a cue key");
});

test("the shared note dialog needs a cue, and keeps what is written on that line", async () => {
    let asked = 0;
    globalThis.__dynamicPrompt = async () => { asked++; return { quickNote: "standby early" }; };
    let redrawn = 0;
    const book = new q.NoteBook(() => "desktop", () => redrawn++);
    await book.take("show-9", undefined, 0);
    assert.equal(asked, 0, "no cue, nothing to write on");
    await book.take("show-9", { id: "line-9", name: "Speech" }, 2);
    assert.deepEqual(book.on("line-9").map(n => n.comment), ["standby early"]);
    assert.equal(redrawn, 1);
    // A later visit (the show itself) reads it back.
    const later = new q.NoteBook(() => "desktop", () => {});
    await later.load("show-9");
    assert.deepEqual(later.on("line-9").map(n => n.comment), ["standby early"]);
});
