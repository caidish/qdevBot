import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  beginReplacement,
  recoverReplacement,
  rollbackSteps,
} from "../../desktop/shell/directory-transaction.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Every file under `path` (or the file itself) as relative path -> sha256. */
function snapshot(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    if (lstatSync(current).isDirectory()) {
      for (const name of readdirSync(current).sort()) walk(join(current, name));
    } else {
      result[relative(path, current) || "."] = createHash("sha256").update(readFileSync(current)).digest("hex");
    }
  };
  walk(path);
  return result;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), value);
  }
}

const OLD_TREE = { "MARKER": "old\n", "src/a.txt": "old a\n", "src/deep/b.bin": "old b\n" };
const NEW_TREE = { "MARKER": "new\n", "src/a.txt": "new a\n", "src/c.txt": "added\n" };

function fixture(options: { withOldTarget?: boolean; withManifest?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdb-replace-"));
  roots.push(root);
  const target = join(root, "cache");
  const manifest = join(root, "MANIFEST.json");
  const journal = join(root, "cache.transaction.json");
  if (options.withOldTarget !== false) {
    writeTree(target, OLD_TREE);
    if (options.withManifest) writeFileSync(manifest, "old manifest\n");
  }
  return { root, target, manifest, journal };
}

/** The validation callers supply: the live target(s) must be the complete new state. */
function validator(target: string, manifest?: string) {
  return () => {
    if (readFileSync(join(target, "MARKER"), "utf8") !== "new\n") throw new Error("target is not the new state");
    if (manifest && readFileSync(manifest, "utf8") !== "new manifest\n") throw new Error("manifest is not the new state");
  };
}

/** Nothing transient may survive a finished recovery. */
function leftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.startsWith(".") || name.endsWith(".json") || name.endsWith(".tmp"));
}

