set -euo pipefail
lib=$(mktemp -d "$RUNNER_TEMP/lib-XXXXXX")
curl -fsSL --retry 3 https://codeload.github.com/jive-sh/jive-abstract-library/tar.gz/ad0dd9251d7ea1b1d7e6a4842f6f755312caaa37 | tar xz -C "$lib" --strip-components=1
(cd "$lib" && bun install --frozen-lockfile && bun run jive:cicd:build)
cp -R "$lib/dist/base/." node_modules/jive-abstract-library/
status=0
bun run tsc --noEmit || status=1
bun test --timeout 30000 src/cli.test.ts src/user-commands.test.ts src/program.test.ts src/create*.test.ts src/modules/org-connectors src/modules/account-key src/modules/session src/modules/git src/modules/extension-daemon src/modules/jive-server src/modules/signing-agent src/ssh.test.ts src/organization-ssh.test.ts src/workspace-cutover.test.ts || status=1
exit "$status"
