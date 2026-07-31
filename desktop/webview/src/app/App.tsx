import { useEffect } from "react";
import { SafetyStrip } from "../features/safety/SafetyStrip";
import { RecoveryBanner, SafetyLockBanner } from "../features/safety/SafetyBanners";
import { SettingsScreen } from "../features/settings/SettingsScreen";
import { Toasts } from "../features/status/Toasts";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { useDesktopState, useDesktopStore } from "../state/desktop-store";
import { WorkspaceScreen } from "./WorkspaceScreen";

export function App() {
  const { screen, deepLinkSafeState } = useDesktopState();
  const store = useDesktopStore();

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
