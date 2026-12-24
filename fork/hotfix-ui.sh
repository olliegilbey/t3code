#!/usr/bin/env bash
# Builds the web UI on its own when a merged PR changed nothing else, so it reaches a running
# build without a restart. A systemd timer runs this every five minutes; see fork/README.md.
#
# It compares origin/terminal-mode with the newest fork-build tag. Commits are taken in order up to
# the first that needs a full build: a later UI commit may rely on it. The result goes to:
# - this box: into the runtime's client folder, which the server reads on every request
# - the Mac: into ui-staged/<version>, where t3-swap picks it up
#
# Usage: fork/hotfix-ui.sh [--retry]     (--retry builds again after a failure)
#        fork/hotfix-ui.sh --status
#        fork/hotfix-ui.sh --rollback    (this box back to the UI its build shipped with)
#        fork/hotfix-ui.sh --install     (the timer; rebuild.sh does this on every run)
set -euo pipefail

BRANCH=terminal-mode
MAC=${T3_FORK_MAC:-olliegilbey@100.92.4.70}
MAC_HOME=.local/share/t3-fork
MAC_PLIST="/Applications/T3 Code (Terminal).app/Contents/Info.plist"
UNIT=t3-fork-ui
FORK_DIR=$(dirname "$(realpath "$0")")
T3_HOME=${T3_HOME:-$HOME/.t3}
FORK_HOME=${T3_FORK_HOME:-$HOME/.local/share/t3-fork}
CLONE=$FORK_HOME/build/ui
OUT=$FORK_HOME/ui

say() { printf '[ui %s] %s\n' "$(date -u +%FT%TZ)" "$*"; }

on_mac() { ssh -o BatchMode=yes -o ConnectTimeout=8 "$MAC" "$@"; }

notify_mac() {
  on_mac "osascript -e 'display notification \"$1\" with title \"T3 Code fork\"'" >/dev/null 2>&1 || true
}

