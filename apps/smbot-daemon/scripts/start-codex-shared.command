#!/bin/sh
# Start ChatGPT with the local Codex App Server for this launch only.
set -eu
umask 077
app=/Applications/ChatGPT.app
cli="$app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
export CODEX_HOME="$HOME/.codex"
socket="$CODEX_HOME/app-server-control/app-server-control.sock"

if /bin/ps -ax -o comm= | /usr/bin/grep -Fx "$app/Contents/MacOS/ChatGPT" >/dev/null; then
  echo "ChatGPT 仍在运行。请在任务结束后退出 ChatGPT，再打开此启动器。"
  exit 1
fi
if [ ! -x "$cli" ]; then
  echo "未找到标准安装的 ChatGPT 内置 Codex。"
  exit 1
fi

compatible() {
  info=$("$cli" app-server daemon version 2>/dev/null) || return 1
  local_version=$(printf '%s' "$info" | /usr/bin/plutil -extract cliVersion raw -o - -) || return 1
  server_version=$(printf '%s' "$info" | /usr/bin/plutil -extract appServerVersion raw -o - -) || return 1
  [ -n "$local_version" ] && [ "$local_version" = "$server_version" ]
}

cd "$HOME"
if [ ! -S "$socket" ]; then
  /usr/bin/nohup "$cli" -c features.code_mode_host=true app-server --listen unix:// </dev/null >/dev/null 2>&1 &
  pid=$!
  for delay in 1 2 3 4 5; do
    if [ -S "$socket" ] || ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
  done
fi
if ! compatible; then
  echo "本机 Codex 服务未就绪或版本不匹配。未替换已有服务，请检查 ChatGPT 版本。"
  exit 1
fi
/usr/bin/open --env CODEX_APP_SERVER_USE_LOCAL_DAEMON=1 -a "$app"
