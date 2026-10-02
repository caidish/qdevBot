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

/**
 * Speaks the InstrMCP JupyterLab extension's Comm protocol to a real kernel.
 *
 * InstrMCP pins each `mcp:active_cell` Comm to the notebook path the frontend
 * names when it opens the Comm, and ignores snapshots for any other path
 * (fork cdccd7c and 2.5.0; 2.4.3 had no pin). The real extension therefore
 * opens a new Comm for a different notebook, and the kernel replaces the
 * previous Comm of that kernel. This helper does the same.
 *
 * Since 2.5.0 the kernel also drops a `mcp:toolbar_control` Comm that has been
 * silent for 20 s, and the real toolbar sends a heartbeat every 5 s. Without
 * the heartbeat this stand-in page would lose its attestation mid-test.
 */
export class RuntimeActiveCellComm {
  private readonly socket: WebSocket;
  private readonly sessionId = randomUUID().replaceAll("-", "");
  private readonly toolbarCommId = randomUUID().replaceAll("-", "");
  private activeCellCommId = randomUUID().replaceAll("-", "");
  private pinnedNotebookPath: string | undefined;
  private kernelId = "";
  private snapshot: RuntimeActiveCellSnapshot;
  private messageOrdinal = 0;
  private activeCellOpen = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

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
    comm.heartbeat = setInterval(() => {
      if (comm.socket.readyState === WebSocket.OPEN) {
        comm.send("comm_msg", { comm_id: comm.toolbarCommId, data: { type: "heartbeat" } });
      }
    }, 5_000);
    comm.heartbeat.unref();
    return comm;
  }

  openActiveCell(kernelId: string, snapshot: RuntimeActiveCellSnapshot): void {
    assert.equal(this.activeCellOpen, false, "active-cell Comm may be opened only once");
    this.activeCellOpen = true;
    this.kernelId = kernelId;
    this.openPinnedActiveCell(snapshot.notebookPath);
    this.sendActiveCellSnapshot(snapshot);
  }

  sendActiveCellSnapshot(snapshot: RuntimeActiveCellSnapshot): void {
    assert.equal(this.socket.readyState, WebSocket.OPEN, "managed-kernel Comm channel must remain open");
    assert.equal(this.activeCellOpen, true, "active-cell Comm must be opened before sending a snapshot");
    if (snapshot.notebookPath !== this.pinnedNotebookPath) {
      // A different notebook is a different Comm, as in the real extension.
      this.activeCellCommId = randomUUID().replaceAll("-", "");
      this.openPinnedActiveCell(snapshot.notebookPath);
    }
    this.snapshot = snapshot;
    this.send("comm_msg", {
      comm_id: this.activeCellCommId,
      data: wireSnapshot(snapshot),
    });
  }

  private openPinnedActiveCell(notebookPath: string | undefined): void {
    this.pinnedNotebookPath = notebookPath;
    this.send("comm_open", {
      comm_id: this.activeCellCommId,
      target_name: "mcp:active_cell",
      data: {
        kernel_id: this.kernelId,
        ...(notebookPath === undefined ? {} : { notebook_path: notebookPath }),
      },
    });
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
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