# ui: only the web UI bundle holds it. none: no build holds it. full: anything else.
kind() {
  case $1 in
  *.test.ts | *.test.tsx | *.md | docs/* | fork/* | evals/* | .github/* | .agents/*) echo none ;;
  apps/mobile/* | apps/mobile-nitro/* | apps/marketing/*) echo none ;;
  apps/web/src/* | apps/web/public/* | apps/web/index.html) echo ui ;;
  *) echo full ;;
  esac
}

# Sets TARGET to the newest commit a UI build can hold, and BLOCKED to the files of the first
# commit that needs a full build.
plan() {
  local base=$1 head=$2 commit file ui full
  TARGET="" BLOCKED=""
  for commit in $(git rev-list --reverse --first-parent "$base..$head"); do
    ui="" full=""
    while IFS= read -r file; do
      case $(kind "$file") in
      ui) ui=1 ;;
      full) full="$full $file" ;;
      esac
    done < <(git diff --name-only --no-renames "$commit^" "$commit")
    if [ -n "$full" ]; then
      BLOCKED="$(git log -1 --format='%h %s' "$commit"):$full"
      return
    fi
    if [ -n "$ui" ]; then TARGET=$commit; fi
  done
}

fetch() {
  local source objects
  if [ ! -d "$CLONE/.git" ]; then
    source=$(git -C "$FORK_DIR" remote get-url origin)
    objects=$(git -C "$FORK_DIR" rev-parse --path-format=absolute --git-common-dir)
    git clone --quiet --no-checkout --reference "$objects" --dissociate "$source" "$CLONE"
  fi
  cd "$CLONE"
  git fetch --quiet --force --prune origin \
    "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" '+refs/tags/fork-build/*:refs/tags/fork-build/*'
}

newest_build() { git tag --list 'fork-build/*' | sort -V | tail -n 1; }

build() {
  local version=$1 base=$2 commit=$3
  git checkout --quiet --force --detach "$commit"
  git clean -fdxq -e node_modules
  # As in build-server.sh: without these public IDs the UI ships with T3 Connect off.
  cp .env.example .env
  local node_version
  node_version=$(node -p 'require("./package.json").engines.node')
  vp env install "node@$node_version" >/dev/null
  PATH="$HOME/.local/share/vite-plus/js_runtime/node/$node_version/bin:$PATH"
  vp i --frozen-lockfile

  # A cold cache can crash the browser tests once, as in rebuild.sh. One step at a time: this runs
  # while the box is in use.
  vp run check:changed --concurrency 1 "$base" || vp run check:changed --concurrency 1 "$base"

  # The version the UI reports must match the server it talks to.
  (cd apps/web && APP_VERSION=$version vp build)
  node scripts/apply-web-brand-assets.ts nightly apps/web/dist
  grep -rqF --include='*.js' "$version" apps/web/dist/assets

  rm -rf "$OUT/$version.next"
  mkdir -p "$OUT/$version.next"
  rsync -a --exclude='*.map' apps/web/dist/ "$OUT/$version.next/client/"
  git log --reverse --format='%s' "$base..$commit" -- apps/web/src apps/web/public apps/web/index.html |
    sed 's/^fixup! //' \
    >"$OUT/$version.next/notes"
  echo "$commit" >"$OUT/$version.next/commit"
  rm -rf "${OUT:?}/$version"
  mv "$OUT/$version.next" "$OUT/$version"
}

# Copies a UI into a live client folder. rsync renames each file into place and index.html goes
# last, so a page load gets one whole UI. Nothing is deleted: open tabs still load the old chunks.
put_client() {
  rsync -a --checksum --exclude=/index.html "$1/" "$2/"
  rsync -a --checksum "$1/index.html" "$2/index.html"
}

apply_here() {
  local version=$1
  local client=$T3_HOME/runtime/versions/$version/client shipped=$FORK_HOME/ui-shipped/$version
  [ -f "$client/index.html" ] || return 0
  [ "$(cat "$OUT/$version/commit")" != "$(cat "$OUT/rolled-back" 2>/dev/null)" ] || return 0
  cmp -s "$OUT/$version/client/index.html" "$client/index.html" && return 0
  if [ ! -d "$shipped" ]; then
    mkdir -p "$(dirname "$shipped")"
    rm -rf "$shipped.next"
    # Links cost no space, and put_client replaces files instead of writing into them.
    cp -al "$client" "$shipped.next"
    mv "$shipped.next" "$shipped"
  fi
  put_client "$OUT/$version/client" "$client"
  say "$version on this box has the new UI. Reload the browser tab."
}

send_to_mac() {
  local version=$1 commit
  commit=$(cat "$OUT/$version/commit")
  [ "$(cat "$OUT/$version/sent" 2>/dev/null)" = "$commit" ] && return 0
  # Asleep or away: the next run tries again.
  on_mac "mkdir -p $MAC_HOME/ui-staged/.$version" 2>/dev/null || return 0
  rsync -a --delete --exclude=/sent -e 'ssh -o BatchMode=yes -o ConnectTimeout=8' \
    "$OUT/$version/" "$MAC:$MAC_HOME/ui-staged/.$version/" || return 0
  on_mac "cd $MAC_HOME/ui-staged && rm -rf $version && mv .$version $version" || return 0
  echo "$commit" >"$OUT/$version/sent"
  # Only when the app on the Mac is this build and can load it. Otherwise a full swap brings it.
  if on_mac "defaults read '$MAC_PLIST' CFBundleShortVersionString; defaults read '$MAC_PLIST' LSEnvironment" 2>/dev/null |
    grep -c -e "^$version\$" -e T3CODE_DESKTOP_UI_HOTFIX_DIR | grep -qx 2; then
    notify_mac "A UI update is ready. Run t3-swap; nothing restarts."
  fi
  say "$version: the UI is staged on the Mac."
}

prune() {
  local dir
  for dir in "$OUT"/*/ "$FORK_HOME"/ui-shipped/*/; do
    [ -d "$dir" ] || continue
    grep -qxF "$(basename "$dir")" "$FORK_HOME/runtimes" || rm -rf "$dir"
  done
}

update() {
  local tag version status=0 log
  fetch
  tag=$(newest_build)
  [ -n "$tag" ] || { say "No fork-build tag yet."; return; }
  version=${tag#fork-build/}
  if ! git merge-base --is-ancestor "$tag" "origin/$BRANCH"; then
    say "origin/$BRANCH was rebased past $version; the next full build covers it."
    return
  fi
  plan "$tag" "origin/$BRANCH"
  mkdir -p "$OUT"
  printf '%s\n' "$BLOCKED" >"$OUT/blocked"
  prune
  [ -n "$TARGET" ] || return 0

  if [ "$(cat "$OUT/$version/commit" 2>/dev/null)" != "$TARGET" ]; then
    if [ "${1:-}" != --retry ] && [ "$(cat "$OUT/failed" 2>/dev/null)" = "$TARGET" ]; then return 0; fi
    log=$FORK_HOME/logs/ui-$(date -u +%Y%m%d-%H%M).log
    say "Building the UI of $(git log -1 --format='%h %s' "$TARGET") for $version. Log: $log"
    # In the background, not in an `if`: a condition would switch off set -e inside build.
    (build "$version" "$tag" "$TARGET") >"$log" 2>&1 &
    wait $! || status=$?
    if [ "$status" -ne 0 ]; then
      echo "$TARGET" >"$OUT/failed"
      say "Failed. Log: $log"
      notify_mac "A UI update failed its checks. See fork/hotfix-ui.sh --status on the devbox."
      return 1
    fi
    rm -f "$OUT/failed"
  fi
  apply_here "$version"
  send_to_mac "$version"
}

rollback() {
  local version client shipped
  version=$(sort -V "$FORK_HOME/runtimes" | tail -n 1)
  client=$T3_HOME/runtime/versions/$version/client
  shipped=$FORK_HOME/ui-shipped/$version
  [ -d "$shipped" ] || { say "$version has the UI it shipped with."; return; }
  cp "$OUT/$version/commit" "$OUT/rolled-back"
  put_client "$shipped" "$client"
  say "$version has the UI it shipped with again. The next UI change applies as usual."
}

status() {
  local dir version
  [ -s "$OUT/blocked" ] && [ -n "$(cat "$OUT/blocked")" ] &&
    echo "Waiting for a full build: $(cut -c1-300 "$OUT/blocked")"
  [ -f "$OUT/failed" ] &&
    echo "Failed: $(git -C "$CLONE" log -1 --format='%h %s' "$(cat "$OUT/failed")"). Logs: $FORK_HOME/logs/ui-*.log"
  for dir in "$OUT"/*/; do
    [ -f "$dir/commit" ] || continue
    version=$(basename "$dir")
    echo "$version: UI $(cut -c1-10 "$dir/commit"), $([ -f "$dir/sent" ] && echo "on the Mac" || echo "not on the Mac yet")"
    if cmp -s "$dir/client/index.html" "$T3_HOME/runtime/versions/$version/client/index.html"; then
      echo "  live on this box"
    fi
    sed 's/^/  - /' "$dir/notes"
  done
  systemctl --user list-timers --no-pager "$UNIT.timer" 2>/dev/null | sed -n 2p
}

