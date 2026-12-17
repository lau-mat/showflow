// Hosting a session in the cloud (backend/src/hosted_session.rs) through the same `HostApi` the
// app uses for sessions on its own computer, so the settings dialog and the panel serve both.
// What the cloud cannot do shows in `capabilities`, not in separate code paths: no QR here, no
// "only this computer", no discovery.
import type { AccessKind, AccessSettings, SessionCapabilities } from "/shared/js/session_types";
import { parseSse } from "../sync/live";
import type { RestClient } from "./rest";
import { ApiError, type HostApi, type HostView, type SessionInfo, type SessionStatus } from "./types";

/** What the backend says about a running session. */
interface CloudSession {
    session_id: string;
    show_id: string;
    show_name: string;
    capabilities: SessionCapabilities;
}

/** Anyone on the internet can find a link, so the cloud starts out asking for an account. */
export const CLOUD_DEFAULT_SETTINGS: AccessSettings = {
    caller: { open: false, code: false, request: false, account: true },
    caller_code: null,
    view: { open: false, code: false, request: false, account: true },
    view_code: null
};

const SAFETY_POLL_MS = 30_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export interface CloudHostOptions {
    /** Origin of the web app, for the links people join with. Empty when unknown (an app without VITE_PUBLIC_URL). */
    publicUrl: string;
    open?: (url: string) => void;
}

/** `length` random hexadecimal characters; `random` fills the bytes (the platform's by default). */
export function randomHex(length: number, random: (bytes: Uint8Array<ArrayBuffer>) => void = bytes => { crypto.getRandomValues(bytes); }): string {
    const bytes = new Uint8Array(new ArrayBuffer(Math.ceil(length / 2)));
    random(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("").slice(0, length);
}

export function createCloudHostApi(client: RestClient, options: CloudHostOptions): HostApi {
    const call = <T>(path: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", body?: unknown) =>
        client.request<T>(path, { method, body, authorized: true });
    /** Settings of shows without a running session: kept here until one starts. */
    const remembered = new Map<string, AccessSettings>();

    const urlOf = (id: string) => (options.publicUrl ? `${options.publicUrl}/session/client.html?cloud=${id}` : "");
    const infoOf = (session: CloudSession): SessionInfo => ({
        session_id: session.session_id, show_id: session.show_id, show_name: session.show_name, url: urlOf(session.session_id)
    });
    const running = async (showId: string): Promise<CloudSession | null> => {
        try {
            return await call<CloudSession>(`shows/${showId}/session`);
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
        }
    };

    const openPage = (page: string, sessionId: string): void => {
        if (!options.publicUrl) throw new Error("This build does not know the web address of ShowFlow (VITE_PUBLIC_URL).");
        (options.open ?? (url => { window.open(url, "_blank", "noopener"); }))(`${options.publicUrl}/session/${page}?cloud=${sessionId}`);
    };

    return {
        kind: "cloud",
        async startSession(showId, mode) {
            const settings = remembered.get(showId) ?? CLOUD_DEFAULT_SETTINGS;
            return infoOf(await call<CloudSession>(`shows/${showId}/session`, "POST", mode ? { settings, mode } : { settings }));
        },
        async listSessions() {
            return (await call<CloudSession[]>("sessions")).map(infoOf);
        },
        async status(sessionId): Promise<SessionStatus> {
            const [session, view] = await Promise.all([call<CloudSession>(`sessions/${sessionId}`), call<HostView>(`sessions/${sessionId}/host`)]);
            return { ...infoOf(session), view, account_ready: true, discoverable: false, capabilities: session.capabilities };
        },
        async stopSession(sessionId) {
            await call(`sessions/${sessionId}`, "DELETE");
        },
        async setCode(sessionId, kind: AccessKind, code, length) {
            const { settings } = await call<HostView>(`sessions/${sessionId}/host`);
            const next = code ?? randomHex(length ?? 8);
            await call(`sessions/${sessionId}/access`, "PUT", { ...settings, [kind === "view" ? "view_code" : "caller_code"]: next });
        },
        async answerRequest(sessionId, clientId, kind, approve) {
            await call(`sessions/${sessionId}/requests`, "POST", { client_id: clientId, kind, approve });
        },
        async removeDevice(sessionId, clientId) {
            await call(`sessions/${sessionId}/devices/${encodeURIComponent(clientId)}`, "DELETE");
        },
        async revokeCaller(sessionId, grantId) {
            await call(`sessions/${sessionId}/grants/${encodeURIComponent(grantId)}`, "DELETE");
        },
        async openSessionWindow(sessionId) {
            openPage("client.html", sessionId);
        },
        async openCallerWindow(sessionId) {
            openPage("session.html", sessionId);
        },
        async qr() {
            return "";
        },
        async settings(showId) {
            const session = await running(showId);
            if (session) return (await call<HostView>(`sessions/${session.session_id}/host`)).settings;
            return remembered.get(showId) ?? CLOUD_DEFAULT_SETTINGS;
        },
        async saveSettings(showId, settings) {
            remembered.set(showId, settings);
            const session = await running(showId);
            if (session) await call(`sessions/${session.session_id}/access`, "PUT", settings);
        },
        async onSessionUpdated(callback) {
            // The backend pushes a hint whenever one of the user's sessions changes (someone joined,
            // a request came in, the cue moved, it ended). A slow poll covers a stream that is down.
            const abort = new AbortController();
            let known = new Set<string>();
            const poll = async (): Promise<void> => {
                try {
                    const now = new Set((await call<CloudSession[]>("sessions")).map(session => session.session_id));
                    for (const id of new Set([...known, ...now])) callback(id);
                    known = now;
                } catch {
                    // Offline or signed out: try again next time.
                }
            };
            const listen = async (): Promise<void> => {
                let pause = RECONNECT_MIN_MS;
                while (!abort.signal.aborted) {
                    try {
                        const response = await client.stream("sessions/events", abort.signal);
                        pause = RECONNECT_MIN_MS;
                        for await (const message of parseSse(response.body!)) {
                            if (message.event === "session") {
                                const { session_id } = JSON.parse(message.data) as { session_id: string };
                                known.add(session_id);
                                callback(session_id);
                            } else if (message.event === "ready" || message.event === "resync") {
                                await poll();
                            }
                        }
                    } catch {
                        // Dropped or refused: reconnect below.
                    }
                    if (abort.signal.aborted) return;
                    await new Promise(resolve => setTimeout(resolve, pause));
                    pause = Math.min(pause * 2, RECONNECT_MAX_MS);
                }
            };
            void listen();
            const timer = setInterval(() => { void poll(); }, SAFETY_POLL_MS);
            return () => { abort.abort(); clearInterval(timer); };
        }
    };
}
