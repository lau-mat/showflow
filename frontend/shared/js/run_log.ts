import type { CueMark } from "./session_types";

/** How one cue went: the time it actually took against the plan. */
export interface CueRun {
    /** Seconds the show stayed on the cue (its last finished visit). */
    actual: number;
    /** `actual` minus the planned duration: positive is over time. */
    delta: number;
}

/**
 * Turns the run log into per-cue results, keyed by cue number (1-based). A visit lasts until the
 * next move; the cue the show is on now has no result yet, and a cue visited again (back, or a
 * jump) shows its latest finished visit. `durations[i]` is the planned seconds of cue `i + 1`.
 */
export function cueRuns(runLog: readonly CueMark[], durations: readonly number[]): Map<number, CueRun> {
    const runs = new Map<number, CueRun>();
    for (let i = 0; i + 1 < runLog.length; i++) {
        const { cue, at } = runLog[i];
        const planned = durations[cue - 1];
        if (planned === undefined) continue;
        const actual = Math.max(0, runLog[i + 1].at - at);
        runs.set(cue, { actual, delta: actual - planned });
    }
    return runs;
}

/** The log with one more move; a repeat of the last move (a stale press answered) adds nothing. */
export function withMark(runLog: readonly CueMark[], mark: CueMark): CueMark[] {
    const last = runLog.at(-1);
    return last && last.cue === mark.cue && last.at === mark.at ? [...runLog] : [...runLog, mark];
}

/** "+0:12" over, "-0:05" under, "±0:00" on the dot. */
export function formatDelta(seconds: number): string {
    const rounded = Math.round(seconds);
    const sign = rounded > 0 ? "+" : rounded < 0 ? "-" : "±";
    const abs = Math.abs(rounded);
    return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")}`;
}
