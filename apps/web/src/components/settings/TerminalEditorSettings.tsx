import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function TerminalEditorSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection id="editors" title={gt`Editors`}>
      <SettingsRow
        {...setting("terminal-editor-multiplexer")}
        description={
          <T>
            Neovim opens in a named zellij or tmux session for each folder, so opening it again
            reattaches.
          </T>
        }
        resetAction={
          settings.terminalEditorMultiplexer !==
          DEFAULT_UNIFIED_SETTINGS.terminalEditorMultiplexer ? (
            <SettingResetButton
              ariaLabel={gt`Reset terminal editor multiplexer to default`}
              onClick={() =>
                updateSettings({
                  terminalEditorMultiplexer: DEFAULT_UNIFIED_SETTINGS.terminalEditorMultiplexer,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.terminalEditorMultiplexer}
            onValueChange={(value) => {
              if (value === "none" || value === "zellij" || value === "tmux") {
                updateSettings({ terminalEditorMultiplexer: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-40"
              aria-label={gt`Run terminal editors inside`}
            >
              <SelectValue>
                {settings.terminalEditorMultiplexer === "none"
                  ? gt({ context: "no terminal multiplexer" })`None`
                  : settings.terminalEditorMultiplexer}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="none">
                {gt({ context: "no terminal multiplexer" })`None`}
              </SelectItem>
              <SelectItem hideIndicator value="zellij">
                zellij
              </SelectItem>
              <SelectItem hideIndicator value="tmux">
                tmux
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
