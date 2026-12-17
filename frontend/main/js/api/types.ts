import type { AccessKind, AccessSettings, AccessMethod, HostKind, SessionCapabilities, SessionMode } from "/shared/js/session_types";
import type { Change, Op } from "/shared/js/sync_types";
import type {
    Note, ScenarioLine, ScenarioLineComment, Show, ShowDetails, ShowRole
} from "/shared/js/show_types";

/** Mirrors backend/src/auth.rs `UserView`. */
export interface AuthUser {
    id: string;
    username: string;
    email: string;
    email_verified: boolean;
}

/** Mirrors backend/src/auth.rs `TokenResponse`. */
export interface TokenResponse {
    access_token: string;
    token_type: string;
    expires_in: number;
    /** Absent in browsers: their refresh token is an HttpOnly cookie. */
    refresh_token?: string;
    refresh_expires_at: string;
    user: AuthUser;
}

/** Mirrors backend/src/auth.rs `DeviceView`. */
export interface Device {
    id: string;
    platform: "web" | "desktop" | "mobile";
    app_version: string | null;
    last_seen: string;
    current: boolean;
}

/** The server answered with an error status. */
export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
    /** The credentials or token were rejected (as opposed to the server being unavailable). */
    get isRejection(): boolean {
        return this.status >= 400 && this.status < 500;
    }
}

/** The server could not be reached at all. */
export class NetworkError extends Error {
    constructor(message = "Unable to reach the ShowFlow server.") {
        super(message);
        this.name = "NetworkError";
    }
}

/** Cloud identity. Always REST, on every platform. */
export interface AuthApi {
    register(username: string, email: string, password: string): Promise<TokenResponse>;
    login(email: string, password: string): Promise<TokenResponse>;
    /** `null` in browsers: the server reads the refresh cookie instead. */
    refresh(refreshToken: string | null): Promise<TokenResponse>;
    logout(refreshToken: string | null): Promise<void>;
    me(accessToken: string): Promise<{ user_id: string; user: AuthUser }>;
    /** Devices that still hold a login for this account. */
    listDevices(): Promise<Device[]>;
    revokeDevice(deviceId: string): Promise<void>;
    logoutAll(): Promise<void>;
}

export interface NewScenarioLine {
    showId: string;
    /** The line to insert behind; null puts it at the start of the script. */
    after: string | null;
    lineName: string;
    lineNote: string;
    duration: number;
    absoluteTime: number | null;
}

/** The details of a show that can be changed; only the ones present are sent. */
export interface ShowEdit {
    name?: string;
    /** Start time, epoch seconds. */
    time?: number;
}

/** The fields of a cue that can be changed after it exists; only the ones present are sent. */
export interface LineEdit {
    name?: string;
    note?: string;
    duration?: number;
    absoluteTime?: number | null;
}

/** Show content. Tauri IPC (local sqlite) in the apps, REST on the web. */
export interface DataApi {
    /**
     * Called when something other than this page changed show data (another device or person).
     * `showId` is null when the list of shows changed. Returns the unsubscribe function.
     */
    subscribe(listener: (change: { showId: string | null; rev?: number }) => void): () => void;
    getShows(): Promise<Show[]>;
    newShow(name: string, time: number): Promise<Show>;
    editShow(showId: string, changes: ShowEdit): Promise<void>;
    deleteShow(id: string): Promise<void>;
    getShowDetails(showId: string): Promise<ShowDetails>;
    addRole(showId: string, roleName: string): Promise<ShowRole>;
    addLine(line: NewScenarioLine): Promise<ScenarioLine>;
    editLine(showId: string, lineId: string, changes: LineEdit): Promise<void>;
    deleteLine(showId: string, lineId: string): Promise<void>;
    addComment(showId: string, lineId: string, roleId: string | null, comment: string): Promise<ScenarioLineComment>;
    editComment(showId: string, commentId: string, roleId: string | null, comment: string): Promise<void>;
    /** The signed-in user's own notes on a show: private, whatever their role in it. */
    getNotes(showId: string): Promise<Note[]>;
    addNote(showId: string, lineId: string, comment: string): Promise<Note>;
    editNote(showId: string, noteId: string, comment: string): Promise<void>;
    deleteNote(showId: string, noteId: string): Promise<void>;
}

/** A running session on this computer (app/src/session/commands.rs). */
export interface SessionInfo {
    session_id: string;
    show_id: string;
    show_name: string;
    /** The one address everyone joins with. */
    url: string;
}

/** What the host's session panel shows (showlogic::HostView). */
export interface HostView {
    settings: AccessSettings;
    /** Code entry is paused after many wrong tries (per gate). */
    view_paused_seconds: number | null;
    call_paused_seconds: number | null;
    current_cue: number | null;
    people: { client_id: string; name: string | null; role_id: string | null; admitted: boolean; is_caller: boolean; is_host: boolean }[];
    callers: { grant_id: string; name: string; method: AccessMethod; online: boolean }[];
    requests: { client_id: string; name: string; kind: AccessKind }[];
}

export interface SessionStatus extends SessionInfo {
    view: HostView;
    /** This computer has what it needs to check account passes for the show. */
    account_ready: boolean;
    /** Other apps on the network can find this session without typing its address. */
    discoverable: boolean;
    /** What the host of this session can do. Controls follow it, whatever the device could do. */
    capabilities: SessionCapabilities;
}

