import { useEffect, useRef } from "react";

/**
 * Keyboard and focus behaviour shared by every modal in the app.
 *
 * Modals mount only while they are open, so the hook runs one effect: move
 * focus into the panel, keep Tab inside it, close on Escape and put focus back
 * where it came from when the panel unmounts. Style and markup stay with the
 * modal — this only supplies the behaviour, so a bespoke sheet keeps its look.
 *
 * The close callback is read through a ref so an inline `() => setOpen(false)`
 * does not tear the listeners down and re-run focus on every parent render.
 */
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Panels currently mounted, in opening order. Only the topmost one reacts to
 *  Escape/Tab, so a dialog opened from inside another dialog owns the keyboard
 *  instead of both closing at once. */
const openPanels: HTMLElement[] = [];

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true",
  );
}

/**
 * Keep Tab inside `panel`. Returns true when the key was handled, so a caller
 * that owns its own Escape/outside-click handling (the notification sheet) can
 * share the trap without adopting the whole hook.
 */
export function trapTabKey(panel: HTMLElement, event: KeyboardEvent): boolean {
  if (event.key !== "Tab") return false;
  const items = focusableIn(panel);
  if (items.length === 0) {
    event.preventDefault();
    panel.focus({ preventScroll: true });
    return true;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!panel.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
  return true;
}

export function useDialogA11y<T extends HTMLElement = HTMLDivElement>(
  onClose: () => void,
  active = true,
) {
  const panelRef = useRef<T | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Captured during render: by the time the effect runs a child's autoFocus
  // has already moved focus into the panel, and the opener would be lost.
  const openerRef = useRef<HTMLElement | null>(null);
  if (
    active &&
    openerRef.current === null &&
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
  ) {
    openerRef.current = document.activeElement;
  }

  useEffect(() => {
    if (!active) return;
    const panel = panelRef.current;
    if (!panel) return;

    const focusFirst = () => {
      const preferred = panel.querySelector<HTMLElement>("[data-autofocus]");
      if (preferred) {
        preferred.focus({ preventScroll: true });
        return;
      }
      // Keep the field a child's autoFocus already chose.
      const current = document.activeElement;
      if (
        current instanceof HTMLElement &&
        current !== panel &&
        panel.contains(current)
      ) {
        return;
      }
      const target = focusableIn(panel)[0] ?? panel;
      target.focus({ preventScroll: true });
    };
    focusFirst();
    openPanels.push(panel);

    const onKeyDown = (event: KeyboardEvent) => {
      if (openPanels[openPanels.length - 1] !== panel) return;
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        // An open dropdown or calendar inside the panel consumes Escape first.
        if (document.querySelector(".glass-pop")) return;
        event.preventDefault();
        closeRef.current();
        return;
      }
      trapTabKey(panel, event);
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const at = openPanels.indexOf(panel);
      if (at >= 0) openPanels.splice(at, 1);
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [active]);

  return panelRef;
}
