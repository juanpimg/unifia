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
    /// PEM certificate chain and key for HTTPS (`UNIFIA_TLS_CERT` / `_KEY`).
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    /// Spawn a private `dsh web` host instead of using the running one.
    pub dsh_host: bool,
    /// Master hub to push activity notifications to (`UNIFIA_UPSTREAM`).
    pub upstream: Option<String>,
    /// Name this node announces when pushing (`UNIFIA_NODE_NAME`, default hostname).
    pub node_name: String,
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// `$XDG_CONFIG_HOME/unifia` (defaults to `~/.config/unifia`).
pub fn config_dir() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"))
        .join("unifia")
}

fn state_dir() -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local/state"))
        .join("unifia")
}

/// A URL-safe random token (32 chars).
fn random_token() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..32)
        .map(|_| {
            const ALPHABET: &[u8] =
                b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
            ALPHABET[rng.r#gen_range(0..ALPHABET.len())] as char
        })
        .collect()
}

/// Where the access token is persisted.
pub fn token_path() -> PathBuf {
    state_dir().join("token")
}

fn write_token(token: &str) -> Option<()> {
    let path = token_path();
    std::fs::create_dir_all(path.parent()?).ok()?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let mut file = options.open(&path).ok()?;
    file.write_all(token.as_bytes()).ok()?;
    Some(())
}

/// Token persisted for this user, created on first use (mode 0600).
fn load_or_create_token() -> Option<String> {
    let path = token_path();
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let token = existing.trim();
        if !token.is_empty() {
            return Some(token.to_string());
        }
    }
    let token = random_token();
    write_token(&token)?;
    Some(token)
}

/// Replace the stored token with a fresh one. The running hub keeps the old
/// one until it restarts, and nodes/cookies must be updated too.
pub fn rotate_token() -> Option<String> {
    let token = random_token();
    write_token(&token)?;
    Some(token)
}

/// The access token to use for URLs and QR codes: explicit env or stored one.
pub fn public_token() -> Option<String> {
    match std::env::var("UNIFIA_TOKEN") {
        Ok(token) if !token.is_empty() => Some(token),
        _ => std::fs::read_to_string(state_dir().join("token"))
            .ok()
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty()),
    }
}

fn truthy(name: &str) -> bool {
    std::env::var(name)
        .map(|value| !value.is_empty() && value != "0" && value != "false")
        .unwrap_or(false)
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
        // Access is token-protected by default; the token persists so phone
        // cookies stay valid. UNIFIA_NO_AUTH=1 disables it entirely.
        let access_token = if truthy("UNIFIA_NO_AUTH") {
            None
        } else {
            match std::env::var("UNIFIA_TOKEN") {
                Ok(token) if !token.is_empty() => Some(token),
                _ => load_or_create_token(),
            }
        };
        Self {
            host,
            port,
            opencode_url: std::env::var("UNIFIA_OPENCODE_URL").ok(),
            opencode_password: std::env::var("UNIFIA_OPENCODE_PASSWORD").ok(),
            dsh_home,
            access_token,
            default_project,
            tls_cert: std::env::var_os("UNIFIA_TLS_CERT").map(PathBuf::from),
            tls_key: std::env::var_os("UNIFIA_TLS_KEY").map(PathBuf::from),
            dsh_host: truthy("UNIFIA_DSH_HOST"),
            upstream: std::env::var("UNIFIA_UPSTREAM")
                .ok()
                .map(|url| url.trim().trim_end_matches('/').to_string())
                .filter(|url| !url.is_empty()),
            node_name: crate::nodes::normalize_name(
                &std::env::var("UNIFIA_NODE_NAME").unwrap_or_else(|_| hostname()),
            ),
        }
    }
}

/// Best-effort machine name for node announcements.
fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .map(|name| name.trim().to_string())
        .ok()
        .filter(|name| !name.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "unifia-node".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_tokens_are_url_safe_and_unique() {
        let first = random_token();
        let second = random_token();
        assert_eq!(first.len(), 32);
        assert!(
            first
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
        assert_ne!(first, second);
    }
}
