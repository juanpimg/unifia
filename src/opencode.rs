//! Native OpenCode integration: talks to the real OpenCode v2 HTTP API.
//!
//! The hub attaches to the user's running OpenCode background service when one
//! is available (credentials live in OpenCode's own service files), and
//! otherwise supervises its own `opencode serve --stdio` child process.

use crate::config::Config;
use crate::events::EventBus;
use crate::model::{HubEvent, Message, Part, SessionSummary};
use anyhow::{Context, Result, anyhow, bail};
use futures::StreamExt;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex;

/// Session table snapshot: fetch time, sessions and the active map.
type SessionsCache = std::sync::Mutex<
    Option<(
        std::time::Instant,
        Vec<Value>,
        std::collections::HashSet<String>,
    )>,
>;

/// Optional pieces of one prompt.
pub struct PromptInput<'a> {
    pub text: &'a str,
    pub files: Vec<Value>,
    pub agents: Vec<Value>,
    pub skills: Vec<Value>,
    pub delivery: Option<&'a str>,
}

/// Keeps a hub-spawned OpenCode server alive for as long as the hub runs.
struct SupervisedChild {
    child: Child,
    /// Held open on purpose: `opencode serve --stdio` exits on stdin EOF.
    _stdin: ChildStdin,
}

pub struct OpenCodeClient {
    base: String,
    password: String,
    http: reqwest::Client,
    child: Mutex<Option<SupervisedChild>>,
    /// Short-lived cache of the session table and the active map.
    sessions_cache: SessionsCache,
    managed: bool,
    version: Option<String>,
}

impl OpenCodeClient {
    /// Attach to the running OpenCode service, or supervise a private one.
    pub async fn connect(config: &Config) -> Result<Arc<Self>> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .context("building HTTP client")?;

        if let Some(url) = &config.opencode_url {
            let password = config.opencode_password.clone().unwrap_or_default();
            let client = Self {
                base: normalize_base(url),
                password,
                http,
                child: Mutex::new(None),
                sessions_cache: std::sync::Mutex::new(None),
                managed: false,
                version: None,
            };
            let info = client
                .request(reqwest::Method::GET, "/api/info", None, None)
                .await?;
            let version = info["version"].as_str().map(str::to_string);
            return Ok(Arc::new(Self { version, ..client }));
        }

        // 1. Try the user's already-running background service.
        if let Some((url, password)) = discover_service() {
            let client = Self {
                base: normalize_base(&url),
                password,
                http: http.clone(),
                child: Mutex::new(None),
                sessions_cache: std::sync::Mutex::new(None),
                managed: false,
                version: None,
            };
            match client
                .request(reqwest::Method::GET, "/api/info", None, None)
                .await
            {
                Ok(info) => {
                    let version = info["version"].as_str().map(str::to_string);
                    tracing::info!("attached to running OpenCode service at {}", client.base);
                    return Ok(Arc::new(Self { version, ..client }));
                }
                Err(err) => {
                    tracing::warn!(
                        "OpenCode service discovery failed ({err:#}); spawning a private server"
                    );
                }
            }
        }

        // 2. Supervise our own server.
        let password: String = {
            use rand::Rng;
            let mut rng = rand::thread_rng();
            (0..32)
                .map(|_| {
                    const ALPHABET: &[u8] =
                        b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
                    ALPHABET[rng.r#gen_range(0..ALPHABET.len())] as char
                })
                .collect()
        };
        let mut child = Command::new(opencode_binary())
            .args(["serve", "--stdio", "--port", "0", "--hostname", "127.0.0.1"])
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("spawning `opencode serve` (is the opencode CLI on PATH?)")?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("opencode stdin missing"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("opencode stdout missing"))?;
        let mut lines = BufReader::new(stdout).lines();
        let line = tokio::time::timeout(Duration::from_secs(30), lines.next_line())
            .await
            .context("timed out waiting for `opencode serve` to start")?
            .context("reading `opencode serve` output")?
            .ok_or_else(|| anyhow!("`opencode serve` exited before announcing its URL"))?;
        let announce: Value = serde_json::from_str(&line)
            .with_context(|| format!("unexpected `opencode serve` output: {line}"))?;
        let url = announce["url"]
            .as_str()
            .ok_or_else(|| anyhow!("`opencode serve` did not announce a URL"))?
            .to_string();

        // Drain the remaining stdout so the pipe never fills up.
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

        let client = Self {
            base: normalize_base(&url),
            password,
            http,
            child: Mutex::new(Some(SupervisedChild {
                child,
                _stdin: stdin,
            })),
            sessions_cache: std::sync::Mutex::new(None),
            managed: true,
            version: None,
        };

        // Wait for the API to become reachable.
        let mut last_err = None;
        for _ in 0..50 {
            match client
                .request(reqwest::Method::GET, "/api/info", None, None)
                .await
            {
                Ok(info) => {
                    let version = info["version"].as_str().map(str::to_string);
                    tracing::info!(
                        "supervising OpenCode server at {} ({:?})",
                        client.base,
                        version
                    );
                    return Ok(Arc::new(Self { version, ..client }));
                }
                Err(err) => {
                    last_err = Some(err);
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("OpenCode server did not become ready")))
            .context("OpenCode server did not become ready")
    }

    pub fn managed(&self) -> bool {
        self.managed
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }

    pub async fn shutdown(&self) {
        let mut guard = self.child.lock().await;
        if let Some(mut supervised) = guard.take() {
            let _ = supervised.child.start_kill();
            let _ = supervised.child.wait().await;
        }
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        directory: Option<&str>,
        body: Option<Value>,
    ) -> Result<Value> {
        let mut req = self
            .http
            .request(method.clone(), format!("{}{}", self.base, path))
            .basic_auth("opencode", Some(&self.password))
            // A hung server must not hang the UI forever. The SSE stream is
            // opened elsewhere (not through this helper), so it stays open.
            .timeout(Duration::from_secs(60));
        if let Some(dir) = directory {
            req = req.header("x-opencode-directory", dir);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.context("OpenCode request failed")?;
        let status = resp.status();
        let bytes = resp.bytes().await.context("reading OpenCode response")?;
        if !status.is_success() {
            bail!(
                "OpenCode {method} {path} -> {status}: {}",
                String::from_utf8_lossy(&bytes)
            );
        }
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).context("parsing OpenCode response")
    }

    pub async fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let (items, active_ids) = self.sessions_and_active().await?;
        Ok(root_sessions_with_running(&items, &active_ids))
    }

