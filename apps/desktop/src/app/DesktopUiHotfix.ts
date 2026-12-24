import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

/**
 * A fork build names one folder, its own, where `t3-swap` can put a newer web UI (fork/README.md).
 * While that folder holds an index.html the app serves it instead of the bundled UI.
 */
export const DIRECTORY_VARIABLE = "T3CODE_DESKTOP_UI_HOTFIX_DIR";

export const make = Effect.fn("desktop.uiHotfix.make")(function* (onChange: Effect.Effect<void>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* Config.String(DIRECTORY_VARIABLE).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const directory = Option.getOrUndefined(configured)?.trim();
  if (!directory || !path.isAbsolute(directory)) {
    return { current: () => undefined, dismiss: Effect.void };
  }

  const read = Effect.gen(function* () {
    const assetDirectory = yield* fileSystem.realPath(directory);
    const info = yield* fileSystem.stat(path.join(assetDirectory, "index.html"));
    if (info.type !== "File") return undefined;
    const modified = Option.getOrUndefined(info.mtime)?.getTime();
    return { source: { assetDirectory }, version: `${modified}:${info.size}` };
  }).pipe(Effect.orElseSucceed(() => undefined));

  // Read before the first window loads, so a start with a hotfix never shows the bundled UI.
  let loaded = yield* read;
  let dismissed = false;

  // t3-swap replaces the folder whole, so its parent is what to watch. A recursive watch would
  // follow thousands of files and lose track when they move away.
  const parent = path.dirname(directory);
  yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
  yield* fileSystem.watch(parent).pipe(
    Stream.debounce("300 millis"),
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const next = yield* read;
        if (next?.version === loaded?.version) return;
        loaded = next;
        dismissed = false;
        yield* onChange;
      }),
    ),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  );

  return {
    current: () => (dismissed ? undefined : loaded?.source),
    /** Back to the bundled UI until the hotfix changes or the app restarts. */
    dismiss: Effect.sync(() => {
      dismissed = true;
    }),
  };
});
