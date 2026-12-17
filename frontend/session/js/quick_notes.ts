// Quick private notes taken while the show runs, tied to the cue it is on. A note goes to the
// signed-in account whenever this device can reach it (the app's own database, or the cloud for a
// signed-in browser); otherwise it stays on this device, and the person is told to log in.
import { invoke } from "@tauri-apps/api/core";
import { dynamicPrompt } from "/shared/js/dynamic_generator";
import type { HostKind } from "/shared/js/session_types";
import type { Note, ScenarioLine } from "/shared/js/show_types";
import { cloudAccessToken, insideApp, showNotice } from "./claim";

export type QuickNote = Note;

/** Where notes can be kept. */
export interface NoteBackend {
    /** Whether this backend can keep notes for the person right now (signed in, and so on). */
    available(): Promise<boolean>;
    list(showId: string): Promise<QuickNote[]>;
    add(showId: string, lineId: string, comment: string): Promise<QuickNote>;
}

export const NOT_SIGNED_IN = "Saved on this device only. Log in to ShowFlow to keep your notes with your account.";
export const NOT_IN_ACCOUNT = "Saved on this device only: it could not be saved to your account (is this show part of it?).";

export const MAX_DEVICE_NOTES = 500;
export const MAX_NOTE_CHARS = 10_000;

const deviceKey = (showId: string): string => `showflow.notes.${showId}`;

