import { useEffect } from "react";
import { SettingsScreen } from "../features/settings/SettingsScreen";
import { Toasts } from "../features/status/Toasts";
import { WelcomeScreen } from "../features/welcome/WelcomeScreen";
import { useDesktopState, useDesktopStore } from "../state/desktop-store";
import { WorkspaceScreen } from "./WorkspaceScreen";

export function App() {
  const { screen } = useDesktopState();
  const store = useDesktopStore();

  // PRD launch restore: reopen the last available Project, else Welcome.
  useEffect(() => {
    void store.bootstrap();
  }, [store]);

  return (
    <>
      {screen === "welcome" && <WelcomeScreen />}
      {screen === "settings" && <SettingsScreen />}
      {screen === "workspace" && <WorkspaceScreen />}
      <Toasts />
    </>
  );
}
