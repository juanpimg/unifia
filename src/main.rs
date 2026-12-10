//! Unifia: a unified local web hub for OpenCode and DeepSeek Harness sessions.

mod api;
mod config;
mod dsh;
mod dsh_web;
mod events;
mod harnesses;
mod model;
mod nodes;
mod opencode;
mod qr;
mod terminal;
mod tray;

use crate::config::Config;
use crate::dsh::{DshReader, DshRunner};
use crate::events::EventBus;
use crate::opencode::OpenCodeClient;
use anyhow::Context;
use std::sync::Arc;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("qr") => return qr::run(&args[1..]),
        Some("open") => return open_command(&args[1..]),
        Some("join") => return join_command(&args[1..]).await,
        Some("tray") => return tray::run(&args[1..]).await,
        Some("token") => return token_command(&args[1..]),
        Some("help") | Some("-h") | Some("--help") => {
            println!(
                "unifia {}\n\n\
                 Uso:\n  unifia              arranca el hub web\n  unifia qr           QR de terminal para abrir el hub en el móvil\n  unifia open         abre el hub en el navegador (--print solo muestra la URL)\n  unifia join <master> --token <token>  une este equipo a un hub maestro\n  unifia tray         icono de bandeja del escritorio para controlar el hub\n  unifia token        imprime el token de acceso (--rotate lo cambia)\n  unifia help         esta ayuda\n\n\
                 El hub escucha en 0.0.0.0:8080 por defecto (UNIFIA_HOST / UNIFIA_PORT).",
                env!("CARGO_PKG_VERSION")
            );
            return Ok(());
        }
        Some("--version") | Some("-V") => {
            println!("unifia {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        _ => {}
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("unifia=info,warn")),
        )
        .init();

    let config = Config::from_env();
    let bus = Arc::new(EventBus::new());
    let reader = Arc::new(DshReader::new(config.dsh_home.clone()));
    let runner = Arc::new(DshRunner::new(config.dsh_home.clone()));

    if let Some(upstream) = config.upstream.clone() {
        match config.access_token.clone() {
            Some(token) => {
                events::spawn_upstream_relay(upstream, config.node_name.clone(), token, &bus);
            }
            None => tracing::warn!(
                "UNIFIA_UPSTREAM is set but access is disabled: no token to push with"
            ),
        }
    }

    let dsh_version = {
        let reader = reader.clone();
        tokio::task::spawn_blocking(move || reader.version())
            .await
            .ok()
            .flatten()
    };

    let opencode = match OpenCodeClient::connect(&config).await {
        Ok(client) => {
            opencode::spawn_event_listener(client.clone(), bus.clone());
            Some(client)
        }
        Err(err) => {
            tracing::error!("OpenCode integration unavailable: {err:#}");
            None
        }
    };

    let dsh_host_private = config.dsh_host;
    let (dsh_web, mut dsh_host_child) = if config.dsh_host {
        match dsh_web::spawn_host(&config.dsh_home).await {
            Ok((client, child)) => {
                tracing::info!(
                    "private dsh host at {} (goals are manageable)",
                    client.base()
                );
                (Some(client), Some(child))
            }
            Err(err) => {
                tracing::error!("could not start a private dsh host: {err:#}; falling back");
                (
                    dsh_web::DshWebClient::discover(&config.dsh_home).map(Arc::new),
                    None,
                )
            }
        }
    } else {
        (
            dsh_web::DshWebClient::discover(&config.dsh_home).map(Arc::new),
            None,
        )
    };
    if let Some(web) = &dsh_web {
        runner.set_dsh_web(web.clone());
    }
    match &dsh_web {
        Some(web) if dsh_host_child.is_none() => {
            tracing::info!("dsh web found at {} (goals are manageable)", web.base())
        }
        Some(_) => {}
        None => tracing::warn!("dsh web not found; dsh goals will be read-only"),
    }

    let nodes = Arc::new(nodes::Nodes::load(config::config_dir().join("nodes.json"))?);
    let state = Arc::new(api::AppState {
        config: config.clone(),
        opencode: opencode.clone(),
        dsh: reader,
        runner,
        dsh_web,
        dsh_host_private,
        nodes,
        bus,
        drafts: Default::default(),
        dsh_models: Default::default(),
        dsh_version,
        auth_limiter: api::AuthLimiter::new(),
        terminals: std::sync::Arc::new(terminal::Terminals::new()),
    });
    let app = api::router(state);

    let addr = format!("{}:{}", config.host, config.port);
    let scheme = if config.tls_cert.is_some() {
        "https"
    } else {
        "http"
    };
    match &config.access_token {
        Some(token) => {
            tracing::info!("Unifia listening on {scheme}://{addr}/?token={token}")
        }
        None => tracing::info!("Unifia listening on {scheme}://{addr}"),
    }

    match (&config.tls_cert, &config.tls_key) {
        (Some(cert), Some(key)) => {
            let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert, key)
                .await
                .with_context(|| {
                    format!(
                        "loading TLS material from {} and {}",
                        cert.display(),
                        key.display()
                    )
                })?;
            let handle = axum_server::Handle::new();
            let shutdown = handle.clone();
            tokio::spawn(async move {
                shutdown_signal().await;
                shutdown.graceful_shutdown(Some(std::time::Duration::from_secs(5)));
            });
            let socket_addr: std::net::SocketAddr = addr
                .parse()
                .with_context(|| format!("invalid address {addr}"))?;
            axum_server::bind_rustls(socket_addr, tls)
                .handle(handle)
                .serve(app.into_make_service_with_connect_info::<std::net::SocketAddr>())
                .await
                .context("server error")?;
        }
        (None, None) => {
            let listener = TcpListener::bind(&addr)
                .await
                .with_context(|| format!("binding {addr}"))?;
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown_signal())
            .await
            .context("server error")?;
        }
        _ => {
            anyhow::bail!("set both UNIFIA_TLS_CERT and UNIFIA_TLS_KEY (or neither)");
        }
    }

    if let Some(mut child) = dsh_host_child.take() {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    if let Some(client) = opencode {
        client.shutdown().await;
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    // Long-lived SSE streams never finish on their own, so a graceful
    // shutdown would wait until systemd kills the process. Give in-flight
    // work a few seconds, then leave cleanly.
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        std::process::exit(0);
    });
}

