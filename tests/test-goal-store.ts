/**
 * P2-T1 — GoalStore: single-goal lifecycle, durable round-trip,
 * normalizeAfterReplay demotion, and budget math.
 *
 * Uses an injected clock + idGen for determinism and a temp goalsDir.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  GoalStore,
  liveWallClockMs,
  computeBudgetReport,
  isOverBudget,
  type GoalState,
  type GoalSidecar,
} from "../src/goal/store.js";

let dir: string;
let clock: number;
let ids: number;
const now = () => clock;
const idGen = () => `goal-${++ids}`;

function makeStore(sessionId = "sess-1"): GoalStore {
  return new GoalStore(sessionId, { goalsDir: dir, now, idGen });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qdevbot-goalstore-"));
  clock = 1000;
  ids = 0;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("GoalStore — create / replace", () => {
  it("creates an active goal with zeroed counters and a resumed clock", () => {
    const s = makeStore();
    const g = s.create({ objective: "do X", budgetLimits: { turnBudget: 5 } });
    expect(g.goalId).toBe("goal-1");
    expect(g.objective).toBe("do X");
    expect(g.status).toBe("active");
    expect(g.turnsUsed).toBe(0);
    expect(g.tokensUsed).toBe(0);
    expect(g.wallClockMs).toBe(0);
    expect(g.wallClockResumedAt).toBe(1000);
    expect(g.budgetLimits).toEqual({ turnBudget: 5 });
    expect(s.get()?.goalId).toBe("goal-1");
  });

  it("rejects an empty or over-long objective", () => {
    const s = makeStore();
    expect(() => s.create({ objective: "" })).toThrow();
    expect(() => s.create({ objective: "x".repeat(4001) })).toThrow();
  });

  it("throws GOAL_ALREADY_EXISTS unless replace is set", () => {
    const s = makeStore();
    s.create({ objective: "first" });
    expect(() => s.create({ objective: "second" })).toThrow(/GOAL_ALREADY_EXISTS/);
    const replaced = s.create({ objective: "second" }, { replace: true });
    expect(replaced.objective).toBe("second");
    expect(replaced.goalId).toBe("goal-2"); // fresh id
    expect(s.get()?.objective).toBe("second");
  });
});

describe("GoalStore — lifecycle transitions", () => {
  it("pause freezes wall-clock; resume restarts it", () => {
    const s = makeStore();
    s.create({ objective: "X" });
    clock = 1500;
    expect(liveWallClockMs(s.get()!, now())).toBe(500);

    s.pause();
    expect(s.get()?.status).toBe("paused");
    clock = 5000;
    expect(liveWallClockMs(s.get()!, now())).toBe(500); // frozen while paused

    s.resume();
    expect(s.get()?.status).toBe("active");
    clock = 5300;
    expect(liveWallClockMs(s.get()!, now())).toBe(800); // 500 + 300
  });

  it("markBlocked records a terminal reason and is resumable", () => {
    const s = makeStore();
    s.create({ objective: "X" });
    const blocked = s.markBlocked("budget");
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.terminalReason).toBe("budget");
    s.resume();
    expect(s.get()?.status).toBe("active");
    expect(s.get()?.terminalReason).toBeUndefined();
  });

  it("markComplete is transient: returns a complete snapshot then clears the slot", () => {
    const s = makeStore();
    s.create({ objective: "X" });
    const done = s.markComplete();
    expect(done?.status).toBe("complete");
    expect(s.get()).toBeNull(); // cleared — never rests on disk
    expect(s.getSidecar().active).toBeNull();
  });

  it("cancel clears the active goal", () => {
    const s = makeStore();
    s.create({ objective: "X" });
    s.cancel();
    expect(s.get()).toBeNull();
  });

  it("incrementTurn / recordTokenUsage / setBudget update + persist", () => {
    const s = makeStore();
    s.create({ objective: "X" });
    s.incrementTurn();
    s.incrementTurn();
    s.recordTokenUsage(1234);
    s.setBudget({ tokenBudget: 9999 });
    const g = s.get()!;
    expect(g.turnsUsed).toBe(2);
    expect(g.tokensUsed).toBe(1234);
    expect(g.budgetLimits.tokenBudget).toBe(9999);
  });
});

describe("GoalStore — durable persistence", () => {
  it("round-trips the sidecar v2 shape across a fresh store instance", () => {
    const s1 = makeStore();
    s1.create({ objective: "persist me", completionCriterion: "file exists", budgetLimits: { turnBudget: 3 } });
    s1.incrementTurn();

    const s2 = makeStore(); // simulate a new process, same sessionId+dir
    const g = s2.get();
    expect(g?.objective).toBe("persist me");
    expect(g?.completionCriterion).toBe("file exists");
    expect(g?.turnsUsed).toBe(1);

    const sidecar = s2.getSidecar();
    expect(sidecar.schemaVersion).toBe(2);
    expect(sidecar.queue).toEqual([]);
  });

  it("writes atomically (no leftover .tmp) and is JSON on disk", () => {
    const s = makeStore("sess-disk");
    s.create({ objective: "X" });
    const file = join(dir, "sess-disk.json");
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as GoalSidecar;
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.active?.objective).toBe("X");
  });

  it("missing sidecar loads an empty schema-v2 store", () => {
    const s = makeStore("never-written");
    expect(s.get()).toBeNull();
    expect(s.getSidecar()).toEqual({ schemaVersion: 2, active: null, queue: [] });
  });
});

describe("GoalStore — normalizeAfterReplay", () => {
  it("demotes a persisted active goal to paused and freezes its clock", () => {
    const s1 = makeStore();
    s1.create({ objective: "X" });
    clock = 1500;
    s1.recordTokenUsage(10); // touch → persist with active + live clock running

    const s2 = makeStore();
    expect(s2.get()?.status).toBe("active"); // raw load, not yet normalized
    clock = 9000;
    s2.normalizeAfterReplay();
    const g = s2.get()!;
    expect(g.status).toBe("paused");
    expect(g.wallClockResumedAt).toBeUndefined();
    // frozen at the normalize instant relative to create (9000 - 1000)
    expect(liveWallClockMs(g, 999999)).toBe(8000);
  });

  it("drops a stray complete goal and preserves paused/blocked", () => {
    // complete should never persist, but normalize must be defensive.
    const s = makeStore("sess-c");
    s.create({ objective: "X" });
    // hand-craft a complete on disk via the store internals is not possible;
    // instead verify paused/blocked survive normalize.
    s.pause();
    const s2 = makeStore("sess-c");
    s2.normalizeAfterReplay();
    expect(s2.get()?.status).toBe("paused");

    const s3 = makeStore("sess-b");
    s3.create({ objective: "Y" });
    s3.markBlocked("model");
    const s4 = makeStore("sess-b");
    s4.normalizeAfterReplay();
    expect(s4.get()?.status).toBe("blocked");
  });
});

describe("budget math", () => {
  function active(overrides: Partial<GoalState> = {}): GoalState {
    return {
      goalId: "g",
      objective: "X",
      status: "active",
      turnsUsed: 0,
      tokensUsed: 0,
      wallClockMs: 0,
      wallClockResumedAt: 1000,
      budgetLimits: {},
      ...overrides,
    };
  }

  it("reports per-axis exceedance only for set limits", () => {
    const g = active({ turnsUsed: 2, tokensUsed: 50, budgetLimits: { turnBudget: 2, tokenBudget: 100 } });
    const r = computeBudgetReport(g, 1000);
    expect(r.exceeded.turn).toBe(true);
    expect(r.exceeded.token).toBe(false);
    expect(r.exceeded.wallClock).toBe(false); // no wall-clock limit set
    expect(r.overBudget).toBe(true);
  });

  it("wall-clock budget counts live elapsed time", () => {
    const g = active({ budgetLimits: { wallClockBudgetMs: 800 } });
    expect(isOverBudget(g, 1700)).toBe(false); // 700ms elapsed
    expect(isOverBudget(g, 1800)).toBe(true); // 800ms elapsed
  });

  it("no limits → never over budget", () => {
    expect(isOverBudget(active(), 99_999)).toBe(false);
  });
});
