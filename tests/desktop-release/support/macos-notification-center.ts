import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  activateWindowsQdevbotNotification,
  closeWindowsNotificationCenter,
  dismissWindowsQdevbotNotification,
  openWindowsNotificationCenter,
  readWindowsQdevbotNotificationCards,
  windowsNotificationCenterIsOpen,
} from "./windows-notification-center.js";

export type QdevbotNotificationCard = {
  identity: string;
  label: string;
};

const helperSource = fileURLToPath(new URL("./macos-notification-center.swift", import.meta.url));
let compiledHelper: string | null = null;

/**
 * Builds the Swift helper on first use rather than on import.
 *
 * Compiling at module scope made importing this file require the macOS
 * toolchain, so every packaged suite that merely mentions it died while
 * Playwright was still collecting tests — on Windows the whole release run
 * failed with `spawnSync /usr/bin/xcrun ENOENT` before a single oracle could
 * say what it needed. Deferring the build keeps the import harmless and moves
 * the platform requirement to the moment the helper is actually used.
 */
function helperBinary(): string {
  if (process.platform !== "darwin") {
    throw new Error("Notification Center inspection is a macOS facility and has no Windows equivalent.");
  }
  if (compiledHelper) return compiledHelper;
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-notification-center-"));
  const binary = join(directory, "qdevbot-notification-center");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", helperSource, "-o", binary], {
    encoding: "utf8",
    timeout: 30_000,
  });
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  compiledHelper = binary;
  return binary;
}

function runHelper(command: "state" | "list" | "dismiss" | "activate", args: string[] = []): string {
  return execFileSync(helperBinary(), [command, ...args], { encoding: "utf8", timeout: 20_000 }).trim();
}

function notificationCardAlreadyGone(error: unknown): boolean {
  const failure = error as { message?: unknown; stderr?: unknown };
  const stderr = typeof failure.stderr === "string" ? failure.stderr
    : Buffer.isBuffer(failure.stderr) ? failure.stderr.toString("utf8")
      : "";
  return `${typeof failure.message === "string" ? failure.message : ""}\n${stderr}`
    .includes("QDevBot notification card identity is no longer present");
}

function notificationCenterIsOpen(): boolean {
  if (process.platform === "win32") return windowsNotificationCenterIsOpen();
  const state = JSON.parse(runHelper("state")) as { open?: unknown };
  return state.open === true;
}

function toggleNotificationCenter(): void {
  execFileSync("/usr/bin/osascript", [
    "-e",
    'tell application "System Events" to tell process "ControlCenter" to click menu bar item 1 of menu bar 1',
  ], { encoding: "utf8", timeout: 20_000 });
}

function openNotificationCenter(): void {
  if (process.platform === "win32") {
    openWindowsNotificationCenter();
    return;
  }
  if (notificationCenterIsOpen()) return;
  toggleNotificationCenter();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (notificationCenterIsOpen()) return;
  }
  throw new Error("Could not open the macOS Notification Center history panel");
}

function closeNotificationCenter(): void {
  if (process.platform === "win32") {
    closeWindowsNotificationCenter();
    return;
  }
  if (!notificationCenterIsOpen()) return;
  toggleNotificationCenter();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!notificationCenterIsOpen()) return;
  }
  throw new Error("Could not close the macOS Notification Center history panel");
}

export function readQdevbotNotificationCards(): QdevbotNotificationCard[] {
  openNotificationCenter();
  if (process.platform === "win32") return readWindowsQdevbotNotificationCards();
  const cards = JSON.parse(runHelper("list")) as unknown;
  if (!Array.isArray(cards)) throw new Error("NotificationCenter returned an invalid QDevBot card list");
  return cards.map((card) => {
    if (!card || typeof card !== "object") throw new Error("NotificationCenter returned an invalid QDevBot card");
    const { identity, label } = card as Record<string, unknown>;
    if (typeof identity !== "string" || !/^[A-F0-9-]{8,64}$/i.test(identity) || typeof label !== "string" || !label.trim()) {
      throw new Error("NotificationCenter returned an incomplete QDevBot card");
    }
    return { identity, label: label.trim() };
  });
}

export function readQdevbotNotificationLabels(): string[] {
  return readQdevbotNotificationCards().map((card) => card.label);
}

export async function clearQdevbotNotifications(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cards = readQdevbotNotificationCards();
    if (cards.length === 0) {
      closeNotificationCenter();
      return;
    }
    for (const card of cards) {
      try {
        if (process.platform === "win32") dismissWindowsQdevbotNotification(card);
        else runHelper("dismiss", [card.identity, card.label]);
      } catch (error) {
        // Activation or macOS grouping can replace a card between list and
        // dismiss. Re-list until the QDevBot baseline is actually empty.
        if (!notificationCardAlreadyGone(error)) throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Could not clear the QDevBot notification baseline; ${readQdevbotNotificationLabels().length} label(s) remain`);
}

export async function waitForQdevbotNotification(
  predicate: (labels: string[]) => boolean,
  timeoutMs = 30_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let labels: string[] = [];
  do {
    labels = readQdevbotNotificationLabels();
    if (predicate(labels)) return labels;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for a QDevBot native notification; observed ${labels.length} QDevBot label(s)`);
}

export async function waitForQdevbotNotificationCards(
  predicate: (cards: QdevbotNotificationCard[]) => boolean,
  timeoutMs = 30_000,
): Promise<QdevbotNotificationCard[]> {
  const deadline = Date.now() + timeoutMs;
  let cards: QdevbotNotificationCard[] = [];
  do {
    cards = readQdevbotNotificationCards();
    if (predicate(cards)) return cards;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for a QDevBot native notification; observed ${cards.length} QDevBot card(s)`);
}

export function activateQdevbotNotification(card: QdevbotNotificationCard): void {
  openNotificationCenter();
  if (process.platform === "win32") activateWindowsQdevbotNotification(card);
  else runHelper("activate", [card.identity, card.label]);
}
