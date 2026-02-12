/**
 * BackgroundSignal — communication channel from TUI (Ctrl+B) to wrapper.
 * Allows the user to manually move a running tool execution to background.
 */

type BackgroundCallback = () => void;

export class BackgroundSignal {
  private listeners = new Map<string, BackgroundCallback>();
  private currentToolCallId: string | null = null;

  /** Register a callback for when a specific tool call should be backgrounded. */
  onBackground(toolCallId: string, cb: BackgroundCallback): () => void {
    this.listeners.set(toolCallId, cb);
    this.currentToolCallId = toolCallId;
    return () => {
      this.listeners.delete(toolCallId);
      if (this.currentToolCallId === toolCallId) {
        this.currentToolCallId = null;
      }
    };
  }

  /** Trigger backgrounding for the currently active tool call (Ctrl+B handler). */
  triggerCurrentBackground(): boolean {
    if (!this.currentToolCallId) return false;
    const cb = this.listeners.get(this.currentToolCallId);
    if (cb) {
      cb();
      return true;
    }
    return false;
  }

  /** Clean up a specific tool call listener (called when tool completes normally). */
  cleanup(toolCallId: string): void {
    this.listeners.delete(toolCallId);
    if (this.currentToolCallId === toolCallId) {
      this.currentToolCallId = null;
    }
  }

  /** Clear all listeners. */
  dispose(): void {
    this.listeners.clear();
    this.currentToolCallId = null;
  }
}
