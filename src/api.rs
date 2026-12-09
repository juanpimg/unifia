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
    pub dsh_version: Option<String>,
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
    if !has_cookie && !has_query {
        return (
            StatusCode::UNAUTHORIZED,
            "Unauthorized: append ?token=<UNIFIA_TOKEN> to the URL",
        )
            .into_response();
    }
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

#[derive(Deserialize)]
struct SessionListQuery {
    harness: Option<String>,
    project: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

async fn list_sessions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SessionListQuery>,
) -> Result<Json<Value>, AppError> {
    let opencode_fut = async {
        match &state.opencode {
            Some(client) => client.list_sessions().await.unwrap_or_default(),
            None => Vec::new(),
        }
    };
    let (mut opencode_sessions, dsh_sessions) = tokio::join!(opencode_fut, state.dsh.list());
    let dsh_sessions = dsh_sessions.unwrap_or_default();
    let running = state.runner.running_ids();
    let dsh_web_running = match &state.dsh_web {
        Some(web) => web.running_session_ids().await.ok(),
        None => None,
    };
    for session in dsh_sessions.iter().map(|s| {
        let mut s = s.clone();
        // The host's own flag beats the lock heuristic; the lock is only a
        // fallback when dsh web is not reachable.
        s.running = running.contains(&s.id)
            || match &dsh_web_running {
                Some(ids) => ids.contains(&s.id),
                None => s.running,
            };
        s
    }) {
        opencode_sessions.push(session);
    }
    {
        let drafts = state.drafts.lock().expect("drafts poisoned");
        for draft in drafts.values() {
            let mut draft = draft.clone();
            draft.running = state.runner.is_running(&draft.id);
            opencode_sessions.push(draft);
        }
    }
    let harness = query.harness.as_deref().unwrap_or("all");
    let search = query.q.as_deref().unwrap_or_default().to_lowercase();
    let mut sessions: Vec<SessionSummary> = opencode_sessions
        .into_iter()
        .filter(|s| harness == "all" || s.harness == harness)
        .filter(|s| {
            query
                .project
                .as_deref()
                .map(|p| s.project == p)
                .unwrap_or(true)
        })
        .filter(|s| {
            search.is_empty()
                || s.title.to_lowercase().contains(&search)
                || s.project.to_lowercase().contains(&search)
        })
        .collect();
    sessions.sort_by_key(|s| (!s.running, std::cmp::Reverse(s.updated_at)));
    sessions.truncate(query.limit.unwrap_or(200));
    Ok(Json(json!({ "sessions": sessions })))
}

#[derive(Deserialize)]
struct UpdateSessionBody {
    title: Option<String>,
    archived: Option<bool>,
}

