import { invoke } from "@tauri-apps/api/core";
import { dynamicGenerator, dynamicPrompt, generateDynamic, type ElementDefinition } from "/shared/js/dynamic_generator";
import { formatScenarioLineTime, resolveScenarioLineStartTimestamp } from "/shared/js/scenario_time";
import { isRehearsal, type SessionCapabilities, type SessionClient, type SessionState } from "/shared/js/session_types";
import { cueRuns, formatDelta, withMark } from "/shared/js/run_log";
import { AccessFlow, gateStatus, hideGate, openSessionSocket, pageNotice, showGate, showNotice, stayConnected } from "./claim";
import { hasSessionFeature } from "/shared/js/session_types";
import { SoloRun } from "./offline";
import { compareLines, type ScenarioLine, type ShowDetails } from "/shared/js/show_types";
import { installCueKeys, installNoteKey } from "./keys";
import { NoteBook, type QuickNote } from "./quick_notes";
import { startTimers } from "./timers";

const ws = await openSessionSocket();
/** Set in the host computer's own windows. */
const hostContext = window.__SHOWFLOW_SESSION__;

/** The secret only this computer's session windows can read. */
function hostClaim(): Promise<{ method: "host"; token: string }> {
    return invoke<string>("caller_host_token", { sessionId: hostContext?.sessionId }).then(token => ({ method: "host" as const, token }));
}

let loginSend = false;

interface ClientSession {
    roleId: string | null;
    userName: string | null;
    clientId: string | null;
    name: string | null;
    showContent: ShowDetails | null;
    sessionData: SessionState | null;
    /** What the host offers, including whether this is a rehearsal. Known from `welcome`. */
    capabilities: SessionCapabilities | null;
    personalNotes: Record<string, string>;
}

export const session: ClientSession = {
    roleId: null,
    userName: null,
    clientId: null,
    name: null,
    showContent: null,
    sessionData: null,
    capabilities: null,
    personalNotes: {}
};

function showContent(): ShowDetails {
    if (!session.showContent) throw new Error("Show data has not been received yet.");
    return session.showContent;
}

/** True while the connection is gone: this device then walks the show by itself. */
let offline = false;
let ended = false;
const solo = new SoloRun();
/** Set after a drop: a restarted host may have forgotten who joined. */
let checkJoined = false;
/** The line being looked at, when it is not simply the live one. */
let peek: string | null = null;

