// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDialogA11y } from "./useDialogA11y";

afterEach(cleanup);

function Dialog({ onClose }: { onClose: () => void }) {
  const ref = useDialogA11y<HTMLDivElement>(onClose);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Test dialog">
      <button>First</button>
      <button>Middle</button>
      <button>Last</button>
    </div>
  );
}

function AutoFocusDialog({ onClose }: { onClose: () => void }) {
  const ref = useDialogA11y<HTMLDivElement>(onClose);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Auto focus dialog">
      <button>Close</button>
      <input autoFocus aria-label="Name" />
    </div>
  );
}

describe("useDialogA11y", () => {
  it("moves focus into the panel on mount and restores it on unmount", () => {
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(<Dialog onClose={() => undefined} />);
    expect(document.activeElement).toBe(screen.getByText("First"));

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(<Dialog onClose={onClose} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("wraps Tab and Shift+Tab inside the panel", () => {
    render(<Dialog onClose={() => undefined} />);
    const first = screen.getByText("First");
    const last = screen.getByText("Last");

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("keeps a field autoFocused inside the panel and still restores the opener", () => {
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(<AutoFocusDialog onClose={() => undefined} />);
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("lets an open dropdown consume Escape before the dialog closes", () => {
    const onClose = vi.fn();
    render(<Dialog onClose={onClose} />);
    const pop = document.createElement("div");
    pop.className = "glass-pop";
    document.body.appendChild(pop);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    pop.remove();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
