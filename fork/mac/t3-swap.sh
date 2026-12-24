#!/usr/bin/env bash
# Runs on the Mac. Brings the fork's app up to date the gentlest way that works:
# - a UI change goes into the app's hotfix folder. The window reloads itself; nothing quits.
# - a full build waits for this Mac's running turns, then quits the app, swaps it into
#   /Applications, and reopens it. The official app is a separate app and keeps running.
# Threads on the devbox run through both.
#
# Usage: t3-swap              update now, or say that there is nothing to do
#        t3-swap --now        swap a full build without waiting; running turns on this Mac stop
#        t3-swap --status     what is installed and what is waiting
#        t3-swap --rollback   undo the last t3-swap; the next one applies it again
#        t3-swap --restart    only quit and reopen the app
set -euo pipefail

APP_NAME="T3 Code (Terminal)"
APP_ID=gg.ollie.t3code.terminal
APP=${T3_SWAP_APPLICATIONS:-/Applications}/$APP_NAME.app
HOME_DIR=${T3_FORK_HOME:-$HOME/.local/share/t3-fork}
LOG=$HOME_DIR/swap.log
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
# pgrep takes a regex, so the parentheses and dot are escaped.
MAIN_PROCESS='^/Applications/T3 Code \(Terminal\)\.app/Contents/MacOS/'
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

running() {
  pgrep -f "$MAIN_PROCESS" >/dev/null
}

wait_until_gone() {
  local pattern=$1 seconds=$2
  while pgrep -f "$pattern" >/dev/null && [ "$seconds" -gt 0 ]; do
    sleep 1
    seconds=$((seconds - 1))
  done
  ! pgrep -f "$pattern" >/dev/null
}

version_of() {
  defaults read "$1/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown
}

quit_app() {
  running || return 0
  echo "Quitting $APP_NAME..."
  # By ID: the official app's name differs only in the bundle folder.
  osascript -e "tell application id \"$APP_ID\" to quit" >/dev/null || true
  wait_until_gone "$MAIN_PROCESS" 60 || { echo "$APP_NAME is still open. Nothing changed."; exit 1; }
}

# `open` hands the app this shell's environment, and its server and agents inherit it, such as
# the GH_TOKEN mise sets inside a project. Start it bare, as the Dock does; the app reads PATH
# and the rest it needs from the login shell.
launch() {
  env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" SHELL="${SHELL:-/bin/zsh}" \
    TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" PATH=/usr/bin:/bin:/usr/sbin:/sbin "${T3_SWAP_OPEN:-/usr/bin/open}" "$APP"
}

# Turns that quitting would stop. Devbox turns live in the devbox's own database.
running_turns() {
  local database=$HOME/.t3/userdata/statev2.sqlite
  running && [ -f "$database" ] || { echo 0; return; }
  sqlite3 -readonly "file:$database?mode=ro" \
    "select count(*) from orchestration_v2_projection_provider_turns where status = 'running'"
}

# Builds from before hotfixes existed do not look in the folder.
takes_hotfixes() {
  defaults read "$1/Contents/Info.plist" LSEnvironment 2>/dev/null | grep -q T3CODE_DESKTOP_UI_HOTFIX_DIR
}

# Whether a UI waits for this version that is not already in place.
hotfix_waits() {
  local staged=$HOME_DIR/ui-staged/$1
  [ -f "$staged/client/index.html" ] && ! cmp -s "$staged/commit" "$HOME_DIR/ui/$1/.commit"
}

# The app serves ui/<version> and reloads its window when that folder's index.html changes.
# Moved, not copied: it is large, and the folder must change in one step.
apply_hotfix() {
  local version=$1
  local staged=$HOME_DIR/ui-staged/$version live=$HOME_DIR/ui/$version
  mkdir -p "$HOME_DIR/ui" "$HOME_DIR/ui-previous"
  mv "$staged/commit" "$staged/client/.commit"
  mv "$staged/notes" "$staged/client/.notes"
  rm -rf "$HOME_DIR/ui-previous/$version"
  if [ -d "$live" ]; then mv "$live" "$HOME_DIR/ui-previous/$version"; fi
  mv "$staged/client" "$live"
  rm -rf "$HOME_DIR/ui-staged/$version"
  echo ui >"$HOME_DIR/last"
}

