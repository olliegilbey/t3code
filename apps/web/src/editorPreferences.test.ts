import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId, TerminalMultiplexer } from "@t3tools/contracts/editor";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

import type { RemoteOpenState } from "./remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  run: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  viewerEditors: [] as readonly EditorId[],
  multiplexer: undefined as TerminalMultiplexer | undefined,
  openRemote: vi.fn(),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("react", () => ({ useCallback: (callback: unknown) => callback }));
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./state/environments", () => ({ readEnvironment: () => null }));
vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));
vi.mock("./remoteOpen", () => ({
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => state.viewerEditors,
  useTerminalEditorMultiplexer: () => state.multiplexer,
  openRemoteEditor: state.openRemote,
}));

import { PreferredEditorUnavailableError, useOpenInPreferredEditor } from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const devbox = { kind: "ssh-alias", host: "devbox", username: "ollie" } as const;

beforeEach(() => {
  state.allowed.clear();
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
  state.remote = { mode: "local-exec" };
  state.viewerEditors = [];
  state.multiplexer = undefined;
  state.openRemote.mockReset().mockResolvedValue(true);
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("keeps a numeric colon suffix in an exact plain path", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  await open("/work/report.txt:12", { exactPath: true });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/report.txt:12", position: {}, editor: "vscode" },
  });
});

it("opens a saved Devin preference", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("devin");
  const open = useOpenInPreferredEditor(secondary, ["devin", "vscode", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "devin" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "devin" },
  });
});

it.each([
  ["neovim", { multiplexer: "zellij" }],
  ["vscode", {}],
] as const)("sends the multiplexer only for terminal editors (%s)", async (editor, extra) => {
  state.allowed.add(secondary);
  state.multiplexer = "zellij";
  state.getPreference.mockReturnValue(editor);
  const open = useOpenInPreferredEditor(secondary, ["vscode", "neovim"]);
  await open("/work");
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor, ...extra },
  });
});

it.each([
  ["/work/src/app.ts:12:3", "/work/src/app.ts"],
  ["file:///work/src/app.ts:7#L12C3", "/work/src/app.ts:7"],
])("opens a remote environment's file %s on this device at its position", async (target, path) => {
  state.remote = { mode: "remote-links", host: devbox };
  state.viewerEditors = ["vscode", "neovim"];
  state.multiplexer = "zellij";
  state.getPreference.mockReturnValue("neovim");
  const open = useOpenInPreferredEditor(secondary, ["vscode"], "/work");
  expect(await open(target)).toMatchObject({ _tag: "Success", value: "neovim" });
  expect(state.openRemote).toHaveBeenCalledExactlyOnceWith({
    editor: "neovim",
    host: devbox,
    absolutePath: path,
    isFile: true,
    line: 12,
    column: 3,
    projectRoot: "/work",
    multiplexer: "zellij",
  });
  expect(state.run).not.toHaveBeenCalled();
});

it.each([
  [{ isDirectory: true }, false],
  [undefined, true],
])("opens a remote folder as a folder (%o)", async (options, isFile) => {
  state.remote = { mode: "remote-links", host: devbox };
  state.viewerEditors = ["vscode"];
  const open = useOpenInPreferredEditor(secondary, []);
  expect(await open("/work", options)).toMatchObject({ _tag: "Success", value: "vscode" });
  expect(state.openRemote).toHaveBeenCalledExactlyOnceWith({
    editor: "vscode",
    host: devbox,
    absolutePath: "/work",
    isFile,
  });
});

it.each<[string, RemoteOpenState, readonly EditorId[], number]>([
  ["has no route", { mode: "remote-unavailable" }, [], 0],
  ["refuses the open", { mode: "remote-links", host: devbox }, ["neovim"], 1],
])(
  "fails without asking the server when a remote environment %s",
  async (_case, remote, availableEditorIds, remoteOpens) => {
    state.allowed.add(secondary);
    state.remote = remote;
    state.viewerEditors = ["neovim"];
    state.openRemote.mockResolvedValue(false);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    const result = await open("/work/readme.md");
    assert(result._tag === "Failure");
    const error = Cause.squash(result.cause);
    expect(error).toBeInstanceOf(PreferredEditorUnavailableError);
    expect(error).toMatchObject({ availableEditorIds });
    expect(state.openRemote).toHaveBeenCalledTimes(remoteOpens);
    expect(state.run).not.toHaveBeenCalled();
  },
);
