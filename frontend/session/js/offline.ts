// While the network is gone every device walks the show by itself. Nothing is sent; when the host
// answers again its position wins, except that a caller brings the show along to where they got
// (the host drops that if somebody else moved it meanwhile).
import type { ClientMessages, SessionState } from "/shared/js/session_types";

export type CuePosition = Pick<SessionState, "current_cue" | "show_started_at" | "cue_started_at">;

export class SoloRun {
    /** The cue the host had last. */
    private from: number | null = null;
    private walked: { from: number | null; cue: number; since: number } | null = null;

    begin(at: CuePosition | null): void {
        this.from = at?.current_cue ?? null;
        this.walked = null;
    }

    goTo(at: CuePosition, cue: number, count: number, now: number): boolean {
        if (cue < 1 || cue > count) return false;
        at.current_cue = cue;
        at.cue_started_at = now;
        at.show_started_at ??= now;
        return true;
    }

    step(at: CuePosition, direction: 1 | -1, count: number, now: number): boolean {
        return this.goTo(at, (at.current_cue ?? 0) + direction, count, now);
    }

    /** The connection is back. Only a caller keeps their walk, to hand it to the host. */
    end(at: CuePosition | null, keep: boolean): void {
        const moved = keep && at?.current_cue != null && at.current_cue !== this.from && at.cue_started_at != null;
        this.walked = moved ? { from: this.from, cue: at.current_cue!, since: at.cue_started_at! } : null;
    }

    /** What to tell the host once this device is a caller again; only once. */
    take(now: number): ClientMessages["catch_up"] | null {
        const walked = this.walked;
        this.walked = null;
        return walked && { from_cue: walked.from, cue_number: walked.cue, elapsed: Math.max(0, now - walked.since) };
    }
}