    /// Every session plus the set of sessions currently executing.
    async fn sessions_and_active(&self) -> Result<(Vec<Value>, std::collections::HashSet<String>)> {
        // The list is hot (drawer refreshes, subagents, projects) and every
        // call transfers the full session table, so cache it briefly.
        {
            let cache = self.sessions_cache.lock().expect("sessions cache poisoned");
            if let Some((at, items, active)) = cache.as_ref()
                && at.elapsed() < Duration::from_secs(2)
            {
                return Ok((items.clone(), active.clone()));
            }
        }
        let sessions = async {
            let mut items = Vec::new();
            let mut cursor: Option<String> = None;
            // Every page is 1000 sessions; the cursor keeps the whole history
            // reachable as the database grows.
            for _ in 0..50 {
                let path = match &cursor {
                    Some(cursor) => format!("/api/session?limit=1000&cursor={cursor}"),
                    None => "/api/session?limit=1000&order=desc".to_string(),
                };
                let page = self
                    .request(reqwest::Method::GET, &path, None, None)
                    .await?;
                if let Some(data) = page["data"].as_array() {
                    items.extend(data.iter().cloned());
                }
                match page["cursor"]["next"].as_str() {
                    Some(next) if !next.is_empty() && Some(next) != cursor.as_deref() => {
                        cursor = Some(next.to_string())
                    }
                    _ => break,
                }
            }
            Ok::<_, anyhow::Error>(items)
        };
        let active = self.request(reqwest::Method::GET, "/api/session/active", None, None);
        let (sessions, active) = tokio::join!(sessions, active);
        let items = sessions?;
        // The active map is authoritative for "is an agent working"; if it is
        // unavailable (older server), fall back to no running sessions.
        let active_ids: std::collections::HashSet<String> = match active {
            Ok(value) => value["data"]
                .as_object()
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default(),
            Err(err) => {
                tracing::warn!("OpenCode active-session map unavailable: {err:#}");
                Default::default()
            }
        };
        {
            let mut cache = self.sessions_cache.lock().expect("sessions cache poisoned");
            *cache = Some((std::time::Instant::now(), items.clone(), active_ids.clone()));
        }
        Ok((items, active_ids))
    }

    /// Subagent sessions (direct or nested descendants) of a parent session.
    pub async fn children(&self, parent_id: &str) -> Result<Vec<crate::model::SubagentInfo>> {
        let (items, active) = self.sessions_and_active().await?;
        let parents: std::collections::HashMap<&str, &str> = items
            .iter()
            .filter_map(|v| Some((v["id"].as_str()?, v["parentID"].as_str()?)))
            .collect();
        let mut out = Vec::new();
        for v in &items {
            let Some(id) = v["id"].as_str() else { continue };
            if v["parentID"].is_null() {
                continue;
            }
            // Walk up to see whether this session descends from the parent.
            let mut current = id;
            let mut descends = false;
            for _ in 0..64 {
                match parents.get(current).copied() {
                    Some(parent) if parent == parent_id => {
                        descends = true;
                        break;
                    }
                    Some(parent) => current = parent,
                    None => break,
                }
            }
            if !descends {
                continue;
            }
            // Running if this session or any of its own descendants is active.
            let running = items.iter().any(|other| {
                let Some(other_id) = other["id"].as_str() else {
                    return false;
                };
                if !active.contains(other_id) {
                    return false;
                }
                let mut cursor = other_id;
                for _ in 0..64 {
                    if cursor == id {
                        return true;
                    }
                    match parents.get(cursor).copied() {
                        Some(parent) => cursor = parent,
                        None => return false,
                    }
                }
                false
            });
            let Some(summary) = session_summary(v) else {
                continue;
            };
            out.push(crate::model::SubagentInfo {
                id: summary.id,
                harness: "opencode",
                title: summary.title,
                agent: v["agent"].as_str().map(str::to_string),
                running,
                created_at: summary.created_at,
                updated_at: summary.updated_at,
            });
        }
        out.sort_by_key(|s| (!s.running, std::cmp::Reverse(s.updated_at)));
        Ok(out)
    }

    /// Routable models from the OpenCode catalog.
    pub async fn models(&self) -> Result<Vec<Value>> {
        let v = self
            .request(reqwest::Method::GET, "/api/model", None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    /// The deployment default model: {id, providerID, name, …}.
    pub async fn default_model(&self) -> Result<Value> {
        let v = self
            .request(reqwest::Method::GET, "/api/model/default", None, None)
            .await?;
        Ok(v["data"].clone())
    }

    /// The model a session currently uses: {id, providerID, variant?}.
    pub async fn session_model(&self, id: &str) -> Result<Value> {
        let v = self
            .request(
                reqwest::Method::GET,
                &format!("/api/session/{id}"),
                None,
                None,
            )
            .await?;
        Ok(v["data"]["model"].clone())
    }

    pub async fn set_model(&self, id: &str, model: Value) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{id}/model"),
            None,
            Some(json!({ "model": model })),
        )
        .await?;
        Ok(())
    }

