/** Minimal modal: backdrop, ESC, focus, click-outside. No dependencies. */

import { useEffect, useRef, type ReactNode } from 'react'

/** Modal props. */
export interface ModalProps {
  /** Heading text, also the dialog's accessible name. */
  title: string
  /** Accessible label for the close control. */
  closeLabel: string
  /** Close request (ESC, backdrop click, close button). */
  onClose: () => void
  /** Dialog content. */
  children: ReactNode
  /** Optional action row pinned under the content. */
  footer?: ReactNode
  /** Width hint in pixels (defaults to the sheet's 720). */
  width?: number
  /** Block X / Esc / backdrop dismissal while an operation is in flight. */
  closeDisabled?: boolean
}

/**
 * Render one dialog over the console page.
 *
 * @param props - title, close handler, content.
 * @returns the overlay + panel.
 */
export function Modal({ title, closeLabel, onClose, children, footer, width, closeDisabled = false }: ModalProps): ReactNode {
  const panel = useRef<HTMLDivElement | null>(null)
  // Callers pass an inline arrow for `onClose`, so its identity changes on
  // every render. Keeping it in a ref lets the listeners stay mounted for the
  // dialog's whole life instead of being torn down and re-attached per render.
  const close = useRef(onClose)
  close.current = onClose
  // Read through a ref so the mount-only key listener sees the latest lock
  // without being torn down and reattached on every render.
  const locked = useRef(closeDisabled)
  locked.current = closeDisabled

  // Mount only: take focus once. Re-running this on every render (the old
  // `[onClose]` dependency) pulled focus back to the panel while the user was
  // typing in a field inside the dialog, so every keystroke lost the caret.
  useEffect(() => {
    panel.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !locked.current) close.current()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [])

  return (
    <div
      className="dmcp-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !closeDisabled) onClose() }}
    >
      <div
        className="dmcp-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={panel}
        style={width === undefined ? undefined : { maxWidth: `${width}px` }}
      >
        <header className="dmcp-modal-head">
          <h3 className="dmcp-modal-title">{title}</h3>
          <button
            type="button"
            className="dmcp-iconbtn"
            aria-label={closeLabel}
            title={closeLabel}
            disabled={closeDisabled}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="dmcp-modal-body">{children}</div>
        {footer === undefined ? null : <footer className="dmcp-modal-foot">{footer}</footer>}
      </div>
    </div>
  )
}
