//! `unifia qr`: print a scannable terminal QR code for this hub.
//!
//! The URL is derived from the running server when possible: the port is
//! detected from the listening socket of the `unifia` process (so it follows
//! `UNIFIA_PORT` or any override), and the host prefers the Tailscale IPv4
//! address so the code works from a phone anywhere.

use anyhow::{Result, anyhow};
use qrcodegen::{QrCode, QrCodeEcc};
use std::collections::HashSet;

const DEFAULT_PORT: u16 = 8080;

pub fn run(args: &[String]) -> Result<()> {
    let mut host: Option<String> = None;
    let mut port: Option<u16> = None;
    let mut url: Option<String> = None;
    let mut plain = false;
    let mut include_token = true;
    let mut url_only = false;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--host" => host = it.next().cloned(),
            "--port" => {
                port = Some(
                    it.next()
                        .and_then(|p| p.parse().ok())
                        .ok_or_else(|| anyhow!("--port needs a number"))?,
                )
            }
            "--url" => url = it.next().cloned(),
            "--plain" => plain = true,
            "--no-token" => include_token = false,
            "--url-only" => url_only = true,
            "-h" | "--help" => {
                print_usage();
                return Ok(());
            }
            other => return Err(anyhow!("unknown option '{other}' (try: unifia qr --help)")),
        }
    }

    let detected_port = port.or_else(detect_port);
    let port = detected_port
        .or_else(|| {
            std::env::var("UNIFIA_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
        })
        .unwrap_or(DEFAULT_PORT);
    let hosts = candidate_hosts();
    let host = host
        .clone()
        .or_else(|| hosts.first().cloned())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let scheme = if std::env::var_os("UNIFIA_TLS_CERT").is_some() {
        "https"
    } else {
        "http"
    };
    let mut url = url.unwrap_or_else(|| format!("{scheme}://{host}:{port}"));
    if include_token && let Some(token) = crate::config::public_token() {
        let separator = if url.contains('?') { '&' } else { '?' };
        url = format!("{url}{separator}token={token}");
    }
    if url_only {
        println!("{url}");
        return Ok(());
    }

    let qr = QrCode::encode_text(&url, QrCodeEcc::Medium)
        .map_err(|e| anyhow!("could not encode QR code: {e}"))?;
    println!();
    if plain {
        print!("{}", render_plain(&qr));
    } else {
        print!("{}", render_ansi(&qr));
    }
    println!();
    println!("  {url}");
    if let Some(other) = hosts.iter().find(|h| **h != host) {
        println!("  (también: {scheme}://{other}:{port})");
    }
    println!("  Escanéalo con la cámara del móvil (Tailscale activo si usas la IP 100.x).");
    Ok(())
}

fn print_usage() {
    println!(
        "unifia qr [--host IP] [--port N] [--url URL] [--plain] [--no-token] [--url-only]\n\n\
         Genera un QR de terminal para abrir Unifia desde el móvil.\n\
         Incluye el token de acceso (UNIFIA_TOKEN o ~/.local/state/unifia/token);\n\
         --no-token lo omite y --url-only imprime solo la URL.\n\
         Sin opciones detecta el puerto del servidor en ejecución y prefiere la IP de Tailscale."
    );
}

fn module(qr: &QrCode, x: i32, y: i32) -> bool {
    x >= 0 && y >= 0 && x < qr.size() && y < qr.size() && qr.get_module(x, y)
}

/// White background / black modules so any phone camera can read it.
fn render_ansi(qr: &QrCode) -> String {
    const BORDER: i32 = 2;
    let mut out = String::new();
    let mut last = "";
    let mut y = -BORDER;
    while y < qr.size() + BORDER {
        let mut x = -BORDER;
        while x < qr.size() + BORDER {
            let (top, bottom) = (module(qr, x, y), module(qr, x, y + 1));
            let fg = if top { 30 } else { 37 }; // black on dark module, white on light
            let bg = if bottom { 40 } else { 47 };
            let style = match (fg, bg) {
                (30, 40) => "\x1b[30;40m",
                (30, 47) => "\x1b[30;47m",
                (37, 40) => "\x1b[37;40m",
                _ => "\x1b[37;47m",
            };
            if style != last {
                out.push_str(style);
                last = style;
            }
            out.push('▀');
            x += 1;
        }
        out.push_str("\x1b[0m\n");
        last = "";
        y += 2;
    }
    out
}

