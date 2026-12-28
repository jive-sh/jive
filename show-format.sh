set -euo pipefail
bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig src
git diff -- src | gzip | base64 | fold -w 180 | sed 's/^/FORMATPATCH /'
