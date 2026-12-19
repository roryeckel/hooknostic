#!/usr/bin/env bash
# The Linux half of stop-transcript-probe.mjs (README, "Stop transcript", "On
# Linux"): the same probe, in a disposable Debian container, as the image's
# unprivileged user, in the drift job's two phases. The checkout is mounted
# read-only at /workspace; everything written goes to the volume at /st, on the
# container's own filesystem, so no Linux build or node_modules lands in the
# checkout and no session runs on a bind mount.
#
#   IMAGE=node:<.github/node/playback/.node-version>-bookworm
#   COMMON="--rm --init --user node --cap-drop ALL --security-opt no-new-privileges
#     --mount type=bind,src=<checkout>,dst=/workspace,readonly
#     --mount type=volume,src=hkn-stop-transcript,dst=/st"
#
#   # once: the volume, owned by the image's user
#   docker run --rm --user root --mount type=volume,src=hkn-stop-transcript,dst=/st $IMAGE chown node:node /st
#   # phase 1, with network: copy the checkout, install its dependencies and each build
#   docker run --network bridge $COMMON $IMAGE bash /workspace/.capture/copilot/stop-transcript-linux.sh prepare <version>...
#   # phase 2, without: one build's sessions
#   docker run --network none --dns-option timeout:0 --dns-option attempts:1 \
#     -e HKN_NO_NETWORK_UID=1000 -e HOOKNOSTIC_PLAYBACK_NETWORK=none \
#     $COMMON $IMAGE bash /workspace/.capture/copilot/stop-transcript-linux.sh run <version> [step...]
#   # the real-model half, with the network on and the provider's variables passed by name
#   docker run --network bridge -e COPILOT_PROVIDER_BASE_URL -e COPILOT_PROVIDER_API_KEY -e ... \
#     $COMMON $IMAGE bash /workspace/.capture/copilot/stop-transcript-linux.sh provider <version> [case...]
#   # the kept records and the steps' logs, out to a folder of the host's
#   docker run --network none $COMMON --mount type=bind,src=<folder>,dst=/out $IMAGE \
#     bash /workspace/.capture/copilot/stop-transcript-linux.sh export
#
# prepare  the positive network control (scripts/assert-no-network.mjs
#          --online); /workspace copied to /st/repo without node_modules, .git,
#          dist or captured records; `pnpm install --frozen-lockfile` there, for
#          the tui cases' node-pty (its failure is reported, and only the tui
#          step then fails); each build with `npm install --prefix
#          /st/builds/<version> --ignore-scripts`, as the drift job installs it.
# run      scripts/assert-no-network.mjs --offline first, which must pass (it
#          wants the two variables above, as the drift job sets them);
#          then the steps, all of them by default, each a run of the probe:
#            baseline  --latency 1500 --repeat 5 baseline
#            delayed   --latency 1500 --hook-delay 400 --repeat 3 baseline
#            instant   --latency 0 --repeat 3 baseline
#            cases     --latency 1500 boundary empty block subagents fail wire pascal
#            tui       --latency 1500 --repeat 2 tui
#          Each step's output goes to /st/logs/<version>-<step>.log, with the
#          container's load average before and after it. The probe keeps its
#          records in /st/repo/.capture/copilot/captured/stop-transcript/. The
#          sessions run in /st/runs/<version>, a folder of this build's own.
#          After each step the runtime Copilot unpacks into every session's
#          own cache folder (about 400 MB a session) is removed there, and
#          only there: builds run side by side, and a session whose runtime
#          another build's run removed fails to start. Logs and session state
#          stay. A step the probe ends with exit 5 (a failed account or offline
#          check) ends the run.
# export   /st/repo/.capture/copilot/captured/stop-transcript (and the
#          provider mode's stop-transcript-provider) and /st/logs, copied to
#          /out.
# provider <version> [case...]
#          stop-transcript-provider-probe.mjs, the real-model half, for one
#          build. The provider is the caller's: its COPILOT_PROVIDER_* set comes
#          in with `docker run -e NAME`, each name without a value, so the
#          values are the docker client's own environment's and no command line
#          holds one. The container needs a route to the provider, so this mode
#          runs with the network on (--network bridge) and makes no
#          assert-no-network check; Copilot still starts offline
#          (COPILOT_OFFLINE=true, set by the probe) and its process logs are
#          still checked. It first copies the checkout's .capture/copilot/*.mjs
#          and scripts/*.mjs over the volume's copy, so the probe is the
#          checkout's as it stands; nothing else of the volume's copy changes.
set -u
# An enclosing agent session's markers (scripts/environment-names.mjs,
# SESSION_MARKERS) reach nothing this script starts.
unset AI_AGENT TRACEPARENT

REPO=/st/repo
PROBE="$REPO/.capture/copilot/stop-transcript-probe.mjs"
mode="${1:-}"
[ "$#" -gt 0 ] && shift

