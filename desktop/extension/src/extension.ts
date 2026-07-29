/**
 * QDevBot Desktop built-in extension — activation glue (thin).
 *
 * Architecture: the Activity Bar item is ONLY a launcher (tree view with a
 * single "Open QDevBot Workspace" row). The product surface is an
 * editor-area WebviewPanel (ViewColumn.One) with a serializer, so it opens
 * at normal editor dimensions and survives window reloads. All wiring logic
 * lives in vscode-free modules (AdapterHub, WebviewRouter, DesktopSupervisorBridge,
 * notifications); this file injects VS Code objects at the edges.
 */

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { AdapterHub, activateWithHandshake } from "./activation";
import {
  isDevLaunchSmoke,
  resolveAdapterCommandFor,
  shouldOpenPrimaryWorkspaceOnActivation,
} from "./commands";
import { mapDesktopEventToNotification, shouldNotifyNatively } from "./notifications";
import { DesktopSupervisorBridge } from "./supervisor-bridge";
import { WebviewRouter } from "./webview-router";

const WEBVIEW_DIST = "webview-ui";
const DESKTOP_SCHEMA_VERSION = "1.0.0";
const PANEL_VIEW_TYPE = "qdevbot.workspace";

function renderHtml(context: vscode.ExtensionContext, webview: vscode.Webview): string {
  const distUri = vscode.Uri.joinPath(context.extensionUri, WEBVIEW_DIST);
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

/** Activity Bar launcher: one row that opens the editor-area workspace. */
class QdevbotLauncherProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  getChildren(): vscode.TreeItem[] {
    const open = new vscode.TreeItem("Open QDevBot Workspace", vscode.TreeItemCollapsibleState.None);
    open.command = { command: "qdevbot.openWorkspace", title: "Open QDevBot Workspace" };
    open.iconPath = new vscode.ThemeIcon("rocket");
    return [open];
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const { command, args } = resolveAdapterCommandFor({
    bundledCliPath: vscode.Uri.joinPath(context.extensionUri, "adapter", "cli.js").fsPath,
    envAdapterPath: process.env.QDEVBOT_ADAPTER_PATH,
    extensionMode: context.extensionMode as number,
  });
  let panel: vscode.WebviewPanel | null = null;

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
      await openWorkspacePanel();
      if (spec.deepLink) hub.broadcastDeepLink(spec.deepLink);
    }
  };

  const hub = new AdapterHub({
    spawnBridge: (sinks) =>
      new DesktopSupervisorBridge({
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

  function attachRouter(targetPanel: vscode.WebviewPanel): void {
    const router = new WebviewRouter({
      bridge: hub.bridge,
      webview: targetPanel.webview,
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
    const detach = hub.attach(router);
    targetPanel.onDidDispose(detach);
  }

  async function openWorkspacePanel(): Promise<vscode.WebviewPanel> {
    if (panel) {
      panel.reveal();
      return panel;
    }
    panel = vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      "QDevBot Desktop",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, WEBVIEW_DIST)],
      },
    );
    panel.webview.html = renderHtml(context, panel.webview);
    attachRouter(panel);
    panel.onDidDispose(() => {
      panel = null;
    });
    return panel;
  }

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("qdevbot.launcher", new QdevbotLauncherProvider()),
    vscode.commands.registerCommand("qdevbot.openWorkspace", () => openWorkspacePanel()),
    vscode.window.registerWebviewPanelSerializer(PANEL_VIEW_TYPE, {
      async deserializeWebviewPanel(revivedPanel: vscode.WebviewPanel): Promise<void> {
        panel = revivedPanel;
        revivedPanel.webview.html = renderHtml(context, revivedPanel.webview);
        attachRouter(revivedPanel);
        revivedPanel.onDidDispose(() => {
          panel = null;
        });
      },
    }),
    { dispose: () => void hub.dispose() },
  );

  // The development activation marker is handshake-gated. Production uses
  // only the normal workspace command and never exposes a test-report path.
  if (isDevLaunchSmoke(context, process.env)) {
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
  } else {
    if (shouldOpenPrimaryWorkspaceOnActivation(context, process.env)) void openWorkspacePanel();
    void hub.start().catch(() => {
      /* startup failure already surfaced via onHostDiagnostics */
    });
  }
}

export function deactivate(): void {
  /* hub disposal happens through the subscription above */
}
