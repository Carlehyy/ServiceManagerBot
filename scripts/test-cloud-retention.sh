#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
sed 's|^cd /opt/servicemanagerbot$|cd "$work"|' "$(dirname "$0")/../deploy/cloud/deploy.sh" > "$work/run"
cd "$work"
export work PATH="$work:$PATH"
repo=ghcr.io/test/smbot
printf '%s\n' "$repo" > image-repository
for i in 1 2 3 4 5; do printf '%s@sha256:%064d <none>\n' "$repo" "$i"; done > images
a=$(awk 'NR==1{print $1}' images)
b=$(awk 'NR==2{print $1}' images)
c=$(awk 'NR==3{print $1}' images)
export used=$(awk 'NR==4{print $1}' images)
sed '5s/<none>/pinned/' images > refs
echo "ghcr.io/test/other@${a#*@} <none>" >> refs
printf '#!/bin/sh\nexit 0\n' > flock
cat > docker <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'login ghcr.io') cat >/dev/null ;;
  'pull '*) ;;
  'compose '*) echo "$SMBOT_IMAGE" >> health; [[ $SMBOT_IMAGE != "${fail_health:-}" ]] ;;
  'image inspect') [[ $4 != "${missing:-}" ]] ;;
  'image ls') cat refs ;;
  'ps -aq') [[ $3 == --filter ]]; if [[ $4 == "ancestor=$used" ]]; then echo container; fi ;;
  'image rm') [[ $# == 3 ]]; echo "$3" >> removed; [[ -z ${fail_remove:-} ]] ;;
  *) exit 2 ;;
esac
MOCK
chmod +x docker flock
deploy() {
  : > removed
  printf '%s\ntest\nfixture\n' "${1#*@}" | bash run
}
deploy "$a"
[[ ! -s removed ]]
fail_health=$b deploy "$b" && exit 1
[[ ! -s removed && $(<deployed-image) == "$a" && $(tail -1 health) == "$a" ]]
deploy "$b"
[[ $(<removed) == "$c" && $(<healthy-image-pair) == "$b $a" ]]
deploy "$b"
[[ $(<removed) == "$c" && $(<healthy-image-pair) == "$b $a" ]]
missing=$a deploy "$b"
[[ ! -s removed ]]
fail_remove=yes deploy "$c"
[[ $(<removed) == "$a" && $(<deployed-image) == "$c" && $(<healthy-image-pair) == "$c $b" && $(tail -1 health) == "$c" ]]
echo "$b $a" > healthy-image-pair
deploy "$c"
[[ ! -s removed ]]
echo 'Retention tests passed'
