# Changelog

All notable changes to Unifia are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `unifia open` opens the hub in the browser and `deploy/unifia.desktop` puts
  Unifia in the application launcher (it starts the tray icon, from where the
  web UI is opened); the tray's Stop hub now stops the hub and the icon
  together.
- Unifia releases dsh web's session locks: before continuing a dsh session it
  stops dsh web once (only when it is idle, never during an active turn), so
  every dsh session can be used from Unifia without closing the other UI. The
  last dsh model catalog is cached on disk, so the model picker keeps working
  while dsh web is stopped.
- Multi-machine support: a master hub can register other Unifia nodes
  (`unifia join`), proxy their API (including SSE) and merge every machine's
  sessions into one labelled list, with a Machines panel to add or remove
  nodes from the UI.
- Nodes can push activity notifications to the master (`UNIFIA_UPSTREAM`), so
  every UI refreshes promptly without polling.
- Rename, archive and delete OpenCode sessions from the header menu.
- Recent sessions on the home screen, one tap to reopen them.
- Touch gestures: pull-to-refresh on the session list and messages, edge
  swipe to open the drawer and swipe left to close it.
- English/Spanish UI with a language selector in the drawer.
- In-conversation search (Ctrl+F): jump between matching messages with
  previous/next and Escape to close.
- Changes viewer per OpenCode session: the turn diff, the uncommitted tree or
  the branch, with per-file patches and addition/deletion counts.
- MCP section in the processes panel: servers with their connection status and
  the resources/templates they expose.
- Worktree manager in the session menu: list, create and remove git worktrees
  of the session's project (verified against the real repo, cleaned up after).
- Integrated terminal in the processes panel: a shell PTY from OpenCode,
  streamed over SSE with input from the UI (no raw WebSocket needed).
- `unifia token` prints the access token and `--rotate` stores a fresh one.
- Context panel in the dock: prompt, output and cache tokens, cost and the
  remaining context window (using the model's real context limit).
- Goal card restyled after OpenCode's: the full objective wraps (and scrolls when
  long), the phase is translated with its rounds, and a completed goal shows as
  a green "Goal achieved" pill.
- Optional light theme with a persisted toggle in the drawer; the palette is a
  full token override and the axe audit runs in both themes.
- Service worker that keeps the app shell available offline (network-first,
  the API is never cached) with a PWA E2E suite.
- Desktop tray icon (`unifia tray`) to open the hub, show the phone QR,
  jump to machines and stop or restart the service.
- Landing page (`docs/index.html`) and full architecture/API documentation.
- AUR `PKGBUILD`, a Debian package builder (`packaging/deb/build.sh`) and a
  Nix flake; release notes are now extracted from this changelog.

### Fixed
- A failed run now leaves a persistent error banner in the conversation with
  the real reason (for example "Insufficient Balance") instead of a four-second
  toast, so a harness failure is no longer silent. When dsh ends without an
  error event, its stderr is included (for example a session locked by dsh web).
- The model can be changed on new dsh sessions: the pill no longer vanishes
  (it falls back to the stored choice or the live default), the hub keeps the
  selection and writes it into dsh's per-run model patch (dsh has no --model
  flag), and dsh web is updated too when it knows the session.