describe("journaled directory replacement", () => {
  it("survives a crash after every commit step: the old bytes come back until the new state validated", () => {
    const probe = fixture();
    const probeTransaction = beginReplacement(probe.journal, [probe.target]);
    const stepCount = probeTransaction.commitSteps(() => {}).length;
    probeTransaction.abort();
    const promoted = probeTransaction.commitSteps(() => {}).findIndex((step) => step.name === "journal promoted");
    const reference = fixture({ withOldTarget: false });
    writeTree(reference.target, NEW_TREE);
    const after = snapshot(reference.target);

    for (let crashAfter = 0; crashAfter <= stepCount; crashAfter += 1) {
      const item = fixture();
      const before = snapshot(item.target);
      const transaction = beginReplacement(item.journal, [item.target]);
      writeTree(transaction.entries[0].candidate, NEW_TREE);
      const steps = transaction.commitSteps(validator(item.target));
      for (const step of steps.slice(0, crashAfter)) step.run();
      // Simulated crash: nothing else runs in this process. The next run recovers.
      const outcome = recoverReplacement(item.journal, [item.target], validator(item.target));

      const expectNew = crashAfter > promoted;
      expect(snapshot(item.target), `crash after ${crashAfter} steps (${steps[crashAfter - 1]?.name ?? "begin"})`)
        .toEqual(expectNew ? after : before);
      expect(outcome).toBe(crashAfter >= stepCount ? "none" : expectNew ? "committed" : "rolled-back");
      expect(leftovers(item.root), `crash after ${crashAfter}`).toEqual([]);
    }
  });

  it("keeps an app directory and its manifest file consistent as a pair across every crash point", () => {
    const probe = fixture({ withManifest: true });
    const probeTransaction = beginReplacement(probe.journal, [probe.target, probe.manifest]);
    const steps = probeTransaction.commitSteps(() => {});
    probeTransaction.abort();
    const promoted = steps.findIndex((step) => step.name === "journal promoted");

    for (let crashAfter = 0; crashAfter <= steps.length; crashAfter += 1) {
      const item = fixture({ withManifest: true });
      const beforeTarget = snapshot(item.target);
      const beforeManifest = readFileSync(item.manifest, "utf8");
      const transaction = beginReplacement(item.journal, [item.target, item.manifest]);
      writeTree(transaction.entries[0].candidate, NEW_TREE);
      writeFileSync(transaction.entries[1].candidate, "new manifest\n");
      for (const step of transaction.commitSteps(validator(item.target, item.manifest)).slice(0, crashAfter)) step.run();
      recoverReplacement(item.journal, [item.target, item.manifest], validator(item.target, item.manifest));

      const label = `crash after ${crashAfter} (${steps[crashAfter - 1]?.name ?? "begin"})`;
      if (crashAfter > promoted) {
        expect(readFileSync(join(item.target, "MARKER"), "utf8"), label).toBe("new\n");
        expect(readFileSync(item.manifest, "utf8"), label).toBe("new manifest\n");
      } else {
        expect(snapshot(item.target), label).toEqual(beforeTarget);
        expect(readFileSync(item.manifest, "utf8"), label).toBe(beforeManifest);
      }
      expect(leftovers(item.root).filter((name) => name !== "MANIFEST.json"), label).toEqual([]);
    }
  });

  it("removes a first-time target again unless the new state was validated", () => {
    const probe = fixture({ withOldTarget: false });
    const steps = beginReplacement(probe.journal, [probe.target]).commitSteps(() => {});
    rmSync(probe.journal);
    const promoted = steps.findIndex((step) => step.name === "journal promoted");
    for (let crashAfter = 0; crashAfter < steps.length; crashAfter += 1) {
      const item = fixture({ withOldTarget: false });
      const transaction = beginReplacement(item.journal, [item.target]);
      writeTree(transaction.entries[0].candidate, NEW_TREE);
      for (const step of transaction.commitSteps(validator(item.target)).slice(0, crashAfter)) step.run();
      recoverReplacement(item.journal, [item.target], validator(item.target));
      expect(existsSync(item.target), `crash after ${crashAfter}`).toBe(crashAfter > promoted);
      expect(leftovers(item.root)).toEqual([]);
    }
  });

  it("rolls back to the previous bytes when the promoted target fails validation, also after a crash inside that rollback", () => {
    const probe = fixture();
    const probeTransaction = beginReplacement(probe.journal, [probe.target]);
    writeTree(probeTransaction.entries[0].candidate, NEW_TREE);
    for (const step of probeTransaction.commitSteps(() => {}).slice(0, 3)) step.run();
    const rollbackCount = rollbackSteps(probe.journal).length;

    for (let crashAfter = 0; crashAfter <= rollbackCount; crashAfter += 1) {
      const item = fixture();
      const before = snapshot(item.target);
      const transaction = beginReplacement(item.journal, [item.target]);
      writeTree(transaction.entries[0].candidate, { ...NEW_TREE, MARKER: "corrupt\n" });
      const steps = transaction.commitSteps(validator(item.target));
      // back up, promote, journal "promoted": the promoted bytes are not a valid state.
      for (const step of steps.slice(0, 3)) step.run();
      for (const step of rollbackSteps(item.journal).slice(0, crashAfter)) step.run();
      if (existsSync(item.journal)) expect(recoverReplacement(item.journal, [item.target], validator(item.target))).toBe("rolled-back");
      expect(snapshot(item.target), `crash after rollback step ${crashAfter}`).toEqual(before);
      expect(leftovers(item.root)).toEqual([]);
    }
  });

  it("rolls back in the same run when validation fails during commit", () => {
    const item = fixture();
    const before = snapshot(item.target);
    const transaction = beginReplacement(item.journal, [item.target]);
    writeTree(transaction.entries[0].candidate, { MARKER: "half written\n" });
    expect(() => transaction.commit(validator(item.target))).toThrow(/not the new state/);
    expect(snapshot(item.target)).toEqual(before);
    expect(leftovers(item.root)).toEqual([]);
  });

  it("restores a parked target over partial output written at the target path, and over a foreign empty directory", () => {
    for (const intruder of ["partial build", "empty directory"]) {
      const item = fixture();
      const before = snapshot(item.target);
      const transaction = beginReplacement(item.journal, [item.target]);
      transaction.park(0);
      if (intruder === "partial build") writeTree(item.target, { "half.txt": "partial\n" });
      else mkdirSync(item.target);
      // Crash here: the next run must not mistake the intruder for the cache.
      expect(recoverReplacement(item.journal, [item.target], validator(item.target))).toBe("rolled-back");
      expect(snapshot(item.target), intruder).toEqual(before);
      expect(leftovers(item.root)).toEqual([]);
    }
  });

  it("keeps a surviving backup when the committed target no longer validates (lost promoted bytes)", () => {
    const item = fixture();
    const before = snapshot(item.target);
    const transaction = beginReplacement(item.journal, [item.target]);
    writeTree(transaction.entries[0].candidate, NEW_TREE);
    const steps = transaction.commitSteps(validator(item.target));
    const committed = steps.findIndex((step) => step.name === "journal committed");
    for (const step of steps.slice(0, committed + 1)) step.run();
    // Crash before the backup was deleted, and the promoted bytes did not survive.
    writeFileSync(join(item.target, "MARKER"), "");
    const damaged = snapshot(item.target);

    expect(() => recoverReplacement(item.journal, [item.target], validator(item.target)))
      .toThrow(/committed, but its live target no longer validates.*Nothing was deleted/);
    expect(snapshot(transaction.entries[0].backup)).toEqual(before);
    expect(snapshot(item.target)).toEqual(damaged);
    expect(existsSync(item.journal)).toBe(true);

    // With the target valid again, the same recovery finishes the commit.
    writeFileSync(join(item.target, "MARKER"), "new\n");
    expect(recoverReplacement(item.journal, [item.target], validator(item.target))).toBe("committed");
    expect(leftovers(item.root)).toEqual([]);
  });

  it("refuses a journal whose targets are not the caller's exact targets, before any side effect", () => {
    const item = fixture();
    const elsewhere = fixture();
    const transaction = beginReplacement(item.journal, [item.target]);
    writeTree(transaction.entries[0].candidate, NEW_TREE);
    transaction.commitSteps(() => {})[0].run(); // the target is parked in its backup; crash.
    writeFileSync(`${item.journal}.tmp`, "half-written journal\n");
    const backup = snapshot(transaction.entries[0].backup);
    const listing = readdirSync(item.root).sort();
    const elsewhereBefore = snapshot(elsewhere.target);

    // A recoverer for another target (a stale or copied journal) must not touch anything.
    expect(() => recoverReplacement(item.journal, [elsewhere.target], validator(elsewhere.target)))
      .toThrow(/not the expected .*nothing was changed/);
    expect(readdirSync(item.root).sort()).toEqual(listing);
    expect(snapshot(transaction.entries[0].backup)).toEqual(backup);
    expect(snapshot(elsewhere.target)).toEqual(elsewhereBefore);
    // Two targets where the journal names one is a mismatch too.
    expect(() => recoverReplacement(item.journal, [item.target, elsewhere.target], () => {})).toThrow(/not the expected/);

    // The owner of those exact targets recovers them.
    expect(recoverReplacement(item.journal, [item.target], validator(item.target))).toBe("rolled-back");
    expect(snapshot(item.target)).toEqual(backup);
    expect(leftovers(item.root)).toEqual([]);
  });

  it("refuses to start while a transaction is pending, and refuses a journal it cannot trust without deleting anything", () => {
    const item = fixture();
    const before = snapshot(item.target);
    beginReplacement(item.journal, [item.target]);
    expect(() => beginReplacement(item.journal, [item.target])).toThrow(/still pending/);
    writeFileSync(item.journal, JSON.stringify({ schemaVersion: 1, id: "x", phase: "prepared", entries: [{ target: "relative", existed: true }] }));
    expect(() => recoverReplacement(item.journal, [item.target], () => {})).toThrow(/journal is invalid/);
    expect(snapshot(item.target)).toEqual(before);
  });
});
