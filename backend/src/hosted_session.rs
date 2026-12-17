//! Sessions run by the cloud. The same engine (`showlogic`) and the same websocket transport
//! (`sessionhost`) as the desktop app, with what is specific to the cloud plugged in:
//!
//! - the script comes from Postgres, copied into memory and refreshed when the show changes (the
//!   transport asks for it while the engine is locked, so it must not wait on the database);
//! - accounts are checked directly: a claim carries the user's access token and membership comes
//!   from `show_members`, kept current through the sync hub (no device pass is needed online);
//! - the host is whoever manages the session over this REST api, not a window with a secret;
//! - capabilities are `SessionCapabilities::cloud()`: no AI, no discovery, no offline use.
//!
//! Sessions live in this instance's memory (see `Registry`); `hosted_session` only records them.
//! One instance runs them all for now: a restart ends them.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use axum::{
    extract::{ws::WebSocketUpgrade, ConnectInfo, Path, State},
    http::{header, HeaderMap, HeaderName, HeaderValue},
    response::{sse::{Event, KeepAlive, Sse}, IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use protocol::session::{AccessKind, AccessPolicy, AccessSettings, SessionCapabilities, SessionMode, REHEARSAL_MAX_SECONDS};
use protocol::show::{MemberRole, ShowDetails};
use serde::{Deserialize, Serialize};
use sessionhost::{same_host, HostedSession, OnChange, OriginPolicy, ShowSource};
use showlogic::{code, HostView, PassContext, PassVerifier, SessionLogic, VerifiedUser};
use sqlx::{PgPool, Row};
use tokio::sync::{broadcast, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::api_error::ApiError;
use crate::auth::{AppState, AuthConfig, AuthenticatedSession, AuthenticatedUser};
use crate::sync_stream::SyncEvent;

/// Sessions one instance runs at most; `SESSION_MAX_RUNNING` overrides.
const DEFAULT_MAX_RUNNING: usize = 200;
/// Sessions one account may have running at once.
const MAX_PER_ACCOUNT: usize = 5;
/// Devices one address may keep connected at once (a whole venue can sit behind one address, so
/// this is generous); `SESSION_MAX_CONNECTIONS_PER_IP` overrides.
const DEFAULT_MAX_PER_IP: usize = 200;
/// Devices one session takes.
const MAX_PER_SESSION: usize = 1000;
/// A session nobody is connected to for this long is ended; `SESSION_IDLE_HOURS` overrides.
const DEFAULT_IDLE: Duration = Duration::from_secs(4 * 3600);

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/shows/:id/session", get(show_session).post(start))
        .route("/sessions", get(list_sessions))
        .route("/sessions/events", get(session_events))
        .route("/sessions/:id", get(session_info).delete(end))
        .route("/sessions/:id/host", get(host_view))
        .route("/sessions/:id/access", axum::routing::put(set_access))
        .route("/sessions/:id/requests", post(answer_request))
        .route("/sessions/:id/grants/:grant", delete(revoke_grant))
        .route("/sessions/:id/devices/:client", delete(remove_device))
        .route("/sessions/:id/ws", get(websocket))
}

// ---------------------------------------------------------------------------------------------
// Who belongs to the show
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
struct Member {
    name: String,
    can_call: bool,
}

/// Everyone with access to the show, as of the last refresh.
#[derive(Default, Clone)]
struct Members(HashMap<String, Member>);

impl Members {
    fn allows(&self, user_id: &str, kind: AccessKind) -> bool {
        self.0.get(user_id).is_some_and(|m| kind == AccessKind::View || m.can_call)
    }

    async fn load(pool: &PgPool, show_id: Uuid) -> Result<Self, sqlx::Error> {
        let rows = sqlx::query(
            "SELECT m.user_id, u.user_name, (m.role = 'owner' OR m.can_call) AS can_call
             FROM show_members m JOIN users u ON u.user_id = m.user_id AND u.user_active IS TRUE
             WHERE m.show_id = $1",
        )
        .bind(show_id)
        .fetch_all(pool)
        .await?;
        Ok(Self(
            rows.into_iter()
                .map(|row| (row.get::<Uuid, _>("user_id").to_string(), Member { name: row.get("user_name"), can_call: row.get("can_call") }))
                .collect(),
        ))
    }
}

/// Accounts are proven by the access token the client sends as the claim's `pass` (`proof` is
/// unused: a token over TLS needs no device key). Calling needs the owner or a marked caller.
struct CloudVerifier {
    auth: Arc<AuthConfig>,
    members: Arc<Mutex<Members>>,
}

impl PassVerifier for CloudVerifier {
    fn verify(&self, pass: &str, _proof: &str, context: &PassContext<'_>) -> Result<VerifiedUser, String> {
        let (user, _) = self.auth.verify_access_token(pass).ok_or("Sign in again")?;
        let user = user.to_string();
        let members = self.members.lock().unwrap();
        let member = members.0.get(&user).ok_or("You are not a member of this show")?;
        if !members.allows(&user, context.kind) {
            return Err("You may not call this show".into());
        }
        Ok(VerifiedUser { user_id: user, name: member.name.clone() })
    }
}

/// The script, kept in memory.
struct CachedShow(Arc<Mutex<ShowDetails>>);

impl ShowSource for CachedShow {
    fn show_data(&self, _show_id: &str) -> Result<ShowDetails, String> {
        Ok(self.0.lock().unwrap().clone())
    }
}

/// What the cloud starts with when the host gives no settings. Unlike a venue network, anyone on
/// the internet can find the link, so both gates want an account.
pub(crate) fn default_settings() -> AccessSettings {
    let account = AccessPolicy { account: true, ..Default::default() };
    AccessSettings { caller: account, caller_code: None, view: account, view_code: None }
}

// ---------------------------------------------------------------------------------------------
// The running sessions of this instance
// ---------------------------------------------------------------------------------------------

struct Running {
    session: Arc<HostedSession>,
    mode: SessionMode,
    show_id: Uuid,
    show_name: String,
    started_by: Uuid,
    started_at: chrono::DateTime<chrono::Utc>,
    /// Keeps the show and its members current until the session ends.
    follower: JoinHandle<()>,
    last_connected: Instant,
}

pub(crate) struct Registry {
    running: AsyncMutex<HashMap<Uuid, Running>>,
    max_running: usize,
    idle: Duration,
    /// Seconds a rehearsal may run after the show started; `SESSION_REHEARSAL_MAX_HOURS` overrides.
    rehearsal_limit: f64,
    /// Connected devices per address.
    connections: Arc<Mutex<HashMap<IpAddr, usize>>>,
    max_per_ip: usize,
    /// "Something changed in this session of this show" for the host panels' push stream.
    changes: broadcast::Sender<(Uuid, Uuid)>,
}

/// Counts one device as connected for as long as it lives.
struct ConnectionSlot {
    connections: Arc<Mutex<HashMap<IpAddr, usize>>>,
    ip: IpAddr,
}

impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        let mut connections = self.connections.lock().unwrap();
        if let Some(count) = connections.get_mut(&self.ip) {
            *count -= 1;
            if *count == 0 {
                connections.remove(&self.ip);
            }
        }
    }
}

