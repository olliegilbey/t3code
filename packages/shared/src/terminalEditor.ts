import type { TerminalMultiplexer } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { stripAppImageRuntimeEnv } from "./appImageRuntimeEnv.ts";
import * as HostProcess from "./HostProcess.ts";
import { resolveCommandPath } from "./shell.ts";

export interface TerminalWindowLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface ResolvedTerminal {
  readonly id: "ghostty";
  /** Builds the spawn for a new window running `command`, optionally in `workingDirectory`. */
  readonly window: (input: {
    readonly workingDirectory?: string | undefined;
    readonly command: readonly [string, ...string[]];
  }) => TerminalWindowLaunch;
}

export function isSupportedGhosttyVersion(versionOutput: string): boolean {
  const match = /(\d+)\.(\d+)\.\d+/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 1 || (major === 1 && Number(match[2]) >= 2);
}

export function ghosttyWindowLaunch(input: {
  readonly platform: "darwin" | "linux";
  /** Linux: the ghostty binary. macOS: the Ghostty.app bundle path. */
  readonly ghostty: string;
  readonly workingDirectory?: string | undefined;
  readonly command: readonly [string, ...string[]];
}): TerminalWindowLaunch {
  const args = [
    ...(input.workingDirectory === undefined
      ? []
      : [`--working-directory=${input.workingDirectory}`]),
    "-e",
    ...input.command,
  ];
  return input.platform === "darwin"
    ? {
        command: "open",
        args: ["-na", input.ghostty, "--args", "--window-save-state=never", ...args],
      }
    : { command: input.ghostty, args };
}

export function vimCursorArgs(input: {
  readonly path: string;
  readonly line?: string | undefined;
  readonly column?: string | undefined;
}): ReadonlyArray<string> {
  if (input.line === undefined) return [input.path];
  const cursor =
    input.column === undefined ? `+${input.line}` : `+call cursor(${input.line},${input.column})`;
  return [cursor, input.path];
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

export function multiplexerCommand(input: {
  readonly multiplexer: TerminalMultiplexer;
  readonly multiplexerPath: string;
  readonly sessionName: string;
  readonly workingDirectory: string;
  readonly command: readonly [string, ...string[]];
}): readonly [string, ...string[]] {
  return input.multiplexer === "zellij"
    ? [
        input.multiplexerPath,
        "attach",
        "--create",
        input.sessionName,
        "--close-on-exit",
        "--",
        ...input.command,
      ]
    : [
        input.multiplexerPath,
        "new-session",
        "-A",
        "-s",
        input.sessionName,
        "-c",
        input.workingDirectory,
        ...input.command,
      ];
}

// A multiplexer refuses to start a session inside one it detects through these.
export const NESTED_MULTIPLEXER_ENV = ["TMUX", "ZELLIJ", "ZELLIJ_SESSION_NAME"] as const;

export function withEnv(
  env: Readonly<Record<string, string | undefined>>,
  command: readonly [string, ...string[]],
  unset: ReadonlyArray<string> = [],
): readonly [string, ...string[]] {
  const args = [
    ...unset.flatMap((key) => ["-u", key]),
    ...Object.entries(env).flatMap(([key, value]) => (value ? [`${key}=${value}`] : [])),
  ];
  return args.length === 0 ? command : ["/usr/bin/env", ...args, ...command];
}

export function isSafeSshDestinationPart(value: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(value) && !value.startsWith("-");
}

// The remote script prints the path when it fails, so terminal control sequences must not reach it.
export function isRemoteEditorPath(value: string): boolean {
  return (value.startsWith("/") || value.startsWith("~/")) && !/[\p{Cc}\\]/u.test(value);
}

// Passes through the remote login shell's quoting (bash, zsh or fish), so it must contain no
// single quotes or backslashes. Its inputs arrive as environment variables, not arguments.
export const POSIX_SCRIPT = `p=$T3_EDITOR_PATH; mux=$T3_EDITOR_MUX; session=$T3_EDITOR_SESSION
case $p in "~/"*) p=$HOME/\${p#"~/"};; esac
infocmp "$TERM" >/dev/null 2>&1 || TERM=xterm-256color
export TERM
fail() { echo "T3 Code: $1"; printf "Press Enter to close. "; read _; exit 1; }
run_mux() { command -v "$1" >/dev/null 2>&1 || return 0; "$@" || fail "$1 could not start. See the message above."; exit; }
command -v nvim >/dev/null 2>&1 || fail "nvim was not found on this host."
if [ ! -d "$p" ]; then
  d=$(dirname "$p")
  cd "$d" 2>/dev/null || fail "Folder not found: $d"
  exec nvim "$p"
fi
cd "$p" 2>/dev/null || fail "Folder not found: $p"
case $mux in
  zellij) run_mux zellij attach --create "$session" --close-on-exit -- nvim . ;;
  tmux) run_mux tmux new-session -A -s "$session" nvim . ;;
esac
exec nvim .`;

const SSH_WRAPPER = `"$@"; s=$?; if [ "$s" -eq 255 ]; then echo; echo "T3 Code: SSH failed or disconnected. See the message above."; printf "Press Enter to close. "; read _; fi; exit "$s"`;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const LOGIN_SHELL_COMMAND = `exec sh -c ${shellQuote(POSIX_SCRIPT)}`;

// The path is quoted once, in the outer layer: nested quoting reads differently under fish.
// The multiplexer and session name use only characters no shell treats specially.
export function remoteEditorScript(input: {
  readonly absolutePath: string;
  readonly multiplexer?: TerminalMultiplexer | undefined;
}): string {
  return [
    "exec env",
    `T3_EDITOR_PATH=${shellQuote(input.absolutePath)}`,
    `T3_EDITOR_MUX=${input.multiplexer ?? "none"}`,
    `T3_EDITOR_SESSION=${terminalSessionName(input.absolutePath)}`,
    `"$SHELL" -ilc ${shellQuote(LOGIN_SHELL_COMMAND)}`,
  ].join(" ");
}

export function remoteEditorSshCommand(input: {
  readonly ssh: string;
  readonly host: string;
  readonly username?: string | undefined;
  readonly script: string;
}): readonly [string, ...string[]] {
  const destination = input.username === undefined ? input.host : `${input.username}@${input.host}`;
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
    destination,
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
