#!/usr/bin/env bash
# Make every production host unreachable for the rest of a CI job, and prove it (#2822).
#
#   scripts/ci/deny-production-hosts.sh
#
# A job that holds a TEST_* secret (a key for the staging API) runs this before anything that
# could use the key. It appends `127.0.0.1 <host>` and `::1 <host>` to /etc/hosts for every host
# in PRODUCTION_HOSTS below, so from then on a request to one of them, from the job and from
# every process it spawns (bun, git, git-annex, curl, python), reaches this machine's loopback,
# where nothing listens on 443, and is refused. On 2026-12-04 a CI run aimed at the staging API
# sent the seeded admin key to the production data host, which accepted it; the code path is
# closed in the CLI (the data host now derives from the API host), and this step is the fence
# for the next path nobody has found yet.
#
# The list is a copy of src/lib/production-hosts.ts, kept here because this step runs before the
# dependencies are installed. test/production-hosts-deny.unit.test.ts fails when the two differ,
# and fails any workflow job that holds a TEST_* secret and does not run this step first.
#
# It proves itself on every run, as scripts/ci/loopback-only.sh does, and exits 1 with one
# `::error::deny-production-hosts: <host> ...` line when any proof fails:
#   - each host resolves to loopback only, through `getent ahosts` (libc), Bun's `dns.lookup`
#     and Python's `socket.getaddrinfo`;
#   - an unauthenticated request to each host fails to connect: curl exits 7, `git ls-remote`
#     says the connection was refused (a timeout fails the step), Bun's fetch fails with a refused connection and a Python socket
#     connect raises ConnectionRefusedError (or each answered from a loopback address);
#   - the staging API host still resolves to an address that is not loopback (resolution only,
#     no request), so the step has not broken the job's own target.
# Every proof command runs in an environment built from nothing (`env -i`), so no secret of the
# job is in reach of a command that names a production host.
#
# Needs Linux, passwordless sudo, getent, curl, git, python3 and bun on PATH (the jobs run it
# right after checkout and Setup Bun).

set -euo pipefail

PRODUCTION_HOSTS=(
  api.nemar.org
  data.nemar.org
  zarr.nemar.org
  mcp.nemar.org
  derivatives.nemar.org
  private.nemar.org
  nemar-api.sccn-org.workers.dev
  api.osc.earth
)

# The job's own target: must still resolve to a real address afterwards.
STAGING_API_HOST=nemar-api-dev.sccn-org.workers.dev

fail() {
  echo "::error::deny-production-hosts: $*" >&2
  exit 1
}

for tool in sudo getent curl git python3 bun; do
  command -v "$tool" > /dev/null 2>&1 || fail "\`$tool\` is not installed, so the deny cannot be applied or proven"
done
[ "$(uname -s)" = Linux ] || fail "this step edits /etc/hosts on a Linux runner; this is $(uname -s)"
sudo -n true 2> /dev/null || fail "appending to /etc/hosts needs passwordless sudo, which $(id -un) does not have"

# Apply.
{
  echo "# deny-production-hosts.sh (#2822): production hosts are unreachable in this job"
  for host in "${PRODUCTION_HOSTS[@]}"; do
    printf '127.0.0.1 %s\n::1 %s\n' "$host" "$host"
  done
} | sudo -n tee -a /etc/hosts > /dev/null || fail "could not append to /etc/hosts"

scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/deny-production-hosts.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/home"

# A command with nothing of the job's environment: no TEST_* key, no token, no git config.
bare() {
  (cd "$scratch" && env -i PATH="$PATH" HOME="$scratch/home" LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 "$@")
}

is_loopback() {
  case "$1" in
    127.0.0.1 | ::1) return 0 ;;
    *) return 1 ;;
  esac
}

# Resolution, three resolvers. Each prints "<host> <address> <address>..." per host.
libc_answers=""
for host in "${PRODUCTION_HOSTS[@]}"; do
  addrs="$(bare getent ahosts "$host" | awk '{ print $1 }' | sort -u | paste -sd ' ' -)" || true
  libc_answers+="$host ${addrs}"$'\n'
