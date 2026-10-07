import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Product-owned state root. QDEVBOT_HOME is used by packaged and isolated runs. */
export function qdevbotHome(): string {
  const configured = process.env.QDEVBOT_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".qdevbot");
}

/** Default location for user-visible Projects beside the product state root. */
export function qdevbotUserHome(): string {
  return process.env.QDEVBOT_HOME?.trim() ? dirname(qdevbotHome()) : homedir();
}
