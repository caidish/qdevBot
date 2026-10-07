/**
 * Journaled replacement of filesystem entries (directories or files) that must
 * never be lost: the prepared Code - OSS cache, the staged adapter
 * dependencies, and a packaged app together with its manifest.
 *
 * Every transient name is a sibling of its target, so each rename is atomic:
 *   .<name>.<id>.candidate   the replacement the caller builds
 *   .<name>.<id>.backup      the previous target while the swap is in flight
 *   .<name>.<id>.discard     whatever is moved off the target during a rollback
 * The journal ({id, phase, entries: [{target, existed}]}) is written atomically
 * (temporary file + rename) and every rule below reads the filesystem, so a
 * crash at any point of a commit or of a rollback is resolved by running
 * recovery again.
 *
 * begin    journal phase "prepared"; the caller writes each candidate. A target
 *          may be parked (moved to its backup) early when an external tool has
 *          to write at the target path itself (the Code - OSS build).
 * commit   1. each target -> backup   2. each candidate -> target
 *          3. phase "promoted"   4. validate() the live targets (throws -> rollback)
 *          5. phase "committed"  6. delete backups and discards, then the journal
 * recover  (under the lock, before anything else touches the targets; only for
 *          the caller's exact target list)
 *          "committed" -> finish step 6, but refuse to delete a surviving
 *                         backup while the committed target fails validation
 *          "promoted"  -> validate(); pass -> commit, fail -> roll back
 *          "prepared"  -> roll back
 * rollback for each entry: a present backup IS the pre-transaction target, so
 *          whatever sits at the target goes to the discard name and the backup
 *          returns; a target that did not exist before is moved to the discard
 *          name. Then candidates and discards are deleted, then the journal.
 * A backup is only ever deleted after the journal says "committed", which is
 * written only after validate() passed on the live targets.
 *
 * Scope: this survives process crashes. It is not power-loss durable (payload
 * writes and renames are not ordered by fsync barriers); the one guard kept for
 * that case is that a committed target which no longer validates never costs
 * its surviving backup.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const JOURNAL_SCHEMA = 1;
const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);

function pause(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** Windows refuses a directory rename while a scanner briefly holds a handle inside it. */
export function rename(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !RETRYABLE_RENAME.has(error?.code) || attempt >= 40) throw error;
      pause(Math.min(50 * (attempt + 1), 250));
    }
  }
}

function remove(path) {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function transientNames(target, id) {
  const directory = dirname(target);
  const name = basename(target);
  return {
    candidate: join(directory, `.${name}.${id}.candidate`),
    backup: join(directory, `.${name}.${id}.backup`),
    discard: join(directory, `.${name}.${id}.discard`),
  };
}

function writeJournal(journalPath, journal) {
  const temporary = `${journalPath}.tmp`;
  const descriptor = openSync(temporary, "w", 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  rename(temporary, journalPath);
}

function readJournal(journalPath) {
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, "utf8"));
  } catch (error) {
    throw new Error(`Replacement journal is unreadable; inspect it before retrying: ${journalPath} (${error.message})`);
  }
  const valid = journal?.schemaVersion === JOURNAL_SCHEMA
    && /^[0-9a-f-]{36}$/.test(journal.id ?? "")
    && ["prepared", "promoted", "committed"].includes(journal.phase)
    && Array.isArray(journal.entries)
    && journal.entries.length > 0
    && journal.entries.every((entry) => (
      typeof entry?.target === "string"
      && isAbsolute(entry.target)
      && resolve(entry.target) === entry.target
      && typeof entry.existed === "boolean"
    ));
  if (!valid) throw new Error(`Replacement journal is invalid; inspect it before retrying: ${journalPath}`);
  return journal;
}

function entriesOf(journal) {
  return journal.entries.map((entry) => ({ ...entry, ...transientNames(entry.target, journal.id) }));
}

/** Steps that undo an unfinished transaction. Exposed so tests can stop after any step. */
export function rollbackSteps(journalPath) {
  const journal = readJournal(journalPath);
  const entries = entriesOf(journal);
  return [
    ...entries.map((entry, index) => ({
      name: `restore ${index}`,
      run() {
        if (present(entry.backup)) {
          remove(entry.discard);
          if (present(entry.target)) rename(entry.target, entry.discard);
          rename(entry.backup, entry.target);
        } else if (!entry.existed && present(entry.target)) {
          remove(entry.discard);
          rename(entry.target, entry.discard);
        }
      },
    })),
    ...entries.map((entry, index) => ({
      name: `clean ${index}`,
      run() {
        remove(entry.candidate);
        remove(entry.discard);
      },
    })),
    { name: "remove journal", run: () => remove(journalPath) },
  ];
}

function finishSteps(journalPath, entries) {
  return [
    ...entries.map((entry, index) => ({
      name: `delete backup ${index}`,
      run() {
        remove(entry.backup);
        remove(entry.discard);
        remove(entry.candidate);
      },
    })),
    { name: "remove journal", run: () => remove(journalPath) },
  ];
}

function runAll(steps) {
  for (const step of steps) step.run();
}

/**
 * Complete or roll back a pending transaction. Returns "none", "committed" or
 * "rolled-back". Call it under the lock that guards the targets, before
 * reading or writing them. `expectedTargets` is the exact target list the
 * caller replaces (same order as begin); a journal naming anything else (a
 * stale or copied journal) is refused before any side effect.
 */
