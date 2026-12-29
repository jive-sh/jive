#!/bin/bash
# Run with bash on a macOS GitHub Actions runner after the target has reached npm's latest tag.
set -euo pipefail
umask 077
[[ ${JIVE_BUILD_TARGET:-} == base ]] || exit 0

fail_upgrade() {
  printf 'Jive upgrade check failed. %s\n' "$*" >&2
  exit 1
}

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == macOS && $(uname -s) == Darwin ]] ||
  fail_upgrade 'Use a macOS GitHub Actions runner.'
[[ -d ${RUNNER_TEMP:-} && $RUNNER_TEMP == /* ]] || fail_upgrade 'The runner needs an absolute temporary directory.'
[[ $# -le 1 ]] || fail_upgrade 'Pass only the expected latest version.'
expected=${1:-0.45.0}
[[ $expected =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $expected != 0.44.0 ]] || fail_upgrade 'Pass a release version other than the starting version.'
bun_path=$(type -P bun) || fail_upgrade 'Install Bun before this step.'
node_path=$(type -P node) || fail_upgrade 'Install Node.js for the first-run package launcher.'
[[ -x /usr/bin/sandbox-exec ]] || fail_upgrade 'The runner needs sandbox-exec to enforce offline CLI checks.'

scratch=$(mktemp -d /tmp/jive-whoami.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
home="$scratch/home"
# The CLI recognizes a global Bun install by the literal .bun/install/global path.
install="$home/.bun"
modules="$install/install/global/node_modules"
base="$modules/@jive-sh/jive"
cli="$install/bin/jive"
mkdir -p "$install/bin" "$scratch/tools" "$scratch/tmp"
ln -s "$bun_path" "$scratch/tools/bun"
ln -s "$node_path" "$scratch/tools/node"

# Never pass runner credentials, npm configuration, sockets or the original search path to the package.
run_isolated() {
  /usr/bin/env -i CI=true NO_COLOR=1 HOME="$home" BUN_INSTALL="$install" TMPDIR="$scratch/tmp" \
    PATH="$install/bin:$scratch/tools:/usr/bin:/bin:/usr/sbin:/sbin" SHELL=/bin/bash \
    BUN_CONFIG_REGISTRY=https://registry.npmjs.org/ "$@" </dev/null
}

offline_cli() {
  run_isolated /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' "$cli" "$@"
}

check_install() {
  local wanted=$1 actual platform binary alias_dir
  [[ -x $cli && ( $cli -ef "$base/commands/jive" || $cli -ef "$base/bin/jive" ) ]] ||
    fail_upgrade "Bun did not link jive to the temporary @jive-sh/jive installation."
  actual=$(/usr/bin/plutil -extract version raw -o - "$base/package.json")
  [[ $actual == "$wanted" ]] || fail_upgrade "Expected @jive-sh/jive@$wanted but found $actual. Check npm's latest tag."
  # A first invocation can run the shipped installer and print its CI notice before the version.
  offline_cli --version >version.out
  [[ $(tail -n 1 version.out) == "$wanted" ]] || { cat version.out >&2; fail_upgrade "The executable did not report $wanted."; }
  # Use the installed alias, since Node and Bun can disagree on the architecture under Rosetta.
  for alias_dir in "$modules"/@jive-sh/jive-darwin-* "$base"/node_modules/@jive-sh/jive-darwin-*; do
    binary="$alias_dir/multi-call-binary"
    [[ -x $binary ]] || continue
    # The installer copies the executable when the filesystem declines hard links.
    [[ "$base/bin/jive" -ef $binary ]] || cmp -s "$base/bin/jive" "$binary" || continue
    platform=${alias_dir##*/jive-}
    actual=$(/usr/bin/plutil -extract version raw -o - "$alias_dir/package.json")
    [[ $actual == "$wanted-latest-$platform" ]] || fail_upgrade "The $platform binary package has version $actual, expected $wanted-latest-$platform."
    printf 'Installed @jive-sh/jive@%s with %s\n' "$wanted" "$actual"
    return
  done
  fail_upgrade "The installed jive binary does not match a macOS platform package. Check npm's platform artifacts."
}

printf 'Checking @jive-sh/jive from 0.44.0 to %s on macOS with an isolated Bun home and no credentials.\n' "$expected"
run_isolated bun add --global --no-cache @jive-sh/jive@0.44.0
check_install 0.44.0
run_isolated "$cli" upgrade
check_install "$expected"

offline_cli user --help | grep -F 'Show your handle, organizations and teams'
cat > "$scratch/fixture.cjs" <<'NODE'
const { strict: assert } = require("node:assert");
const { execFile } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const { createServer } = require("node:net");
const { promisify } = require("node:util");
const { once } = require("node:events");
const home = process.env.HOME + "/.jive";
mkdirSync(home, { recursive: true, mode: 0o700 });
const requests = [];
const server = createServer(socket => {
  let input = "";
  socket.setEncoding("utf8");
  socket.on("data", part => {
    input += part;
    if (!input.includes("\n")) return;
    const { requestId, request } = JSON.parse(input);
    requests.push(request);
    socket.write(JSON.stringify({ requestId, response: {
      _tag: "SignedIn", username: "ada", confirmedByServer: true, expiresAt: "2100-01-01T00:00:00.000Z",
      organizations: ["acme", "north", "studio"],
      organizationTeams: [{ organization: "acme", teams: ["admin", "engineering"] }, { organization: "studio", teams: [] }]
    } }) + "\n");
  });
});
async function main() {
  server.listen(home + "/jive-daemon.sock");
  await once(server, "listening");
  try {
    for (const args of [["whoami"], ["user", "whoami"]]) {
      const {stdout, stderr} = await promisify(execFile)(process.argv[2], args, { timeout: 20000 });
      assert.equal(stderr, "");
      assert.equal(stdout, "ada\n\nOrganizations\n  acme (admin, engineering)\n  north (teams unavailable)\n  studio (no teams)\n");
      assert.deepEqual(requests.splice(0), [{ _tag: "WhoAmI", includeOrganizations: true }]);
      console.log("Verified installed jive " + args.join(" ") + "\n" + stdout);
    }
  } finally { server.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
NODE
run_isolated "$node_path" "$scratch/fixture.cjs" "$cli"
