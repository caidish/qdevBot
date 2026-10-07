import { useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { useDesktopState, useDesktopStore, type FloatingWindowId } from "../../state/desktop-store";

/**
 * Floating window chrome: draggable by its header, resizable from the corner,
 * minimizable to its title bar, closable. Position/size live in the store so
 * windows keep their geometry across re-renders and panel toggles.
 */
export function FloatingWindow({
  id,
  title,
  subtitle,
  children,
  testId,
}: {
  id: FloatingWindowId;
  title: string;
  subtitle?: string;
  children: ReactNode;
  testId: string;
}) {
  const store = useDesktopStore();
  const { windows } = useDesktopState();
  const window = windows[id];
  const invokerRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{ offsetX: number; offsetY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; width: number; height: number } | null>(null);
  const restoredGeometryRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);

  useEffect(() => {
    if (window.open && document.activeElement instanceof HTMLElement) invokerRef.current = document.activeElement;
  }, [window.open]);

  if (!window.open) return null;

  const onHeaderPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    dragRef.current = { offsetX: event.clientX - window.x, offsetY: event.clientY - window.y };
    const target = event.currentTarget as HTMLElement;
    if (typeof target.setPointerCapture === "function") {
      target.setPointerCapture(event.pointerId);
    }
  };
  const onHeaderPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    store.moveWindow(id, Math.max(8, event.clientX - drag.offsetX), Math.max(48, event.clientY - drag.offsetY));
  };
  const onHeaderPointerUp = () => {
    dragRef.current = null;
  };
  const endDrag = () => {
    // pointercancel / lostpointercapture: always release both drag states.
    dragRef.current = null;
    resizeRef.current = null;
  };

  const onResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    resizeRef.current = { startX: event.clientX, startY: event.clientY, width: window.width, height: window.height };
    const target = event.currentTarget as HTMLElement;
    if (typeof target.setPointerCapture === "function") {
      target.setPointerCapture(event.pointerId);
    }
    event.stopPropagation();
  };
  const onResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const resize = resizeRef.current;
    if (!resize) return;
    store.resizeWindow(
      id,
      resize.width + (event.clientX - resize.startX),
      resize.height + (event.clientY - resize.startY),
    );
  };
  const onResizePointerUp = () => {
    resizeRef.current = null;
  };

  return (
    <section
      className={`qdb-float${window.minimized ? " qdb-float--minimized" : ""}`}
      style={{ left: window.x, top: window.y, width: window.width, height: window.minimized ? undefined : window.height }}
      role="dialog"
      aria-label={title}
      aria-hidden={!window.open}
      data-testid={testId}
    >
      <div
        className="qdb-float-head"
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        data-testid={`${testId}-head`}
      >
        <div className="qdb-float-title">
          <b>{title}</b>
          {subtitle && <span className="qdb-float-sub">{subtitle}</span>}
        </div>
        <button
          className="qdb-icon-button"
          onClick={() => {
            if (restoredGeometryRef.current) {
              const restored = restoredGeometryRef.current;
              restoredGeometryRef.current = null;
              store.moveWindow(id, restored.x, restored.y);
              store.resizeWindow(id, restored.width, restored.height);
              return;
            }
            restoredGeometryRef.current = { x: window.x, y: window.y, width: window.width, height: window.height };
            store.moveWindow(id, 8, 48);
            store.resizeWindow(id, Math.max(520, globalThis.innerWidth - 16), Math.max(360, globalThis.innerHeight - 56));
          }}
          aria-label={restoredGeometryRef.current ? `Restore ${title} size` : `Maximize ${title}`}
          data-testid={`${testId}-maximize`}
        >
          {restoredGeometryRef.current ? "❐" : "□"}
        </button>
        <button
          className="qdb-icon-button"
          onClick={() => store.minimizeWindow(id)}
          aria-label={window.minimized ? `Restore ${title}` : `Minimize ${title}`}
          data-testid={`${testId}-minimize`}
        >
          {window.minimized ? "▢" : "–"}
        </button>
        <button
          className="qdb-icon-button"
          onClick={() => {
            store.closeWindow(id);
            invokerRef.current?.focus();
          }}
          aria-label={`Close ${title}`}
          data-testid={`${testId}-close`}
        >
          ×
        </button>
      </div>
      {!window.minimized && (
        <>
          <div className="qdb-float-body">{children}</div>
          <div
            className="qdb-float-resize"
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerUp}
            onPointerCancel={onResizePointerUp}
            onLostPointerCapture={onResizePointerUp}
            aria-hidden="true"
            data-testid={`${testId}-resize`}
          />
        </>
      )}
    </section>
  );
}