/** A session running on another computer on the network. */
export interface FoundSession {
    host: string;
    port: number;
    session_id: string;
    show_name: string;
    /** False when that host runs a ShowFlow version this one cannot talk to. */
    compatible: boolean;
}

export interface DiscoveryApi {
    /** Searches the local network; takes about a second. */
    find(): Promise<FoundSession[]>;
}

/** Hosting live sessions (show logic). Only exists where `sessionHost` is available. */
export interface HostApi {
    /** Where the sessions run: on this computer, or in the cloud. */
    readonly kind: HostKind;
    /**
     * Starts at once, with the show's settings. `mode` is the real show (the default) or a
     * rehearsal: free, and it runs out of time. It cannot be changed once the session runs.
     */
    startSession(showId: string, mode?: SessionMode): Promise<SessionInfo>;
    listSessions(): Promise<SessionInfo[]>;
    status(sessionId: string): Promise<SessionStatus>;
    stopSession(sessionId: string): Promise<void>;
    /** A typed code, or (with `null`) a generated hexadecimal one of `length` characters. */
    setCode(sessionId: string, kind: AccessKind, code: string | null, length?: number): Promise<void>;
    answerRequest(sessionId: string, clientId: string, kind: AccessKind, approve: boolean): Promise<void>;
    /** Puts a device out of a protected session. */
    removeDevice(sessionId: string, clientId: string): Promise<void>;
    revokeCaller(sessionId: string, grantId: string): Promise<void>;
    /** The show view (watching, not calling) for a session of this host. */
    openSessionWindow(sessionId: string): Promise<void>;
    openCallerWindow(sessionId: string): Promise<void>;
    /** The join code as an svg, or an empty string where the host offers none. */
    qr(sessionId: string): Promise<string>;
    /** Who may join and call a show: what was saved, or the defaults. */
    settings(showId: string): Promise<AccessSettings>;
    /** Saves them; a running session of the show follows at once. */
    saveSettings(showId: string, settings: AccessSettings): Promise<void>;
    onSessionUpdated(callback: (sessionId: string) => void): Promise<() => void>;
}

/** The local side of syncing (apps only): the outbox and the cursors in the app database. */
export interface SyncApi {
    state(): Promise<SyncState>;
    pending(limit: number): Promise<PendingOp[]>;
    ack(showId: string, opIds: string[]): Promise<void>;
    applyChanges(showId: string, changes: Change[], rev: number, role: string | null): Promise<void>;
    forgetShow(showId: string): Promise<void>;
    adoptAccount(userId: string): Promise<number>;
}

/** A show's people by account id: members may join by account, callers may also call. */
export interface ShowAccess {
    members: string[];
    callers: string[];
}

/** The app database's side of account-based access to sessions. */
export interface CallerStoreApi {
    /** This device's public key and the passes the signed-in account holds. */
    state(): Promise<{ device_key: string; passes: { show_id: string; expires_at: number }[] }>;
    savePass(showId: string, pass: string, expiresAt: number): Promise<void>;
    /** What a host needs to check passes offline: the cloud's key, and who belongs to each show. */
    saveTrust(publicKey: string, lists: Record<string, ShowAccess>): Promise<void>;
}

export interface SyncShowState {
    show_id: string;
    server_rev: number;
    /** False for a show created here that the cloud has not seen yet. */
    synced: boolean;
    role: string;
}

export interface SyncState {
    account: string | null;
    shows: SyncShowState[];
    pending_total: number;
}

export interface PendingOp {
    show_id: string;
    op: Op;
}

/** Sharing a show (always the cloud, on every platform). Mirrors backend/src/sharing.rs. */
export interface Member {
    user_id: string;
    username: string;
    role: string;
    /** May become show caller in a live session with their account (the owner always). */
    can_call: boolean;
    is_me: boolean;
}

export interface InviteInfo {
    id: string;
    role: string;
    /** Set when only that account may accept. */
    email: string | null;
    expires_at: string;
    max_uses: number;
    used_count: number;
}

export interface Invited {
    /** An existing account that was added straight away. */
    added: { user_id: string; username: string } | null;
    invite: InviteInfo | null;
    /** The secret half of the invite link; shown once. */
    token: string | null;
}

export interface InvitePreview {
    show_id: string;
    show_name: string;
    role: string;
    invited_by: string | null;
    already_member: boolean;
}

export interface NewInvite {
    role: "editor" | "commenter" | "viewer";
    email?: string;
    maxUses?: number;
    expiresInDays?: number;
}

export interface ShareApi {
    members(showId: string): Promise<Member[]>;
    setRole(showId: string, userId: string, role: string): Promise<void>;
    setCaller(showId: string, userId: string, canCall: boolean): Promise<void>;
    removeMember(showId: string, userId: string): Promise<void>;
    invites(showId: string): Promise<InviteInfo[]>;
    createInvite(showId: string, invite: NewInvite): Promise<Invited>;
    revokeInvite(showId: string, inviteId: string): Promise<void>;
    previewInvite(token: string): Promise<InvitePreview>;
    acceptInvite(token: string): Promise<{ show_id: string; role: string }>;
}
