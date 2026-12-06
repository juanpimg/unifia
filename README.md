# Unifia

A single self-contained Rust web hub that unifies your local **OpenCode** and
**DeepSeek Harness (`dsh`)** sessions in one mobile-first web UI, served over
your LAN / Tailscale.

- Backend: `axum` + `tokio`, frontend embedded into the binary.
- Binds `0.0.0.0:8080` by default (configurable).
- No mocks: it talks to the real OpenCode v2 HTTP API and reads real dsh
  session logs, and drives real `dsh headless` runs.

## How it integrates

| Harness  | Listing / history                                  | Sending messages                                        |
|----------|----------------------------------------------------|---------------------------------------------------------|
| OpenCode | `GET /api/session`, `/api/session/{id}/message`     | `POST /api/session/{id}/prompt`, streamed via `/api/event` |
| dsh      | decodes `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` | `dsh headless --json`, NDJSON streamed to the UI         |

OpenCode: Unifia attaches to your already-running OpenCode background service
(read from `~/.local/state/opencode/service.json`) and falls back to
supervising its own `opencode serve --stdio` child process.

dsh: Unifia reads the same append-only zstd JSONL session logs the dsh web UI
uses. For prompts it runs `dsh headless --json` with a runtime-generated
`--patch` overlay that selects your configured model, passing the provider
credential from `~/.dsh/.credentials.yaml` to the child environment. It never
modifies dsh's own configuration or session files.

## Build

```sh
cargo build --release
```

The binary is self-contained (`target/release/unifia`); the frontend is embedded.

## Run

```sh
./target/release/unifia
# open http://<machine>:8080
```

From a phone, print a scannable terminal QR for the hub URL:

```sh
unifia qr            # detects the running server's port, prefers the Tailscale IP
unifia qr --port 3000 --host 192.168.1.136
unifia qr --plain    # plain half blocks instead of ANSI colors
```

### Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `UNIFIA_HOST` | `0.0.0.0` | Bind address |
| `UNIFIA_PORT` | `8080` | Bind port |
| `UNIFIA_TOKEN` | unset | Optional shared secret; when set, open `http://host:8080/?token=...` once and a cookie keeps you signed in |
| `UNIFIA_DEFAULT_PROJECT` | current dir | Project preselected in the UI |
| `UNIFIA_OPENCODE_URL` | auto | Explicit OpenCode server URL |
| `UNIFIA_OPENCODE_PASSWORD` | auto | Password for that server |
| `UNIFIA_OPENCODE_BIN` | `opencode` | OpenCode CLI to supervise if no service is running |
| `UNIFIA_DSH_BIN` | `dsh` | dsh CLI |
| `DSH_HOME` | `~/.dsh` | dsh home directory |
| `RUST_LOG` | `unifia=info,warn` | Log filter |

> Security: by default the hub has no authentication, exactly like the
> underlying harness UIs. It can send prompts as you. Keep it on a trusted
> network (Tailscale) or set `UNIFIA_TOKEN`.

## Run as a background service (systemd user unit)

```sh
mkdir -p ~/.config/systemd/user
cp deploy/unifia.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unifia
# optional: keep it running when you are not logged in
loginctl enable-linger "$USER"
journalctl --user -u unifia -f
```

The unit in `deploy/unifia.service` assumes the binary is at
`~/Escritorio/Proyectos/UNIFIA/target/release/unifia`; adjust `ExecStart` if you
installed it elsewhere.

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | Harness availability, versions, default project |
| GET | `/api/projects` | Project directories with per-harness session counts |
| GET | `/api/sessions?harness=&project=&q=&limit=` | Unified session list |
| POST | `/api/sessions` | Create a session (`{harness, project, title?}`; dsh returns a draft) |
| GET | `/api/sessions/{harness}/{id}` | Full message history with tool calls |
| POST | `/api/sessions/{harness}/{id}/message` | Send a prompt (`{"text": "...", "images": [{"name", "mime", "data"}]}`; images are base64 and OpenCode-only) |
| POST | `/api/sessions/{harness}/{id}/abort` | Interrupt a running turn |
| GET/POST | `/api/sessions/{harness}/{id}/goal` | Read or manage the session goal (create/edit/pause/resume/complete/clear) |
| GET | `/api/sessions/{harness}/{id}/subagents` | Subagent sessions launched by this session |
| GET | `/api/sessions/{harness}/{id}/models` | Model catalog and the current model |
| POST | `/api/sessions/{harness}/{id}/model` | Switch the session model |
| POST | `/api/sessions/{harness}/{id}/permission/{requestId}` | Answer an OpenCode permission request |
| GET | `/api/events` | SSE stream of normalized hub events (with `Last-Event-ID` replay) |

## Development

```sh
cargo test        # unit tests for SSE parsing and event normalization
cargo clippy
```

Layout: `src/opencode.rs` (OpenCode client + SSE normalization),
`src/dsh.rs` (session log reader + headless runner), `src/api.rs` (HTTP),
`src/events.rs` (fan-out bus), `static/` (embedded UI).
