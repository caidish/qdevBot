/**
 * QDevBot Desktop built-in extension — activation glue (thin).
 * All wiring logic lives in vscode-free modules (AdapterHub, WebviewRouter,
 * DesktopChildBridge); this file only injects VS Code objects at the edges.
 */

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { AdapterHub, activateWithHandshake } from "./activation";
import { DesktopChildBridge } from "./child-bridge";
import { mapDesktopEventToNotification, shouldNotifyNatively } from "./notifications";
import { WebviewRouter } from "./webview-router";

const WEBVIEW_DIST = "webview-ui";
const DESKTOP_SCHEMA_VERSION = "1.0.0";

function resolveAdapterCommand(context: vscode.ExtensionContext): { command: string; args: string[] } {
  // Development override: point at a locally built CLI (repo dist/cli.js).
  const configured = vscode.workspace.getConfiguration("qdevbot").get<string>("adapterPath");
  if (configured) {
    return { command: process.execPath, args: [configured, "--mode", "desktop"] };
  }
  // Packaged: the CLI ships inside the app bundle next to the extension.
  const bundled = vscode.Uri.joinPath(context.extensionUri, "adapter", "cli.js");
  return { command: process.execPath, args: [bundled.fsPath, "--mode", "desktop"] };
}

class QdevbotWorkspaceProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly hub: AdapterHub,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, WEBVIEW_DIST)],
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview);
    const router = new WebviewRouter({
      bridge: this.hub.bridge,
      webview: webviewView.webview,
      pickDirectory: async (title) => {
        const picked = await vscode.window.showOpenDialog({
          title,
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
        });
        return picked?.[0]?.fsPath;
      },
      pickFile: async (title, filters) => {
        const picked = await vscode.window.showOpenDialog({
          title,
          canSelectFolders: false,
          canSelectFiles: true,
          canSelectMany: false,
          filters: filters ? Object.fromEntries(filters.map((filter) => [filter.name, filter.extensions])) : {},
        });
        return picked?.[0]?.fsPath;
      },
    });
    // The hub, not a closure variable, owns event fan-out from here on.
    const detach = this.hub.attach(router);
    webviewView.onDidDispose(detach);
  }

  private renderHtml(webview: vscode.Webview): string {
    const distUri = vscode.Uri.joinPath(this.context.extensionUri, WEBVIEW_DIST);
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, "assets", "index.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, "assets", "index.css"));
    // Cryptographic nonce for the bundle; inline styles stay allowed because
    // floating-window geometry, heatmaps and progress bars set style at runtime.
    const nonce = randomBytes(16).toString("base64");
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src http://127.0.0.1:* http://localhost:*;" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>QDevBot Desktop</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const { command, args } = resolveAdapterCommand(context);

  const showNative = async (spec: {
    severity: "info" | "warning" | "error";
    title: string;
    body: string;
    deepLink?: { projectId?: string | null; experimentId?: string | null; sessionId?: string | null };
  }) => {
    const action = "Open QDevBot";
    const show =
      spec.severity === "error"
        ? vscode.window.showErrorMessage
        : spec.severity === "warning"
          ? vscode.window.showWarningMessage
          : vscode.window.showInformationMessage;
    const picked = await show(`${spec.title} — ${spec.body}`, action);
    if (picked === action) {
      await vscode.commands.executeCommand("workbench.view.extension.qdevbot");
      if (spec.deepLink) hub.broadcastDeepLink(spec.deepLink);
    }
  };

  const hub = new AdapterHub({
    spawnBridge: (sinks) =>
      new DesktopChildBridge({
        command,
        args,
        expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
        onEvent: sinks.onEvent,
        onDiagnostics: sinks.onDiagnostics,
      }),
    onAnyEvent: (event) => {
      const spec = mapDesktopEventToNotification(
        event as unknown as Parameters<typeof mapDesktopEventToNotification>[0],
        { windowFocused: vscode.window.state.focused },
      );
      if (spec && shouldNotifyNatively(spec, { windowFocused: vscode.window.state.focused })) {
        void showNative(spec);
      }
    },
    onHostDiagnostics: (diagnostics) => {
      if (diagnostics.phase === "handshake" || (diagnostics.phase === "running" && diagnostics.exitCode !== 0)) {
        void vscode.window.showErrorMessage(
          `QDevBot adapter ${diagnostics.phase} failed${diagnostics.detail ? `: ${diagnostics.detail}` : ""}`,
        );
      }
    },
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "qdevbot.workspace",
      new QdevbotWorkspaceProvider(context, hub),
    ),
    vscode.commands.registerCommand("qdevbot.openWorkspace", () => {
      void vscode.commands.executeCommand("workbench.view.extension.qdevbot");
    }),
    { dispose: () => void hub.dispose() },
  );

  // Activation evidence for the VS Code-compatible dev smoke: written only
  // after the adapter handshake succeeded, and carrying the child PID.
  const marker = vscode.Uri.joinPath(context.globalStorageUri, "activation.log");
  void activateWithHandshake({
    start: () => hub.start(),
    getPid: () => hub.bridge.pid,
    schema: DESKTOP_SCHEMA_VERSION,
    adapter: args.join(" "),
    writeMarker: async (content) => {
      await vscode.workspace.fs.createDirectory(context.globalStorageUri);
      await vscode.workspace.fs.writeFile(marker, Buffer.from(content));
    },
  });
}

export function deactivate(): void {
  /* hub disposal happens through the subscription above */
}
