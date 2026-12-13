//! The transport on its own: a fake script, a real socket.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::{routing::get, Router};
use futures_util::StreamExt;
use protocol::session::{AccessSettings, SessionCapabilities};
use protocol::show::ShowDetails;
use serde_json::Value;
use sessionhost::{same_host, HostedSession, OriginPolicy, ShowSource};
use showlogic::SessionLogic;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

struct NoShow;
impl ShowSource for NoShow {
    fn show_data(&self, _: &str) -> Result<ShowDetails, String> {
        Err("no script here".into())
    }
}

async fn serve(origin: OriginPolicy) -> (Arc<HostedSession>, u16) {
    let mut logic = SessionLogic::new("s".into(), "show".into(), "host".into(), AccessSettings::default()).unwrap();
    logic.set_capabilities(SessionCapabilities::cloud());
    let session = HostedSession::new(logic, Arc::new(NoShow), origin, Arc::new(|_| {}));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().route("/ws", get(HostedSession::accept)).with_state(session.clone());
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
    });
    (session, port)
}

async fn first_messages(port: u16, origin: Option<&str>, count: usize) -> Result<Vec<Value>, String> {
    let mut request = format!("ws://127.0.0.1:{port}/ws").into_client_request().unwrap();
    if let Some(origin) = origin {
        request.headers_mut().insert("Origin", origin.parse().unwrap());
    }
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.map_err(|e| e.to_string())?;
    let mut seen = Vec::new();
    while seen.len() < count {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => seen.push(serde_json::from_str(&text).unwrap()),
            other => return Err(format!("{other:?}")),
        }
    }
    Ok(seen)
}

#[tokio::test]
async fn a_device_is_welcomed_with_the_hosts_capabilities_and_gets_the_script_from_the_source() {
    let (session, port) = serve(Arc::new(|_, _| true)).await;
    // Joining is open by default: welcome, then the show (here the source's refusal), then the rest.
    let messages = first_messages(port, None, 2).await.unwrap();
    assert_eq!(messages[0]["command"], "welcome");
    assert_eq!(messages[0]["capabilities"]["host"], "cloud");
    assert_eq!(messages[1]["command"], "error");
    assert!(messages[1]["message"].as_str().unwrap().contains("no script here"));
    session.stop();
}

#[tokio::test]
async fn the_origin_policy_decides_who_may_connect() {
    let policy: OriginPolicy = Arc::new(|origin, host| origin.map_or(true, |o| same_host(o, host)));
    let (session, port) = serve(policy).await;
    assert!(first_messages(port, Some("http://127.0.0.1:9999"), 1).await.is_ok(), "same host name, any port");
    assert!(first_messages(port, Some("http://evil.example"), 1).await.is_err());
    assert!(first_messages(port, None, 1).await.is_ok(), "not a browser");
    session.stop();
}
