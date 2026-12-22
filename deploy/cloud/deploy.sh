#!/usr/bin/env bash
# Installed as /usr/local/sbin/smbot-cloud-deploy and invoked by a forced SSH command.
set -euo pipefail
umask 077
cd /opt/servicemanagerbot

IFS= read -r -t 15 digest
IFS= read -r -t 15 registry_user
IFS= read -r -t 15 registry_token
actor_pattern='^[a-zA-Z0-9_-]+(\[bot\])?$'
[[ $digest =~ ^sha256:[a-f0-9]{64}$ && $registry_user =~ $actor_pattern && -n $registry_token ]] || {
  echo 'Invalid deployment request.' >&2
  exit 2
}
repository=$(<image-repository)
[[ $repository =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+$ ]]
candidate="$repository@$digest"

exec 9>deploy.lock
flock -w 120 9
previous=""
if [[ -f deployed-image ]]; then
  previous=$(<deployed-image)
  previous_digest=${previous#"$repository@"}
  [[ $previous == "$repository@"* && $previous_digest =~ ^sha256:[a-f0-9]{64}$ ]]
fi

docker_config=$(mktemp -d)
export DOCKER_CONFIG="$docker_config"
export COMPOSE_DISABLE_ENV_FILE=1
release_file=$(mktemp .deployed-image.XXXXXXXX)
updating=false

compose() {
  SMBOT_IMAGE="$1" docker compose --project-name smbot-cloud --file compose.yaml "${@:2}"
}

finish() {
  local result=$?
  trap - EXIT HUP INT TERM
  if [[ $updating == true ]]; then
    if [[ -n $previous ]]; then
      echo "Checking rollback to $previous" >&2
      if ! compose "$previous" up --detach --pull never --wait --wait-timeout 90 >&2; then
        echo 'Rollback failed its health checks.' >&2
      fi
    else
      compose "$candidate" stop >&2 || true
    fi
  fi
  rm -rf -- "$docker_config"
  rm -f -- "$release_file"
  exit "$result"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

printf '%s' "$registry_token" | docker login ghcr.io --username "$registry_user" --password-stdin
unset registry_token
docker pull "$candidate"
printf '%s\n' "$candidate" > "$release_file"
updating=true
compose "$candidate" up --detach --pull never --wait --wait-timeout 90
mv -f -- "$release_file" deployed-image
updating=false
echo "Healthy deployment: $candidate"

# Keep the last *distinct* healthy release even on retries of the same digest.
retain_releases() {
  local recorded fallback refs ref tag users hash
  if [[ -z $previous ]]; then
    rm -f -- healthy-image-pair || return 1
    return 0
  elif [[ $previous != "$candidate" ]]; then
    fallback=$previous
    printf '%s %s\n' "$candidate" "$fallback" > "$release_file" || return 1
    mv -f -- "$release_file" healthy-image-pair || return 1
  else
    [[ -f healthy-image-pair ]] || return 0
    read -r recorded fallback < healthy-image-pair || return 1
    [[ $recorded == "$candidate" ]] || return 1
  fi
  hash=${fallback#"$repository@"}
  [[ $fallback == "$repository@"* && $hash =~ ^sha256:[a-f0-9]{64}$ && $fallback != "$candidate" ]] || return 1
  docker image inspect "$candidate" "$fallback" >/dev/null || return 1
  refs=$(docker image ls --digests --no-trunc --format '{{.Repository}}@{{.Digest}} {{.Tag}}' "$repository") || return 1
  while read -r ref tag; do
    hash=${ref#"$repository@"}
    [[ $tag == '<none>' && $ref == "$repository@"* && $hash =~ ^sha256:[a-f0-9]{64}$ ]] || continue
    [[ $ref != "$candidate" && $ref != "$fallback" ]] || continue
    users=$(docker ps -aq --filter "ancestor=$ref") || return 1
    [[ -z $users ]] || continue
    docker image rm "$ref" || return 1
  done <<< "$refs"
}
retain_releases || echo 'Warning: SMBot image cleanup incomplete. Check the rollback image and Docker status.' >&2
