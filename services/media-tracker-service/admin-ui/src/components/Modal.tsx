import { useEffect, useId, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';

export interface ModalProps {
  open: boolean;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  /** Receives focus when the dialog opens; defaults to the dialog panel itself. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Receives focus on close when the element that opened the dialog is no longer
   * in the document (for example the row of an item that was just deleted).
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/** The application root from `index.html`; the dialog is portaled outside it. */
const APP_ROOT_ID = 'root';

const TABBABLE_SELECTOR =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [tabindex]';

/** Enabled, rendered elements of the panel that Tab can reach, in document order. */
function tabbableElements(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0,
  );
}

function follows(reference: Node, other: Node): boolean {
  return (reference.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** Puts focus back on the last focused control of the panel, or on the panel itself. */
function refocusPanel(panel: HTMLElement, lastFocused: HTMLElement | null): void {
  if (lastFocused !== null && panel.contains(lastFocused) && !lastFocused.matches(':disabled')) {
    lastFocused.focus();
  } else {
    panel.focus();
  }
}

/**
 * Small accessible modal used for destructive confirmations.
 *
 * While it is open the app behind it is `inert` and `aria-hidden`, and Tab /
 * Shift+Tab wrap between the first and last enabled controls of the panel.
 * Escape and the backdrop close it unless an async action is busy. Focus starts
 * on `initialFocusRef` (default: the panel) and returns on close to the element
 * that opened the dialog, or to `returnFocusRef` when that element is gone.
 */
export function Modal({
  open,
  title,
  children,
  footer,
  onClose,
  busy = false,
  initialFocusRef,
  returnFocusRef,
}: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  // The open/close effect depends on `open` only and reads the other props from
  // here: re-running it when `busy` toggles during an async action would run its
  // cleanup, which restores focus and scrolling while the dialog is still open.
  const latestRef = useRef({ onClose, busy, initialFocusRef, returnFocusRef });

  useEffect(() => {
    latestRef.current = { onClose, busy, initialFocusRef, returnFocusRef };
  });

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || panel === null) return;

    const previouslyFocused = document.activeElement;
    const previousOverflow = document.body.classList.contains('overflow-hidden');
    document.body.classList.add('overflow-hidden');

    // Move focus in before hiding the background, so `aria-hidden` never covers
    // the element that still holds focus.
    latestRef.current.initialFocusRef?.current?.focus();
    if (!panel.contains(document.activeElement)) panel.focus();

    const root = document.getElementById(APP_ROOT_ID);
    const rootWasInert = root?.hasAttribute('inert') ?? false;
    const rootAriaHidden = root?.getAttribute('aria-hidden') ?? null;
    root?.setAttribute('inert', '');
    root?.setAttribute('aria-hidden', 'true');

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;

      if (event.key === 'Escape') {
        if (!latestRef.current.busy) {
          event.preventDefault();
          latestRef.current.onClose();
        }
        return;
      }
      if (event.key !== 'Tab') return;

      const tabbable = tabbableElements(panel);
      const first = tabbable[0];
      const last = tabbable[tabbable.length - 1];
      if (first === undefined || last === undefined) {
        // Nothing to reach, for example while every button is disabled.
        event.preventDefault();
        panel.focus();
        return;
      }

      const active = document.activeElement;
      const index = active instanceof HTMLElement ? tabbable.indexOf(active) : -1;
      if (index === -1) {
        // Focus is outside the panel, on the panel itself, or on an element Tab
        // cannot reach (such as a button disabled while busy): move it in.
        event.preventDefault();
        let target: HTMLElement;
        if (active === null || !panel.contains(active)) {
          target = event.shiftKey ? last : first;
        } else if (event.shiftKey) {
          target = tabbable.findLast((element) => follows(element, active)) ?? last;
        } else {
          target = tabbable.find((element) => follows(active, element)) ?? first;
        }
        target.focus();
        return;
      }

      if (event.shiftKey && index === 0) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && index === tabbable.length - 1) {
        event.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (event: FocusEvent): void => {
      if (event.target instanceof Node && !panel.contains(event.target)) {
        refocusPanel(panel, lastFocusedRef.current);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      if (root !== null) {
        if (!rootWasInert) root.removeAttribute('inert');
        if (rootAriaHidden === null) root.removeAttribute('aria-hidden');
        else root.setAttribute('aria-hidden', rootAriaHidden);
      }
      if (!previousOverflow) document.body.classList.remove('overflow-hidden');
      lastFocusedRef.current = null;

      // Restore focus only after `inert` is gone: focusing an inert element is a no-op.
      if (
        previouslyFocused instanceof HTMLElement &&
        previouslyFocused !== document.body &&
        previouslyFocused.isConnected
      ) {
        previouslyFocused.focus();
      } else {
        latestRef.current.returnFocusRef?.current?.focus();
      }
    };
  }, [open]);

  // A control disabled while busy can drop focus to <body>; once the action has
  // finished, put focus back where it was inside the panel.
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || busy || panel === null || panel.contains(document.activeElement)) return;
    refocusPanel(panel, lastFocusedRef.current);
  }, [open, busy]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/70 sm:items-center sm:p-4"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // Keep focus in the panel instead of letting the backdrop blur it.
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onFocus={(event) => {
          if (event.target instanceof HTMLElement) lastFocusedRef.current = event.target;
        }}
        className="w-full max-w-md rounded-t-2xl border border-slate-200 bg-white p-5 shadow-xl outline-none dark:border-slate-800 dark:bg-slate-900 sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id={titleId} className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {title}
          </h2>
          <button
            type="button"
            className="btn-icon -mr-2 -mt-2 h-10 w-10"
            aria-label="Close dialog"
            onClick={onClose}
            disabled={busy}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="h-5 w-5"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <div className="mt-3 text-sm text-slate-600 dark:text-slate-300">{children}</div>

        {footer !== undefined && (
          <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{footer}</div>
        )}
      </div>
    </div>,
    document.body,
  );
}
