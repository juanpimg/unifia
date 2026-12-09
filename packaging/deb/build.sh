#!/bin/sh
# Build a .deb without cargo-deb: dpkg-deb is just ar + tar, and this script
# works on any machine with ar, tar and gzip.
set -eu
cd "$(dirname "$0")/../.."
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
ARCH=$(uname -m)
case "$ARCH" in
  x86_64) ARCH=amd64 ;;
  aarch64) ARCH=arm64 ;;
esac
cargo build --release --locked
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/bin" "$STAGE/usr/lib/systemd/user" "$STAGE/usr/share/doc/unifia"
sed -e "s/^Version: .*/Version: $VERSION/" -e "s/^Architecture: .*/Architecture: $ARCH/" packaging/deb/control > "$STAGE/DEBIAN/control"
install -m755 target/release/unifia "$STAGE/usr/bin/unifia"
install -m644 deploy/unifia.service "$STAGE/usr/lib/systemd/user/unifia.service"
install -m644 deploy/unifia-tray.service "$STAGE/usr/lib/systemd/user/unifia-tray.service"
install -m644 README.md "$STAGE/usr/share/doc/unifia/README.md"
OUT=unifia_${VERSION}_${ARCH}.deb
( cd "$STAGE" && tar -czf data.tar.gz usr && tar -czf control.tar.gz -C DEBIAN control \
  && echo 2.0 > debian-binary \
  && ar r "$OLDPWD/$OUT" debian-binary control.tar.gz data.tar.gz )
echo "built $OUT"
