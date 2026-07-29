import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

export function Toasts() {
  const { toasts } = useDesktopState();
  const store = useDesktopStore();
  if (toasts.length === 0) return null;
  return (
    <div className="qdb-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`qdb-toast qdb-toast--${toast.severity}`} data-testid={`toast-${toast.severity}`}>
          <span className="qdb-toast-bar" />
          <div className="qdb-toast-body">
            <div className="qdb-toast-title">{toast.title}</div>
            {toast.body && <div className="qdb-toast-text">{toast.body}</div>}
          </div>
          <button
            className="qdb-toast-close"
            aria-label="Dismiss notification"
            onClick={() => store.dismissToast(toast.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
