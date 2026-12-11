import { isTerminalEditor, RemoteTerminalEditorInput } from "@t3tools/contracts/editor";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isRemoteEditorPath,
  isSafeSshDestinationPart,
  remoteEditorScript,
  remoteEditorSendCommand,
  remoteEditorSshCommand,
  resolveTerminal,
  terminalSessionName,
  withEnv,
} from "@t3tools/shared/terminalEditor";
import { resolveSshCommand } from "@t3tools/ssh/command";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// Web content chooses every field, and the host, username and path reach ssh and a remote shell.
const unsafeRemoteTerminalEditorField = (input: RemoteTerminalEditorInput) => {
  const safe = {
    editor: isTerminalEditor(input.editor),
    host: isSafeSshDestinationPart(input.host),
    username: input.username === undefined || isSafeSshDestinationPart(input.username),
    absolutePath: isRemoteEditorPath(input.absolutePath),
    projectRoot: input.projectRoot === undefined || isRemoteEditorPath(input.projectRoot),
  };
  return Object.entries(safe).find(([, isSafe]) => !isSafe)?.[0];
};

const refuse = (check: string) =>
  Effect.logWarning("Refused to open a remote terminal editor.", { check }).pipe(Effect.as(false));

// The spawn error's own message repeats every argument, including the host and path.
const spawnFailed = (command: string, reason: string) =>
  Effect.logWarning("Could not open a terminal window for a remote editor.", {
    command,
    reason,
  }).pipe(Effect.as(false));

export const openRemoteTerminalEditor = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_REMOTE_TERMINAL_EDITOR_CHANNEL,
  payload: RemoteTerminalEditorInput,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.terminalEditor.openRemoteTerminalEditor")(function* (input) {
    const unsafeField = unsafeRemoteTerminalEditorField(input);
    if (unsafeField !== undefined) return yield* refuse(unsafeField);
    // Inherited ELECTRON_RUN_AS_NODE would make an Electron app started from the window run as Node.
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...hostEnv } = yield* HostProcess.Environment;
    const env = stripAppImageRuntimeEnv(hostEnv);
    const terminal = yield* resolveTerminal(env);
    if (Option.isNone(terminal)) return yield* refuse("terminal");
    const sshEnv = { PATH: env.PATH, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK };
    const destination = {
      ssh: yield* resolveSshCommand,
      host: input.host,
      username: input.username,
    };
    // The remote path cannot be checked from here, so a file without a project gets its own session.
    const session = terminalSessionName(input.projectRoot ?? input.absolutePath);
    const script = {
      absolutePath: input.absolutePath,
      projectRoot: input.projectRoot,
      multiplexer: input.multiplexer,
      session,
      line: input.line,
      column: input.column,
    };
    const launch = terminal.value.window({
      // Hosts may share a path, so the window key names the host too.
      key: `${session}@${input.host}`,
      command: withEnv(
        sshEnv,
        remoteEditorSshCommand({ ...destination, script: remoteEditorScript(script) }),
      ),
      send:
        input.isFile === true
          ? withEnv(
              sshEnv,
              remoteEditorSendCommand({
                ...destination,
                script: remoteEditorScript({ ...script, mode: "send" }),
              }),
            )
          : undefined,
    });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner
      .spawn(
        ChildProcess.make(launch.command, launch.args, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env,
          extendEnv: false,
        }),
      )
      .pipe(
        Effect.flatMap((handle) => handle.unref),
        Effect.scoped,
        Effect.as(true),
        Effect.catch((error) => spawnFailed(launch.command, error.reason._tag)),
        // Node throws some spawn failures, such as ENOTDIR, synchronously, as a defect.
        Effect.catchDefect((defect) => spawnFailed(launch.command, String(defect))),
      );
  }),
});
