//! Remote Unifia nodes: one master hub aggregates the others.
//!
//! A node is just another Unifia instance. The master keeps a small registry
//! (`~/.config/unifia/nodes.json`, or `UNIFIA_NODES`) with each node's URL and
//! access token, and proxies `/remote/<node>/api/*` to it, so the UI can drive
//! a node's OpenCode and dsh exactly like the local ones.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeConfig {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub token: String,
}

/// Public view of a node (never exposes the token).
#[derive(Debug, Clone, Serialize)]
pub struct NodeInfo {
    pub name: String,
    pub url: String,
}

pub struct Nodes {
    path: PathBuf,
    entries: Mutex<BTreeMap<String, NodeConfig>>,
    http: reqwest::Client,
}

/// Lowercase, URL-safe node name (runs of separators collapse to one dash).
pub fn normalize_name(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for c in name.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "node".to_string()
    } else {
        out.chars().take(32).collect()
    }
}

/// CA bundle paths from `UNIFIA_NODES_CA` (comma or colon separated).
fn ca_paths(value: &str) -> Vec<String> {
    value
        .split([',', ':'])
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect()
}

fn parse_env_nodes(value: &str) -> Vec<NodeConfig> {
    value
        .split(',')
        .filter_map(|entry| {
            let entry = entry.trim();
            if entry.is_empty() {
                return None;
            }
            let (name, rest) = entry.split_once('=')?;
            let (url, token) = match rest.split_once('|') {
                Some((url, token)) => (url, token),
                None => (rest, ""),
            };
            Some(NodeConfig {
                name: normalize_name(name),
                url: url.trim().trim_end_matches('/').to_string(),
                token: token.trim().to_string(),
            })
        })
        .collect()
}

impl Nodes {
    pub fn load(path: PathBuf) -> Result<Self> {
        let mut entries = BTreeMap::new();
        if let Ok(raw) = std::fs::read(&path) {
            let parsed: Vec<NodeConfig> = serde_json::from_slice(&raw)
                .with_context(|| format!("parsing {}", path.display()))?;
            for node in parsed {
                entries.insert(normalize_name(&node.name), node);
            }
        }
        if let Ok(value) = std::env::var("UNIFIA_NODES") {
            for mut node in parse_env_nodes(&value) {
                node.name = normalize_name(&node.name);
                entries.insert(node.name.clone(), node);
            }
        }
        let mut builder =
            reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(5));
        // Nodes may serve HTTPS with a private CA (Tailscale, mkcert, a
        // self-signed certificate…).
        if let Ok(ca) = std::env::var("UNIFIA_NODES_CA") {
            for path in ca_paths(&ca) {
                let pem =
                    std::fs::read(&path).with_context(|| format!("reading the node CA {path}"))?;
                let cert = reqwest::Certificate::from_pem(&pem)
                    .with_context(|| format!("parsing the node CA {path}"))?;
                builder = builder.add_root_certificate(cert);
            }
        }
        if std::env::var("UNIFIA_NODES_INSECURE")
            .is_ok_and(|value| !value.is_empty() && value != "0" && value != "false")
        {
            tracing::warn!("UNIFIA_NODES_INSECURE: node certificates are not verified");
            builder = builder.danger_accept_invalid_certs(true);
        }
        let http = builder.build().context("building the node HTTP client")?;
        Ok(Self {
            path,
            entries: Mutex::new(entries),
            http,
        })
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn list(&self) -> Vec<NodeInfo> {
        self.entries
            .lock()
            .expect("nodes poisoned")
            .values()
            .map(|node| NodeInfo {
                name: node.name.clone(),
                url: node.url.clone(),
            })
            .collect()
    }

    /// Validate an inbound push from a node: the registry token must match.
    /// Returns the canonical node name on success.
    pub fn authorize(&self, name: &str, token: &str) -> Option<String> {
        if token.is_empty() {
            return None;
        }
        let entries = self.entries.lock().expect("nodes poisoned");
        let node = entries.get(&normalize_name(name))?;
        (node.token == token).then(|| node.name.clone())
    }

    pub fn get(&self, name: &str) -> Option<NodeConfig> {
        self.entries
            .lock()
            .expect("nodes poisoned")
            .get(&normalize_name(name))
            .cloned()
    }

