//! Native DeepSeek Harness (dsh) integration.
//!
//! * Reading: dsh persists every session as a concatenated-zstd JSONL log at
//!   `$DSH_HOME/sessions/<project>/<session>/session.v4.jsonl.zstd`; we decode
//!   those logs directly (the same data the dsh web UI shows).
//! * Writing: `dsh headless --json` streams NDJSON run events on stdout. The
//!   hub injects the user's configured model/provider through a `--patch`
//!   overlay generated at runtime, and passes the provider credential from
//!   dsh's own credential store to the child environment.

use crate::events::EventBus;
use crate::model::{
    GoalState, HubEvent, Message, Part, SessionDetail, SessionSummary, SubagentInfo, TodoItem,
};
use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader as AsyncBufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;

const MODEL_PATCH_PROVIDER: &str = r#"- id: llm-pi-ai
  config:
    providers:
      opencode-go-responses:
        displayName: OpenCode Go (Responses)
        apiKeyEnv: OPENCODE_API_KEY
        api: openai-responses
        baseURL: https://opencode.ai/inference/go/openai/v1
        models:
          - id: subq-savant-1.4-free
            name: SubQ Savant 1.4 Free
            contextWindow: 4194304
            maxTokens: 4194304
            input:
              - text
              - image
            reasoningEfforts:
              off: null
              low: low
              high: high
              max: max
"#;

/// The default model when the UI has not chosen one.
const DEFAULT_MODEL: (&str, &str, &str) = ("opencode-go-responses", "subq-savant-1.4-free", "max");

/// Keep a value safe to interpolate into the patch YAML.
fn yaml_scalar(value: &str) -> String {
    let clean: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':'))
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

/// The per-run patch: provider config plus the model the UI selected.
fn model_patch(selection: Option<&Value>) -> String {
    let provider = selection
        .and_then(|s| s["provider"].as_str())
        .map(yaml_scalar)
        .unwrap_or_else(|| DEFAULT_MODEL.0.to_string());
    let model = selection
        .and_then(|s| s["model"].as_str())
        .map(yaml_scalar)
        .unwrap_or_else(|| DEFAULT_MODEL.1.to_string());
    let effort = selection
        .and_then(|s| s["reasoningEffort"].as_str())
        .map(yaml_scalar)
        .unwrap_or_else(|| DEFAULT_MODEL.2.to_string());
    format!(
        "{MODEL_PATCH_PROVIDER}- id: agent-default-model\n  config:\n    provider: {provider}\n    model: {model}\n    reasoningEffort: {effort}\n"
    )
}

/// Path of the persisted scan cache (`$XDG_STATE_HOME/unifia/dsh-index.json`).
fn cache_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state"))
        })?;
    Some(base.join("unifia/dsh-index.json"))
}

/// One cached session as stored on disk (`harness` is always dsh).
#[derive(Serialize, Deserialize)]
struct DiskEntry {
    path: PathBuf,
    mtime_ms: u64,
    size: u64,
    id: String,
    project: String,
    title: String,
    created_at: i64,
    updated_at: i64,
    draft: bool,
    depth: i64,
    parent: Option<String>,
}

fn load_cache(path: &Path) -> HashMap<PathBuf, CachedSummary> {
    let Ok(bytes) = std::fs::read(path) else {
        return HashMap::new();
    };
    let Ok(entries) = serde_json::from_slice::<Vec<DiskEntry>>(&bytes) else {
        return HashMap::new();
    };
    entries
        .into_iter()
        .map(|entry| {
            (
                entry.path,
                CachedSummary {
                    mtime: UNIX_EPOCH + Duration::from_millis(entry.mtime_ms),
                    size: entry.size,
                    summary: SessionSummary {
                        id: entry.id,
                        harness: "dsh",
                        project: entry.project,
                        title: entry.title,
                        created_at: entry.created_at,
                        updated_at: entry.updated_at,
                        running: false,
                        draft: entry.draft,
                    },
                    depth: entry.depth,
                    parent: entry.parent,
                },
            )
        })
        .collect()
}

fn save_cache(path: &Path, cache: &HashMap<PathBuf, CachedSummary>) -> Result<()> {
    let entries: Vec<DiskEntry> = cache
        .iter()
        .map(|(path, cached)| DiskEntry {
            path: path.clone(),
            mtime_ms: cached
                .mtime
                .duration_since(UNIX_EPOCH)
                .map(|age| age.as_millis() as u64)
                .unwrap_or(0),
            size: cached.size,
            id: cached.summary.id.clone(),
            project: cached.summary.project.clone(),
            title: cached.summary.title.clone(),
            created_at: cached.summary.created_at,
            updated_at: cached.summary.updated_at,
            draft: cached.summary.draft,
            depth: cached.depth,
            parent: cached.parent.clone(),
        })
        .collect();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_vec(&entries)?)?;
    Ok(())
}

#[derive(Clone)]
struct CachedSummary {
    mtime: SystemTime,
    size: u64,
    summary: SessionSummary,
    /// dsh delegation depth: > 0 means a subagent session.
    depth: i64,
    /// Parent session id for subagent sessions.
    parent: Option<String>,
}

struct RunningJob {
    child: Arc<AsyncMutex<Child>>,
}

/// Reads dsh session logs from disk (never writes them).
pub struct DshReader {
    home: PathBuf,
    cache: Mutex<HashMap<PathBuf, CachedSummary>>,
    index: Mutex<HashMap<String, PathBuf>>,
    /// On-disk copy of the scan cache, so a restart does not rescan every log.
    cache_path: Option<PathBuf>,
    last_save: Mutex<Option<std::time::Instant>>,
}

impl DshReader {
    pub fn new(home: PathBuf) -> Self {
        let cache_path = cache_path();
        let cache = cache_path.as_deref().map(load_cache).unwrap_or_default();
        Self {
            home,
            cache: Mutex::new(cache),
            index: Mutex::new(HashMap::new()),
            cache_path,
            last_save: Mutex::new(None),
        }
    }

