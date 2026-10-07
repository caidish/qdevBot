import { useCallback, useEffect, useRef, type KeyboardEvent } from "react";

const FOCUSABLE = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  '[tabindex="0"]',
].join(",");

export function useModalFocusTrap<T extends HTMLElement>(onClose: () => void) {
  const dialogRef = useRef<T | null>(null);
  const returnFocusRef = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);

  useEffect(() => () => returnFocusRef.current?.focus(), []);

  const onKeyDown = useCallback((event: KeyboardEvent<T>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])]
      .filter((control) => control.getClientRects().length > 0 && control.getAttribute("aria-hidden") !== "true");
    if (controls.length === 0) return;
    const first = controls[0]!;
    const last = controls.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, [onClose]);

  return { dialogRef, onKeyDown };
}
