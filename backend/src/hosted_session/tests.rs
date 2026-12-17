use super::*;
use crate::auth::{self, AuthConfig};
use axum::{
    body::{to_bytes, Body},
    http::{header, Request, StatusCode},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use tower::ServiceExt;

fn config() -> AuthConfig {
    AuthConfig::new("test-only-signing-key-with-at-least-32-bytes").unwrap()
}

fn app(pool: PgPool) -> Router {
    Router::new()
        .merge(auth::routes())
        .merge(crate::shows::routes())
        .merge(crate::sharing::routes())
        .merge(routes())
        .with_state(auth::state(pool, config()))
}

async fn call(app: &Router, method: &str, path: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path).header(header::AUTHORIZATION, format!("Bearer {token}"));
    let body = match body {
        Some(body) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = app.clone().oneshot(request.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn user(app: &Router, name: &str) -> (Uuid, String) {
    let request = Request::post("/auth/register").header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"username": name, "email": format!("{name}@example.com"), "password": "correct horse battery staple"}).to_string())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    (body["user"]["id"].as_str().unwrap().parse().unwrap(), body["access_token"].as_str().unwrap().to_owned())
}

/// A show owned by `owner`, with `member` invited by email as a viewer (who joins by accepting).
async fn show_with_viewer(app: &Router, owner: &str, member_name: &str, member_token: &str) -> Uuid {
    let id = Uuid::new_v4();
    let op = json!({"op_id": Uuid::new_v4(), "entity": "show", "id": id, "kind": "set", "fields": {"name": "Gala", "time": 1}});
    assert_eq!(call(app, "POST", &format!("/shows/{id}/ops"), owner, Some(json!({"ops": [op]}))).await.0, StatusCode::OK);
    let line = json!({"op_id": Uuid::new_v4(), "entity": "line", "id": Uuid::new_v4(), "kind": "set",
        "place": {"after": null}, "fields": {"name": "Doors", "note": "", "duration": 60}});
    assert_eq!(call(app, "POST", &format!("/shows/{id}/ops"), owner, Some(json!({"ops": [line]}))).await.0, StatusCode::OK);
    let invite = json!({"role": "viewer", "email": format!("{member_name}@example.com")});
    let (status, created) = call(app, "POST", &format!("/shows/{id}/invites"), owner, Some(invite)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    // An existing account is added at once (no link).
    assert_eq!(created["token"], Value::Null, "{created}");
    let _ = member_token;
    id
}

struct Socket(tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>);

impl Socket {
    async fn open(port: u16, session: Uuid, origin: Option<&str>) -> Result<Self, String> {
        let mut request = format!("ws://127.0.0.1:{port}/sessions/{session}/ws").into_client_request().unwrap();
        if let Some(origin) = origin {
            request.headers_mut().insert("Origin", origin.parse().unwrap());
        }
        tokio_tungstenite::connect_async(request).await.map(|(socket, _)| Self(socket)).map_err(|e| e.to_string())
    }

    async fn send(&mut self, message: Value) {
        self.0.send(Message::Text(message.to_string())).await.unwrap();
    }

    async fn expect(&mut self, command: &str) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            match tokio::time::timeout_at(deadline, self.0.next()).await {
                Ok(Some(Ok(Message::Text(text)))) => {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    if value["command"] == command {
                        return value;
                    }
                }
                other => panic!("no {command} message: {other:?}"),
            }
        }
    }
}

async fn serve(app: Router) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
    });
    port
}

