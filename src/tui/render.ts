/**
 * Ink render entry point for qdevBot TUI.
 * Dynamically imported by cli.ts when running in TTY interactive mode.
 */

import React from "react";
import { render } from "ink";
import { App } from "./App.js";
import type { QdevBotSession } from "../agent.js";

/**
 * Render the TUI and wait until the user exits.
 */
export async function renderTUI(botSession: QdevBotSession): Promise<void> {
  const { waitUntilExit } = render(React.createElement(App, { botSession }));
  await waitUntilExit();
}
