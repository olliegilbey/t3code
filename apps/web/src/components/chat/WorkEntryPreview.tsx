import { createContext, use, useState, type ComponentProps, type ReactElement } from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkGroupViewCtx } from "./timelineRowContext";
import { resolvePreviewRoom, type PreviewRoom } from "./WorkEntryPreview.logic";

const OPEN_DELAY_MS = 200;

/** True inside a hover preview, where nothing can be clicked, so nothing hides behind a button. */
export const WorkEntryPreviewCtx = createContext(false);

function measureRoom(row: Element): PreviewRoom | null {
  const timeline = row.closest("[data-assistant-citation-viewport]");
  if (!timeline) return null;
  let pane = timeline.parentElement;
  let composer: Element | null = null;
  while (pane && !composer) {
    composer = pane.querySelector("[data-chat-composer-stack]");
    pane = pane.parentElement;
  }
  return resolvePreviewRoom({
    row: row.getBoundingClientRect(),
    timeline: timeline.getBoundingClientRect(),
    composerTop: composer?.getBoundingClientRect().top ?? null,
  });
}

function PreviewContent({
  entryId,
  maxHeight,
  children,
}: {
  entryId: string;
  maxHeight: number | undefined;
  children: ReactElement;
}) {
  const group = use(WorkGroupViewCtx);
  const [state] = useState(() => ({
    scrollPositions: new Map<string, never>(),
    expandedEntries: new Set([entryId]),
  }));
  const [clipped, setClipped] = useState(false);
  const measure = (box: HTMLDivElement | null) => {
    if (!box) return;
    const update = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    update();
    const content = box.firstElementChild;
    return observeResize(content ? [box, content] : box, update);
  };
  return (
    <WorkEntryPreviewCtx value>
      <WorkGroupViewCtx
        value={{ state, viewedImages: group?.viewedImages ?? [], onToggleEntry: () => {} }}
      >
        <div
          ref={measure}
          inert
          data-work-entry-preview
          className={cn(
            "overflow-hidden px-1 py-2",
            getVirtualizedScrollFadeClassName({ top: false, bottom: clipped }),
          )}
          style={{ maxHeight }}
        >
          <div>{children}</div>
        </div>
      </WorkGroupViewCtx>
    </WorkEntryPreviewCtx>
  );
}

/** Shows `preview`, the row drawn already expanded, while the pointer rests on `children`. */
export function WorkEntryPreview({
  entryId,
  enabled,
  preview,
  children,
}: {
  entryId: string;
  enabled: boolean;
  preview: ReactElement;
  children: ReactElement<ComponentProps<"div">> | ReactElement<ComponentProps<"button">>;
}) {
  const nested = use(WorkEntryPreviewCtx);
  const [room, setRoom] = useState<PreviewRoom | null>(null);
  if (nested) return children;
  return (
    <Tooltip
      disabled={!enabled}
      disableHoverablePopup
      onOpenChange={(open, details) => {
        if (open) setRoom(details.trigger ? measureRoom(details.trigger) : null);
      }}
    >
      <TooltipTrigger delay={OPEN_DELAY_MS} render={children} />
      <TooltipPopup
        align="start"
        instantPosition
        collisionBoundary={room?.boundary}
        variant="glass"
        className="max-w-[min(48rem,var(--available-width))]"
      >
        <PreviewContent entryId={entryId} maxHeight={room?.maxHeight}>
          {preview}
        </PreviewContent>
      </TooltipPopup>
    </Tooltip>
  );
}
