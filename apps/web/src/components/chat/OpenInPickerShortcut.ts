import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EditorId, isTerminalEditor } from "@t3tools/contracts/editor";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useMessages, msg } from "gt-react";
import { useEffect } from "react";

import { usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import { isOpenFavoriteEditorShortcut } from "../../keybindings";

import { announce } from "../../lib/announce";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  openRemoteEditor,
  useRemoteCapableEditors,
  useRemoteOpenState,
  useTerminalEditorMultiplexer,
} from "../../remoteOpen";
import { registerCommands } from "../../shortcuts/dispatcher";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";

/** Marks an OpenInPicker's primary button as the target of `editor.openFavorite`. */
export const OPEN_FAVORITE_EDITOR_ATTRIBUTE = "data-open-favorite-editor";

/**
 * `editor.openFavorite` presses the marked OpenInPicker primary button, so the shortcut opens
 * exactly what the button on screen would. A missing or disabled button leaves the chord to the
 * bubble-phase fallback below. Capture phase, so a focused terminal does not swallow the chord.
 */
export function registerOpenFavoriteEditorCommand(view: Window = window): () => void {
  return registerCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat) return false;
        const button = [
          ...view.document.querySelectorAll<HTMLButtonElement>(
            `[${OPEN_FAVORITE_EDITOR_ATTRIBUTE}]`,
          ),
        ].at(-1);
        if (button === undefined || button.disabled) return false;
        event.preventDefault();
        button.click();
      },
    },
    { view, capture: true },
  );
}

export function useOpenFavoriteEditorShortcut({
  enabled,
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
}) {
  const m = useMessages();
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const remoteCapableEditors = useRemoteCapableEditors();
  const multiplexer = useTerminalEditorMultiplexer();
  // Matches the picker: remote editors run on the viewing machine.
  const effectiveEditors = remote.mode === "local-exec" ? availableEditors : remoteCapableEditors;
  const [preferredEditor] = usePreferredEditor(effectiveEditors);
  const terminalEditor = effectiveEditors.find(isTerminalEditor) ?? null;
  // Each chat opens its own checkout, so it hears the chord in the window that shows it only.
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes window keydown listeners for the open-in-editor shortcuts while enabled
  useEffect(() => {
    if (!enabled || remote.mode === "remote-unavailable") return;
    const open = (cwd: string, editor: EditorId) => {
      const label = editorLabelForPlatform(editor, navigator.platform, m);
      if (remote.mode === "remote-links") {
        void openRemoteEditor({
          editor,
          host: remote.host,
          absolutePath: cwd,
          ...(multiplexer === undefined ? {} : { multiplexer }),
        }).then((opened) => {
          if (opened) announce(m(msg`Opened in ${{ editor: label }}`));
        });
        return;
      }
      void openInEditorMutation({
        environmentId,
        input: {
          cwd,
          editor,
          position: {},
          ...(multiplexer && isTerminalEditor(editor) ? { multiplexer } : {}),
        },
      }).then((result) => {
        if (result._tag === "Success") announce(m(msg`Opened in ${{ editor: label }}`));
      });
    };
    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        event.repeat ||
        event.defaultPrevented ||
        !isOpenFavoriteEditorShortcut(event, keybindings)
      )
        return;
      if (!openInCwd || !preferredEditor) return;

      event.preventDefault();
      open(openInCwd, preferredEditor);
    };
    view.addEventListener("keydown", handler);
    // Capture phase, like the favorite's command, so a focused terminal does not swallow it.
    const stopTerminalEditorCommand = registerCommands(
      {
        "editor.openTerminalEditor": (event) => {
          if (!openInCwd || !terminalEditor) return false;
          if (
            remote.mode === "local-exec" &&
            !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
          )
            return false;
          event.preventDefault();
          if (!event.repeat) open(openInCwd, terminalEditor);
        },
      },
      { capture: true, view, keybindings: () => keybindings },
    );
    return () => {
      view.removeEventListener("keydown", handler);
      stopTerminalEditorCommand();
    };
  }, [
    m,
    view,
    enabled,
    environmentId,
    keybindings,
    multiplexer,
    openInCwd,
    openInEditorMutation,
    preferredEditor,
    remote,
    terminalEditor,
  ]);
}