impl Registry {
    pub(crate) fn new() -> Self {
        let number = |name: &str| std::env::var(name).ok().and_then(|v| v.parse::<u64>().ok());
        Self {
            running: AsyncMutex::new(HashMap::new()),
            max_running: number("SESSION_MAX_RUNNING").map_or(DEFAULT_MAX_RUNNING, |n| n as usize),
            idle: number("SESSION_IDLE_HOURS").map_or(DEFAULT_IDLE, |h| Duration::from_secs(h * 3600)),
            rehearsal_limit: number("SESSION_REHEARSAL_MAX_HOURS").map_or(REHEARSAL_MAX_SECONDS, |h| (h * 3600) as f64),
            connections: Arc::default(),
            max_per_ip: number("SESSION_MAX_CONNECTIONS_PER_IP").map_or(DEFAULT_MAX_PER_IP, |n| n as usize),
            changes: broadcast::channel(256).0,
        }
    }

    /// A slot for a device at `ip`, or None when that address has too many.
    fn take_slot(&self, ip: IpAddr) -> Option<ConnectionSlot> {
        let mut connections = self.connections.lock().unwrap();
        let count = connections.entry(ip).or_insert(0);
        if *count >= self.max_per_ip {
            return None;
        }
        *count += 1;
        Some(ConnectionSlot { connections: self.connections.clone(), ip })
    }
}

