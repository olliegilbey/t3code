import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";
import * as DesktopUiHotfix from "./DesktopUiHotfix.ts";

it.effect("serves a hotfix while its folder holds one, reloading as it comes and goes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-ui-hotfix-" }));
    const hotfix = path.join(root, "ui", "1.2.3");
    const staged = path.join(root, "staged");
    const stage = Effect.fn(function* (html: string) {
      yield* fs.makeDirectory(staged, { recursive: true });
      yield* fs.writeFileString(path.join(staged, "index.html"), html);
    });
    const reloads = yield* Queue.unbounded<string>();
    const layer = DesktopCustomFrontend.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          DesktopAppSettings.layerTest(),
          Layer.succeed(ElectronDialog.ElectronDialog, {
            showMessageBox: () => Effect.succeed({ response: 0, checkboxChecked: false }),
          } as unknown as ElectronDialog.ElectronDialog["Service"]),
          Layer.succeed(DesktopWindow.DesktopWindow, {
            runMainContentsCommand: (command: DesktopWindow.MainWindowContentsCommand) =>
              Queue.offer(reloads, command).pipe(Effect.asVoid),
          } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { [DesktopUiHotfix.DIRECTORY_VARIABLE]: hotfix } }),
          ),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
      assert.isUndefined(frontend.current());

      yield* stage("first");
      yield* fs.rename(staged, hotfix);
      assert.strictEqual(yield* Queue.take(reloads), "forceReload");
      assert.deepEqual(frontend.current(), { assetDirectory: hotfix });

      // t3-swap moves the old folder away and the new one in, back to back.
      yield* stage("other");
      yield* fs.rename(hotfix, path.join(root, "previous"));
      yield* fs.rename(staged, hotfix);
      yield* Queue.take(reloads);

      // The crash screen offers this. One press reaches the bundled UI, past a custom frontend too.
      const custom = path.join(root, "custom");
      yield* stage("custom");
      yield* fs.rename(staged, custom);
      yield* frontend.choose({ directory: custom }, () => Effect.succeed(true));
      yield* Queue.take(reloads);
      assert.deepEqual(frontend.current(), { assetDirectory: custom });
      yield* frontend.restore;
      assert.strictEqual(yield* Queue.take(reloads), "forceReload");
      assert.isUndefined(frontend.current());

      yield* fs.remove(hotfix, { recursive: true });
      yield* Queue.take(reloads);
      yield* stage("second build");
      yield* fs.rename(staged, hotfix);
      yield* Queue.take(reloads);
      assert.deepEqual(frontend.current(), { assetDirectory: hotfix });
    }).pipe(Effect.provide(layer));

    // A restart picks the hotfix up before any window loads.
    yield* Effect.gen(function* () {
      const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
      assert.deepEqual(frontend.current(), { assetDirectory: hotfix });
      assert.strictEqual(yield* Queue.size(reloads), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(TestClock.withLive, Effect.provide(NodeServices.layer)),
);
