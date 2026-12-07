#!/usr/bin/env sh
# Builds Unifia, installs the binary and enables the systemd user service.
set -e
cd "$(dirname "$0")"

echo "==> building release binary"
cargo build --release

echo "==> installing to ~/.local/bin"
mkdir -p "$HOME/.local/bin"
ln -sf "$(pwd)/target/release/unifia" "$HOME/.local/bin/unifia"

echo "==> installing systemd user unit"
mkdir -p "$HOME/.config/systemd/user"
cp deploy/unifia.service "$HOME/.config/systemd/user/unifia.service"
systemctl --user daemon-reload
systemctl --user enable --now unifia

echo
echo "Unifia is running:"
"$HOME/.local/bin/unifia" qr --url-only || true
echo
echo "Scan the QR (unifia qr) from your phone, or open the URL above."
