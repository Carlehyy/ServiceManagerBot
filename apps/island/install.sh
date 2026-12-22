#!/bin/sh
# SMBOT-UPDATE @UPDATE@
set -eu
mode=${2:-}
progress() {
  if [ "$mode" != update ]; then printf '%s\n' "$1"; fi
}
archive=${3:-}
umask 077
origin=$1
base="$origin/api/island/@TARGET@"
root="$HOME/.local/share/smbot-island"
mkdir -p "$root"
tmp=$(mktemp -d "$root/build-@VERSION@-XXXXXXXX")
trap 'status=$?; rm -rf "$tmp"; exit "$status"' EXIT
cd "$tmp"
get() {
  if [ "$1" = runtime.zip ] && [ -n "$archive" ]; then
    mv "$archive" "$1"
  elif [ "$mode" != update ] && [ "$1" = runtime.zip ]; then
    curl -fS --progress-bar --max-time 600 "$base/$1" -o "$1"
  else
    curl -fsS --max-time 600 "$base/$1" -o "$1"
  fi
  if [ "$1" = runtime.zip ]; then progress '[3/5] 正在校验安装包…'; fi
  test "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$2" || {
    echo "SMBot 校验失败：${1}，请重新复制安装命令。" >&2
    exit 1
  }
}
progress '[1/5] 正在下载并校验 SMBot…'
get main.cjs @MAIN@
progress '[2/5] 正在下载运行环境…'
get runtime.zip @RUNTIME@
progress '[4/5] 正在解压安装包…'
if [ "$(uname)" = Darwin ]; then
  ditto -xk runtime.zip .
  bin=Electron.app/Contents/MacOS/Electron
else
  unzip -q runtime.zip
  bin=electron
fi
rm runtime.zip
printf '%s\n' "$origin" > origin
cat > start <<EOF2
#!/bin/sh
cd "\$(dirname "\$(readlink "\$0" || echo "\$0")")"
exec "./$bin" "\$PWD/main.cjs"
EOF2
chmod 700 start
test -x "$bin"
progress '[5/5] 正在创建启动入口…'
if [ "$(uname)" = Darwin ]; then
  app="$HOME/Applications/SMBot.app"
  mkdir -p "$HOME/Applications"
  if [ -e "$app" ] || [ -L "$app" ]; then
    # The launcher is version independent. Never overwrite an unrelated app.
    if [ "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist" 2>/dev/null || true)" != io.smbot.island.launcher ]; then
      echo "已存在其他应用：${app}，未覆盖。请移走同名应用后重试。" >&2
      exit 1
    fi
  else
    mkdir -p SMBot.app/Contents/MacOS
    cat > SMBot.app/Contents/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.smbot.island.launcher</string>
<key>CFBundleName</key><string>SMBot</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleExecutable</key><string>SMBot</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
PLIST
    printf '%s\n' '#!/bin/sh' 'exec "$HOME/.local/share/smbot-island/start"' > SMBot.app/Contents/MacOS/SMBot
    chmod 700 SMBot.app/Contents/MacOS/SMBot
    mv SMBot.app "$app"
  fi
  hint='按 ⌘ 空格搜索 SMBot，或在访达打开 ~/Applications/SMBot.app。关闭窗口后，可从菜单栏选择「打开灵动岛」。'
else
  mkdir -p "$HOME/.local/share/applications"
  printf '[Desktop Entry]\nName=SMBot\nType=Application\nExec="%s/start"\n' "$root" > "$HOME/.local/share/applications/smbot-island.desktop"
  hint='在应用程序菜单中搜索 SMBot 即可重新打开。'
fi
ln -s "$tmp/start" next
mv -f next "$root/start"
trap - EXIT
if [ "$mode" != update ]; then
  if [ "$(uname)" = Darwin ]; then
    open "$app"
  else
    nohup "$tmp/start" </dev/null >/dev/null 2>&1 &
  fi
  printf 'SMBot 安装完成，正在启动。\n%s\n' "$hint"
else
  printf 'SMBOT_BUILD=%s\n' "${tmp##*/}"
fi