/** Ids only need to be unique on this device (`crypto.randomUUID` does not exist on plain http pages). */
function localId(): string {
    return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseNotes(raw: string | null): QuickNote[] {
    if (!raw) return [];
    try {
        const list: unknown = JSON.parse(raw);
        if (!Array.isArray(list)) return [];
        return list.filter((n): n is QuickNote =>
            typeof n?.id === "string" && typeof n?.line_id === "string" && typeof n?.comment === "string");
    } catch {
        return [];
    }
}

/** The browser's own storage: always there, and the note goes nowhere else. */
export function deviceBackend(storage: Pick<Storage, "getItem" | "setItem"> = window.localStorage): NoteBackend {
    return {
        available: async () => true,
        list: async showId => parseNotes(storage.getItem(deviceKey(showId))),
        async add(showId, lineId, comment) {
            const notes = parseNotes(storage.getItem(deviceKey(showId)));
            if (notes.length >= MAX_DEVICE_NOTES) throw new Error("This device keeps no more notes for this show.");
            const note = { id: localId(), line_id: lineId, comment };
            storage.setItem(deviceKey(showId), JSON.stringify([...notes, note]));
            return note;
        }
    };
}

/** The app's own database, for the account that is signed in to it. */
export function appBackend(call: typeof invoke = invoke): NoteBackend {
    return {
        async available() {
            const state = await call<{ account: string | null }>("sync_state");
            return state.account !== null;
        },
        list: showId => call<QuickNote[]>("get_notes", { showId }),
        // The app's store finds the show from the line itself.
        add: (_showId, lineId, comment) => call<QuickNote>("add_note", { lineId, comment })
    };
}

/** The cloud, for a browser signed in to ShowFlow (the page is on the web origin). */
export function webBackend(
    token: () => Promise<string | null> = () => cloudAccessToken(),
    request: typeof fetch = (input, init) => fetch(input, init)
): NoteBackend {
    const headers = (access: string): Record<string, string> => ({
        Authorization: `Bearer ${access}`, "Content-Type": "application/json", "X-ShowFlow-Platform": "web/session"
    });
    const signedIn = async (): Promise<string> => {
        const access = await token();
        if (!access) throw new Error("Not signed in");
        return access;
    };
    return {
        available: async () => (await token()) !== null,
        async list(showId) {
            const response = await request(`/api/shows/${showId}/notes`, { headers: headers(await signedIn()), credentials: "same-origin" });
            if (!response.ok) throw new Error(`Could not read notes (${response.status})`);
            return await response.json() as QuickNote[];
        },
        async add(showId, lineId, comment) {
            const id = crypto.randomUUID();
            const op = { op_id: crypto.randomUUID(), entity: "note", id, kind: "set", fields: { line_id: lineId, comment } };
            const response = await request(`/api/shows/${showId}/ops`, {
                method: "POST", headers: headers(await signedIn()), credentials: "same-origin", body: JSON.stringify({ ops: [op] })
            });
            if (!response.ok) throw new Error(`Could not save the note (${response.status})`);
            const { results } = await response.json() as { results: Array<{ status: string; error?: string }> };
            if (results[0]?.status === "rejected") throw new Error(results[0].error ?? "The note was rejected");
            return { id, line_id: lineId, comment };
        }
    };
}

export interface SavedNote {
    note: QuickNote;
    /** What to tell the person; null when the note went to their account. */
    notice: string | null;
}

export class QuickNotes {
    private readonly account: NoteBackend | null;
    private readonly device: NoteBackend;

    constructor(account: NoteBackend | null, device: NoteBackend) {
        this.account = account;
        this.device = device;
    }

    /** Everything this person has noted on the show: from their account, and from this device. */
    async list(showId: string): Promise<QuickNote[]> {
        let fromAccount: QuickNote[] = [];
        try {
            if (this.account && await this.account.available()) fromAccount = await this.account.list(showId);
        } catch {
            // The account cannot be reached right now: the device's own notes are still there.
        }
        return [...fromAccount, ...(await this.device.list(showId))];
    }

    /** The account keeps it when it can; otherwise this device does, and `notice` says why. */
    async add(showId: string, lineId: string, comment: string): Promise<SavedNote> {
        const text = comment.trim();
        if (!text || text.length > MAX_NOTE_CHARS) throw new Error(`A note needs 1 to ${MAX_NOTE_CHARS} characters.`);
        let signedIn = false;
        if (this.account) {
            try {
                signedIn = await this.account.available();
                if (signedIn) return { note: await this.account.add(showId, lineId, text), notice: null };
            } catch (error) {
                console.error("Could not save the note to the account:", error);
            }
        }
        return { note: await this.device.add(showId, lineId, text), notice: signedIn ? NOT_IN_ACCOUNT : NOT_SIGNED_IN };
    }
}

/** The way this page can reach an account: the app's database, or the cloud for the web. */
export function accountBackendFor(host: "desktop" | "cloud" | undefined): NoteBackend | null {
    if (insideApp()) return appBackend();
    return host === "cloud" ? webBackend() : null;
}

/** A page's own notes on the show it follows, and the dialog for taking one. Both show views use it. */
export class NoteBook {
    private readonly host: () => HostKind | undefined;
    private readonly changed: () => void;
    private quick: QuickNotes | null = null;
    private notes: QuickNote[] = [];

    /** `host` is known only once the session has said what it is; `changed` redraws the page. */
    constructor(host: () => HostKind | undefined, changed: () => void) {
        this.host = host;
        this.changed = changed;
    }

    on(lineId: string): QuickNote[] {
        return this.notes.filter(note => note.line_id === lineId);
    }

    private store(): QuickNotes {
        this.quick ??= new QuickNotes(accountBackendFor(this.host()), deviceBackend());
        return this.quick;
    }

    async load(showId: string): Promise<void> {
        try {
            this.notes = await this.store().list(showId);
        } catch (error) {
            console.error("Could not read the notes:", error);
            return;
        }
        this.changed();
    }

    /** Asks for a note on `line`, the cue the show is on (none yet: says why nothing happens). */
    async take(showId: string, line: ScenarioLine | undefined, cueNumber: number): Promise<void> {
        if (!line) {
            showNotice("Notes go on the cue the show is on, and it has not started yet.");
            return;
        }
        const answer = await dynamicPrompt({
            title: `Note on cue ${cueNumber}: ${line.name}`,
            confirmText: "Save",
            elements: [{ type: "textarea-label", id: "quickNote", label: "Only you can see this note", rows: 3 }],
            onValidate: data => (String(data.quickNote ?? "").trim() ? null : { quickNote: "Write something first" })
        });
        if (!answer) return;
        try {
            const saved = await this.store().add(showId, line.id, String(answer.quickNote));
            this.notes = [...this.notes, saved.note];
            this.changed();
            // A note that stayed on this device says so, every time: it will not follow the person around.
            showNotice(saved.notice ?? "Note saved to your account.", saved.notice ? 8000 : 2500);
        } catch (error) {
            showNotice(error instanceof Error ? error.message : "Could not save the note.");
        }
    }
}
