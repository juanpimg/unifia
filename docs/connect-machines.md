# Connecting several computers

Unifia can aggregate other Unifia instances ("nodes") into one interface: one
hub is the **master** (the one you open in the browser) and the others join it.
Each node keeps running its own OpenCode and dsh; the master proxies to them
over Tailscale (or any reachable network) and the UI gets a server picker.

## 1. Prepare the network

All machines must reach each other. With Tailscale, check the addresses:

```sh
tailscale status
```

## 2. Install Unifia on every machine

```sh
./install.sh        # builds, installs ~/.local/bin/unifia and the user service
```

Each hub has its own access token in `~/.local/state/unifia/token`.

## 3. Join the master from the other computer

On the node:

```sh
unifia join http://<master-tailscale-ip>:3000 --token <master-token>
```

- `<master-token>` is the master's token (`cat ~/.local/state/unifia/token`
  on the master, or the one in its QR URL).
- The command announces the node URL (Tailscale address + listening port) and
  its own token; the master stores both in `~/.config/unifia/nodes.json`.
- Useful flags: `--name jp-3` (defaults to the hostname), `--url` to override
  the announced address.

The master verifies the node answers `/api/status` before saving it.

## 4. Use it

Open the master UI: the drawer shows **one merged list** with the sessions of
every machine. Each project group is labelled with its machine (`this PC`,
`jp-3`, …) and every session carries a small server badge, so you can tell at a
glance where it lives. Opening a session routes all of its calls (messages,
goals, models, forms, subagents) to the right node, with its token injected by
the master (it never reaches the browser).

The **server picker** at the top of the drawer only chooses where *new*
sessions are created; it does not switch the view.

## Managing nodes

```sh
curl -X POST 'http://<master>:3000/api/nodes/join?token=<master-token>' \
  -H 'content-type: application/json' \
  -d '{"name":"jp-3","url":"http://100.x.y.z:3000","token":"<node-token>"}'
curl 'http://<master>:3000/api/nodes?token=<master-token>'
curl -X DELETE 'http://<master>:3000/api/nodes/jp-3?token=<master-token>'
```

Or declare them at start-up without touching the UI:

```sh
UNIFIA_NODES="jp-3=http://100.x.y.z:3000|<node-token>,jp-2=http://100.a.b.c:3000|<token>" unifia
```

## Master prompt

Paste this into an agent running on the other computer (replace the master URL
and token):

> Install Unifia on this machine and join it to the master hub.
> 1. In the repository, run `./install.sh` (builds Rust, installs
>    `~/.local/bin/unifia` and enables the `unifia` systemd user service).
> 2. Wait for `systemctl --user is-active unifia` to say `active`.
> 3. Run `unifia join http://<master-url>:3000 --token <master-token>`.
> 4. Print the resulting node URL and confirm the master lists it with
>    `curl -s 'http://<master-url>:3000/api/nodes?token=<master-token>'`.
> Do not change the master's configuration and do not expose any port outside
> Tailscale.

## Notes

- The node token grants full control of that machine's harnesses: treat it
  like a password. It is stored on the master with mode 0600.
- The proxy needs no inbound port on the master side: the master connects to
  the node URL, and both directions are plain HTTP over Tailscale.
- If a node is offline the master shows its sessions as unreachable; nothing
  is lost.
