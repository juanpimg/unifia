# Deployment

Unifia is one self-contained Rust binary: the axum hub with the mobile-first UI
embedded in it. This guide covers running it as a systemd user service, in
Docker, behind a reverse proxy, and how to operate, back up and update it.

The hub listens on `0.0.0.0:8080` by default (`UNIFIA_HOST` / `UNIFIA_PORT`).
The example systemd unit uses port `3000`.

## Build

```sh
cargo build --release        # binary at target/release/unifia
./install.sh                # build + install to ~/.local/bin + enable the user unit
```

`install.sh` symlinks `~/.local/bin/unifia` to `target/release/unifia`, copies
`deploy/unifia.service` into `~/.config/systemd/user/` and enables it.

## systemd user units (hub + tray)

The hub:

```sh
mkdir -p ~/.config/systemd/user
cp deploy/unifia.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unifia

# Keep it running when you are not logged in (optional):
loginctl enable-linger "$USER"

journalctl --user -u unifia -f
```

The unit expects the binary at `~/.local/bin/unifia` and sets
`UNIFIA_PORT=3000`. Adjust `ExecStart` / `WorkingDirectory` if you installed it
elsewhere.

The tray icon (`deploy/unifia-tray.service`) runs `unifia tray` and needs a
graphical session:

```sh
cp deploy/unifia-tray.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unifia-tray
```

If the hub port cannot be detected from the running process, set
`UNIFIA_PORT` in the unit or pass `unifia tray --url http://127.0.0.1:3000`.

## Docker / Compose

The image contains only the hub. Mount the harness data and the `dsh` /
`opencode` CLIs if you want it to drive them.

```sh
docker build -t unifia .
docker run --rm -p 8080:8080 unifia
```

With Compose:

```sh
docker compose up -d --build
docker compose logs -f unifia
```

`docker-compose.yml` maps `8080:8080` and has commented volumes for:

- `~/.dsh` (dsh sessions, config and credentials),
- the OpenCode data directory (`~/.local/share/opencode`) and optionally
  `~/.local/state/opencode` (to attach to a running OpenCode server),
- the `dsh` and `opencode` CLIs,
- `~/.local/state/unifia` (so the access token survives restarts).

Set `UNIFIA_DSH_BIN` / `UNIFIA_OPENCODE_BIN` when the CLIs are mounted outside
`PATH`. Inside the container the home directory is `/root`, so mount host paths
under `/root/...` accordingly.

## Reverse proxy

### TLS between hubs

When nodes speak HTTPS, the master validates their certificates against the
system trust store. For a private CA (mkcert, a Tailscale cert, your own CA)
point `UNIFIA_NODES_CA` at the CA bundle - it accepts comma or colon separated
PEM files. Only as a last resort, `UNIFIA_NODES_INSECURE=1` disables the check
(the node token would then be exposed to anyone on the path):

```sh
# on the master unit
Environment=UNIFIA_NODES_CA=%h/.config/unifia/ca.pem
```

Nodes are registered with their `https://` URL as usual
(`unifia join https://name.tailnet.ts.net:3000 --token ...`).

Terminate TLS in the hub itself with `UNIFIA_TLS_CERT` / `UNIFIA_TLS_KEY` (both
or neither), or put Caddy/Nginx in front. A proxy must not buffer the SSE
stream at `/api/events`.

### Caddy

`deploy/Caddyfile` is a ready example for a hub on `127.0.0.1:3000`:

```caddyfile
unifia.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

- A normal domain gets a certificate automatically.
- For a Tailscale MagicDNS name, run `tailscale cert <name>.ts.net` and point
  `tls` at the generated `.crt` / `.key`.
- `flush_interval -1` disables response buffering (required for SSE).

For Docker, proxy to the service name (`reverse_proxy unifia:8080`) and see the
commented Caddy service in `docker-compose.yml`.

### Nginx

```nginx
server {
    listen 443 ssl;
    server_name unifia.example.com;

    ssl_certificate     /etc/ssl/unifia.crt;
    ssl_certificate_key /etc/ssl/unifia.key;

    # Image prompts are base64 JSON bodies; the default 1m is too small.
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # SSE: /api/events must stream unbuffered.
    location /api/events {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }
}
```

Without `proxy_buffering off`, the UI connects but receives events late or in
bursts.

## Tailscale and firewall

Keep the hub on your tailnet or LAN. The token protects it, but do not expose
the port to the public internet.

- `tailscale status` lists the addresses of each machine.
- Bind to the Tailscale interface if you want nothing else reachable, e.g.
  `UNIFIA_HOST=<tailscale-ip>` (or keep `0.0.0.0` and firewall the port).
- With ufw, allow the port only on the tailnet interface:

```sh
sudo ufw allow in on tailscale0 to any port 3000 proto tcp
```

- `tailscale cert` requires HTTPS certificates to be enabled for the tailnet
  (admin console → DNS → HTTPS Certificates).

Multi-machine federation (a master proxying joined nodes) also runs over this
network; see `docs/connect-machines.md`.

## Access token

Access is token-protected by default.

- Token file: `~/.local/state/unifia/token` (mode `0600`, generated on first
  run). `XDG_STATE_HOME` is respected.
- `UNIFIA_TOKEN` overrides the stored token; `UNIFIA_NO_AUTH=1` disables auth.
- Open `http://host:port/?token=...` once; a cookie keeps you signed in.
  `unifia qr` prints a QR with the token embedded.

