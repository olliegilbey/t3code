// oxlint-disable effecttsgo/node-builtin-import -- Runs the fork's shell scripts as the routine does.
/**
 * Fork only. Runs the real fork/hotfix-ui.sh and fork/mac/t3-swap.sh against a throwaway repo, T3
 * home and "Mac" folder. Only the commands that build, reach the network or drive macOS are stubs.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "vite-plus/test";

const forkDir = NodePath.resolve(import.meta.dirname, "../../../../fork");
const version = "0.1.17-nightly.20261223.90327";
const next = "0.1.17-nightly.20261225.90301";

let root: string;
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-ui-"));
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const at = (...parts: ReadonlyArray<string>) => NodePath.join(root, ...parts);
const read = (...parts: ReadonlyArray<string>) => NodeFS.readFileSync(at(...parts), "utf8").trim();
const exists = (...parts: ReadonlyArray<string>) => NodeFS.existsSync(at(...parts));
const write = (file: string, contents: string, mode = 0o644) => {
  NodeFS.mkdirSync(NodePath.dirname(at(file)), { recursive: true });
  NodeFS.writeFileSync(at(file), contents, { mode });
};
const stub = (name: string, body: string) =>
  write(`home/.local/bin/${name}`, `#!/bin/bash\n${body}\n`, 0o755);

const run = (command: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: `${at("home/.local/bin")}:${process.env.PATH}`,
      HOME: at("home"),
      USER: "test",
      T3_HOME: at("t3"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
};

describe("hotfix-ui.sh", () => {
  const git = (...args: ReadonlyArray<string>) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
    const result = run("git", ["-C", at("repo"), ...identity, ...args]);
    assert.strictEqual(result.code, 0, result.out);
    return result.out.trim();
  };
  const merge = (subject: string, files: Record<string, string>) => {
    for (const [file, contents] of Object.entries(files)) write(`repo/${file}`, contents);
    git("add", "-A");
    git("commit", "-qm", subject);
    git("push", "-q", "origin", "HEAD:terminal-mode");
    return git("rev-parse", "HEAD");
  };
  const hotfix = (...args: ReadonlyArray<string>) =>
    run("bash", [at("repo/fork/hotfix-ui.sh"), ...args], {
      T3_FORK_HOME: at("fork-home"),
      T3_FORK_MAC: "mac",
    });
  const client = (...parts: ReadonlyArray<string>) =>
    ["t3", "runtime", "versions", version, "client", ...parts] as const;

  beforeEach(() => {
    stub(
      "vp",
      `case "$1 $2" in
  "run check:changed") [ ! -f "${root}/checks-fail" ] ;;
  "build ") echo build >>"${root}/builds"; mkdir -p dist/assets
    echo "ui $(git rev-parse HEAD)" >dist/index.html
    echo "$APP_VERSION" >"dist/assets/app-$(git rev-parse --short HEAD).js" ;;
esac`,
    );
    // Drops ssh's options and host, then runs the command in the fake Mac's home.
    stub(
      "ssh",
      `[ ! -f "${root}/mac-asleep" ] || exit 255
while [ "$1" = -o ]; do shift 2; done; shift
mkdir -p "${root}/mac"; cd "${root}/mac" && exec bash -c "$*"`,
    );
    stub("osascript", `echo "$*" >>"${root}/notifications"`);
    stub(
      "defaults",
      `case "$3" in LSEnvironment) echo T3CODE_DESKTOP_UI_HOTFIX_DIR ;; *) echo "${version}" ;; esac`,
    );
    run("git", ["init", "-q", "--bare", "-b", "terminal-mode", at("origin.git")]);
    run("git", ["init", "-q", "-b", "terminal-mode", at("repo")]);
    git("remote", "add", "origin", at("origin.git"));
    NodeFS.cpSync(forkDir, at("repo/fork"), { recursive: true });
    merge("base", {
      "package.json": `{"engines":{"node":"1.2.3"}}`,
      ".env.example": "",
      "scripts/apply-web-brand-assets.ts": "",
      "apps/web/src/app.ts": "0",
    });
    git("tag", `fork-build/${version}`);
    git("push", "-q", "origin", `fork-build/${version}`);
    write("fork-home/runtimes", `${version}\n`);
    write(client("index.html").join("/"), "shipped\n");
    write(client("assets", "app-old.js").join("/"), "old chunk\n");
  });

  it("puts a merged UI change on this box and the Mac, once", () => {
    const commit = merge("feat(web): hover previews", { "apps/web/src/app.ts": "1" });
    merge("docs only", { "docs/user/a.md": "x", "fork/README.md": "y" });

    const first = hotfix();
    assert.strictEqual(first.code, 0, first.out);
    assert.strictEqual(read(...client("index.html")), `ui ${commit}`);
    // An open tab still loads the chunks of the UI it started with.
    assert.strictEqual(read(...client("assets", "app-old.js")), "old chunk");
    const staged = ["mac", ".local/share/t3-fork/ui-staged", version];
    assert.strictEqual(read(...staged, "client/index.html"), `ui ${commit}`);
    assert.strictEqual(read(...staged, "commit"), commit);
    assert.strictEqual(read(...staged, "notes"), "feat(web): hover previews");
    assert.include(read("notifications"), "Run t3-swap");

    // t3-swap takes the staged copy away; that must not send it again.
    NodeFS.rmSync(at(...staged), { recursive: true });
    assert.strictEqual(hotfix().code, 0);
    assert.isFalse(exists(...staged));
    assert.strictEqual(read("builds"), "build");
  });

  it("stops at the first commit that needs a full build", () => {
    const ui = merge("feat(web): first", { "apps/web/src/app.ts": "1" });
    merge("feat: server", { "apps/server/src/a.ts": "1" });
    merge("feat(web): needs the server change", { "apps/web/src/app.ts": "2" });

    assert.strictEqual(hotfix().code, 0);
    assert.strictEqual(read(...client("index.html")), `ui ${ui}`);
    assert.include(hotfix("--status").out, "Waiting for a full build");
    assert.include(hotfix("--status").out, "apps/server/src/a.ts");
  });

  it("changes nothing when checks fail, and does not retry by itself", () => {
    merge("feat(web): broken", { "apps/web/src/app.ts": "1" });
    write("checks-fail", "");
    assert.strictEqual(hotfix().code, 1);
    assert.strictEqual(read(...client("index.html")), "shipped");
    NodeFS.rmSync(at("checks-fail"));
    assert.strictEqual(hotfix().code, 0);
    assert.strictEqual(read(...client("index.html")), "shipped");
    assert.strictEqual(hotfix("--retry").code, 0);
    assert.include(read(...client("index.html")), "ui ");
  });

  it("reaches a sleeping Mac on a later run", () => {
    merge("feat(web): one", { "apps/web/src/app.ts": "1" });
    write("mac-asleep", "");
    assert.strictEqual(hotfix().code, 0);
    assert.isFalse(exists("mac"));
    NodeFS.rmSync(at("mac-asleep"));
    assert.strictEqual(hotfix().code, 0);
    assert.isTrue(exists("mac/.local/share/t3-fork/ui-staged", version, "commit"));
  });

  it("a rollback holds until the next UI change", () => {
    merge("feat(web): one", { "apps/web/src/app.ts": "1" });
    hotfix();
    assert.strictEqual(hotfix("--rollback").code, 0);
    assert.strictEqual(read(...client("index.html")), "shipped");
    hotfix();
    assert.strictEqual(read(...client("index.html")), "shipped");
    const second = merge("feat(web): two", { "apps/web/src/app.ts": "2" });
    hotfix();
    assert.strictEqual(read(...client("index.html")), `ui ${second}`);
  });
});

describe("t3-swap", () => {
  const app = "Applications/T3 Code (Terminal).app";
  const swap = (...args: ReadonlyArray<string>) =>
    run("bash", [NodePath.join(forkDir, "mac/t3-swap.sh"), ...args], {
      T3_FORK_HOME: at("fork-home"),
      T3_SWAP_APPLICATIONS: at("Applications"),
      T3_SWAP_OPEN: at("home/.local/bin/open"),
    });
  const bundle = (path: string, build: string, takesHotfixes = true) => {
    write(`${path}/Contents/CFBundleShortVersionString`, build);
    write(
      `${path}/Contents/LSEnvironment`,
      takesHotfixes ? "T3CODE_DESKTOP_UI_HOTFIX_DIR" : "T3CODE_DESKTOP_PROFILE",
    );
  };
  const stageBuild = (build: string) => {
    bundle("fork-home/staged/T3 Code (Terminal).app", build);
    write("fork-home/staged/version", build);
  };
  const stageUi = (build: string, commit: string) => {
    write(`fork-home/ui-staged/${build}/client/index.html`, commit);
    write(`fork-home/ui-staged/${build}/commit`, commit);
    write(`fork-home/ui-staged/${build}/notes`, `feat(web): ${commit}\n`);
  };
  const installed = () => read(app, "Contents/CFBundleShortVersionString");
  const events = () => (exists("events") ? read("events").split("\n") : []);

  beforeEach(() => {
    stub("defaults", `cat "$(dirname "$2")/$3"`);
    stub("codesign", "");
    stub("xattr", "");
    stub("getconf", "echo /tmp");
    stub("curl", "exit 1");
    stub("pgrep", `[ -f "${root}/app-running" ]`);
    stub(
      "osascript",
      `case "$*" in *quit*) echo quit >>"${root}/events"; rm -f "${root}/app-running" ;; esac`,
    );
    stub("open", `echo open >>"${root}/events"; : >"${root}/app-running"`);
    // Each read of the running turns takes the next line; the last one stays.
    stub(
      "sqlite3",
      `head -1 "${root}/turns"; [ "$(wc -l <"${root}/turns")" -le 1 ] || sed -i.bak 1d "${root}/turns"`,
    );
    stub("sleep", `/bin/sleep 0.05`);
    write("home/.t3/userdata/statev2.sqlite", "");
    write("turns", "0\n");
    write("app-running", "");
    bundle(app, version);
  });

  it("puts a UI update in place without quitting the app, and can undo it", () => {
    write("turns", "3\n");
    stageUi(version, "aaa");
    const first = swap();
    assert.strictEqual(first.code, 0, first.out);
    assert.include(first.out, "feat(web): aaa");
    assert.strictEqual(read("fork-home/ui", version, "index.html"), "aaa");
    assert.include(swap().out, "Up to date");

    stageUi(version, "bbb");
    swap();
    assert.strictEqual(read("fork-home/ui", version, "index.html"), "bbb");
    swap("--rollback");
    assert.strictEqual(read("fork-home/ui", version, "index.html"), "aaa");
    swap();
    assert.strictEqual(read("fork-home/ui", version, "index.html"), "bbb");
    assert.deepEqual(events(), []);
  });

  it("rolls the first UI update back to the bundled UI", () => {
    stageUi(version, "aaa");
    swap();
    swap("--rollback");
    assert.isFalse(exists("fork-home/ui", version));
    assert.strictEqual(read("fork-home/ui-staged", version, "commit"), "aaa");
  });

  it("waits for running turns before a full build, and gives them the UI update meanwhile", () => {
    write("turns", "2\n2\n1\n0\n");
    stageUi(version, "aaa");
    stageUi(next, "bbb");
    stageBuild(next);
    const result = swap();
    assert.strictEqual(result.code, 0, result.out);
    assert.match(result.out, /Updated the UI[^]*Running turns on this Mac: 2[^]*Installed/);
    assert.strictEqual(installed(), next);
    assert.deepEqual(events(), ["quit", "open"]);
    // The new build starts with its own UI update already there.
    assert.strictEqual(read("fork-home/ui", next, "index.html"), "bbb");
    assert.strictEqual(read("fork-home/previous/version"), version);

    assert.strictEqual(swap("--rollback").code, 0);
    assert.strictEqual(installed(), version);
    assert.strictEqual(read("fork-home/staged/version"), next);
  });

  it("--now swaps while turns run", () => {
    write("turns", "2\n");
    stageBuild(next);
    assert.strictEqual(swap("--now").code, 0);
    assert.strictEqual(installed(), next);
  });

  it("reports a failed swap and leaves the app open", () => {
    stageBuild(next);
    stub("codesign", "exit 1");
    assert.strictEqual(swap().code, 1);
    assert.strictEqual(installed(), version);
    assert.isTrue(exists("app-running"));
  });

  it("leaves a UI update waiting when the installed build cannot load one", () => {
    bundle(app, version, false);
    stageUi(version, "aaa");
    assert.include(swap().out, "cannot load one");
    assert.isTrue(exists("fork-home/ui-staged", version));
  });

  it("does nothing on an option it does not know", () => {
    stageBuild(next);
    const result = swap("--stauts");
    assert.strictEqual(result.code, 2);
    assert.include(result.out, "Usage: t3-swap");
    assert.strictEqual(installed(), version);
  });
});