done
# shellcheck disable=SC2016 # JavaScript, not shell: the template literals are Bun's
bun_answers="$(bare bun -e '
const dns = require("node:dns/promises");
for (const host of process.argv.slice(1)) {
  let addrs = [];
  try {
    addrs = (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch (error) {
    addrs = [`error:${error?.code ?? "unknown"}`];
  }
  console.log([host, ...new Set(addrs)].join(" "));
}' "${PRODUCTION_HOSTS[@]}")" || fail "the Bun resolver probe did not run"
python_answers="$(bare python3 -I -c '
import socket, sys
for host in sys.argv[1:]:
    try:
        addrs = sorted({info[4][0] for info in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)})
    except OSError as error:
        addrs = ["error:%s" % type(error).__name__]
    print(" ".join([host] + addrs))
' "${PRODUCTION_HOSTS[@]}")" || fail "the Python resolver probe did not run"

check_resolution() {
  local resolver="$1" answers="$2" host addrs addr
  for host in "${PRODUCTION_HOSTS[@]}"; do
    addrs="$(awk -v h="$host" '$1 == h { $1 = ""; print substr($0, 2) }' <<< "$answers")"
    [ -n "$addrs" ] || fail "$host has no answer from the $resolver resolver after the deny"
    for addr in $addrs; do
      is_loopback "$addr" || fail "$host still resolves to $addr through the $resolver resolver; the /etc/hosts deny did not take, so this job could reach production"
    done
  done
}
check_resolution libc "$libc_answers"
check_resolution Bun "$bun_answers"
check_resolution Python "$python_answers"

# Connection, four clients. Unauthenticated: none of them carries a header or a credential.
# shellcheck disable=SC2016 # JavaScript, not shell: the template literals are Bun's
bun_connects="$(bare bun -e '
for (const host of process.argv.slice(1)) {
  let outcome;
  try {
    await fetch(`https://${host}/x`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    outcome = "answered";
  } catch (error) {
    outcome = error?.code ?? error?.name ?? "error";
  }
  console.log(`${host} ${outcome}`);
}' "${PRODUCTION_HOSTS[@]}")" || fail "the Bun connection probe did not run"
python_connects="$(bare python3 -I -c '
import socket, sys
for host in sys.argv[1:]:
    try:
        with socket.create_connection((host, 443), timeout=10) as conn:
            outcome = "answered:%s" % conn.getpeername()[0]
    except ConnectionRefusedError:
        outcome = "ConnectionRefusedError"
    except OSError as error:
        outcome = type(error).__name__
    print(host, outcome)
' "${PRODUCTION_HOSTS[@]}")" || fail "the Python connection probe did not run"

for host in "${PRODUCTION_HOSTS[@]}"; do
  curl_rc=0
  remote="$(bare curl -sS -o /dev/null --max-time 10 -w '%{remote_ip}' "https://$host/x" 2> /dev/null)" || curl_rc=$?
  if [ "$curl_rc" -ne 7 ]; then
    is_loopback "$remote" || fail "$host: curl exit $curl_rc from ${remote:-no address}, not a refused connection; this job could reach production"
  fi

  git_out="$(bare git -c credential.helper= -c http.proxy= ls-remote "https://$host/x" 2>&1)" && fail "$host: git ls-remote succeeded; this job could reach production"
  # libcurl prints "Failed to connect" for a timeout too, so only a refusal counts.
  if grep -Eqi 'timed out|Timeout was reached' <<< "$git_out"; then
    fail "$host: git ls-remote timed out instead of being refused; this job could reach production: $(head -1 <<< "$git_out")"
  fi
  # Older libcurl says "Couldn't connect to server", newer "Could not connect to server" (measured).
  git_refusal="$(grep -Eo "Connection refused|Couldn't connect to server|Could not connect to server" <<< "$git_out" | head -1)" || true
  [ -n "$git_refusal" ] ||
    fail "$host: git ls-remote failed for another reason than a refused connection: $(head -1 <<< "$git_out")"

  bun_outcome="$(awk -v h="$host" '$1 == h { print $2 }' <<< "$bun_connects")"
  case "$bun_outcome" in
    ECONNREFUSED | ConnectionRefused) ;;
    *) fail "$host: Bun fetch ended with ${bun_outcome:-nothing}, not a refused connection; this job could reach production" ;;
  esac

  py_outcome="$(awk -v h="$host" '$1 == h { print $2 }' <<< "$python_connects")"
  case "$py_outcome" in
    ConnectionRefusedError | answered:127.0.0.1 | answered:::1) ;;
    *) fail "$host: a Python connection ended with ${py_outcome:-nothing}, not a refused connection; this job could reach production" ;;
  esac

  echo "deny-production-hosts: $host resolves to $(awk -v h="$host" '$1 == h { $1 = ""; print substr($0, 2) }' <<< "$libc_answers") (libc, Bun and Python agree); curl exit $curl_rc, git: $git_refusal, Bun $bun_outcome, Python $py_outcome"
done

# The job's own target is untouched: resolution only, no request.
control="$(bare getent ahosts "$STAGING_API_HOST" | awk '{ print $1 }' | sort -u | paste -sd ' ' -)" || true
[ -n "$control" ] || fail "the staging API host $STAGING_API_HOST does not resolve after the deny, so this job's own target is unreachable"
for addr in $control; do
  is_loopback "$addr" && fail "the staging API host $STAGING_API_HOST resolves to loopback ($addr) after the deny, so this job's own target is unreachable"
done
echo "deny-production-hosts: control $STAGING_API_HOST resolves to $control (not loopback)"
echo "deny-production-hosts: proven: ${#PRODUCTION_HOSTS[@]} production hosts resolve to loopback and refuse connections"