rollback_hotfix() {
  local version=$1
  local staged=$HOME_DIR/ui-staged/$version live=$HOME_DIR/ui/$version
  local previous=$HOME_DIR/ui-previous/$version
  rm -f "$HOME_DIR/last"
  # A newer UI may have arrived since; the next t3-swap then applies that one.
  if [ -d "$staged" ]; then
    rm -rf "$HOME_DIR/ui/$version"
  else
    mkdir -p "$staged"
    mv "$live" "$staged/client"
    mv "$staged/client/.commit" "$staged/commit"
    mv "$staged/client/.notes" "$staged/notes"
  fi
  if [ -d "$previous" ]; then
    mv "$previous" "$live"
    echo "The UI is back to the update before."
  else
    echo "The UI is back to the one $version shipped with."
  fi
}

notes() {
  if [ -s "$1" ]; then sed 's/^/  - /' "$1"; fi
}

# A UI folder goes with its build. One newer than this app is for a full build still to come.
prune_hotfixes() {
  local dir version newest installed
  installed=$(version_of "$APP")
  for dir in "$HOME_DIR"/ui/*/ "$HOME_DIR"/ui-previous/*/ "$HOME_DIR"/ui-staged/*/; do
    [ -d "$dir" ] || continue
    version=$(basename "$dir")
    newest=$(printf '%s\n' "$version" "$installed" | sort -V | tail -n 1)
    [ "$version" = "$newest" ] && continue
    [ "$version" = "$(cat "$HOME_DIR/previous/version" 2>/dev/null)" ] && continue
    rm -rf "$dir"
  done
}

# $1 is the folder the build comes from, staged or previous; the replaced app goes to the other.
swap() {
  local from=$1 to=previous version
  if [ "$from" = previous ]; then to=staged; fi
  local incoming=$HOME_DIR/$from/$APP_NAME.app
  [ -d "$incoming" ] || { echo "Nothing to swap in: $incoming is missing."; exit 1; }
  codesign --verify --deep --strict "$incoming"
  version=$(version_of "$incoming")

  quit_app

  rm -rf "$HOME_DIR/outgoing"
  mkdir -p "$HOME_DIR/outgoing"
  if [ -d "$APP" ]; then
    mv "$APP" "$HOME_DIR/outgoing/$APP_NAME.app"
    version_of "$HOME_DIR/outgoing/$APP_NAME.app" >"$HOME_DIR/outgoing/version"
  fi
  mv "$incoming" "$APP"
  rm -rf "$HOME_DIR/staged" "$HOME_DIR/previous"
  mv "$HOME_DIR/outgoing" "$HOME_DIR/$to"
  xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true
  # Launch Services reads the app's environment (its profile) from Info.plist when it registers it.
  "$LSREGISTER" -f "$APP" || true
  if hotfix_waits "$version" && takes_hotfixes "$APP"; then apply_hotfix "$version"; fi
  echo full >"$HOME_DIR/last"
  echo "installed $version" >"$HOME_DIR/status"
  echo "Installed $version. Kept $(cat "$HOME_DIR/$to/version" 2>/dev/null || echo nothing) in $HOME_DIR/$to."
  prune_hotfixes
  launch
}

restart() {
  quit_app
  launch
  echo "Restarted $(version_of "$APP")."
}

# Quitting the app closes its terminals, and this may be running in one. The part that quits runs
# in its own session with no parent here, so it always gets to reopen the app.
detached() {
  local tail_pid
  rm -f "$LOG.done"
  : >"$LOG"
  perl -MPOSIX -e 'exit if fork; setsid(); exec @ARGV' \
    /bin/bash "$SELF" --detached "$@" >>"$LOG" 2>&1 </dev/null
  tail -n +1 -f "$LOG" 2>/dev/null &
  tail_pid=$!
  while [ ! -f "$LOG.done" ]; do sleep 0.3; done
  sleep 0.5
  kill "$tail_pid" 2>/dev/null || true
  wait "$tail_pid" 2>/dev/null || true
  return "$(cat "$LOG.done")"
}

run_detached() {
  local status=0
  # In the background, not in an `if`: a condition would switch off set -e inside.
  ("$@") &
  wait $! || status=$?
  if [ "$status" -ne 0 ]; then
    osascript -e 'display notification "t3-swap failed. See ~/.local/share/t3-fork/swap.log" with title "T3 Code fork"' >/dev/null 2>&1 || true
    if [ -d "$APP" ] && ! running; then launch || true; fi
  fi
  echo "$status" >"$LOG.done.next"
  mv "$LOG.done.next" "$LOG.done"
}

wait_for_turns() {
  local turns last=""
  while :; do
    turns=$(running_turns) || {
      echo "Could not read this Mac's running turns. Nothing swapped; --now skips the check."
      exit 1
    }
    [ "$turns" = 0 ] && return
    if [ "$turns" != "$last" ]; then
      echo "Running turns on this Mac: $turns. Swapping when they finish. Ctrl-C cancels; t3-swap --now does not wait."
      last=$turns
    fi
    sleep 5
  done
}

update() {
  local now=$1 installed staged turns=0
  installed=$(version_of "$APP")
  staged=$(cat "$HOME_DIR/staged/version" 2>/dev/null || true)
  if [ -n "$staged" ] && [ "$now" = no ]; then turns=$(running_turns) || turns=unknown; fi

  # A swap that can go ahead brings its own UI, so patching the old one first is wasted.
  if { [ -z "$staged" ] || [ "$turns" != 0 ]; } && hotfix_waits "$installed"; then
    if takes_hotfixes "$APP"; then
      apply_hotfix "$installed"
      echo "Updated the UI. The window reloads by itself; threads keep running."
      notes "$HOME_DIR/ui/$installed/.notes"
      if [ -z "$staged" ]; then return 0; fi
    elif [ -z "$staged" ]; then
      echo "A UI update waits, but $installed cannot load one. The next full build can."
      return 0
    fi
  fi
  if [ -z "$staged" ]; then
    echo "Up to date: $installed."
    return 0
  fi
  echo "Full build $staged is ready; $installed is installed."
  if [ "$now" = no ]; then wait_for_turns; fi
  detached swap staged
}

status() {
  local installed staged devbox
  installed=$(version_of "$APP")
  staged=$(cat "$HOME_DIR/staged/version" 2>/dev/null || true)
  echo "Installed: $installed"
  if [ -d "$HOME_DIR/ui/$installed" ]; then
    echo "UI update: $(cut -c1-10 "$HOME_DIR/ui/$installed/.commit")"
    notes "$HOME_DIR/ui/$installed/.notes"
  fi
  if hotfix_waits "$installed"; then
    echo "Waiting: a UI update"
    notes "$HOME_DIR/ui-staged/$installed/notes"
  fi
  if [ -n "$staged" ]; then echo "Waiting: full build $staged"; fi
  echo "Running turns on this Mac: $(running_turns || echo unknown)"
  devbox=$(curl -fsS --max-time 5 https://t3.ollie.gg/.well-known/t3/environment 2>/dev/null |
    sed -n 's/.*"serverVersion":"\([^"]*\)".*/\1/p' || true)
  echo "Devbox: ${devbox:-unreachable}"
}

main() {
  mkdir -p "$HOME_DIR"
  case ${1:-} in
  "") update no ;;
  --now) update yes ;;
  --status) status ;;
  --rollback)
    if [ "$(cat "$HOME_DIR/last" 2>/dev/null)" = ui ]; then
      rollback_hotfix "$(version_of "$APP")"
    else
      detached swap previous
    fi
    ;;
  --restart) detached restart ;;
  --detached)
    shift
    run_detached "$@"
    ;;
  *)
    sed -n '/^# Usage/,/^set /p' "$SELF" | grep '^#' | cut -c3-
    exit 2
    ;;
  esac
}

# On one line, so an edit to this file while it runs cannot run stray lines after main.
main "$@"; exit
