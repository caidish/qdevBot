/**
 * QDevBot's built-in extension is deliberately command-only. The body-level
 * Workbench host owns the internal webview, native chrome, pickers and safety;
 * this extension owns only the versioned supervisor transport.
 */

import * as vscode from "vscode";
import { readFileSync } from "node:fs";
import { resolveAdapterCommandFor } from "./commands";
import { WorkbenchCommandRouter } from "./workbench-command-router";

function installedBuildId(context: vscode.ExtensionContext): string {
  const manifestPath = vscode.Uri.joinPath(context.extensionUri, "INSTALL-MANIFEST.json").fsPath;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { payloadSha256?: unknown };
  if (typeof manifest.payloadSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.payloadSha256)) {
    throw new Error("QDevBot Desktop install manifest has no valid payload identity.");
  }
  return manifest.payloadSha256;
}

export function activate(context: vscode.ExtensionContext): void {
  const { command, args } = resolveAdapterCommandFor({
    bundledCliPath: vscode.Uri.joinPath(context.extensionUri, "adapter", "cli.js").fsPath,
    envAdapterPath: process.env.QDEVBOT_ADAPTER_PATH,
    extensionMode: context.extensionMode as number,
  });
  const router = new WorkbenchCommandRouter({
    command,
    args,
    expectedBuildId: installedBuildId(context),
    spawnSupervisorIfMissing: context.extensionMode !== vscode.ExtensionMode.Production,
    windowsPipeAttestationExecutable: vscode.Uri.joinPath(
      context.extensionUri,
      "adapter",
      "desktop",
      "qdevbot-windows-sandbox-host.exe",
    ).fsPath,
  });
  router.register(context);
}

export function deactivate(): void {
  // The router is registered in the ExtensionContext and disposes there.
}
