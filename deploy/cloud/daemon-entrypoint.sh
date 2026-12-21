#!/bin/sh
set -eu

MINIMAX_API_KEY=$(cat /run/secrets/minimax-api-key)
: "${MINIMAX_API_KEY:?MiniMax API key is empty}"
export MINIMAX_API_KEY

# The pairing command writes its configuration before the Daemon starts.
while [ ! -s "$SMBOT_DAEMON_HOME/config.json" ]; do
  sleep 2
done

exec node /app/apps/smbot-daemon/release/smbot-daemon.cjs run