/// What is kept of a running session, to bring it back after a restart.
#[derive(Serialize, Deserialize, PartialEq)]
struct Saved {
    settings: AccessSettings,
    current_cue: Option<i64>,
    show_started_at: Option<f64>,
    cue_started_at: Option<f64>,
}

#[derive(Serialize)]
pub(crate) struct SessionInfo {
    session_id: Uuid,
    show_id: Uuid,
    show_name: String,
    capabilities: SessionCapabilities,
    started_at: chrono::DateTime<chrono::Utc>,
}

impl SessionInfo {
    fn of(id: Uuid, running: &Running) -> Self {
        Self { session_id: id, show_id: running.show_id, show_name: running.show_name.clone(), capabilities: SessionCapabilities::cloud().with_mode(running.mode), started_at: running.started_at }
    }
}

/// May this user run the show's sessions? The owner and members marked as callers.
async fn may_manage(pool: &PgPool, show_id: Uuid, user_id: Uuid) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT (m.role = 'owner' OR m.can_call) AS can_call FROM show_members m
         JOIN shows s ON s.show_id = m.show_id AND s.deleted_at IS NULL
         WHERE m.show_id = $1 AND m.user_id = $2",
    )
    .bind(show_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or(ApiError::NotFound)?;
    if row.get::<bool, _>("can_call") { Ok(()) } else { Err(ApiError::Forbidden("Only the owner and show callers can run a session")) }
}

fn origin_policy(allowed: Vec<String>) -> OriginPolicy {
    Arc::new(move |origin, host| match origin {
        None => true,
        Some(origin) => allowed.iter().any(|a| a == origin) || same_host(origin, host),
    })
}

