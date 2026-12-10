//! HTTP API and embedded frontend for the Unifia hub.

use crate::config::Config;
use crate::dsh::{DshReader, DshRunner};
use crate::events::EventBus;
use crate::model::{
    Harness, HubEvent, Message, ModelCatalog, ModelOption, ModelSelection, Part, SessionSummary,
    TodoItem,
};
use crate::opencode::OpenCodeClient;
use anyhow::anyhow;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, RawQuery, Request, State};
use axum::http::Method;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{NotForContentType, Predicate, SizeAbove};

mod models;
mod sessions;
mod system;

use models::*;
use sessions::*;
use system::*;

pub struct AppState {
    pub config: Config,
    pub opencode: Option<Arc<OpenCodeClient>>,
    pub dsh: Arc<DshReader>,
    pub runner: Arc<DshRunner>,
    pub dsh_web: Option<Arc<crate::dsh_web::DshWebClient>>,
    /// True when the hub spawned its own dsh host instead of using the user's.
    pub dsh_host_private: bool,
    /// Remote Unifia nodes this master aggregates.
    pub nodes: Arc<crate::nodes::Nodes>,
    pub bus: Arc<EventBus>,
    pub drafts: Mutex<HashMap<String, SessionSummary>>,
    /// Model chosen in the UI for dsh sessions/drafts that have no log yet.
    pub dsh_models: Mutex<HashMap<String, Value>>,
    pub dsh_version: Option<String>,
    pub auth_limiter: AuthLimiter,
    pub terminals: Arc<crate::terminal::Terminals>,
}

/// Per-peer failed-auth limiter: 20 misses per minute, then 429.
pub struct AuthLimiter {
    entries: Mutex<HashMap<String, (u32, std::time::Instant)>>,
}

impl AuthLimiter {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Record a failed attempt. Returns true when the peer is over the limit.
    fn hit(&self, peer: &str) -> bool {
        const LIMIT: u32 = 20;
        const WINDOW: Duration = Duration::from_secs(60);
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let now = std::time::Instant::now();
        if entries.len() > 1024 {
            entries.retain(|_, (_, at)| now.duration_since(*at) < WINDOW);
        }
        let entry = entries.entry(peer.to_string()).or_insert((0, now));
        if now.duration_since(entry.1) >= WINDOW {
            *entry = (0, now);
        }
        entry.0 += 1;
        entry.0 > LIMIT
    }

