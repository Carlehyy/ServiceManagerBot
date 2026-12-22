#!/usr/bin/env bash
# One-time provisioning on the Docker host. The provider key arrives on stdin.
set -euo pipefail
umask 077
[[ $EUID == 0 && $# == 4 ]] || {
  echo 'Usage: install.sh ghcr.io/owner/repository deploy-key.pub model-base-url model-id' >&2
  exit 2
}
root=/opt/servicemanagerbot
home=/var/lib/smbot-deploy
wrapper=/usr/local/sbin/smbot-cloud-deploy
sudoers=/etc/sudoers.d/smbot-cloud
repository=$1
public_key=$(<"$2")
model_url=$3
model_id=$4
[[ $repository =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+$ ]]
[[ $public_key =~ ^ssh-ed25519\ [a-zA-Z0-9+/=]+(\ [a-zA-Z0-9._@-]+)?$ ]]
[[ $model_url =~ ^https://[a-zA-Z0-9.-]+(/[a-zA-Z0-9._/-]+)?$ && $model_id =~ ^[a-zA-Z0-9._-]+$ ]]
for path in "$root" "$home" "$wrapper" "$sudoers"; do
  if [[ -e $path || -L $path ]]; then
    echo "Existing deployment path: $path" >&2
    exit 2
  fi
done
if getent passwd smbot-deploy >/dev/null; then
  echo 'The smbot-deploy account already exists.' >&2
  exit 2
fi
docker compose version >/dev/null
docker buildx version >/dev/null
systemctl list-timers >/dev/null
[[ -x /usr/bin/flock && -x /usr/bin/docker ]]
if ss -H -ltn 'sport = :3111' | grep -q .; then
  echo 'Port 3111 is already in use.' >&2
  exit 2
fi

IFS= read -r provider_key
[[ -n $provider_key ]]
here=$(cd -- "$(dirname -- "$0")" && pwd)
install -d -m 0700 "$root" "$root/state" "$root/secrets"
install -d -m 0700 -o 1000 -g 1000 "$root/state/"{config,data,logs,agent,work}
install -d -m 0700 -o 1000 -g 1000 "$root/state/agent/.dsh"
install -m 0600 "$here/compose.yaml" "$root/compose.yaml"
install -m 0600 -o 1000 -g 1000 "$here/../../eabot_config/smbot.config.example.json" "$root/state/config/config.json"
printf '%s\n' "$repository" > "$root/image-repository"
printf 'DSH_PROVIDER=minimax\nDSH_MODEL=%s\n' "$model_id" > "$root/model.env"
cat > "$root/state/agent/.dsh/cordis.patch.yml" <<YAML
- insert:
    - id: llm-pi-ai-minimax
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: minimax
        displayName: MiniMax
        apiKeyEnv: MINIMAX_API_KEY
        api: openai-completions
        baseURL: '$model_url'
        compat:
          maxTokensField: max_tokens
        models:
          - id: '$model_id'
YAML
chown 1000:1000 "$root/state/agent/.dsh/cordis.patch.yml"
openssl rand -hex 24 > "$root/secrets/admin-password"
printf '%s\n' "$provider_key" > "$root/secrets/minimax-api-key"
unset provider_key
chown root:1000 "$root/secrets/"{admin-password,minimax-api-key}
chmod 0440 "$root/secrets/"{admin-password,minimax-api-key}

useradd --system --home-dir "$home" --shell /bin/sh smbot-deploy
install -d -m 0755 "$home" "$home/.ssh"
printf 'restrict,command="sudo -n %s" %s\n' "$wrapper" "$public_key" > "$home/.ssh/authorized_keys"
chmod 0644 "$home/.ssh/authorized_keys"
install -m 0755 "$here/deploy.sh" "$wrapper"
rule=$(mktemp)
trap 'rm -f -- "$rule"' EXIT
printf 'smbot-deploy ALL=(root) NOPASSWD: %s ""\n' "$wrapper" > "$rule"
visudo -cf "$rule"
install -m 0440 "$rule" "$sudoers"
install -m 0644 "$here"/smbot-build-cache.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smbot-build-cache.timer
echo 'Cloud deployment target is ready.'
