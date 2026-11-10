import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { CopyableBlockquote } from "./CopyableBlockquote";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

// Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
function withoutAsyncClipboard() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
  return {
    execCommand,
    [Symbol.dispose]() {
      execCommand.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
      if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
    },
  };
}

describe("markdown copy without the async clipboard", () => {
  it("copies a code block through the execCommand fallback", async () => {
    await using screen = await render(
      <MarkdownCodeBlock
        code="echo hi"
        language="sh"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>echo hi</code>
        </pre>
      </MarkdownCodeBlock>,
      // The block renders no links and reads no route.
      { router: false },
    );
    using clipboard = withoutAsyncClipboard();

    await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(clipboard.execCommand).toHaveBeenCalledWith("copy");
  });
});

describe("quote copy", () => {
  it("copies the quote's Markdown and rich HTML, without its own button", async () => {
    await using screen = await render(
      <CopyableBlockquote>
        <p>
          Ship it on <strong>Monday</strong>.
        </p>
      </CopyableBlockquote>,
      // The quote renders no links and reads no route.
      { router: false },
    );
    const write = vi.fn<(items: ClipboardItem[]) => Promise<void>>().mockResolvedValue();
    using _clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
      write,
      writeText: vi.fn(),
    } as unknown as Clipboard);

    await userEvent.click(screen.getByRole("button", { name: "Copy quote" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    const item = write.mock.calls[0]?.[0][0];
    expect(await (await item?.getType("text/plain"))?.text()).toBe("Ship it on **Monday**.");
    const html = await (await item?.getType("text/html"))?.text();
    expect(html).toContain("<strong>Monday</strong>");
    expect(html).not.toContain("button");
  });

  it("gives a chat quote its button, and the copy keeps inline code backticks", async () => {
    await using screen = await render(
      <ChatMarkdown
        cwd={undefined}
        text={"> Verify on `fit` only.\n>\n> - Match on `distinct_id`."}
      />,
    );
    const write = vi.fn<(items: ClipboardItem[]) => Promise<void>>().mockResolvedValue();
    using _clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
      write,
      writeText: vi.fn(),
    } as unknown as Clipboard);

    await userEvent.click(screen.getByRole("button", { name: "Copy quote" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    const item = write.mock.calls[0]?.[0][0];
    expect(await (await item?.getType("text/plain"))?.text()).toBe(
      "Verify on `fit` only.\n\n- Match on `distinct_id`.",
    );
  });
});
