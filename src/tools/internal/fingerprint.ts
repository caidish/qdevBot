/**
 * File fingerprinting helpers: SHA-256 content hashing + MIME detection.
 */

import { createHash } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";

/** Compute SHA-256 of a buffer or string; returns "sha256:<hex>". */
export function sha256(content: Buffer | string): string {
  const hash = createHash("sha256");
  hash.update(content);
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Detect MIME type from the first bytes of a file via magic-byte sniffing.
 * Returns `undefined` for plain text (no magic bytes) — caller treats as text.
 * Pass at least 4 KB for reliable detection.
 */
export async function detectMime(buffer: Buffer): Promise<string | undefined> {
  const result = await fileTypeFromBuffer(buffer);
  return result?.mime;
}

/** True if the MIME indicates content the model should view as image/PDF. */
export function isVisualMime(mime: string | undefined): boolean {
  if (!mime) return false;
  return mime.startsWith("image/") || mime === "application/pdf";
}
