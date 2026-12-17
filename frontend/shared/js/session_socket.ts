import { hasSessionFeature, PROTOCOL_VERSION, type ClientMessages, type ServerMessages } from "./session_types";

type Handler<K extends keyof ServerMessages> = (message: ServerMessages[K] & { command: K }) => void;

/** Every command a server may send; a page ignores the ones it has no use for. */
const SERVER_COMMANDS = new Set<string>([
    "welcome", "policy", "view_status", "caller_status", "callers", "join_session", "get_show_data", "get_session_data", "cue_change", "error", "pong", "session_ended"
]);

/** How often the line is checked, and how long an answer may take before it counts as lost. */
const PING_EVERY_MS = 2500;
const ANSWER_WITHIN_MS = 6000;
const RETRY_MS = 1500;

export interface SessionAddress {
    host: string;
    wsPort: number;
    /** The whole websocket address, for sessions that are not on a venue port (the cloud's). */
    url?: string;
}

/** Set by the app in the host computer's own caller window. */
export interface HostContext {
    sessionId: string;
    host: string;
    ws: number;
    isHost: boolean;
}

declare global {
    interface Window {
        __SHOWFLOW_SESSION__?: HostContext;
    }
}

/** The host runs a different protocol version: one side needs updating. */
export class ProtocolMismatch extends Error {
    constructor() {
        super("This ShowFlow session uses a different version. Update ShowFlow on this device and on the host.");
        this.name = "ProtocolMismatch";
    }
}

const SESSION_ID = /^[0-9a-f-]{36}$/i;

/** A session run by the cloud sits behind the page's own origin (`/api/sessions/<id>/ws`), over TLS when the page is. */
export function cloudAddress(sessionId: string, location: Partial<Pick<Location, "protocol" | "host" | "hostname">>): SessionAddress {
    if (!SESSION_ID.test(sessionId)) throw new Error("This is not a ShowFlow session link.");
    const scheme = location.protocol === "http:" ? "ws" : "wss";
    const host = location.host ?? location.hostname ?? "";
    return { host, wsPort: 0, url: `${scheme}://${host}/api/sessions/${sessionId}/ws` };
}

/**
 * Whether the session can be reached again: rejects when the host is down or a cloud session is
 * gone (the websocket route answers a plain request with 404 then, and with an "upgrade
 * required" otherwise). Venue sessions answer `/session-info` instead, which resolving the
 * address already asked.
 */
export async function probeSession(address: SessionAddress, request: typeof fetch = (input, init) => fetch(input, init)): Promise<void> {
    if (!address.url) return;
    const response = await request(address.url.replace(/^ws/, "http"), { cache: "no-store" });
    if (response.status === 404) throw new SessionGone();
}

/** There is nothing to reconnect to. */
export class SessionGone extends Error {
    constructor() {
        super("This session has ended.");
        this.name = "SessionGone";
    }
}

export interface ConnectionHandlers {
    /** Where the session is now; rejects while it cannot be reached, with `SessionGone` if it is over. */
    probe: () => Promise<SessionAddress>;
    /** The connection dropped. Trying again starts by itself. */
    lost: () => void;
    /** Back: the host's `welcome` follows right after. */
    restored: () => void;
    /** The session is over. Nothing more arrives. */
    ended: () => void;
}

/**
 * Where the session's websocket is. In order: what the host app injected; an explicit `?ws=`
 * (used for `npm run dev:session`); `?cloud=<session id>` for a session run by the cloud; otherwise the session's web server says so
 * (`/session-info`, on the page's own server, or on `?host=&port=` when the ShowFlow app opens
 * its bundled pages for a session running somewhere else).
 */
export async function resolveSessionAddress(
    location: Pick<Location, "hostname" | "search"> & Partial<Pick<Location, "protocol" | "host">> = window.location,
    injected: HostContext | undefined = window.__SHOWFLOW_SESSION__,
    request: typeof fetch = (input, init) => fetch(input, init)
): Promise<SessionAddress> {
    if (injected) return { host: injected.host, wsPort: injected.ws };
    const params = new URLSearchParams(location.search);
    const cloud = params.get("cloud");
    if (cloud) return cloudAddress(cloud, location);
    const remoteHost = params.get("host");
    const explicit = Number(params.get("ws"));
    if (explicit > 0) return { host: remoteHost ?? location.hostname, wsPort: explicit };
    const base = remoteHost ? `http://${remoteHost}:${Number(params.get("port"))}` : "";
    const response = await request(`${base}/session-info`, { cache: "no-store" });
    if (!response.ok) throw new Error("This address has no running ShowFlow session.");
    const info = await response.json() as { protocol: number; ws_port: number };
    if (info.protocol !== PROTOCOL_VERSION) throw new ProtocolMismatch();
    return { host: remoteHost ?? location.hostname, wsPort: info.ws_port };
}

