set -euo pipefail
lib=$(mktemp -d "$RUNNER_TEMP/lib-XXXXXX")
curl -fsSL --retry 3 https://codeload.github.com/jive-sh/jive-abstract-library/tar.gz/d5e3caca1f07d45dded79178ce3320c14769f42e | tar xz -C "$lib" --strip-components=1
(cd "$lib" && bun install --frozen-lockfile && bun run jive:cicd:build)
cp -R "$lib/dist/base/." node_modules/jive-abstract-library/
bun --config="$lib/bunfig.toml" fmt --no-script --no-config --no-editorconfig src
git diff -- src | gzip | base64 | fold -w 180 | sed 's/^/FORMATPATCH /'
bun run tsc --noEmit
