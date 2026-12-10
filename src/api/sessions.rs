use super::*;

#[derive(Deserialize)]
pub(super) struct SessionListQuery {
    harness: Option<String>,
    project: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

pub(super) async fn list_sessions(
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
pub(super) struct UpdateSessionBody {
    title: Option<String>,
    archived: Option<bool>,
}

pub(super) async fn update_session(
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

pub(super) async fn delete_session(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    if Harness::parse(&harness) != Some(Harness::Opencode) {
        // A dsh draft lives only in the hub: dropping it touches no log.
        let dropped = state
            .drafts
            .lock()
            .expect("drafts poisoned")
            .remove(&id)
            .is_some();
        if dropped {
            return Ok(StatusCode::NO_CONTENT);
        }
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

pub(super) async fn list_worktrees(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let (client, project) = worktree_project(&state, &harness, &id).await?;
    let worktrees = client.worktrees(&project).await?;
    Ok(Json(json!({ "project": project, "worktrees": worktrees })))
}

#[derive(Deserialize)]
pub(super) struct WorktreeCreateBody {
    name: Option<String>,
    branch: Option<String>,
    directory: Option<String>,
}

pub(super) async fn create_worktree(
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
pub(super) struct WorktreeRemoveBody {
    directory: String,
    #[serde(default)]
    force: bool,
}

pub(super) async fn remove_worktree(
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
pub(super) struct SearchQuery {
    q: String,
    limit: Option<usize>,
}

/// One-line context around a match, on char boundaries.
pub(super) fn snippet(text: &str, at: usize, len: usize) -> String {
    let mut at = at.min(text.len());
    while at > 0 && !text.is_char_boundary(at) {
        at -= 1;
    }
    let mut start = at.saturating_sub(60);
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (at + len + 60).min(text.len());
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    let body = text[start..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(&body);
    if end < text.len() {
        out.push('…');
    }
    out
}

/// Full-text search over the recent OpenCode conversations (bounded: the
/// newest sessions, the last messages of each).
pub(super) async fn search_sessions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Value>, AppError> {
    let needle = query.q.trim().to_lowercase();
    if needle.len() < 2 {
        return Ok(Json(json!({ "results": [] })));
    }
    let limit = query.limit.unwrap_or(40).clamp(1, 100);
    let mut results = Vec::new();
    if let Some(client) = state.opencode.as_ref() {
        let mut sessions = client.list_sessions().await.unwrap_or_default();
        sessions.sort_by_key(|session| std::cmp::Reverse(session.updated_at));
        // The sessions are independent: fetch them concurrently and keep the
        // newest-first order afterwards.
        let mut fetched: Vec<_> =
            futures::stream::iter(sessions.into_iter().take(25).map(|session| {
                let client = client.clone();
                async move {
                    let messages = client
                        .session_messages_window(&session.id, &session.project, 50, None)
                        .await
                        .map(|(messages, _)| messages)
                        .unwrap_or_default();
                    (session, messages)
                }
            }))
            .buffer_unordered(8)
            .collect()
            .await;
        fetched.sort_by_key(|(session, _)| std::cmp::Reverse(session.updated_at));
        for (session, messages) in fetched {
            if results.len() >= limit {
                break;
            }
            for message in messages {
                if results.len() >= limit {
                    break;
                }
                let hit = message.parts.iter().find_map(|part| match part {
                    Part::Text { text } | Part::Reasoning { text } => {
                        text.to_lowercase().find(&needle).map(|at| (text, at))
                    }
                    _ => None,
                });
                let Some((text, at)) = hit else { continue };
                results.push(json!({
                    "harness": "opencode",
                    "sessionId": session.id,
                    "title": session.title,
                    "project": session.project,
                    "messageId": message.id,
                    "role": message.role,
                    "snippet": snippet(text, at, needle.len()),
                }));
            }
        }
    }
    Ok(Json(json!({ "results": results })))
}

#[derive(Deserialize)]
pub(super) struct DiffQuery {
    /// `turn` (default), `working`, `branch` or `committed`.
    mode: Option<String>,
    from: Option<String>,
    to: Option<String>,
    context: Option<String>,
    base: Option<String>,
}

pub(super) async fn session_diff(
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

pub(super) async fn session_detail(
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
                None => {
                    // A draft has no log yet: it is the empty composer for a
                    // session that will be created by the first prompt.
                    let draft = state
                        .drafts
                        .lock()
                        .expect("drafts poisoned")
                        .get(&id)
                        .cloned();
                    match draft {
                        Some(session) => Ok(Json(json!({
                            "session": session,
                            "messages": [],
                            "todos": [],
                            "has_more": false,
                        }))),
                        None => Err(AppError::not_found(format!("unknown dsh session '{id}'"))),
                    }
                }
            }
        }
    }
}

/// Model the UI selected for a dsh session (falls back to none = the patch default).
fn dsh_model(state: &AppState, id: &str) -> Option<Value> {
    state
        .dsh_models
        .lock()
        .expect("dsh models poisoned")
        .get(id)
        .cloned()
}

#[derive(Deserialize)]
pub(super) struct DetailQuery {
    limit: Option<usize>,
    before: Option<String>,
}

/// Latest todo list written through a todo tool in the conversation.
pub(super) fn todos_from_messages(messages: &[Message]) -> Vec<TodoItem> {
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
pub(super) struct CreateSessionBody {
    harness: String,
    project: String,
    title: Option<String>,
}

pub(super) async fn create_session(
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
pub(super) struct Attachment {
    #[serde(default)]
    pub(super) name: Option<String>,
    pub(super) mime: String,
    /// Base64 payload (without the `data:` prefix).
    pub(super) data: String,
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
pub(super) struct MessageBody {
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

pub(super) fn is_text_mime(mime: &str) -> bool {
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

pub(super) fn attachment_files(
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
pub(super) fn parse_command(text: &str) -> Option<(String, String)> {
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

pub(super) async fn send_message(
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
                        dsh_model(&state, &id),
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
                        dsh_model(&state, &id),
                    )?;
                }
            }
        }
    }
    Ok((StatusCode::ACCEPTED, Json(json!({ "ok": true }))))
}
pub(super) async fn commands(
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

pub(super) async fn mentions(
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

pub(super) async fn forms(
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

pub(super) async fn reply_form(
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
pub(super) async fn subagents(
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
pub(super) async fn abort_session(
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
pub(super) struct PermissionReplyBody {
    decision: String,
}

pub(super) async fn reply_permission(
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
