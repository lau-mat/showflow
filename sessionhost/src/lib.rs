//! One running session as seen from the network: devices connect over a websocket, every message
//! goes through `showlogic::SessionLogic`, and the `Effect`s it returns are carried out here.
//! All decisions stay in `showlogic`; this only moves messages.
//!
//! Where hosts differ they plug in: `ShowSource` (where the script lives), the origin policy
//! (which pages may connect) and the `showlogic::PassVerifier` set on the logic.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use protocol::session::{ClientMessage, ServerMessage};
use protocol::show::ShowDetails;
use showlogic::{Effect, SessionLogic};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

/// Larger than any message a client has reason to send.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// Seconds since the unix epoch; the clock the show logic runs on.
pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Where a host keeps the script. Called while the session's logic is locked, so that what a
/// device receives stays in the order things happened: answer from memory or a local database,
/// never wait on the network here.
pub trait ShowSource: Send + Sync {
    fn show_data(&self, show_id: &str) -> Result<ShowDetails, String>;
}

/// Called whenever something the host's own panel shows has changed.
pub type OnChange = Arc<dyn Fn(&str) + Send + Sync>;

/// Decides whether a browser page may open the websocket, from the request's `Origin` and `Host`
/// headers (`Origin` is absent for clients that are not browsers).
pub type OriginPolicy = Arc<dyn Fn(Option<&str>, Option<&str>) -> bool + Send + Sync>;

/// True if the origin is a page served from the same host name as the one addressed (whatever the
/// port). The usual building block of an `OriginPolicy`.
pub fn same_host(origin: &str, host: Option<&str>) -> bool {
    fn host_name(authority: &str) -> &str {
        if let Some(rest) = authority.strip_prefix('[') {
            return rest.split(']').next().unwrap_or(rest);
        }
        authority.split(':').next().unwrap_or(authority)
    }
    match (origin.split_once("://"), host) {
        (Some((_, authority)), Some(host)) => host_name(authority).eq_ignore_ascii_case(host_name(host)),
        _ => false,
    }
}

type Clients = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Message>>>>;

pub struct HostedSession {
    session_id: String,
    show_id: String,
    logic: Mutex<SessionLogic>,
    clients: Clients,
    source: Arc<dyn ShowSource>,
    on_change: OnChange,
    origin: OriginPolicy,
    shutdown: broadcast::Sender<()>,
}

