/**
 * Per-session snapshot map. Stores pre-edit file content keyed by absolute
 * path. The first store for a given path wins — subsequent stores are no-ops,
 * so the snapshot always points at the ORIGINAL content seen by the session.
 */

export class SnapshotMap {
  private store_ = new Map<string, string>();

  store(absPath: string, content: string): void {
    if (!this.store_.has(absPath)) {
      this.store_.set(absPath, content);
    }
  }

  get(absPath: string): string | undefined {
    return this.store_.get(absPath);
  }

  has(absPath: string): boolean {
    return this.store_.has(absPath);
  }

  clear(): void {
    this.store_.clear();
  }
}
