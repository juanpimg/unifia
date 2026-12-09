//! Unified data model shared by both harness integrations and the HTTP API.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Which harness a session belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Harness {
    Opencode,
    Dsh,
}

impl Harness {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "opencode" => Some(Harness::Opencode),
            "dsh" => Some(Harness::Dsh),
            _ => None,
        }
    }
}

/// A session as shown in the sidebar list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub harness: &'static str,
    pub project: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub running: bool,
    /// True for a hub-side draft that has no harness session yet (dsh creates
    /// its session on the first prompt).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub draft: bool,
}

/// One renderable piece of a message.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Part {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    Tool {
        #[serde(rename = "callId")]
        call_id: String,
        name: String,
        status: String,
        input: Option<Value>,
        output: Option<String>,
        metadata: Option<Value>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileRef>,
    },
    File {
        path: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        mime: Option<String>,
        /// Inline data URI for images small enough to render in the chat.
        #[serde(rename = "dataUri", skip_serializing_if = "Option::is_none")]
        data_uri: Option<String>,
    },
}

/// A media reference attached to a message or produced by a tool.
#[derive(Debug, Clone, Serialize)]
pub struct FileRef {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(rename = "dataUri", skip_serializing_if = "Option::is_none")]
    pub data_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    pub created_at: i64,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionDetail {
    pub session: SessionSummary,
    pub messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub todos: Vec<TodoItem>,
    /// True when older messages exist before this window.
    #[serde(default, rename = "hasMore")]
    pub has_more: bool,
    /// Opaque cursor for the next older page (`?before=`).
    #[serde(rename = "nextBefore", skip_serializing_if = "Option::is_none")]
    pub next_before: Option<String>,
}

/// One entry of an agent's todo list.
#[derive(Debug, Clone, Serialize)]
pub struct TodoItem {
    pub content: String,
    /// pending | in_progress | completed
    pub status: String,
}

/// One selectable model in the composer picker.
#[derive(Debug, Clone, Serialize)]
pub struct ModelOption {
    pub id: String,
    pub provider: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    /// Context window of the model, in tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_limit: Option<u64>,
}

/// The model a session is currently using.
#[derive(Debug, Clone, Serialize)]
pub struct ModelSelection {
    pub id: String,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Reasoning efforts this model accepts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    /// Context window of the model, in tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_limit: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelCatalog {
    pub current: Option<ModelSelection>,
    pub default: Option<ModelSelection>,
    pub models: Vec<ModelOption>,
    pub live: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// A subagent session launched by a parent session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub id: String,
    pub harness: &'static str,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub running: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A dsh goal: a durable objective the harness keeps pursuing across rounds.
#[derive(Debug, Clone, Serialize)]
pub struct GoalState {
    pub id: String,
    pub revision: u64,
    pub objective: String,
    /// active | paused | blocked | complete
    pub phase: String,
    #[serde(rename = "maxGoalRounds")]
    pub max_goal_rounds: u64,
    #[serde(rename = "roundsStarted")]
    pub rounds_started: u64,
    #[serde(rename = "blockedReason", skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<Value>,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    /// Process-local continuation eligibility ("armed"/"disarmed"); only the
    /// live host knows it, so it is absent when read from the session log.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activation: Option<String>,
}

impl GoalState {
    /// Fold one durable `goal/change` payload. `None` means the goal was
    /// cleared (or the payload is a tombstone).
    pub fn from_change(data: &Value) -> Option<Self> {
        if data["kind"].as_str() != Some("goal/change") {
            return None;
        }
        let goal = &data["goal"];
        if goal.is_null() {
            return None;
        }
        Some(Self {
            id: goal["id"].as_str()?.to_string(),
            revision: goal["revision"].as_u64()?,
            objective: goal["objective"].as_str()?.to_string(),
            phase: goal["phase"].as_str()?.to_string(),
            max_goal_rounds: goal["maxGoalRounds"].as_u64().unwrap_or(0),
            rounds_started: data["roundsStarted"].as_u64().unwrap_or(0),
            blocked_reason: goal.get("blockedReason").filter(|v| !v.is_null()).cloned(),
            created_at: data["createdAt"].as_i64().unwrap_or_default(),
            updated_at: data["updatedAt"].as_i64().unwrap_or_default(),
            activation: None,
        })
    }