impl Registry {
    async fn start(&self, state: &AppState, user_id: Uuid, show_id: Uuid, settings: AccessSettings, mode: SessionMode) -> Result<SessionInfo, ApiError> {
        may_manage(&state.pool, show_id, user_id).await?;
        if mode == SessionMode::Live {
            ensure_live_allowed(&state.pool, user_id, show_id).await?;
        }
        let mut running = self.running.lock().await;
        if running.values().any(|r| r.show_id == show_id) {
            return Err(ApiError::Conflict("This show already has a running session"));
        }
        if running.len() >= self.max_running {
            return Err(ApiError::Conflict("The cloud is running as many sessions as it can; try again later"));
        }
        if running.values().filter(|r| r.started_by == user_id).count() >= MAX_PER_ACCOUNT {
            return Err(ApiError::Conflict("You are running as many cloud sessions as one account may"));
        }
        let session_id = Uuid::new_v4();
        let inserted = sqlx::query("INSERT INTO hosted_session (session_id, show_id, started_by, mode) VALUES ($1, $2, $3, $4)")
            .bind(session_id)
            .bind(show_id)
            .bind(user_id)
            .bind(mode_name(mode))
            .execute(&state.pool)
            .await;
        match inserted {
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                // Another instance has one: sessions are not shared between instances.
                return Err(ApiError::Conflict("This show already has a running session"));
            }
            other => {
                other?;
            }
        }
        match self.launch(state, &mut running, session_id, user_id, show_id, settings, mode, None).await {
            Ok(info) => Ok(info),
            Err(error) => {
                self.record_end(&state.pool, session_id).await;
                Err(error)
            }
        }
    }

    /// Builds the engine and puts it in `running`. Used for new sessions and for ones brought
    /// back after a restart (`saved` puts the show where it was).
    #[allow(clippy::too_many_arguments)]
    async fn launch(
        &self,
        state: &AppState,
        running: &mut HashMap<Uuid, Running>,
        session_id: Uuid,
        user_id: Uuid,
        show_id: Uuid,
        settings: AccessSettings,
        mode: SessionMode,
        saved: Option<&Saved>,
    ) -> Result<SessionInfo, ApiError> {
        let mut details = crate::shows::load_snapshot(&state.pool, show_id, user_id).await?;
        // Whoever joins is not the one who started it: do not hand out the starter's editing rights.
        details.show.role = MemberRole::Viewer;
        let show_name = details.show.name.clone();
        let members = Arc::new(Mutex::new(Members::load(&state.pool, show_id).await?));
        let script = Arc::new(Mutex::new(details));

        let mut logic = SessionLogic::new(session_id.to_string(), show_id.to_string(), code::random_hex(64), settings)
            .map_err(|e| ApiError::BadRequest(e.to_string()))?;
        logic.set_capabilities(SessionCapabilities::cloud().with_mode(mode));
        logic.set_rehearsal_limit(self.rehearsal_limit);
        logic.set_verifier(Arc::new(CloudVerifier { auth: state.auth.clone(), members: members.clone() }));
        if let Some(saved) = saved {
            logic.restore_cue(saved.current_cue, saved.show_started_at, saved.cue_started_at);
        }

        // Whenever the session changes: tell the host panels, and keep what a restart needs.
        let this: Arc<OnceLock<Weak<HostedSession>>> = Arc::default();
        let last_saved = Arc::new(Mutex::new(String::new()));
        let on_change: OnChange = {
            let (this, pool, changes) = (this.clone(), state.pool.clone(), self.changes.clone());
            Arc::new(move |_| {
                let _ = changes.send((session_id, show_id));
                let Some(session) = this.get().and_then(Weak::upgrade) else { return };
                let kept = session.inspect(|logic| {
                    let snapshot = logic.snapshot();
                    Saved { settings: logic.settings(), current_cue: snapshot.current_cue, show_started_at: snapshot.show_started_at, cue_started_at: snapshot.cue_started_at }
                });
                let Ok(json) = serde_json::to_string(&kept) else { return };
                {
                    let mut last = last_saved.lock().unwrap();
                    if *last == json {
                        return;
                    }
                    *last = json.clone();
                }
                let pool = pool.clone();
                tokio::spawn(async move {
                    if let Err(error) = sqlx::query("UPDATE hosted_session SET state = $2::jsonb WHERE session_id = $1 AND ended_at IS NULL")
                        .bind(session_id)
                        .bind(json)
                        .execute(&pool)
                        .await
                    {
                        eprintln!("Could not save session {session_id}: {error}");
                    }
                });
            })
        };
        let origins = crate::cors::parse_origins(std::env::var("AUTH_ALLOWED_ORIGINS").ok().as_deref());
        let saved_now = on_change.clone();
        let session = HostedSession::new(logic, Arc::new(CachedShow(script.clone())), origin_policy((*origins).clone()), on_change);
        let _ = this.set(Arc::downgrade(&session));
        let follower = tokio::spawn(follow(state.clone(), session.clone(), show_id, user_id, script, members));
        let entry = Running { session: session.clone(), mode, show_id, show_name, started_by: user_id, started_at: chrono::Utc::now(), follower, last_connected: Instant::now() };
        let info = SessionInfo::of(session_id, &entry);
        running.insert(session_id, entry);
        // Saved at once, so that even a session nobody touched comes back with its settings.
        saved_now("");
        Ok(info)
    }

    /// The session, if this user may manage it. Anyone else gets "not found".
    async fn managed(&self, pool: &PgPool, user_id: Uuid, session_id: Uuid) -> Result<Arc<HostedSession>, ApiError> {
        let (session, show_id) = {
            let running = self.running.lock().await;
            let entry = running.get(&session_id).ok_or(ApiError::NotFound)?;
            (entry.session.clone(), entry.show_id)
        };
        may_manage(pool, show_id, user_id).await?;
        Ok(session)
    }

    async fn end(&self, pool: &PgPool, session_id: Uuid) {
        if let Some(entry) = self.running.lock().await.remove(&session_id) {
            entry.session.stop();
            entry.follower.abort();
            let _ = self.changes.send((session_id, entry.show_id));
        }
        self.record_end(pool, session_id).await;
    }

    async fn record_end(&self, pool: &PgPool, session_id: Uuid) {
        if let Err(error) = sqlx::query("UPDATE hosted_session SET ended_at = CURRENT_TIMESTAMP WHERE session_id = $1 AND ended_at IS NULL")
            .bind(session_id)
            .execute(pool)
            .await
        {
            eprintln!("Could not record the end of session {session_id}: {error}");
        }
    }

    /// Ends sessions nobody has been connected to for a long time. Called once a minute.
    pub(crate) async fn reap(&self, pool: &PgPool) {
        let doomed: Vec<Uuid> = {
            let mut running = self.running.lock().await;
            let now = Instant::now();
            running
                .iter_mut()
                .filter_map(|(id, entry)| {
                    if entry.session.connection_count() > 0 {
                        entry.last_connected = now;
                    }
                    (now.duration_since(entry.last_connected) > self.idle).then_some(*id)
                })
                .collect()
        };
        for id in doomed {
            self.end(pool, id).await;
        }
    }
}

