//! Live terminal: a local shell in OpenCode's PTY, bridged to the browser.
//!
//! The browser talks plain HTTP/SSE to the hub (`/api/terminal/...`) while
//! the hub holds the WebSocket to OpenCode's PTY. That keeps the UI working
//! through proxies and on phones, where raw WebSockets are awkward.

use futures::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, mpsc};

struct Terminal {
    input: mpsc::UnboundedSender<String>,
    output: broadcast::Sender<String>,
    handle: tokio::task::JoinHandle<()>,
}

/// Every live terminal of this hub, keyed by PTY id.
#[derive(Default)]
pub struct Terminals {
    entries: Mutex<HashMap<String, Terminal>>,
}

impl Terminals {
    pub fn new() -> Self {
        Self::default()
    }

    fn insert(&self, id: String, terminal: Terminal) {
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(id, terminal);
    }

    pub fn input(&self, id: &str) -> Option<mpsc::UnboundedSender<String>> {
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(id)
            .map(|terminal| terminal.input.clone())
    }

    pub fn subscribe(&self, id: &str) -> Option<broadcast::Receiver<String>> {
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(id)
            .map(|terminal| terminal.output.subscribe())
    }

    /// Stop bridging and forget the terminal. Returns false when unknown.
    pub fn remove(&self, id: &str) -> bool {
        let removed = self
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(id);
        match removed {
            Some(terminal) => {
                terminal.handle.abort();
                true
            }
            None => false,
        }
    }
}

/// Connect to the OpenCode PTY socket and pump it into the terminal registry.
pub fn bridge(terminals: Arc<Terminals>, id: String, ws_url: String) {
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<String>();
    let (output_tx, _) = broadcast::channel::<String>(256);
    let output = output_tx.clone();
    let handle = tokio::spawn(async move {
        use tokio_tungstenite::tungstenite::Message;
        let Ok((socket, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
            let _ = output.send("terminal: could not connect\r\n".to_string());
            return;
        };
        let (mut write, mut read) = socket.split();
        loop {
            tokio::select! {
                incoming = read.next() => match incoming {
                    // Terminal output (ANSI included); binary frames are
                    // cursor metadata the UI does not need.
                    Some(Ok(Message::Text(text))) => { let _ = output.send(text.to_string()); }
                    Some(Ok(Message::Binary(_))) | Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                },
                input = input_rx.recv() => match input {
                    Some(text) => {
                        if write.send(Message::Text(text.into())).await.is_err() { break; }
                    }
                    None => break,
                }
            }
        }
    });
    terminals.insert(
        id,
        Terminal {
            input: input_tx,
            output: output_tx,
            handle,
        },
    );
}
