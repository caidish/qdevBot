import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopDeviceWriteBroker } from "../../src/desktop/device-write-broker.js";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];
const execFileAsync = promisify(execFile);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("real LocalDesktopRuntimeDriver device-write fence", () => {
  it("describes unauthorized, revoked, stale, and fenced broker states without attributing ordinary rejection to Emergency Stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-generic-device-fence-errors-"));
    roots.push(root);
    const broker = new DesktopDeviceWriteBroker({ ledgerPath: join(root, "device-writes.jsonl") });
    let committedWrites = 0;

    const unattestedLease = broker.acquireNormalWriteLease("unattested-current-epoch");
    const unauthorizedError = await unattestedLease.dispatch(async () => {
      committedWrites += 1;
    }).then(
      () => "fulfilled",
      (error: unknown) => error instanceof Error ? error.message : String(error),
    );
    expect.soft(unauthorizedError).toMatch(/unauthor|stale|fenc/i);
    expect.soft(unauthorizedError).not.toMatch(/Emergency Stop/i);

    await broker.bindRuntime({ kernelId: "ordinary-stop-kernel" });
    const bound = broker.getStatus();
    await broker.setNormalWritesAuthorized(true, {
      expectedEpoch: bound.epoch,
      expectedKernelId: "ordinary-stop-kernel",
    });
    const preFenceLease = broker.acquireNormalWriteLease("pre-ordinary-stop-epoch");
    await broker.revokeNormalWrites("ordinary-stop-operation");
    let revokedAcquisitionError = "";
    try {
      broker.acquireNormalWriteLease("post-ordinary-stop-acquisition");
    } catch (error) {
      revokedAcquisitionError = error instanceof Error ? error.message : String(error);
    }
    expect.soft(revokedAcquisitionError).toMatch(/revok|fenc/i);
    expect.soft(revokedAcquisitionError).toContain("ordinary-stop-operation");
    expect.soft(revokedAcquisitionError).not.toMatch(/Emergency Stop/i);

    await broker.recoverNormalWrites("ordinary-stop-operation");
    const staleError = await preFenceLease.dispatch(async () => {
      committedWrites += 1;
    }).then(
      () => "fulfilled",
      (error: unknown) => error instanceof Error ? error.message : String(error),
    );
    expect.soft(staleError).toMatch(/unauthor|revok|stale|fenc/i);
    expect.soft(staleError).not.toMatch(/Emergency Stop/i);
    expect.soft(committedWrites).toBe(0);
  });

  it("rejects real QCoDeS setters under runtime-generated ordinary revocation with exact operation identity", async () => {
    const execution = await execFileAsync(
      process.execPath,
      [
        join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
        join(process.cwd(), "tests", "desktop", "fixtures", "ordinary-device-write-revocation-runtime.mts"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 135_000,
        env: {
          ...process.env,
          QDEVBOT_DESKTOP_PYTHON: suitePython(),
          PYTHONNOUSERSITE: "1",
        },
      },
    ).catch((error: unknown) => {
      const failure = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
      throw new Error([
        "ordinary-device-write-revocation-runtime fixture failed",
        `message: ${String(failure.message ?? error)}`,
        `stdout: ${String(failure.stdout ?? "").slice(-12_000)}`,
        `stderr: ${String(failure.stderr ?? "").slice(-12_000)}`,
      ].join("\n"), { cause: error });
    });
    expect(execution).toMatchObject({ stderr: "" });
  }, 140_000);

  it("atomically fences real writers through E-stop, restart, and public verified recovery", async () => {
    const execution = await execFileAsync(
      process.execPath,
      [
        join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
        join(process.cwd(), "tests", "desktop", "fixtures", "device-write-fence-runtime.mts"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 255_000,
        env: {
          ...process.env,
          QDEVBOT_DESKTOP_PYTHON: suitePython(),
          PYTHONNOUSERSITE: "1",
        },
      },
    ).catch((error: unknown) => {
      const failure = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
      throw new Error([
        "device-write-fence-runtime fixture failed",
        `message: ${String(failure.message ?? error)}`,
        `stdout: ${String(failure.stdout ?? "").slice(-12_000)}`,
        `stderr: ${String(failure.stderr ?? "").slice(-12_000)}`,
      ].join("\n"), { cause: error });
    });
    expect(execution).toMatchObject({ stderr: "" });
  }, 260_000);

  it("authorizes only the exact control notebook across real Jupyter Comm, InstrMCP, broker, and lease boundaries", async () => {
    await expect(execFileAsync(
      process.execPath,
      [
        join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
        join(process.cwd(), "tests", "desktop", "fixtures", "notebook-path-authorization-runtime.mts"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 210_000,
        env: {
          ...process.env,
          QDEVBOT_DESKTOP_PYTHON: suitePython(),
          PYTHONNOUSERSITE: "1",
        },
      },
    )).resolves.toMatchObject({ stderr: "" });
  }, 215_000);

  it("keeps a real starting Session revoked when exact frontend proof arrives during E-stop provider and cleanup barriers", async () => {
    await expect(execFileAsync(
      process.execPath,
      [
        join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
        join(process.cwd(), "tests", "desktop", "fixtures", "starting-session-estop-runtime.mts"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 150_000,
        env: {
          ...process.env,
          QDEVBOT_DESKTOP_PYTHON: suitePython(),
          PYTHONNOUSERSITE: "1",
        },
      },
    )).resolves.toMatchObject({ stderr: "" });
  }, 155_000);

});