    /// A valid request clears the peer's counter.
    fn clear(&self, peer: &str) {
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(peer);
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

pub struct AppError {
    status: StatusCode,
    message: String,
}

impl AppError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, message)
    }

    fn bad_gateway(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, message)
    }
}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, format!("{err:#}"))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/status", get(status))
        .route("/projects", get(projects))
        .route("/mcp", get(mcp_catalog))
        .route("/sessions", get(list_sessions).post(create_session))
        .route("/search", get(search_sessions))
        .route(
            "/sessions/{harness}/{id}",
            get(session_detail)
                .patch(update_session)
                .delete(delete_session),
        )
        .route("/sessions/{harness}/{id}/message", post(send_message))
        .route(
            "/sessions/{harness}/{id}/goal",
            get(get_goal).post(set_goal),
        )
        .route("/sessions/{harness}/{id}/subagents", get(subagents))
        .route("/sessions/{harness}/{id}/diff", get(session_diff))
        .route(
            "/sessions/{harness}/{id}/worktrees",
            get(list_worktrees)
                .post(create_worktree)
                .delete(remove_worktree),
        )
        .route("/sessions/{harness}/{id}/commands", get(commands))
        .route("/sessions/{harness}/{id}/mentions", get(mentions))
        .route("/sessions/{harness}/{id}/forms", get(forms))
        .route("/sessions/{harness}/{id}/forms/{form_id}", post(reply_form))
        .route("/sessions/{harness}/{id}/models", get(list_models))
        .route("/sessions/{harness}/{id}/model", post(switch_model))
        .route("/terminal", post(create_terminal))
        .route("/terminal/{id}", axum::routing::delete(delete_terminal))
        .route("/terminal/{id}/events", get(terminal_events))
        .route("/terminal/{id}/input", post(terminal_input))
        .route("/processes", get(processes_list))
        .route("/processes/stop", post(processes_stop))
        .route("/processes/start", post(processes_start))
        .route("/nodes", get(nodes_list))
        .route("/nodes/join", post(nodes_join))
        .route("/nodes/{name}", axum::routing::delete(nodes_remove))
        .route("/sessions/{harness}/{id}/abort", post(abort_session))
        .route(
            "/sessions/{harness}/{id}/permission/{request_id}",
            post(reply_permission),
        )
        .route("/events", get(events))
        .route("/qr", get(qr_page))
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024));

    let protected = Router::new()
        .nest("/api", api)
        .route("/remote/{node}/api/{*path}", any(proxy_node))
        .route("/", get(index))
        .route("/app.css", get(css))
        .route("/app.js", get(js))
        .route("/lib.js", get(lib_js))
        .route("/i18n.js", get(i18n_js))
        .route("/manifest.webmanifest", get(manifest))
        .route("/icon.svg", get(icon))
        .route("/sw.js", get(service_worker))
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn_with_state(state.clone(), auth))
        .fallback(fallback);

    // Nodes push activity here with their own token, so this route sits
    // outside the hub-token middleware on purpose.
    let push = Router::new()
        .route("/node/push", post(node_push))
        .with_state(state.clone());
    protected
        .with_state(state)
        .merge(push)
        // gzip for real payloads, never for the event stream.
        .layer(
            CompressionLayer::new().compress_when(SizeAbove::new(512).and(NotForContentType::SSE)),
        )
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        ),
    );
    response
}

async fn fallback(headers: HeaderMap) -> Response {
    // Single-page app: unknown paths serve the shell.
    index(headers).await
}

async fn auth(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let Some(token) = state.config.access_token.clone() else {
        return next.run(req).await;
    };
    let cookie_header = req
        .headers()
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let query = req.uri().query().unwrap_or_default().to_string();
    let cookie_token = format!("unifia_token={token}");
    let query_token = format!("token={token}");
    let has_cookie = cookie_header
        .split(';')
        .any(|part| part.trim() == cookie_token);
    let has_query = query.split('&').any(|pair| pair == query_token);
    let peer = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    if !has_cookie && !has_query {
        if state.auth_limiter.hit(&peer) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, "60")],
                "Too many failed attempts, retry in a minute",
            )
                .into_response();
        }
        return (
            StatusCode::UNAUTHORIZED,
            "Unauthorized: append ?token=<UNIFIA_TOKEN> to the URL",
        )
            .into_response();
    }
    state.auth_limiter.clear(&peer);
    let secure = if state.config.tls_cert.is_some() {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "unifia_token={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000{secure}"
    );
    // Landing on the app with the token in the URL: set the cookie and
    // redirect without it, so it never lingers in the address bar/history.
    if has_query && !has_cookie && req.method() == Method::GET && req.uri().path() == "/" {
        let remaining: Vec<&str> = req
            .uri()
            .query()
            .unwrap_or_default()
            .split('&')
            .filter(|pair| !pair.is_empty() && *pair != query_token)
            .collect();
        let location = if remaining.is_empty() {
            "/".to_string()
        } else {
            format!("/?{}", remaining.join("&"))
        };
        let mut response = (StatusCode::SEE_OTHER, [(header::LOCATION, location)]).into_response();
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
        return response;
    }
    let mut response = next.run(req).await;
    if has_query
        && !has_cookie
        && let Ok(value) = HeaderValue::from_str(&cookie)
    {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
    response
}