export function recoverReplacement(journalPath, expectedTargets, validate) {
  if (!present(journalPath)) {
    remove(`${journalPath}.tmp`);
    return "none";
  }
  const journal = readJournal(journalPath);
  const expected = expectedTargets.map((target) => resolve(target));
  const recorded = journal.entries.map((entry) => entry.target);
  if (JSON.stringify(recorded) !== JSON.stringify(expected)) {
    throw new Error(
      `Replacement journal ${journalPath} names ${JSON.stringify(recorded)}, not the expected ${JSON.stringify(expected)};`
      + " nothing was changed. It is stale or was copied from elsewhere: inspect it and remove it by hand.",
    );
  }
  remove(`${journalPath}.tmp`);
  const entries = entriesOf(journal);
  if (journal.phase === "committed") {
    // Never delete a surviving backup while the committed target fails validation
    // (for example after a power loss lost promoted bytes that were never flushed).
    const backups = entries.filter((entry) => present(entry.backup)).map((entry) => entry.backup);
    if (backups.length > 0) {
      try {
        validate();
      } catch (error) {
        throw new Error(
          `Replacement recorded in ${journalPath} was committed, but its live target no longer validates`
          + ` (${error?.message ?? error}). Nothing was deleted; the previous version is kept at ${backups.join(", ")}.`
          + ` Inspect it, restore a backup by hand if needed, then remove ${journalPath}.`,
        );
      }
    }
    runAll(finishSteps(journalPath, entries));
    return "committed";
  }
  if (journal.phase === "promoted") {
    let valid = false;
    if (entries.every((entry) => present(entry.target) && !present(entry.candidate))) {
      try {
        validate();
        valid = true;
      } catch {
        valid = false;
      }
    }
    if (valid) {
      writeJournal(journalPath, { ...journal, phase: "committed" });
      runAll(finishSteps(journalPath, entries));
      return "committed";
    }
  }
  runAll(rollbackSteps(journalPath));
  return "rolled-back";
}

/**
 * Start replacing `targets` (absolute paths). The caller must have recovered
 * any pending transaction at `journalPath` first.
 */
export function beginReplacement(journalPath, targets) {
  remove(`${journalPath}.tmp`);
  if (present(journalPath)) throw new Error(`A replacement transaction is still pending: ${journalPath}`);
  const journal = {
    schemaVersion: JOURNAL_SCHEMA,
    id: randomUUID(),
    phase: "prepared",
    entries: targets.map((target) => ({ target: resolve(target), existed: present(target) })),
  };
  const entries = entriesOf(journal);
  for (const entry of entries) {
    if (dirname(entry.target) !== dirname(resolve(journalPath))) {
      throw new Error(`Replacement target must sit beside its journal: ${entry.target}`);
    }
  }
  writeJournal(journalPath, journal);
  let finished = false;

  const commitSteps = (validate) => [
    ...entries.map((entry, index) => ({
      name: `back up ${index}`,
      run() {
        if (!present(entry.target)) return;
        if (present(entry.backup)) throw new Error(`Replacement target reappeared after it was parked: ${entry.target}`);
        rename(entry.target, entry.backup);
      },
    })),
    ...entries.map((entry, index) => ({
      name: `promote ${index}`,
      run() {
        if (!present(entry.candidate)) throw new Error(`Replacement candidate is missing: ${entry.candidate}`);
        rename(entry.candidate, entry.target);
      },
    })),
    { name: "journal promoted", run: () => writeJournal(journalPath, { ...journal, phase: "promoted" }) },
    { name: "validate", run: () => validate() },
    { name: "journal committed", run: () => writeJournal(journalPath, { ...journal, phase: "committed" }) },
    ...finishSteps(journalPath, entries),
  ];

  const abort = () => {
    if (finished) return;
    finished = true;
    if (present(journalPath)) runAll(rollbackSteps(journalPath));
  };

  return {
    journalPath,
    entries: entries.map(({ target, candidate, backup }) => ({ target, candidate, backup })),
    /** Move one target to its backup now, so an external tool can write at the target path. */
    park(index) {
      const entry = entries[index];
      if (present(entry.target) && !present(entry.backup)) rename(entry.target, entry.backup);
    },
    /** The exact steps commit() runs, for crash simulation in tests. */
    commitSteps,
    commit(validate) {
      if (finished) throw new Error("Replacement transaction is already finished.");
      let committed = false;
      for (const step of commitSteps(validate)) {
        try {
          step.run();
        } catch (error) {
          if (committed) {
            // The new targets are live and validated; the leftover backup and
            // journal are finished by the next recovery.
            console.warn(`[replace] cleanup after commit deferred: ${error.message}`);
            finished = true;
            return;
          }
          finished = true;
          try {
            runAll(rollbackSteps(journalPath));
          } catch (rollbackError) {
            error.message += ` (rollback deferred to the next run: ${rollbackError.message})`;
          }
          throw error;
        }
        if (step.name === "journal committed") committed = true;
      }
      finished = true;
    },
    /** Undo everything (also restores a parked target). Safe to call after commit(). */
    abort,
  };
}
