#!/bin/bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == macOS ]]
scratch=$(mktemp -d "$RUNNER_TEMP/jive-web.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
for host in jive.sh jive-sh.expo.app; do
  curl --proto '=https' --max-time 30 --retry 2 --fail --silent --show-error --location "https://$host/" -o "$scratch/$host.html"
  grep -Eo '/_expo/static/js/web/[^" <>]+\.js' "$scratch/$host.html" | sort -u >"$scratch/$host.assets"
  [[ -s $scratch/$host.assets ]]
  echo "$host"
  cat "$scratch/$host.assets"
done
diff -u "$scratch/jive-sh.expo.app.assets" "$scratch/jive.sh.assets"
echo 'The public Jive site and the promoted Expo deployment reference the same web bundles.'
