import { useEffect } from "react";
import { SafetyStrip } from "../features/safety/SafetyStrip";
import { CorrectedStationRecoveryBanner, RecoveryBanner, SafetyLockBanner } from "../features/safety/SafetyBanners";
import { SettingsScreen } from "../features/settings/SettingsScreen";
import { Toasts } from "../features/status/Toasts";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { useDesktopState, useDesktopStore } from "../state/desktop-store";
import { WorkspaceScreen } from "./WorkspaceScreen";

export function App() {
  const { screen, deepLinkSafeState } = useDesktopState();
  const store = useDesktopStore();

  // The Code OSS webview permits form events so React onSubmit handlers work,
  // but QDevBot never performs native form navigation. Cancel every native
  // submit before application handlers run and disable the event-bypassing
  // HTMLFormElement.submit() API. Product forms can only reach the adapter via
  // the typed Desktop RPC client; CSP form-action 'none' remains a second wall.
  useEffect(() => {
    if (typeof document === "undefined" || typeof HTMLFormElement === "undefined") return;
    const preventNavigation = (event: SubmitEvent) => event.preventDefault();
    document.addEventListener("submit", preventNavigation, true);
    const descriptor = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "submit");
    const blockedSubmit = function (): never {
      throw new DOMException("Native form navigation is disabled in QDevBot Desktop.", "SecurityError");
    };
    if (descriptor) {
      Object.defineProperty(HTMLFormElement.prototype, "submit", { ...descriptor, value: blockedSubmit });
    }
    return () => {
      document.removeEventListener("submit", preventNavigation, true);
      if (descriptor && HTMLFormElement.prototype.submit === blockedSubmit) {
        Object.defineProperty(HTMLFormElement.prototype, "submit", descriptor);
      }
    };
  }, []);

  // PRD launch restore: reopen the last available Project, else Welcome.
  useEffect(() => {
    void store.bootstrap();
  }, [store]);

  // Re-clamp open floating windows on viewport changes; cleaned up with the
  // effect so nothing leaks across stores or reloads.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => store.reclampWindows({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [store]);

  return (
    <div className="qdb-root">
      <SafetyStrip />
      <SafetyLockBanner />
      <CorrectedStationRecoveryBanner />
      <RecoveryBanner />
      {deepLinkSafeState ? (
        <main className="qdb-deep-link-safe-state" data-testid="deep-link-safe-state">
          <div className="qdb-deep-link-safe-card">
            <span className="qdb-eyebrow">Protected navigation</span>
            <h1>{deepLinkSafeState === "invalid-link" ? "This link is not valid" : "This QDevBot item was not found"}</h1>
            <p>QDevBot stayed in a safe state. No Project, Experiment, Session, command, or filesystem path was changed.</p>
            <button className="qdb-button qdb-button--primary" onClick={store.dismissDeepLinkSafeState}>Return to QDevBot</button>
          </div>
        </main>
      ) : (
        <>
          {screen === "welcome" && <WelcomeScreen />}
          {screen === "settings" && <SettingsScreen />}
          {screen === "workspace" && <WorkspaceScreen />}
        </>
      )}
      <Toasts />
    </div>
  );
}