    pub async fn session_messages(
        &self,
        session_id: &str,
        directory: &str,
    ) -> Result<Vec<Message>> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..50 {
            // OpenCode rejects `cursor` combined with `order`, so only the
            // first page is ordered.
            let path = match &cursor {
                Some(c) => format!("/api/session/{session_id}/message?limit=200&cursor={c}"),
                None => format!("/api/session/{session_id}/message?limit=200&order=asc"),
            };
            let v = self
                .request(reqwest::Method::GET, &path, Some(directory), None)
                .await?;
            if let Some(items) = v["data"].as_array() {
                out.extend(items.iter().filter_map(message_from_value));
            }
            match v["cursor"]["next"].as_str() {
                Some(next) if !next.is_empty() => cursor = Some(next.to_string()),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Base URL for WebSocket connects (ws:// or wss://).
    pub fn ws_base(&self) -> String {
        if let Some(rest) = self.base.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = self.base.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            self.base.clone()
        }
    }

    /// Open an interactive shell PTY and return its id.
    pub async fn open_pty(&self, cwd: &str) -> Result<String> {
        let created = self
            .request(
                reqwest::Method::POST,
                "/api/pty",
                None,
                Some(json!({
                    "command": "bash",
                    "args": ["-i"],
                    "title": "Unifia terminal",
                    "cwd": cwd,
                    "env": {},
                })),
            )
            .await?;
        created["data"]["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("OpenCode did not return a PTY id"))
    }

    pub async fn delete_pty(&self, id: &str) -> Result<()> {
        self.request(
            reqwest::Method::DELETE,
            &format!("/api/pty/{id}"),
            None,
            None,
        )
        .await?;
        Ok(())
    }

    /// Short-lived single-use ticket for the PTY WebSocket. OpenCode only
    /// issues it to requests carrying its own internal ticket header.
    pub async fn pty_ticket(&self, id: &str) -> Result<String> {
        let resp = self
            .http
            .post(format!("{}/api/pty/{id}/connect-token", self.base))
            .basic_auth("opencode", Some(&self.password))
            .header("x-opencode-ticket", "1")
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .context("OpenCode request failed")?;
        let status = resp.status();
        let bytes = resp.bytes().await.context("reading OpenCode response")?;
        if !status.is_success() {
            bail!(
                "OpenCode POST /api/pty/{id}/connect-token -> {status}: {}",
                String::from_utf8_lossy(&bytes)
            );
        }
        let value: Value = serde_json::from_slice(&bytes).context("parsing OpenCode response")?;
        value["data"]["ticket"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("OpenCode did not return a PTY ticket"))
    }

    /// Projects known to OpenCode: {id, canonical, vcs, …}.
    pub async fn projects(&self) -> Result<Vec<Value>> {
        let v = self
            .request(reqwest::Method::GET, "/api/project", None, None)
            .await?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    /// Git worktrees of a project (the main directory is always listed).
    pub async fn worktrees(&self, project_id: &str) -> Result<Vec<Value>> {
        let v = self
            .request(
                reqwest::Method::GET,
                &format!("/api/worktree?projectID={}", encode_component(project_id)),
                None,
                None,
            )
            .await?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    pub async fn create_worktree(&self, body: Value) -> Result<Value> {
        self.request(reqwest::Method::POST, "/api/worktree", None, Some(body))
            .await
    }

    pub async fn remove_worktree(&self, body: Value) -> Result<()> {
        self.request(reqwest::Method::DELETE, "/api/worktree", None, Some(body))
            .await?;
        Ok(())
    }

    /// MCP servers configured for a directory, with their status.
    pub async fn mcp_servers(&self, directory: Option<&str>) -> Result<Vec<Value>> {
        let path = match directory {
            Some(directory) => format!(
                "/api/mcp?location%5Bdirectory%5D={}",
                encode_component(directory)
            ),
            None => "/api/mcp".to_string(),
        };
        let v = self
            .request(reqwest::Method::GET, &path, None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    /// Resources and resource templates exposed by the connected MCP servers.
    pub async fn mcp_resources(&self, directory: Option<&str>) -> Result<(Vec<Value>, Vec<Value>)> {
        let path = match directory {
            Some(directory) => format!(
                "/api/mcp/resource?location%5Bdirectory%5D={}",
                encode_component(directory)
            ),
            None => "/api/mcp/resource".to_string(),
        };
        let v = self
            .request(reqwest::Method::GET, &path, None, None)
            .await?;
        Ok((
            v["data"]["resources"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
            v["data"]["templates"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
        ))
    }

    /// File diffs of a session turn (or a range of turns).
    pub async fn session_diff(
        &self,
        id: &str,
        from: Option<&str>,
        to: Option<&str>,
        context: Option<&str>,
    ) -> Result<Vec<Value>> {
        let mut path = format!("/api/session/{id}/diff");
        let mut separator = '?';
        for (name, value) in [("from", from), ("to", to), ("context", context)] {
            if let Some(value) = value {
                path.push_str(&format!("{separator}{name}={}", encode_component(value)));
                separator = '&';
            }
        }
        let v = self
            .request(reqwest::Method::GET, &path, None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    /// Git diff of a directory: working tree, branch or committed range.
    pub async fn vcs_diff(
        &self,
        directory: Option<&str>,
        mode: &str,
        base: Option<&str>,
        context: Option<&str>,
    ) -> Result<Vec<Value>> {
        let mut path = format!(
            "/api/vcs/diff?mode={}&untracked=files",
            encode_component(mode)
        );
        if let Some(directory) = directory {
            path.push_str(&format!(
                "&location%5Bdirectory%5D={}",
                encode_component(directory)
            ));
        }
        for (name, value) in [("base", base), ("context", context)] {
            if let Some(value) = value {
                path.push_str(&format!("&{name}={}", encode_component(value)));
            }
        }
        let v = self
            .request(reqwest::Method::GET, &path, None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    pub async fn update_session(&self, id: &str, body: Value) -> Result<()> {
        self.request(
            reqwest::Method::PATCH,
            &format!("/api/session/{id}"),
            None,
            Some(body),
        )
        .await?;
        Ok(())
    }

    pub async fn delete_session(&self, id: &str) -> Result<()> {
        self.request(
            reqwest::Method::DELETE,
            &format!("/api/session/{id}"),
            None,
            None,
        )
        .await?;
        Ok(())
    }

    pub async fn session(&self, id: &str) -> Result<SessionSummary> {
        let path = format!("/api/session/{id}");
        let detail = self.request(reqwest::Method::GET, &path, None, None);
        let active = self.request(reqwest::Method::GET, "/api/session/active", None, None);
        let (detail, active) = tokio::join!(detail, active);
        let mut summary = session_summary(&detail?["data"])
            .ok_or_else(|| anyhow!("OpenCode returned an invalid session"))?;
        if let Ok(active) = active {
            summary.running = active["data"]
                .as_object()
                .map(|map| map.contains_key(id))
                .unwrap_or(false);
        }
        Ok(summary)
    }

    /// Latest `limit` messages in chronological order plus the cursor for
    /// the next older page.
    pub async fn session_messages_window(
        &self,
        session_id: &str,
        directory: &str,
        limit: usize,
        before: Option<&str>,
    ) -> Result<(Vec<Message>, Option<String>)> {
        let path = match before {
            Some(cursor) => {
                format!("/api/session/{session_id}/message?limit={limit}&cursor={cursor}")
            }
            None => format!("/api/session/{session_id}/message?limit={limit}&order=desc"),
        };
        let v = self
            .request(reqwest::Method::GET, &path, Some(directory), None)
            .await?;
        let mut messages: Vec<Message> = v["data"]
            .as_array()
            .map(|items| items.iter().filter_map(message_from_value).collect())
            .unwrap_or_default();
        messages.reverse();
        Ok((messages, v["cursor"]["next"].as_str().map(str::to_string)))
    }

    pub async fn create_session(&self, project: &str, title: &str) -> Result<SessionSummary> {
        let v = self
            .request(
                reqwest::Method::POST,
                "/api/session",
                Some(project),
                Some(json!({ "title": title, "location": { "directory": project } })),
            )
            .await?;
        session_summary(&v["data"]).ok_or_else(|| anyhow!("OpenCode returned an invalid session"))
    }

    pub async fn prompt(
        &self,
        session_id: &str,
        directory: &str,
        input: PromptInput<'_>,
    ) -> Result<()> {
        let PromptInput {
            text,
            files,
            agents,
            skills,
            delivery,
        } = input;
        let mut body = json!({ "text": text });
        if !files.is_empty() {
            body["files"] = json!(files);
        }
        if !agents.is_empty() {
            body["agents"] = json!(agents);
        }
        if !skills.is_empty() {
            body["skills"] = json!(skills);
        }
        if let Some(delivery) = delivery {
            body["delivery"] = json!(delivery);
        }
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/prompt"),
            Some(directory),
            Some(body),
        )
        .await?;
        Ok(())
    }

    /// Run a session command (`/name args`) instead of a prompt.
    pub async fn run_command(&self, session_id: &str, name: &str, text: &str) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/command"),
            None,
            Some(json!({ "name": name, "text": text })),
        )
        .await?;
        Ok(())
    }

    pub async fn commands(&self) -> Result<Vec<Value>> {
        let v = self
            .request(reqwest::Method::GET, "/api/command", None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    pub async fn agents(&self) -> Result<Vec<Value>> {
        let v = self
            .request(reqwest::Method::GET, "/api/agent", None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    pub async fn skills(&self) -> Result<Vec<Value>> {
        let v = self
            .request(reqwest::Method::GET, "/api/skill", None, None)
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    /// Pending tool forms of a session.
    pub async fn forms(&self, session_id: &str) -> Result<Vec<Value>> {
        let v = self
            .request(
                reqwest::Method::GET,
                &format!("/api/session/{session_id}/form"),
                None,
                None,
            )
            .await?;
        Ok(v["data"].as_array().cloned().unwrap_or_default())
    }

    pub async fn reply_form(&self, session_id: &str, form_id: &str, answer: Value) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/form/{form_id}/reply"),
            None,
            Some(json!({ "answer": answer })),
        )
        .await?;
        Ok(())
    }

    pub async fn interrupt(&self, session_id: &str, directory: &str) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/interrupt"),
            Some(directory),
            Some(json!({})),
        )
        .await?;
        Ok(())
    }

    /// Current goal of a session, read from the built-in `opencode.goal`
    /// plugin (same state the OpenCode UI shows).
    pub async fn goal(&self, session_id: &str) -> Result<Option<Value>> {
        let v = self
            .request(
                reqwest::Method::POST,
                "/api/rpc/opencode.goal/get",
                None,
                Some(json!({ "input": { "sessionID": session_id } })),
            )
            .await?;
        Ok(v["output"].as_object().map(|_| v["output"].clone()))
    }

    /// Drive the `/goal` session command: an objective, or pause/resume/clear.
    pub async fn goal_command(&self, session_id: &str, text: &str) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/command"),
            None,
            Some(json!({ "name": "goal", "text": text })),
        )
        .await?;
        Ok(())
    }

    pub async fn reply_permission(
        &self,
        session_id: &str,
        request_id: &str,
        decision: &str,
    ) -> Result<()> {
        self.request(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/permission/{request_id}/reply"),
            None,
            Some(json!({ "decision": decision })),
        )
        .await?;
        Ok(())
    }

    /// Subscribe to the global OpenCode SSE stream.
    async fn event_stream(&self) -> Result<impl futures::Stream<Item = String>> {
        let resp = self
            .http
            .get(format!("{}/api/event", self.base))
            .basic_auth("opencode", Some(&self.password))
            .send()
            .await
            .context("connecting to OpenCode event stream")?;
        if !resp.status().is_success() {
            bail!("OpenCode event stream -> {}", resp.status());
        }
        Ok(sse_frames(resp))
    }
}

/// Reconnect the OpenCode event stream forever, normalizing events onto the bus.
pub fn spawn_event_listener(client: Arc<OpenCodeClient>, bus: Arc<EventBus>) {
    tokio::spawn(async move {
        let mut backoff = Duration::from_secs(2);
        loop {
            match client.event_stream().await {
                Ok(stream) => {
                    backoff = Duration::from_secs(2);
                    let mut stream = std::pin::pin!(stream);
                    while let Some(data) = stream.next().await {
                        if let Ok(value) = serde_json::from_str::<Value>(&data) {
                            for event in normalize_event(&value) {
                                bus.publish(event);
                            }
                        }
                    }
                    tracing::warn!("OpenCode event stream ended; reconnecting");
                }
                Err(err) => {
                    tracing::warn!("OpenCode event stream unavailable: {err:#}");
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    });
}

/// Percent-encode a query value (RFC 3986 unreserved characters stay).
fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn normalize_base(url: &str) -> String {
    let url = url.trim_end_matches('/');
    url.replace("://0.0.0.0", "://127.0.0.1")
        .replace("://[::]", "://127.0.0.1")
}

fn opencode_binary() -> String {
    std::env::var("UNIFIA_OPENCODE_BIN").unwrap_or_else(|_| "opencode".to_string())
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Read the running OpenCode service URL and password from its own state files.
fn discover_service() -> Option<(String, String)> {
    let runtime = home().join(".local/state/opencode/service.json");
    let settings = home().join(".config/opencode/service.json");
    let runtime: Value = std::fs::read(&runtime)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())?;
    let url = runtime["url"].as_str()?.to_string();
    let password = runtime["password"]
        .as_str()
        .map(str::to_string)
        .or_else(|| {
            let settings: Value = std::fs::read(&settings)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())?;
            settings["password"].as_str().map(str::to_string)
        })?;
    Some((url, password))
}

fn session_summary(v: &Value) -> Option<SessionSummary> {
    let id = v["id"].as_str()?.to_string();
    let time = &v["time"];
    let title = v["title"]
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("(untitled session)")
        .to_string();
    Some(SessionSummary {
        id,
        harness: "opencode",
        project: v["location"]["directory"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        title,
        created_at: time["created"].as_i64().unwrap_or_default(),
        updated_at: time["updated"].as_i64().unwrap_or_default(),
        running: false,
        draft: false,
    })
}

/// Root (main) sessions only, with `running` set when the session or any of
/// its subagent descendants is active. Subagent sessions are never listed:
/// they appear inside their parent conversation as tool calls.
fn root_sessions_with_running(
    items: &[Value],
    active: &std::collections::HashSet<String>,
) -> Vec<SessionSummary> {
    let parents: std::collections::HashMap<&str, Option<&str>> = items
        .iter()
        .filter_map(|v| {
            let id = v["id"].as_str()?;
            Some((id, v["parentID"].as_str()))
        })
        .collect();
    let mut running_roots: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for id in active {
        let mut current = id.as_str();
        // Walk up to the root session; bounded to defend against cycles.
        for _ in 0..64 {
            match parents.get(current).copied().flatten() {
                Some(parent) => current = parent,
                None => break,
            }
        }
        running_roots.insert(current);
    }
    let mut out: Vec<SessionSummary> = items
        .iter()
        .filter(|v| v["parentID"].is_null())
        .filter_map(session_summary)
        .map(|mut summary| {
            summary.running = running_roots.contains(summary.id.as_str());
            summary
        })
        .collect();
    out.sort_by_key(|s| (!s.running, std::cmp::Reverse(s.updated_at)));
    out
}

/// Inline image payloads larger than this are not shipped to the browser.
const MAX_INLINE_IMAGE: usize = 8 * 1024 * 1024;

/// `data:<mime>;base64,<data>` for attachments small enough to render.
fn inline_data_uri(data: &Value, mime: Option<&str>) -> Option<String> {
    let encoded = data.as_str()?;
    let mime = mime?;
    if encoded.is_empty() || encoded.len() > MAX_INLINE_IMAGE {
        return None;
    }
    Some(format!("data:{mime};base64,{encoded}"))
}

fn text_of(content: &Value) -> String {
    content
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|c| c["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn message_from_value(v: &Value) -> Option<Message> {
    let id = v["id"].as_str()?.to_string();
    let kind = v["type"].as_str().unwrap_or_default();
    let created_at = v["time"]["created"].as_i64().unwrap_or_default();
    let mut parts = Vec::new();
    let role = match kind {
        "user" => {
            // Persisted user messages carry `text` at the top level
            // (Session.Message.User); `payload.text` is the inbox shape.
            if let Some(text) = v["text"]
                .as_str()
                .or_else(|| v["metadata"]["displayText"].as_str())
                .or_else(|| v["payload"]["text"].as_str())
                && !text.is_empty()
            {
                parts.push(Part::Text {
                    text: text.to_string(),
                });
            }
            for file in v["files"].as_array().into_iter().flatten() {
                let mime = file["mime"].as_str().map(str::to_string);
                let data_uri = inline_data_uri(&file["data"], mime.as_deref());
                let path = file["name"]
                    .as_str()
                    .or(file["mention"]["path"].as_str())
                    .or(file["source"]["uri"].as_str())
                    .or(file["source"].as_str())
                    .or(mime.as_deref())
                    .unwrap_or("attachment")
                    .to_string();
                parts.push(Part::File {
                    path,
                    text: file["description"].as_str().unwrap_or_default().to_string(),
                    mime,
                    data_uri,
                });
            }
            "user"
        }
        "assistant" => {
            for part in v["content"].as_array().into_iter().flatten() {
                match part["type"].as_str() {
                    Some("text") => {
                        if let Some(text) = part["text"].as_str()
                            && !text.is_empty()
                        {
                            parts.push(Part::Text {
                                text: text.to_string(),
                            });
                        }
                    }
                    Some("reasoning") => {
                        if let Some(text) = part["text"].as_str()
                            && !text.is_empty()
                        {
                            parts.push(Part::Reasoning {
                                text: text.to_string(),
                            });
                        }
                    }
                    Some("tool") => parts.push(tool_part(part)),
                    _ => {}
                }
            }
            "assistant"
        }
        "shell" => {
            let command = v["command"].as_str().unwrap_or_default();
            let output = v["output"]["output"].as_str().unwrap_or_default();
            parts.push(Part::Text {
                text: format!("$ {command}\n{output}"),
            });
            "tool"
        }
        // System/developer messages are harness context (tool catalogs,
        // reminders), not conversation: keep them out of the chat.
        _ => return None,
    };
    if parts.is_empty() {
        return None;
    }
    Some(Message {
        id,
        role: role.to_string(),
        created_at,
        parts,
    })
}

fn tool_part(v: &Value) -> Part {
    let state = &v["state"];
    let status = state["status"].as_str().unwrap_or("running").to_string();
    let output = {
        let content = text_of(&state["content"]);
        if let Some(err) = state.get("error") {
            let message = err["message"].as_str().unwrap_or("tool failed");
            Some(format!("{content}\n{message}").trim().to_string())
        } else if content.is_empty() {
            None
        } else {
            Some(content)
        }
    };
    let files: Vec<crate::model::FileRef> = state["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["type"].as_str() == Some("file"))
        .map(|c| {
            let uri = c["uri"].as_str().unwrap_or_default();
            let data_uri = uri.starts_with("data:").then(|| uri.to_string());
            crate::model::FileRef {
                path: c["name"]
                    .as_str()
                    .or_else(|| if data_uri.is_some() { None } else { Some(uri) })
                    .or_else(|| c["mime"].as_str())
                    .unwrap_or("file")
                    .to_string(),
                mime: c["mime"].as_str().map(str::to_string),
                data_uri,
            }
        })
        .collect();
    Part::Tool {
        call_id: v["id"].as_str().unwrap_or_default().to_string(),
        name: v["name"].as_str().unwrap_or("tool").to_string(),
        status,
        input: if state["input"].is_null() {
            None
        } else {
            Some(state["input"].clone())
        },
        output,
        metadata: if state["metadata"].is_null() {
            None
        } else {
            Some(state["metadata"].clone())
        },
        files,
    }
}

fn infer_tool_name(input: &Value) -> &'static str {
    if input.get("command").is_some() {
        "shell"
    } else if input.get("filePath").is_some() || input.get("path").is_some() {
        "file"
    } else if input.get("pattern").is_some() {
        "search"
    } else {
        "tool"
    }
}

/// Map one real OpenCode v2 SSE event onto zero or more hub events.
fn normalize_event(v: &Value) -> Vec<HubEvent> {
    let Some(kind) = v["type"].as_str() else {
        return Vec::new();
    };
    let data = &v["data"];
    let Some(session_id) = data["sessionID"].as_str() else {
        return Vec::new();
    };
    let harness = "opencode".to_string();
    let message_id = data["assistantMessageID"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let event = match kind {
        "session.created" | "session.renamed" | "session.updated" => HubEvent::SessionUpdated {
            harness,
            session_id: session_id.to_string(),
            title: data["title"]
                .as_str()
                .or_else(|| data["session"]["title"].as_str())
                .unwrap_or_default()
                .to_string(),
        },
        "session.text.started" | "session.reasoning.started" => HubEvent::MessageStarted {
            harness,
            session_id: session_id.to_string(),
            message_id,
            role: "assistant".to_string(),
        },
        "session.text.delta" => HubEvent::MessageDelta {
            harness,
            session_id: session_id.to_string(),
            message_id,
            part: "text".to_string(),
            delta: data["delta"].as_str().unwrap_or_default().to_string(),
        },
        "session.reasoning.delta" => HubEvent::MessageDelta {
            harness,
            session_id: session_id.to_string(),
            message_id,
            part: "reasoning".to_string(),
            delta: data["delta"].as_str().unwrap_or_default().to_string(),
        },
        "session.text.ended" => HubEvent::MessageCompleted {
            harness,
            session_id: session_id.to_string(),
            message_id,
            text: data["text"].as_str().map(str::to_string),
        },
        "session.tool.called" => {
            let input = data["input"].clone();
            HubEvent::ToolStarted {
                harness,
                session_id: session_id.to_string(),
                message_id,
                call_id: data["id"].as_str().unwrap_or_default().to_string(),
                name: data["name"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| infer_tool_name(&input).to_string()),
                input: if input.is_null() { None } else { Some(input) },
            }
        }
        "session.tool.success" | "session.tool.failed" => HubEvent::ToolFinished {
            harness,
            session_id: session_id.to_string(),
            message_id,
            call_id: data["id"].as_str().unwrap_or_default().to_string(),
            name: data["name"].as_str().unwrap_or("tool").to_string(),
            status: if kind.ends_with("failed") {
                "error".to_string()
            } else {
                "completed".to_string()
            },
            output: {
                let content = text_of(&data["content"]);
                if content.is_empty() {
                    data["error"]["message"].as_str().map(str::to_string)
                } else {
                    Some(content)
                }
            },
            metadata: if data["metadata"].is_null() {
                None
            } else {
                Some(data["metadata"].clone())
            },
        },
        "session.step.ended" => HubEvent::Usage {
            harness,
            session_id: session_id.to_string(),
            input_tokens: data["tokens"]["input"].as_u64().unwrap_or(0),
            output_tokens: data["tokens"]["output"].as_u64().unwrap_or(0),
            reasoning_tokens: data["tokens"]["reasoning"].as_u64().unwrap_or(0),
            cache_read_tokens: data["tokens"]["cache"]["read"].as_u64().unwrap_or(0),
            cache_write_tokens: data["tokens"]["cache"]["write"].as_u64().unwrap_or(0),
            cost: data["cost"].as_f64().unwrap_or(0.0),
        },
        "session.execution.started" => HubEvent::SessionStatus {
            harness,
            session_id: session_id.to_string(),
            status: "running".to_string(),
            detail: None,
        },
        "session.execution.succeeded" => HubEvent::SessionStatus {
            harness,
            session_id: session_id.to_string(),
            status: "idle".to_string(),
            detail: None,
        },
        "session.execution.failed" => HubEvent::SessionStatus {
            harness,
            session_id: session_id.to_string(),
            status: "error".to_string(),
            detail: data["error"]["message"].as_str().map(str::to_string),
        },
        "session.execution.interrupted" => HubEvent::SessionStatus {
            harness,
            session_id: session_id.to_string(),
            status: "idle".to_string(),
            detail: Some("interrupted".to_string()),
        },
        "permission.asked" => HubEvent::PermissionAsked {
            harness,
            session_id: session_id.to_string(),
            request_id: data["id"].as_str().unwrap_or_default().to_string(),
            action: data["action"].as_str().unwrap_or_default().to_string(),
            resources: data["resources"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|r| r.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        },
        "form.created" => HubEvent::FormAsked {
            harness,
            session_id: session_id.to_string(),
            form: data.get("form").cloned().unwrap_or_else(|| data.clone()),
        },
        "form.replied" | "form.cancelled" => HubEvent::FormResolved {
            harness,
            session_id: session_id.to_string(),
            form_id: data["formID"]
                .as_str()
                .or_else(|| data["formId"].as_str())
                .or_else(|| data["id"].as_str())
                .unwrap_or_default()
                .to_string(),
        },
        _ => return Vec::new(),
    };
    vec![event]
}

/// Incremental SSE frame parser: feed it network chunks, get complete
/// `data:` payloads. Handles heartbeats and frames split across chunks.
#[derive(Default)]
struct SseBuffer {
    buf: Vec<u8>,
}

impl SseBuffer {
    fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.windows(2).position(|w| w == b"\n\n") {
            let frame: Vec<u8> = self.buf.drain(..pos + 2).collect();
            let text = String::from_utf8_lossy(&frame);
            let mut data = String::new();
            for line in text.lines() {
                if let Some(rest) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(rest.trim_start());
                }
            }
            if !data.is_empty() {
                out.push(data);
            }
        }
        out
    }
}

fn sse_frames(resp: reqwest::Response) -> impl futures::Stream<Item = String> {
    async_stream::stream! {
        let mut stream = resp.bytes_stream();
        let mut buffer = SseBuffer::default();
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else { break };
            for data in buffer.push(&chunk) {
                yield data;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sse_buffer_handles_heartbeats_and_split_frames() {
        let mut buffer = SseBuffer::default();
        assert!(buffer.push(b": heartbeat\n\n").is_empty());
        assert!(buffer.push(b"data: {\"a\":1}").is_empty());
        let frames = buffer.push(b"\n\ndata: {\"b\":2}\n\n");
        assert_eq!(
            frames,
            vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]
        );
    }

    #[test]
    fn sse_buffer_joins_multiline_data() {
        let mut buffer = SseBuffer::default();
        let frames = buffer.push(b"data: line one\ndata: line two\n\n");
        assert_eq!(frames, vec!["line one\nline two".to_string()]);
    }

    #[test]
    fn normalizes_text_delta() {
        let event = json!({
            "id": "evt_1",
            "type": "session.text.delta",
            "location": {"directory": "/tmp"},
            "data": {"sessionID": "ses_1", "assistantMessageID": "msg_1",
                     "ordinal": 0, "delta": "hello"}
        });
        let out = normalize_event(&event);
        assert_eq!(out.len(), 1);
        let value = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(value["type"], "message.delta");
        assert_eq!(value["part"], "text");
        assert_eq!(value["delta"], "hello");
        assert_eq!(value["sessionId"], "ses_1");
    }

    #[test]
    fn normalizes_tool_events_and_infers_names() {
        let called = json!({
            "type": "session.tool.called",
            "data": {"sessionID": "ses_1", "assistantMessageID": "msg_1",
                     "id": "call_1", "input": {"command": "echo hi"}, "executed": false}
        });
        let out = normalize_event(&called);
        let value = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(value["type"], "tool.started");
        assert_eq!(value["name"], "shell");
        assert_eq!(value["callId"], "call_1");

        let success = json!({
            "type": "session.tool.success",
            "data": {"sessionID": "ses_1", "assistantMessageID": "msg_1", "id": "call_1",
                     "content": [{"type": "text", "text": "hi\n"}],
                     "metadata": {"exit": 0}}
        });
        let out = normalize_event(&success);
        let value = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(value["type"], "tool.finished");
        assert_eq!(value["status"], "completed");
        assert_eq!(value["output"], "hi\n");
    }

    #[test]
    fn normalizes_execution_and_permission_events() {
        let started = json!({
            "type": "session.execution.started",
            "data": {"sessionID": "ses_1"}
        });
        let value = serde_json::to_value(&normalize_event(&started)[0]).unwrap();
        assert_eq!(value["status"], "running");

        let permission = json!({
            "type": "permission.asked",
            "data": {"id": "per_1", "sessionID": "ses_1", "action": "read",
                     "resources": [".env"]}
        });
        let value = serde_json::to_value(&normalize_event(&permission)[0]).unwrap();
        assert_eq!(value["type"], "permission.asked");
        assert_eq!(value["requestId"], "per_1");
    }

    #[test]
    fn normalizes_step_usage_with_cache_and_cost() {
        // Same shape the OpenCode message records carry: tokens + cost.
        let ended = json!({
            "type": "session.step.ended",
            "data": {
                "sessionID": "ses_1",
                "tokens": {"input": 135, "output": 93, "reasoning": 57,
                           "cache": {"read": 524160, "write": 12}},
                "cost": 0.0125
            }
        });
        let value = serde_json::to_value(&normalize_event(&ended)[0]).unwrap();
        assert_eq!(value["type"], "usage");
        assert_eq!(value["inputTokens"], 135);
        assert_eq!(value["outputTokens"], 93);
        assert_eq!(value["reasoningTokens"], 57);
        assert_eq!(value["cacheReadTokens"], 524160);
        assert_eq!(value["cacheWriteTokens"], 12);
        assert_eq!(value["cost"], 0.0125);
    }

    #[test]
    fn ignores_unknown_events() {
        assert!(normalize_event(&json!({"type": "server.connected", "data": {}})).is_empty());
        assert!(normalize_event(&json!({"type": "session.text.delta", "data": {}})).is_empty());
    }

    #[test]
    fn maps_session_summary() {
        let v = json!({
            "id": "ses_1", "title": "  Fix build  ",
            "location": {"directory": "/tmp/project"},
            "time": {"created": 10, "updated": 20, "busy": 30}
        });
        let summary = session_summary(&v).unwrap();
        assert_eq!(summary.title, "Fix build");
        assert_eq!(summary.project, "/tmp/project");
        // `time.busy` is a timestamp of past activity, never "running now";
        // running is derived from /api/session/active by the caller.
        assert!(!summary.running);
        assert_eq!(summary.updated_at, 20);
    }

    #[test]
    fn normalizes_base_urls() {
        assert_eq!(
            normalize_base("http://0.0.0.0:49374/"),
            "http://127.0.0.1:49374"
        );
        assert_eq!(
            normalize_base("http://127.0.0.1:8080"),
            "http://127.0.0.1:8080"
        );
    }

    #[test]
    fn keeps_persisted_user_messages() {
        // Real shape from GET /api/session/{id}/message (Session.Message.User).
        let v = json!({
            "id": "msg_24cf27ea2001XGiE11QK4he3sX",
            "time": {"created": 1},
            "text": "Reply with exactly: RELEASE-OK",
            "type": "user"
        });
        let message = message_from_value(&v).unwrap();
        assert_eq!(message.role, "user");
        assert_eq!(message.id, "msg_24cf27ea2001XGiE11QK4he3sX");
        match &message.parts[0] {
            Part::Text { text } => assert_eq!(text, "Reply with exactly: RELEASE-OK"),
            other => panic!("expected text part, got {other:?}"),
        }
    }

    #[test]
    fn accepts_inbox_payload_text_as_fallback() {
        // Shape returned by POST /api/session/{id}/prompt.
        let v = json!({
            "id": "msg_inbox",
            "time": {"created": 1},
            "type": "user",
            "payload": {"text": "queued prompt"},
            "delivery": "steer"
        });
        let message = message_from_value(&v).unwrap();
        match &message.parts[0] {
            Part::Text { text } => assert_eq!(text, "queued prompt"),
            other => panic!("expected text part, got {other:?}"),
        }
    }

    #[test]
    fn maps_user_file_attachments() {
        let v = json!({
            "id": "msg_files",
            "time": {"created": 1},
            "text": "look at this",
            "type": "user",
            "files": [{"name": "notes.md", "mime": "text/markdown",
                       "source": "/tmp/notes.md", "description": "my notes"}]
        });
        let message = message_from_value(&v).unwrap();
        assert_eq!(message.parts.len(), 2);
        match &message.parts[1] {
            Part::File { path, text, .. } => {
                assert_eq!(path, "notes.md");
                assert_eq!(text, "my notes");
            }
            other => panic!("expected file part, got {other:?}"),
        }
    }

    #[test]
    fn hides_system_messages() {
        // Harness context (tool catalogs, reminders) is not chat content.
        let v = json!({
            "id": "msg_sys", "time": {"created": 1}, "type": "system",
            "text": "workspace instructions"
        });
        assert!(message_from_value(&v).is_none());
    }

    #[test]
    fn drops_non_conversation_messages() {
        for kind in ["idle", "model-switched", "agent-switched", "compaction"] {
            let v = json!({"id": "msg_x", "time": {"created": 1}, "type": kind});
            assert!(message_from_value(&v).is_none(), "{kind} should be dropped");
        }
    }

    fn session_row(id: &str, parent: Option<&str>, updated: i64, busy: i64) -> Value {
        json!({
            "id": id,
            "parentID": parent,
            "title": format!("title {id}"),
            "location": {"directory": "/tmp"},
            "time": {"created": 1, "updated": updated, "busy": busy}
        })
    }

    #[test]
    fn lists_only_root_sessions() {
        let items = vec![
            session_row("ses_root", None, 100, 5),
            session_row("ses_child", Some("ses_root"), 200, 6),
            session_row("ses_grandchild", Some("ses_child"), 300, 7),
        ];
        let active = std::collections::HashSet::new();
        let roots = root_sessions_with_running(&items, &active);
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].id, "ses_root");
        assert!(!roots[0].running);
    }

    #[test]
    fn marks_root_running_when_a_descendant_is_active() {
        let items = vec![
            session_row("ses_root", None, 100, 5),
            session_row("ses_child", Some("ses_root"), 200, 6),
            session_row("ses_grandchild", Some("ses_child"), 300, 7),
        ];
        let active: std::collections::HashSet<String> =
            ["ses_grandchild".to_string()].into_iter().collect();
        let roots = root_sessions_with_running(&items, &active);
        assert_eq!(roots.len(), 1);
        assert!(
            roots[0].running,
            "root should inherit the descendant's activity"
        );
    }

    #[test]
    fn running_roots_sort_first() {
        let items = vec![
            session_row("ses_idle_newer", None, 500, 1),
            session_row("ses_busy_older", None, 100, 2),
        ];
        let active: std::collections::HashSet<String> =
            ["ses_busy_older".to_string()].into_iter().collect();
        let roots = root_sessions_with_running(&items, &active);
        assert_eq!(roots[0].id, "ses_busy_older");
        assert_eq!(roots[1].id, "ses_idle_newer");
    }
}
