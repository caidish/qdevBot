import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "undici";

export interface RuntimeActiveCellSnapshot {
  notebookPath?: string;
  text?: string;
}

interface JupyterWireMessage {
  header?: { msg_type?: unknown };
  content?: {
    comm_id?: unknown;
    data?: { type?: unknown };
  };
}

function wireSnapshot(snapshot: RuntimeActiveCellSnapshot): Record<string, unknown> {
  const text = snapshot.text ?? "qdevbot runtime notebook-path authorization proof";
  return {
    type: "snapshot",
    ...(snapshot.notebookPath === undefined ? {} : { path: snapshot.notebookPath }),
    index: 0,
    id: "qdevbot-runtime-path-proof-cell",
    cell_type: "code",
    text,
    cursor: null,
    selection: null,
    truncated: false,
    original_length: text.length,
    ts_ms: Date.now(),
    client_id: "qdevbot-runtime-path-proof",
  };
}

export class RuntimeActiveCellComm {
  private readonly socket: WebSocket;
  private readonly sessionId = randomUUID().replaceAll("-", "");
  private readonly toolbarCommId = randomUUID().replaceAll("-", "");
  private readonly activeCellCommId = randomUUID().replaceAll("-", "");
  private snapshot: RuntimeActiveCellSnapshot;
  private messageOrdinal = 0;
  private activeCellOpen = false;

  private constructor(socket: WebSocket, snapshot: RuntimeActiveCellSnapshot) {
    this.socket = socket;
    this.snapshot = snapshot;
    this.socket.addEventListener("message", (event) => { void this.handleMessage(event); });
  }

  static async connect(
    jupyterLabUrl: string,
    kernelId: string,
    snapshot: RuntimeActiveCellSnapshot = {},
  ): Promise<RuntimeActiveCellComm> {
    const lab = new URL(jupyterLabUrl);
    const token = lab.searchParams.get("token");
    assert.ok(token, "managed Jupyter URL must expose its per-runtime token");
    const channelUrl = new URL(`/api/kernels/${encodeURIComponent(kernelId)}/channels`, lab.origin);
    channelUrl.protocol = channelUrl.protocol === "https:" ? "wss:" : "ws:";
    channelUrl.searchParams.set("session_id", randomUUID().replaceAll("-", ""));
    channelUrl.searchParams.set("token", token);
    const socket = new WebSocket(channelUrl);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out opening the managed-kernel Comm channel.")), 15_000);
      socket.addEventListener("open", () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
      socket.addEventListener("error", () => {
        clearTimeout(timeout);
        reject(new Error("Managed-kernel Comm channel failed to open."));
      }, { once: true });
    });
    const comm = new RuntimeActiveCellComm(socket, snapshot);
    comm.send("comm_open", {
      comm_id: comm.toolbarCommId,
      target_name: "mcp:toolbar_control",
      data: { kernel_id: kernelId },
    });
    return comm;
  }

  openActiveCell(kernelId: string, snapshot: RuntimeActiveCellSnapshot): void {
    assert.equal(this.activeCellOpen, false, "active-cell Comm may be opened only once");
    this.activeCellOpen = true;
    this.snapshot = snapshot;
    this.send("comm_open", {
      comm_id: this.activeCellCommId,
      target_name: "mcp:active_cell",
      data: { kernel_id: kernelId },
    });
    this.sendActiveCellSnapshot(snapshot);
  }

  sendActiveCellSnapshot(snapshot: RuntimeActiveCellSnapshot): void {
    assert.equal(this.socket.readyState, WebSocket.OPEN, "managed-kernel Comm channel must remain open");
    assert.equal(this.activeCellOpen, true, "active-cell Comm must be opened before sending a snapshot");
    this.snapshot = snapshot;
    this.send("comm_msg", {
      comm_id: this.activeCellCommId,
      data: wireSnapshot(snapshot),
    });
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      if (this.activeCellOpen) this.send("comm_close", { comm_id: this.activeCellCommId, data: {} });
      this.send("comm_close", { comm_id: this.toolbarCommId, data: {} });
    }
    this.socket.close();
  }

  private send(msgType: string, content: Record<string, unknown>): void {
    this.messageOrdinal += 1;
    this.socket.send(JSON.stringify({
      header: {
        msg_id: `${this.sessionId}-${this.messageOrdinal}`,
        username: "qdevbot-runtime-test",
        session: this.sessionId,
        date: new Date().toISOString(),
        msg_type: msgType,
        version: "5.3",
      },
      parent_header: {},
      metadata: {},
      content,
      channel: "shell",
      buffers: [],
    }));
  }

  private async handleMessage(event: MessageEvent): Promise<void> {
    let text: string;
    if (typeof event.data === "string") text = event.data;
    else if (event.data instanceof Blob) text = await event.data.text();
    else if (event.data instanceof ArrayBuffer) text = Buffer.from(event.data).toString("utf8");
    else return;
    let message: JupyterWireMessage;
    try {
      message = JSON.parse(text) as JupyterWireMessage;
    } catch {
      return;
    }
    if (
      message.header?.msg_type !== "comm_msg"
      || message.content?.comm_id !== this.activeCellCommId
      || message.content.data?.type !== "request_current"
    ) return;
    this.sendActiveCellSnapshot(this.snapshot);
  }
}