fn account(token: &str) -> Value {
    json!({"method": "account", "pass": token, "proof": ""})
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn only_the_owner_and_show_callers_run_sessions_and_a_show_has_one(pool: PgPool) {
    let app = app(pool.clone());
    let (_, ann) = user(&app, "ann").await;
    let (bob_id, bob) = user(&app, "bob").await;
    let (_, eve) = user(&app, "eve").await;
    let show = show_with_viewer(&app, &ann, "bob", &bob).await;
    let path = format!("/shows/{show}/session");

    assert_eq!(call(&app, "POST", &path, &bob, None).await.0, StatusCode::FORBIDDEN, "a viewer cannot run it");
    assert_eq!(call(&app, "POST", &path, &eve, None).await.0, StatusCode::NOT_FOUND, "a stranger learns nothing");
    assert_eq!(call(&app, "GET", &path, &bob, None).await.0, StatusCode::NOT_FOUND, "nothing runs yet");

    let (status, info) = call(&app, "POST", &path, &ann, None).await;
    assert_eq!(status, StatusCode::CREATED, "{info}");
    assert_eq!(info["capabilities"]["host"], "cloud");
    assert!(!info["capabilities"]["features"].as_array().unwrap().iter().any(|f| f == "ai"));
    assert_eq!(call(&app, "POST", &path, &ann, None).await.0, StatusCode::CONFLICT);
    let (status, seen) = call(&app, "GET", &path, &bob, None).await;
    assert_eq!((status, &seen["session_id"]), (StatusCode::OK, &info["session_id"]), "members can find it");
    assert_eq!(call(&app, "GET", &path, &eve, None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(seen["show_name"], "Gala");
    let id = info["session_id"].as_str().unwrap();
    assert_eq!(call(&app, "GET", &format!("/sessions/{id}"), &bob, None).await.1["show_id"], show.to_string());
    assert_eq!(call(&app, "GET", &format!("/sessions/{id}"), &eve, None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(call(&app, "GET", "/sessions", &bob, None).await.1.as_array().map(Vec::len), Some(1));
    assert_eq!(call(&app, "GET", "/sessions", &eve, None).await.1.as_array().map(Vec::len), Some(0));

    // A member the owner marked as caller may manage it too.
    let session = info["session_id"].as_str().unwrap();
    assert_eq!(call(&app, "GET", &format!("/sessions/{session}/host"), &bob, None).await.0, StatusCode::FORBIDDEN);
    let mark = call(&app, "PATCH", &format!("/shows/{show}/members/{bob_id}"), &ann, Some(json!({"can_call": true}))).await;
    assert!(mark.0.is_success(), "{mark:?}");
    let (status, view) = call(&app, "GET", &format!("/sessions/{session}/host"), &bob, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(view["settings"]["view"]["account"], true, "the cloud asks for an account by default");
    assert_eq!(call(&app, "GET", &format!("/sessions/{session}/host"), &eve, None).await.0, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn devices_get_in_with_their_account_and_the_ending_closes_the_door(pool: PgPool) {
    let app = app(pool.clone());
    let (_, ann) = user(&app, "ann").await;
    let (_, bob) = user(&app, "bob").await;
    let (_, eve) = user(&app, "eve").await;
    let show = show_with_viewer(&app, &ann, "bob", &bob).await;
    let (_, info) = call(&app, "POST", &format!("/shows/{show}/session"), &ann, None).await;
    let session: Uuid = info["session_id"].as_str().unwrap().parse().unwrap();
    let port = serve(app.clone()).await;

    // Same-origin pages and plain clients may connect; another site may not.
    assert!(Socket::open(port, session, Some("http://evil.example")).await.is_err());
    assert!(Socket::open(port, Uuid::new_v4(), None).await.is_err(), "unknown session");

    // A member gets in and receives the script (with the viewer role, not the owner's).
    let mut bob_socket = Socket::open(port, session, Some(&format!("http://127.0.0.1:{port}"))).await.unwrap();
    let welcome = bob_socket.expect("welcome").await;
    assert_eq!(welcome["capabilities"]["host"], "cloud");
    assert_eq!(welcome["view_policy"]["account"], true);
    bob_socket.send(json!({"command": "request_view", "claim": account(&bob)})).await;
    assert_eq!(bob_socket.expect("view_status").await["state"], "granted");
    let data = bob_socket.expect("get_show_data").await;
    assert_eq!((data["data"]["show"]["name"].as_str(), data["data"]["lines"].as_array().map(Vec::len)), (Some("Gala"), Some(1)));
    assert_eq!(data["data"]["show"]["role"], "viewer");

    // Watching is for members; calling for the owner and marked callers.
    bob_socket.send(json!({"command": "claim_caller", "claim": account(&bob)})).await;
    assert_eq!(bob_socket.expect("caller_status").await["state"], "denied");
    let mut ann_socket = Socket::open(port, session, None).await.unwrap();
    ann_socket.expect("welcome").await;
    ann_socket.send(json!({"command": "request_view", "claim": account(&ann)})).await;
    ann_socket.expect("view_status").await;
    ann_socket.send(json!({"command": "claim_caller", "claim": account(&ann)})).await;
    assert_eq!(ann_socket.expect("caller_status").await["state"], "granted");
    let mut eve_socket = Socket::open(port, session, None).await.unwrap();
    eve_socket.expect("welcome").await;
    eve_socket.send(json!({"command": "request_view", "claim": account(&eve)})).await;
    assert_eq!(eve_socket.expect("view_status").await["state"], "denied");
    eve_socket.send(json!({"command": "request_view", "claim": account("not-a-token")})).await;
    assert_eq!(eve_socket.expect("view_status").await["state"], "denied");

    // Only a manager ends it; afterwards nobody can connect and it is recorded.
    assert_eq!(call(&app, "DELETE", &format!("/sessions/{session}"), &bob, None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(call(&app, "DELETE", &format!("/sessions/{session}"), &ann, None).await.0, StatusCode::NO_CONTENT);
    assert!(Socket::open(port, session, None).await.is_err());
    let ended: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT ended_at FROM hosted_session WHERE session_id = $1").bind(session).fetch_one(&pool).await.unwrap();
    assert!(ended.is_some());
    // The show can run a new one.
    assert_eq!(call(&app, "POST", &format!("/shows/{show}/session"), &ann, None).await.0, StatusCode::CREATED);
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn a_member_who_is_removed_is_put_out_of_the_running_session(pool: PgPool) {
    // The state is built here so the test can say what the Postgres listener would announce.
    let state = auth::state(pool.clone(), config());
    let app = Router::new().merge(auth::routes()).merge(crate::shows::routes()).merge(crate::sharing::routes()).merge(routes()).with_state(state.clone());
    let (_, ann) = user(&app, "ann").await;
    let (bob_id, bob) = user(&app, "bob").await;
    let show = show_with_viewer(&app, &ann, "bob", &bob).await;
    let (_, info) = call(&app, "POST", &format!("/shows/{show}/session"), &ann, None).await;
    let session: Uuid = info["session_id"].as_str().unwrap().parse().unwrap();
    let port = serve(app.clone()).await;
    let mut socket = Socket::open(port, session, None).await.unwrap();
    socket.expect("welcome").await;
    socket.send(json!({"command": "request_view", "claim": account(&bob)})).await;
    assert_eq!(socket.expect("view_status").await["state"], "granted");

    let removed = call(&app, "DELETE", &format!("/shows/{show}/members/{bob_id}"), &ann, None).await;
    assert!(removed.0.is_success(), "{removed:?}");
    state.hub.publish(SyncEvent::Access { user_id: Some(bob_id) });
    let status = socket.expect("view_status").await;
    assert_eq!(status["state"], "revoked", "{status}");
}

#[test]
fn one_address_may_only_keep_so_many_devices_connected() {
    let mut registry = Registry::new();
    registry.max_per_ip = 2;
    let (a, b): (IpAddr, IpAddr) = ("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap());
    let first = registry.take_slot(a).unwrap();
    let _second = registry.take_slot(a).unwrap();
    assert!(registry.take_slot(a).is_none(), "the third from the same address is turned away");
    assert!(registry.take_slot(b).is_some(), "another address is not affected");
    drop(first);
    assert!(registry.take_slot(a).is_some(), "a device that left makes room");
    assert!(registry.connections.lock().unwrap().len() <= 2);
}

/// Reads an HTTP response from a raw socket until `needle` shows up.
async fn read_until(stream: &mut tokio::net::TcpStream, seen: &mut String, needle: &str) {
    use tokio::io::AsyncReadExt;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !seen.contains(needle) {
        let mut buffer = [0u8; 2048];
        let read = tokio::time::timeout_at(deadline, stream.read(&mut buffer)).await.unwrap_or_else(|_| panic!("no {needle:?} in {seen:?}")).unwrap();
        assert!(read > 0, "stream ended before {needle:?}: {seen:?}");
        seen.push_str(&String::from_utf8_lossy(&buffer[..read]));
    }
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn host_panels_hear_about_changes_of_their_own_shows_only(pool: PgPool) {
    use tokio::io::AsyncWriteExt;
    let app = app(pool.clone());
    let (_, ann) = user(&app, "ann").await;
    let (_, bob) = user(&app, "bob").await;
    let (_, eve) = user(&app, "eve").await;
    let show = show_with_viewer(&app, &ann, "bob", &bob).await;
    let port = serve(app.clone()).await;

    let listen = |token: String| async move {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("GET /sessions/events HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut seen = String::new();
        read_until(&mut stream, &mut seen, "event: ready").await;
        (stream, seen)
    };
    let (mut ann_stream, mut ann_seen) = listen(ann.clone()).await;
    let (mut eve_stream, eve_seen) = listen(eve.clone()).await;

    let (status, info) = call(&app, "POST", &format!("/shows/{show}/session"), &ann, None).await;
    assert_eq!(status, StatusCode::CREATED, "{info}");
    let session = info["session_id"].as_str().unwrap();
    read_until(&mut ann_stream, &mut ann_seen, &format!("\"session_id\":\"{session}\"")).await;

    // Someone joins: the owner's panel hears it, a stranger's stream stays silent.
    let mut socket = Socket::open(port, session.parse().unwrap(), None).await.unwrap();
    socket.expect("welcome").await;
    ann_seen.clear();
    read_until(&mut ann_stream, &mut ann_seen, "event: session").await;
    assert!(!eve_seen.contains("event: session"));
    use tokio::io::AsyncReadExt;
    let mut buffer = [0u8; 256];
    assert!(tokio::time::timeout(Duration::from_millis(400), eve_stream.read(&mut buffer)).await.is_err(), "nothing for a stranger");
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn a_restarted_backend_brings_sessions_back_where_they_were(pool: PgPool) {
    let first = auth::state(pool.clone(), config());
    let app_one = Router::new().merge(auth::routes()).merge(crate::shows::routes()).merge(crate::sharing::routes()).merge(routes()).with_state(first.clone());
    let (ann_id, ann) = user(&app_one, "ann").await;
    let (_, bob) = user(&app_one, "bob").await;
    let show = show_with_viewer(&app_one, &ann, "bob", &bob).await;
    let settings = AccessSettings { view_code: Some("Door-123".into()), view: AccessPolicy { code: true, ..Default::default() }, ..default_settings() };
    let (status, info) = call(&app_one, "POST", &format!("/shows/{show}/session"), &ann, Some(json!({"settings": settings}))).await;
    assert_eq!(status, StatusCode::CREATED, "{info}");
    let session: Uuid = info["session_id"].as_str().unwrap().parse().unwrap();

    // The owner calls the first cue.
    let port = serve(app_one.clone()).await;
    let mut socket = Socket::open(port, session, None).await.unwrap();
    socket.expect("welcome").await;
    socket.send(json!({"command": "request_view", "claim": {"method": "code", "name": "Ann", "code": "Door-123"}})).await;
    assert_eq!(socket.expect("view_status").await["state"], "granted");
    socket.send(json!({"command": "claim_caller", "claim": account(&ann)})).await;
    assert_eq!(socket.expect("caller_status").await["state"], "granted");
    socket.send(json!({"command": "next_cue", "from_cue": null})).await;
    socket.expect("cue_change").await;
    // The state is written in the background.
    for _ in 0..40 {
        let saved: Option<serde_json::Value> = sqlx::query_scalar("SELECT state FROM hosted_session WHERE session_id = $1").bind(session).fetch_one(&pool).await.unwrap();
        if saved.is_some_and(|s| s["current_cue"] == 1) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // "Restart": a fresh state with nothing running, then the resume at startup.
    let second = auth::state(pool.clone(), config());
    let app_two = Router::new().merge(auth::routes()).merge(crate::shows::routes()).merge(crate::sharing::routes()).merge(routes()).with_state(second.clone());
    assert_eq!(call(&app_two, "GET", &format!("/sessions/{session}"), &ann, None).await.0, StatusCode::NOT_FOUND);
    resume_orphans(&second).await.unwrap();
    let (status, back) = call(&app_two, "GET", &format!("/sessions/{session}"), &ann, None).await;
    assert_eq!((status, &back["show_id"]), (StatusCode::OK, &json!(show.to_string())), "same session, same link");
    let (_, view) = call(&app_two, "GET", &format!("/sessions/{session}/host"), &ann, None).await;
    assert_eq!(view["settings"]["view_code"], "Door-123", "access settings are kept");
    assert_eq!(view["current_cue"], 1, "the show is where it was");

    // A session whose starter lost the right to run it is ended instead of resumed.
    let third = auth::state(pool.clone(), config());
    let ended: Option<chrono::DateTime<chrono::Utc>> = {
        sqlx::query("DELETE FROM show_members WHERE show_id = $1 AND user_id = $2").bind(show).bind(ann_id).execute(&pool).await.unwrap();
        resume_orphans(&third).await.unwrap();
        sqlx::query_scalar("SELECT ended_at FROM hosted_session WHERE session_id = $1").bind(session).fetch_one(&pool).await.unwrap()
    };
    assert!(ended.is_some());
    assert!(third.sessions.running.lock().await.is_empty());
}

#[sqlx::test(migrations = "./migrations")]
#[ignore = "requires a disposable PostgreSQL DATABASE_URL with CREATE DATABASE privilege"]
async fn a_rehearsal_is_marked_free_of_billing_and_stays_a_rehearsal(pool: PgPool) {
    let first = auth::state(pool.clone(), config());
    let app_one = Router::new().merge(auth::routes()).merge(crate::shows::routes()).merge(crate::sharing::routes()).merge(routes()).with_state(first.clone());
    let (_, ann) = user(&app_one, "ann").await;
    let (_, bob) = user(&app_one, "bob").await;
    let show = show_with_viewer(&app_one, &ann, "bob", &bob).await;

    // Asking for nothing in particular starts the real show.
    let (status, live) = call(&app_one, "POST", &format!("/shows/{show}/session"), &ann, None).await;
    assert_eq!(status, StatusCode::CREATED, "{live}");
    assert_eq!(live["capabilities"]["mode"], "live");
    let live_id = live["session_id"].as_str().unwrap().to_owned();
    assert_eq!(call(&app_one, "DELETE", &format!("/sessions/{live_id}"), &ann, None).await.0, StatusCode::NO_CONTENT);

    let (status, info) = call(&app_one, "POST", &format!("/shows/{show}/session"), &ann, Some(json!({"mode": "rehearsal"}))).await;
    assert_eq!(status, StatusCode::CREATED, "{info}");
    assert_eq!(info["capabilities"]["mode"], "rehearsal");
    let session: Uuid = info["session_id"].as_str().unwrap().parse().unwrap();
    // A show has one session at a time: no live show next to a rehearsal.
    assert_eq!(call(&app_one, "POST", &format!("/shows/{show}/session"), &ann, None).await.0, StatusCode::CONFLICT);

    // The mode is written down, and a restarted backend brings the session back as a rehearsal.
    let stored: String = sqlx::query_scalar("SELECT mode FROM hosted_session WHERE session_id = $1").bind(session).fetch_one(&pool).await.unwrap();
    assert_eq!(stored, "rehearsal");
    let second = auth::state(pool.clone(), config());
    let app_two = Router::new().merge(auth::routes()).merge(crate::shows::routes()).merge(crate::sharing::routes()).merge(routes()).with_state(second.clone());
    resume_orphans(&second).await.unwrap();
    let (_, back) = call(&app_two, "GET", &format!("/sessions/{session}"), &ann, None).await;
    assert_eq!(back["capabilities"]["mode"], "rehearsal", "{back}");
}
