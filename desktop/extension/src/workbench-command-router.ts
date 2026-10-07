import * as vscode from "vscode";
import type { BridgeDiagnostics } from "./child-bridge";
import { DesktopSupervisorBridge } from "./supervisor-bridge";

const SCHEMA_VERSION = "1.0.0";

type Attachment = { generation: number };

export interface WorkbenchCommandRouterOptions {
  command: string;
  args: string[];
  expectedBuildId: string;
  spawnSupervisorIfMissing: boolean;
  windowsPipeAttestationExecutable?: string;
}

function attachmentInput(value: unknown): { windowId: string; generation: number } {
  if (!value || typeof value !== "object") throw new Error("QDevBot attachment input is required.");
  const input = value as { windowId?: unknown; generation?: unknown };
  if (typeof input.windowId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(input.windowId)) {
    throw new Error("QDevBot attachment windowId is invalid.");
  }
  if (!Number.isSafeInteger(input.generation) || Number(input.generation) < 1) {
    throw new Error("QDevBot attachment generation is invalid.");
  }
  return { windowId: input.windowId, generation: Number(input.generation) };
}

export class WorkbenchCommandRouter implements vscode.Disposable {
  private readonly attachments = new Map<string, Attachment>();
  private readonly bridge: DesktopSupervisorBridge;
  private startPromise: Promise<void> | null = null;

  constructor(options: WorkbenchCommandRouterOptions) {
    this.bridge = new DesktopSupervisorBridge({
      command: options.command,
      args: options.args,
      expectedSchemaVersion: SCHEMA_VERSION,
      expectedBuildId: options.expectedBuildId,
      spawnSupervisorIfMissing: options.spawnSupervisorIfMissing,
      windowsPipeAttestationExecutable: options.windowsPipeAttestationExecutable,
      onEvent: (event) => this.publish({ channel: "desktop-event", event }),
      onDiagnostics: (diagnostics) => this.onDiagnostics(diagnostics),
    });
  }

  register(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.commands.registerCommand("qdevbot.internal.attach", async (value: unknown) => {
        const input = attachmentInput(value);
        const previous = this.attachments.get(input.windowId);
        if (previous && input.generation <= previous.generation) {
          throw new Error("STALE_BRIDGE_GENERATION");
        }
        await this.start();
        this.attachments.set(input.windowId, { generation: input.generation });
        return { schemaVersion: SCHEMA_VERSION, attached: true, generation: input.generation };
      }),
      vscode.commands.registerCommand("qdevbot.internal.request", async (value: unknown) => {
        const input = attachmentInput(value);
        const current = this.attachments.get(input.windowId);
        if (!current || current.generation !== input.generation) throw new Error("STALE_BRIDGE_GENERATION");
        const envelope = (value as { envelope?: unknown }).envelope;
        if (!envelope || typeof envelope !== "object") throw new Error("INVALID_BRIDGE_ENVELOPE");
        const { correlationId: _correlationId, windowId: _windowId, ...request } = envelope as Record<string, unknown>;
        return await this.bridge.request(request);
      }),
      vscode.commands.registerCommand("qdevbot.internal.detach", (value: unknown) => {
        const input = attachmentInput(value);
        const current = this.attachments.get(input.windowId);
        if (current?.generation === input.generation) this.attachments.delete(input.windowId);
        return { detached: true };
      }),
      this,
    );
  }

  dispose(): void {
    this.attachments.clear();
    void this.bridge.dispose();
  }

  private start(): Promise<void> {
    this.startPromise ??= this.bridge.start().catch((error) => {
      this.startPromise = null;
      console.error(
        `[qdevbot-desktop] supervisor startup failed: ${String((error as Error).message ?? error).slice(0, 500)}`,
      );
      throw error;
    });
    return this.startPromise;
  }

  private publish(message: unknown): void {
    for (const [windowId, attachment] of this.attachments) {
      void vscode.commands.executeCommand("qdevbot.internal.deliver", {
        windowId,
        generation: attachment.generation,
        message,
      });
    }
  }

  private onDiagnostics(diagnostics: BridgeDiagnostics): void {
    this.publish({ channel: "adapter-diagnostics", diagnostics });
  }
}