/**
 * Typed websocket wrapper shared by the caller view and the crew client. It outlives its
 * connection: after a drop it connects again, and the handlers registered with `on` stay.
 */
export class SessionSocket {
    socket!: WebSocket;
    private readonly routes: { [K in keyof ServerMessages]?: Handler<K> } = {};
    private handlers: ConnectionHandlers | null = null;
    private sessionId: string | null = null;
    private down = false;
    private over = false;
    private pingedAt: number | null = null;
    private heartbeat: ReturnType<typeof setInterval> | null = null;
    private connecting: ReturnType<typeof setTimeout> | null = null;

    constructor(address: SessionAddress) {
        this.connect(address);
    }

    static async open(): Promise<SessionSocket> {
        return new SessionSocket(await resolveSessionAddress());
    }

    private connect(address: SessionAddress): void {
        const socket = new WebSocket(address.url ?? `ws://${address.host}:${address.wsPort}`);
        this.socket = socket;
        socket.onmessage = event => { if (socket === this.socket) this.receive(JSON.parse(event.data)); };
        socket.onclose = () => { if (socket === this.socket) this.drop(); };
    }

    private receive(data: { command: keyof ServerMessages }): void {
        if (this.over) return;
        this.pingedAt = null;
        if (data.command === "session_ended") return this.end();
        if (data.command === "welcome") {
            const welcome = data as unknown as ServerMessages["welcome"];
            // A new session on the same address: the one this page is showing is over.
            if (this.sessionId && welcome.session_id !== this.sessionId) return this.end();
            this.sessionId = welcome.session_id;
            this.stopTimers();
            if (hasSessionFeature(welcome.capabilities, "resync")) {
                this.heartbeat = setInterval(() => this.beat(), PING_EVERY_MS);
            }
            if (this.down) {
                this.down = false;
                this.handlers?.restored();
            }
        }
        const handler = this.routes[data.command] as ((message: unknown) => void) | undefined;
        if (handler) handler(data);
        else if (!SERVER_COMMANDS.has(data.command)) throw new Error(`Received unknown command: ${data.command}`);
    }

    /** A network that silently went away never closes the socket: ask, and expect an answer. */
    beat(now: number = Date.now()): void {
        if (this.pingedAt == null) {
            this.pingedAt = now;
            this.emit("ping");
        } else if (now - this.pingedAt >= ANSWER_WITHIN_MS) {
            this.drop();
        }
    }

    private stopTimers(): void {
        if (this.heartbeat != null) clearInterval(this.heartbeat);
        if (this.connecting != null) clearTimeout(this.connecting);
        this.heartbeat = this.connecting = null;
        this.pingedAt = null;
    }

    private close(): void {
        this.stopTimers();
        this.socket.onmessage = this.socket.onclose = null;
        this.socket.close?.();
    }

    private drop(): void {
        if (this.over) return;
        this.close();
        const first = !this.down;
        this.down = true;
        if (!this.handlers) return;
        if (first) this.handlers.lost();
        setTimeout(() => { void this.retry(); }, RETRY_MS);
    }

    private async retry(): Promise<void> {
        if (this.over || !this.handlers) return;
        try {
            this.connect(await this.handlers.probe());
            // A connection that never says anything is no connection.
            this.connecting = setTimeout(() => this.drop(), ANSWER_WITHIN_MS);
        } catch (error) {
            if (error instanceof SessionGone) this.end();
            else setTimeout(() => { void this.retry(); }, RETRY_MS * 2);
        }
    }

    private end(): void {
        if (this.over) return;
        this.over = true;
        this.close();
        this.handlers?.ended();
    }

    on<K extends keyof ServerMessages>(command: K, handler: Handler<K>): void {
        (this.routes as Record<string, unknown>)[command] = handler;
    }

    watch(handlers: ConnectionHandlers): void {
        this.handlers = handlers;
    }

    /** Dropped silently while there is no connection. */
    emit<K extends keyof ClientMessages>(command: K, data?: ClientMessages[K]): void {
        if (this.down || this.over || (this.socket.readyState ?? 1) !== 1) return;
        this.socket.send(JSON.stringify({ ...data, command }));
    }
}
