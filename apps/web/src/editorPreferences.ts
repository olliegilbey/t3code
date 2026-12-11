import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EDITORS, EditorId, isTerminalEditor } from "@t3tools/contracts/editor";
import {
  mapAtomCommandResult,
  type AtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { readEnvironment } from "./state/environments";
import {
  openRemoteEditor,
  useRemoteCapableEditors,
  useRemoteOpenState,
  useTerminalEditorMultiplexer,
} from "./remoteOpen";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { readEnvironmentScope } from "./state/session";

const LAST_EDITOR_KEY = "t3code:last-editor";

export class PreferredEditorEnvironmentRequiredError extends Schema.TaggedError<PreferredEditorEnvironmentRequiredError>()(
  "PreferredEditorEnvironmentRequiredError",
  {
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Cannot open ${{ targetPath: this.targetPath }} because no environment is selected.`,
    ];
  }
}

export class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    environmentName: Schema.String,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    // The variable stays `environmentId`: its name is part of the translation key.
    return [
      msg`No available editor can open ${{ targetPath: this.targetPath }} in environment ${{ environmentId: this.environmentName }}.`,
    ];
  }
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  const effectiveEditor =
    lastEditor && availableEditors.includes(lastEditor)
      ? lastEditor
      : (EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null);

  return [effectiveEditor, setLastEditor] as const;
}

function resolveAndPersistPreferredEditor(availableEditors: readonly EditorId[]): EditorId | null {
  const availableEditorIds = new Set(availableEditors);
  let stored: EditorId | null = null;
  try {
    stored = getLocalStorageItem(LAST_EDITOR_KEY, EditorId);
  } catch (error) {
    console.warn("Could not read the preferred editor.", error);
  }
  if (stored && availableEditorIds.has(stored)) return stored;
  const editor = EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ?? null;
  if (editor) {
    try {
      setLocalStorageItem(LAST_EDITOR_KEY, editor, EditorId);
    } catch (error) {
      console.warn("Could not save the preferred editor.", error);
    }
  }
  return editor ?? null;
}

export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
) {
  const m = useMessages();
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const remote = useRemoteOpenState(environmentId);
  const viewerEditors = useRemoteCapableEditors();
  const multiplexer = useTerminalEditorMultiplexer();
  type OpenInEditorError = AtomCommandFailure<Awaited<ReturnType<typeof openInEditor>>>;

  return async (
    targetPath: string,
    options?: { readonly exactPath?: boolean; readonly isDirectory?: boolean },
  ): Promise<
    AtomCommandResult<
      EditorId,
      | OpenInEditorError
      | PreferredEditorEnvironmentRequiredError
      | PreferredEditorUnavailableError
      | EnvironmentAuthorizationError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorEnvironmentRequiredError({
            targetPath,
          }),
        ),
      );
    }
    const uri = /^file:\/\//iu.test(targetPath) ? parseFileUrlHref(targetPath) : null;
    if (remote.mode === "remote-links") {
      const editor = resolveAndPersistPreferredEditor(viewerEditors);
      const { path, line, column } = uri
        ? { ...splitFilePathPosition("", uri.hash), path: safeDecodeURIComponent(uri.path) }
        : options?.exactPath
          ? { path: targetPath }
          : splitFilePathPosition(targetPath);
      const opened =
        editor !== null &&
        (await openRemoteEditor({
          editor,
          host: remote.host,
          absolutePath: path,
          isFile: !options?.isDirectory,
          ...(line === undefined ? {} : { line }),
          ...(column === undefined ? {} : { column }),
          ...(projectRoot ? { projectRoot } : {}),
          ...(multiplexer === undefined ? {} : { multiplexer }),
        }));
      return opened
        ? AsyncResult.success(editor)
        : AsyncResult.failure(
            Cause.fail(
              new PreferredEditorUnavailableError({
                environmentId,
                environmentName: readEnvironment(environmentId)?.label.trim() || environmentId,
                targetPath,
                availableEditorIds: viewerEditors,
              }),
            ),
          );
    }
    if (remote.mode === "remote-unavailable") {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            environmentName: readEnvironment(environmentId)?.label.trim() || environmentId,
            targetPath,
            availableEditorIds: [],
          }),
        ),
      );
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(msg("This connection cannot open an editor on this environment.")),
          }),
        ),
      );
    }
    const editor = resolveAndPersistPreferredEditor(availableEditors);
    if (!editor) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            environmentName: readEnvironment(environmentId)?.label.trim() || environmentId,
            targetPath,
            availableEditorIds: availableEditors,
          }),
        ),
      );
    }
    const { line, column } = uri ? splitFilePathPosition("", uri.hash) : {};
    const result = await openInEditor({
      environmentId,
      input: {
        cwd: uri ? safeDecodeURIComponent(uri.path) : targetPath,
        ...(uri ? { position: { line, column } } : options?.exactPath ? { position: {} } : {}),
        editor,
        ...(projectRoot ? { projectRoot } : {}),
        ...(multiplexer && isTerminalEditor(editor) ? { multiplexer } : {}),
      },
    });
    return mapAtomCommandResult(result, () => editor);
  };
}
