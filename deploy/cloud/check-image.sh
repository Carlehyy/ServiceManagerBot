#!/usr/bin/env bash
# Boot the actual release digest with no external network, live data or credentials.
set -euo pipefail
[[ "$IMAGE_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]
image="ghcr.io/$(printf %s "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')@$IMAGE_DIGEST"
docker pull "$image"
container=$(docker run --detach --network none --read-only --init \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --cpus 1 --memory 768m \
  --tmpfs /tmp:size=128m,mode=1777 \
  --tmpfs /app/data:uid=1000,gid=1000,mode=0700 \
  --tmpfs /app/logs:uid=1000,gid=1000,mode=0700 \
  --tmpfs /app/eabot_config:uid=1000,gid=1000,mode=0700 \
  --volume /app/templates --volume /app/prompts \
  --mount "type=bind,src=$PWD/eabot_config/smbot.config.example.json,dst=/tmp-bootstrap.json,readonly" \
  -e SMBOT_CONNECT_GATEWAY=0 -e SMBOT_DATA_MODE=isolated -e SMBOT_HOST=127.0.0.1 \
  -e SMBOT_DAEMON_LISTEN_HOST=127.0.0.1 -e SMBOT_DAEMON_TLS=1 -e SMBOT_DAEMON_PORT=4443 \
  -e SMBOT_DAEMON_DOWNLOAD_ORIGIN=http://127.0.0.1:3111 \
  --entrypoint /bin/sh "$image" -ec '
    cp /tmp-bootstrap.json /app/eabot_config/config.json
    export SMBOT_ADMIN_PASSWORD=$(node -p "crypto.randomUUID()")
    exec node dist/smbot/index.js')
trap 'docker rm -fv "$container" >/dev/null' EXIT
for attempt in {1..30}; do
  if docker exec "$container" node /app/bin/app-health.mjs >/dev/null 2>&1; then
    echo "Verified platform, web and daemon listeners in the isolated release image."
    exit 0
  fi
  [[ $(docker inspect -f '{{.State.Running}}' "$container") == true ]] || break
  sleep 2
done
# Never print the server log, which may contain bootstrap credentials.
docker inspect -f 'Release probe failed. Status={{.State.Status}} Exit={{.State.ExitCode}} OOM={{.State.OOMKilled}}' "$container"
docker logs "$container" 2>&1 | grep -Eo 'ERR_[A-Z0-9_]+|EACCES|EROFS|ENOENT|EADDRINUSE|SQLITE_[A-Z_]+' | sort -u || true
exit 1