/// `unifia join <master-url> --token <master-token> [--name N] [--url URL]`:
/// register this hub as a node of another one.
/// Open this hub in the browser (`unifia open [--print]`).
fn open_command(args: &[String]) -> anyhow::Result<()> {
    let mut print_only = false;
    for arg in args {
        match arg.as_str() {
            "--print" => print_only = true,
            "-h" | "--help" => {
                println!(
                    "unifia open [--print]\n\n\
                     Opens this hub in the browser. --print only prints the URL."
                );
                return Ok(());
            }
            other => anyhow::bail!("unknown option '{other}' (try: unifia open --help)"),
        }
    }
    let port = crate::qr::detect_port()
        .or_else(|| {
            std::env::var("UNIFIA_PORT")
                .ok()
                .and_then(|port| port.parse().ok())
        })
        .unwrap_or(8080);
    let mut url = format!("http://127.0.0.1:{port}");
    if let Some(token) = crate::config::public_token() {
        url = format!("{url}/?token={token}");
    }
    if print_only {
        println!("{url}");
        return Ok(());
    }
    let status = std::process::Command::new("xdg-open")
        .arg(&url)
        .status()
        .context("running xdg-open")?;
    if !status.success() {
        anyhow::bail!("xdg-open failed; open {url} manually");
    }
    Ok(())
}

fn token_command(args: &[String]) -> anyhow::Result<()> {
    let mut rotate = false;
    for arg in args {
        match arg.as_str() {
            "--rotate" => rotate = true,
            "-h" | "--help" => {
                println!(
                    "unifia token [--rotate]\n\n\
                     Prints the hub access token. --rotate stores a new one (restart the hub\n\
                     and update joined machines / saved browser sessions afterwards)."
                );
                return Ok(());
            }
            other => anyhow::bail!("unknown option '{other}' (try: unifia token --help)"),
        }
    }
    if rotate {
        match crate::config::rotate_token() {
            Some(token) => {
                println!("{token}");
                eprintln!("Restart the hub to use it: systemctl --user restart unifia");
                eprintln!("Joined machines and saved browser sessions still use the old token.");
            }
            None => anyhow::bail!("could not write {}", crate::config::token_path().display()),
        }
    } else if let Some(token) = crate::config::public_token() {
        println!("{token}");
    } else {
        anyhow::bail!("no token stored (UNIFIA_NO_AUTH or a custom UNIFIA_TOKEN?)");
    }
    Ok(())
}

async fn join_command(args: &[String]) -> anyhow::Result<()> {
    let mut master: Option<String> = None;
    let mut token: Option<String> = None;
    let mut name: Option<String> = None;
    let mut url: Option<String> = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--token" => token = it.next().cloned(),
            "--name" => name = it.next().cloned(),
            "--url" => url = it.next().cloned(),
            other if master.is_none() => master = Some(other.to_string()),
            other => anyhow::bail!("unexpected argument '{other}'"),
        }
    }
    let master = master.ok_or_else(|| {
        anyhow::anyhow!(
            "usage: unifia join <master-url> --token <master-token> [--name N] [--url URL]"
        )
    })?;
    let token = token
        .or_else(|| std::env::var("UNIFIA_MASTER_TOKEN").ok())
        .ok_or_else(|| {
            anyhow::anyhow!("pass --token <master-token> (the master's access token)")
        })?;
    let port = qr::detect_port()
        .or_else(|| {
            std::env::var("UNIFIA_PORT")
                .ok()
                .and_then(|port| port.parse().ok())
        })
        .unwrap_or(8080);
    let host = qr::candidate_hosts()
        .into_iter()
        .next()
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let url = url.unwrap_or_else(|| format!("http://{host}:{port}"));
    let node_token = config::public_token().unwrap_or_default();
    let name = name.or_else(|| {
        std::fs::read_to_string("/etc/hostname")
            .ok()
            .map(|host| host.trim().to_string())
    });
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/api/nodes/join", master.trim_end_matches('/')))
        .query(&[("token", token.as_str())])
        .json(&serde_json::json!({ "name": name, "url": url, "token": node_token }))
        .send()
        .await
        .context("connecting to the master")?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        anyhow::bail!("the master answered {status}: {text}");
    }
    println!("Joined {master}: {text}");
    Ok(())
}
