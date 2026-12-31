import { useLayoutEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "details > summary",
  "[contenteditable='true']",
  "[tabindex]",
].join(",");

function focusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      !element.closest("[inert], [hidden]") &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== "hidden",
  );
}

export function useModalFocus<T extends HTMLElement>(
  open: boolean,
  containerRef: RefObject<T | null>,
  onClose: () => void,
) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!open || !element) return;
    const container: HTMLElement = element;
    const nativeDialog = container instanceof HTMLDialogElement ? container : null;
    const returnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (nativeDialog && !nativeDialog.open) nativeDialog.showModal();

    // Focus before paint. A later frame could interrupt input in the next field.
    const initial = container.querySelector<HTMLElement>("[autofocus], [data-autofocus]");
    if (initial) initial.focus();
    if (!container.contains(document.activeElement)) (focusableElements(container)[0] ?? container).focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const active = document.activeElement;
      const activeModal = active?.closest("dialog[open], [role='dialog'][aria-modal='true']");
      if (activeModal && activeModal !== container) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = focusableElements(container);
      const first = focusable[0] ?? container;
      const last = focusable.at(-1) ?? container;
      if (!focusable.length || active === container || !container.contains(active) || (event.shiftKey ? active === first : active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      const restore = container.contains(document.activeElement) || document.activeElement === document.body;
      if (nativeDialog?.open) nativeDialog.close();
      if (restore && returnTarget?.isConnected && !container.contains(returnTarget)) {
        returnTarget.focus({ preventScroll: true });
      }
    };
  }, [containerRef, open]);
}
