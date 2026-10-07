import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeRuntimeConsentEvents,
  readRuntimeConsentEvents,
  RUNTIME_CONSENT_SCHEMA,
} from "../../src/desktop/runtime-consent-bridge.js";

const roots: string[] = [];
const ACTION_ID = "a".repeat(64);
const DETAILS_SHA256 = "b".repeat(64);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function envelope(events: unknown[]) {
  return { schemaVersion: RUNTIME_CONSENT_SCHEMA, binding: "snapshot:nonce", events };
}

describe("runtime consent bridge", () => {
  it("accepts one exact pending/resolved sequence and rejects binding, schema, and decision drift", () => {
    const events = [
      {
        eventId: "approval-1:pending",
        approvalId: "approval-1",
        actionId: ACTION_ID,
        phase: "pending",
        operation: "execute_cell",
        toolName: "notebook_execute_active_cell",
        detailsSha256: DETAILS_SHA256,
        occurredAt: "2026-07-29T00:00:00.000Z",
      },
      {
        eventId: "approval-1:resolved",
        approvalId: "approval-1",
        actionId: ACTION_ID,
        phase: "resolved",
        decision: "always-allowed-session",
        occurredAt: "2026-07-29T00:00:01.000Z",
      },
    ];
    expect(normalizeRuntimeConsentEvents(envelope(events), "snapshot:nonce")).toEqual(events);
    // A request nobody answered within the bound is recorded as expired.
    const expired = [events[0], { ...events[1], decision: "expired" }];
    expect(normalizeRuntimeConsentEvents(envelope(expired), "snapshot:nonce")).toEqual(expired);
    expect(() => normalizeRuntimeConsentEvents(envelope(events), "other:nonce")).toThrow(/binding/i);
    expect(() => normalizeRuntimeConsentEvents({ ...envelope(events), schemaVersion: "other" }, "snapshot:nonce"))
      .toThrow(/binding/i);
    expect(() => normalizeRuntimeConsentEvents(envelope([
      events[0],
      { ...events[1], decision: "auto-approved" },
    ]), "snapshot:nonce")).toThrow(/decision/i);
  });

  it("rejects unknown fields, duplicate event identities/phases, malformed timestamps, and unpaired spoof fields", () => {
    const pending = {
      eventId: "approval-1:pending",
      approvalId: "approval-1",
      actionId: ACTION_ID,
      phase: "pending",
      operation: "execute_cell",
      toolName: "notebook_execute_active_cell",
      detailsSha256: DETAILS_SHA256,
      occurredAt: "2026-07-29T00:00:00.000Z",
    };
    expect(() => normalizeRuntimeConsentEvents(envelope([{ ...pending, details: "secret" }]), "snapshot:nonce"))
      .toThrow(/unknown fields/i);
    expect(() => normalizeRuntimeConsentEvents(envelope([pending, pending]), "snapshot:nonce"))
      .toThrow(/duplicated/i);
    expect(() => normalizeRuntimeConsentEvents(envelope([
      pending,
      { ...pending, eventId: "another-pending" },
    ]), "snapshot:nonce")).toThrow(/phase is duplicated/i);
    expect(() => normalizeRuntimeConsentEvents(envelope([{ ...pending, occurredAt: "not-a-date" }]), "snapshot:nonce"))
      .toThrow(/timestamp/i);
    expect(() => normalizeRuntimeConsentEvents(envelope([
      pending,
      {
        eventId: "approval-1:resolved",
        approvalId: "approval-1",
        actionId: ACTION_ID,
        phase: "resolved",
        decision: "allowed",
        operation: "execute_cell",
        occurredAt: "2026-07-29T00:00:01.000Z",
      },
    ]), "snapshot:nonce")).toThrow(/unknown fields/i);
  });

  it("reads only a bounded regular non-symlink file", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-consent-bridge-"));
    roots.push(root);
    const path = join(root, "consent.json");
    writeFileSync(path, JSON.stringify(envelope([])), { mode: 0o600 });
    expect(readRuntimeConsentEvents(path, "snapshot:nonce")).toEqual([]);

    const link = join(root, "consent-link.json");
    if (symlinksAllowed(root)) {
      symlinkSync(path, link);
      expect(() => readRuntimeConsentEvents(link, "snapshot:nonce")).toThrow();
    } else {
      expectSymlinkPlantingRefused(path, link);
    }

    writeFileSync(path, "x".repeat(256 * 1024 + 1), { mode: 0o600 });
    expect(() => readRuntimeConsentEvents(path, "snapshot:nonce")).toThrow(/bounded/i);
  });
});
