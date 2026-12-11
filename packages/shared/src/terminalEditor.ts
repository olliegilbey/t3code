import type { TerminalMultiplexer } from "@t3tools/contracts/editor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { stripAppImageRuntimeEnv } from "./appImageRuntimeEnv.ts";
import * as HostProcess from "./HostProcess.ts";
import { resolveCommandPath } from "./shell.ts";

export interface TerminalWindowLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

interface TerminalWindowInput {
  /** Names the window, so a later open finds it again where the terminal can be scripted. */
  readonly key: string;
  readonly workingDirectory?: string | undefined;
  readonly command: readonly [string, ...string[]];
  /** Runs instead of a new window when the keyed window exists; a failure opens a new one. */
  readonly send?: readonly [string, ...string[]] | undefined;
}

export interface ResolvedTerminal {
  readonly id: "ghostty";
  /** Builds the spawn for a new window running `command`; scriptable Ghostty reuses the keyed one. */
  readonly window: (input: TerminalWindowInput) => TerminalWindowLaunch;
}

export function isSupportedGhosttyVersion(versionOutput: string): boolean {
  const match = /(\d+)\.(\d+)\.\d+/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 1 || (major === 1 && Number(match[2]) >= 2);
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const shellJoin = (argv: ReadonlyArray<string>) => argv.map(shellQuote).join(" ");

// Run as `osascript -l JavaScript -e "$T3_GHOSTTY_JS" <mode> <key> [<command line>]` (Ghostty
// 1.3+). It targets the oldest Ghostty by pid: by name it would reach the newest running copy.
const GHOSTTY_JS = `ObjC.import("AppKit");
function run(argv) {
  const [mode, key, command] = argv;
  const running = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.mitchellh.ghostty"))
    .map((a) => ({ pid: a.processIdentifier, at: a.launchDate.timeIntervalSince1970 }))
    .sort((a, b) => a.at - b.at);
  if (running.length === 0) return "not-running";
  const app = Application(running[0].pid);
  if (mode === "create") {
    const cfg = app.newSurfaceConfiguration();
    cfg.command = command;
    const t = app.newWindow({ withConfiguration: cfg }).selectedTab.focusedTerminal;
    t.nameOverride = key;
    return "created";
  }
  const found = app.terminals.whose({ nameOverride: key })();
  if (found.length === 0) return "missing";
  if (mode === "focus") app.focus(found[0]);
  return "found";
}`;

// Ghostty keeps a scripted window open after its command exits, so the window closes itself.
const SELF_CLOSE_WRAPPER = `"$@"; s=$?
g=$PPID; n=0
while [ "$n" -lt 4 ]; do case $(ps -o comm= -p "$g") in */ghostty) break;; esac; g=$(ps -o ppid= -p "$g" | tr -d " "); n=$((n+1)); done
/usr/bin/osascript -l JavaScript -e 'function run(a){const g=Application(Number(a[0]));g.terminals.whose({tty:a[1]})().forEach(t=>g.close(t))}' "$g" "$(tty)" >/dev/null 2>&1
exit "$s"`;

// Arguments: the window key, then the launch to fall back on when Ghostty cannot be scripted.
const MAC_OPEN_SCRIPT = `key=$1; shift
js() { /usr/bin/osascript -l JavaScript -e "$T3_GHOSTTY_JS" "$@" 2>/dev/null; }
case $(js find "$key") in
  found)
    if [ -z "$T3_SEND" ] || /bin/sh -c "$T3_SEND" </dev/null >/dev/null 2>&1; then js focus "$key" >/dev/null; exit 0; fi ;;
  missing) ;;
  *) exec "$@" ;;
esac
[ "$(js create "$key" "$T3_WINDOW")" = created ] || exec "$@"`;

export function ghosttyWindowLaunch(
  input: TerminalWindowInput & {
    readonly platform: "darwin" | "linux";
    /** Linux: the ghostty binary. macOS: the Ghostty.app bundle path. */
    readonly ghostty: string;
  },
): TerminalWindowLaunch {
  const args = [
    ...(input.workingDirectory === undefined
      ? []
      : [`--working-directory=${input.workingDirectory}`]),
    "-e",
    ...input.command,
  ];
  if (input.platform === "linux") return { command: input.ghostty, args };
  const [command, ...envArgs] = withEnv(
    {
      T3_GHOSTTY_JS: GHOSTTY_JS,
      T3_WINDOW: shellJoin(["/bin/sh", "-c", SELF_CLOSE_WRAPPER, "sh", ...input.command]),
      T3_SEND: input.send === undefined ? undefined : shellJoin(input.send),
    },
    [
      "/bin/sh",
      "-c",
      MAC_OPEN_SCRIPT,
      "sh",
      input.key,
      "open",
      "-na",
      input.ghostty,
      "--args",
      "--window-save-state=never",
      ...args,
    ],
  );
  return { command, args: envArgs };
}

const fnv1a32 = (value: string) => {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(value)) {
    hash = Math.imul(hash ^ byte, 0x01000193);
  }
  return hash >>> 0;
};

