import { isTerminalEditor, RemoteTerminalEditorInput } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isRemoteEditorPath,
  isSafeSshDestinationPart,
  remoteEditorScript,
  remoteEditorSshCommand,
  resolveTerminal,
  withEnv,
} from "@t3tools/shared/terminalEditor";
import { resolveSshCommand } from "@t3tools/ssh/command";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// The remote script prints the path when it fails, so terminal escape sequences must not reach it.
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

// Web content chooses every field, and the host, username and path reach ssh and a remote shell.
const isSafeRemoteTerminalEditorInput = (input: RemoteTerminalEditorInput) =>
  isTerminalEditor(input.editor) &&
  isSafeSshDestinationPart(input.host) &&
  (input.username === undefined || isSafeSshDestinationPart(input.username)) &&
  isRemoteEditorPath(input.absolutePath) &&
  !CONTROL_CHARACTER.test(input.absolutePath);

export const openRemoteTerminalEditor = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_REMOTE_TERMINAL_EDITOR_CHANNEL,
  payload: RemoteTerminalEditorInput,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.terminalEditor.openRemoteTerminalEditor")(function* (input) {
    if (!isSafeRemoteTerminalEditorInput(input)) return false;
    // Inherited ELECTRON_RUN_AS_NODE would make an Electron app started from the window run as Node.
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...hostEnv } = yield* HostProcess.Environment;
    const env = stripAppImageRuntimeEnv(hostEnv);
    const terminal = yield* resolveTerminal(env);
    if (Option.isNone(terminal)) return false;
    const launch = terminal.value.window({
      command: withEnv(
        { PATH: env.PATH, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK },
        remoteEditorSshCommand({
          ssh: yield* resolveSshCommand,
          host: input.host,
          username: input.username,
          script: remoteEditorScript({
            absolutePath: input.absolutePath,
            multiplexer: input.multiplexer,
          }),
        }),
      ),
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
        Effect.orElseSucceed(() => false),
        // Node throws some spawn failures, such as ENOTDIR, synchronously, as a defect.
        Effect.catchDefect(() => Effect.succeed(false)),
      );
  }),
});
