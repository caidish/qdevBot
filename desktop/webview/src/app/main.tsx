/**
 * Standalone development entry. Mounts the app against the UI-only mock
 * transport so the whole shell is exercisable in a browser. The Desktop
 * extension mounts the same App with the in-process transport wired to the
 * real DesktopAdapter instead — this file is never part of that bundle.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../design/app.css";
import { DesktopClient } from "../transport/client";
import { MockTransport } from "../transport/mock";
import { createVsCodeTransport, hasVsCodeApi } from "../transport/vscode";
import { DesktopStore, StoreProvider } from "../state/desktop-store";
import { App } from "./App";

// In the extension webview the transport is the VS Code host (real stdio
// child); in the standalone Vite dev server it is the UI-only mock.
const transport = hasVsCodeApi() ? createVsCodeTransport() : new MockTransport({ latency: 220 });
const client = new DesktopClient(transport);
const store = new DesktopStore(client);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreProvider value={store}>
      <App />
    </StoreProvider>
  </StrictMode>,
);
