#!/bin/bash
# Run with bash on a macOS GitHub Actions runner after the target has reached npm's latest tag.
set -euo pipefail
umask 077

fail_upgrade() {
  printf 'Jive upgrade check failed. %s\n' "$*" >&2
  exit 1
}

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == macOS && $(uname -s) == Darwin ]] ||
  fail_upgrade 'Use a macOS GitHub Actions runner.'
[[ -d ${RUNNER_TEMP:-} && $RUNNER_TEMP == /* ]] || fail_upgrade 'The runner needs an absolute temporary directory.'
[[ $# -le 1 ]] || fail_upgrade 'Pass only the expected latest version.'
expected=${1:-0.37.0}
[[ $expected =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $expected != 0.36.1 ]] || fail_upgrade 'Pass a release version other than the starting version.'
bun_path=$(type -P bun) || fail_upgrade 'Install Bun before this step.'
node_path=$(type -P node) || fail_upgrade 'Install Node.js for the first-run package launcher.'
[[ -x /usr/bin/sandbox-exec ]] || fail_upgrade 'The runner needs sandbox-exec to enforce offline CLI checks.'

scratch=$(mktemp -d "$RUNNER_TEMP/jive-upgrade.XXXXXXXX")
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

printf 'Checking @jive-sh/jive from 0.36.1 to %s on macOS with an isolated Bun home and no credentials.\n' "$expected"
run_isolated bun add --global --no-cache @jive-sh/jive@0.36.1
check_install 0.36.1
[[ -x "$install/bin/jive-ssh" ]] || fail_upgrade "The starting install has no jive-ssh to remove."
run_isolated "$cli" upgrade
check_install "$expected"

check_menu() {
  local names=$1 title=jive
  shift
  if [[ $# -gt 0 ]]; then title="jive $*"; fi
  offline_cli "$@" --help >menu.out
  cat menu.out
  awk -v title="$title" -v names="$names" '
    NR == 1 { if ($0 != "Usage: " title " <command>") exit 1; next }
    NR == 2 { if ($0 != "") exit 1; next }
    NR == 3 { if ($0 != "Commands:") exit 1; next }
    flags { next }
    blank { if ($0 != "Flags:") exit 1; flags=1; next }
    /^$/ { blank=1; next }
    {
      if (length($0) > 64 || $0 !~ /^  [^ ]+  +[^ ]/) exit 1
      seen = (seen ? seen " " : "") $1
      sub(/^  /, "")
      sub(/  +/, "\t")
      print
    }
    END { if (!flags || seen != names) exit 1 }
  ' menu.out >expected-completions || fail_upgrade "Check the order, summaries and 64-column limit for $title. Expected $names."
  offline_cli --compgen "$@" "" >completions
  diff -u expected-completions completions || fail_upgrade "Tab completion differs from $title --help."
}

check_menu 'daemons init org pkg upgrade user'
grep -Fq 'List Jive-based daemons registered on this machine' menu.out || fail_upgrade 'Check the daemon summary.'
grep -Fq 'Initialize a Jive repo here (Git and submodules)' menu.out || fail_upgrade 'Check the initialization summary.'
grep -Fq 'Manage your organizations' menu.out || fail_upgrade 'Check the organization summary.'
offline_cli -h >short.out
diff -u menu.out short.out
offline_cli >bare.out
diff -u menu.out bare.out
check_menu 'create load on unload' pkg
grep -Fq 'Create a package from an abstraction' menu.out || fail_upgrade 'Check the package creation summary.'
grep -Fq 'Load a package or repository into this workspace' menu.out || fail_upgrade 'Check the package loading summary.'
check_menu 'login logout whoami' user
# Supplying a literal organization skips account-specific discovery.
check_menu 'connect connectors disconnect on ssh' org acme
offline_cli pkg create --help >create.out
grep -Fq 'jive pkg create [<kind>] [--repository <owner>/<name>]' create.out || fail_upgrade 'Check the grouped package creation example.'
offline_cli user login --help >login.out
grep -Fq -- '--cicd' login.out || fail_upgrade 'The CI login flag is missing from grouped login help.'

status=0
offline_cli provision convex-deployment example >rejected.out 2>rejected.err || status=$?
[[ $status == 2 && ! -s rejected.out && $(head -n 1 rejected.err) == "Unknown command 'provision' for 'jive'." ]] ||
  { cat rejected.err >&2; fail_upgrade "Expected provision to be rejected as an unknown command with exit 2. Got $status."; }
[[ ! -d "$home/.jive/daemons" && ! -d "$home/Library/LaunchAgents" ]] || fail_upgrade 'The CI install created daemon registration directories.'
printf 'Verified upgrade to %s, grouped help, Tab completion and rejection of provision.\n' "$expected"

[[ ! -x "$install/bin/jive-ssh" && ! -e "$base/commands/jive-ssh" && ! -e "$base/bin/jive-ssh" ]] ||
  fail_upgrade "The old transport is still executable after the upgrade."
[[ -x "$install/bin/jive-ssh-sign" ]] || fail_upgrade "The signing helper is missing."
offline_cli org acme ssh --help >ssh-help.out
cat ssh-help.out
grep -Fq 'jive org acme ssh user@host' ssh-help.out || fail_upgrade "The new SSH command is missing from help."
# Emulate an old shell. The installed command must only use the explicit organization.
offline_ssh() {
  run_isolated /usr/bin/env JIVE_SSH_ORGANIZATION=stale /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' "$@"
}
offline_ssh "$cli" org acme ssh -G -F /dev/null example.invalid >config.out
grep -Fiqx "identityfile $home/.jive/ssh/orgs/acme.pub" config.out || { grep -i identity config.out; fail_upgrade "SSH chose the wrong public key."; }
grep -Fiqx "identityagent $home/.jive/signing-agent.sock" config.out || fail_upgrade "SSH chose the wrong agent."
grep -Eiq '^identitiesonly (yes|true)$' config.out || fail_upgrade "SSH did not restrict the agent identities."
refuses_identity_flag() {
  local flag="$1" result=0
  shift
  offline_ssh "$cli" org acme ssh "$@" >ssh.out 2>ssh.err || result=$?
  [[ "$result" == 255 && ! -s ssh.out && $(cat ssh.err) == "jive org acme ssh: Remove $flag. Jive selects the SSH identity for your organization" ]] ||
    { cat ssh.err >&2; fail_upgrade "Expected the installed jive to refuse $flag before contacting the daemon. Got $result."; }
  cat ssh.err
}
refuses_identity_flag '-i' -i "$home/key.pub" host
refuses_identity_flag '-o IdentityFile' -oIdentityFile=none host
refuses_identity_flag '-o IdentityAgent' host -o 'identityAGENT none'
refuses_identity_flag '-o IdentitiesOnly' -G -oIdentitiesOnly=yes host
refuses_key() {
  local result=0
  offline_ssh "$install/bin/jive-ssh-sign" -Y sign -n git "$@" >sign.out 2>sign.err || result=$?
  [[ "$result" == 255 && ! -s sign.out && $(cat sign.err) == "jive-ssh-sign: Use one -f with the public key at ~/.jive/ssh/orgs/<organization>.pub" ]] ||
    { cat sign.err >&2; fail_upgrade "The installed signing helper did not reject an absent, repeated or unmanaged key. Got $result."; }
}
refuses_key
refuses_key -f "$home/.jive/ssh/account.pub"
refuses_key -f "$home/.jive/ssh/orgs/acme.pub" -f "$home/.jive/ssh/orgs/studio.pub"
printf 'Verified removal of jive-ssh, org SSH configuration, all four identity refusals and mandatory signing key in the installed commands.\n'
