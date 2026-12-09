# HTTP API

Every route except the static assets is mounted under `/api` and requires the
hub token, either as `?token=…` or as `Authorization: Bearer …`. The token lives
in `~/.local/state/unifia/token` (or `$UNIFIA_TOKEN`).

Errors use the usual status codes with a JSON body:

```json
{ "error": "message" }
```

`{harness}` is `opencode` or `dsh`. Session ids come from the harness.

## Status and discovery

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/status` | Version, available harnesses, default project, nodes, TLS. |
| `GET` | `/api/projects` | Known projects (`name`, `path`). |
| `GET` | `/api/mcp` | MCP servers with their status, plus resources and templates (`directory` optional, defaults to the hub's project). |

## Sessions

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/sessions` | Unified list from every harness and node. Query: `harness`, `project`, `q`, `limit` (default 200). |
| `GET` | `/api/search` | Full-text search over recent OpenCode messages. Query: `q` (2+ chars), `limit` (default 40). Returns `{ results: [{ harness, sessionId, title, project, messageId, role, snippet }] }`. |
| `POST` | `/api/sessions` | Create a session. Body: `{ "harness", "project", "title"? }`. |
| `GET` | `/api/sessions/{harness}/{id}` | Session detail. Query: `limit`, `before` (opaque page cursor). Returns `{ session, messages, goal?, todos, hasMore, nextBefore? }`. |
| `PATCH` | `/api/sessions/{harness}/{id}` | Rename/archive (OpenCode only). Body: `{ "title"?, "archived"? }`. `204` on success. |
| `DELETE` | `/api/sessions/{harness}/{id}` | Delete a session (OpenCode only). dsh logs are never touched. `204` on success. |
| `POST` | `/api/sessions/{harness}/{id}/message` | Send a prompt. Body: `{ "text", "images"?, "files"?, "agents"?, "skills"?, "delivery"? }`. Attachments are `{ name?, mime, data }` with base64 `data`. `delivery` is `steer` or `queue` while OpenCode is busy. Returns `202 { ok: true }`. |
| `POST` | `/api/sessions/{harness}/{id}/abort` | Stop the running turn. |
| `GET` | `/api/sessions/{harness}/{id}/worktrees` | Git worktrees of the session's project (OpenCode only). |
| `POST` | `/api/sessions/{harness}/{id}/worktrees` | Create one. Body: `{ "name"?, "branch"?, "directory"? }`. |
| `DELETE` | `/api/sessions/{harness}/{id}/worktrees` | Remove one. Body: `{ "directory", "force"? }`. `204` on success. |
| `GET` | `/api/sessions/{harness}/{id}/diff` | File diffs (OpenCode only). Query: `mode` (`turn` default, `working`, `branch`, `committed`), `from`/`to` (message ids), `base`, `context`. Returns `{ mode, files: [{ file, patch, additions, deletions, status }] }`. |
| `POST` | `/api/sessions/{harness}/{id}/permission/{request_id}` | Answer a permission request. Body: `{ "reply": "once" \| "always" \| "reject" }`. |

## Goal, models, subagents

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/sessions/{harness}/{id}/goal` | Current goal (`null` when none). |
| `POST` | `/api/sessions/{harness}/{id}/goal` | Mutate the goal. Body: `{ "action": "create" \| "pause" \| "resume" \| "clear" \| "update", "objective"?, "maxGoalRounds"? }`. |
| `GET` | `/api/sessions/{harness}/{id}/models` | Model catalog grouped by provider. |
| `POST` | `/api/sessions/{harness}/{id}/model` | Switch model. Body: `{ "provider", "model", "effort"? }`. |
| `GET` | `/api/sessions/{harness}/{id}/subagents` | Running subagents. |
| `GET` | `/api/sessions/{harness}/{id}/commands` | Slash commands available in the session. |
| `GET` | `/api/sessions/{harness}/{id}/mentions` | File mentions for `@`. |
| `GET` | `/api/sessions/{harness}/{id}/forms` | Pending forms. |
| `POST` | `/api/sessions/{harness}/{id}/forms/{form_id}` | Answer a form with a JSON object. |

## Processes and machines

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/processes` | Harness UIs running on this machine, with their systemd units. |
| `POST` | `/api/terminal` | Open a shell PTY (OpenCode) bridged by the hub. Returns `{ id }`. |
| `GET` | `/api/terminal/{id}/events` | SSE stream of terminal output (`output` events whose data is `{ "text" }`). |
| `POST` | `/api/terminal/{id}/input` | Send input. Body: `{ "text" }` (include `\n` to run it). |
| `DELETE` | `/api/terminal/{id}` | Close the terminal and kill the PTY. |
| `POST` | `/api/processes/stop` | Body: `{ "target" }`. Stops a harness UI (never the OpenCode data server). |
| `POST` | `/api/processes/start` | Body: `{ "target" }`. Starts it again. |
| `GET` | `/api/nodes` | Registered machines (`name`, `url`, `token?` never returned). |
| `POST` | `/api/nodes/join` | Register a machine. Body: `{ "name"?, "url", "token" }`. |
| `DELETE` | `/api/nodes/{name}` | Forget a machine. |

## Federation proxy

| Method | Path | Description |
| --- | --- | --- |
| `ANY` | `/remote/{node}/api/{*path}` | Forwards to the node's hub, injecting its token server-side (SSE included). |
| `POST` | `/node/push` | Node-initiated activity push (outside hub-token auth). Headers: `Authorization: Bearer <node token>`; body: `{ "node": "name" }`. The master validates it against its node registry and re-emits `node.changed` on its SSE stream. `202` on success. |

## Events

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/qr` | HTML page with a scannable QR for the best access URL. Query: `host`, `port` (both optional). |
| `GET` | `/api/events` | Server-sent events: `session.created`, `session.updated`, `session.status`, `message.started`, `message.delta`, `message.completed`, `tool.started`, `tool.finished`, `permission.asked`, `form.asked`, `form.resolved`, `usage`, `error`. |

## Static assets

| Path | Description |
| --- | --- |
| `/` | The single-page app. |
| `/app.css`, `/app.js` | Frontend styles and logic (embedded in the binary). |
| `/manifest.webmanifest`, `/icon.svg` | PWA manifest and icon. |
| `/sw.js` | Service worker (served uncached; network-first shell cache). |
