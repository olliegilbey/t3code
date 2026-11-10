import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ReactNode } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useTerminalMode, useVimKeys } from "../../terminalMode";

/**
 * Terminal mode's vim-style statusline under the composer: the vim mode, whether the
 * agent works, the composer's context strip (or just the branch), then context. Outside
 * Terminal mode it renders the strip as it was. CSS reads the mode off the editor.
 */
export function TerminalStatusline(props: {
  readonly working: boolean;
  readonly branch: string | null;
  readonly context: ContextWindowSnapshot | null;
  readonly children?: ReactNode;
}) {
  const terminalMode = useTerminalMode();
  const vimKeys = useVimKeys();
  const formattingLocale = useFormattingLocale();
  if (!terminalMode) return props.children;
  const { context } = props;
  const percent = context?.usedPercentage != null ? `${Math.round(context.usedPercentage)}%` : null;
  return (
    <div data-terminal-statusline="">
      {vimKeys ? <span data-statusline-mode="vim" /> : null}
      {props.working ? <span data-statusline-mode="agent">AGENT</span> : null}
      {props.children ? (
        <div data-statusline-git="">{props.children}</div>
      ) : (
        <>
          {props.branch ? <span data-statusline-branch="">{props.branch}</span> : null}
          <span data-statusline-fill="" />
        </>
      )}
      {context ? (
        <span data-statusline-context="">
          {percent ? `${percent} ` : null}
          {formatContextWindowTokens(context.usedTokens, formattingLocale)}
          {context.maxTokens
            ? `/${formatContextWindowTokens(context.maxTokens, formattingLocale)}`
            : null}
        </span>
      ) : null}
    </div>
  );
}
