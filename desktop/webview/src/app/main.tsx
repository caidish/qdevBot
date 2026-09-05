/**
 * Production webview entry (extension host). VS Code host transport only —
 * if the VS Code API is missing or acquisition fails, the app renders an
 * explicit fatal screen and NEVER falls back to a mock. Development uses
 * dev.tsx (Vite dev server), which is the only place the mock exists.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../design/app.css";
import { DesktopClient } from "../transport/client";
import { DesktopStore, StoreProvider } from "../state/desktop-store";
import { createVsCodeTransport, type NativeNavigationState } from "../transport/vscode";
import { App } from "./App";

function renderFatal(message: string): void {
  createRoot(document.getElementById("root")!).render(
    <div className="qdb-center-page">
      <div className="qdb-home">
        <h1 className="qdb-home-title">QDevBot Desktop could not start</h1>
        <p className="qdb-error-text" role="alert" data-testid="boot-fatal">
          {message}
        </p>
      </div>
    </div>,
  );
}

try {
  const transport = createVsCodeTransport();
  const store = new DesktopStore(new DesktopClient(transport));
  let lastNativeNavigationState: NativeNavigationState | undefined;
  const syncNativeNavigationState = (): void => {
    const state = store.getState().deepLinkSafeState ?? "clear";
    if (state === lastNativeNavigationState) return;
    lastNativeNavigationState = state;
    transport.setNativeNavigationState(state);
  };
  syncNativeNavigationState();
  store.subscribe(syncNativeNavigationState);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <StoreProvider value={store}>
        <App />
      </StoreProvider>
    </StrictMode>,
  );
} catch (error) {
  renderFatal(
    `The extension host webview API is unavailable: ${error instanceof Error ? error.message : String(error)}. ` +
      "QDevBot Desktop cannot run without its real adapter transport.",
  );
}
