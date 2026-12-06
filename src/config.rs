//! Runtime configuration, entirely environment driven.

use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    /// Explicit OpenCode server override (`UNIFIA_OPENCODE_URL`).
    pub opencode_url: Option<String>,
    /// Explicit OpenCode password override (`UNIFIA_OPENCODE_PASSWORD`).
    pub opencode_password: Option<String>,
    pub dsh_home: PathBuf,
    /// Optional shared secret; when set, the UI and API require `?token=` or a
    /// cookie carrying it.
    pub access_token: Option<String>,
    pub default_project: String,
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

impl Config {
    pub fn from_env() -> Self {
        let host = std::env::var("UNIFIA_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let port = std::env::var("UNIFIA_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(8080);
        let dsh_home = std::env::var_os("DSH_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home().join(".dsh"));
        let default_project = std::env::var("UNIFIA_DEFAULT_PROJECT").unwrap_or_else(|_| {
            std::env::current_dir()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "/".to_string())
        });
        Self {
            host,
            port,
            opencode_url: std::env::var("UNIFIA_OPENCODE_URL").ok(),
            opencode_password: std::env::var("UNIFIA_OPENCODE_PASSWORD").ok(),
            dsh_home,
            access_token: std::env::var("UNIFIA_TOKEN").ok().filter(|t| !t.is_empty()),
            default_project,
        }
    }
}
