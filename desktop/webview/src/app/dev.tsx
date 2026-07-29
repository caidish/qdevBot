/**
 * Development-only entry for the Vite dev server (open /dev.html). This is
 * the ONLY module graph that contains the UI-only mock transport — the
 * production bundle (index.html → main.tsx) never references it.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../design/app.css";
import { DesktopClient } from "../transport/client";
import { MockTransport } from "../transport/mock";
import { DesktopStore, StoreProvider } from "../state/desktop-store";
import { App } from "./App";

const store = new DesktopStore(new DesktopClient(new MockTransport({ latency: 220 })));
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreProvider value={store}>
      <App />
    </StoreProvider>
  </StrictMode>,
);
