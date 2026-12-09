# Contributing to Unifia

Unifia is a single Rust binary (axum + tokio) that serves an embedded
vanilla-JS UI. Issues, fixes and features are welcome.

## Build

Rust stable is pinned by `rust-toolchain.toml` (with `rustfmt` and `clippy`).

```sh
cargo build --release   # binary at target/release/unifia
```

The UI has **no build step**: every file in `static/` is embedded into the
binary with `include_str!`. Edit the HTML/CSS/JS and rebuild; there is no
bundler, transpiler or `node_modules`.

## Run

```sh
./target/release/unifia
# open http://<machine>:8080
```

Configuration is environment-based (see the table in `README.md`). To run it
as a background service, use the systemd user unit:

```sh
cp deploy/unifia.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unifia
journalctl --user -u unifia -f
```

`deploy/unifia-tray.service` runs the optional tray icon (`unifia tray`).

## Test

```sh
cargo test                             # Rust unit tests
node --test tests/frontend/*.test.mjs   # frontend helper and i18n tests (Node 22+)
tests/e2e/run.sh                       # browser E2E against a running hub
```

The E2E suites drive the real UI in headless Chrome against live
OpenCode/dsh data, so they need a running hub, Chrome and real sessions; see
`tests/e2e/README.md` for `UNIFIA_BASE`, `CHROME_BIN`, `E2E_SESSION` and the
suite list. They are intentionally not part of `cargo test`.

## Style

```sh
cargo fmt
cargo clippy --all-targets -- -D warnings
```

CI runs `cargo fmt --check`, clippy with warnings denied, `cargo test`, the
frontend tests and a dependency audit. Match the style of the surrounding
code; avoid drive-by formatting of unrelated files.

## Pull requests

- Keep the change focused: one fix or feature per PR, no unrelated refactors.
- Explain **what** changed and **why**, and how you tested it.
- Include a screenshot or short clip for UI changes.
- Update the docs when behavior or configuration changes: `README.md`,
  `docs/api.md`, `docs/architecture.md`.
- Make sure formatting, clippy, `cargo test` and the frontend tests pass
  locally first.
- Report security issues privately as described in `SECURITY.md`, not in a
  public PR or issue.

## Commit messages

Use an imperative summary line, then a body explaining the why:

```
Add token injection to the remote node proxy

Joined machines rejected proxied event streams because the node token
was only attached to local requests. Inject it server-side for every
proxied call, matching what the UI already assumes.
```

Keep the summary under ~72 characters and wrap the body at ~72 columns.
