use super::*;

pub(super) async fn create_terminal(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Value>, AppError> {
    let client = state
        .opencode
        .as_ref()
        .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
    let id = client.open_pty(&state.config.default_project).await?;
    let ticket = client.pty_ticket(&id).await?;
    let ws_url = format!(
        "{}/api/pty/{id}/connect?ticket={ticket}&cursor=0",
        client.ws_base()
    );
    crate::terminal::bridge(state.terminals.clone(), id.clone(), ws_url);
    Ok(Json(json!({ "id": id })))
}

pub(super) async fn delete_terminal(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    if state.terminals.remove(&id)
        && let Some(client) = state.opencode.as_ref()
    {
        let _ = client.delete_pty(&id).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn terminal_events(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Sse<impl futures::Stream<Item = Result<Event, Infallible>>>, AppError> {
    let mut receiver = state
        .terminals
        .subscribe(&id)
        .ok_or_else(|| AppError::not_found("terminal not found"))?;
    let stream = async_stream::stream! {
        loop {
            match receiver.recv().await {
                Ok(text) => {
                    let data = serde_json::to_string(&json!({ "text": text })).unwrap_or_default();
                    yield Ok(Event::default().event("output").data(data));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

#[derive(Deserialize)]
pub(super) struct TerminalInput {
    text: String,
}

pub(super) async fn terminal_input(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<TerminalInput>,
) -> Result<StatusCode, AppError> {
    let input = state
        .terminals
        .input(&id)
        .ok_or_else(|| AppError::not_found("terminal not found"))?;
    input
        .send(body.text)
        .map_err(|_| AppError::unavailable("terminal closed"))?;
    Ok(StatusCode::ACCEPTED)
}

pub(super) async fn processes_list() -> Json<Value> {
    Json(json!({ "processes": crate::harnesses::list() }))
}

#[derive(Deserialize)]
pub(super) struct StopBody {
    pid: u32,
}

pub(super) async fn processes_stop(Json(body): Json<StopBody>) -> Result<Json<Value>, AppError> {
    let process = crate::harnesses::stop(body.pid)?;
    Ok(Json(json!({ "stopped": process })))
}

#[derive(Deserialize)]
pub(super) struct StartBody {
    target: String,
}

pub(super) async fn processes_start(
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

pub(super) async fn nodes_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "nodes": state.nodes.list() }))
}

#[derive(Deserialize)]
pub(super) struct JoinBody {
    name: Option<String>,
    url: String,
    token: Option<String>,
}

pub(super) async fn nodes_join(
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

pub(super) async fn nodes_remove(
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
pub(super) async fn proxy_node(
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
#[derive(Deserialize)]
pub(super) struct McpQuery {
    directory: Option<String>,
}

/// MCP servers, resources and templates of the OpenCode deployment.
pub(super) async fn mcp_catalog(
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
pub(super) struct NodePushBody {
    node: String,
}

/// A node reports activity; the master re-emits it so its UI can refresh.
pub(super) async fn node_push(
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
pub(super) struct QrQuery {
    host: Option<String>,
    port: Option<u16>,
}

/// A scannable QR for the best access URL, opened from the tray icon.
pub(super) async fn qr_page(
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
