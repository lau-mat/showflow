/** Keyboard control of the show: arrows and space step through the cues. */
export type CueKeyAction = "next" | "previous";

export interface CueKeyEvent {
    key: string;
    repeat?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    target?: unknown;
}

/** Elements that use these keys themselves (typing, dropdowns, a focused button on space). */
function usesKeys(target: unknown): boolean {
    const element = target as { tagName?: string; isContentEditable?: boolean } | null;
    if (!element?.tagName) return false;
    return element.isContentEditable === true || ["INPUT", "SELECT", "TEXTAREA", "BUTTON", "A"].includes(element.tagName);
}

/** A plain key press: not held down, not a shortcut, and not meant for a field or a button. */
function plainPress(event: CueKeyEvent): boolean {
    return !(event.repeat || event.ctrlKey || event.metaKey || event.altKey || usesKeys(event.target));
}

/** What a key press means for the show, or null when it is not for the show. Pure, so it is tested. */
export function cueKeyAction(event: CueKeyEvent): CueKeyAction | null {
    if (!plainPress(event)) return null;
    switch (event.key) {
        case " ":
        case "ArrowRight":
        case "ArrowDown":
        case "PageDown":
            return "next";
        case "ArrowLeft":
        case "ArrowUp":
        case "PageUp":
            return "previous";
        default:
            return null;
    }
}

/** Listens on the page; `enabled` says whether this device may call, `act` sends the step. */
export function installCueKeys(enabled: () => boolean, act: (action: CueKeyAction) => void): void {
    document.addEventListener("keydown", event => {
        // A dialog (join, settings, share) owns the keyboard while it is open.
        if (!enabled() || document.querySelector(".dialog-box")) return;
        const action = cueKeyAction(event);
        if (!action) return;
        event.preventDefault(); // space would scroll the page
        act(action);
    });
}

/** `N` opens a quick note. */
export function isNoteKey(event: CueKeyEvent): boolean {
    return plainPress(event) && event.key.toLowerCase() === "n";
}

export function installNoteKey(act: () => void): void {
    document.addEventListener("keydown", event => {
        if (document.querySelector(".dialog-box") || !isNoteKey(event)) return;
        event.preventDefault();
        act();
    });
}