/// Keeps one session's copy of the script and of who belongs to the show up to date. Members
/// who lose access are put out of the session at once.
async fn follow(
    state: AppState,
    session: Arc<HostedSession>,
    show_id: Uuid,
    started_by: Uuid,
    script: Arc<Mutex<ShowDetails>>,
    members: Arc<Mutex<Members>>,
) {
    let mut events = state.hub.subscribe();
    loop {
        let refresh_script = match events.recv().await {
            Ok(SyncEvent::Show { show_id: changed, .. }) => changed == show_id,
            Ok(SyncEvent::Access { .. }) => false,
            // Missed events: refresh everything.
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => true,
            Err(_) => return,
        };
        if refresh_script {
            // The starter may have lost access meanwhile; then the old copy simply stays.
            if let Ok(mut details) = crate::shows::load_snapshot(&state.pool, show_id, started_by).await {
                details.show.role = MemberRole::Viewer;
                *script.lock().unwrap() = details;
            }
        }
        if let Ok(fresh) = Members::load(&state.pool, show_id).await {
            *members.lock().unwrap() = fresh.clone();
            session.apply(|logic| logic.retain_accounts(|user, kind| fresh.allows(user, kind)));
        }
    }
}

/// Brings back the sessions an earlier run of this backend left behind: same id (so links keep
/// working), same access settings, the show where it was. Devices connect again and claim access
/// again (resume tokens are not kept). One whose starter may no longer run it is ended instead.
pub(crate) async fn resume_orphans(state: &AppState) -> Result<(), sqlx::Error> {
    let rows = sqlx::query("SELECT session_id, show_id, started_by, state, mode FROM hosted_session WHERE ended_at IS NULL").fetch_all(&state.pool).await?;
    let mut running = state.sessions.running.lock().await;
    for row in rows {
        let (session_id, show_id): (Uuid, Uuid) = (row.get("session_id"), row.get("show_id"));
        let started_by: Option<Uuid> = row.get("started_by");
        let saved: Option<Saved> = row.get::<Option<serde_json::Value>, _>("state").and_then(|v| serde_json::from_value(v).ok());
        let resumed = match started_by {
            Some(user) if may_manage(&state.pool, show_id, user).await.is_ok() => {
                let settings = saved.as_ref().map_or_else(default_settings, |s| s.settings.clone());
                let mode = if row.get::<String, _>("mode") == "rehearsal" { SessionMode::Rehearsal } else { SessionMode::Live };
                state.sessions.launch(state, &mut running, session_id, user, show_id, settings, mode, saved.as_ref()).await.is_ok()
            }
            _ => false,
        };
        if resumed {
            println!("Resumed session {session_id}");
        } else {
            state.sessions.record_end(&state.pool, session_id).await;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------------------------

async fn show_session(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(show_id): Path<Uuid>,
) -> Result<Json<SessionInfo>, ApiError> {
    let member: Option<i32> = sqlx::query_scalar("SELECT 1 FROM show_members WHERE show_id = $1 AND user_id = $2")
        .bind(show_id)
        .bind(me)
        .fetch_optional(&state.pool)
        .await?;
    member.ok_or(ApiError::NotFound)?;
    let running = state.sessions.running.lock().await;
    let (id, entry) = running.iter().find(|(_, r)| r.show_id == show_id).ok_or(ApiError::NotFound)?;
    Ok(Json(SessionInfo::of(*id, entry)))
}

/// The running sessions of every show the user belongs to.
async fn list_sessions(State(state): State<AppState>, AuthenticatedUser(me): AuthenticatedUser) -> Result<Json<Vec<SessionInfo>>, ApiError> {
    let shows: Vec<Uuid> = sqlx::query_scalar("SELECT show_id FROM show_members WHERE user_id = $1").bind(me).fetch_all(&state.pool).await?;
    let running = state.sessions.running.lock().await;
    let mut found: Vec<SessionInfo> = running.iter().filter(|(_, r)| shows.contains(&r.show_id)).map(|(id, r)| SessionInfo::of(*id, r)).collect();
    found.sort_by_key(|info| info.started_at);
    Ok(Json(found))
}

/// One session, for members of its show (a stranger gets "not found").
async fn session_info(State(state): State<AppState>, AuthenticatedUser(me): AuthenticatedUser, Path(id): Path<Uuid>) -> Result<Json<SessionInfo>, ApiError> {
    let running = state.sessions.running.lock().await;
    let entry = running.get(&id).ok_or(ApiError::NotFound)?;
    let member: Option<i32> = sqlx::query_scalar("SELECT 1 FROM show_members WHERE show_id = $1 AND user_id = $2")
        .bind(entry.show_id)
        .bind(me)
        .fetch_optional(&state.pool)
        .await?;
    member.ok_or(ApiError::NotFound)?;
    Ok(Json(SessionInfo::of(id, entry)))
}

#[derive(Deserialize, Default)]
struct StartRequest {
    settings: Option<AccessSettings>,
    /// Live unless the starter asks for a rehearsal.
    #[serde(default)]
    mode: SessionMode,
}

fn mode_name(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Live => "live",
        SessionMode::Rehearsal => "rehearsal",
    }
}

/// The one place that decides whether a *live* session may start; rehearsals never ask. Nothing
/// is charged for yet, so every live session is allowed. When payments exist they attach here (and
/// in the desktop app's `start_session`, which has its own copy of this question: local live
/// sessions are not free either).
async fn ensure_live_allowed(_pool: &PgPool, _user_id: Uuid, _show_id: Uuid) -> Result<(), ApiError> {
    Ok(())
}

async fn start(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(show_id): Path<Uuid>,
    request: Option<Json<StartRequest>>,
) -> Result<(axum::http::StatusCode, Json<SessionInfo>), ApiError> {
    let request = request.map(|Json(r)| r).unwrap_or_default();
    let settings = request.settings.unwrap_or_else(default_settings);
    let info = state.sessions.start(&state, me, show_id, settings, request.mode).await?;
    Ok((axum::http::StatusCode::CREATED, Json(info)))
}

async fn end(State(state): State<AppState>, AuthenticatedUser(me): AuthenticatedUser, Path(id): Path<Uuid>) -> Result<axum::http::StatusCode, ApiError> {
    state.sessions.managed(&state.pool, me, id).await?;
    state.sessions.end(&state.pool, id).await;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// Everything the host panel shows, codes included: only for those who may manage the session.
async fn host_view(State(state): State<AppState>, AuthenticatedUser(me): AuthenticatedUser, Path(id): Path<Uuid>) -> Result<Json<HostView>, ApiError> {
    let session = state.sessions.managed(&state.pool, me, id).await?;
    Ok(Json(session.inspect(|logic| logic.host_view(sessionhost::now()))))
}

async fn set_access(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(id): Path<Uuid>,
    Json(settings): Json<AccessSettings>,
) -> Result<Json<HostView>, ApiError> {
    let session = state.sessions.managed(&state.pool, me, id).await?;
    session.act(|logic| match logic.apply_settings(settings) {
        Ok(effects) => (effects, Ok(())),
        Err(error) => (Vec::new(), Err(ApiError::BadRequest(error.to_string()))),
    })?;
    Ok(Json(session.inspect(|logic| logic.host_view(sessionhost::now()))))
}

#[derive(Deserialize)]
struct Answer {
    client_id: String,
    kind: AccessKind,
    approve: bool,
}

async fn answer_request(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(id): Path<Uuid>,
    Json(answer): Json<Answer>,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = state.sessions.managed(&state.pool, me, id).await?;
    session.apply(|logic| logic.answer_request(&answer.client_id, answer.kind, answer.approve));
    Ok(axum::http::StatusCode::NO_CONTENT)
}

async fn revoke_grant(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((id, grant)): Path<(Uuid, String)>,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = state.sessions.managed(&state.pool, me, id).await?;
    session.apply(|logic| logic.revoke(&grant));
    Ok(axum::http::StatusCode::NO_CONTENT)
}

async fn remove_device(
    State(state): State<AppState>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((id, client)): Path<(Uuid, String)>,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = state.sessions.managed(&state.pool, me, id).await?;
    session.apply(|logic| logic.remove_device(&client));
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// Tells a host panel when one of its sessions changed (someone joined, a request came in, the
/// cue moved, the session ended). Only a hint, like the sync stream: the panel then reads the
/// host view. Ends with the access token, so the client reconnects with a fresh one.
async fn session_events(State(state): State<AppState>, session: AuthenticatedSession) -> Result<impl IntoResponse, ApiError> {
    // Subscribe first, then read the shows: a change in between is seen either way.
    let receiver = state.sessions.changes.subscribe();
    let shows: HashSet<Uuid> = sqlx::query_scalar("SELECT show_id FROM show_members WHERE user_id = $1")
        .bind(session.user_id)
        .fetch_all(&state.pool)
        .await?
        .into_iter()
        .collect();
    let deadline = tokio::time::Instant::now() + crate::sync_stream::lifetime(session.expires_at, chrono::Utc::now().timestamp());
    let events = futures_util::stream::unfold((receiver, shows, deadline, false), |(mut receiver, shows, deadline, ready)| async move {
        if !ready {
            return Some((Ok::<_, Infallible>(Event::default().event("ready").data("{}")), (receiver, shows, deadline, true)));
        }
        loop {
            let received = tokio::select! {
                received = receiver.recv() => received,
                _ = tokio::time::sleep_until(deadline) => return None,
            };
            let event = match received {
                Ok((session_id, show_id)) if shows.contains(&show_id) => Event::default().event("session").data(serde_json::json!({ "session_id": session_id }).to_string()),
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => Event::default().event("resync").data("{}"),
                Err(broadcast::error::RecvError::Closed) => return None,
            };
            return Some((Ok(event), (receiver, shows, deadline, true)));
        }
    });
    let sse = Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)).text("ping"));
    let headers = [
        (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        (HeaderName::from_static("x-accel-buffering"), HeaderValue::from_static("no")),
    ];
    Ok((headers, sse))
}

/// The device's real address when a proxy in front sets `X-Real-IP` (nginx does; the backend is
/// not reachable around it). Only used to slow down code guessing.
fn device_address(headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    headers.get("x-real-ip").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or_else(|| peer.ip())
}

async fn websocket(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let session = state.sessions.running.lock().await.get(&id).map(|r| r.session.clone()).ok_or(ApiError::NotFound)?;
    if session.connection_count() >= MAX_PER_SESSION {
        return Err(ApiError::TooMany("This session is full"));
    }
    let address = device_address(&headers, peer);
    let slot = state.sessions.take_slot(address).ok_or(ApiError::TooMany("Too many devices connected from this address"))?;
    Ok(session.accept_from(address, &headers, upgrade, slot))
}

#[cfg(test)]
mod tests;
