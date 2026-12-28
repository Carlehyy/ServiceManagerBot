#!/bin/sh
set -eu

MINIMAX_API_KEY=$(cat /run/secrets/minimax-api-key)
: "${MINIMAX_API_KEY:?MiniMax API key is empty}"
export MINIMAX_API_KEY

# The pairing command writes its configuration before the Daemon starts.
while [ ! -s "$SMBOT_DAEMON_HOME/config.json" ]; do
  sleep 2
done

# Keep the image read-only. Seed a private, updatable script once per image
# release and retain in-place upgrades across restarts of that image.
umask 077
cd "$SMBOT_DAEMON_HOME"
release=/app/apps/smbot-daemon/release
if ! test -s smbot-daemon.cjs || ! cmp -s "$release/release-posix.json" .image-release; then
  tmp=$(mktemp ./bundle.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  cp "$release/smbot-daemon.cjs" "$tmp"
  mv "$tmp" smbot-daemon.cjs
  cp "$release/release-posix.json" .image-release
fi
cd /work
exec node "$SMBOT_DAEMON_HOME/smbot-daemon.cjs" run
