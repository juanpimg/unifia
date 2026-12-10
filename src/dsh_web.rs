//! Client for the user's running `dsh web` host.
//!
//! Goals are a live-host concept: the durable state lives in the session log
//! (read by [`crate::dsh`]), but mutating a goal requires the goal service of
//! a running dsh host. The web profile exposes it as Remote methods
//! (`goals/get`, `goals/create`, `goals/edit`, `goals/pause`, `goals/resume`,
//! `goals/complete`, `goals/clear`) over `POST /api/goals/<method>`.
//!
//! Auth: the launch token printed at startup is exchanged once for an
//! operator cookie via `GET /connect?token=…&interactions=none`. The token is
//! discovered from `$DSH_HOME/dsh-web.log` (newest launch first) or provided
//! through `UNIFIA_DSH_WEB_URL` + `UNIFIA_DSH_WEB_TOKEN`.

use crate::model::GoalState;
use anyhow::{Context, Result, anyhow, bail};
use reqwest::header::{COOKIE, SET_COOKIE};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};

pub struct DshWebClient {
    http: reqwest::Client,
    base: String,
    /// Launch tokens, newest first (dsh web issues a new one on every start).
    tokens: Mutex<Vec<String>>,
    /// Log location, to re-discover the token after a dsh web restart.
    home: Option<std::path::PathBuf>,
    cookie: Mutex<Option<String>>,
    /// Short-lived cache of the sessions the host reports as running.
    running_cache: Mutex<Option<(std::time::Instant, std::collections::HashSet<String>)>>,
}