export function terminalSessionName(absolutePath: string): string {
  const path = absolutePath.replace(/\/+$/, "");
  const base =
    (path.split("/").at(-1) ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .slice(0, 20) || "dir";
  const hash = (fnv1a32(path) & 0xffffff).toString(16).padStart(6, "0");
  return `t3-${base}-${hash}`;
}

// A multiplexer refuses to start a session inside one it detects through these.
const NESTED_MULTIPLEXER_ENV = ["TMUX", "ZELLIJ", "ZELLIJ_SESSION_NAME"] as const;

export function withEnv(
  env: Readonly<Record<string, string | undefined>>,
  command: readonly [string, ...string[]],
): readonly [string, ...string[]] {
  const args = Object.entries(env).flatMap(([key, value]) => (value ? [`${key}=${value}`] : []));
  return args.length === 0 ? command : ["/usr/bin/env", ...args, ...command];
}

export function isSafeSshDestinationPart(value: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(value) && !value.startsWith("-");
}

// The remote script prints the path when it fails, so terminal control sequences must not reach it.
export function isRemoteEditorPath(value: string): boolean {
  return (value.startsWith("/") || value.startsWith("~/")) && !/[\p{Cc}\\]/u.test(value);
}

// Over SSH this sits in single quotes, where fish still reads backslashes, so it must contain
// none. Its inputs arrive as environment variables. A file opens from its project folder: the
// given root when the file is inside it, else its git repository, else its own folder.
// With a terminal on stdin, `nvim --server` draws to stdout, so those calls read /dev/null.
export const POSIX_SCRIPT = `unset ${NESTED_MULTIPLEXER_ENV.join(" ")}
p=$T3_EDITOR_PATH; root=$T3_EDITOR_ROOT; mux=$T3_EDITOR_MUX; session=$T3_EDITOR_SESSION
line=$T3_EDITOR_LINE; col=$T3_EDITOR_COLUMN; mode=\${T3_EDITOR_MODE:-open}
case $line in ""|*[!0-9]*) line=0;; esac
case $col in ""|*[!0-9]*) col=0;; esac
case $p in "~/"*) p=$HOME/\${p#"~/"};; esac
case $root in "~/"*) root=$HOME/\${root#"~/"};; esac
root=\${root%/}
infocmp "$TERM" >/dev/null 2>&1 || TERM=xterm-256color
export TERM
fail() { [ "$mode" = send ] && exit 1; echo "T3 Code: $1"; printf "Press Enter to close. "; read _; exit 1; }
run_mux() { command -v "$1" >/dev/null 2>&1 || return 0; "$@" || fail "$1 could not start. See the message above."; exit; }
command -v nvim >/dev/null 2>&1 || fail "nvim was not found on this host."
dir=$HOME/.cache/t3code/nvim; sock=$dir/$session.sock
mkdir -p "$dir" 2>/dev/null && chmod 700 "$dir" 2>/dev/null || fail "Could not create $dir"
live() { [ -S "$sock" ] && [ "$(nvim --server "$sock" --remote-expr 1 </dev/null 2>/dev/null)" = 1 ]; }
send() {
  lua='(function(a) for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.bo[vim.api.nvim_win_get_buf(w)].buftype == "" and vim.api.nvim_win_get_config(w).relative == "" then vim.api.nvim_set_current_win(w) break end end vim.cmd.edit(vim.fn.fnameescape(a[1])) vim.defer_fn(function() local w = vim.fn.bufwinid(vim.fn.bufadd(a[1])) if w == -1 then return end vim.api.nvim_set_current_win(w) if a[2] > 0 then pcall(vim.api.nvim_win_set_cursor, w, { a[2], math.max(a[3], 1) - 1 }) end end, 100) return 1 end)(_A)'
  vf=$(printf %s "$p" | sed "s/'/''/g")
  nvim --server "$sock" --remote-expr "luaeval('$lua', ['$vf', \${line:-0}, \${col:-0}])" </dev/null >/dev/null 2>&1
}
if [ "$mode" = send ]; then
  live || exit 1
  [ -d "$p" ] && exit 0
  send; exit
fi
if [ -d "$p" ]; then
  cd "$p" 2>/dev/null || fail "Folder not found: $p"
  set -- .
else
  d=$(dirname "$p")
  cd "$d" 2>/dev/null || fail "Folder not found: $d"
  top=
  case $root in "") ;; *) case $p in "$root"/*) top=$root ;; esac ;; esac
  [ -n "$top" ] || top=$(git rev-parse --show-toplevel 2>/dev/null)
  [ -z "$top" ] || cd "$top" 2>/dev/null
  [ "$col" -gt 0 ] || col=1
  set -- "$p"
  [ "$line" -eq 0 ] || set -- "+call cursor($line,$col)" "$p"
fi
if live; then
  case $mux in zellij|tmux) [ -d "$p" ] || send ;; *) exec nvim "$@" ;; esac
else
  rm -f "$sock"
  set -- --listen "$sock" "$@"
fi
case $mux in
  zellij) run_mux zellij attach --create "$session" --close-on-exit -- nvim "$@" ;;
  tmux) run_mux tmux new-session -A -s "$session" nvim "$@" ;;
esac
exec nvim "$@"`;

export interface EditorScriptInput {
  readonly absolutePath: string;
  readonly projectRoot?: string | undefined;
  readonly multiplexer?: TerminalMultiplexer | undefined;
  /** Names the multiplexer session and the Neovim socket. */
  readonly session: string;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  /** Only loads the file into the live Neovim, silently; exits 1 when there is none. */
  readonly mode?: "send" | undefined;
}

const editorScriptEnv = (input: EditorScriptInput) => ({
  T3_EDITOR_PATH: input.absolutePath,
  T3_EDITOR_ROOT: input.projectRoot,
  T3_EDITOR_MUX: input.multiplexer ?? "none",
  T3_EDITOR_SESSION: input.session,
  T3_EDITOR_LINE: input.line?.toString(),
  T3_EDITOR_COLUMN: input.column?.toString(),
  T3_EDITOR_MODE: input.mode,
});

export function localEditorCommand(
  input: EditorScriptInput,
  PATH: string | undefined,
): readonly [string, ...string[]] {
  return withEnv({ PATH, ...editorScriptEnv(input) }, ["/bin/sh", "-c", POSIX_SCRIPT]);
}

const SSH_WRAPPER = `"$@"; s=$?; if [ "$s" -eq 255 ]; then echo; echo "T3 Code: SSH failed or disconnected. See the message above."; printf "Press Enter to close. "; read _; fi; exit "$s"`;

// Startup files often move an SSH login into a multiplexer session and never return. They skip
// that for a shell already inside one, so the login shell starts looking that way. The script
// clears these again. The session name is one that does not exist.
const INSIDE_MULTIPLEXER_ENV =
  "ZELLIJ=0 ZELLIJ_SESSION_NAME=t3-editor-launch TMUX=t3-editor-launch";

// Each value is quoted once, in the outer layer, and the login shell runs only a fixed line:
// nested quoting reads differently under fish.
export function remoteEditorScript(input: EditorScriptInput): string {
  const env = Object.entries({ T3_EDITOR_SCRIPT: POSIX_SCRIPT, ...editorScriptEnv(input) });
  return [
    "exec env",
    INSIDE_MULTIPLEXER_ENV,
    ...env.flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${shellQuote(value)}`])),
    `"$SHELL" -ilc 'exec sh -c "$T3_EDITOR_SCRIPT"'`,
  ].join(" ");
}

interface RemoteEditorSsh {
  readonly ssh: string;
  readonly host: string;
  readonly username?: string | undefined;
  readonly script: string;
}

const sshDestination = (input: RemoteEditorSsh) =>
  input.username === undefined ? input.host : `${input.username}@${input.host}`;

export function remoteEditorSshCommand(input: RemoteEditorSsh): readonly [string, ...string[]] {
  return [
    "/bin/sh",
    "-c",
    SSH_WRAPPER,
    "sh",
    input.ssh,
    "-t",
    "-o",
    "RemoteCommand=none",
    "--",
    sshDestination(input),
    input.script,
  ];
}

// No terminal and no prompts: a host that cannot answer at once gets a new window, which shows why.
export function remoteEditorSendCommand(input: RemoteEditorSsh): readonly [string, ...string[]] {
  return [
    input.ssh,
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "RemoteCommand=none",
    "--",
    sshDestination(input),
    input.script,
  ];
}

// On a cold, busy start `ghostty +version` can take seconds, so a passed check is kept for the
// process's life. A failed one is not: it may have been a timeout.
const supportedGhosttyBinaries = new Set<string>();

const isSupportedGhostty = Effect.fn("terminalEditor.isSupportedGhostty")(
  function* (binary: string) {
    if (supportedGhosttyBinaries.has(binary)) return true;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(binary, ["+version"], {
        env: stripAppImageRuntimeEnv(yield* HostProcess.Environment),
        extendEnv: false,
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: "unbounded" },
    );
    const supported = exitCode === 0 && isSupportedGhosttyVersion(stdout);
    if (supported) supportedGhosttyBinaries.add(binary);
    return supported;
  },
  Effect.scoped,
  (probe) =>
    Effect.timeoutOrElse(probe, { duration: "10 seconds", orElse: () => Effect.succeed(false) }),
  Effect.catchCause(() => Effect.succeed(false)),
);

const findGhostty = Effect.fn("terminalEditor.findGhostty")(function* (
  platform: "darwin" | "linux",
  env: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home = env.HOME;
  if (platform === "darwin") {
    const fs = yield* FileSystem.FileSystem;
    for (const bundle of [
      "/Applications/Ghostty.app",
      ...(home ? [path.join(home, "Applications/Ghostty.app")] : []),
    ]) {
      if (yield* fs.exists(bundle).pipe(Effect.orElseSucceed(() => false))) {
        return Option.some({
          ghostty: bundle,
          binary: path.join(bundle, "Contents/MacOS/ghostty"),
        });
      }
    }
    return Option.none();
  }
  const dirs = [
    ...(home ? [path.join(home, ".local/bin")] : []),
    "/usr/local/bin",
    "/usr/bin",
    "/snap/bin",
  ];
  for (const candidate of ["ghostty", ...dirs.map((dir) => path.join(dir, "ghostty"))]) {
    const resolved = yield* resolveCommandPath(candidate, { env });
    if (resolved !== null) return Option.some({ ghostty: resolved, binary: resolved });
  }
  return Option.none();
});

export const resolveTerminal = Effect.fn("terminalEditor.resolveTerminal")(function* (
  env: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin" && platform !== "linux") return Option.none<ResolvedTerminal>();
  const found = yield* findGhostty(platform, env);
  if (Option.isNone(found) || !(yield* isSupportedGhostty(found.value.binary))) {
    return Option.none<ResolvedTerminal>();
  }
  const { ghostty } = found.value;
  return Option.some<ResolvedTerminal>({
    id: "ghostty",
    window: (input) => ghosttyWindowLaunch({ platform, ghostty, ...input }),
  });
});
