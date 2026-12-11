import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { RemoteTerminalEditorInput } from "@t3tools/contracts/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { terminalSessionName } from "@t3tools/shared/terminalEditor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { openRemoteTerminalEditor } from "./terminalEditor.ts";

type Spawn = readonly [command: string, args: ChildProcess.StandardCommand["args"]];

const recordingSpawner = (spawned: Spawn[]) =>
  ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("expected a standard command");
    spawned.push([command.command, command.args]);
    const stdout = command.args[0] === "+version" ? "Ghostty 1.4.0\n" : "";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

// Points the system bin folders at an empty one, so a Ghostty installed on the test host is not found.
const withSystemBin = (path: Path.Path, systemBin: string): Path.Path => ({
  ...path,
  join: (...parts) =>
    path.join(
      ...parts.map((part) =>
        ["/usr/local/bin", "/usr/bin", "/snap/bin"].includes(part) ? systemBin : part,
      ),
    ),
});

const valid: RemoteTerminalEditorInput = {
  editor: "neovim",
  host: "devbox",
  username: "ollie",
  absolutePath: "/w/repo",
  multiplexer: "zellij",
};

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "opens a remote terminal editor over ssh only for safe input and an installed Ghostty",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-terminal-editor-" });
      const [bin, empty] = [path.join(home, "bin"), path.join(home, "empty")];
      const ghostty = path.join(bin, "ghostty");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(ghostty, "#!/bin/sh\n");
      yield* fs.chmod(ghostty, 0o755);
      const sshAuthSock = path.join(home, "agent.sock");

      const open = (
        input: RemoteTerminalEditorInput,
        PATH: string,
        platform: "darwin" | "linux" = "linux",
      ) => {
        const spawned: Spawn[] = [];
        return openRemoteTerminalEditor.handler(input).pipe(
          Effect.map((opened) => ({
            opened,
            windows: spawned.filter(([, args]) => args[0] !== "+version"),
            spawns: spawned.length,
          })),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner(spawned)),
          Effect.provideService(Path.Path, withSystemBin(path, empty)),
          Effect.provideService(HostProcess.Environment, {
            HOME: home,
            PATH,
            SSH_AUTH_SOCK: sshAuthSock,
          }),
          Effect.provideService(HostProcess.Platform, platform),
        );
      };

      const { opened, windows } = yield* open(valid, bin);
      assert.isTrue(opened);
      expect(windows).toEqual([
        [
          ghostty,
          [
            "-e",
            "/usr/bin/env",
            `PATH=${bin}`,
            `SSH_AUTH_SOCK=${sshAuthSock}`,
            "/bin/sh",
            "-c",
            expect.any(String),
            "sh",
            "ssh",
            "-t",
            "-o",
            "RemoteCommand=none",
            "--",
            "ollie@devbox",
            expect.any(String),
          ],
        ],
      ]);
      const script = windows[0]?.[1].at(-1);
      assert.isString(script);
      assert.include(script, `T3_EDITOR_SESSION='${terminalSessionName("/w/repo")}'`);
      assert.include(script, "T3_EDITOR_MUX='zellij'");

      // On macOS a file is first loaded into the project's running Neovim by a quiet ssh call.
      yield* fs.makeDirectory(path.join(home, "Applications/Ghostty.app"), { recursive: true });
      const file = { ...valid, absolutePath: "/w/repo/a.ts", projectRoot: "/w/repo", line: 12 };
      for (const [label, input, sends] of [
        ["file", { ...file, isFile: true, column: 3 }, true],
        ["file not marked as one", file, false],
        ["folder", valid, false],
      ] as const) {
        const { opened, windows } = yield* open(input, bin, "darwin");
        const args = (windows[0]?.[1] ?? []).map(String);
        const script = args.indexOf("/bin/sh");
        assert.isTrue(opened, label);
        assert.deepEqual(
          [windows[0]?.[0], args[script + 4]],
          ["/usr/bin/env", `${terminalSessionName("/w/repo")}@devbox`],
          label,
        );
        const send = args.slice(0, script).find((arg) => arg.startsWith("T3_SEND=")) ?? "";
        assert.equal(send !== "", sends, label);
        if (sends) {
          assert.include(
            send,
            `'ssh' '-T' '-o' 'BatchMode=yes' '-o' 'ConnectTimeout=5' '-o' 'RemoteCommand=none' '--' 'ollie@devbox'`,
          );
          assert.include(send, "T3_EDITOR_MODE=");
          assert.include(args.at(-1) ?? "", "T3_EDITOR_LINE='12' T3_EDITOR_COLUMN='3'");
        }
      }

      // Web content picks these values, so each must be refused before anything starts.
      const refused: ReadonlyArray<readonly [string, RemoteTerminalEditorInput, string]> = [
        ["ssh option as host", { ...valid, host: "-oProxyCommand=touch /tmp/x" }, bin],
        ["shell syntax in host", { ...valid, host: "devbox;id" }, bin],
        ["ssh option as username", { ...valid, username: "-l root" }, bin],
        ["relative path", { ...valid, absolutePath: "relative/x" }, bin],
        ["escape sequence in path", { ...valid, absolutePath: "/w/\x1b]0;owned\x07" }, bin],
        ["escape sequence in project root", { ...valid, projectRoot: "/w/\x1b]0;owned\x07" }, bin],
        ["not a terminal editor", { ...valid, editor: "vscode" }, bin],
        ["no Ghostty installed", valid, empty],
      ];
      for (const [label, input, PATH] of refused) {
        assert.deepEqual(
          yield* open(input, PATH),
          { opened: false, windows: [], spawns: 0 },
          label,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