async fn status(State(state): State<Arc<AppState>>) -> Json<Value> {
    let opencode = match &state.opencode {
        Some(client) => {
            let version = client.version();
            // The v2 API is experimental: warn when the running server is not
            // from the major version this hub was built against.
            let compatible = version.map(|v| v.starts_with("2.")).unwrap_or(true);
            json!({
                "available": true,
                "version": version,
                "compatible": compatible,
                "url": client.url(),
                "managed": client.managed(),
            })
        }
        None => json!({
            "available": false,
            "version": null,
            "compatible": true,
            "url": null,
            "managed": false,
        }),
    };
    let dsh = json!({
        "available": state.dsh.home().exists(),
        "version": state.dsh_version,
        "home": state.dsh.home(),
        "host": if state.dsh_host_private {
            "private"
        } else if state.dsh_web.is_some() {
            "shared"
        } else {
            "none"
        },
    });
    Json(json!({
        "opencode": opencode,
        "dsh": dsh,
        "defaultProject": state.config.default_project,
    }))
}

async fn projects(State(state): State<Arc<AppState>>) -> Result<Json<Value>, AppError> {
    let opencode_sessions = match &state.opencode {
        Some(client) => client.list_sessions().await.unwrap_or_default(),
        None => Vec::new(),
    };
    let dsh_sessions = state.dsh.list().await.unwrap_or_default();
    let mut map: BTreeMap<String, (usize, usize, i64)> = BTreeMap::new();
    for session in opencode_sessions.iter().chain(dsh_sessions.iter()) {
        if session.project.is_empty() {
            continue;
        }
        let entry = map.entry(session.project.clone()).or_default();
        if session.harness == "opencode" {
            entry.0 += 1;
        } else {
            entry.1 += 1;
        }
        entry.2 = entry.2.max(session.updated_at);
    }
    map.entry(state.config.default_project.clone()).or_default();
    let projects: Vec<Value> = map
        .into_iter()
        .map(|(path, (opencode, dsh, last))| {
            json!({
                "path": path,
                "name": std::path::Path::new(&path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&path),
                "counts": { "opencode": opencode, "dsh": dsh },
                "lastActivity": last,
            })
        })
        .collect();
    Ok(Json(json!({ "projects": projects })))
}
/// `Display` plus every source in the chain (reqwest hides the real cause).
fn error_chain(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        out.push_str(": ");
        out.push_str(&cause.to_string());
        source = cause.source();
    }
    out
}
async fn events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Sse<impl futures::Stream<Item = Result<Event, Infallible>>> {
    let last_seq = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let mut rx = state.bus.subscribe();
    let replay = state.bus.replay_after(last_seq);
    let mut last_sent = last_seq;
    let stream = async_stream::stream! {
        yield Ok(Event::default().data(serde_json::to_string(&HubEvent::Hello).unwrap_or_default()));
        for event in replay {
            last_sent = event.seq;
            if let Ok(data) = serde_json::to_string(&event.event) {
                yield Ok(Event::default().id(event.seq.to_string()).data(data));
            }
        }
        loop {
            match rx.recv().await {
                Ok(event) => {
                    if event.seq <= last_sent {
                        continue;
                    }
                    last_sent = event.seq;
                    if let Ok(data) = serde_json::to_string(&event.event) {
                        yield Ok(Event::default().id(event.seq.to_string()).data(data));
                    }
                }
                // A lagging client missed events: end the stream so
                // EventSource reconnects and the app resyncs from GETs.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    )
}

async fn index(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/html; charset=utf-8",
        include_str!("../../static/index.html"),
    )
}

async fn css(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/css; charset=utf-8",
        include_str!("../../static/app.css"),
    )
}

async fn js(headers: HeaderMap) -> Response {
    embedded_asset(&headers, "text/javascript; charset=utf-8", app_js())
}

/// The frontend is split by concern under `static/app/` and served as one
/// file: still no build step, but smaller sources to work with.
fn app_js() -> &'static str {
    static APP_JS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    APP_JS.get_or_init(|| {
        [
            include_str!("../../static/app/01-core.js"),
            include_str!("../../static/app/02-boot.js"),
            include_str!("../../static/app/03-drawer.js"),
            include_str!("../../static/app/04-chat.js"),
            include_str!("../../static/app/05-markdown.js"),
            include_str!("../../static/app/06-events.js"),
        ]
        .concat()
    })
}

