#!/bin/sh
# SMBOT-UPDATE @UPDATE@
set -eu
archive=${3:-}
umask 077
origin=$1
base="$origin/api/island/@TARGET@"
root="$HOME/.local/share/smbot-island"
mkdir -p "$root"
tmp=$(mktemp -d "$root/build-@VERSION@-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
get() {
  if [ "$1" = runtime.zip ] && [ -n "$archive" ]; then
    mv "$archive" "$1"
  else
    curl -fsS --max-time 600 "$base/$1" -o "$1"
  fi
  test "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$2"
}
get main.cjs @MAIN@
get runtime.zip @RUNTIME@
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
trap - EXIT
ln -sfn "$tmp/start" "$root/start"
if [ "$(uname)" = Darwin ]; then
mkdir -p "$HOME/Desktop"
printf '%s\n' '#!/bin/sh' 'exec "$HOME/.local/share/smbot-island/start"' > "$HOME/Desktop/SMBot.command"
chmod 700 "$HOME/Desktop/SMBot.command"
old="$HOME/Desktop/SMBot-Island.command"
if [ -f "$old" ] && cmp -s "$old" "$HOME/Desktop/SMBot.command"; then rm "$old"; fi
else
  mkdir -p "$HOME/.local/share/applications"
  printf '[Desktop Entry]\nName=SMBot\nType=Application\nExec="%s/start"\n' "$root" > "$HOME/.local/share/applications/smbot-island.desktop"
fi
if [ "${2:-}" != update ]; then
  nohup "$tmp/start" >/dev/null 2>&1 &
fi
printf 'SMBOT_BUILD=%s\n' "${tmp##*/}"
