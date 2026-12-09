# Architecture

Unifia is one Rust binary: an axum HTTP server that unifies local agent
sessions behind a single mobile-first web UI. The frontend (`static/`) is
embedded in the binary with `include_str!`, so deployment is a single file.

```
┌────────────┐   REST + SSE   ┌──────────────┐
│  OpenCode  │◀──────────────▶│              │      ┌─────────┐
│  server v2 │                │              │      │ Browser │
└────────────┘                │    Unifia   │◀────▶│  (PWA)  │
┌────────────┐  logs + RPC    │   (axum)     │ SSE  └─────────┘
│    dsh     │◀──────────────▶│              │
└────────────┘                └──────┬───────┘
                                     │ proxy /remote/{node}/api/*
                              ┌──────▼───────┐
                              │  Unifia node │  (another machine)
                              └──────────────┘
```

## Modules

| Module | Responsibility |
| --- | --- |
| `main.rs` | Boot, CLI (`serve`, `qr`, `join`), tracing, graceful shutdown. |
| `config.rs` | Environment configuration: bind address, port, token, TLS paths, nodes. |
| `api.rs` | Every HTTP route, auth middleware, SSE bus, node proxy, session actions. |
| `opencode.rs` | OpenCode v2 client: sessions, children, models, commands, prompt, SSE normalization. |
| `dsh.rs` | dsh session logs (zstd JSONL): parallel scan, metadata fold, windowed detail, headless runner. |
| `dsh_web.rs` | `dsh web` JSON-RPC client: goals, models, running ids, private host spawn. |
| `harnesses.rs` | Discovery/stop/start of harness UIs, systemd-aware. |
| `nodes.rs` | Node registry (`UNIFIA_NODES` or `~/.config/unifia/nodes.json`, mode 0600) and `join`. |
| `model.rs` | Unified DTOs: `SessionSummary`, `Message`, `Part`, `GoalState`, `ModelCatalog`, `HubEvent`… |
| `events.rs` | In-process broadcast bus feeding `/api/events`. |
| `qr.rs` | Terminal QR code and inline SVG for the token-aware access URL. |
| `tray.rs` | `unifia tray`: desktop tray icon (StatusNotifierItem via ksni) with hub shortcuts. |

## Data sources

**OpenCode** is the primary source and is treated as a real API, never mocked:
REST for the session table, children and models, and the server's SSE stream
normalized into `HubEvent`s. Working state comes from `/api/session/active`;
a running parent inherits active subagents. Only root sessions are listed.

**dsh** has no unified API, so Unifia reads its durable session logs
(`~/.dsh/sessions/**/session.v4.jsonl.zstd`): a cheap metadata fold for the
list and a windowed parser for the detail. When `dsh web` is reachable, its
JSON-RPC adds live goals, model selection and running ids; prompts go through
`dsh headless --json`.

Both sources are mapped into the same `SessionSummary` / `Message` / `Part`
shape, so the UI never needs to know which harness produced a row.

## Multi-machine federation

Every Unifia instance is a hub. A master registers other hubs as nodes
(name, URL, token) and proxies `/remote/{node}/api/*` to them, injecting the
node token server-side; SSE streams pass through unchanged. Nodes can also
push: with `UNIFIA_UPSTREAM` set, a node watches its own event bus and posts a
throttled ping to the master's `/node/push`, authenticated with its own token;
the master re-emits `node.changed` so every connected UI refreshes promptly
without polling the node. The session list
merges every node's sessions and tags each row with its machine, so one phone
can see and drive every machine on the tailnet. The node's token is stored
with mode 0600 and never returned by the API.

## Security

- Token auth on every route except static assets, by default read from
  `~/.local/state/unifia/token` (generated on first run).
- Optional TLS with certificate/key paths.
- Security headers (referrer policy, nosniff, frame denial).
- Harness processes are managed through their systemd user units when present;
  the OpenCode data server is protected from stops.

## Performance notes

- dsh logs can reach hundreds of MB: the scan fans out over up to 8 threads
  (order kept, per-file cache by mtime+size) and the detail parser keeps only
  the requested window (`before + limit`) in memory.
- Sessions are sorted running-first and capped (`limit`, default 200).
- Idle footprint is about 16 MB RSS with an 8.8 MB binary; the release
  profile uses fat LTO, one codegen unit, `panic = "abort"` and stripped
  symbols. glibc arenas are capped at two in the unit, so bursts settle around
  50 MB instead of 60.

## Frontend

Vanilla JS with no build step, split by concern under `static/app/` and
served concatenated as `/app.js`: state in a `store` object, a small `h()`
DOM helper, routing by state and SSE for live updates. The drawer has a flat Recents view (reorderable, persisted in
`localStorage`) and a grouped Projects view. Touch gestures: pull-to-refresh
and edge swipe for the drawer. Accessibility: focus management, inert
backgrounds, ARIA on popovers, skip-friendly landmarks.
