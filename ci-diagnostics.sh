#!/bin/bash
set -uo pipefail
jive-library cicd audit
result=$?
if [[ $result != 0 ]]; then
  bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig src native >/dev/null
  echo BEGINFORMAT
  git diff --no-color -- src native | gzip | base64
  echo ENDFORMAT
fi
exit "$result"
