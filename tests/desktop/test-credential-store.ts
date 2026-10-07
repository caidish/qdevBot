import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopCredentialStore } from "../../src/desktop/credential-store.js";
import {expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed} from "./posix-support.js";

const roots: string[] = [];

function createStore(): { root: string; store: DesktopCredentialStore } {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-credential-store-"));
  roots.push(root);
  return { root, store: new DesktopCredentialStore(root) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopCredentialStore", () => {
  it("normalizes headers, returns opaque references, and enforces private permissions", () => {
    const { root, store } = createStore();
    const credentialRef = store.putStationEndpoint({ Authorization: "Bearer private", "X-Lab-Key": "abc" });

    expect(credentialRef).toMatch(/^station-cred-[0-9a-f-]{36}$/);
    expect(store.resolveStationEndpoint(credentialRef)).toEqual({
      authorization: "Bearer private",
      "x-lab-key": "abc",
    });
    expectPrivateMode(root, 0o700);
    expectPrivateMode(store.path, 0o600);
  });

  it("reloads under the write lock so two store instances do not lose credentials", () => {
    const { root, store: first } = createStore();
    const second = new DesktopCredentialStore(root);
    const firstRef = first.putStationEndpoint({ Authorization: "Bearer first" });
    const secondRef = second.putStationEndpoint({ Authorization: "Bearer second" });

    expect(first.resolveStationEndpoint(firstRef)).toEqual({ authorization: "Bearer first" });
    expect(first.resolveStationEndpoint(secondRef)).toEqual({ authorization: "Bearer second" });
  });

  it("recovers a dead owner lock but fails closed while a live owner holds it", () => {
    const { root, store } = createStore();
    const lockPath = join(root, "station-credentials.lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 2_147_483_647 })}\n`, { encoding: "utf8", mode: 0o600 });
    expect(store.putStationEndpoint({ Authorization: "Bearer recovered" })).toMatch(/^station-cred-/);

    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid })}\n`, { encoding: "utf8", mode: 0o600 });
    expect(() => store.putStationEndpoint({ Authorization: "Bearer blocked" })).toThrow(/another Desktop process/i);
  });

  it("rejects unsafe headers and values without reflecting secret values", () => {
    const { store } = createStore();
    expect(() => store.putStationEndpoint({ Host: "credential.example" })).toThrow(/header is not allowed: Host/i);
    expect(() => store.putStationEndpoint({ Authorization: "Bearer secret\r\ninjected: true" })).toThrow(/value is invalid: Authorization/i);
    try {
      store.putStationEndpoint({ Authorization: "Bearer must-not-leak\r\nX: y" });
    } catch (error) {
      expect(String(error)).not.toContain("must-not-leak");
    }
  });

  it("fails closed for malformed, overly permissive, and symlinked stores", () => {
    const { root, store } = createStore();
    writeFileSync(store.path, '{"schemaVersion":1,"stationEndpoints":{"bad":{"headers":{"authorization":"secret"},"createdAt":"never"}}}\n', "utf8");
    chmodSync(store.path, 0o666);
    expect(() => store.hasStationEndpoint("bad")).toThrow(/invalid reference/i);
    expectPrivateMode(store.path, 0o600);

    rmSync(store.path);
    const target = join(root, "elsewhere.json");
    writeFileSync(target, '{"schemaVersion":1,"stationEndpoints":{}}\n', "utf8");
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(target, store.path);
      return;
    }
    symlinkSync(target, store.path);
    expect(() => store.hasStationEndpoint("anything")).toThrow(/symbolic link/i);
    expect(readFileSync(target, "utf8")).toContain("stationEndpoints");
  });

  it("removes a stored reference without affecting its peers", () => {
    const { store } = createStore();
    const removed = store.putStationEndpoint({ Authorization: "Bearer removed" });
    const retained = store.putStationEndpoint({ Authorization: "Bearer retained" });

    store.removeStationEndpoint(removed);

    expect(store.hasStationEndpoint(removed)).toBe(false);
    expect(store.resolveStationEndpoint(retained)).toEqual({ authorization: "Bearer retained" });
  });
});
