import type { DesktopRuntimeStatus } from "../../../../../src/desktop/contract";
import { useDesktopState } from "../../state/desktop-store";

type DotClass = "ok" | "busy" | "danger" | "muted";

function componentStatus(label: string, value: string): { label: string; value: string; dot: DotClass } {
  const dot: DotClass =
    value === "ready" || value === "connected"
      ? "ok"
      : value === "starting" || value === "connecting" || value === "busy"
        ? "busy"
        : value === "failed"
          ? "danger"
          : "muted";
  return { label, value, dot };
}

export function RuntimeStrip({ runtime }: { runtime: DesktopRuntimeStatus | null }) {
  if (!runtime) {
    return <span className="qdb-runtime-item" data-testid="runtime-empty">Runtime not connected</span>;
  }
  const items = [
    componentStatus("Server", runtime.projectServer),
    componentStatus("Agent", runtime.agent),
    componentStatus("Kernel", runtime.kernel),
    componentStatus("InstrMCP", runtime.instrMcp),
  ];
  return (
    <div className="qdb-runtime-strip" data-testid="runtime-strip">
      {items.map((item) => (
        <span key={item.label} className="qdb-runtime-item" data-testid={`runtime-${item.label.toLowerCase()}`}>
          <span className={`qdb-dot qdb-dot--${item.dot}`} />
          {item.label} {item.value}
        </span>
      ))}
      {runtime.safetyLock && (
        <span className="qdb-runtime-lock" data-testid="runtime-safety-lock">
          Safety lock — hardware writes blocked
        </span>
      )}
    </div>
  );
}

export function TopBarRuntime() {
  const { runtime } = useDesktopState();
  return <RuntimeStrip runtime={runtime} />;
}
