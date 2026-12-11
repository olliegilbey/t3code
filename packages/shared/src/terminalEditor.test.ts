import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "./HostProcess.ts";
import {
  POSIX_SCRIPT,
  ghosttyWindowLaunch,
  isRemoteEditorPath,
  isSafeSshDestinationPart,
  isSupportedGhosttyVersion,
  multiplexerCommand,
  remoteEditorScript,
  remoteEditorSshCommand,
  resolveTerminal,
  terminalSessionName,
  vimCursorArgs,
  withEnv,
} from "./terminalEditor.ts";

describe("terminal window launch", () => {
  it("accepts Ghostty 1.2.0 and newer only", () => {
    expect(isSupportedGhosttyVersion("Ghostty 1.4.0\n\nVersion\n")).toBe(true);
    expect(isSupportedGhosttyVersion("Ghostty 1.2.0")).toBe(true);
    expect(isSupportedGhosttyVersion("Ghostty 1.1.3")).toBe(false);
    expect(isSupportedGhosttyVersion("command not found")).toBe(false);
  });

  it("runs the command in a new Ghostty window", () => {
    expect(
      ghosttyWindowLaunch({
        platform: "linux",
        ghostty: "/snap/bin/ghostty",
        workingDirectory: "/w s",
        command: ["nvim", "."],
      }),
    ).toEqual({
      command: "/snap/bin/ghostty",
      args: ["--working-directory=/w s", "-e", "nvim", "."],
    });
    expect(
      ghosttyWindowLaunch({
        platform: "darwin",
        ghostty: "/Applications/Ghostty.app",
        command: ["ssh", "h"],
      }),
    ).toEqual({
      command: "open",
      args: [
        "-na",
        "/Applications/Ghostty.app",
        "--args",
        "--window-save-state=never",
        "-e",
        "ssh",
        "h",
      ],
    });
  });

  it("places the Neovim cursor at the target position", () => {
    expect(vimCursorArgs({ path: "/a.ts" })).toEqual(["/a.ts"]);
    expect(vimCursorArgs({ path: "/a.ts", line: "12" })).toEqual(["+12", "/a.ts"]);
    expect(vimCursorArgs({ path: "/a.ts", line: "12", column: "3" })).toEqual([
      "+call cursor(12,3)",
      "/a.ts",
    ]);
  });

  it("names one short multiplexer session per folder", () => {
    const long = terminalSessionName(`/home/u/${"x".repeat(80)}`);
    expect(long.length).toBeLessThanOrEqual(32);
    expect(terminalSessionName("/a/My App!")).toMatch(/^t3-my-app--[0-9a-f]{6}$/);
    expect(terminalSessionName("/a/repo")).not.toBe(terminalSessionName("/b/repo"));
    expect(terminalSessionName("/a/repo/")).toBe(terminalSessionName("/a/repo"));
  });

  it("attaches to or creates the folder's multiplexer session", () => {
    const session = {
      sessionName: "t3-a-000000",
      workingDirectory: "/a",
      command: ["/n", "."],
    } as const;
    expect(
      multiplexerCommand({ multiplexer: "zellij", multiplexerPath: "/z", ...session }),
    ).toEqual(["/z", "attach", "--create", "t3-a-000000", "--close-on-exit", "--", "/n", "."]);
    expect(multiplexerCommand({ multiplexer: "tmux", multiplexerPath: "/t", ...session })).toEqual([
      "/t",
      "new-session",
      "-A",
      "-s",
      "t3-a-000000",
      "-c",
      "/a",
      "/n",
      ".",
    ]);
  });

  it("passes only the set environment values", () => {
    expect(withEnv({ PATH: "/bin", SSH_AUTH_SOCK: undefined }, ["nvim"])).toEqual([
      "/usr/bin/env",
      "PATH=/bin",
      "nvim",
    ]);
    expect(withEnv({ PATH: undefined }, ["nvim"])).toEqual(["nvim"]);
    expect(withEnv({ PATH: "/bin" }, ["zellij"], ["TMUX", "ZELLIJ"])).toEqual([
      "/usr/bin/env",
      "-u",
      "TMUX",
      "-u",
      "ZELLIJ",
      "PATH=/bin",
      "zellij",
    ]);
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
    expect(POSIX_SCRIPT).not.toContain("'");
    expect(POSIX_SCRIPT).not.toContain("\\");
    const script = remoteEditorScript({ absolutePath: "/it's" });
    expect(script).toContain(`T3_EDITOR_PATH='/it'\\''s'`);
    expect(script).not.toContain(`'\\'''\\''`);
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
          '#!/bin/sh\necho "ARGS:$*"\necho "PWD:$(pwd)"\n',
          { mode: 0o755 },
        );

        for (const [absolutePath, args, pwd] of [
          [dir, ".", dir],
          [file, file, dir],
          ["~/it's a dir é", ".", dir],
        ] as const) {
          const stdout = yield* spawner.string(
            ChildProcess.make("/bin/sh", ["-c", remoteEditorScript({ absolutePath })], {
              env: { SHELL: "/bin/sh", PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TERM: "dumb" },
              stdin: "ignore",
              stderr: "ignore",
            }),
          );
          expect(stdout.split("\n")).toEqual(
            expect.arrayContaining([`ARGS:${args}`, `PWD:${pwd}`]),
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs a folder in the chosen multiplexer and keeps a failed start on screen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-editor-" });
        const [bin, dir] = [path.join(tmp, "bin"), path.join(tmp, "repo")];
        yield* fs.makeDirectory(bin);
        yield* fs.makeDirectory(dir);
        yield* fs.writeFileString(path.join(bin, "nvim"), "#!/bin/sh\necho NVIM\n", {
          mode: 0o755,
        });
        const session = terminalSessionName(dir);

        for (const [multiplexer, exitCode, expected] of [
          ["zellij", 0, `MUX:attach --create ${session} --close-on-exit -- nvim .`],
          ["tmux", 0, `MUX:new-session -A -s ${session} nvim .`],
          ["zellij", 1, "T3 Code: zellij could not start. See the message above."],
          ["tmux", 1, "T3 Code: tmux could not start. See the message above."],
        ] as const) {
          yield* fs.writeFileString(
            path.join(bin, multiplexer),
            `#!/bin/sh\necho "MUX:$*"\necho "PWD:$(pwd)"\nexit ${exitCode}\n`,
            { mode: 0o755 },
          );
          const stdout = yield* spawner.string(
            ChildProcess.make(
              "/bin/sh",
              ["-c", remoteEditorScript({ absolutePath: dir, multiplexer })],
              {
                env: { SHELL: "/bin/sh", PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TERM: "dumb" },
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          );
          const row = `${multiplexer} exiting ${exitCode}`;
          expect(stdout.split("\n"), row).toEqual(expect.arrayContaining([expected, `PWD:${dir}`]));
          expect(stdout.includes("T3 Code:"), row).toBe(exitCode !== 0);
          expect(stdout, row).not.toContain("NVIM");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