    /// Write the scan cache to disk at most once a minute.
    fn persist_cache(&self) {
        let Some(path) = self.cache_path.clone() else {
            return;
        };
        let now = std::time::Instant::now();
        {
            let mut last = self
                .last_save
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if last.is_some_and(|at| now.duration_since(at) < Duration::from_secs(60)) {
                return;
            }
            *last = Some(now);
        }
        let snapshot = self
            .cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        if let Err(err) = save_cache(&path, &snapshot) {
            tracing::warn!("could not persist the dsh index: {err:#}");
        }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn version(&self) -> Option<String> {
        let out = std::process::Command::new(dsh_binary())
            .arg("--version")
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() { None } else { Some(text) }
    }

    /// All main sessions, newest first. Subagent sessions (delegation depth >
    /// 0) are hidden but still indexed so their detail stays reachable.
    /// `running` is true while a dsh process holds the session lock.
    pub async fn list(&self) -> Result<Vec<SessionSummary>> {
        let home = self.home.clone();
        let cached: Vec<(
            PathBuf,
            SystemTime,
            u64,
            SessionSummary,
            i64,
            Option<String>,
        )> = {
            let cache = self.cache.lock().expect("dsh cache poisoned");
            cache
                .iter()
                .map(|(p, c)| {
                    (
                        p.clone(),
                        c.mtime,
                        c.size,
                        c.summary.clone(),
                        c.depth,
                        c.parent.clone(),
                    )
                })
                .collect()
        };
        let scanned = tokio::task::spawn_blocking(move || scan_sessions(&home, cached))
            .await
            .context("dsh scan task panicked")??;
        let locked = held_lock_inodes();
        let mut out = Vec::new();
        {
            let mut cache = self.cache.lock().expect("dsh cache poisoned");
            let mut index = self.index.lock().expect("dsh index poisoned");
            for (path, scanned) in scanned {
                if let Ok(meta) = std::fs::metadata(&path) {
                    cache.insert(
                        path.clone(),
                        CachedSummary {
                            mtime: meta.modified().unwrap_or(UNIX_EPOCH),
                            size: meta.len(),
                            summary: scanned.summary.clone(),
                            depth: scanned.depth,
                            parent: scanned.parent.clone(),
                        },
                    );
                }
                index.insert(scanned.summary.id.clone(), path.clone());
                if scanned.depth > 0 {
                    continue;
                }
                let mut summary = scanned.summary;
                summary.running = lock_inode(&path)
                    .map(|inode| locked.contains(&inode))
                    .unwrap_or(false);
                out.push(summary);
            }
        }
        self.persist_cache();
        out.sort_by_key(|s| (!s.running, std::cmp::Reverse(s.updated_at)));
        Ok(out)
    }

    /// Subagent sessions launched by `parent_id`, running ones first.
    pub async fn children(&self, parent_id: &str) -> Result<Vec<SubagentInfo>> {
        self.list().await?;
        let locked = held_lock_inodes();
        let parent = normalize_session_id(parent_id);
        let mut out = Vec::new();
        {
            let cache = self.cache.lock().expect("dsh cache poisoned");
            for (path, cached) in cache.iter() {
                if cached.depth == 0 {
                    continue;
                }
                let Some(child_parent) = cached.parent.as_deref() else {
                    continue;
                };
                if normalize_session_id(child_parent) != parent {
                    continue;
                }
                out.push(SubagentInfo {
                    id: cached.summary.id.clone(),
                    harness: "dsh",
                    title: cached.summary.title.clone(),
                    agent: None,
                    running: lock_inode(path)
                        .map(|inode| locked.contains(&inode))
                        .unwrap_or(false),
                    created_at: cached.summary.created_at,
                    updated_at: cached.summary.updated_at,
                });
            }
        }
        out.sort_by_key(|s| (!s.running, std::cmp::Reverse(s.updated_at)));
        Ok(out)
    }

    /// Resolve the log path of a session, refreshing the index if needed.
    async fn resolve_path(&self, session_id: &str) -> Result<Option<PathBuf>> {
        let path = {
            let index = self.index.lock().expect("dsh index poisoned");
            index.get(session_id).cloned()
        };
        if path.is_some() {
            return Ok(path);
        }
        self.list().await?;
        let index = self.index.lock().expect("dsh index poisoned");
        Ok(index.get(session_id).cloned())
    }

    pub async fn detail(
        &self,
        session_id: &str,
        limit: Option<usize>,
        before: usize,
    ) -> Result<Option<SessionDetail>> {
        let Some(path) = self.resolve_path(session_id).await? else {
            return Ok(None);
        };
        let id = session_id.to_string();
        let detail = tokio::task::spawn_blocking(move || read_detail(&path, &id, limit, before))
            .await
            .context("dsh read task panicked")??;
        Ok(Some(detail))
    }

    /// Durable goal and model selection of a session, read from its log.
    pub async fn meta(&self, session_id: &str) -> Result<DshMeta> {
        let Some(path) = self.resolve_path(session_id).await? else {
            return Ok(DshMeta::default());
        };
        tokio::task::spawn_blocking(move || read_meta(&path))
            .await
            .context("dsh meta read task panicked")?
    }

    /// Current durable goal of a session, read straight from its log.
    pub async fn goal(&self, session_id: &str) -> Result<Option<GoalState>> {
        Ok(self.meta(session_id).await?.goal)
    }
}

/// Streams prompts through `dsh headless --json` and fans the run events out
/// on the hub event bus.
pub struct DshRunner {
    home: PathBuf,
    jobs: Mutex<HashMap<String, RunningJob>>,
    running: Mutex<HashSet<String>>,
    /// The dsh web host, when one is reachable (used to release its locks).
    web: Mutex<Option<Arc<crate::dsh_web::DshWebClient>>>,
    released_web: AtomicBool,
}

impl DshRunner {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            jobs: Mutex::new(HashMap::new()),
            running: Mutex::new(HashSet::new()),
            web: Mutex::new(None),
            released_web: AtomicBool::new(false),
        }
    }

    pub fn set_dsh_web(&self, web: Arc<crate::dsh_web::DshWebClient>) {
        *self.web.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(web);
    }

    /// dsh web keeps a write handle on the sessions it watches, so headless
    /// runs fail with "already owned by an active write handle". When it is
    /// idle, stop it once so Unifia can use every session without the user
    /// having to close the other UI.
    async fn release_idle_dsh_web(&self) {
        if self.released_web.load(Ordering::SeqCst) {
            return;
        }
        let web = self
            .web
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let Some(web) = web else { return };
        // Only touch it when it is idle: an active turn must not be killed.
        match web.running_session_ids().await {
            Ok(ids) if ids.is_empty() => {}
            Ok(ids) => {
                tracing::info!(
                    running = ids.len(),
                    "keeping dsh web: it has active sessions"
                );
                return;
            }
            Err(err) => {
                tracing::info!("keeping dsh web: {err:#}");
                return;
            }
        }
        for process in crate::harnesses::list() {
            if process.kind != "dsh-ui" || process.protected {
                continue;
            }
            match crate::harnesses::stop(process.pid) {
                Ok(_) => {
                    tracing::info!("stopped idle dsh web to release its session locks");
                    self.released_web.store(true, Ordering::SeqCst);
                }
                Err(err) => tracing::warn!("could not stop dsh web: {err:#}"),
            }
        }
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.running
            .lock()
            .expect("dsh running set poisoned")
            .contains(session_id)
    }

    pub fn running_ids(&self) -> HashSet<String> {
        self.running
            .lock()
            .expect("dsh running set poisoned")
            .clone()
    }

    /// Start a headless run. `session_id` continues an existing session;
    /// `draft_id` marks a not-yet-created session whose real id is announced
    /// by the first NDJSON event.
    pub fn start(
        self: &Arc<Self>,
        bus: Arc<EventBus>,
        session_id: Option<String>,
        draft_id: Option<String>,
        project: String,
        text: String,
        model: Option<Value>,
    ) -> Result<()> {
        let key = session_id
            .clone()
            .or_else(|| draft_id.clone())
            .ok_or_else(|| anyhow!("missing session id"))?;
        // Reserve the key synchronously so two prompts cannot race into two
        // headless runs for the same session.
        if !self
            .running
            .lock()
            .expect("dsh running set poisoned")
            .insert(key.clone())
        {
            return Err(anyhow!("a run is already active for this session"));
        }
        let runner = self.clone();
        tokio::spawn(async move {
            let result = runner
                .clone()
                .run(bus.clone(), session_id, draft_id, project, text, model)
                .await;
            if let Err(err) = result {
                runner
                    .running
                    .lock()
                    .expect("dsh running set poisoned")
                    .remove(&key);
                runner.jobs.lock().expect("dsh jobs poisoned").remove(&key);
                bus.publish(HubEvent::Error {
                    harness: "dsh".to_string(),
                    session_id: Some(key),
                    message: format!("{err:#}"),
                });
            }
        });
        Ok(())
    }

    async fn run(
        self: Arc<Self>,
        bus: Arc<EventBus>,
        session_id: Option<String>,
        draft_id: Option<String>,
        project: String,
        text: String,
        model: Option<Value>,
    ) -> Result<()> {
        if session_id.is_some() {
            self.release_idle_dsh_web().await;
        }
        // dsh has no --model flag: the model comes from the patch, written
        // per run so a UI selection applies to the next prompt.
        let patch_path =
            std::env::temp_dir().join(format!("unifia-dsh-model-{}.yml", uuid::Uuid::new_v4()));
        std::fs::write(&patch_path, model_patch(model.as_ref()))
            .context("writing the dsh model patch")?;
        let mut cmd = Command::new(dsh_binary());
        cmd.arg("headless")
            .arg("--patch")
            .arg(&patch_path)
            .arg("--json")
            .arg(&text)
            .current_dir(&project)
            .env("DSH_HOME", &self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(sid) = &session_id {
            cmd.arg("--session-id").arg(sid);
        }
        // Provider credentials live in dsh's own store (written by its web
        // Models page). Hand them to the child on every run so a new key or
        // model never needs a hub restart; the environment wins if set.
        for (name, value) in stored_credentials() {
            if std::env::var_os(&name).is_none() {
                cmd.env(name, value);
            }
        }
        let mut child = cmd.spawn().context("spawning `dsh headless`")?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("dsh stdout missing"))?;
        let stderr = child.stderr.take();
        let child = Arc::new(AsyncMutex::new(child));
        let mut key = session_id.clone().or(draft_id.clone()).unwrap_or_default();
        self.jobs.lock().expect("dsh jobs poisoned").insert(
            key.clone(),
            RunningJob {
                child: child.clone(),
            },
        );
        self.running
            .lock()
            .expect("dsh running set poisoned")
            .insert(key.clone());

        // Drain stderr, keeping the last line: dsh explains failures there
        // (a locked session, a missing credential…) and the NDJSON stream
        // often ends without any error event.
        let stderr_tail = Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(stderr) = stderr {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = AsyncBufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!("dsh stderr: {line}");
                    let mut slot = tail.lock().unwrap_or_else(|poison| poison.into_inner());
                    *slot = line;
                }
            });
        }

        let message_id = format!("dsh-run-{}", uuid::Uuid::new_v4());
        let mut real_session: Option<String> = session_id.clone();
        bus.publish(HubEvent::SessionStatus {
            harness: "dsh".to_string(),
            session_id: key.clone(),
            status: "running".to_string(),
            detail: None,
        });

        let mut lines = AsyncBufReader::new(stdout).lines();
        let mut final_text: Option<String> = None;
        let mut final_error: Option<String> = None;
        while let Some(line) = lines.next_line().await.context("reading dsh output")? {
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                tracing::debug!("dsh non-JSON output: {line}");
                continue;
            };
            let kind = event["type"].as_str().unwrap_or_default();
            match kind {
                "session" => {
                    let sid = event["sessionId"].as_str().unwrap_or_default().to_string();
                    real_session = Some(sid.clone());
                    if let Some(draft) = &draft_id {
                        bus.publish(HubEvent::SessionCreated {
                            harness: "dsh".to_string(),
                            session_id: sid.clone(),
                            replaces: Some(draft.clone()),
                            title: "New session".to_string(),
                            project: event["cwd"].as_str().unwrap_or(&project).to_string(),
                        });
                        let mut jobs = self.jobs.lock().expect("dsh jobs poisoned");
                        if let Some(job) = jobs.remove(draft) {
                            jobs.insert(sid.clone(), job);
                        }
                        self.running
                            .lock()
                            .expect("dsh running set poisoned")
                            .remove(draft);
                    }
                    key = sid;
                    self.running
                        .lock()
                        .expect("dsh running set poisoned")
                        .insert(key.clone());
                }
                "thinking" => {
                    if let Some(text) = event["text"].as_str()
                        && !text.is_empty()
                    {
                        bus.publish(HubEvent::MessageStarted {
                            harness: "dsh".to_string(),
                            session_id: key.clone(),
                            message_id: message_id.clone(),
                            role: "assistant".to_string(),
                        });
                        bus.publish(HubEvent::MessageDelta {
                            harness: "dsh".to_string(),
                            session_id: key.clone(),
                            message_id: message_id.clone(),
                            part: "reasoning".to_string(),
                            delta: text.to_string(),
                        });
                    }
                }
                "text" => {
                    if let Some(text) = event["text"].as_str() {
                        bus.publish(HubEvent::MessageStarted {
                            harness: "dsh".to_string(),
                            session_id: key.clone(),
                            message_id: message_id.clone(),
                            role: "assistant".to_string(),
                        });
                        bus.publish(HubEvent::MessageDelta {
                            harness: "dsh".to_string(),
                            session_id: key.clone(),
                            message_id: message_id.clone(),
                            part: "text".to_string(),
                            delta: text.to_string(),
                        });
                    }
                }
                "tool_call" => {
                    bus.publish(HubEvent::ToolStarted {
                        harness: "dsh".to_string(),
                        session_id: key.clone(),
                        message_id: message_id.clone(),
                        call_id: event["callId"].as_str().unwrap_or_default().to_string(),
                        name: event["tool"].as_str().unwrap_or("tool").to_string(),
                        input: if event["input"].is_null() {
                            None
                        } else {
                            Some(event["input"].clone())
                        },
                    });
                }
                "tool_result" => {
                    let status = event["status"].as_str().unwrap_or("completed");
                    bus.publish(HubEvent::ToolFinished {
                        harness: "dsh".to_string(),
                        session_id: key.clone(),
                        message_id: message_id.clone(),
                        call_id: event["callId"].as_str().unwrap_or_default().to_string(),
                        name: event["tool"].as_str().unwrap_or("").to_string(),
                        status: if status == "error" {
                            "error"
                        } else {
                            "completed"
                        }
                        .to_string(),
                        output: event["result"].as_str().map(str::to_string),
                        metadata: if event["metadata"].is_null() {
                            None
                        } else {
                            Some(event["metadata"].clone())
                        },
                    });
                }
                "status" => match event["phase"].as_str() {
                    Some("turn_start") => bus.publish(HubEvent::SessionStatus {
                        harness: "dsh".to_string(),
                        session_id: key.clone(),
                        status: "running".to_string(),
                        detail: None,
                    }),
                    Some("turn_end") => {
                        let reason = &event["reason"];
                        if reason["kind"].as_str() == Some("error") {
                            final_error = reason["error"]["message"].as_str().map(str::to_string);
                        }
                    }
                    _ => {}
                },
                "final" => {
                    final_text = event["text"].as_str().map(str::to_string);
                    if let Some(err) = event["reason"]["error"]["message"].as_str() {
                        final_error = Some(err.to_string());
                    }
                }
                _ => {}
            }
        }
        let exit = child.lock().await.wait().await.ok();
        let failed = final_error.is_some() || exit.as_ref().map(|s| !s.success()).unwrap_or(false);
        if final_error.is_none() && failed {
            // Give the stderr task a moment to flush the last line.
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            let tail = stderr_tail
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone();
            // Never leave the UI with a bare "error": say how dsh ended and why.
            final_error = Some(match (tail.is_empty(), &exit) {
                (false, Some(status)) => format!("dsh exited with {status}: {tail}"),
                (false, None) => format!("dsh exited: {tail}"),
                (true, Some(status)) => format!("dsh exited with {status}"),
                (true, None) => "dsh exited unexpectedly".to_string(),
            });
        }
        if let Some(text) = final_text.as_deref().filter(|t| !t.is_empty()) {
            bus.publish(HubEvent::MessageCompleted {
                harness: "dsh".to_string(),
                session_id: key.clone(),
                message_id: message_id.clone(),
                text: Some(text.to_string()),
            });
        }
        bus.publish(HubEvent::SessionStatus {
            harness: "dsh".to_string(),
            session_id: key.clone(),
            status: if failed { "error" } else { "idle" }.to_string(),
            detail: final_error.clone(),
        });
        if let Some(err) = &final_error {
            bus.publish(HubEvent::Error {
                harness: "dsh".to_string(),
                session_id: Some(key.clone()),
                message: err.clone(),
            });
        }
        self.jobs.lock().expect("dsh jobs poisoned").remove(&key);
        self.running
            .lock()
            .expect("dsh running set poisoned")
            .remove(&key);
        let _ = std::fs::remove_file(&patch_path);
        if let Some(sid) = real_session {
            bus.publish(HubEvent::SessionUpdated {
                harness: "dsh".to_string(),
                session_id: sid,
                title: String::new(),
            });
        }
        Ok(())
    }

    pub async fn abort(&self, key: &str) -> bool {
        let child = {
            let jobs = self.jobs.lock().expect("dsh jobs poisoned");
            jobs.get(key).map(|j| j.child.clone())
        };
        if let Some(child) = child {
            let mut child = child.lock().await;
            let _ = child.start_kill();
            true
        } else {
            false
        }
    }
}