Inspect or rotate the token:

```sh
unifia token            # print the current one
unifia token --rotate   # store a new one (mode 0600)
systemctl --user restart unifia
```

After a rotation, update joined machines (`~/.config/unifia/nodes.json` holds
their tokens on the master) and reopen the UI once: saved browser cookies and
QR links still carry the old token.

If `UNIFIA_TOKEN` is set, change or unset it too (the env wins and the file is
not regenerated). Existing browser cookies stop working: open the new
`?token=` URL again. In Docker, delete the file inside the mounted
`~/.local/state/unifia` and restart the container.

## Backups

Back up at least:

- `~/.local/state/unifia/token` - access token (treat as a password),
- `~/.config/unifia/nodes.json` - joined machines, including their node tokens
  (mode `0600`),
- optionally your systemd units, `deploy/Caddyfile` and TLS material.

```sh
tar -czf unifia-backup.tgz \
  -C "$HOME" .local/state/unifia .config/unifia
```

Restore the files with their original permissions (`chmod 600` on the token and
`nodes.json`) and restart the hub. Harness data (`~/.dsh`, the OpenCode data
directory) is managed by those tools; back it up with their own procedures.

## Updating

From a checkout:

```sh
git pull
cargo build --release
systemctl --user restart unifia
systemctl --user restart unifia-tray   # only if the tray is running
unifia --version
```

`./install.sh` does the build, the `~/.local/bin` symlink and the enable step
again. In Docker:

```sh
git pull
docker compose up -d --build
```

## Troubleshooting

### Logs

```sh
journalctl --user -u unifia -f
journalctl --user -u unifia-tray -f
```

For more detail set `RUST_LOG=unifia=debug,warn` (in the unit's
`Environment=` or the shell) and restart.

### Port already in use

The hub fails to bind with an "address in use" error:

```sh
ss -ltnp | grep 3000
# or
lsof -i :3000
```

Stop the other process or pick another port (`UNIFIA_PORT=3001`, and update
`deploy/unifia.service` and any proxy/tray URL to match).

### Tray icon does not appear

The tray is a StatusNotifierItem and requires a StatusNotifierWatcher on the
session bus. KDE provides one; GNOME needs the AppIndicator extension; sway /
wlroots need a bar with tray support. The hub itself keeps working without it.

### The phone cannot connect

- Check the hub is listening on an address the phone can reach
  (`ss -ltnp | grep unifia`); `127.0.0.1` is not reachable from other devices.
- Check Tailscale is up and the firewall allows the port.
- Use the URL with `?token=` (or scan `unifia qr`); without it you get an auth
  error.

### No sessions / harness unavailable

- The `dsh` and `opencode` CLIs must be on `PATH` (or set `UNIFIA_DSH_BIN` /
  `UNIFIA_OPENCODE_BIN`); the hub logs a warning when OpenCode is unreachable.
- dsh reads `$DSH_HOME` (default `~/.dsh`).
- OpenCode is discovered from `~/.local/state/opencode/service.json`, else the
  hub supervises `opencode serve`; set `UNIFIA_OPENCODE_URL` /
  `UNIFIA_OPENCODE_PASSWORD` to point at a specific server.
- Goals are read-only when no `dsh web` is found; `UNIFIA_DSH_HOST=1` makes the
  hub spawn a private one (do not run it while your own dsh has the same
  sessions open).

### TLS errors

Set both `UNIFIA_TLS_CERT` and `UNIFIA_TLS_KEY`, or neither; the hub refuses to
start with only one.

### SSE stalls behind a proxy

Disable response buffering for `/api/events` (Caddy `flush_interval -1`,
Nginx `proxy_buffering off`).