install_timer() {
  local units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
  mkdir -p "$units" "$FORK_HOME/logs"
  cat >"$units/$UNIT.service" <<UNIT_FILE
[Unit]
Description=Build the T3 Code fork's web UI when a merged PR changed nothing else

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash $FORK_DIR/hotfix-ui.sh
StandardOutput=append:$FORK_HOME/logs/ui.log
StandardError=append:$FORK_HOME/logs/ui.log
Nice=15
IOSchedulingClass=idle
UNIT_FILE
  cat >"$units/$UNIT.timer" <<UNIT_FILE
[Unit]
Description=Look for merged UI changes in the T3 Code fork

[Timer]
OnActiveSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
UNIT_FILE
  systemctl --user daemon-reload
  systemctl --user enable --quiet --now "$UNIT.timer"
}

main() {
  export PATH="$HOME/.local/share/vite-plus/bin:$HOME/.cargo/bin:$HOME/.local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"
  # As in rebuild.sh: a server's variables would point the web tests at the live server.
  local name
  for name in $(compgen -e | grep '^T3CODE_' || true); do unset "$name"; done
  case ${1:-} in
  --install) install_timer ;;
  --status) status ;;
  --rollback) rollback ;;
  "" | --retry)
    mkdir -p "$FORK_HOME/logs" "$FORK_HOME/build"
    # rebuild.sh holds this lock too: its build replaces whatever this one would patch.
    if [ -z "${T3_FORK_LOCKED:-}" ]; then
      T3_FORK_LOCKED=1 exec flock -n -E 0 -o \
        "$FORK_HOME/build.lock" bash "$FORK_DIR/hotfix-ui.sh" "$@"
    fi
    update "$@"
    ;;
  *)
    sed -n '/^# Usage/,/^set /p' "$FORK_DIR/hotfix-ui.sh" | grep '^#' | cut -c3-
    return 2
    ;;
  esac
}

# On one line, so an edit to this file while it runs cannot run stray lines after main.
main "$@"; exit