case "$mode" in
  prepare)
    [ "$#" -gt 0 ] || { echo "prepare needs at least one version" >&2; exit 2; }
    node /workspace/scripts/assert-no-network.mjs --online || exit 1
    rm -rf "$REPO"
    mkdir -p "$REPO" /st/builds /st/runs /st/logs
    tar -C /workspace --exclude=node_modules --exclude=./.git --exclude='captured*' --exclude=dist -cf - . | tar -C "$REPO" -xf - || exit 1
    echo "copied /workspace to $REPO at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if (cd "$REPO" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile) > /st/logs/pnpm-install.log 2>&1; then
      echo "dependencies installed (node-pty for the tui cases)"
    else
      echo "pnpm install FAILED: the tui step cannot run; see /st/logs/pnpm-install.log"
      tail -n 15 /st/logs/pnpm-install.log
    fi
    for version in "$@"; do
      prefix="/st/builds/$version"
      mkdir -p "$prefix"
      npm install --prefix "$prefix" --ignore-scripts --no-fund --no-audit "@github/copilot@$version" \
        || npm install --prefix "$prefix" --ignore-scripts --no-fund --no-audit "@github/copilot@$version" \
        || { echo "install of $version FAILED" >&2; exit 1; }
      echo "installed $version: $(ls "$prefix/node_modules/@github")"
    done
    ;;
  run)
    version="${1:-}"
    [ -n "$version" ] || { echo "run needs a version" >&2; exit 2; }
    shift
    [ "$#" -gt 0 ] || set -- baseline delayed instant cases tui
    node "$REPO/scripts/assert-no-network.mjs" --offline --dns-timeout 0 || exit 1
    export COPILOT_BINARY="/st/builds/$version/node_modules/@github/copilot-linux-$(node -p process.arch)/copilot"
    for step in "$@"; do
      case "$step" in
        baseline) set_args="--latency 1500 --repeat 5 baseline" ;;
        delayed) set_args="--latency 1500 --hook-delay 400 --repeat 3 baseline" ;;
        instant) set_args="--latency 0 --repeat 3 baseline" ;;
        cases) set_args="--latency 1500 boundary empty block subagents fail wire pascal" ;;
        tui) set_args="--latency 1500 --repeat 2 tui" ;;
        *) echo "unknown step $step" >&2; exit 2 ;;
      esac
      log="/st/logs/$version-$step.log"
      {
        echo "== $version $step: $set_args"
        echo "started $(date -u +%Y-%m-%dT%H:%M:%SZ) loadavg $(cat /proc/loadavg) cpus $(nproc)"
      } >> "$log"
      # shellcheck disable=SC2086 # the step's arguments are words
      node "$PROBE" --prefix "/st/builds/$version" --scratch "/st/runs/$version" $set_args >> "$log" 2>&1
      code=$?
      echo "ended $(date -u +%Y-%m-%dT%H:%M:%SZ) loadavg $(cat /proc/loadavg) exit=$code" >> "$log"
      echo "[$version $step] exit=$code"
      # The unpacked runtime only, a copy of the install in each session's
      # own cache folder, and this build's sessions only.
      find "/st/runs/$version" -type d -name pkg -path '*/copilot/pkg' -prune -exec rm -rf {} + 2> /dev/null
      if [ "$code" = 5 ]; then exit 5; fi
    done
    exit 0
    ;;
  export)
    mkdir -p /out/captured /out/logs
    cp -r "$REPO/.capture/copilot/captured/stop-transcript/." /out/captured/ || exit 1
    cp -r /st/logs/. /out/logs/ || exit 1
    echo "exported $(find /out/captured -name summary.json | wc -l) runs"
    if [ -d "$REPO/.capture/copilot/captured/stop-transcript-provider" ]; then
      mkdir -p /out/captured-provider
      cp -r "$REPO/.capture/copilot/captured/stop-transcript-provider/." /out/captured-provider/ || exit 1
      echo "exported $(find /out/captured-provider -name summary.json | wc -l) provider runs"
    fi
    ;;
  provider)
    version="${1:-}"
    [ -n "$version" ] || { echo "provider needs a version" >&2; exit 2; }
    shift
    # The names only: the values stay in the environment.
    names="$(env | sed -n 's/^\(COPILOT_PROVIDER_[A-Z_]*\)=.*/\1/p' | paste -sd, -)"
    [ -n "$names" ] || { echo "provider needs the COPILOT_PROVIDER_* set in the environment (docker run -e NAME)" >&2; exit 2; }
    [ -d "$REPO" ] || { echo "no checkout copy at $REPO: run prepare first" >&2; exit 2; }
    cp /workspace/.capture/copilot/*.mjs "$REPO/.capture/copilot/" || exit 1
    cp /workspace/scripts/*.mjs "$REPO/scripts/" || exit 1
    mkdir -p /st/logs
    export COPILOT_BINARY="/st/builds/$version/node_modules/@github/copilot-linux-$(node -p process.arch)/copilot"
    log="/st/logs/$version-provider.log"
    {
      echo "== $version provider: $*"
      echo "started $(date -u +%Y-%m-%dT%H:%M:%SZ) loadavg $(cat /proc/loadavg) cpus $(nproc)"
    } >> "$log"
    node "$REPO/.capture/copilot/stop-transcript-provider-probe.mjs" --prefix "/st/builds/$version" --scratch "/st/provider-runs/$version" --pass "$names" "$@" >> "$log" 2>&1
    code=$?
    echo "ended $(date -u +%Y-%m-%dT%H:%M:%SZ) loadavg $(cat /proc/loadavg) exit=$code" >> "$log"
    echo "[$version provider] exit=$code"
    exit "$code"
    ;;
  *)
    echo "usage: stop-transcript-linux.sh prepare <version>... | run <version> [step...] | provider <version> [case...] | export" >&2
    exit 2
    ;;
esac
