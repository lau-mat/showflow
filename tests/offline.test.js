// A lost network, a session that ends, and looking ahead, on the crew page.
import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";
import { FakeWebSocket, installFakeBrowser, sessionState, show } from "./helpers/fake_browser.js";

installFakeBrowser();
const keys = [];
document.addEventListener = (type, listener) => { if (type === "keydown") keys.push(listener); };
const press = key => keys.forEach(listener => listener({ key, repeat: false, target: null, preventDefault() {} }));
const drawn = [];
globalThis.__generateDynamic = elements => { drawn.push(...elements); return {}; };
globalThis.__dynamicPrompt = async () => ({ userName: "Alex", roleId: "7" });

const { SoloRun } = await import("../frontend/session/js/offline.ts");
const client = await import("../frontend/session/js/client.ts");
const settle = () => new Promise(resolve => setImmediate(resolve));

const welcome = (session_id = "s1") => ({
    command: "welcome", protocol: 3, session_id, show_id: "show-1", nonce: "n",
    policy: { open: true, code: false, request: false, account: false },
    view_policy: { open: true, code: false, request: false, account: false },
    capabilities: { host: "desktop", features: ["resync"], mode: "live" }
});
const onCue = cue => ({ ...sessionState(), current_cue: cue, show_started_at: cue && 1000, cue_started_at: cue && 1000 });
const commands = socket => socket.sent.map(message => message.command);

test("a walk taken offline is handed over once, and only a caller's", () => {
    const solo = new SoloRun();
    const at = { current_cue: 1, show_started_at: 10, cue_started_at: 10 };
    solo.begin(at);
    assert.equal(solo.step(at, -1, 3, 20), false, "nothing before the first cue");
    solo.step(at, 1, 3, 20);
    solo.step(at, 1, 3, 30);
    assert.equal(solo.step(at, 1, 3, 40), false, "nothing after the last");
    solo.end(at, true);
    assert.deepEqual(solo.take(45), { from_cue: 1, cue_number: 3, elapsed: 15 });
    assert.equal(solo.take(46), null);
    solo.begin(at);
    solo.step(at, -1, 3, 50);
    solo.end(at, false);
    assert.equal(solo.take(51), null);
});

test("a dropped line leaves everyone stepping alone, and the host's position wins on return", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = FakeWebSocket.instances.at(-1);
    first.receive(welcome());
    first.receive({ command: "get_show_data", data: show });
    first.receive({ command: "get_session_data", session: onCue(1) });
    await settle();

    first.onclose();
    press("ArrowRight");
    assert.equal(client.session.sessionData.current_cue, 2, "a crew device steps for itself");
    assert.equal(commands(first).includes("next_cue"), false);

    t.mock.timers.tick(1500);
    await settle();
    const second = FakeWebSocket.instances.at(-1);
    assert.notEqual(second, first);
    second.receive(welcome());
    second.receive({ command: "get_session_data", session: onCue(1) });
    assert.equal(client.session.sessionData.current_cue, 1);
    assert.equal(commands(second).includes("catch_up"), false, "not a caller: nothing to hand over");
    press("ArrowRight");
    assert.equal(client.session.sessionData.current_cue, 1, "and no longer stepping");
});

test("a caller brings the show to where they got while offline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = FakeWebSocket.instances.at(-1);
    first.receive({ command: "caller_status", state: "granted", reason: null, resume_token: "tok" });
    first.onclose();
    press("ArrowRight");
    t.mock.timers.tick(1500);
    await settle();
    const second = FakeWebSocket.instances.at(-1);
    second.receive(welcome());
    assert.equal(second.sent.find(m => m.command === "claim_caller").claim.token, "tok");
    second.receive({ command: "get_session_data", session: onCue(1) });
    second.receive({ command: "caller_status", state: "granted", reason: null, resume_token: "tok" });
    const caught = second.sent.find(m => m.command === "catch_up");
    assert.deepEqual([caught.from_cue, caught.cue_number], [1, 2]);
});

test("looking ahead moves nothing, and ends when the show gets there", () => {
    const socket = FakeWebSocket.instances.at(-1);
    const sent = socket.sent.length;
    client.lookAt("line-2");
    assert.equal(client.lookingAt(), "line-2");
    assert.equal(socket.sent.length, sent);
    socket.receive({ command: "cue_change", current_cue: 2, next_cue: null, show_started_at: 1000, cue_started_at: 1010, by: null });
    assert.equal(client.lookingAt(), null);
    client.lookAt("line-2");
    assert.equal(client.lookingAt(), null, "the live line is not a preview");
});

test("an ended session says so and is not reconnected", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const socket = FakeWebSocket.instances.at(-1);
    const sockets = FakeWebSocket.instances.length;
    socket.receive({ command: "session_ended" });
    assert.ok(drawn.some(element => element.text === "Session has ended"));
    socket.onclose?.();
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(FakeWebSocket.instances.length, sockets);
    const before = client.session.sessionData.current_cue;
    press("ArrowLeft");
    assert.equal(client.session.sessionData.current_cue, before);
});

test("a silent line is noticed, and another session on the same address counts as the end", async () => {
    const { SessionSocket } = await import("../frontend/shared/js/session_socket.ts");
    const events = [];
    const handlers = {
        probe: () => new Promise(() => {}),
        lost: () => events.push("lost"), restored: () => events.push("restored"), ended: () => events.push("ended")
    };
    const quiet = new SessionSocket({ host: "h", wsPort: 1 });
    quiet.watch(handlers);
    quiet.socket.onmessage({ data: JSON.stringify(welcome()) });
    quiet.beat(0);
    quiet.socket.onmessage({ data: JSON.stringify({ command: "pong" }) });
    quiet.beat(10_000);
    assert.deepEqual(events, [], "answered pings keep it up, however late the timer ran");
    quiet.beat(17_000);
    assert.deepEqual(events, ["lost"]);

    const reused = new SessionSocket({ host: "h", wsPort: 1 });
    reused.watch(handlers);
    reused.socket.onmessage({ data: JSON.stringify(welcome("old")) });
    reused.socket.onmessage({ data: JSON.stringify(welcome("new")) });
    assert.equal(events.at(-1), "ended");
});
