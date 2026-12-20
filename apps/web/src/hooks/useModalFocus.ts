import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function focusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    // Controls may be disabled through a fieldset without an attribute of their own.
    .filter((element) => !element.hidden && !element.matches(":disabled") && element.getClientRects().length > 0);
}

export function useModalFocus<T extends HTMLElement>(
  open: boolean,
  containerRef: RefObject<T | null>,
  onClose: () => void,
) {
  const closeRef = useRef(onClose);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const restoreFrame = useRef<number | null>(null);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const currentContainer = containerRef.current;
    if (!currentContainer) return undefined;
    const container: T = currentContainer;

    // A rapid reopen (including StrictMode's setup/cleanup/setup) invalidates the previous return.
    if (restoreFrame.current !== null) {
      window.cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = null;
    }
    if (!container.contains(document.activeElement)) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const frame = window.requestAnimationFrame(() => {
      // A fast keyboard selection inside a portal takes precedence over initial focus.
      // Native showModal() places focus itself before our explicit target is applied.
      if (!(container instanceof HTMLDialogElement) && container.contains(document.activeElement)) return;
      const explicitInitial = container.querySelector<HTMLElement>("[autofocus], [data-autofocus]");
      if (explicitInitial) {
        explicitInitial.focus();
        return;
      }
      if (container.contains(document.activeElement)) return;
      const initial = focusableElements(container)[0] ?? container;
      initial.focus();
    });

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = focusableElements(container);
      if (focusable.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable.at(-1) ?? first;
      if (document.activeElement === container || document.activeElement === document.body) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      const returnTarget = returnFocusRef.current;
      restoreFrame.current = window.requestAnimationFrame(() => {
        restoreFrame.current = null;
        // A navigation action can already have moved focus to the new page.
        const current = document.activeElement;
        if (returnTarget?.isConnected && (!current || current === document.body || container.contains(current))) {
          returnTarget.focus();
        }
      });
    };
  }, [containerRef, open]);
}
