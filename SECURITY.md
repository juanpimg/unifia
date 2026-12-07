# Security policy

Unifia is a local hub: it runs on your machine, talks to your OpenCode/dsh
processes and serves a UI you reach over your LAN or Tailscale.

## Reporting

Please report vulnerabilities privately through GitHub's
[Security advisories](https://github.com/juanpimg/unifia/security/advisories/new)
rather than in a public issue.

## What to keep in mind

- **Access is token protected by default.** The token lives in
  `~/.local/state/unifia/token` (mode 0600) and is embedded in `unifia qr`.
  Rotate it by deleting the file and restarting the service.
- Anyone with the token can send prompts, answer permissions and change goals
  on your behalf: treat it like a password.
- Prefer Tailscale (or another trusted network) over exposing the port to the
  internet. If you must, put a TLS reverse proxy in front (or use
  `UNIFIA_TLS_CERT` / `UNIFIA_TLS_KEY`).
- `UNIFIA_NO_AUTH=1` disables the token check entirely.
- The hub never stores harness credentials; it reads OpenCode's own service
  files and dsh's credential store on demand.

## Supported versions

Only the latest release receives fixes.