/// Plain half blocks (dark modules drawn bright); for light terminals or
/// scanners that auto-invert.
fn render_plain(qr: &QrCode) -> String {
    const BORDER: i32 = 2;
    let mut out = String::new();
    let mut y = -BORDER;
    while y < qr.size() + BORDER {
        let mut x = -BORDER;
        while x < qr.size() + BORDER {
            out.push(match (module(qr, x, y), module(qr, x, y + 1)) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
            x += 1;
        }
        out.push('\n');
        y += 2;
    }
    out
}

/// Tailscale IPv4 first (reachable from the phone anywhere), then LAN.
pub(crate) fn candidate_hosts() -> Vec<String> {
    let mut hosts = Vec::new();
    if let Some(ip) = tailscale_ip() {
        hosts.push(ip);
    }
    hosts.extend(lan_ips());
    hosts.dedup();
    hosts
}

fn tailscale_ip() -> Option<String> {
    let out = std::process::Command::new("tailscale")
        .args(["ip", "-4"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let ip = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    (!ip.is_empty()).then_some(ip)
}

fn lan_ips() -> Vec<String> {
    let Ok(out) = std::process::Command::new("ip")
        .args(["-4", "-o", "addr", "show"])
        .output()
    else {
        return Vec::new();
    };
    let mut ips = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut it = line.split_whitespace();
        while let Some(token) = it.next() {
            if token == "inet"
                && let Some(ip) = it.next().and_then(|a| a.split('/').next())
                && ip != "127.0.0.1"
                && !ips.iter().any(|x| x == ip)
            {
                ips.push(ip.to_string());
            }
        }
    }
    ips
}

/// Port the running `unifia` server listens on, read from /proc (Linux).
pub(crate) fn detect_port() -> Option<u16> {
    let mut inodes: HashSet<u64> = HashSet::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let path = entry.path();
        let Ok(comm) = std::fs::read_to_string(path.join("comm")) else {
            continue;
        };
        if comm.trim() != "unifia" {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(path.join("fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            let Ok(link) = std::fs::read_link(fd.path()) else {
                continue;
            };
            if let Some(inode) = link
                .to_str()
                .and_then(|s| s.strip_prefix("socket:["))
                .and_then(|s| s.strip_suffix(']'))
                .and_then(|s| s.parse::<u64>().ok())
            {
                inodes.insert(inode);
            }
        }
    }
    if inodes.is_empty() {
        return None;
    }
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(file) else {
            continue;
        };
        for line in text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 10 || cols[3] != "0A" {
                continue; // 0A = LISTEN
            }
            let Some((_, port_hex)) = cols[1].rsplit_once(':') else {
                continue;
            };
            let Ok(inode) = cols[9].parse::<u64>() else {
                continue;
            };
            if inodes.contains(&inode)
                && let Ok(port) = u16::from_str_radix(port_hex, 16)
            {
                return Some(port);
            }
        }
    }
    None
}

/// Inline SVG of a QR code: dark modules on a white card, quiet zone included.
pub(crate) fn svg(text: &str) -> Result<String> {
    let qr = QrCode::encode_text(text, QrCodeEcc::Medium)
        .map_err(|e| anyhow!("could not encode QR code: {e}"))?;
    let size = qr.size();
    let border = 4;
    let dim = size + border * 2;
    let label = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;");
    let mut out = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {dim} {dim}\" role=\"img\" aria-label=\"QR code for {label}\" shape-rendering=\"crispEdges\"><rect width=\"{dim}\" height=\"{dim}\" fill=\"#fff\"/><g fill=\"#111\">"
    );
    for y in 0..size {
        for x in 0..size {
            if qr.get_module(x, y) {
                out.push_str(&format!(
                    "<rect x=\"{}\" y=\"{}\" width=\"1\" height=\"1\"/>",
                    x + border,
                    y + border
                ));
            }
        }
    }
    out.push_str("</g></svg>");
    Ok(out)
}

/// Render the QR matrix as a PGM image (used by tests to verify scanning).
#[cfg(test)]
fn render_pgm(qr: &QrCode, scale: usize, border: usize) -> Vec<u8> {
    let size = qr.size() as usize;
    let side = (size + 2 * border) * scale;
    let mut out = format!("P5\n{side} {side}\n255\n").into_bytes();
    for y in 0..side {
        for x in 0..side {
            let mx = (x / scale) as i32 - border as i32;
            let my = (y / scale) as i32 - border as i32;
            let dark = mx >= 0
                && my >= 0
                && (mx as usize) < size
                && (my as usize) < size
                && qr.get_module(mx, my);
            out.push(if dark { 0 } else { 255 });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_decodes_with_zbarimg() {
        if std::process::Command::new("zbarimg")
            .arg("--version")
            .output()
            .is_err()
        {
            eprintln!("zbarimg not installed; skipping QR decode check");
            return;
        }
        let url = "http://192.0.2.10:3000";
        let qr = QrCode::encode_text(url, QrCodeEcc::Medium).unwrap();
        let path = std::env::temp_dir().join(format!("unifia-qr-test-{}.pgm", std::process::id()));
        std::fs::write(&path, render_pgm(&qr, 8, 4)).unwrap();
        let out = std::process::Command::new("zbarimg")
            .args(["--raw", "-q"])
            .arg(&path)
            .output()
            .expect("running zbarimg");
        let _ = std::fs::remove_file(&path);
        let decoded = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert_eq!(decoded, url, "QR must decode back to the URL");
    }

    #[test]
    fn plain_render_has_quiet_zone_and_content() {
        let qr = QrCode::encode_text("http://example.test:8080", QrCodeEcc::Low).unwrap();
        let rendered = render_plain(&qr);
        let lines: Vec<&str> = rendered.lines().collect();
        let width = qr.size() as usize + 4;
        assert_eq!(lines.len(), width.div_ceil(2));
        assert!(lines.iter().all(|l| l.chars().count() == width));
        assert!(rendered.contains('█') || rendered.contains('▀') || rendered.contains('▄'));
    }

    #[test]
    fn ansi_render_is_colored_and_rectangular() {
        let qr = QrCode::encode_text("http://example.test", QrCodeEcc::Low).unwrap();
        let rendered = render_ansi(&qr);
        assert!(rendered.contains("\x1b[30;47m") || rendered.contains("\x1b[37;47m"));
        assert!(rendered.contains('▀'));
    }
}
