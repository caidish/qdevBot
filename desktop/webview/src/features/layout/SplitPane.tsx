import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

const MIN_RATIO = 0.3;
const MAX_RATIO = 0.75;
const STEP = 0.02;

/**
 * Agent ⟷ right-workspace splitter. Pointer-drag, full keyboard control
 * (arrows adjust, Home/End collapse edges, Enter toggles collapse), and a
 * collapse/restore button. Ratio and collapse persist across reloads.
 */
export function SplitPane({ left, right }: { left: ReactNode; right: ReactNode }) {
  const store = useDesktopStore();
  const { splitRatio, rightCollapsed } = useDesktopState();
  const dragRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Focus management: move focus ONLY on a real collapse/restore transition
  // — never steal it on the initial mount.
  const previousCollapsed = useRef(rightCollapsed);
  useEffect(() => {
    if (previousCollapsed.current === rightCollapsed) return;
    previousCollapsed.current = rightCollapsed;
    if (rightCollapsed) {
      toggleRef.current?.focus();
    } else {
      dividerRef.current?.focus();
    }
  }, [rightCollapsed]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    dragRef.current = true;
    const target = event.currentTarget as HTMLElement;
    if (typeof target.setPointerCapture === "function") {
      target.setPointerCapture(event.pointerId);
    }
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || !containerRef.current) return;
    const bounds = containerRef.current.getBoundingClientRect();
    const ratio = (event.clientX - bounds.left) / bounds.width;
    store.setSplitRatio(Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)));
  };
  const onPointerUp = () => {
    dragRef.current = false;
  };
  const endDrag = () => {
    // pointercancel / lostpointercapture: always release the drag state.
    dragRef.current = false;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      store.setSplitRatio(Math.max(MIN_RATIO, splitRatio - STEP));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      store.setSplitRatio(Math.min(MAX_RATIO, splitRatio + STEP));
    } else if (event.key === "Home") {
      event.preventDefault();
      store.setSplitRatio(MIN_RATIO);
    } else if (event.key === "End") {
      event.preventDefault();
      store.setSplitRatio(MAX_RATIO);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      store.toggleRightCollapsed();
    }
  };

  const percent = Math.round(splitRatio * 100);
  const toggle = useCallback(() => store.toggleRightCollapsed(), [store]);

  return (
    <div className="qdb-split" ref={containerRef} data-testid="split-pane">
      <div className="qdb-split-left" style={{ width: rightCollapsed ? "100%" : `${percent}%` }}>
        {left}
      </div>
      <button
        ref={toggleRef}
        className="qdb-split-toggle"
        onClick={toggle}
        aria-label={rightCollapsed ? "Restore notebook pane" : "Collapse notebook pane"}
        data-testid="split-toggle"
      >
        {rightCollapsed ? "◂" : "▸"}
      </button>
      {!rightCollapsed && (
        <>
          <div
            ref={dividerRef}
            className="qdb-split-divider"
            role="separator"
            aria-orientation="vertical"
            aria-label="Adjust Agent and notebook widths"
            aria-valuenow={percent}
            aria-valuemin={Math.round(MIN_RATIO * 100)}
            aria-valuemax={Math.round(MAX_RATIO * 100)}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onKeyDown={onKeyDown}
            onDoubleClick={toggle}
            data-testid="split-divider"
          />
          <div className="qdb-split-right" style={{ width: `${100 - percent}%` }}>
            {right}
          </div>
        </>
      )}
    </div>
  );
}
