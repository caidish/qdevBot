/**
 * vscode-free command/gate helpers for the extension. Kept separate from
 * extension.ts so they are unit-testable without a VS Code host.
 */

/**
 * Production ALWAYS uses the bundled adapter — workspace/user settings are
 * never consulted (a hostile project's .vscode/settings.json must not
 * inject an executable). A dev override exists only via the
 * QDEVBOT_ADAPTER_PATH environment variable AND Development extension mode.
 */
export function resolveAdapterCommandFor(options: {
  bundledCliPath: string;
  envAdapterPath?: string;
  extensionMode: number; // vscode.ExtensionMode: 1=Production, 2=Development, 3=Test
}): { command: string; args: string[] } {
  if (options.envAdapterPath && options.extensionMode === 2) {
    return { command: process.execPath, args: [options.envAdapterPath, "--mode", "desktop-supervisor"] };
  }
  return { command: process.execPath, args: [options.bundledCliPath, "--mode", "desktop-supervisor"] };
}

/** Dev-launch activation marker gate: Development mode AND explicit env. */
export function isDevLaunchSmoke(context: { extensionMode: number }, env: NodeJS.ProcessEnv): boolean {
  return context.extensionMode === 2 && env.QDEVBOT_DEV_SMOKE === "1";
}

/** A normal installed product opens directly into its primary workspace.
 * Generic Development/Test extension hosts retain their normal workbench. */
export function shouldOpenPrimaryWorkspaceOnActivation(
  context: { extensionMode: number },
  _env: NodeJS.ProcessEnv,
): boolean {
  return context.extensionMode === 1;
}
