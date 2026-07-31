/**
 * QDevBot's built-in extension is deliberately command-only. The body-level
 * Workbench host owns the internal webview, native chrome, pickers and safety;
 * this extension owns only the versioned supervisor transport.
 */

import * as vscode from "vscode";
import { resolveAdapterCommandFor } from "./commands";
import { WorkbenchCommandRouter } from "./workbench-command-router";

export function activate(context: vscode.ExtensionContext): void {
  const { command, args } = resolveAdapterCommandFor({
    bundledCliPath: vscode.Uri.joinPath(context.extensionUri, "adapter", "cli.js").fsPath,
    envAdapterPath: process.env.QDEVBOT_ADAPTER_PATH,
    extensionMode: context.extensionMode as number,
  });
  const router = new WorkbenchCommandRouter({ command, args });
  router.register(context);
}

export function deactivate(): void {
  // The router is registered in the ExtensionContext and disposes there.
}