    /// Parse the live `goals/get` view returned by a dsh host.
    pub fn from_live(view: &Value) -> Option<Self> {
        if !view.is_object() {
            return None;
        }
        Some(Self {
            id: view["id"].as_str()?.to_string(),
            revision: view["revision"].as_u64()?,
            objective: view["objective"].as_str()?.to_string(),
            phase: view["phase"].as_str()?.to_string(),
            max_goal_rounds: view["maxGoalRounds"].as_u64().unwrap_or(0),
            rounds_started: view["roundsStarted"].as_u64().unwrap_or(0),
            blocked_reason: view.get("blockedReason").filter(|v| !v.is_null()).cloned(),
            created_at: view["createdAt"].as_i64().unwrap_or_default(),
            updated_at: view["updatedAt"].as_i64().unwrap_or_default(),
            activation: view["activation"].as_str().map(str::to_string),
        })
    }
}

/// Events broadcast to browser clients over the hub SSE stream.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum HubEvent {
    #[serde(rename = "hello")]
    Hello,
    #[serde(rename = "session.created", rename_all = "camelCase")]
    SessionCreated {
        harness: String,
        session_id: String,
        /// Draft id this session replaces, if the session came from a draft.
        #[serde(skip_serializing_if = "Option::is_none")]
        replaces: Option<String>,
        title: String,
        project: String,
    },
    #[serde(rename = "session.updated", rename_all = "camelCase")]
    SessionUpdated {
        harness: String,
        session_id: String,
        title: String,
    },
    #[serde(rename = "session.status", rename_all = "camelCase")]
    SessionStatus {
        harness: String,
        session_id: String,
        status: String,
        detail: Option<String>,
    },
    #[serde(rename = "message.started", rename_all = "camelCase")]
    MessageStarted {
        harness: String,
        session_id: String,
        message_id: String,
        role: String,
    },
    #[serde(rename = "message.delta", rename_all = "camelCase")]
    MessageDelta {
        harness: String,
        session_id: String,
        message_id: String,
        part: String,
        delta: String,
    },
    #[serde(rename = "message.completed", rename_all = "camelCase")]
    MessageCompleted {
        harness: String,
        session_id: String,
        message_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    #[serde(rename = "tool.started", rename_all = "camelCase")]
    ToolStarted {
        harness: String,
        session_id: String,
        message_id: String,
        call_id: String,
        name: String,
        input: Option<Value>,
    },
    #[serde(rename = "tool.finished", rename_all = "camelCase")]
    ToolFinished {
        harness: String,
        session_id: String,
        message_id: String,
        call_id: String,
        name: String,
        status: String,
        output: Option<String>,
        metadata: Option<Value>,
    },
    #[serde(rename = "permission.asked", rename_all = "camelCase")]
    PermissionAsked {
        harness: String,
        session_id: String,
        request_id: String,
        action: String,
        resources: Vec<String>,
    },
    #[serde(rename = "form.asked", rename_all = "camelCase")]
    FormAsked {
        harness: String,
        session_id: String,
        form: Value,
    },
    #[serde(rename = "form.resolved", rename_all = "camelCase")]
    FormResolved {
        harness: String,
        session_id: String,
        form_id: String,
    },
    #[serde(rename = "usage", rename_all = "camelCase")]
    Usage {
        harness: String,
        session_id: String,
        input_tokens: u64,
        output_tokens: u64,
        reasoning_tokens: u64,
        cache_read_tokens: u64,
        cache_write_tokens: u64,
        /// Cost reported by the harness for this step, when it knows one.
        cost: f64,
    },
    /// A joined node reported activity; the UI should refresh its sessions.
    #[serde(rename = "node.changed", rename_all = "camelCase")]
    NodeChanged { server: String },
    #[serde(rename = "error", rename_all = "camelCase")]
    Error {
        harness: String,
        session_id: Option<String>,
        message: String,
    },
}
