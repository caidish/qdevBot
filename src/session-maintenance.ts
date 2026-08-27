import type { QdevBotSession } from "./agent.js";

export interface SessionMaintenanceCallbacks {
  shouldContinue?: () => boolean;
  onCompactionStart?: (usagePercent: number) => void;
  onCompactionComplete?: () => void;
  onCompactionError?: (error: Error) => void;
  onBackgroundFollowUp?: (count: number) => void;
}

export interface SessionMaintenanceResult {
  compacted: boolean;
  backgroundNotifications: number;
}

const activeMaintenance = new WeakMap<QdevBotSession, Promise<SessionMaintenanceResult>>();

/**
 * Run the post-agent maintenance shared by the CLI TUI and Desktop bridge.
 * A per-Session single-flight guard prevents duplicate compaction or duplicate
 * background follow-ups when lifecycle and background events arrive together.
 */
export function runSessionMaintenance(
  bot: QdevBotSession,
  callbacks: SessionMaintenanceCallbacks = {},
): Promise<SessionMaintenanceResult> {
  const active = activeMaintenance.get(bot);
  if (active) return active;

  const running = run(bot, callbacks).finally(() => {
    if (activeMaintenance.get(bot) === running) activeMaintenance.delete(bot);
  });
  activeMaintenance.set(bot, running);
  return running;
}

async function run(
  bot: QdevBotSession,
  callbacks: SessionMaintenanceCallbacks,
): Promise<SessionMaintenanceResult> {
  const shouldContinue = (): boolean => callbacks.shouldContinue?.() !== false;
  let compacted = false;
  const usage = bot.getContextUsage();
  if (
    shouldContinue() &&
    usage &&
    bot.compactionConfig.enabled &&
    usage.percent >= bot.compactionConfig.autoThreshold &&
    !bot.session.isCompacting &&
    bot.session.pendingMessageCount === 0
  ) {
    callbacks.onCompactionStart?.(usage.percent);
    try {
      await bot.compact();
      compacted = true;
      callbacks.onCompactionComplete?.();
    } catch (error) {
      callbacks.onCompactionError?.(asError(error));
    }
  }

  if (!shouldContinue() || !bot.bgManager) {
    return { compacted, backgroundNotifications: 0 };
  }
  const completed = bot.bgManager.drainNotifications();
  if (completed.length === 0) return { compacted, backgroundNotifications: 0 };

  const summary = completed
    .map((task) => `Background task ${task.id} (${task.toolName}) ${task.status}.`)
    .join("\n");
  try {
    bot.session.followUp(
      `[Background tasks completed]\n${summary}\nUse check_background to retrieve results.`,
    );
    callbacks.onBackgroundFollowUp?.(completed.length);
  } catch {
    // The user-facing completion event remains visible if the Session was
    // disposed between the continuation check and followUp dispatch.
  }
  return { compacted, backgroundNotifications: completed.length };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