fn dsh_binary() -> String {
    std::env::var("UNIFIA_DSH_BIN").unwrap_or_else(|_| "dsh".to_string())
}

/// Every credential reference dsh has stored (`refs` in .credentials.yaml).
fn stored_credentials() -> Vec<(String, String)> {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read(home.join(".dsh/.credentials.yaml")) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_yaml::from_slice::<serde_yaml::Value>(&raw) else {
        return Vec::new();
    };
    parsed
        .get("refs")
        .and_then(|refs| refs.as_mapping())
        .map(|refs| {
            refs.iter()
                .filter_map(|(name, value)| {
                    Some((name.as_str()?.to_string(), value.as_str()?.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn session_files(home: &Path) -> Vec<PathBuf> {
    let root = home.join("sessions");
    let mut files = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        if entry.file_type().is_file()
            && path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".jsonl.zstd"))
                .unwrap_or(false)
        {
            files.push(path.to_path_buf());
        }
    }
    files
}

fn open_log(path: &Path) -> Result<impl BufRead> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let decoder = zstd::stream::read::Decoder::new(BufReader::new(file))
        .with_context(|| format!("decoding {}", path.display()))?;
    Ok(BufReader::new(decoder))
}

/// Cheap scan: only the header line and title/working-directory events are
/// parsed; everything else is skipped by a substring test before JSON parsing.
fn scan_sessions(
    home: &Path,
    cached: Vec<(
        PathBuf,
        SystemTime,
        u64,
        SessionSummary,
        i64,
        Option<String>,
    )>,
) -> Result<Vec<(PathBuf, Scanned)>> {
    let cached: HashMap<PathBuf, (SystemTime, u64, SessionSummary, i64, Option<String>)> = cached
        .into_iter()
        .map(|(p, m, s, summary, depth, parent)| (p, (m, s, summary, depth, parent)))
        .collect();
    // Decoding a hundred megabytes of zstd is CPU bound: fan out over the
    // available cores while keeping the original order.
    let files = session_files(home);
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk = files.len().div_ceil(workers).max(1);
    let cached_ref = &cached;
    let mut out = Vec::new();
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for slice in files.chunks(chunk) {
            handles.push(scope.spawn(move || {
                let mut rows = Vec::new();
                for path in slice {
                    let Ok(meta) = std::fs::metadata(path) else {
                        continue;
                    };
                    let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                    let size = meta.len();
                    if let Some((cmtime, csize, summary, depth, parent)) = cached_ref.get(path)
                        && *cmtime == mtime
                        && *csize == size
                    {
                        rows.push((
                            path.clone(),
                            Scanned {
                                summary: summary.clone(),
                                depth: *depth,
                                parent: parent.clone(),
                            },
                        ));
                        continue;
                    }
                    match scan_one(path, &meta) {
                        Ok(scanned) => rows.push((path.clone(), scanned)),
                        Err(err) => {
                            tracing::warn!(
                                "skipping unreadable dsh session {}: {err:#}",
                                path.display()
                            );
                        }
                    }
                }
                rows
            }));
        }
        for handle in handles {
            match handle.join() {
                Ok(rows) => out.extend(rows),
                Err(_) => tracing::warn!("a dsh scan worker panicked"),
            }
        }
    });
    Ok(out)
}

/// One scanned session log.
struct Scanned {
    summary: SessionSummary,
    depth: i64,
    parent: Option<String>,
}

/// Session ids appear both as `session-<uuid>` and bare `<uuid>`.
fn normalize_session_id(id: &str) -> &str {
    id.strip_prefix("session-").unwrap_or(id)
}

/// Inodes currently locked by any process, parsed from `/proc/locks`.
fn held_lock_inodes() -> std::collections::HashSet<u64> {
    let mut out = std::collections::HashSet::new();
    let Ok(text) = std::fs::read_to_string("/proc/locks") else {
        return out;
    };
    for line in text.lines() {
        // "1: FLOCK  ADVISORY  WRITE 1131615 00:25:39618020 0 EOF"
        if let Some(dev_ino) = line.split_whitespace().nth(5)
            && let Some(inode) = dev_ino.rsplit(':').next().and_then(|s| s.parse().ok())
        {
            out.insert(inode);
        }
    }
    out
}

/// Inode of the `session.lock` next to a session log.
#[cfg(unix)]
fn lock_inode(session_file: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    let lock = session_file.parent()?.join("session.lock");
    std::fs::metadata(lock).ok().map(|m| m.ino())
}

#[cfg(not(unix))]
fn lock_inode(_session_file: &Path) -> Option<u64> {
    None
}

fn scan_one(path: &Path, meta: &std::fs::Metadata) -> Result<Scanned> {
    let reader = open_log(path)?;
    let mut header: Option<Value> = None;
    let mut title = String::new();
    let mut project = String::new();
    for line in reader.lines() {
        let line = line?;
        if header.is_none() {
            header = serde_json::from_str(&line).ok();
            continue;
        }
        if line.contains("\"session/title\"") {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && let Some(t) = v["data"]["title"].as_str()
            {
                title = t.to_string();
            }
        } else if line.contains("\"working-directory/change\"")
            && let Ok(v) = serde_json::from_str::<Value>(&line)
        {
            let data = &v["data"];
            if let Some(dir) = data["directory"]
                .as_str()
                .or_else(|| data["cwd"].as_str())
                .or_else(|| data["workingDirectory"].as_str())
            {
                project = dir.to_string();
            }
        }
    }
    let header = header.ok_or_else(|| anyhow!("missing session header"))?;
    let id = header["id"].as_str().unwrap_or_default().to_string();
    if id.is_empty() {
        return Err(anyhow!("session header without id"));
    }
    if project.is_empty() {
        project = header["cwd"].as_str().unwrap_or_default().to_string();
    }
    let created_at = header["createdAt"].as_i64().unwrap_or_default();
    let depth = header["delegationDepth"].as_i64().unwrap_or(0);
    let parent = header["parentSession"].as_str().map(str::to_string);
    Ok(Scanned {
        summary: SessionSummary {
            id,
            harness: "dsh",
            project,
            title: if title.trim().is_empty() {
                "(untitled session)".to_string()
            } else {
                title
            },
            created_at,
            updated_at: mtime_ms(meta),
            running: false,
            draft: false,
        },
        depth,
        parent,
    })
}

fn read_detail(
    path: &Path,
    session_id: &str,
    limit: Option<usize>,
    before: usize,
) -> Result<SessionDetail> {
    let reader = open_log(path)?;
    let mut header = Value::Null;
    let mut title = String::new();
    let mut project = String::new();
    let mut messages: Vec<Message> = Vec::new();
    let mut tool_index: HashMap<String, (usize, usize)> = HashMap::new();
    // Rolling window: only `before + limit` messages are kept while parsing,
    // so a huge session log never materialises fully in memory.
    let capacity = limit.map(|limit| before + limit);
    let mut dropped = 0usize;
    let mut dropped_calls: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut goal: Option<GoalState> = None;
    let mut todos: Vec<TodoItem> = Vec::new();
    let mut seq = 0i64;
    for line in reader.lines() {
        let line = line?;
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if header.is_null() {
            header = event;
            continue;
        }
        seq += 1;
        let kind = event["type"].as_str().unwrap_or_default();
        let time = event["time"].as_i64().unwrap_or_default();
        let data = &event["data"];
        match kind {
            "session/title" => {
                if let Some(t) = data["title"].as_str() {
                    title = t.to_string();
                }
            }
            "working-directory/change" => {
                if let Some(dir) = data["directory"]
                    .as_str()
                    .or_else(|| data["cwd"].as_str())
                    .or_else(|| data["workingDirectory"].as_str())
                {
                    project = dir.to_string();
                }
            }
            "user/message" => {
                let parts = content_parts(&data["content"]);
                if parts.is_empty() {
                    continue;
                }
                // Injected context (workspace instructions, skills…) is not a
                // message from the human.
                let injected = parts.iter().all(|part| match part {
                    Part::Text { text } => text.trim_start().starts_with("<system-reminder>"),
                    _ => false,
                });
                if injected {
                    continue;
                }
                messages.push(Message {
                    id: data["id"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("m-{seq}")),
                    role: "user".to_string(),
                    created_at: time,
                    parts,
                });
            }
            "system/message" | "developer/message" => {}
            "assistant/message" => {
                let msg = &data["message"];
                let parts = content_parts(&msg["content"]);
                if parts.is_empty() {
                    continue;
                }
                let msg_index = messages.len();
                for (part_index, part) in parts.iter().enumerate() {
                    if let Part::Tool { call_id, .. } = part {
                        tool_index.insert(call_id.clone(), (msg_index, part_index));
                    }
                }
                messages.push(Message {
                    id: msg["id"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("a-{seq}")),
                    role: "assistant".to_string(),
                    created_at: time,
                    parts,
                });
            }
            "tool/result" => {
                let msg = &data["message"];
                let call_id = msg["toolCallId"].as_str().unwrap_or_default().to_string();
                let output = text_of(&msg["content"]);
                let is_error = msg["isError"].as_bool().unwrap_or(false);
                let metadata = if data["meta"].is_null() {
                    None
                } else {
                    Some(data["meta"].clone())
                };
                let status = if is_error { "error" } else { "completed" };
                match tool_index.get(&call_id) {
                    Some((mi, pi)) => {
                        if let Some(Part::Tool {
                            status: s,
                            output: o,
                            metadata: m,
                            ..
                        }) = messages[*mi].parts.get_mut(*pi)
                        {
                            *s = status.to_string();
                            *o = if output.is_empty() {
                                None
                            } else {
                                Some(output)
                            };
                            if metadata.is_some() {
                                *m = metadata;
                            }
                        }
                    }
                    None if dropped_calls.contains(&call_id) => {}
                    None => messages.push(Message {
                        id: msg["id"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("t-{seq}")),
                        role: "tool".to_string(),
                        created_at: time,
                        parts: vec![Part::Tool {
                            call_id,
                            name: "tool".to_string(),
                            status: status.to_string(),
                            input: None,
                            output: if output.is_empty() {
                                None
                            } else {
                                Some(output)
                            },
                            metadata,
                            files: Vec::new(),
                        }],
                    }),
                }
            }
            "goal/change" => {
                goal = GoalState::from_change(data);
            }
            "todo/write" => {
                todos = data["todos"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                Some(TodoItem {
                                    content: item["content"].as_str()?.to_string(),
                                    status: item["status"]
                                        .as_str()
                                        .unwrap_or("pending")
                                        .to_string(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            }
            "turn/start" => todos.clear(),
            _ => {}
        }
        if let Some(capacity) = capacity {
            while messages.len() > capacity {
                messages.remove(0);
                dropped += 1;
                let mut gone = Vec::new();
                tool_index.retain(|call_id, (index, _)| {
                    if *index == 0 {
                        gone.push(call_id.clone());
                        false
                    } else {
                        *index -= 1;
                        true
                    }
                });
                dropped_calls.extend(gone);
            }
        }
    }
    if header.is_null() {
        return Err(anyhow!("empty session log"));
    }
    if project.is_empty() {
        project = header["cwd"].as_str().unwrap_or_default().to_string();
    }
    let meta = std::fs::metadata(path)?;
    // Window from the end: `before` messages are skipped from the tail.
    let total = dropped + messages.len();
    let end = total.saturating_sub(before);
    let start = limit.map(|limit| end.saturating_sub(limit)).unwrap_or(0);
    let window_len = end - start;
    let next_before = (start > 0).then(|| (before + window_len).to_string());
    let messages: Vec<Message> = messages
        .into_iter()
        .skip(start - dropped)
        .take(window_len)
        .collect();
    Ok(SessionDetail {
        session: SessionSummary {
            id: session_id.to_string(),
            harness: "dsh",
            project,
            title: if title.trim().is_empty() {
                "(untitled session)".to_string()
            } else {
                title
            },
            created_at: header["createdAt"].as_i64().unwrap_or_default(),
            updated_at: mtime_ms(&meta),
            running: false,
            draft: false,
        },
        messages,
        goal,
        todos,
        has_more: start > 0,
        next_before,
    })
}

/// Durable facts read from a session log without materializing messages.
#[derive(Default)]
pub struct DshMeta {
    pub goal: Option<GoalState>,
    /// Latest `model/selection` payload: {provider, model, reasoningEffort?}.
    pub model: Option<Value>,
}

/// Fold only the durable goal and model facts of a session log (cheap: lines
/// are skipped by a substring test before JSON parsing).
fn read_meta(path: &Path) -> Result<DshMeta> {
    let reader = open_log(path)?;
    let mut meta = DshMeta::default();
    for line in reader.lines() {
        let line = line?;
        if !line.contains("\"goal/change\"") && !line.contains("\"model/selection\"") {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("goal/change") => meta.goal = GoalState::from_change(&event["data"]),
            Some("model/selection") => meta.model = Some(event["data"].clone()),
            _ => {}
        }
    }
    Ok(meta)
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

/// Convert dsh message content blocks into unified parts.
fn content_parts(content: &Value) -> Vec<Part> {
    let mut parts = Vec::new();
    for block in content.as_array().into_iter().flatten() {
        match block["type"].as_str() {
            Some("text") => {
                if let Some(text) = block["text"].as_str()
                    && !text.is_empty()
                {
                    parts.push(Part::Text {
                        text: text.to_string(),
                    });
                }
            }
            Some("reasoning") => {
                if let Some(text) = block["text"].as_str()
                    && !text.is_empty()
                {
                    parts.push(Part::Reasoning {
                        text: text.to_string(),
                    });
                }
            }
            Some("tool-call") => {
                let raw = block["arguments"].as_str().unwrap_or_default();
                let input = serde_json::from_str::<Value>(raw).ok().or_else(|| {
                    if raw.is_empty() {
                        None
                    } else {
                        Some(Value::String(raw.to_string()))
                    }
                });
                parts.push(Part::Tool {
                    call_id: block["id"].as_str().unwrap_or_default().to_string(),
                    name: block["name"].as_str().unwrap_or("tool").to_string(),
                    status: "running".to_string(),
                    input,
                    output: None,
                    metadata: None,
                    files: Vec::new(),
                });
            }
            Some("file") | Some("image") => {
                let url = block["url"].as_str();
                let data_uri = url.filter(|u| u.starts_with("data:")).map(str::to_string);
                let path = block["path"]
                    .as_str()
                    .or_else(|| block["name"].as_str())
                    .or_else(|| if data_uri.is_some() { None } else { url })
                    .unwrap_or("attachment");
                parts.push(Part::File {
                    path: path.to_string(),
                    text: block["text"].as_str().unwrap_or_default().to_string(),
                    mime: block["mime"].as_str().map(str::to_string),
                    data_uri,
                });
            }
            _ => {}
        }
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_log(lines: &[Value]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "unifia-goal-{}-{}.jsonl.zstd",
            std::process::id(),
            lines.len()
        ));
        let mut text = String::new();
        for line in lines {
            text.push_str(&line.to_string());
            text.push('\n');
        }
        let compressed = zstd::stream::encode_all(text.as_bytes(), 3).unwrap();
        std::fs::write(&path, compressed).unwrap();
        path
    }

    #[test]
    fn persists_and_reloads_the_scan_cache() {
        let path =
            std::env::temp_dir().join(format!("unifia-dsh-cache-{}.json", std::process::id()));
        let mut cache = HashMap::new();
        cache.insert(
            PathBuf::from("/tmp/session-1"),
            CachedSummary {
                mtime: UNIX_EPOCH + Duration::from_millis(1234),
                size: 99,
                summary: SessionSummary {
                    id: "s-1".to_string(),
                    harness: "dsh",
                    project: "/tmp".to_string(),
                    title: "hola".to_string(),
                    created_at: 1,
                    updated_at: 2,
                    running: false,
                    draft: false,
                },
                depth: 1,
                parent: Some("s-parent".to_string()),
            },
        );
        save_cache(&path, &cache).unwrap();
        let loaded = load_cache(&path);
        let entry = &loaded[&PathBuf::from("/tmp/session-1")];
        assert_eq!(entry.summary.id, "s-1");
        assert_eq!(entry.size, 99);
        assert_eq!(entry.depth, 1);
        assert_eq!(entry.parent.as_deref(), Some("s-parent"));
        assert_eq!(entry.mtime, UNIX_EPOCH + Duration::from_millis(1234));
        let _ = std::fs::remove_file(&path);
        assert!(
            load_cache(&path).is_empty(),
            "a missing file is an empty cache"
        );
    }

    #[test]
    fn folds_the_current_goal_from_the_log() {
        // Real payloads captured from a dsh session log.
        let header = json!({"type": "session", "version": 4, "id": "session-1", "createdAt": 1, "cwd": "/tmp"});
        let create = json!({"type": "goal/change", "seq": 23, "time": 1, "data": {
            "kind": "goal/change", "version": 1, "operation": "create",
            "goal": {"id": "goal-1", "revision": 1, "objective": "Unifia goal test",
                     "phase": "active", "maxGoalRounds": 5},
            "roundsStarted": 0, "createdAt": 100, "updatedAt": 100}});
        let pause = json!({"type": "goal/change", "seq": 24, "time": 2, "data": {
            "kind": "goal/change", "version": 1, "operation": "pause",
            "goal": {"id": "goal-1", "revision": 2, "objective": "Unifia goal test",
                     "phase": "paused", "maxGoalRounds": 5},
            "roundsStarted": 2, "createdAt": 100, "updatedAt": 200}});
        let clear = json!({"type": "goal/change", "seq": 27, "time": 3, "data": {
            "kind": "goal/change", "version": 1, "operation": "clear",
            "cleared": {"id": "goal-1", "revision": 3}, "clearedAt": 300}});

        let path = write_log(&[header.clone(), create.clone(), pause.clone()]);
        let goal = read_meta(&path).unwrap().goal.unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(goal.id, "goal-1");
        assert_eq!(goal.phase, "paused");
        assert_eq!(goal.revision, 2);
        assert_eq!(goal.rounds_started, 2);
        assert_eq!(goal.objective, "Unifia goal test");

        let path = write_log(&[header, create, pause, clear]);
        let goal = read_meta(&path).unwrap().goal;
        let _ = std::fs::remove_file(&path);
        assert!(goal.is_none(), "a clear tombstone ends the current goal");
    }

    #[test]
    fn folds_the_model_selection_from_the_log() {
        let header = json!({"type": "session", "version": 4, "id": "session-1", "createdAt": 1, "cwd": "/tmp"});
        let selection = json!({"type": "model/selection", "seq": 4, "time": 1,
            "data": {"provider": "opencode-go-responses", "model": "subq-savant-1.4-free",
                     "reasoningEffort": "max"}});
        let path = write_log(&[header, selection]);
        let meta = read_meta(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        let model = meta.model.unwrap();
        assert_eq!(model["provider"], "opencode-go-responses");
        assert_eq!(model["model"], "subq-savant-1.4-free");
        assert_eq!(model["reasoningEffort"], "max");
        assert!(meta.goal.is_none());
    }

    #[test]
    fn scans_sessions_in_parallel_and_reuses_the_cache() {
        let home = std::env::temp_dir().join(format!("unifia-scan-{}", std::process::id()));
        let dir = home.join("sessions/--tmp--/session-1");
        std::fs::create_dir_all(&dir).unwrap();
        let log = format!(
            "{}\n{}\n",
            json!({"type": "session", "version": 4, "id": "session-1", "createdAt": 1, "cwd": "/tmp"}),
            json!({"type": "session/title", "seq": 1, "time": 2, "data": {"title": "hola"}})
        );
        std::fs::write(
            dir.join("session.v4.jsonl.zstd"),
            zstd::stream::encode_all(log.as_bytes(), 3).unwrap(),
        )
        .unwrap();
        let first = scan_sessions(&home, Vec::new()).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].1.summary.title, "hola");
        let file = dir.join("session.v4.jsonl.zstd");
        let meta = std::fs::metadata(&file).unwrap();
        let cached = vec![(
            file,
            meta.modified().unwrap(),
            meta.len(),
            first[0].1.summary.clone(),
            0,
            None,
        )];
        let second = scan_sessions(&home, cached).unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].1.summary.id, "session-1");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn windows_the_detail_without_keeping_every_message() {
        let header =
            json!({"type": "session", "version": 4, "id": "s-1", "createdAt": 1, "cwd": "/tmp"});
        let mut lines = vec![header];
        // An early tool call whose result only arrives at the very end: once the
        // call falls out of the window the result must not surface on its own.
        lines.push(json!({"type": "assistant/message", "seq": 1, "time": 1, "data": {"message": {
            "id": "a-1", "content": [{"type": "tool-call", "id": "call_1", "name": "bash", "input": {}}]}}}));
        for i in 0..10 {
            lines.push(json!({"type": "user/message", "seq": 2 + i, "time": 2 + i, "data": {
                "id": format!("m-{i}"), "content": [{"type": "text", "text": format!("hola {i}")}]}}));
        }
        lines.push(
            json!({"type": "tool/result", "seq": 20, "time": 20, "data": {"message": {
            "id": "t-1", "toolCallId": "call_1", "content": [{"type": "text", "text": "done"}]}}}),
        );
        let path = write_log(&lines);

        let last = read_detail(&path, "s-1", Some(3), 0).unwrap();
        let ids: Vec<_> = last.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            ["m-7", "m-8", "m-9"],
            "the tail window keeps only 3 messages"
        );
        assert_eq!(last.next_before.as_deref(), Some("3"));
        assert!(last.has_more);

        let middle = read_detail(&path, "s-1", Some(3), 3).unwrap();
        let ids: Vec<_> = middle.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m-4", "m-5", "m-6"]);
        assert_eq!(middle.next_before.as_deref(), Some("6"));

        let all = read_detail(&path, "s-1", None, 0).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(all.messages.len(), 11);
        assert!(!all.has_more);
        assert!(all.next_before.is_none());
    }

    #[test]
    fn parses_the_live_goal_view() {
        let view = json!({"id": "goal-1", "revision": 6, "objective": "Migrate Boa",
            "phase": "active", "maxGoalRounds": 256, "roundsStarted": 22,
            "createdAt": 1, "updatedAt": 2, "activation": "disarmed"});
        let goal = GoalState::from_live(&view).unwrap();
        assert_eq!(goal.activation.as_deref(), Some("disarmed"));
        assert_eq!(goal.rounds_started, 22);
        assert!(GoalState::from_live(&json!(null)).is_none());
    }

    #[test]
    fn converts_message_content_blocks() {
        let content = json!([
            {"type": "reasoning", "text": "thinking"},
            {"type": "text", "text": "answer"},
            {"type": "tool-call", "id": "call_1", "name": "bash",
             "arguments": "{\"command\":\"ls\"}"}
        ]);
        let parts = content_parts(&content);
        assert_eq!(parts.len(), 3);
        match &parts[2] {
            Part::Tool {
                call_id,
                name,
                status,
                input,
                ..
            } => {
                assert_eq!(call_id, "call_1");
                assert_eq!(name, "bash");
                assert_eq!(status, "running");
                assert_eq!(input.as_ref().unwrap()["command"], "ls");
            }
            other => panic!("expected tool part, got {other:?}"),
        }
    }

    #[test]
    fn keeps_invalid_tool_arguments_as_raw_text() {
        let content = json!([
            {"type": "tool-call", "id": "c1", "name": "x", "arguments": "not json"}
        ]);
        let parts = content_parts(&content);
        match &parts[0] {
            Part::Tool { input, .. } => {
                assert_eq!(input.as_ref().unwrap(), "not json");
            }
            other => panic!("expected tool part, got {other:?}"),
        }
    }

    #[test]
    fn skips_empty_text_blocks() {
        let content = json!([{"type": "text", "text": ""}, {"type": "unknown"}]);
        assert!(content_parts(&content).is_empty());
    }
}
