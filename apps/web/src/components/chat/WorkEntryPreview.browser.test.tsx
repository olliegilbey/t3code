import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function v2Item(type: string, fields: Record<string, unknown>) {
  const id = (fields.id as string | undefined) ?? type;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: id,
    item: {
      id,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type,
      ...fields,
    },
  } as never;
}

it("previews a collapsed tool row on hover, clear of the newest messages and the composer", async () => {
  const command = (id: string) =>
    `cd /repo/${id} && ${"perl -e 'alarm 50; exec @ARGV' uv run --quiet python3 read.py; ".repeat(12)}echo end-of-${id}`;
  const entry = (id: string) =>
    ({
      id,
      kind: "work",
      createdAt: CREATED_AT,
      entry: {
        id,
        createdAt: CREATED_AT,
        label: `Run ${id}`,
        toolTitle: `Run ${id}`,
        tone: "tool",
        itemType: "command_execution",
        command: command(id),
        projectedItem: v2Item("command_execution", {
          id,
          title: `Run ${id}`,
          input: command(id),
          output: `output-of-${id}`,
          exitCode: 0,
        }),
      },
    }) as unknown as Entry;
  const reply = {
    id: "entry-reply",
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make("reply"),
      role: "assistant",
      text: "Paragraph.\n\n".repeat(16),
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  } as Entry;
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px;";
  await using screen = await render(
    <>
      <div style={{ height: 1000 }}>
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[entry("first"), reply, entry("last")]}
        />
      </div>
      <div data-chat-composer-stack="true" style={{ height: 200 }} />
    </>,
    { container },
  );
  const preview = () => document.querySelector<HTMLElement>("[data-work-entry-preview]");
  const row = (id: string) =>
    screen.container.querySelector<HTMLElement>(`[data-work-entry-id="${id}"]`)!;
  await vi.waitFor(() => expect(row("last")).not.toBeNull());

  await userEvent.hover(row("last"));
  await vi.waitFor(() => {
    expect(preview()?.textContent).toContain("end-of-last");
    expect(preview()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      row("last").getBoundingClientRect().top,
    );
  });
  // The whole command shows, with no control that a pointer could not reach.
  expect(preview()!.textContent).not.toContain("Show more");
  expect(preview()!.scrollHeight).toBeLessThanOrEqual(preview()!.clientHeight + 1);

  // The first row has no room above it, so its preview opens below, still off the composer.
  await userEvent.hover(row("first"));
  await vi.waitFor(() => {
    expect(preview()?.textContent).toContain("end-of-first");
    const bounds = preview()!.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(row("first").getBoundingClientRect().bottom);
    expect(bounds.bottom).toBeLessThanOrEqual(
      screen.container.querySelector("[data-chat-composer-stack]")!.getBoundingClientRect().top,
    );
  });

  await userEvent.click(row("first"));
  await vi.waitFor(() => expect(preview()).toBeNull());
  expect(row("first").textContent).toContain("end-of-first");
});
