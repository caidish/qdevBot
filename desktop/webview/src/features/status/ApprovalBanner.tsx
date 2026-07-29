import { useDesktopState } from "../../state/desktop-store";
import { redactValue } from "../../state/redact";

/**
 * Approval mirror (PRD): Desktop displays pending consent state; the actual
 * grant stays inside the embedded JupyterLab's InstrMCP consent dialog.
 * Display-only — never an approve button here.
 */
export function ApprovalBanner() {
  const { harness } = useDesktopState();
  const approval = harness?.approval;
  if (!approval?.pending) return null;
  const redacted = redactValue("summary", approval.summary);
  const summary = typeof redacted === "string" && redacted !== "•••"
    ? redacted
    : "The Agent is waiting for InstrMCP consent in the embedded JupyterLab.";
  return (
    <div className="qdb-approval-banner" role="status" data-testid="approval-banner">
      <span className="qdb-approval-tag">Approval pending</span>
      <span data-testid="approval-summary">
        {summary}
      </span>
      {approval.sessionScopedAlwaysAllow && <span className="qdb-tag">Always Allow · this session only</span>}
    </div>
  );
}
