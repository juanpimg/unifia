//! Discover and stop the harness UIs running on this machine.
//!
//! Unifia talks to OpenCode and dsh through their local services; the desktop
//! UIs on top of them (Rune, the dsh web app) are the memory hogs. This module
//! lists those processes and lets the user stop the ones that are safe to
//! stop: the OpenCode server Unifia depends on is always protected.

use anyhow::{Result, bail};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct HarnessProcess {
    pub name: String,
    pub pid: u32,
    pub rss_mb: u64,
    /// dsh-ui | opencode-ui | opencode-server
    pub kind: String,
    /// Protected processes cannot be stopped from the hub.
    pub protected: bool,
    /// Short command line for the UI.
    pub detail: String,
}

fn read(path: String) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

fn rss_mb(pid: u32) -> u64 {
    let status = read(format!("/proc/{pid}/status")).unwrap_or_default();
    status
        .lines()
        .find(|line| line.starts_with("VmRSS:"))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|kb| kb.parse::<u64>().ok())
        .map(|kb| kb / 1024)
        .unwrap_or(0)
}

fn classify(args: &[String]) -> Option<(String, String, bool, String)> {
    let joined = args.join(" ");
    let first = args.first().map(String::as_str).unwrap_or("");
    // dsh web: the DeepSeek Harness web UI.
    if joined.contains("@deepseek-ai/dsh") && args.iter().any(|arg| arg == "web") {
        return Some((
            "dsh web".to_string(),
            "dsh-ui".to_string(),
            false,
            "DeepSeek Harness web UI".to_string(),
        ));
    }
    // OpenCode desktop UI (Rune).
    if first.ends_with("opencode-rune") {
        return Some((
            "OpenCode Rune".to_string(),
            "opencode-ui".to_string(),
            false,
            "OpenCode desktop UI".to_string(),
        ));
    }
    // The OpenCode server is Unifia's data source: never stop it here.
    if first.ends_with("opencode") && args.iter().any(|arg| arg == "serve") {
        return Some((
            "OpenCode server".to_string(),
            "opencode-server".to_string(),
            true,
            "local OpenCode API used by Unifia".to_string(),
        ));
    }
    None
}

/// Harness processes on this machine, biggest first.
pub fn list() -> Vec<HarnessProcess> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Some(cmdline) = read(format!("/proc/{pid}/cmdline")) else {
            continue;
        };
        let args: Vec<String> = cmdline
            .split('\0')
            .filter(|arg| !arg.is_empty())
            .map(str::to_string)
            .collect();
        if args.is_empty() {
            continue;
        }
        let Some((name, kind, protected, detail)) = classify(&args) else {
            continue;
        };
        out.push(HarnessProcess {
            name,
            pid,
            rss_mb: rss_mb(pid),
            kind,
            protected,
            detail,
        });
    }
    out.sort_by_key(|process| std::cmp::Reverse(process.rss_mb));
    out
}

/// Stop one harness process with SIGTERM after re-checking what it is.
pub fn stop(pid: u32) -> Result<HarnessProcess> {
    let process = list()
        .into_iter()
        .find(|process| process.pid == pid)
        .ok_or_else(|| anyhow::anyhow!("process {pid} is not a harness UI"))?;
    if process.protected {
        bail!(
            "{} is Unifia's data source and cannot be stopped here",
            process.name
        );
    }
    let status = std::process::Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()?;
    if !status.success() {
        bail!("could not stop {}", process.name);
    }
    Ok(process)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn classifies_harness_processes() {
        let dsh = classify(&args(
            "/home/jp/.local/opt/node24/bin/node /home/jp/.local/opt/node24/lib/node_modules/@deepseek-ai/dsh/lib/bin.js web --no-open --host 100.91.197.78",
        ))
        .unwrap();
        assert_eq!(dsh.0, "dsh web");
        assert!(!dsh.2);

        let rune = classify(&args("/usr/bin/opencode-rune")).unwrap();
        assert_eq!(rune.1, "opencode-ui");
        assert!(!rune.2);

        let serve = classify(&args("/home/jp/.opencode/bin/opencode serve --service")).unwrap();
        assert_eq!(serve.1, "opencode-server");
        assert!(serve.2, "the OpenCode server must be protected");

        assert!(classify(&args("/usr/bin/bash -lc ls")).is_none());
        assert!(classify(&args("/usr/bin/plasma_session")).is_none());
    }
}
