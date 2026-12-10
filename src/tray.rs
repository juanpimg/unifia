//! `unifia tray`: a StatusNotifierItem to control the hub from the desktop.
//!
//! The icon lives in the system tray (KDE, GNOME with the AppIndicator
//! extension, sway/wlroots bars…) and offers the important actions: open the
//! hub, show the QR for the phone, jump to the machines panel and stop or
//! restart the service.

use anyhow::{Context, Result};
use ksni::TrayMethods;
use ksni::menu::{MenuItem, StandardItem};
use std::path::PathBuf;
use std::process::Command;

pub async fn run(args: &[String]) -> Result<()> {
    let mut base: Option<String> = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--url" => base = it.next().cloned(),
            "-h" | "--help" => {
                println!(
                    "unifia tray [--url http://127.0.0.1:3000]\n\n\
                     Shows a tray icon to open the hub, display the access QR, manage machines\n\
                     and stop or restart the service (systemctl --user)."
                );
                return Ok(());
            }
            other => {
                return Err(anyhow::anyhow!(
                    "unknown option '{other}' (try: unifia tray --help)"
                ));
            }
        }
    }
    let port = crate::qr::detect_port()
        .or_else(|| {
            std::env::var("UNIFIA_PORT")
                .ok()
                .and_then(|port| port.parse().ok())
        })
        .unwrap_or(8080);
    let base = base.unwrap_or_else(|| format!("http://127.0.0.1:{port}"));
    install_icon();
    let tray = UnifiaTray {
        base,
        token: crate::config::public_token(),
    };
    let _handle = tray
        .spawn()
        .await
        .context("could not register the tray icon (is a StatusNotifierWatcher running?)")?;
    // The menu drives everything; stay alive until the user quits.
    std::future::pending::<()>().await;
    Ok(())
}

struct UnifiaTray {
    base: String,
    token: Option<String>,
}

impl UnifiaTray {
    fn url(&self, path: &str) -> String {
        match &self.token {
            Some(token) => {
                let separator = if path.contains('?') { '&' } else { '?' };
                format!("{}{path}{separator}token={token}", self.base)
            }
            None => format!("{}{path}", self.base),
        }
    }

    fn open(&self, path: &str) {
        let _ = Command::new("xdg-open").arg(self.url(path)).spawn();
    }
}

fn item(label: &str, activate: impl Fn(&mut UnifiaTray) + Send + 'static) -> MenuItem<UnifiaTray> {
    StandardItem {
        label: label.to_string(),
        activate: Box::new(activate),
        ..Default::default()
    }
    .into()
}

fn header(label: &str) -> MenuItem<UnifiaTray> {
    StandardItem {
        label: label.to_string(),
        enabled: false,
        ..Default::default()
    }
    .into()
}

fn systemctl(action: &str) {
    let _ = Command::new("systemctl")
        .args(["--user", action, "unifia"])
        .spawn();
}

impl ksni::Tray for UnifiaTray {
    fn id(&self) -> String {
        "unifia".to_string()
    }

    fn icon_name(&self) -> String {
        "unifia".to_string()
    }

    fn title(&self) -> String {
        "Unifia".to_string()
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        self.open("/");
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        vec![
            header(&self.base),
            MenuItem::Separator,
            item("Open Unifia", |tray| tray.open("/")),
            item("Show QR for phone", |tray| tray.open("/api/qr")),
            item("Machines…", |tray| tray.open("/#machines")),
            MenuItem::Separator,
            item("Restart hub", |_| systemctl("restart")),
            item("Stop hub", |_| {
                // Stop the hub and this icon: the user wants Unifia gone,
                // not a stray tray process.
                let _ = Command::new("systemctl")
                    .args(["--user", "stop", "unifia"])
                    .status();
                std::process::exit(0);
            }),
            MenuItem::Separator,
            item("Quit tray icon", |_| std::process::exit(0)),
        ]
    }
}

/// Make the icon visible to the tray theme: an SVG in the user's hicolor set.
fn install_icon() {
    const ICON: &str = include_str!("../static/icon.svg");
    let Some(home) = std::env::var_os("HOME") else {
        return;
    };
    let dir = PathBuf::from(home).join(".local/share/icons/hicolor/scalable/apps");
    let path = dir.join("unifia.svg");
    if std::fs::read_to_string(&path).is_ok_and(|existing| existing == ICON) {
        return;
    }
    if std::fs::create_dir_all(&dir).is_ok() {
        let _ = std::fs::write(&path, ICON);
    }
}