- dsh drafts open again: the hub serves the draft as an empty session
  detail (the composer was unusable because it answered "unknown dsh
  session"), and a draft can be dropped through the delete endpoint.
- The new-session project picker only lists projects the selected harness
  can run in, and refreshes when the harness changes (it used to offer
  every project, which made dsh creation fail).
- dsh prompts started from the hub failed with MISSING_CREDENTIAL because the
  provider keys (OPENCODE_API_KEY, DEEPSEEK_API_KEY…) were only read once at
  startup. They are now read from dsh's own credentials store on every run and
  passed to the child, and a dsh run that exits without a message reports its
  exit status instead of a bare error.

### Changed
- Finished the i18n sweep of dynamic UI text: empty states, status pills,
  reasoning runs, project show all/less, session context lines, code copy
  feedback, subagent counts and the load-earlier button.
- The session drawer is calmer: OpenCode-style rows (letter avatar, one-line
  title, a muted context line), no harness filter chips, the new-session action
  moved to the footer next to Settings, and language/theme moved into the
  processes sheet.
- The dsh scan index is persisted to `$XDG_STATE_HOME/unifia/dsh-index.json`
  (at most once a minute) and reloaded at startup: the first session listing
  after a restart drops from 820 to 229 ms. Full-text search fetches the newest
  sessions concurrently: 359 to 101 ms warm.
- Smaller binary (8.8 MB: panic=abort plus only the tokio features in use)
  and lower post-burst memory (MALLOC_ARENA_MAX=2 in the unit: 59 -> 51 MB on
  the running service, 41 MB on an isolated instance).
- Nodes can be reached over HTTPS with a private CA (`UNIFIA_NODES_CA`) or,
  explicitly, without verification (`UNIFIA_NODES_INSECURE`); the proxy error
  now includes the full cause chain. Verified with a real CA + server
  certificate: proxying works with the CA and is rejected without it.
- CI measures line coverage with cargo-llvm-cov and fails under 25%.
- Failed authentication attempts are rate limited per peer (20 per minute,
  then HTTP 429 with Retry-After).
- `src/api.rs` split into `api/` modules (core, sessions, models, system).
- The 4.6k-line `static/app.js` split by concern under `static/app/`; the hub
  concatenates the fragments when serving `/app.js` (still no build step).
- Full-text search inside conversations from the drawer (bounded to the newest
  sessions and their last messages); tapping a hit opens it and marks the
  matching message.
- dsh session logs are scanned in parallel and parsed as a bounded window,
  so huge logs no longer materialise fully in memory.
- Shared frontend helpers live in `static/lib.js` with Node unit tests.
- Static assets are served with ETags (cheap 304 revalidation) and gzip
  compression; the SSE stream is explicitly never compressed.
- OpenCode REST calls time out after 60 s so a hung server cannot hang the UI.
- Landing on the app with `?token=` sets the cookie and redirects without the
  token, keeping it out of the address bar and history.
- Node online state is cached for 30 s and refreshed by node pushes instead of
  pinging every machine whenever the panel opens.

### Documentation
- `docs/deployment.md` (systemd, Docker Compose, Caddy/Nginx TLS, backups,
  updates), `CONTRIBUTING.md`, issue/PR templates and a GitHub Pages workflow.

## [0.2.0] - 2026-12-07

### Added
- Slash commands from the harness command catalog.
- Queueing messages while a turn is running (OpenCode `delivery`).
- Todo panel fed by OpenCode tool calls and dsh `todo/write` events.
- Copy, retry and edit-and-resend actions on messages.
- Text-file attachments next to images.
- Agent and skill mentions in prompts.
- Tool forms (questions asked by the agent), not just permissions.
- Cancelling a running subagent.
- Phone notifications when a turn finishes (Web Notifications API).
- Optional self-hosted dsh host (`UNIFIA_DSH_HOST=1`) so goals and models stay
  editable without a running `dsh web`.
- Message pagination for very large sessions.
- Draft persistence between visits.
- OpenCode version compatibility check.
- TLS support (`UNIFIA_TLS_CERT` / `UNIFIA_TLS_KEY`).
- Default access token (persisted under `~/.local/state/unifia/token`) and
  token-aware QR codes; disable with `UNIFIA_NO_AUTH=1`.

## [0.1.0] - 2026-12-07

### Added
- Self-contained Rust hub (axum + tokio) with the mobile-first UI embedded in
  the binary.
- Native OpenCode integration: session list and history, prompts, abort, SSE
  event stream, permission replies, goals, subagents, model and reasoning
  effort switching, image attachments.
- Native dsh integration: session list and history read from the compressed
  JSONL logs, prompts through `dsh headless --json`, goals and model switching
  through a running `dsh web` host.
- Unified session list (main sessions only, running first), message rendering
  with grouped activity runs, collapsible tool calls and inline images.
- `unifia qr` terminal QR code for opening the hub from a phone.
- systemd user unit in `deploy/`.
