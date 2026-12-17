import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";

const { cueRuns, withMark, formatDelta } = await import("../frontend/shared/js/run_log.ts");

test("a cue's result is how long the show stayed on it against the plan; the current cue has none yet", () => {
    const log = [{ cue: 1, at: 100 }, { cue: 2, at: 160 }, { cue: 3, at: 200 }];
    const runs = cueRuns(log, [60, 30, 90]);
    assert.deepEqual(runs.get(1), { actual: 60, delta: 0 });
    assert.deepEqual(runs.get(2), { actual: 40, delta: 10 });
    assert.equal(runs.has(3), false);
});

test("a cue visited again shows its latest finished visit", () => {
    const log = [{ cue: 1, at: 0 }, { cue: 2, at: 50 }, { cue: 1, at: 60 }, { cue: 2, at: 100 }];
    const runs = cueRuns(log, [60, 60]);
    assert.deepEqual(runs.get(1), { actual: 40, delta: -20 });
    assert.deepEqual(runs.get(2), { actual: 10, delta: -50 });
});

test("a cue the script does not have is ignored (the script changed under a run)", () => {
    assert.equal(cueRuns([{ cue: 9, at: 0 }, { cue: 1, at: 5 }], [10]).size, 0);
    assert.equal(cueRuns([], [10]).size, 0);
});

test("a stale press answered with the same cue does not log it twice", () => {
    const once = withMark([], { cue: 1, at: 10 });
    assert.deepEqual(withMark(once, { cue: 1, at: 10 }), once);
    assert.equal(withMark(once, { cue: 2, at: 20 }).length, 2);
    assert.equal(withMark(once, { cue: 1, at: 30 }).length, 2, "going back to a cue is a new visit");
});

test("deltas read as +m:ss, -m:ss and ±0:00", () => {
    assert.deepEqual([72, -5, 0, 0.4, 3600].map(formatDelta), ["+1:12", "-0:05", "±0:00", "±0:00", "+60:00"]);
});