/** Looks at any line (to read ahead or take a note) without moving anything. */
export function lookAt(lineId: string | null): void {
    const lines = sortedLines();
    peek = lineId === lines[currentIndex(lines)]?.id ? null : lineId;
    refreshCueViews();
    if (peek) document.getElementById("chPeekWrap")?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

export function lookingAt(): string | null { return peek; }

function refreshCueViews(): void {
    const lines = sortedLines();
    // Once the show gets there, it is simply the live cue.
    if (peek === lines[currentIndex(lines)]?.id) peek = null;
    renderPeek(lines);
    renderCueList(lines);
    renderCurrentCue(lines);
    renderNextCue(lines);
    renderCueStrip(lines);
}

ws.on("get_show_data", data => {
    session.showContent = data.data;

    if (session.roleId != null) {
        // After a reconnect the script may have changed.
        if (session.sessionData) refreshCueViews();
        return;
    }
    if (session.sessionData) selectRole();
});

ws.on("get_session_data", data => {
    session.sessionData = data.session;

    if (session.roleId != null) {
        if (checkJoined && session.clientId && session.userName && !data.session.joined_users.some(user => user.client_id === session.clientId)) {
            loginSend = true;
            ws.emit("join_session", { user_name: session.userName, role_id: session.roleId });
        }
        checkJoined = false;
        refreshCueViews();
        return;
    }
    if (session.showContent) selectRole();
});

/** Getting into a protected session. Until then the host sends nothing about the show. */
export const viewFlow = new AccessFlow({
    kind: "view",
    send: claim => ws.emit("request_view", { claim }),
    onGranted: hideGate,
    onLost: reason => {
        if (!session.showContent) {
            // Never got in (a stored token that no longer works): ask again.
            showGate(askToJoin);
            if (reason) gateStatus(reason);
            return;
        }
        // Put out: a fresh page is the sure way to have nothing of the show left on screen.
        pageNotice.set(reason ?? "You are no longer in this session.");
        window.location.reload();
    },
    notify: gateStatus
});

function askToJoin(): void {
    void viewFlow.request("");
}

// ── Quick private notes ───────────────────────────────────────────────────────
/** This person's own notes on the show: from their account, and from this device. */
const notebook = new NoteBook(() => session.capabilities?.host, () => refreshCueViews());

export function privateNotesOn(lineId: string): QuickNote[] {
    return notebook.on(lineId);
}

async function loadMyNotes(): Promise<void> {
    if (session.showContent) await notebook.load(session.showContent.show.id);
}

/** A private note on a line; without one, on the cue the show is on. */
export async function addQuickNote(lineId?: string): Promise<void> {
    if (!session.showContent || ended) return;
    const lines = sortedLines();
    const index = lineId ? lines.findIndex(line => line.id === lineId) : currentIndex(lines);
    await notebook.take(session.showContent.show.id, lines[index], index + 1);
}

installNoteKey(() => { if (session.roleId != null) void addQuickNote(); });

/** True while this device is a show caller: it then has the control rail and the cue keys. */
let isCaller = false;
/** Set by the join dialog's button: calling without a crew role has no place in this view. */
let callerFromDialog = false;

export function callerActive(): boolean { return isCaller; }

function applyCaller(): void {
    const rail = document.getElementById("chControls");
    // Offline everybody steps for themselves.
    if (rail) rail.hidden = !(isCaller || offline);
    const release = document.querySelector<HTMLElement>(".ch-ctl-release");
    if (release) release.hidden = offline;
    const become = document.querySelector<HTMLElement>(".ch-become-caller");
    if (become) become.hidden = isCaller || offline;
}

/** Saying which cue we saw lets the server ignore a press another caller already made. */
function step(kind: "next_cue" | "previous_cue"): void {
    if (offline) {
        const at = session.sessionData;
        if (at && solo.step(at, kind === "next_cue" ? 1 : -1, sortedLines().length, Date.now() / 1000)) refreshCueViews();
        return;
    }
    ws.emit(kind, { from_cue: session.sessionData?.current_cue ?? null });
}

/** Callers step the show from here; one that picked no crew role goes to the full caller view. */
export const callerFlow = new AccessFlow({
    kind: "call",
    send: claim => ws.emit("claim_caller", { claim }),
    onGranted: () => {
        if (session.roleId == null && callerFromDialog) {
            window.location.assign(`session.html${window.location.search}`);
            return;
        }
        isCaller = true;
        applyCaller();
        const walked = solo.take(Date.now() / 1000);
        if (walked && hasSessionFeature(session.capabilities, "resync")) ws.emit("catch_up", walked);
    },
    onLost: reason => {
        isCaller = false;
        applyCaller();
        if (reason) showNotice(reason);
    },
    notify: text => showNotice(text)
});

installCueKeys(() => (isCaller || offline) && !ended && session.roleId != null, action => step(action === "next" ? "next_cue" : "previous_cue"));

ws.on("welcome", message => {
    session.capabilities = message.capabilities;
    viewFlow.welcome(message);
    callerFlow.welcome(message);
    /** A reconnect: the show is still on screen. */
    const back = session.showContent !== null;
    if (hostContext?.isHost) {
        if (isCaller) void hostClaim().then(claim => callerFlow.claim(claim));
        // This computer is the host: it needs no code to watch, and calls only when asked to.
        if (!message.view_policy.open) void hostClaim().then(claim => viewFlow.claim(claim));
        return;
    }
    // A device that called before is a caller again without asking.
    callerFlow.resume();
    const notice = pageNotice.take();
    if (message.view_policy.open) {
        if (notice) showNotice(notice);
        return;
    }
    if (back) {
        // A host that no longer knows this device gets a fresh page.
        if (!viewFlow.resume()) window.location.reload();
        return;
    }
    showGate(askToJoin);
    if (notice) gateStatus(notice);
    // Come straight back in if this device was in before; otherwise ask, unless it was just
    // put out and should first read why.
    if (!viewFlow.resume() && !notice) askToJoin();
});
stayConnected(ws, {
    lost: () => {
        offline = true;
        solo.begin(session.sessionData);
        applyCaller();
    },
    restored: () => {
        offline = false;
        checkJoined = true;
        solo.end(session.sessionData, isCaller);
        applyCaller();
    },
    ended: () => {
        ended = true;
        offline = false;
        isCaller = false;
        applyCaller();
        stopClocks();
    },
    showName: () => session.showContent?.show.name
});

ws.on("policy", rules => {
    viewFlow.adopt(rules);
    callerFlow.adopt(rules);
});
ws.on("view_status", status => viewFlow.handle(status));
ws.on("caller_status", status => callerFlow.handle(status));

function becomeCallerButton(classes: string[], name: () => string): ElementDefinition {
    return {
        type: "button", classes, text: "Become show caller", attributes: { type: "button" },
        events: { click: () => {
            callerFromDialog = classes.includes("become-caller");
            if (hostContext?.isHost) void hostClaim().then(claim => callerFlow.claim(claim));
            else void callerFlow.request(name());
        } }
    };
}

ws.on("join_session", ({ command: _command, ...user }) => {
    session.sessionData?.joined_users.push({ ...user, is_caller: false });

    if (!loginSend) return;
    if (user.client_name !== session.userName || user.client_role !== session.roleId) return;
    loginSend = false;
    window.localStorage.setItem("client_id", user.client_id);
    session.clientId = user.client_id;
});

ws.on("cue_change", ({ current_cue, show_started_at, cue_started_at }) => {
    if (!session.sessionData) return;
    session.sessionData.current_cue = current_cue;
    session.sessionData.show_started_at = show_started_at;
    session.sessionData.cue_started_at = cue_started_at;
    if (cue_started_at != null) {
        session.sessionData.run_log = withMark(session.sessionData.run_log ?? [], { cue: current_cue, at: cue_started_at });
    }
    refreshCueViews();
});

ws.on("error", data => {
    throw new Error(`Backend error: ${data.message}`);
});

function checkAndRestoreExistingUser(): SessionClient | null {
    const previousClientId = window.localStorage.getItem("client_id");
    if (!previousClientId) return null;
    return session.sessionData?.joined_users.find(user => user.client_id === previousClientId) ?? null;
}

async function selectRole(): Promise<void> {
    const previousUser = checkAndRestoreExistingUser();
    if (previousUser !== null) {
        session.userName = previousUser.client_name;
        session.roleId = previousUser.client_role;
        session.clientId = previousUser.client_id;
    } else {
        const roleOptions: ElementDefinition[] = showContent().roles.map(role => (
            { type: "option", text: role.name, attributes: { value: role.id } }
        ));

        const joined = await dynamicPrompt({
            title: "Select role",
            confirmText: "Join",
            required: true,
            elements: [
                { type: "input-label", label: "Name", id: "userName" },
                { type: "select-label", label: "Role", id: "roleId", options: roleOptions },
                // Calling needs a name but no crew role, so it is offered next to joining.
                becomeCallerButton(["chip", "become-caller"], () => (document.getElementById("userName") as HTMLInputElement | null)?.value.trim() ?? "")
            ]
        });
        if (!joined) return;
        const { userName, roleId } = joined;

        loginSend = true;
        session.roleId = String(roleId);
        session.userName = String(userName);

        ws.emit("join_session", { user_name: String(userName), role_id: String(roleId) });
    }

    buildStructure();
}

// ── Intervals ────────────────────────────────────────────────────────────────
let clockInterval: ReturnType<typeof setInterval> | null = null;
let countdownInterval: ReturnType<typeof setInterval> | null = null;
let stopTimers: (() => void) | null = null;

// ── Helpers ───────────────────────────────────────────────────────────────────
function sortedLines(): ScenarioLine[] {
    return [...showContent().lines].sort(compareLines);
}

function currentIndex(lines: ScenarioLine[]): number {
    const c = session.sessionData?.current_cue;
    if (c == null) return -1;
    return Math.min(c - 1, lines.length - 1);
}

function getComment(lineId: string, roleId: string | null): string | null {
    return (session.showContent?.comments ?? [])
        .find(c => c.line_id === lineId && c.role_id === roleId)?.comment ?? null;
}

function fmtCountdown(secs: number): string {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;
}

export function formatCueTime(lines: ScenarioLine[], cueIndex: number): string {
    return formatScenarioLineTime(resolveCueStartTimestamp(lines, cueIndex));
}

export function resolveCueStartTimestamp(lines: ScenarioLine[], cueIndex: number): number | null {
    return resolveScenarioLineStartTimestamp(session.showContent?.show.time, lines, cueIndex);
}

function noteNodes(lineId: string, small = false): ElementDefinition[] {
    const general = getComment(lineId, null);
    const personal = getComment(lineId, session.roleId);
    const nodes: ElementDefinition[] = [];
    const smClass = small ? ["ch-note-sm"] : [];
    if (general) nodes.push({
        type: "div", classes: ["ch-note", "ch-note-general", ...smClass],
        children: [
            { type: "span", classes: "ch-note-label", text: "GENERAL" },
            { type: "p", classes: "ch-note-body", text: general }
        ]
    });
    if (personal) nodes.push({
        type: "div", classes: ["ch-note", "ch-note-personal", ...smClass],
        children: [
            { type: "span", classes: "ch-note-label", text: "MY NOTE" },
            { type: "p", classes: "ch-note-body", text: personal }
        ]
    });
    for (const note of privateNotesOn(lineId)) nodes.push({
        type: "div", classes: ["ch-note", "ch-note-private", ...smClass],
        children: [
            { type: "span", classes: "ch-note-label", text: "PRIVATE" },
            { type: "p", classes: "ch-note-body", text: note.comment }
        ]
    });
    return nodes;
}

function stateClasses(prefix: string, i: number, cur: number): string[] {
    return [
        prefix,
        ...(i < cur ? ["ch-cue-done"] : []),
        ...(i === cur ? ["ch-cue-active"] : []),
        ...(i === cur + 1 ? ["ch-cue-next"] : [])
    ];
}

// ── Sub-renderers ─────────────────────────────────────────────────────────────
function renderCueList(lines: ScenarioLine[]): void {
    const el = document.getElementById("chCueList");
    if (!el) return;
    el.replaceChildren();
    const cur = currentIndex(lines);
    // In a rehearsal each finished cue says how it went against the plan.
    const runs = isRehearsal(session.capabilities)
        ? cueRuns(session.sessionData?.run_log ?? [], lines.map(line => line.duration))
        : new Map();
    lines.forEach((line, i) => {
        const run = runs.get(i + 1);
        dynamicGenerator({
            type: "div",
            classes: [...stateClasses("ch-cue-item", i, cur), ...(line.id === peek ? ["ch-cue-peek"] : [])],
            attributes: { role: "button", title: "Look at this cue" },
            events: { click: () => lookAt(line.id) },
            children: [
                { type: "span", classes: "ch-cue-num", text: String(i + 1).padStart(2, "0") },
                { type: "span", classes: "ch-cue-name", text: line.name },
                ...(run ? [{
                    type: "span", classes: ["ch-cue-delta", run.delta > 0 ? "is-over" : "is-under"], text: formatDelta(run.delta),
                    attributes: { title: `Planned ${line.duration}s, took ${Math.round(run.actual)}s` }
                }] : []),
                { type: "span", classes: "ch-cue-time", text: formatCueTime(lines, i) }
            ]
        }, el);
    });
}

/** Another line than the live one, shown above it: nothing moves for anyone. */
function renderPeek(lines: ScenarioLine[]): void {
    const el = document.getElementById("chPeekWrap");
    if (!el) return;
    el.replaceChildren();
    const index = lines.findIndex(line => line.id === peek);
    if (index < 0) return;
    const line = lines[index];
    dynamicGenerator({
        type: "div", classes: "ch-peek-card",
        children: [
            { type: "div", classes: "ch-cur-header", children: [
                { type: "span", classes: "ch-peek-badge", text: `${index < currentIndex(lines) ? "EARLIER" : "AHEAD"} · CUE ${index + 1}` },
                { type: "h2", classes: "ch-peek-title", text: line.name },
                { type: "span", classes: "ch-cur-time", text: formatCueTime(lines, index) }
            ] },
            ...(line.note ? [{ type: "p", classes: "ch-cur-desc", text: line.note }] : []),
            ...noteNodes(line.id),
            { type: "div", classes: "ch-peek-actions", children: [
                { type: "button", classes: "chip", text: "+ Note on this cue", attributes: { type: "button" }, events: { click: () => { void addQuickNote(line.id); } } },
                { type: "button", classes: "chip", text: "Back to live", attributes: { type: "button" }, events: { click: () => lookAt(null) } }
            ] }
        ]
    }, el);
}

function renderCurrentCue(lines: ScenarioLine[]): void {
    // Update header cue counter (visible on mobile)
    const counter = document.getElementById("chCueCounter");
    const idx = currentIndex(lines);
    if (counter) {
        counter.textContent = idx >= 0 ? `${idx + 1} / ${lines.length}` : `— / ${lines.length}`;
    }

    const el = document.getElementById("chCurrentWrap");
    if (!el) return;
    el.replaceChildren();
    if (idx < 0) {
        dynamicGenerator({ type: "div", classes: "ch-standby", text: "Waiting for show to start…" }, el);
        return;
    }
    const line = lines[idx];
    dynamicGenerator({
        type: "div", classes: "ch-current-card",
        children: [
            { type: "div", classes: "ch-cur-header", children: [
                { type: "span", classes: "ch-cur-badge", text: `CUE ${idx + 1}` },
                { type: "h2", classes: "ch-cur-title", text: line.name },
                { type: "span", classes: "ch-cur-time", text: formatCueTime(lines, idx) }
            ] },
            ...(line.note ? [{ type: "p", classes: "ch-cur-desc", text: line.note }] : []),
            ...noteNodes(line.id)
        ]
    }, el);

    // Trigger brief flash to signal cue change
    const card = el.querySelector<HTMLElement>(".ch-current-card");
    if (card) {
        card.classList.remove("ch-flash");
        void card.offsetWidth; // force reflow
        card.classList.add("ch-flash");
    }
}

function renderCueStrip(lines: ScenarioLine[]): void {
    const el = document.getElementById("chCueStrip");
    if (!el) return;
    el.replaceChildren();
    const cur = currentIndex(lines);
    lines.forEach((line, i) => {
        dynamicGenerator({
            type: "div",
            classes: [...stateClasses("ch-strip-item", i, cur), ...(line.id === peek ? ["ch-cue-peek"] : [])],
            attributes: { role: "button", title: "Look at this cue" },
            events: { click: () => lookAt(line.id) },
            children: [
                { type: "span", classes: "ch-strip-num", text: String(i + 1).padStart(2, "0") },
                { type: "span", classes: "ch-strip-name", text: line.name }
            ]
        }, el);
    });
    // Auto-scroll active item into view
    el.querySelector(".ch-cue-active")
        ?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
}

function renderNextCue(lines: ScenarioLine[]): void {
    if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
    const el = document.getElementById("chNextWrap");
    if (!el) return;
    el.replaceChildren();
    const nextIdx = currentIndex(lines) + 1;
    if (nextIdx >= lines.length) return;
    const line = lines[nextIdx];
    const cueStartTimestamp = resolveCueStartTimestamp(lines, nextIdx);

    dynamicGenerator({
        type: "div", classes: "ch-next-card",
        children: [
            { type: "div", classes: "ch-next-header", children: [
                { type: "span", classes: "ch-next-badge", text: "NEXT" },
                { type: "span", classes: "ch-next-name", text: line.name },
                { type: "div", classes: "ch-next-times", children: [
                    { type: "span", classes: "ch-next-time-label", text: formatCueTime(lines, nextIdx) },
                    ...(cueStartTimestamp != null ? [{ type: "span", classes: "ch-countdown", id: "chCountdown", text: "" }] : [])
                ] }
            ] },
            ...noteNodes(line.id, true)
        ]
    }, el);

    if (cueStartTimestamp != null) {
        const cdEl = document.getElementById("chCountdown");
        const tick = () => {
            if (cdEl) cdEl.textContent = fmtCountdown(Math.max(0, Math.floor(cueStartTimestamp - Date.now() / 1000)));
        };
        tick();
        countdownInterval = setInterval(tick, 1000);
    }
}

// ── Layout builder ────────────────────────────────────────────────────────────
function stopClocks(): void {
    if (clockInterval) { clearInterval(clockInterval); clockInterval = null; }
    if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
    stopTimers?.();
    stopTimers = null;
}

function buildStructure(): void {
    stopClocks();

    const existing = document.getElementById("chApp");
    const app = existing ?? dynamicGenerator({ type: "div", id: "chApp", classes: "ch-layout" }, document.body);
    app.replaceChildren();

    generateDynamic([
        { type: "header", classes: "ch-header", varId: "hdr" },
        { type: "div", classes: "ch-show-meta", target: "@hdr", varId: "meta" },
        { type: "span", classes: "ch-show-name", text: showContent().show.name, target: "@meta" },
        isRehearsal(session.capabilities)
            ? { type: "span", classes: ["ch-live-badge", "rehearsal-badge"], text: "REHEARSAL", attributes: { title: "A rehearsal: free, and it runs out of time" }, target: "@meta" }
            : { type: "span", classes: "ch-live-badge", text: "LIVE", target: "@meta" },
        { type: "span", classes: "ch-cue-counter", id: "chCueCounter", text: "— / —", target: "@meta" },
        { ...becomeCallerButton(["chip", "ch-become-caller"], () => session.userName ?? ""), target: "@hdr" },
        { type: "button", classes: ["chip", "ch-add-note"], text: "+ Note", attributes: { type: "button", title: "Private note on this cue (N)" }, events: { click: () => { void addQuickNote(); } }, target: "@hdr" },
        { type: "span", classes: "ch-clock", id: "chClock", target: "@hdr" },

        { type: "main", classes: "ch-body", varId: "body" },
        { type: "aside", classes: "ch-sidebar", target: "@body", varId: "sidebar" },
        { type: "div", classes: "ch-sidebar-head", text: "CUE LIST", target: "@sidebar" },
        { type: "div", classes: "ch-cue-list", id: "chCueList", target: "@sidebar" },

        { type: "div", classes: "ch-content", target: "@body", varId: "content" },
        { type: "div", classes: "ch-timers", varId: "timers", target: "@content" },
        { type: "div", classes: "timer", attributes: { "data-label": "Current Time", "data-source": "system-clock", "data-format": "HH-MM-SS" }, target: "@timers" },
        { type: "div", classes: "timer", attributes: { "data-label": "Show duration", "data-source": "show-duration", "data-format": "MM-SS" }, target: "@timers" },
        { type: "div", classes: "timer", attributes: { "data-label": "Current Item", "data-source": "current-item", "data-format": "MM-SS" }, target: "@timers" },
        { type: "div", id: "chPeekWrap", target: "@content" },
        { type: "div", id: "chCurrentWrap", target: "@content" },
        { type: "div", id: "chNextWrap", target: "@content" },

        { type: "div", classes: "ch-controls", id: "chControls", target: "@body", varId: "controls" },
        { type: "button", classes: ["ch-ctl", "ch-ctl-next"], text: "NEXT ▶", attributes: { type: "button", title: "Next cue (→ or space)" }, events: { click: () => step("next_cue") }, target: "@controls" },
        { type: "button", classes: ["ch-ctl", "ch-ctl-prev"], text: "◀ PREV", attributes: { type: "button", title: "Previous cue (←)" }, events: { click: () => step("previous_cue") }, target: "@controls" },
        { type: "button", classes: ["ch-ctl", "ch-ctl-release"], text: "Stop calling", attributes: { type: "button" }, events: { click: () => ws.emit("release_caller") }, target: "@controls" },

        { type: "div", classes: "ch-cue-strip", id: "chCueStrip" },
    ], app);
    applyCaller();

    refreshCueViews();
    void loadMyNotes();
    stopTimers = startTimers(app, () => ({ showData: session.showContent, sessionData: session.sessionData }));

    const clockEl = document.getElementById("chClock");
    const tickClock = () => { if (clockEl) clockEl.textContent = new Date().toLocaleTimeString("en-GB"); };
    tickClock();
    clockInterval = setInterval(tickClock, 1000);
}

// ── Fullscreen on double-click / double-tap ───────────────────────────────
function toggleFullscreen(): void {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
    } else {
        document.exitFullscreen().catch(() => {});
    }
}

// Desktop
document.addEventListener("dblclick", toggleFullscreen);

// Mobile — browsers don't reliably fire dblclick on touch
let lastTap = 0;
document.addEventListener("touchend", e => {
    const now = Date.now();
    if (now - lastTap < 300) {
        e.preventDefault();
        toggleFullscreen();
    }
    lastTap = now;
}, { passive: false });
