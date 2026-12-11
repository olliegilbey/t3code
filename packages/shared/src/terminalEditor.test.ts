import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import {
  POSIX_SCRIPT,
  ghosttyWindowLaunch,
  isRemoteEditorPath,
  isSafeSshDestinationPart,
  isSupportedGhosttyVersion,
  remoteEditorScript,
  remoteEditorSshCommand,
  resolveTerminal,
  terminalSessionName,
  withEnv,
} from "./terminalEditor.ts";

describe("terminal window launch", () => {
  it("accepts Ghostty 1.2.0 and newer only", () => {
    expect(isSupportedGhosttyVersion("Ghostty 1.4.0\n\nVersion\n")).toBe(true);
    expect(isSupportedGhosttyVersion("Ghostty 1.2.0")).toBe(true);
    expect(isSupportedGhosttyVersion("Ghostty 1.1.3")).toBe(false);
    expect(isSupportedGhosttyVersion("command not found")).toBe(false);
  });

  it("runs the command in a new Ghostty window, after the keyed one on macOS", () => {
    expect(
      ghosttyWindowLaunch({
        platform: "linux",
        ghostty: "/snap/bin/ghostty",
        key: "t3-w-s-000000",
        workingDirectory: "/w s",
        command: ["nvim", "."],
        send: ["nvim", "--server"],
      }),
    ).toEqual({
      command: "/snap/bin/ghostty",
      args: ["--working-directory=/w s", "-e", "nvim", "."],
    });

    const mac = (send?: readonly [string, ...string[]]) =>
      ghosttyWindowLaunch({
        platform: "darwin",
        ghostty: "/Applications/Ghostty.app",
        key: "t3-w-000000",
        command: ["ssh", "h"],
        send,
      });
    const { command, args } = mac(["ssh", "-T", "h"]);
    const script = args.indexOf("/bin/sh");
    expect(command).toBe("/usr/bin/env");
    expect(args.slice(0, script)).toEqual([
      expect.stringMatching(/^T3_GHOSTTY_JS=ObjC\.import\("AppKit"\);\n/),
      expect.stringMatching(/^T3_WINDOW='\/bin\/sh' '-c' '"\$@"; s=\$\?\n[\s\S]+' 'sh' 'ssh' 'h'$/),
      "T3_SEND='ssh' '-T' 'h'",
    ]);
    expect(args.slice(script + 1, script + 5)).toEqual([
      "-c",
      expect.stringContaining('case $(js find "$key") in'),
      "sh",
      "t3-w-000000",
    ]);
    // Ghostty that is not running or not scriptable gets the plain new-window launch.
    expect(args.slice(script + 5)).toEqual([
      "open",
      "-na",
      "/Applications/Ghostty.app",
      "--args",
      "--window-save-state=never",
      "-e",
      "ssh",
      "h",
    ]);
    expect(mac().args.filter((arg) => arg.startsWith("T3_SEND="))).toEqual([]);
  });

  it("names one short multiplexer session per folder", () => {
    const long = terminalSessionName(`/home/u/${"x".repeat(80)}`);
    expect(long.length).toBeLessThanOrEqual(32);
    expect(terminalSessionName("/a/My App!")).toMatch(/^t3-my-app--[0-9a-f]{6}$/);
    expect(terminalSessionName("/a/repo")).not.toBe(terminalSessionName("/b/repo"));
    expect(terminalSessionName("/a/repo/")).toBe(terminalSessionName("/a/repo"));
  });

  it("passes only the set environment values", () => {
    expect(withEnv({ PATH: "/bin", SSH_AUTH_SOCK: undefined }, ["nvim"])).toEqual([
      "/usr/bin/env",
      "PATH=/bin",
      "nvim",
    ]);
    expect(withEnv({ PATH: undefined }, ["nvim"])).toEqual(["nvim"]);
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rechecks the Ghostty version until it passes, then trusts it, off the AppImage mount",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-editor-" });
        const ghostty = path.join(tmp, "ghostty");
        const runs = path.join(tmp, "runs");
        const mount = path.join(tmp, ".mount_x");
        const install = (version: string) =>
          fs.writeFileString(
            ghostty,
            `#!/bin/sh\necho "$LD_LIBRARY_PATH" >> "${runs}"\necho "Ghostty ${version}"\n`,
            { mode: 0o755 },
          );
        const resolves = resolveTerminal({ PATH: tmp }).pipe(
          Effect.map(Option.isSome),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            APPDIR: mount,
            LD_LIBRARY_PATH: `${mount}/usr/lib:/keep/lib`,
          }),
        );

        yield* install("1.1.0");
        const old = [yield* resolves, yield* resolves];
        yield* install("1.4.0");
        const current = [yield* resolves, yield* resolves];
        expect({ old, current, runs: yield* fs.readFileString(runs) }).toEqual({
          old: [false, false],
          current: [true, true],
          runs: "/keep/lib\n/keep/lib\n/keep/lib\n",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("remote terminal editor", () => {
  it.each(["devbox", "host.example.com", "fe80::1", "user_1"])(
    "accepts the SSH destination part %j",
    (value) => expect(isSafeSshDestinationPart(value)).toBe(true),
  );

  it.each(["-oProxyCommand=x", "host;id", "a b", "$(id)", "a@b", "", "host\n"])(
    "refuses the SSH destination part %j",
    (value) => expect(isSafeSshDestinationPart(value)).toBe(false),
  );

  it.each([
    ["/a b/c", true],
    ["~/x", true],
    ["rel/x", false],
    ["/a\nb", false],
    ["/a\\b", false],
    ["C:\\x", false],
    ["/a\x1b]0;x\x07", false],
    ["/a\u009b31m", false],
  ] as const)("judges the remote path %j", (value, accepted) =>
    expect(isRemoteEditorPath(value)).toBe(accepted),
  );

  it("wraps the remote script in an SSH call that explains connection failures", () => {
    const cmd = remoteEditorSshCommand({
      ssh: "ssh",
      host: "devbox",
      username: "ollie",
      script: "S",
    });
    expect(cmd.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(cmd[2]).toContain("T3 Code: SSH failed or disconnected. See the message above.");
    expect(cmd.slice(3)).toEqual([
      "sh",
      "ssh",
      "-t",
      "-o",
      "RemoteCommand=none",
      "--",
      "ollie@devbox",
      "S",
    ]);
  });

  it("quotes the remote path once, at a single shell layer", () => {
    expect(POSIX_SCRIPT).not.toContain("\\");
    const script = remoteEditorScript({ absolutePath: "/it's", session: "t3-it-s-000000" });
    expect(script).toContain(` T3_EDITOR_PATH='/it'\\''s' `);
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "opens a quoted folder or file through every shell layer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-editor-" });
        const bin = path.join(tmp, "bin");
        const dir = path.join(tmp, "it's a dir é");
        const file = path.join(dir, "f ile.ts");
        yield* fs.makeDirectory(bin);
        yield* fs.makeDirectory(dir);
        yield* fs.writeFileString(file, "");
        yield* fs.writeFileString(
          path.join(bin, "nvim"),
          '#!/bin/sh\necho "ARGS:$*"\necho "PWD:$(pwd)"\necho "MUX_ENV:$ZELLIJ$ZELLIJ_SESSION_NAME$TMUX"\n',
          { mode: 0o755 },
        );
        // A login shell whose startup files attach every SSH login to a multiplexer session.
        const loginShell = path.join(bin, "login-shell");
        yield* fs.writeFileString(
          loginShell,
          '#!/bin/sh\n[ -n "$ZELLIJ" ] && [ -n "$TMUX" ] || { echo ATTACHED; exit; }\necho "LOGIN:$*"\nexec /bin/sh "$@"\n',
          { mode: 0o755 },
        );
        const session = "t3-test-000000";
        const env = { SHELL: loginShell, PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TERM: "dumb" };
        const run = (script: string, shell = loginShell) =>
          ChildProcess.make("/bin/sh", ["-c", script], {
            env: { ...env, SHELL: shell },
            stdin: "ignore",
            stderr: "ignore",
          });

        for (const [absolutePath, args, pwd, projectRoot, position] of [
          [dir, ".", dir, undefined, undefined],
          [file, file, dir, undefined, undefined],
          ["~/it's a dir é", ".", dir, undefined, undefined],
          [file, file, tmp, tmp, undefined],
          [file, file, tmp, "~/", undefined],
          [file, file, dir, bin, undefined],
          [file, `+call cursor(12,3) ${file}`, dir, undefined, { line: 12, column: 3 }],
          [file, `+call cursor(12,1) ${file}`, dir, undefined, { line: 12 }],
        ] as const) {
          const script = remoteEditorScript({ absolutePath, projectRoot, session, ...position });
          const stdout = yield* spawner.string(run(script));
          expect(stdout.split("\n")).toEqual(
            expect.arrayContaining([
              `LOGIN:-ilc exec sh -c "$T3_EDITOR_SCRIPT"`,
              `ARGS:--listen ${tmp}/.cache/t3code/nvim/${session}.sock ${args}`,
              `PWD:${pwd}`,
              "MUX_ENV:",
            ]),
          );
        }
        expect((yield* fs.stat(path.join(tmp, ".cache/t3code/nvim"))).mode & 0o777).toBe(0o700);

        // Loading a file into the project's Neovim fails quietly when none is running.
        const send = run(
          remoteEditorScript({ absolutePath: file, session, mode: "send" }),
          "/bin/sh",
        );
        expect({
          stdout: yield* spawner.string(send),
          exitCode: yield* spawner.exitCode(send),
        }).toEqual({ stdout: "", exitCode: 1 });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs a folder or file in the chosen multiplexer and keeps a failed start on screen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-editor-" });
        const [bin, dir] = [path.join(tmp, "bin"), path.join(tmp, "repo")];
        const file = path.join(dir, "a.ts");
        yield* fs.makeDirectory(bin);
        yield* fs.makeDirectory(dir);
        yield* fs.writeFileString(file, "");
        yield* fs.writeFileString(path.join(bin, "nvim"), "#!/bin/sh\necho NVIM\n", {
          mode: 0o755,
        });
        const session = terminalSessionName(dir);
        const nvim = `nvim --listen ${tmp}/.cache/t3code/nvim/${session}.sock`;

        for (const [multiplexer, absolutePath, exitCode, expected] of [
          ["zellij", dir, 0, `MUX:attach --create ${session} --close-on-exit -- ${nvim} .`],
          ["tmux", dir, 0, `MUX:new-session -A -s ${session} ${nvim} .`],
          ["zellij", file, 0, `MUX:attach --create ${session} --close-on-exit -- ${nvim} ${file}`],
          ["tmux", file, 0, `MUX:new-session -A -s ${session} ${nvim} ${file}`],
          ["zellij", dir, 1, "T3 Code: zellij could not start. See the message above."],
          ["tmux", dir, 1, "T3 Code: tmux could not start. See the message above."],
        ] as const) {
          yield* fs.writeFileString(
            path.join(bin, multiplexer),
            `#!/bin/sh\necho "MUX:$*"\necho "PWD:$(pwd)"\nexit ${exitCode}\n`,
            { mode: 0o755 },
          );
          const stdout = yield* spawner.string(
            ChildProcess.make(
              "/bin/sh",
              ["-c", remoteEditorScript({ absolutePath, multiplexer, session })],
              {
                env: { SHELL: "/bin/sh", PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TERM: "dumb" },
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          );
          const row = `${multiplexer} on ${absolutePath} exiting ${exitCode}`;
          expect(stdout.split("\n"), row).toEqual(expect.arrayContaining([expected, `PWD:${dir}`]));
          expect(stdout.includes("T3 Code:"), row).toBe(exitCode !== 0);
          expect(stdout, row).not.toContain("NVIM");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
