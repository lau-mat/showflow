import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";

const { createCloudHostApi, randomHex, CLOUD_DEFAULT_SETTINGS } = await import("../frontend/main/js/api/cloud_host.ts");
const { ApiError } = await import("../frontend/main/js/api/types.ts");

const session = { session_id: "6f1c2c1e-8f0a-4c43-9d53-0a3a5b8a9c11", show_id: "show-1", show_name: "Gala", capabilities: { host: "cloud", features: ["account_access"] } };
const view = { settings: CLOUD_DEFAULT_SETTINGS, current_cue: null, people: [], callers: [], requests: [] };

/** A backend that knows these answers by "METHOD path"; every request is recorded. */
function backend(answers = {}) {
    const requests = [];
    const client = {
        request: async (path, options = {}) => {
            const key = `${options.method ?? "GET"} ${path}`;
            requests.push({ key, body: options.body, authorized: options.authorized });
            if (!(key in answers)) throw new ApiError(404, "Not found");
            const answer = answers[key];
            return typeof answer === "function" ? answer(options.body) : answer;
        }
    };
    return { client, requests };
}

const host = (answers, options = {}) => {
    const { client, requests } = backend(answers);
    return { api: createCloudHostApi(client, { publicUrl: "https://show.example", ...options }), requests };
};

test("a cloud session starts asking for accounts, with the settings remembered for the show", async () => {
    const { api, requests } = host({ "POST shows/show-1/session": session, "GET shows/show-1/session": () => { throw new ApiError(404, "x"); } });
    assert.equal(api.kind, "cloud");
    assert.deepEqual(await api.settings("show-1"), CLOUD_DEFAULT_SETTINGS);
    const mine = { ...CLOUD_DEFAULT_SETTINGS, view: { open: true, code: false, request: false, account: false } };
    await api.saveSettings("show-1", mine);
    const info = await api.startSession("show-1");
    assert.deepEqual(requests.at(-1).body, { settings: mine });
    assert.equal(info.url, `https://show.example/session/client.html?cloud=${session.session_id}`);
    assert.ok(requests.every(r => r.key.startsWith("GET") || r.authorized), "everything is signed in");

    // A rehearsal is asked for explicitly; the cloud then marks the session as one.
    await api.startSession("show-1", "rehearsal");
    assert.deepEqual(requests.at(-1).body, { settings: mine, mode: "rehearsal" });
});

test("status joins the session and its host view; the cloud has no QR and cannot be discovered", async () => {
    const { api } = host({ [`GET sessions/${session.session_id}`]: session, [`GET sessions/${session.session_id}/host`]: view });
    const status = await api.status(session.session_id);
    assert.equal(status.show_name, "Gala");
    assert.deepEqual(status.capabilities, session.capabilities);
    assert.equal(status.discoverable, false);
    assert.equal(await api.qr(session.session_id), "");
});

test("a running session follows saved settings and codes are changed through them", async () => {
    const id = session.session_id;
    const withCode = { ...view, settings: { ...CLOUD_DEFAULT_SETTINGS, view_code: "Door-123" } };
    const { api, requests } = host({
        "GET shows/show-1/session": session, [`GET sessions/${id}/host`]: withCode, [`PUT sessions/${id}/access`]: view
    });
    assert.equal((await api.settings("show-1")).view_code, "Door-123");
    await api.setCode(id, "call", "Caller-1");
    assert.deepEqual(requests.at(-1).body, { ...withCode.settings, caller_code: "Caller-1" });
    await api.setCode(id, "view", null, 12);
    assert.match(requests.at(-1).body.view_code, /^[0-9a-f]{12}$/);
    await api.saveSettings("show-1", CLOUD_DEFAULT_SETTINGS);
    assert.equal(requests.at(-1).key, `PUT sessions/${id}/access`);
});

test("managing calls go to the session's own endpoints", async () => {
    const id = session.session_id;
    const { api, requests } = host({
        [`POST sessions/${id}/requests`]: null, [`DELETE sessions/${id}/devices/c%201`]: null,
        [`DELETE sessions/${id}/grants/g1`]: null, [`DELETE sessions/${id}`]: null
    });
    await api.answerRequest(id, "c1", "call", true);
    assert.deepEqual(requests.at(-1).body, { client_id: "c1", kind: "call", approve: true });
    await api.removeDevice(id, "c 1");
    await api.revokeCaller(id, "g1");
    await api.stopSession(id);
    assert.equal(requests.length, 4);
});

test("the caller view opens on the web address, and an app without one says so", async () => {
    const opened = [];
    const { api } = host({}, { open: url => opened.push(url) });
    await api.openCallerWindow("abc");
    assert.deepEqual(opened, ["https://show.example/session/session.html?cloud=abc"]);
    const { api: unknown } = host({}, { publicUrl: "" });
    await assert.rejects(unknown.openCallerWindow("abc"), /VITE_PUBLIC_URL/);
});

test("random codes are hexadecimal of the asked length", () => {
    assert.match(randomHex(8), /^[0-9a-f]{8}$/);
    assert.match(randomHex(7), /^[0-9a-f]{7}$/);
    assert.equal(randomHex(4, bytes => bytes.fill(255)), "ffff");
});

test("the host panel hears about changes from the push stream, and reconnects when it drops", async () => {
    const sse = text => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }));
    let opened = 0;
    const client = {
        request: async () => [],
        stream: async path => { assert.equal(path, "sessions/events"); opened++; return sse(`event: ready\ndata: {}\n\nevent: session\ndata: {"session_id":"s1"}\n\n`); }
    };
    const api = createCloudHostApi(client, { publicUrl: "https://show.example" });
    const heard = [];
    const stop = await api.onSessionUpdated(id => heard.push(id));
    for (let i = 0; i < 50 && !heard.includes("s1"); i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(heard, ["s1"]);
    stop();
    assert.equal(opened, 1, "it does not reconnect once stopped");
});

test("the show view and the caller view are separate pages of one cloud session", async () => {
    const opened = [];
    const { api } = host({}, { open: url => opened.push(url) });
    await api.openSessionWindow("abc");
    await api.openCallerWindow("abc");
    assert.deepEqual(opened, [
        "https://show.example/session/client.html?cloud=abc",
        "https://show.example/session/session.html?cloud=abc"
    ]);
});
