import { PROTOCOL_VERSION, type ClientMessages, type ServerMessages } from "./session_types";

type Handler<K extends keyof ServerMessages> = (message: ServerMessages[K] & { command: K }) => void;

/** Every command a server may send; a page ignores the ones it has no use for. */
const SERVER_COMMANDS = new Set<string>([
    "welcome", "policy", "view_status", "caller_status", "callers", "join_session", "get_show_data", "get_session_data", "cue_change", "error"
]);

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
    if (response.status === 404) throw new Error("This session has ended.");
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

/** Typed websocket wrapper shared by the caller view and the crew client. */
export class SessionSocket {
    readonly socket: WebSocket;
    private readonly routes: { [K in keyof ServerMessages]?: Handler<K> } = {};
    private closeListener: (() => void) | null = null;

    constructor(address: SessionAddress) {
        this.socket = new WebSocket(address.url ?? `ws://${address.host}:${address.wsPort}`);

        this.socket.onmessage = event => {
            const data = JSON.parse(event.data) as { command: keyof ServerMessages };
            const handler = this.routes[data.command] as ((message: unknown) => void) | undefined;
            if (handler) handler(data);
            else if (!SERVER_COMMANDS.has(data.command)) throw new Error(`Received unknown command: ${data.command}`);
        };
        this.socket.onclose = () => this.closeListener?.();
    }

    static async open(): Promise<SessionSocket> {
        return new SessionSocket(await resolveSessionAddress());
    }

    on<K extends keyof ServerMessages>(command: K, handler: Handler<K>): void {
        (this.routes as Record<string, unknown>)[command] = handler;
    }

    onClose(listener: () => void): void {
        this.closeListener = listener;
    }

    emit<K extends keyof ClientMessages>(command: K, data?: ClientMessages[K]): void {
        this.socket.send(JSON.stringify({ ...data, command }));
    }
}
