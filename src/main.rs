//! Unifia: a unified local web hub for OpenCode and DeepSeek Harness sessions.

mod api;
mod config;
mod dsh;
mod dsh_web;
mod events;
mod model;
mod opencode;
mod qr;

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
        Some("help") | Some("-h") | Some("--help") => {
            println!(
                "unifia {}\n\n\
                 Uso:\n  unifia              arranca el hub web\n  unifia qr           QR de terminal para abrir el hub en el móvil\n  unifia help         esta ayuda\n\n\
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
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("unifia=info,warn")),
        )
        .init();

    let config = Config::from_env();
    let bus = Arc::new(EventBus::new());
    let reader = Arc::new(DshReader::new(config.dsh_home.clone()));
    let runner = Arc::new(DshRunner::new(config.dsh_home.clone()));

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

    let dsh_web = dsh_web::DshWebClient::discover(&config.dsh_home).map(Arc::new);
    match &dsh_web {
        Some(web) => tracing::info!("dsh web found at {} (goals are manageable)", web.base()),
        None => tracing::warn!("dsh web not found; dsh goals will be read-only"),
    }

    let state = Arc::new(api::AppState {
        config: config.clone(),
        opencode: opencode.clone(),
        dsh: reader,
        runner,
        dsh_web,
        bus,
        drafts: Default::default(),
        dsh_version,
    });
    let app = api::router(state);

    let addr = format!("{}:{}", config.host, config.port);
    let listener = TcpListener::bind(&addr)
        .await
        .with_context(|| format!("binding {addr}"))?;
    tracing::info!("Unifia listening on http://{addr}");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("server error")?;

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
}