async fn lib_js(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/javascript; charset=utf-8",
        include_str!("../../static/lib.js"),
    )
}

async fn i18n_js(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/javascript; charset=utf-8",
        include_str!("../../static/i18n.js"),
    )
}

async fn manifest(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "application/manifest+json",
        include_str!("../../static/manifest.webmanifest"),
    )
}

async fn icon(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "image/svg+xml",
        include_str!("../../static/icon.svg"),
    )
}

/// The service worker itself: never cached, so updates are picked up.
async fn service_worker() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        include_str!("../../static/sw.js"),
    )
}

/// FNV-1a: cheap, stable hash for ETags of embedded assets.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Serve an embedded asset with an ETag so the browser revalidates instead
/// of downloading it again on every load.
fn embedded_asset(headers: &HeaderMap, content_type: &'static str, body: &'static str) -> Response {
    let etag = format!("\"{:x}-{}\"", fnv1a(body.as_bytes()), body.len());
    let Ok(etag_value) = HeaderValue::from_str(&etag) else {
        return ([(header::CONTENT_TYPE, content_type)], body).into_response();
    };
    let cache = HeaderValue::from_static("no-cache");
    let unchanged = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').any(|tag| tag.trim() == etag));
    if unchanged {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, etag_value), (header::CACHE_CONTROL, cache)],
        )
            .into_response();
    }
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (header::ETAG, etag_value),
            (header::CACHE_CONTROL, cache),
        ],
        body,
    )
        .into_response()
}
/// Small helper used by main to keep the OpenCode error message type simple.
#[allow(dead_code)]
pub fn anyhow_error(message: impl Into<String>) -> anyhow::Error {
    anyhow!(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool_message(name: &str, input: Option<Value>, output: Option<&str>) -> Message {
        Message {
            id: "m-1".to_string(),
            role: "assistant".to_string(),
            created_at: 0,
            parts: vec![Part::Tool {
                call_id: "call-1".to_string(),
                name: name.to_string(),
                status: "completed".to_string(),
                input,
                output: output.map(str::to_string),
                metadata: None,
                files: Vec::new(),
            }],
        }
    }

    #[test]
    fn embedded_assets_revalidate_with_etags() {
        let response = embedded_asset(&HeaderMap::new(), "text/plain", "hello");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
        let etag = response.headers()[header::ETAG].clone();
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, etag);
        assert_eq!(
            embedded_asset(&headers, "text/plain", "hello").status(),
            StatusCode::NOT_MODIFIED
        );
        assert_eq!(
            embedded_asset(&HeaderMap::new(), "text/plain", "other").status(),
            StatusCode::OK
        );
    }

    #[test]
    fn limits_repeated_auth_failures() {
        let limiter = AuthLimiter::new();
        for _ in 0..20 {
            assert!(!limiter.hit("1.2.3.4"));
        }
        assert!(limiter.hit("1.2.3.4"));
        assert!(!limiter.hit("5.6.7.8"), "other peers are unaffected");
        limiter.clear("1.2.3.4");
        assert!(
            !limiter.hit("1.2.3.4"),
            "a valid request resets the counter"
        );
    }

    #[test]
    fn serves_the_whole_frontend_from_the_fragments() {
        let js = app_js();
        assert!(js.starts_with("'use strict';"));
        assert!(js.trim_end().ends_with("})();"));
        assert!(js.contains("function openDrawer()"));
        assert!(js.contains("function createCodeBlock("));
    }

    #[test]
    fn snippets_keep_char_boundaries_and_collapse_whitespace() {
        let text = "line one\nline two with a match here and more text after";
        let at = text.find("match").unwrap();
        let out = snippet(text, at, "match".len());
        assert!(out.contains("match"));
        assert!(!out.contains('\n'), "newlines collapse: {out:?}");
        // A byte offset in the middle of a multi-byte char never panics.
        let unicode = "hola ñandú match";
        let at = unicode.find("match").unwrap();
        let _ = snippet(unicode, at - 1, 5);
    }

    #[test]
    fn splits_slash_commands() {
        assert_eq!(
            parse_command("/model glm-5"),
            Some(("model".to_string(), "glm-5".to_string()))
        );
        assert_eq!(
            parse_command("/todo   buy milk  "),
            Some(("todo".to_string(), "buy milk".to_string()))
        );
        assert_eq!(
            parse_command("/compact"),
            Some(("compact".to_string(), String::new()))
        );
        assert_eq!(parse_command("/"), None);
        assert_eq!(parse_command("hello /model"), None);
    }

    #[test]
    fn accepts_text_like_mime_types_only() {
        assert!(is_text_mime("text/plain"));
        assert!(is_text_mime("application/json"));
        assert!(is_text_mime("application/x-yaml"));
        assert!(!is_text_mime("image/png"));
        assert!(!is_text_mime("application/pdf"));
    }

    #[test]
    fn validates_attachments_before_sending_them() {
        let file = Attachment {
            name: None,
            mime: "text/markdown".to_string(),
            data: "aGVsbG8=".to_string(),
        };
        let Ok(files) = attachment_files(&[], &[file]) else {
            panic!("a small text attachment should be accepted");
        };
        assert_eq!(files[0]["name"], "file-1");
        assert_eq!(files[0]["uri"], "data:text/markdown;base64,aGVsbG8=");

        let unsupported = Attachment {
            name: Some("x".to_string()),
            mime: "application/pdf".to_string(),
            data: "aGVsbG8=".to_string(),
        };
        assert!(attachment_files(&[], &[unsupported]).is_err());

        let empty = Attachment {
            name: None,
            mime: "text/plain".to_string(),
            data: String::new(),
        };
        assert!(attachment_files(&[], &[empty]).is_err());

        let not_an_image = Attachment {
            name: None,
            mime: "text/plain".to_string(),
            data: "aGVsbG8=".to_string(),
        };
        assert!(attachment_files(&[not_an_image], &[]).is_err());
    }

    #[test]
    fn folds_the_latest_todo_list_from_tool_parts() {
        let messages = vec![
            tool_message(
                "todo_write",
                Some(json!({"todos": [{"content": "first", "status": "pending"}]})),
                None,
            ),
            tool_message("bash", Some(json!({"command": "ls"})), None),
            tool_message(
                "todoread",
                None,
                Some(r#"[{"text": "second", "status": "completed"}]"#),
            ),
        ];
        let todos = todos_from_messages(&messages);
        assert_eq!(todos.len(), 1);
        assert_eq!(todos[0].content, "second");
        assert_eq!(todos[0].status, "completed");
    }

    #[test]
    fn normalizes_the_opencode_goal_shape() {
        let goal = normalize_opencode_goal(Some(json!({
            "id": "g-1", "status": "paused", "objective": "Ship it",
            "maxRounds": 12, "rounds": 3, "updatedAt": 99
        })))
        .unwrap();
        assert_eq!(goal["phase"], "paused");
        assert_eq!(goal["activation"], "disarmed");
        assert_eq!(goal["maxGoalRounds"], 12);
        assert_eq!(goal["roundsStarted"], 3);
        assert_eq!(goal["objective"], "Ship it");
        assert!(normalize_opencode_goal(None).is_none());
    }
}