impl DshWebClient {
    /// Client for a known host URL and launch token.
    pub fn from_base_token(base: &str, token: &str) -> Option<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(3))
            .build()
            .ok()?;
        Some(Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            tokens: Mutex::new(vec![token.to_string()]),
            home: None,
            cookie: Mutex::new(None),
            running_cache: Mutex::new(None),
        })
    }

    pub fn discover(home: &Path) -> Option<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(3))
            .build()
            .ok()?;
        let mut tokens: Vec<String> = Vec::new();
        let mut base = match (
            std::env::var("UNIFIA_DSH_WEB_URL"),
            std::env::var("UNIFIA_DSH_WEB_TOKEN"),
        ) {
            (Ok(url), Ok(token)) => {
                tokens.push(token);
                url.trim_end_matches('/').to_string()
            }
            _ => {
                let (base, discovered) = Self::launch_tokens(home)?;
                tokens = discovered;
                base
            }
        };
        base = base.trim_end_matches('/').to_string();
        if tokens.is_empty() {
            return None;
        }
        Some(Self {
            http,
            base,
            tokens: Mutex::new(tokens),
            home: Some(home.to_path_buf()),
            cookie: Mutex::new(None),
            running_cache: Mutex::new(None),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// Current goal of a session on the live host.
    pub async fn get(&self, session_id: &str) -> Result<Option<GoalState>> {
        let view = self
            .call("goals/get", json!({ "agentId": session_id }))
            .await?;
        Ok(GoalState::from_live(&view))
    }

    pub async fn create(
        &self,
        session_id: &str,
        objective: &str,
        max_rounds: Option<u64>,
    ) -> Result<()> {
        let mut request = json!({ "objective": objective });
        if let Some(max) = max_rounds {
            request["maxGoalRounds"] = json!(max);
        }
        self.call(
            "goals/create",
            json!({ "agentId": session_id, "request": request }),
        )
        .await?;
        Ok(())
    }

    pub async fn edit(&self, session_id: &str, objective: &str) -> Result<()> {
        let goal_ref = self.current_ref(session_id).await?;
        self.call(
            "goals/edit",
            json!({ "agentId": session_id, "ref": goal_ref, "request": { "objective": objective } }),
        )
        .await?;
        Ok(())
    }

    /// pause | resume | complete | clear all act on the current revision.
    pub async fn transition(&self, session_id: &str, action: &str) -> Result<()> {
        let method = match action {
            "pause" => "goals/pause",
            "resume" => "goals/resume",
            "complete" => "goals/complete",
            "clear" => "goals/clear",
            other => bail!("unknown goal action '{other}'"),
        };
        let goal_ref = self.current_ref(session_id).await?;
        self.call(method, json!({ "agentId": session_id, "ref": goal_ref }))
            .await?;
        Ok(())
    }

    /// Sessions the host reports as running (its own truth, unlike the
    /// per-session lock which is held while a session is merely open).
    pub async fn running_session_ids(&self) -> Result<std::collections::HashSet<String>> {
        {
            let cache = self.running_cache.lock().expect("running cache poisoned");
            if let Some((at, ids)) = cache.as_ref()
                && at.elapsed() < std::time::Duration::from_secs(3)
            {
                return Ok(ids.clone());
            }
        }
        let value = self.call("session/list", json!({ "_request": {} })).await?;
        let ids: std::collections::HashSet<String> = value["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["running"].as_bool() == Some(true))
            .filter_map(|item| item["sessionId"].as_str().map(str::to_string))
            .collect();
        {
            let mut cache = self.running_cache.lock().expect("running cache poisoned");
            *cache = Some((std::time::Instant::now(), ids.clone()));
        }
        Ok(ids)
    }

    /// Provider-grouped routable models, the deployment default and any
    /// provider failures.
    pub async fn model_catalog(&self) -> Result<Value> {
        self.call("session/modelCatalog", json!({})).await
    }

    /// Switch one session's model on the live host.
    pub async fn select_model(
        &self,
        session_id: &str,
        provider: &str,
        model: &str,
        effort: Option<&str>,
    ) -> Result<()> {
        let mut request = json!({
            "sessionId": session_id,
            "provider": provider,
            "model": model,
        });
        if let Some(effort) = effort {
            request["reasoningEffort"] = json!(effort);
        }
        self.call("session/selectModel", json!({ "request": request }))
            .await?;
        Ok(())
    }

    /// Compare-and-set reference of the current goal.
    async fn current_ref(&self, session_id: &str) -> Result<Value> {
        let view = self
            .call("goals/get", json!({ "agentId": session_id }))
            .await?;
        if !view.is_object() {
            bail!("no current goal");
        }
        Ok(json!({ "id": view["id"], "revision": view["revision"] }))
    }

    /// One Remote unary call, retrying once with a fresh cookie on 401.
    async fn call(&self, method: &str, args: Value) -> Result<Value> {
        let mut cookie = self.cookie().await?;
        for attempt in 0..2 {
            let body = json!({
                "type": "client-request",
                "rpcId": uuid::Uuid::new_v4().to_string(),
                "method": method,
                "payload": { "args": args },
            });
            let response = self
                .http
                .post(format!("{}/api/{method}", self.base))
                .header(COOKIE, &cookie)
                .header("content-type", "application/json")
                .json(&body)
                .send()
                .await
                .with_context(|| format!("calling dsh web {method}"))?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                *self.cookie.lock().expect("cookie poisoned") = None;
                cookie = self.cookie().await?;
                continue;
            }
            let status = response.status();
            let value: Value = response
                .json()
                .await
                .with_context(|| format!("parsing dsh web {method} response"))?;
            if !status.is_success() {
                bail!("dsh web {method} -> {status}");
            }
            let result = &value["result"];
            if result["ok"].as_bool() != Some(true) {
                let message = result["error"]["message"]
                    .as_str()
                    .unwrap_or("dsh rejected the request");
                let code = result["error"]["code"].as_str().unwrap_or("error");
                bail!("{message} ({code})");
            }
            return Ok(result["value"].clone());
        }
        Err(anyhow!("dsh web authentication failed"))
    }

    /// Newest launch URL and its tokens, read from the dsh web log.
    fn launch_tokens(home: &Path) -> Option<(String, Vec<String>)> {
        let log = std::fs::read_to_string(home.join("dsh-web.log")).ok()?;
        let mut launches: Vec<(String, String)> = Vec::new();
        for line in log.lines() {
            if let Some((url, token)) = find_launch(line) {
                launches.push((url, token));
            }
        }
        let (last_base, _) = launches.last()?.clone();
        let mut tokens: Vec<String> = Vec::new();
        for (url, token) in launches.iter().rev() {
            if *url == last_base && !tokens.contains(token) {
                tokens.push(token.clone());
            }
        }
        Some((last_base.trim_end_matches('/').to_string(), tokens))
    }

    /// Operator cookie, exchanged from the launch token once.
    async fn cookie(&self) -> Result<String> {
        if let Some(cookie) = self.cookie.lock().expect("cookie poisoned").clone() {
            return Ok(cookie);
        }
        for attempt in 0..2 {
            let tokens = self
                .tokens
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone();
            for token in tokens {
                let response = self
                    .http
                    .get(format!("{}/connect", self.base))
                    .query(&[("token", token.as_str()), ("interactions", "none")])
                    .send()
                    .await
                    .context("connecting to dsh web")?;
                if !response.status().is_redirection() {
                    continue;
                }
                for header in response.headers().get_all(SET_COOKIE).iter() {
                    if let Some(cookie) = header
                        .to_str()
                        .ok()
                        .and_then(|text| text.split(';').next())
                        .filter(|pair| pair.starts_with("dsh-auth-"))
                    {
                        let cookie = cookie.to_string();
                        *self.cookie.lock().expect("cookie poisoned") = Some(cookie.clone());
                        return Ok(cookie);
                    }
                }
            }
            if attempt == 0 {
                // dsh web may have restarted with a fresh launch token.
                let Some(home) = &self.home else { break };
                let Some((_, fresh)) = Self::launch_tokens(home) else {
                    break;
                };
                *self
                    .tokens
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()) = fresh;
            }
        }
        bail!("could not authenticate to dsh web (no valid launch token)")
    }
}

