//! One session run by the desktop app: the shared transport (`sessionhost`) on two local ports,
//! one for the websocket and one for the crew and caller pages. All decisions are made by
//! `showlogic`; this only adds what is specific to this machine. No Tauri here, so it can be
//! tested with real sockets.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::{
    body::Body,
    extract::State,
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use protocol::session::PROTOCOL_VERSION;
use rusqlite::Connection;
use rust_embed::RustEmbed;
use serde::Serialize;
use sessionhost::{HostedSession, OriginPolicy, ShowSource};
use showlogic::{Effect, SessionLogic};
use tokio::net::TcpListener;

use super::ports::{bind_two, PortRange};
use crate::store;

pub use sessionhost::{now, OnChange};

pub type Db = Arc<Mutex<Connection>>;

/// The script of a show lives in this app's sqlite database.
struct LocalShows(Db);

impl ShowSource for LocalShows {
    fn show_data(&self, show_id: &str) -> Result<protocol::show::ShowDetails, String> {
        let conn = self.0.lock().map_err(|e| e.to_string())?;
        store::fetch_show_details(&conn, show_id)
    }
}

#[derive(Serialize, Clone)]
struct SessionInfoResponse {
    protocol: u32,
    session_id: String,
    show_name: String,
    ws_port: u16,
}

pub struct RunningSession {
    pub session_id: String,
    pub show_id: String,
    pub show_name: String,
    pub http_port: u16,
    pub ws_port: u16,
    host: Arc<HostedSession>,
}

impl RunningSession {
    /// Binds both ports (so success means the session is really reachable) and starts serving.
    pub async fn start(
        logic: SessionLogic,
        show_name: String,
        db: Db,
        range: PortRange,
        on_change: OnChange,
    ) -> Result<Arc<Self>, String> {
        let (http, websocket) = bind_two(range, &logic.snapshot().show_id).await?;
        let port = |listener: &TcpListener| listener.local_addr().map(|a| a.port()).map_err(|e| e.to_string());
        let origin: OriginPolicy = Arc::new(origin_allowed);
        let host = HostedSession::new(logic, Arc::new(LocalShows(db)), origin, on_change);
        let session = Arc::new(Self {
            session_id: host.session_id().to_owned(),
            show_id: host.show_id().to_owned(),
            show_name,
            http_port: port(&http)?,
            ws_port: port(&websocket)?,
            host,
        });
        tokio::spawn(serve_websockets(session.host.clone(), websocket));
        tokio::spawn(serve_pages(session.clone(), http));
        Ok(session)
    }

    /// Ends the session: every connection is closed and both ports are freed.
    pub fn stop(&self) {
        self.host.stop();
    }

    /// Reads something from the show logic.
    pub fn inspect<T>(&self, read: impl FnOnce(&SessionLogic) -> T) -> T {
        self.host.inspect(read)
    }

    /// Runs one step of the show logic and carries out what it asks for.
    pub fn act<T>(&self, step: impl FnOnce(&mut SessionLogic) -> (Vec<Effect>, T)) -> T {
        self.host.act(step)
    }

    pub fn apply(&self, step: impl FnOnce(&mut SessionLogic) -> Vec<Effect>) {
        self.host.apply(step)
    }
}

/// Browsers send an `Origin` with every websocket. Only pages served by this machine's session (the
/// same host name, whatever the port) or by the ShowFlow app itself may connect, so a random web
/// page someone has open on the venue network cannot drive the show. Non-browser clients send none.
fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    const APP_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    let Some(origin) = origin else { return true };
    // `tauri dev` serves the app's pages from Vite; release builds never trust that origin.
    let dev_app = cfg!(debug_assertions) && origin == "http://127.0.0.1:1420";
    APP_ORIGINS.contains(&origin) || dev_app || sessionhost::same_host(origin, host)
}

async fn serve_websockets(host: Arc<HostedSession>, listener: TcpListener) {
    let stopped = host.stopped();
    let app = Router::new().route("/", get(HostedSession::accept)).with_state(host);
    let served = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(stopped)
        .await;
    if let Err(error) = served {
        eprintln!("The session websocket stopped: {error}");
    }
}

#[derive(RustEmbed, Clone)]
#[folder = "../dist/session/"]
struct Asset;

async fn static_handler(uri: Uri) -> impl IntoResponse {
    let mut path = uri.path().trim_start_matches('/').to_string();
    if path.is_empty() {
        path = "client.html".to_string();
    }
    match Asset::get(&path) {
        Some(content) => {
            let mime = mime_guess::from_path(&path).first_or_octet_stream();
            Response::builder()
                .header(header::CONTENT_TYPE, mime.as_ref())
                .body(Body::from(content.data))
                .unwrap()
        }
        None => Response::builder().status(StatusCode::NOT_FOUND).body(Body::from("404 Not Found")).unwrap(),
    }
}

/// Where the websocket is. Public and secret-free, and readable cross-origin so the ShowFlow app
/// can ask a host it is about to join.
async fn session_info(State(info): State<SessionInfoResponse>) -> impl IntoResponse {
    ([(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"), (header::CACHE_CONTROL, "no-store")], Json(info))
}

async fn serve_pages(session: Arc<RunningSession>, listener: TcpListener) {
    let info = SessionInfoResponse {
        protocol: PROTOCOL_VERSION,
        session_id: session.session_id.clone(),
        show_name: session.show_name.clone(),
        ws_port: session.ws_port,
    };
    let app = Router::new().route("/session-info", get(session_info)).fallback(static_handler).with_state(info);
    let served = axum::serve(listener, app)
        .with_graceful_shutdown(session.host.stopped())
        .await;
    if let Err(error) = served {
        eprintln!("The session web server stopped: {error}");
    }
}

#[cfg(test)]
mod tests;
