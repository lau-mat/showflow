// Mirrors the live-session wire protocol in protocol/src/session.rs.
import type { ShowDetails } from "./show_types";

/** Bumped when a change would make an older page misbehave. */
export const PROTOCOL_VERSION = 3;

export type AccessMethod = "open" | "code" | "request" | "account" | "host";
/** What a host guards: getting in at all (seeing the show), and running it. */
export type AccessKind = "view" | "call";
export type AccessState = "granted" | "pending" | "denied" | "revoked" | "released";

/** Which ways through a gate the host enabled; `open` makes the others meaningless. */
export interface AccessPolicy {
    open: boolean;
    code: boolean;
    request: boolean;
    account: boolean;
}

/** Who may join and call one show's sessions, as the host set it up. */
export interface AccessSettings {
    caller: AccessPolicy;
    caller_code: string | null;
    view: AccessPolicy;
    view_code: string | null;
}

export type Claim =
    | { method: "open"; name: string }
    | { method: "code"; name: string; code: string }
    | { method: "request"; name: string }
    | { method: "account"; pass: string; proof: string }
    | { method: "resume"; token: string }
    | { method: "host"; token: string };

export interface CallerInfo {
    name: string;
    method: AccessMethod;
}

export interface SessionClient {
    client_id: string;
    client_name: string | null;
    client_role: string | null;
    is_caller: boolean;
}

export interface SessionState {
    session_id: string;
    show_id: string;
    is_active: boolean;
    current_cue: number | null;
    show_started_at: number | null;
    cue_started_at: number | null;
    /** Every move of the show to a cue, in order (absent from hosts that predate rehearsals). */
    run_log?: CueMark[];
    joined_users: SessionClient[];
}

/** The show moved to `cue` (1-based) at `at` (epoch seconds). */
export interface CueMark {
    cue: number;
    at: number;
}

/** The real show or a rehearsal; fixed when the session starts (mirrors SessionMode). */
export type SessionMode = "live" | "rehearsal";

export type HostKind = "desktop" | "cloud";

/** Mirrors SessionFeature. A feature this version does not know arrives as "unknown". */
export type SessionFeature = "discovery" | "account_access" | "offline_operation" | "ai" | "resync" | "unknown";

/** What the host of a session can do (mirrors SessionCapabilities). Not the same as the device's `Feature`. */
export interface SessionCapabilities {
    host: HostKind;
    features: SessionFeature[];
    /** Absent from hosts that predate rehearsals: those only run live shows. */
    mode?: SessionMode;
}

export function isRehearsal(capabilities: SessionCapabilities | null | undefined): boolean {
    return capabilities?.mode === "rehearsal";
}

/** False when the host lacks the feature, and while the host is not known yet. */
export function hasSessionFeature(capabilities: SessionCapabilities | null | undefined, feature: SessionFeature): boolean {
    return feature !== "unknown" && !!capabilities?.features?.includes(feature);
}

export interface Welcome {
    protocol: number;
    session_id: string;
    show_id: string;
    nonce: string;
    /** Who may become caller. */
    policy: AccessPolicy;
    /** Who may join. When open, this device is in already. */
    view_policy: AccessPolicy;
    capabilities: SessionCapabilities;
}

/** Messages the server sends, keyed by their `command` tag (ServerMessage). */
export interface ServerMessages {
    pong: object;
    session_ended: object;
    welcome: Welcome;
    policy: { policy: AccessPolicy; view_policy: AccessPolicy };
    /** Whether this device is in; the show follows `granted` by itself. */
    view_status: { state: AccessState; reason: string | null; resume_token: string | null };
    caller_status: { state: AccessState; reason: string | null; resume_token: string | null };
    callers: { list: CallerInfo[] };
    join_session: { client_id: string; client_name: string; client_role: string };
    get_show_data: { data: ShowDetails };
    get_session_data: { session: SessionState };
    cue_change: {
        current_cue: number;
        next_cue: number | null;
        show_started_at: number | null;
        cue_started_at: number | null;
        /** The caller who moved the show (null when only bringing this device up to date). */
        by: string | null;
    };
    error: { message: string };
}

/** Messages a client sends, keyed by their `command` tag (ClientMessage). */
export interface ClientMessages {
    join_session: { user_name: string; role_id: string | null };
    get_show_data: Record<string, never>;
    get_session_data: Record<string, never>;
    request_view: { claim: Claim };
    claim_caller: { claim: Claim };
    release_caller: Record<string, never>;
    /** `from_cue` is what this caller was looking at; a stale press is ignored by the server. */
    next_cue: { from_cue: number | null };
    previous_cue: { from_cue: number | null };
    jump_to_cue: { cue_number: number };
    catch_up: { from_cue: number | null; cue_number: number; elapsed: number };
    ping: undefined;
}