impl HostedSession {
    pub fn new(logic: SessionLogic, source: Arc<dyn ShowSource>, origin: OriginPolicy, on_change: OnChange) -> Arc<Self> {
        let (shutdown, _) = broadcast::channel(1);
        Arc::new(Self {
            session_id: logic.session_id().to_owned(),
            show_id: logic.show_id().to_owned(),
            logic: Mutex::new(logic),
            clients: Clients::default(),
            source,
            on_change,
            origin,
            shutdown,
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn show_id(&self) -> &str {
        &self.show_id
    }

    /// Resolves when the session is stopped; lets the host's listeners shut down with it.
    pub fn stopped(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut receiver = self.shutdown.subscribe();
        async move {
            let _ = receiver.recv().await;
        }
    }

    /// Ends the session: every connection is closed.
    pub fn stop(&self) {
        {
            // Said before the connections close, so devices do not take this for a lost network.
            let mut clients = self.clients.lock().unwrap();
            if let Ok(text) = serde_json::to_string(&ServerMessage::SessionEnded) {
                for sender in clients.values() {
                    let _ = sender.send(Message::Text(text.clone()));
                }
            }
            clients.clear();
        }
        let _ = self.shutdown.send(());
    }

    /// Devices connected right now.
    pub fn connection_count(&self) -> usize {
        self.clients.lock().unwrap().len()
    }

    /// Reads something from the show logic.
    pub fn inspect<T>(&self, read: impl FnOnce(&SessionLogic) -> T) -> T {
        read(&self.logic.lock().unwrap())
    }

    /// Runs one step of the show logic and carries out what it asks for. The lock is held while
    /// messages are queued, so everyone receives them in the order things happened.
    pub fn act<T>(&self, step: impl FnOnce(&mut SessionLogic) -> (Vec<Effect>, T)) -> T {
        let (changed, result) = {
            let mut logic = self.logic.lock().unwrap();
            let (effects, result) = step(&mut logic);
            let mut changed = false;
            for effect in effects {
                changed |= self.carry_out(&logic, effect);
            }
            (changed, result)
        };
        // Outside the lock: the listener may well come back and ask about the session.
        if changed {
            (self.on_change)(&self.session_id);
        }
        result
    }

    pub fn apply(&self, step: impl FnOnce(&mut SessionLogic) -> Vec<Effect>) {
        self.act(|logic| (step(logic), ()));
    }

    fn send(&self, to: &str, message: &ServerMessage) {
        if let (Some(sender), Ok(text)) = (self.clients.lock().unwrap().get(to), serde_json::to_string(message)) {
            let _ = sender.send(Message::Text(text));
        }
    }

    /// Returns true if the host panel should refresh.
    fn carry_out(&self, logic: &SessionLogic, effect: Effect) -> bool {
        match effect {
            Effect::Send(to, message) => self.send(&to, &message),
            Effect::Broadcast(message) => {
                if let Ok(text) = serde_json::to_string(&message) {
                    // Only to devices that are in: a protected session tells the others nothing.
                    for (id, sender) in self.clients.lock().unwrap().iter() {
                        if logic.is_admitted(id) {
                            let _ = sender.send(Message::Text(text.clone()));
                        }
                    }
                }
            }
            Effect::SendShowData(to) => match self.source.show_data(&self.show_id) {
                Ok(data) => self.send(&to, &ServerMessage::GetShowData { data }),
                Err(error) => self.send(&to, &ServerMessage::Error { message: format!("Failed to fetch show details: {error}") }),
            },
            // Dropping the sender lets the connection flush what is queued, then close.
            Effect::Close(id) => {
                self.clients.lock().unwrap().remove(&id);
            }
            Effect::HostChanged => return true,
        }
        false
    }

    /// Serves the websocket of this session. Mount with
    /// `Router::new().route(path, get(accept)).with_state(session)` and serve it with
    /// `into_make_service_with_connect_info::<SocketAddr>()` (the peer address slows down code guessing).
    pub async fn accept(
        State(session): State<Arc<HostedSession>>,
        ConnectInfo(peer): ConnectInfo<SocketAddr>,
        headers: HeaderMap,
        upgrade: WebSocketUpgrade,
    ) -> Response {
        session.accept_from(peer.ip(), &headers, upgrade, ())
    }

    /// Like `accept`, for a host that knows the real address of the device (behind a proxy).
    /// `keep` lives as long as the connection does (a host counts connections with it: drop is
    /// the moment the device is gone).
    pub fn accept_from(self: Arc<Self>, peer: IpAddr, headers: &HeaderMap, upgrade: WebSocketUpgrade, keep: impl Send + 'static) -> Response {
        let session = self;
        let header = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
        if !(session.origin)(header(header::ORIGIN), header(header::HOST)) {
            return (StatusCode::FORBIDDEN, "This page may not connect to the session").into_response();
        }
        upgrade
            .max_message_size(MAX_MESSAGE_BYTES)
            .max_frame_size(MAX_MESSAGE_BYTES)
            .on_upgrade(move |socket| async move {
                let _keep = keep;
                session.run_connection(socket, peer).await
            })
    }

    async fn run_connection(self: Arc<Self>, socket: WebSocket, peer: IpAddr) {
        let mut shutdown = self.shutdown.subscribe();
        let id = Uuid::new_v4().to_string();
        let (sender, mut outgoing) = mpsc::unbounded_channel::<Message>();
        self.clients.lock().unwrap().insert(id.clone(), sender);
        self.apply(|logic| logic.connect(&id, &peer.to_string()));

        let (mut write, mut read) = socket.split();
        loop {
            tokio::select! {
                queued = outgoing.recv() => match queued {
                    Some(message) => if write.send(message).await.is_err() { break },
                    None => break,
                },
                received = read.next() => match received {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str::<ClientMessage>(&text) {
                        Ok(ClientMessage::Ping) => self.send(&id, &ServerMessage::Pong),
                        Ok(message) => self.apply(|logic| logic.handle(&id, message, now())),
                        Err(error) => self.send(&id, &ServerMessage::Error { message: format!("Invalid client message received: {error}") }),
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                },
                _ = shutdown.recv() => break,
            }
        }
        // What was queued last (that the session ended) still goes out.
        while let Ok(message) = outgoing.try_recv() {
            if write.send(message).await.is_err() {
                break;
            }
        }
        let _ = write.close().await;
        self.clients.lock().unwrap().remove(&id);
        self.apply(|logic| logic.disconnect(&id));
    }
}
