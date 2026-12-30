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
expected=${1:-0.46.0}
[[ $expected =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $expected != 0.45.0 ]] || fail_upgrade 'Pass a release version other than the starting version.'
bun_path=$(type -P bun) || fail_upgrade 'Install Bun before this step.'
node_path=$(type -P node) || fail_upgrade 'Install Node.js for the first-run package launcher.'
[[ -x /usr/bin/sandbox-exec ]] || fail_upgrade 'The runner needs sandbox-exec to enforce offline CLI checks.'

scratch=$(mktemp -d /tmp/jive-completion.XXXXXXXX)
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

printf 'Checking @jive-sh/jive from 0.45.0 to %s on macOS with an isolated Bun home and no credentials.\n' "$expected"
run_isolated bun add --global --no-cache @jive-sh/jive@0.45.0
check_install 0.45.0
run_isolated "$cli" upgrade
check_install "$expected"

[[ -s "$base/native/bin/jive-secure-enclave" ]] || fail_upgrade "Missing macOS signing helper."
daemon="$base/bin/jive-daemon"
[[ -x "$daemon" ]] || { ls -l "$base/bin"; fail_upgrade "Missing jive-daemon."; }
mkdir -p "$home/.jive"
cat > "$scratch/refresh.cjs" <<'NODE'
const { existsSync, readFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
async function refresh() {
  const file = process.env.HOME + "/.jive/completion-index.json";
  const daemon = spawn(process.argv[2], [], {stdio: ["ignore","inherit","inherit"]});
  const exited = once(daemon, "exit");
  try {
    for (let i = 0; i < 300 && !existsSync(file) && daemon.exitCode === null; i++) await delay(100);
    if (!existsSync(file)) throw Error("A cold start did not persist the public completion index within 30s");
    const index = JSON.parse(readFileSync(file, "utf8"));
    console.log("The installed daemon fetched", index.packages.length, "packages from core without signing in.");
  } finally {
    daemon.kill("SIGTERM");
    await Promise.race([exited, delay(2000)]);
    if (daemon.exitCode === null && !daemon.signalCode) { daemon.kill("SIGKILL"); await exited; }
  }
}
refresh().catch(error => {console.error(error);process.exitCode=1;});
NODE
run_isolated "$node_path" "$scratch/refresh.cjs" "$daemon"
cat > "$scratch/offline.cjs" <<'NODE'
const assert = require("node:assert/strict");
const { existsSync, readFileSync, rmSync } = require("node:fs");
const { spawn, execFile } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:net");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const home = process.env.HOME + "/.jive";
const index = JSON.parse(readFileSync(home + "/completion-index.json", "utf8"));
console.log("Cached public catalog", Object.fromEntries(["abstraction", "connector", "workflow"].map(kind => [kind, index.packages.filter(pkg=>pkg.kind===kind).length])));
const options = ["-p", '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(deny network-inbound (local ip "*:*"))'];
async function main() {
  const daemon = spawn("/usr/bin/sandbox-exec", [...options, process.argv[3]], {stdio: ["ignore", "inherit", "inherit"]});
  const exited = once(daemon, "exit");
  try {
    for (let i = 0; i < 100 && !existsSync(home + "/jive-daemon.sock") && daemon.exitCode === null; ++i) await delay(100);
    assert(existsSync(home + "/jive-daemon.sock"), "The installed daemon did not create its local socket");
    const probe = async (expected, ...args) => {
      const start = performance.now();
      const {stdout, stderr} = await promisify(execFile)("/usr/bin/sandbox-exec", [...options, process.argv[2], "--compgen", ...args], {timeout: 5000});
      const words = stdout.trimEnd().split("\n").map(line => line.split("\t")[0]);
      console.log("Offline Tab", args.join(" "), words, Math.round(performance.now() - start) + "ms");
      assert.equal(stderr, "");
      if (expected === null) assert.equal(stdout.trim(), "", "Unexpected completion");
      else assert(words.includes(expected), "Missing " + expected);
    };
    await probe("organization", "pkg","create","org");
    await probe("--hosting", "pkg","create","organization","--");
    await probe("managed", "pkg","create","organization","--hosting","");
    await probe(null, "pkg","create","organization","--name","");
    await probe(null, "org","sample","connect","git");
    assert.equal(daemon.exitCode, null);
    daemon.kill("SIGTERM");
    await Promise.race([exited, delay(2000)]);
    if (daemon.exitCode === null && !daemon.signalCode) { daemon.kill("SIGKILL"); await exited; }
    const socket = home + "/jive-daemon.sock";
    rmSync(socket, {force: true});
    console.log("Verified the installed daemon offline. Using a fixture for signed-in membership and the real public index.");
    const server = createServer(stream => {
      let line = "";
      stream.setEncoding("utf8");
      stream.on("data", part => {
        line += part;
        if (!line.includes("\n")) return;
        const {requestId, request} = JSON.parse(line);
        assert.equal(request._tag, "GetCompletions");
        assert(!request.organization || request.organization === "sample");
        stream.write(JSON.stringify({requestId, response: {_tag:"Completions",snapshot: {index, organizations:["sample"],workflows:[]}}}) + "\n");
        line = "";
      });
    });
    server.listen(socket);
    await once(server, "listening");
    try {
    await probe("sample", "org","sa");
    await probe("github", "org","sample","connect","git");
    await probe("jive-app", "org","sample","connect","github","--method","");
    await probe("organization=", "org","sample","connect","github","--method","jive-app","--input","");
    await probe("region=ams3", "org","sample","connect","digitalocean","--input","region=");
    await probe("computeCheck", "org","sample","workflows","compute");
    await probe("requestedBy", "org","sample","workflows","computeCheck","--input","");
    await probe(null, "org","sample","workflows","computeCheck","--input","requestedBy=");
    console.log("Verified the published CLI with network access denied for every Tab request.");
    } finally { server.close(); }
  } finally {
    daemon.kill("SIGTERM");
    await Promise.race([exited, delay(2000)]);
    if (daemon.exitCode === null && !daemon.signalCode) daemon.kill("SIGKILL");
  }
}
main().catch(error => {console.error(error);process.exitCode=1;});
NODE
run_isolated "$node_path" "$scratch/offline.cjs" "$cli" "$daemon"
