const MAX_HEIGHT = 576;
// A shorter gap than this above the row sends a long preview below it instead.
const MIN_ROOM_ABOVE = 240;
// The popup's gap to its row, its padding and border, and its margin to the boundary.
const CHROME = 24;

interface Edges {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
}

export interface PreviewRoom {
  readonly boundary: { x: number; y: number; width: number; height: number };
  readonly maxHeight: number;
}

/**
 * Keeps a row's preview above the row, so it hides neither the newest messages nor the composer.
 * Only a row near the top of the timeline gets the taller space below it.
 */
export function resolvePreviewRoom({
  row,
  timeline,
  composerTop,
}: {
  row: Edges;
  timeline: Edges;
  composerTop: number | null;
}): PreviewRoom {
  const bottom = Math.min(timeline.bottom, composerTop ?? timeline.bottom);
  const above = row.top - timeline.top;
  const room = above >= MIN_ROOM_ABOVE ? above : Math.max(above, bottom - row.bottom);
  return {
    boundary: {
      x: timeline.left,
      y: timeline.top,
      width: timeline.width,
      height: Math.max(0, bottom - timeline.top),
    },
    maxHeight: Math.max(0, Math.min(MAX_HEIGHT, room - CHROME)),
  };
}
