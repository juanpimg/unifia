# Browser E2E suites

These scripts drive the real UI in headless Chrome through the DevTools
protocol and assert against live data from the local harnesses (no mocks).

They are intentionally outside `cargo test`: they need a running `unifia`
server, Chrome and the user's real OpenCode/dsh sessions.

## Run

```sh
tests/e2e/run.sh
```

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `UNIFIA_BASE` | `http://127.0.0.1:3000` | Hub URL |
| `CHROME_BIN` | `/usr/bin/google-chrome-stable` | Browser binary |
| `NODE_BIN` | `node` | Node 22+ (global `WebSocket`) |
| `E2E_SESSION` | per-suite default | Session id each suite drives |
| `AXE_PATH` | `/tmp/opencode/axe.min.js` | axe-core bundle for the a11y suite (`curl -L https://unpkg.com/axe-core@4.10.2/axe.min.js -o $AXE_PATH`) |

Suites:

- `ui-dock-test.mjs` - dock, subagents/goal popovers, model sheet.
- `ui-effort-test.mjs` - reasoning effort pill and switching.
- `ui-goal-test.mjs` - dsh goal lifecycle from the popover.
- `ui-oc-goal-test.mjs` - OpenCode goal lifecycle.
- `ui-image-test.mjs` - attaching, sending and re-rendering images.
- `ui-extras.mjs` - attachments, mentions, forms and todo panels.
- `ui-nodes-test.mjs` - the machines panel and federated session list.
- `ui-gestures-test.mjs` - pull-to-refresh, edge swipes and the `#machines` link.
- `ui-a11y-test.mjs` - axe-core audit (WCAG A/AA) of the home, drawer and chat.

The goal suites create and clear goals on the target session; point
`E2E_SESSION` at a scratch session, never at one you care about.