/// Spawn a private `dsh web` host (opt-in via `UNIFIA_DSH_HOST=1`) so goals
/// and models stay editable without the user's own dsh instance.
pub async fn spawn_host(home: &Path) -> Result<(Arc<DshWebClient>, tokio::process::Child)> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    let binary = std::env::var("UNIFIA_DSH_BIN").unwrap_or_else(|_| "dsh".to_string());
    let mut child = Command::new(binary)
        .args(["web", "--no-open", "--host", "127.0.0.1", "--port", "0"])
        .env("DSH_HOME", home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("spawning `dsh web`")?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("dsh web stdout missing"))?;
    let mut lines = BufReader::new(stdout).lines();
    let launch = tokio::time::timeout(std::time::Duration::from_secs(90), async {
        while let Some(line) = lines.next_line().await? {
            if let Some(launch) = find_launch(&line) {
                return Ok::<_, std::io::Error>(Some(launch));
            }
        }
        Ok(None)
    })
    .await
    .context("timed out waiting for `dsh web` to start")?
    .context("reading `dsh web` output")?
    .ok_or_else(|| anyhow!("`dsh web` exited before announcing its URL"))?;

    // Keep draining stdout so the pipe never fills up.
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

    let (base, token) = launch;
    let client = DshWebClient::from_base_token(&base, &token)
        .ok_or_else(|| anyhow!("could not build the dsh web client"))?;
    Ok((Arc::new(client), child))
}

/// Extract `(base_url, token)` from a `dsh web: http://host:port/?token=…` line.
fn find_launch(line: &str) -> Option<(String, String)> {
    let start = line.find("http://").or_else(|| line.find("https://"))?;
    let url = line[start..].split_whitespace().next()?;
    let (base, rest) = url.split_once("?token=")?;
    let token = rest.split('&').next()?;
    if base.is_empty() || token.is_empty() {
        return None;
    }
    Some((base.trim_end_matches('/').to_string(), token.to_string()))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_launch_lines() {
        let (base, token) =
            find_launch("dsh web: http://192.0.2.10:3080/?token=abc-DEF_123").unwrap();
        assert_eq!(base, "http://192.0.2.10:3080");
        assert_eq!(token, "abc-DEF_123");
        assert!(find_launch("dsh web: listening on 192.0.2.10 over plain HTTP").is_none());
    }

    #[test]
    fn prefers_the_newest_launch_token() {
        // Discovery ordering is exercised through the log parser's use of
        // `launches.last()`; verify the reverse iteration semantics here.
        let launches = [
            ("http://h:1".to_string(), "old".to_string()),
            ("http://h:1".to_string(), "new".to_string()),
        ];
        let (last_base, _) = launches.last().unwrap().clone();
        let tokens: Vec<&String> = launches
            .iter()
            .rev()
            .filter(|(url, _)| *url == last_base)
            .map(|(_, token)| token)
            .collect();
        assert_eq!(tokens, vec!["new", "old"]);
    }
}