    /// Register (or update) a node after checking that it answers.
    pub async fn join(&self, name: Option<&str>, url: &str, token: &str) -> Result<NodeInfo> {
        let url = url.trim().trim_end_matches('/').to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            bail!("the node URL must start with http:// or https://");
        }
        let name = normalize_name(name.unwrap_or_else(|| {
            url.trim_start_matches("http://")
                .trim_start_matches("https://")
                .split(':')
                .next()
                .unwrap_or("node")
        }));
        let mut request = self
            .http
            .get(format!("{url}/api/status"))
            .timeout(std::time::Duration::from_secs(8));
        if !token.is_empty() {
            request = request.header(reqwest::header::COOKIE, format!("unifia_token={token}"));
        }
        let response = request
            .send()
            .await
            .with_context(|| format!("connecting to {url}"))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            bail!("{url} rejected the token: pass the node's UNIFIA_TOKEN");
        }
        if !response.status().is_success() {
            bail!("{url} answered {}", response.status());
        }
        let node = NodeConfig {
            name: name.clone(),
            url: url.clone(),
            token: token.to_string(),
        };
        let info = NodeInfo { name, url };
        {
            let mut entries = self.entries.lock().expect("nodes poisoned");
            entries.insert(node.name.clone(), node);
        }
        self.persist()?;
        Ok(info)
    }

    pub fn remove(&self, name: &str) -> Result<bool> {
        let removed = self
            .entries
            .lock()
            .expect("nodes poisoned")
            .remove(&normalize_name(name))
            .is_some();
        if removed {
            self.persist()?;
        }
        Ok(removed)
    }

    fn persist(&self) -> Result<()> {
        let entries: Vec<NodeConfig> = self
            .entries
            .lock()
            .expect("nodes poisoned")
            .values()
            .cloned()
            .collect();
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        let text = serde_json::to_vec_pretty(&entries)?;
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true).mode(0o600);
            let mut file = options
                .open(&self.path)
                .with_context(|| format!("opening {}", self.path.display()))?;
            file.write_all(&text)?;
        }
        #[cfg(not(unix))]
        std::fs::write(&self.path, text)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_node_names() {
        assert_eq!(normalize_name("jp-3"), "jp-3");
        assert_eq!(normalize_name("  JP 3 "), "jp-3");
        assert_eq!(normalize_name(""), "node");
        assert_eq!(normalize_name("a/very/long/../../name"), "a-very-long-name");
    }

    #[test]
    fn parses_ca_paths() {
        assert_eq!(
            ca_paths("/etc/ssl/a.pem, /etc/ssl/b.pem"),
            ["/etc/ssl/a.pem", "/etc/ssl/b.pem"]
        );
        assert_eq!(ca_paths("/a.pem:/b.pem"), ["/a.pem", "/b.pem"]);
        assert!(ca_paths(" , ").is_empty());
    }

    #[test]
    fn parses_env_nodes() {
        let nodes = parse_env_nodes(
            "jp-3=http://100.0.0.3:3000|tok3, bad entry, jp-2=http://100.0.0.2:3000",
        );
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].name, "jp-3");
        assert_eq!(nodes[0].token, "tok3");
        assert_eq!(nodes[1].url, "http://100.0.0.2:3000");
        assert!(nodes[1].token.is_empty());
    }

    #[test]
    fn loads_and_persists_nodes() {
        let dir = std::env::temp_dir().join(format!("unifia-nodes-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("nodes.json");
        std::fs::write(
            &path,
            r#"[{"name":"jp-2","url":"http://node.test:3000","token":"t"}]"#,
        )
        .unwrap();
        let nodes = Nodes::load(path.clone()).unwrap();
        assert_eq!(nodes.list().len(), 1);
        assert_eq!(nodes.get("jp-2").unwrap().url, "http://node.test:3000");
        assert!(nodes.get("nope").is_none());
        nodes.remove("jp-2").unwrap();
        let reloaded = Nodes::load(path).unwrap();
        assert!(reloaded.list().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn authorizes_pushes_with_the_registered_node_token() {
        let path =
            std::env::temp_dir().join(format!("unifia-auth-{}/nodes.json", std::process::id()));
        let nodes = Nodes::load(path.clone()).unwrap();
        nodes.entries.lock().unwrap().insert(
            "jp-2".to_string(),
            NodeConfig {
                name: "jp-2".into(),
                url: "http://n:3000".into(),
                token: "secret".into(),
            },
        );
        assert_eq!(nodes.authorize("JP 2", "secret").as_deref(), Some("jp-2"));
        assert_eq!(nodes.authorize("jp-2", "wrong"), None);
        assert_eq!(nodes.authorize("jp-2", ""), None);
        assert_eq!(nodes.authorize("unknown", "secret"), None);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn missing_file_is_an_empty_registry() {
        let path = std::path::PathBuf::from("/nonexistent/unifia/nodes.json");
        let nodes = Nodes::load(path).unwrap();
        assert!(nodes.list().is_empty());
    }
}
