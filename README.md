# Unifia

[![CI](https://github.com/juanpimg/unifia/actions/workflows/ci.yml/badge.svg)](https://github.com/juanpimg/unifia/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/juanpimg/unifia)](https://github.com/juanpimg/unifia/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Unifia UI](docs/ui.png)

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

## Build and install

```sh
cargo build --release       # binary at target/release/unifia
cargo install --path .      # or install it into ~/.cargo/bin
```

Packaging recipes live in the repo: `packaging/aur/PKGBUILD` (Arch),
`packaging/deb/build.sh` (Debian/Ubuntu `.deb`) and `flake.nix` (Nix). A
`Dockerfile` is included too.

The binary is self-contained (`target/release/unifia`); the frontend is embedded.

## Run

```sh
./target/release/unifia
# open http://<machine>:8080
```

From a phone, print a scannable terminal QR for the hub URL:

```sh
unifia qr            # detects the running server's port, prefers the Tailscale IP
unifia qr --port 3000 --host 192.0.2.10
unifia qr --plain    # plain half blocks instead of ANSI colors
```

### Several machines

One hub can aggregate others: run Unifia on every machine, then on the others

```sh
unifia join http://<master>:3000 --token <master-token>
```

The master merges every machine's sessions into **one labelled list** (the
drawer shows which PC each project and session belongs to) and proxies each
node's API - including the event stream - over Tailscale, injecting the node
token server-side. New sessions are created on the hub you are using; the
drawer tags every existing session with its machine. See
[docs/connect-machines.md](docs/connect-machines.md) for the full walkthrough
and a ready-to-paste agent prompt.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `UNIFIA_HOST` | `0.0.0.0` | Bind address |
| `UNIFIA_PORT` | `8080` | Bind port |
| `UNIFIA_TOKEN` | generated | Shared secret; open `http://host:8080/?token=...` once and a cookie keeps you signed in. Generated and persisted at `~/.local/state/unifia/token` when unset |
| `UNIFIA_NO_AUTH` | unset | `1` disables the token check entirely |
| `UNIFIA_TLS_CERT` / `UNIFIA_TLS_KEY` | unset | PEM chain and key; enables HTTPS |
| `UNIFIA_DSH_HOST` | unset | `1` spawns a private `dsh web` host so goals and models stay editable |
| `UNIFIA_DEFAULT_PROJECT` | current dir | Project preselected in the UI |
| `UNIFIA_OPENCODE_URL` | auto | Explicit OpenCode server URL |
| `UNIFIA_OPENCODE_PASSWORD` | auto | Password for that server |
| `UNIFIA_OPENCODE_BIN` | `opencode` | OpenCode CLI to supervise if no service is running |
| `UNIFIA_DSH_BIN` | `dsh` | dsh CLI |
| `DSH_HOME` | `~/.dsh` | dsh home directory |
| `UNIFIA_NODES` | unset | Joined machines as `name=url\|token,…` (or `~/.config/unifia/nodes.json`) |
| `UNIFIA_NODES_CA` | unset | Extra CA certificate(s) for HTTPS nodes (comma or colon separated PEM paths) |
| `UNIFIA_NODES_INSECURE` | unset | `1` skips node certificate verification (last resort) |
| `UNIFIA_UPSTREAM` | unset | Master hub this node pushes activity notifications to |
| `UNIFIA_NODE_NAME` | hostname | Name this node announces when pushing |
| `RUST_LOG` | `unifia=info,warn` | Log filter |

> Security: access is protected with a token by default (see `unifia qr`, which
> embeds it). Keep the hub on a trusted network (Tailscale) and use
> `UNIFIA_NO_AUTH=1` only if you really want an open port.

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

The unit in `deploy/unifia.service` expects the binary at `~/.local/bin/unifia`
(a symlink to `target/release/unifia` is fine); adjust `ExecStart` if you
installed it elsewhere.

## Tray icon (desktop)

`deploy/unifia-tray.service` runs `unifia tray`: a StatusNotifierItem in the
system tray (KDE, GNOME with the AppIndicator extension, sway/wlroots bars)
with shortcuts to open the hub, show the QR for your phone, jump to the
machines panel and stop or restart the hub.

```sh
cp deploy/unifia-tray.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unifia-tray
```

If the hub port cannot be detected from the running process, pass it with
`unifia tray --url http://127.0.0.1:3000` or set `UNIFIA_PORT` in the unit.

`deploy/unifia.desktop` puts Unifia in the application launcher: it starts the
tray icon, and from there you open the web UI (or run `unifia open` yourself):

```sh
cp deploy/unifia.desktop ~/.local/share/applications/
cp static/icon.svg ~/.local/share/icons/hicolor/scalable/apps/unifia.svg
update-desktop-database ~/.local/share/applications
```

The tray's **Stop hub** action stops the hub and the tray icon together.

The UI ships in English and Spanish; pick the language with the `EN/ES`
selector in the session drawer (it is remembered per browser).

For reverse proxies (Caddy/Nginx), Docker Compose, backups and updates see
[docs/deployment.md](docs/deployment.md).

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | Harness availability, versions, default project |
| GET | `/api/projects` | Project directories with per-harness session counts |
| GET | `/api/sessions?harness=&project=&q=&limit=` | Unified session list |
| POST | `/api/sessions` | Create a session (`{harness, project, title?}`; dsh returns a draft) |
| GET | `/api/sessions/{harness}/{id}?limit=&before=` | Message history with tool calls (windowed from the end) |
| POST | `/api/sessions/{harness}/{id}/message` | Send a prompt (`{"text": "...", "images": [{"name", "mime", "data"}]}`; images are base64 and OpenCode-only) |
| POST | `/api/sessions/{harness}/{id}/abort` | Interrupt a running turn |
| GET/POST | `/api/sessions/{harness}/{id}/goal` | Read or manage the session goal (create/edit/pause/resume/complete/clear) |
| GET | `/api/sessions/{harness}/{id}/subagents` | Subagent sessions launched by this session |
| GET | `/api/sessions/{harness}/{id}/models` | Model catalog and the current model |
| POST | `/api/sessions/{harness}/{id}/model` | Switch the session model |
| GET | `/api/sessions/{harness}/{id}/commands` | Slash commands of the harness |
| GET | `/api/sessions/{harness}/{id}/mentions` | Agents and skills available for mentions |
| GET/POST | `/api/sessions/{harness}/{id}/forms/{formID}` | Pending tool forms and their answers |
| POST | `/api/sessions/{harness}/{id}/permission/{requestId}` | Answer an OpenCode permission request |
| GET | `/api/events` | SSE stream of normalized hub events (with `Last-Event-ID` replay) |
| GET | `/api/qr` | Scannable QR page for the best access URL (opened from the tray icon) |
| PATCH/DELETE | `/api/sessions/{harness}/{id}` | Rename, archive or delete an OpenCode session |
| GET/POST | `/api/processes`, `/api/processes/stop`, `/api/processes/start` | Inspect and manage harness UIs |
| GET/POST/DELETE | `/api/nodes`, `/api/nodes/join`, `/api/nodes/{name}` | Machines joined to this hub |
| ANY | `/remote/{node}/api/{*path}` | Proxy to a joined machine (token injected server-side) |

See [docs/api.md](docs/api.md) for the full reference and
[docs/architecture.md](docs/architecture.md) for how the pieces fit together.

## Docker

```sh
docker build -t unifia .
docker run --rm -p 8080:8080 unifia
```

The image only contains the hub: mount your `~/.dsh` and the OpenCode data
directory (and the `dsh`/`opencode` CLIs) if you want it to drive the harnesses.

## Development

```sh
cargo test                          # Rust unit tests
node --test tests/frontend/*.test.mjs   # frontend helper and i18n tests
cargo llvm-cov --summary-only        # line coverage (CI enforces a floor)
cargo clippy --all-targets -- -D warnings
tests/e2e/run.sh                    # browser suites against a running hub (see tests/e2e/README.md)
```

If the user's own `dsh web` is not running, `UNIFIA_DSH_HOST=1` makes the hub
spawn a private one so goals and models stay editable (do not enable it while
your own dsh has the same sessions open).

Layout: `src/opencode.rs` (OpenCode client + SSE normalization),
`src/dsh.rs` (session log reader + headless runner), `src/api.rs` (HTTP),
`src/events.rs` (fan-out bus), `static/` (embedded UI).