async fn update_session(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<UpdateSessionBody>,
) -> Result<StatusCode, AppError> {
    if Harness::parse(&harness) != Some(Harness::Opencode) {
        return Err(AppError::bad_request(
            "renaming or archiving is only supported for OpenCode sessions",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let mut payload = json!({});
    if let Some(title) = body
        .title
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty())
    {
        payload["title"] = json!(title);
    }
    if let Some(archived) = body.archived {
        payload["archived"] = json!(archived);
    }
    if payload
        .as_object()
        .map(|object| object.is_empty())
        .unwrap_or(true)
    {
        return Err(AppError::bad_request("nothing to update"));
    }
    client.update_session(&id, payload).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_session(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    if Harness::parse(&harness) != Some(Harness::Opencode) {
        return Err(AppError::bad_request(
            "deleting is only supported for OpenCode sessions",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    client.delete_session(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Resolve the OpenCode project id for a session directory (the deepest
/// canonical path that contains it).
async fn project_id_for(client: &OpenCodeClient, directory: &str) -> Result<String, AppError> {
    let projects = client.projects().await?;
    let mut best: Option<(usize, String)> = None;
    for project in projects {
        let canonical = project["canonical"].as_str().unwrap_or_default();
        if canonical.is_empty() {
            continue;
        }
        let inside = directory == canonical || directory.starts_with(&format!("{canonical}/"));
        if inside
            && best
                .as_ref()
                .map(|(len, _)| canonical.len() > *len)
                .unwrap_or(true)
        {
            best = Some((
                canonical.len(),
                project["id"].as_str().unwrap_or_default().to_string(),
            ));
        }
    }
    best.map(|(_, id)| id)
        .ok_or_else(|| AppError::not_found("no OpenCode project for this session directory"))
}

async fn worktree_project(
    state: &AppState,
    harness: &str,
    id: &str,
) -> Result<(Arc<OpenCodeClient>, String), AppError> {
    if Harness::parse(harness) != Some(Harness::Opencode) {
        return Err(AppError::bad_request(
            "worktrees are only available for OpenCode sessions",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let session = client.session(id).await?;
    let project = project_id_for(client, &session.project).await?;
    Ok((client.clone(), project))
}

async fn list_worktrees(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let (client, project) = worktree_project(&state, &harness, &id).await?;
    let worktrees = client.worktrees(&project).await?;
    Ok(Json(json!({ "project": project, "worktrees": worktrees })))
}

#[derive(Deserialize)]
struct WorktreeCreateBody {
    name: Option<String>,
    branch: Option<String>,
    directory: Option<String>,
}

async fn create_worktree(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<WorktreeCreateBody>,
) -> Result<Json<Value>, AppError> {
    let (client, project) = worktree_project(&state, &harness, &id).await?;
    let mut payload = json!({ "projectID": project });
    for (key, value) in [
        ("name", body.name),
        ("branch", body.branch),
        ("directory", body.directory),
    ] {
        if let Some(value) = value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            payload[key] = json!(value);
        }
    }
    let info = client.create_worktree(payload).await?;
    Ok(Json(info))
}

#[derive(Deserialize)]
struct WorktreeRemoveBody {
    directory: String,
    #[serde(default)]
    force: bool,
}

async fn remove_worktree(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<WorktreeRemoveBody>,
) -> Result<StatusCode, AppError> {
    let (client, project) = worktree_project(&state, &harness, &id).await?;
    client
        .remove_worktree(json!({
            "projectID": project,
            "directory": body.directory,
            "force": body.force,
        }))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct DiffQuery {
    /// `turn` (default), `working`, `branch` or `committed`.
    mode: Option<String>,
    from: Option<String>,
    to: Option<String>,
    context: Option<String>,
    base: Option<String>,
}

async fn session_diff(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Query(query): Query<DiffQuery>,
) -> Result<Json<Value>, AppError> {
    if Harness::parse(&harness) != Some(Harness::Opencode) {
        return Err(AppError::bad_request(
            "diffs are only available for OpenCode sessions",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let mode = query.mode.as_deref().unwrap_or("turn");
    // Three lines of context keeps patches small enough to render.
    let context = query.context.as_deref().unwrap_or("3");
    let files = match mode {
        "turn" => {
            client
                .session_diff(
                    &id,
                    query.from.as_deref(),
                    query.to.as_deref(),
                    Some(context),
                )
                .await?
        }
        "working" | "branch" | "committed" => {
            let directory = client
                .session(&id)
                .await
                .ok()
                .map(|session| session.project);
            client
                .vcs_diff(
                    directory.as_deref(),
                    mode,
                    query.base.as_deref(),
                    Some(context),
                )
                .await?
        }
        other => {
            return Err(AppError::bad_request(format!(
                "unknown diff mode '{other}'"
            )));
        }
    };
    Ok(Json(json!({ "mode": mode, "files": files })))
}

async fn session_detail(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Query(query): Query<DetailQuery>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    match harness {
        Harness::Opencode => {
            let client = state
                .opencode
                .as_ref()
                .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
            let session = client.session(&id).await?;
            // OpenCode caps the message page size at 200.
            let limit = query.limit.map(|limit| limit.clamp(1, 200));
            let (messages, next_before) = match limit {
                Some(limit) => {
                    client
                        .session_messages_window(
                            &id,
                            &session.project,
                            limit,
                            query.before.as_deref(),
                        )
                        .await?
                }
                None => (client.session_messages(&id, &session.project).await?, None),
            };
            let todos = todos_from_messages(&messages);
            Ok(Json(json!({
                "session": session,
                "messages": messages,
                "todos": todos,
                "has_more": next_before.is_some(),
                "nextBefore": next_before,
            })))
        }
        Harness::Dsh => {
            let before = query
                .before
                .as_deref()
                .and_then(|before| before.parse().ok())
                .unwrap_or(0);
            match state.dsh.detail(&id, query.limit, before).await? {
                Some(detail) => Ok(Json(json!(detail))),
                None => Err(AppError::not_found(format!("unknown dsh session '{id}'"))),
            }
        }
    }
}

#[derive(Deserialize)]
struct DetailQuery {
    limit: Option<usize>,
    before: Option<String>,
}

/// Latest todo list written through a todo tool in the conversation.
fn todos_from_messages(messages: &[Message]) -> Vec<TodoItem> {
    let mut todos = Vec::new();
    for message in messages {
        for part in &message.parts {
            let Part::Tool {
                name,
                input,
                output,
                ..
            } = part
            else {
                continue;
            };
            if !name.to_lowercase().contains("todo") {
                continue;
            }
            let items = input
                .as_ref()
                .filter(|value| value["todos"].is_array())
                .map(|value| value["todos"].clone())
                .or_else(|| {
                    output
                        .as_deref()
                        .and_then(|text| serde_json::from_str::<Value>(text).ok())
                        .map(|value| {
                            if value.is_array() {
                                value
                            } else {
                                value["todos"].clone()
                            }
                        })
                });
            let Some(items) = items.as_ref().and_then(|items| items.as_array()) else {
                continue;
            };
            todos = items
                .iter()
                .filter_map(|item| {
                    Some(TodoItem {
                        content: item["content"]
                            .as_str()
                            .or_else(|| item["text"].as_str())?
                            .to_string(),
                        status: item["status"].as_str().unwrap_or("pending").to_string(),
                    })
                })
                .collect();
        }
    }
    todos
}

#[derive(Deserialize)]
struct CreateSessionBody {
    harness: String,
    project: String,
    title: Option<String>,
}

async fn create_session(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CreateSessionBody>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let harness = Harness::parse(&body.harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{}'", body.harness)))?;
    match harness {
        Harness::Opencode => {
            let client = state
                .opencode
                .as_ref()
                .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
            let title = body.title.unwrap_or_else(|| "New session".to_string());
            let session = client.create_session(&body.project, &title).await?;
            Ok((StatusCode::CREATED, Json(json!({ "session": session }))))
        }
        Harness::Dsh => {
            let now = now_ms();
            let id = format!("draft-{}", uuid::Uuid::new_v4());
            let session = SessionSummary {
                id: id.clone(),
                harness: "dsh",
                project: body.project,
                title: body.title.unwrap_or_else(|| "New session".to_string()),
                created_at: now,
                updated_at: now,
                running: false,
                draft: true,
            };
            state
                .drafts
                .lock()
                .expect("drafts poisoned")
                .insert(id, session.clone());
            Ok((StatusCode::CREATED, Json(json!({ "session": session }))))
        }
    }
}

#[derive(Deserialize)]
struct Attachment {
    #[serde(default)]
    name: Option<String>,
    mime: String,
    /// Base64 payload (without the `data:` prefix).
    data: String,
}

#[derive(Deserialize)]
struct AgentAttachment {
    name: String,
}

#[derive(Deserialize)]
struct SkillAttachment {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct MessageBody {
    text: String,
    #[serde(default)]
    images: Vec<Attachment>,
    /// Text-like files (code, markdown, json…).
    #[serde(default)]
    files: Vec<Attachment>,
    #[serde(default)]
    agents: Vec<AgentAttachment>,
    #[serde(default)]
    skills: Vec<SkillAttachment>,
    /// OpenCode prompt delivery while the session is busy: steer | queue.
    delivery: Option<String>,
}

/// Largest single image and total payload accepted by the hub.
const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;

/// Largest single text file accepted by the hub.
const MAX_TEXT_FILE_BYTES: usize = 1024 * 1024;

fn is_text_mime(mime: &str) -> bool {
    mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/toml"
                | "application/yaml"
                | "application/x-yaml"
        )
}

fn attachment_files(
    images: &[Attachment],
    text_files: &[Attachment],
) -> Result<Vec<Value>, AppError> {
    let mut files = Vec::new();
    let mut total = 0usize;
    let entries = images
        .iter()
        .map(|image| (image, MAX_IMAGE_BYTES, true))
        .chain(
            text_files
                .iter()
                .map(|file| (file, MAX_TEXT_FILE_BYTES, false)),
        );
    for (index, (attachment, cap, image)) in entries.enumerate() {
        let valid_mime = if image {
            attachment.mime.starts_with("image/")
        } else {
            is_text_mime(&attachment.mime)
        };
        if !valid_mime {
            return Err(AppError::bad_request(format!(
                "attachment {} has unsupported type {}",
                index + 1,
                attachment.mime
            )));
        }
        if attachment.data.is_empty() {
            return Err(AppError::bad_request(format!(
                "attachment {} has no data",
                index + 1
            )));
        }
        let size = attachment.data.len() * 3 / 4;
        total += size;
        if size > cap || total > MAX_IMAGE_BYTES * 2 {
            return Err(AppError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!(
                    "attachment {} is too large (max {} MB per file)",
                    index + 1,
                    cap / (1024 * 1024)
                ),
            ));
        }
        files.push(json!({
            "uri": format!("data:{};base64,{}", attachment.mime, attachment.data),
            "name": attachment.name.clone().unwrap_or_else(|| format!("file-{}", index + 1)),
        }));
    }
    Ok(files)
}

/// Split `/name rest` into a command name and its arguments.
fn parse_command(text: &str) -> Option<(String, String)> {
    let rest = text.strip_prefix('/')?;
    let mut words = rest.splitn(2, char::is_whitespace);
    let name = words.next().unwrap_or_default();
    if name.is_empty() {
        return None;
    }
    Some((
        name.to_string(),
        words.next().unwrap_or_default().trim().to_string(),
    ))
}

async fn send_message(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<MessageBody>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if body.text.trim().is_empty() && body.images.is_empty() && body.files.is_empty() {
        return Err(AppError::bad_request("message text is empty"));
    }
    let files = attachment_files(&body.images, &body.files)?;
    match harness {
        Harness::Opencode => {
            let client = state
                .opencode
                .as_ref()
                .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
            if let Some((name, args)) = parse_command(&body.text) {
                let known = client
                    .commands()
                    .await
                    .unwrap_or_default()
                    .iter()
                    .any(|command| command["name"].as_str() == Some(name.as_str()));
                if known {
                    client.run_command(&id, &name, &args).await?;
                    return Ok((
                        StatusCode::ACCEPTED,
                        Json(json!({ "ok": true, "command": name })),
                    ));
                }
            }
            let session = client.session(&id).await?;
            let agents: Vec<Value> = body
                .agents
                .iter()
                .map(|agent| json!({ "name": agent.name }))
                .collect();
            let skills: Vec<Value> = body
                .skills
                .iter()
                .map(|skill| json!({ "id": skill.id, "name": skill.name }))
                .collect();
            client
                .prompt(
                    &id,
                    &session.project,
                    crate::opencode::PromptInput {
                        text: &body.text,
                        files,
                        agents,
                        skills,
                        delivery: body.delivery.as_deref(),
                    },
                )
                .await?;
        }
        Harness::Dsh => {
            if !files.is_empty() {
                return Err(AppError::bad_request(
                    "attachments are only supported for OpenCode sessions",
                ));
            }
            if !body.agents.is_empty() || !body.skills.is_empty() {
                return Err(AppError::bad_request(
                    "agent and skill mentions are only supported for OpenCode sessions",
                ));
            }
            let draft = state.drafts.lock().expect("drafts poisoned").remove(&id);
            match draft {
                Some(draft) => {
                    state.runner.start(
                        state.bus.clone(),
                        None,
                        Some(id.clone()),
                        draft.project,
                        body.text,
                    )?;
                }
                None => {
                    let project = state
                        .dsh
                        .list()
                        .await
                        .unwrap_or_default()
                        .iter()
                        .find(|s| s.id == id)
                        .map(|s| s.project.clone())
                        .unwrap_or_else(|| state.config.default_project.clone());
                    state.runner.start(
                        state.bus.clone(),
                        Some(id.clone()),
                        None,
                        project,
                        body.text,
                    )?;
                }
            }
        }
    }
    Ok((StatusCode::ACCEPTED, Json(json!({ "ok": true }))))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalBody {
    action: String,
    objective: Option<String>,
    max_goal_rounds: Option<u64>,
}

/// Reshape the OpenCode goal into the same fields the UI uses for dsh.
fn normalize_opencode_goal(value: Option<Value>) -> Option<Value> {
    let v = value?;
    let status = v["status"].as_str().unwrap_or("active");
    Some(json!({
        "id": v["id"],
        "revision": 0,
        "objective": v["objective"],
        "phase": status,
        "maxGoalRounds": v["maxRounds"],
        "roundsStarted": v["rounds"],
        "createdAt": 0,
        "updatedAt": v["updatedAt"],
        "activation": if status == "active" { "armed" } else { "disarmed" },
    }))
}

async fn get_goal(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let goal = normalize_opencode_goal(client.goal(&id).await?);
        return Ok(Json(json!({ "goal": goal, "live": true })));
    }
    let mut goal = state.dsh.goal(&id).await?;
    let mut live = false;
    let mut detail = None;
    match &state.dsh_web {
        Some(web) => match web.get(&id).await {
            Ok(view) => {
                live = true;
                goal = view;
            }
            Err(err) => detail = Some(format!("{err:#}")),
        },
        None => detail = Some("dsh web is not running; the goal is read-only".to_string()),
    }
    Ok(Json(
        json!({ "goal": goal, "live": live, "detail": detail }),
    ))
}

async fn set_goal(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<GoalBody>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    let objective = body
        .objective
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let text = match body.action.as_str() {
            "create" | "edit" => objective
                .ok_or_else(|| AppError::bad_request("objective is required"))?
                .to_string(),
            "pause" => "pause".to_string(),
            "resume" => "resume".to_string(),
            "clear" => "clear".to_string(),
            "complete" => {
                return Err(AppError::bad_request(
                    "OpenCode completes goals automatically when the reviewer decides",
                ));
            }
            other => {
                return Err(AppError::bad_request(format!(
                    "unknown goal action '{other}'"
                )));
            }
        };
        client.goal_command(&id, &text).await?;
        // The command applies asynchronously; poll briefly for the new state.
        let mut goal = None;
        for _ in 0..12 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            goal = normalize_opencode_goal(client.goal(&id).await?);
            let settled = match body.action.as_str() {
                "create" | "edit" => goal
                    .as_ref()
                    .map(|g| g["objective"].as_str() == objective)
                    .unwrap_or(false),
                "pause" => goal
                    .as_ref()
                    .map(|g| g["phase"] == "paused")
                    .unwrap_or(false),
                "resume" => goal
                    .as_ref()
                    .map(|g| g["phase"] == "active")
                    .unwrap_or(false),
                "clear" => goal.is_none(),
                _ => true,
            };
            if settled {
                break;
            }
        }
        return Ok(Json(json!({ "goal": goal, "live": true })));
    }
    let web = state
        .dsh_web
        .as_ref()
        .ok_or_else(|| AppError::unavailable("dsh web is not running; start it to change goals"))?;
    match body.action.as_str() {
        "create" => {
            let objective =
                objective.ok_or_else(|| AppError::bad_request("objective is required"))?;
            web.create(&id, objective, body.max_goal_rounds).await?
        }
        "edit" => {
            let objective =
                objective.ok_or_else(|| AppError::bad_request("objective is required"))?;
            web.edit(&id, objective).await?
        }
        "pause" | "resume" | "complete" | "clear" => web.transition(&id, &body.action).await?,
        other => {
            return Err(AppError::bad_request(format!(
                "unknown goal action '{other}'"
            )));
        }
    }
    let goal = web.get(&id).await.ok().flatten();
    Ok(Json(json!({ "goal": goal, "live": true })))
}

async fn commands(
    State(state): State<Arc<AppState>>,
    Path((harness, _id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Dsh {
        return Ok(Json(json!({
            "commands": [],
            "detail": "dsh commands run inside the harness UI",
        })));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let items = client.commands().await?;
    let commands: Vec<Value> = items
        .iter()
        .filter_map(|command| {
            Some(json!({
                "name": command["name"].as_str()?,
                "description": command["description"].as_str().unwrap_or(""),
            }))
        })
        .collect();
    Ok(Json(json!({ "commands": commands })))
}

async fn mentions(
    State(state): State<Arc<AppState>>,
    Path((harness, _id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Dsh {
        return Ok(Json(json!({
            "agents": [],
            "skills": [],
            "detail": "dsh does not expose its agent roster over the local API",
        })));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let agents = client.agents().await.unwrap_or_default();
    let skills = client.skills().await.unwrap_or_default();
    let agents: Vec<Value> = agents
        .iter()
        .filter(|agent| agent["hidden"].as_bool() != Some(true))
        .filter_map(|agent| {
            Some(json!({
                "name": agent["name"].as_str()?,
                "description": agent["description"].as_str().unwrap_or(""),
                "mode": agent["mode"].as_str().unwrap_or(""),
            }))
        })
        .collect();
    let skills: Vec<Value> = skills
        .iter()
        .filter_map(|skill| {
            Some(json!({
                "id": skill["id"].as_str()?,
                "name": skill["name"].as_str()?,
                "description": skill["description"].as_str().unwrap_or(""),
            }))
        })
        .collect();
    Ok(Json(json!({ "agents": agents, "skills": skills })))
}

async fn forms(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Dsh {
        return Ok(Json(json!({ "forms": [] })));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    Ok(Json(json!({ "forms": client.forms(&id).await? })))
}

async fn reply_form(
    State(state): State<Arc<AppState>>,
    Path((harness, id, form_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness != Harness::Opencode {
        return Err(AppError::bad_request(
            "forms are only supported for OpenCode sessions",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let answer = body.get("answer").cloned().unwrap_or(body);
    client.reply_form(&id, &form_id, answer).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn processes_list() -> Json<Value> {
    Json(json!({ "processes": crate::harnesses::list() }))
}

#[derive(Deserialize)]
struct StopBody {
    pid: u32,
}

async fn processes_stop(Json(body): Json<StopBody>) -> Result<Json<Value>, AppError> {
    let process = crate::harnesses::stop(body.pid)?;
    Ok(Json(json!({ "stopped": process })))
}

#[derive(Deserialize)]
struct StartBody {
    target: String,
}

async fn processes_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<StartBody>,
) -> Result<Json<Value>, AppError> {
    match body.target.as_str() {
        "dsh-web" => {
            crate::harnesses::start_dsh_web(&state.config.dsh_home)?;
            Ok(Json(json!({
                "started": true,
                "note": "dsh web started headless; restart Unifia to reconnect goal and model controls",
            })))
        }
        other => Err(AppError::bad_request(format!("unknown target '{other}'"))),
    }
}

async fn nodes_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "nodes": state.nodes.list() }))
}

#[derive(Deserialize)]
struct JoinBody {
    name: Option<String>,
    url: String,
    token: Option<String>,
}

async fn nodes_join(
    State(state): State<Arc<AppState>>,
    Json(body): Json<JoinBody>,
) -> Result<Json<Value>, AppError> {
    let node = state
        .nodes
        .join(
            body.name.as_deref(),
            &body.url,
            body.token.as_deref().unwrap_or(""),
        )
        .await?;
    Ok(Json(json!({ "node": node })))
}

async fn nodes_remove(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Result<Json<Value>, AppError> {
    if !state.nodes.remove(&name)? {
        return Err(AppError::not_found(format!("unknown node '{name}'")));
    }
    Ok(Json(json!({ "removed": true })))
}

/// Transparent proxy to a registered node: `/remote/<node>/api/<path>`.
/// The master's own auth already guarded this route; the node token is
/// injected here so it never reaches the browser.
async fn proxy_node(
    State(state): State<Arc<AppState>>,
    Path((node, path)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Result<Response, AppError> {
    let target = state
        .nodes
        .get(&node)
        .ok_or_else(|| AppError::not_found(format!("unknown node '{node}'")))?;
    let mut url = format!("{}/api/{}", target.url.trim_end_matches("/"), path);
    if let Some(query) = query.filter(|query| !query.is_empty()) {
        url.push('?');
        url.push_str(&query);
    }
    let method = reqwest::Method::from_bytes(method.as_str().as_bytes())
        .map_err(|_| AppError::bad_request("unsupported method"))?;
    let mut request = state.nodes.http().request(method, &url).header(
        reqwest::header::COOKIE,
        format!("unifia_token={}", target.token),
    );
    for name in [header::CONTENT_TYPE, header::ACCEPT] {
        if let Some(value) = headers.get(&name)
            && let Ok(text) = value.to_str()
        {
            request = request.header(name.as_str(), text);
        }
    }
    if !body.is_empty() {
        request = request.body(body);
    }
    let upstream = request.send().await.map_err(|err| {
        AppError::bad_gateway(format!("node '{node}' unreachable: {}", error_chain(&err)))
    })?;
    let status = upstream.status();
    let content_type = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .cloned();
    let stream = upstream
        .bytes_stream()
        .map(|chunk| chunk.map_err(std::io::Error::other));
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() =
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if let Some(content_type) = content_type
        && let Ok(value) = HeaderValue::from_bytes(content_type.as_bytes())
    {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

async fn subagents(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    let items = match harness {
        Harness::Opencode => match &state.opencode {
            Some(client) => client.children(&id).await?,
            None => Vec::new(),
        },
        Harness::Dsh => {
            let mut items = state.dsh.children(&id).await?;
            if let Some(web) = &state.dsh_web
                && let Ok(ids) = web.running_session_ids().await
            {
                for item in &mut items {
                    item.running = ids.contains(&item.id);
                }
            }
            items
        }
    };
    Ok(Json(json!({ "subagents": items })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelBody {
    id: String,
    provider: String,
    variant: Option<String>,
    effort: Option<String>,
}

fn selection(provider: &Value, model: &Value) -> Option<ModelSelection> {
    let provider = provider.as_str()?;
    let id = model.as_str()?;
    Some(ModelSelection {
        id: id.to_string(),
        provider: provider.to_string(),
        name: None,
        effort: None,
        efforts: Vec::new(),
        context_limit: None,
    })
}

async fn list_models(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let catalog = client.models().await?;
        let default = client.default_model().await.unwrap_or(Value::Null);
        let mut current = client.session_model(&id).await.unwrap_or(Value::Null);
        if current.is_null() {
            // Sessions that never picked a model follow the deployment default.
            current = default.clone();
        }
        let models: Vec<ModelOption> = catalog
            .iter()
            .filter_map(|m| {
                Some(ModelOption {
                    id: m["id"].as_str()?.to_string(),
                    provider: m["providerID"].as_str()?.to_string(),
                    name: m["name"]
                        .as_str()
                        .or_else(|| m["modelID"].as_str())
                        .unwrap_or("model")
                        .to_string(),
                    provider_name: None,
                    context_limit: m["limit"]["context"].as_u64(),
                    efforts: m["variants"]
                        .as_array()
                        .map(|variants| {
                            variants
                                .iter()
                                .filter_map(|v| v["id"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                })
            })
            .collect();
        let current = if current.is_null() {
            None
        } else {
            let model_id = current["id"].as_str().unwrap_or_default();
            let provider = current["providerID"].as_str().unwrap_or_default();
            let option = models
                .iter()
                .find(|m| m.id == model_id && m.provider == provider);
            Some(ModelSelection {
                id: model_id.to_string(),
                provider: provider.to_string(),
                name: option.map(|m| m.name.clone()),
                effort: current["variant"].as_str().map(str::to_string),
                efforts: option.map(|m| m.efforts.clone()).unwrap_or_default(),
                context_limit: option.and_then(|m| m.context_limit),
            })
        };
        let catalog = ModelCatalog {
            current,
            default: if default.is_null() {
                None
            } else {
                let model_id = default["id"].as_str().unwrap_or_default();
                let provider = default["providerID"].as_str().unwrap_or_default();
                Some(ModelSelection {
                    id: model_id.to_string(),
                    provider: provider.to_string(),
                    name: models
                        .iter()
                        .find(|m| m.id == model_id && m.provider == provider)
                        .map(|m| m.name.clone()),
                    effort: None,
                    efforts: Vec::new(),
                    context_limit: models
                        .iter()
                        .find(|m| m.id == model_id && m.provider == provider)
                        .and_then(|m| m.context_limit),
                })
            },
            models,
            live: true,
            detail: None,
        };
        return Ok(Json(json!(catalog)));
    }

    let meta = state.dsh.meta(&id).await?;
    let current = meta.model.as_ref().map(|m| ModelSelection {
        id: m["model"].as_str().unwrap_or_default().to_string(),
        provider: m["provider"].as_str().unwrap_or_default().to_string(),
        name: None,
        effort: m["reasoningEffort"].as_str().map(str::to_string),
        efforts: Vec::new(),
        context_limit: None,
    });
    let mut catalog = ModelCatalog {
        current,
        default: None,
        models: Vec::new(),
        live: false,
        detail: None,
    };
    match &state.dsh_web {
        Some(web) => match web.model_catalog().await {
            Ok(value) => {
                catalog.live = true;
                catalog.default =
                    selection(&value["default"]["provider"], &value["default"]["model"]);
                for group in value["groups"].as_array().into_iter().flatten() {
                    let provider = group["id"].as_str().unwrap_or_default().to_string();
                    let provider_name = group["name"].as_str().map(str::to_string);
                    for model in group["models"].as_array().into_iter().flatten() {
                        catalog.models.push(ModelOption {
                            context_limit: None,
                            id: model["id"].as_str().unwrap_or_default().to_string(),
                            provider: provider.clone(),
                            name: model["name"].as_str().unwrap_or_default().to_string(),
                            provider_name: provider_name.clone(),
                            efforts: model["reasoning"]["efforts"]
                                .as_array()
                                .map(|efforts| {
                                    efforts
                                        .iter()
                                        .filter_map(|e| e["id"].as_str().map(str::to_string))
                                        .collect()
                                })
                                .unwrap_or_default(),
                        });
                    }
                }
            }
            Err(err) => catalog.detail = Some(format!("{err:#}")),
        },
        None => catalog.detail = Some("dsh web is not running; models are read-only".to_string()),
    }
    // Resolve display name and efforts of the current model from the catalog.
    if let Some(current) = catalog.current.as_mut()
        && let Some(option) = catalog
            .models
            .iter()
            .find(|m| m.id == current.id && m.provider == current.provider)
    {
        current.efforts = option.efforts.clone();
        if current.name.is_none() {
            current.name = Some(option.name.clone());
        }
    }
    Ok(Json(json!(catalog)))
}

async fn switch_model(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<ModelBody>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let mut model = json!({ "id": body.id, "providerID": body.provider });
        if let Some(variant) = body.variant {
            model["variant"] = json!(variant);
        }
        client.set_model(&id, model).await?;
        return Ok(Json(json!({ "ok": true })));
    }
    let web = state
        .dsh_web
        .as_ref()
        .ok_or_else(|| AppError::unavailable("dsh web is not running; cannot change the model"))?;
    web.select_model(&id, &body.provider, &body.id, body.effort.as_deref())
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn abort_session(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    match harness {
        Harness::Opencode => {
            let client = state
                .opencode
                .as_ref()
                .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
            let session = client.session(&id).await?;
            client.interrupt(&id, &session.project).await?;
            Ok(Json(json!({ "ok": true })))
        }
        Harness::Dsh => {
            let ok = state.runner.abort(&id).await;
            if ok {
                state.bus.publish(HubEvent::SessionStatus {
                    harness: "dsh".to_string(),
                    session_id: id,
                    status: "idle".to_string(),
                    detail: Some("aborted".to_string()),
                });
            }
            Ok(Json(json!({ "ok": ok })))
        }
    }
}

#[derive(Deserialize)]
struct PermissionReplyBody {
    decision: String,
}

async fn reply_permission(
    State(state): State<Arc<AppState>>,
    Path((harness, id, request_id)): Path<(String, String, String)>,
    Json(body): Json<PermissionReplyBody>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness != Harness::Opencode {
        return Err(AppError::bad_request(
            "permission replies are only supported for OpenCode",
        ));
    }
    if !["once", "always", "reject"].contains(&body.decision.as_str()) {
        return Err(AppError::bad_request(
            "decision must be once, always or reject",
        ));
    }
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    client
        .reply_permission(&id, &request_id, &body.decision)
        .await?;
    Ok(Json(json!({ "ok": true })))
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

#[derive(Deserialize)]
struct McpQuery {
    directory: Option<String>,
}

/// MCP servers, resources and templates of the OpenCode deployment.
async fn mcp_catalog(
    State(state): State<Arc<AppState>>,
    Query(query): Query<McpQuery>,
) -> Result<Json<Value>, AppError> {
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let directory = query
        .directory
        .clone()
        .unwrap_or_else(|| state.config.default_project.clone());
    let servers = client.mcp_servers(Some(&directory)).await?;
    // A disconnected server must not hide the others' catalog.
    let (resources, templates) = client
        .mcp_resources(Some(&directory))
        .await
        .unwrap_or_default();
    Ok(Json(json!({
        "directory": directory,
        "servers": servers,
        "resources": resources,
        "templates": templates,
    })))
}

#[derive(Deserialize)]
struct NodePushBody {
    node: String,
}

/// A node reports activity; the master re-emits it so its UI can refresh.
async fn node_push(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<NodePushBody>,
) -> Result<StatusCode, AppError> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    let Some(name) = state.nodes.authorize(&body.node, token) else {
        return Err(AppError::new(
            StatusCode::UNAUTHORIZED,
            "unknown node or invalid token",
        ));
    };
    state.bus.publish(HubEvent::NodeChanged { server: name });
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
struct QrQuery {
    host: Option<String>,
    port: Option<u16>,
}

/// A scannable QR for the best access URL, opened from the tray icon.
async fn qr_page(
    State(state): State<Arc<AppState>>,
    Query(query): Query<QrQuery>,
) -> Result<Html<String>, AppError> {
    let host = query
        .host
        .or_else(|| crate::qr::candidate_hosts().into_iter().next())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = query.port.unwrap_or(state.config.port);
    let scheme = if state.config.tls_cert.is_some() {
        "https"
    } else {
        "http"
    };
    let mut url = format!("{scheme}://{host}:{port}");
    if let Some(token) = crate::config::public_token() {
        url = format!("{url}/?token={token}");
    }
    let svg = crate::qr::svg(&url)?;
    let template = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unifia - QR</title>
<style>
  :root { color-scheme: dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #151515; color: #e8e8e8;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  main { width: min(92vw, 420px); padding: 24px; text-align: center; }
  h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: .02em; }
  p { margin: 0 0 18px; color: #8f8f8f; font-size: 13px; }
  .card { padding: 16px; border-radius: 18px; background: #fff; box-shadow: 0 20px 60px rgba(0,0,0,.5); }
  .card svg { display: block; width: 100%; height: auto; }
  code {
    display: block; margin-top: 18px; padding: 10px 12px;
    border: 1px solid rgba(255,255,255,.14); border-radius: 10px; background: #0f0f0f;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px; word-break: break-all;
  }
</style>
</head>
<body>
<main>
  <h1>Unifia</h1>
  <p>Scan with your phone camera - Tailscale active for 100.x addresses</p>
  <div class="card">__SVG__</div>
  <code>__URL__</code>
</main>
</body>
</html>"#;
    Ok(Html(template.replace("__SVG__", &svg).replace(
        "__URL__",
        &url.replace('&', "&amp;").replace('"', "&quot;"),
    )))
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
        include_str!("../static/index.html"),
    )
}

async fn css(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/css; charset=utf-8",
        include_str!("../static/app.css"),
    )
}

async fn js(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/javascript; charset=utf-8",
        include_str!("../static/app.js"),
    )
}

async fn lib_js(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/javascript; charset=utf-8",
        include_str!("../static/lib.js"),
    )
}

async fn i18n_js(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "text/javascript; charset=utf-8",
        include_str!("../static/i18n.js"),
    )
}

async fn manifest(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "application/manifest+json",
        include_str!("../static/manifest.webmanifest"),
    )
}

async fn icon(headers: HeaderMap) -> Response {
    embedded_asset(
        &headers,
        "image/svg+xml",
        include_str!("../static/icon.svg"),
    )
}

/// The service worker itself: never cached, so updates are picked up.
async fn service_worker() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        include_str!("../static/sw.js"),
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
