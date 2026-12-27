import { useEffect, useRef, type KeyboardEvent, type RefObject, type SyntheticEvent } from 'react';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keeps the keyboard inside an open modal dialog, which the plugin page needs: Cloudroom listens
 * for Escape above the plugin and would leave the page, and with few focusable elements Chrome
 * moves Tab out to the page or the browser. Tab and Shift+Tab wrap inside the dialog; Escape is
 * caught on window in the capture phase, before Cloudroom's listeners, wherever focus is (on body
 * after a backdrop click, say), and closes the dialog unless `busy`. Returns the dialog's handlers.
 */
export function useDialogContainment(dialog: RefObject<HTMLDialogElement | null>, open: boolean, close: () => void, busy = false) {
  // Read by the window-level catcher, which outlives a render.
  const busyNow = useRef(busy);
  busyNow.current = busy;
  const closeNow = useRef(close);
  closeNow.current = close;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A confirmation sheet above an editor owns Escape.
      const openDialogs = document.querySelectorAll('dialog[open]');
      if (openDialogs[openDialogs.length - 1] !== dialog.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!busyNow.current) closeNow.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key === 'Tab') {
      const items = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey ? at === first || !dialog.current?.contains(at) : at === last || !dialog.current?.contains(at)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
      return;
    }
    // The window catcher handles Escape first; this stays for safety.
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (!busyNow.current) closeNow.current();
  };
  // Any other close request (such as a back gesture): the same rule.
  const onCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    if (!busyNow.current) closeNow.current();
  };
  return { onKeyDown, onCancel };
}
